// The Sara store: registry.json and projects/<id>.json under <root>, written read → modify → guarded write.
// One queue per file inside a store; two stores on one root (two copies of the mod) are guarded by
// writeTextFile's `expected`, which rejects a stale write.
//
// A queue is a createSerial (adapters/serial.js): the first write for a file starts at once inside the caller, and a write
// in flight for over STUCK_MS (a host call a reload lost) is abandoned when the next one is queued, so one lost call never
// wedges a file. An abandoned write checks `run.lost` after each await and stops before it writes; if its own write lands
// late anyway, `expected` rejects it when a newer write got in first.
import { PROJECT_ID, emptyOverlay, emptyRegistry, migrate, migrateRegistry } from "../core/store-schema.js";
import { ensureDir } from "./fsutil.js";
import { createSerial } from "./serial.js";

const STUCK_MS = 20_000;

// Byte budget (SA-25). `readTextFile` rejects a file over 1 MiB for good, so a write that would leave an overlay near it is
// trimmed first: over BUDGET bytes, the oldest closed records go until it is at or under TARGET. Activity goes first (it is
// derived data), then decisions, handoffs and defers by age. A record that is still open is never dropped; when only open
// records are left and the overlay is still over, the write is refused.
const BUDGET = 768 * 1024;
const TARGET = 640 * 1024;

const PREVIEW_LINES = 3;
const PREVIEW_WIDTH = 100;

const serialize = (obj) => JSON.stringify(obj, null, 2) + "\n";

// UTF-8 length of a string: the mod runtime has no TextEncoder.
function utf8Bytes(str) {
  let n = 0;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < str.length && (str.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

const msOf = (r) => (typeof r?.ms === "number" && Number.isFinite(r.ms) ? r.ms : -Infinity);

// Serialized size of one record inside its array (an estimate: the 4-space indent of each of its lines is added).
function weigh(rec) {
  const text = JSON.stringify(rec, null, 2);
  let lines = 1;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lines++;
  return utf8Bytes(text) + 4 * lines + 2;
}

// The records that may be dropped, in the order they go: all of activity oldest first, then decisions, handoffs and defers
// together, oldest first. → [{key, rec, weight}]
function droppable(ov) {
  const pending = (r) => r?.delivery === "pending";
  const take = (key, open) => (Array.isArray(ov[key]) ? ov[key].filter((r) => !open(r)).map((rec) => ({ key, rec, ms: msOf(rec) })) : []);
  const byAge = (a, b) => a.ms - b.ms;
  const activity = take("activity", () => false).sort(byAge);
  const rest = [...take("decisions", pending), ...take("handoffs", pending), ...take("defers", () => false)].sort(byAge);
  return [...activity, ...rest];
}

// → {next, out}: `next` trimmed to the budget, `out` its text. Throws StoreFull when it cannot be.
function fitBudget(next, out) {
  let size = utf8Bytes(out);
  if (size <= BUDGET) return { next, out };
  const trimmed = { ...next };
  for (let pass = 0; pass < 6 && size > TARGET; pass++) {
    const victims = droppable(trimmed);
    if (!victims.length) break;
    let need = size - TARGET;
    const gone = new Set();
    for (const v of victims) {
      if (need <= 0) break;
      gone.add(v.rec);
      need -= weigh(v.rec);
    }
    for (const key of ["activity", "decisions", "handoffs", "defers"]) {
      if (Array.isArray(trimmed[key])) trimmed[key] = trimmed[key].filter((r) => !gone.has(r));
    }
    out = serialize(trimmed);
    size = utf8Bytes(out);
  }
  if (size > BUDGET) throw Object.assign(new Error("store-full"), { name: "StoreFull" });
  return { next: trimmed, out };
}
const clip = (s) => (s === undefined ? "(none)" : s.length > PREVIEW_WIDTH ? s.slice(0, PREVIEW_WIDTH) + "…" : s);

// First few lines where the file on disk and what we tried to write differ.
function diffPreview(current, mine) {
  const a = current.split("\n");
  const b = mine.split("\n");
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length) && out.length < PREVIEW_LINES; i++) {
    if (a[i] !== b[i]) out.push(`line ${i + 1}: file has ${clip(a[i]?.trim())} | yours ${clip(b[i]?.trim())}`);
  }
  return out;
}

export function createStore(host, { root = host.appHome() + "/sara" } = {}) {
  const queues = new Map();
  const ensured = new Set();

  // Runs `fn(run)` after everything queued earlier for `key`; a failure does not block later work.
  function enqueue(key, fn) {
    let queue = queues.get(key);
    if (!queue) {
      queue = createSerial({ now: () => host.now(), stuckMs: STUCK_MS });
      queues.set(key, queue);
    }
    queue.unstick();
    return queue(fn);
  }

  async function ensureOnce(dir) {
    if (ensured.has(dir)) return;
    await ensureDir(host, dir);
    ensured.add(dir);
  }

  function projectPath(projectId) {
    if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) throw new Error(`invalid project id: ${JSON.stringify(projectId)}`);
    return `${root}/projects/${projectId}.json`;
  }

  // → {text, obj}: text is exactly what is on disk (the `expected` of the next write), null when absent.
  async function readFile(path, parse) {
    const text = await host.readTextFile(path);
    if (text === null) return { text: null, obj: null };
    try {
      return { text, obj: parse(JSON.parse(text)) };
    } catch (e) {
      throw new Error(`${path}: ${e.message}`);
    }
  }

  // `run` is the queue's run this update belongs to: once it is abandoned, the update stops at its next await.
  async function guardedUpdate(path, dir, parse, fresh, mutator, bumpRevision, run = null, budget = false) {
    const lost = () => {
      if (run?.lost) throw Object.assign(new Error(`${path}: the write was given up`), { name: "Lost" });
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const { text, obj } = await readFile(path, parse);
      lost();
      const copy = obj ?? fresh();
      const result = await mutator(copy);
      lost();
      let next = parse(result === undefined ? copy : result);
      if (bumpRevision) next.revision = (typeof copy.revision === "number" ? copy.revision : 0) + 1;
      let out = serialize(next);
      if (budget) ({ next, out } = fitBudget(next, out));
      await ensureOnce(dir);
      lost();
      try {
        await host.writeTextFile(path, out, text);
        return next;
      } catch (e) {
        const now = await host.readTextFile(path).catch(() => undefined);
        lost();
        // The write landed and only its promise failed (a host timeout): applying again would double it.
        if (now === out) return next;
        // Not staleness when the file is exactly what we read: surface the real error, don't retry.
        if (now === text || now === undefined) throw e;
        if (attempt === 1) {
          throw Object.assign(new Error(`${path} changed again while saving; not overwritten`), {
            conflict: true,
            preview: diffPreview(now ?? "", out),
          });
        }
      }
    }
    throw new Error("unreachable");
  }

  return {
    async loadRegistry() {
      const { obj } = await readFile(`${root}/registry.json`, migrateRegistry);
      return obj ?? emptyRegistry();
    },
    async updateRegistry(mutator) {
      const path = `${root}/registry.json`;
      return enqueue(path, () => guardedUpdate(path, root, migrateRegistry, emptyRegistry, mutator, false));
    },
    async loadOverlay(projectId) {
      const { obj } = await readFile(projectPath(projectId), migrate);
      return obj ?? emptyOverlay(projectId);
    },
    async update(projectId, mutator) {
      const path = projectPath(projectId);
      return enqueue(path, (run) => guardedUpdate(path, `${root}/projects`, migrate, () => emptyOverlay(projectId), mutator, true, run, true));
    },
  };
}
