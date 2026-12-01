// Registry and overlay shapes, migrations and pure mutators (plan: Shared contracts → Registry and overlay).
// Pure: no IO, no clock (callers pass `ms`), no Intl/structuredClone, so it runs under Node and inside Herdr.

export const SCHEMA_VERSION = 1;
export const OVERLAY_CAPS = { decisions: 300, handoffs: 300, defers: 300, detachedBindings: 100, activity: 500 };

// Copy with JSON: structuredClone is missing in the mod runtime, and the store only holds JSON.
// One id rule for the registry and the store's file names (an id becomes projects/<id>.json).
export const PROJECT_ID = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;

const copy = (x) => JSON.parse(JSON.stringify(x));
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);

export function emptyRegistry() {
  return { schema: SCHEMA_VERSION, projects: [] };
}

// Shapes the schedule form (core/schedule-form.js) writes and the model reads. Times are UTC ms.
//   constraints:  [{taskId, earliestStart: <ms>}]. One entry per task: a save replaces every entry of that task, because
//                 the model reads the first one (SA-6). The model also reads the key `task` and a "YYYY-MM-DD[ HH:mm]"
//                 string for `earliestStart`, which a hand-edited file may hold.
//   planned:      {[taskId]: {start: <ms>|null, finish: <ms>|null}}, keyed by the bare task id. A save replaces the
//                 task's entry and deletes it when both dates are cleared. The model gives each task
//                 `planned: {start, finish}` (or null) from it, for the Inspector, the schedule form and the Gantt.
//   dependencies: [{taskId, deps: [taskId]}]. A task with an entry has its dependencies decided here, even when `deps`
//                 is empty; a save replaces every entry of that task.
//   milestones:   [{ms, label, kind?}], read by the model and drawn by the Gantt.
export function emptyOverlay(projectId) {
  return {
    schema: SCHEMA_VERSION,
    revision: 0,
    projectId,
    bindings: [],
    dependencies: [],
    constraints: [],
    planned: {},
    decisions: [],
    handoffs: [],
    milestones: [],
    activity: [],
    defers: [],
    prefs: {},
  };
}

// MIGRATIONS[n] turns a schema-n object into schema n+1. Version 1 is the first, so the table is empty
// until a v2 exists; a file with no `schema` is treated as v1 (it predates the field).
const MIGRATIONS = {};

function upgrade(obj, what) {
  if (!isObj(obj)) throw new Error(`${what} must be an object`);
  let out = copy(obj);
  let v = typeof out.schema === "number" ? out.schema : SCHEMA_VERSION;
  if (v > SCHEMA_VERSION) throw new Error(`${what} schema ${v} is newer than this Sara (${SCHEMA_VERSION})`);
  while (v < SCHEMA_VERSION) {
    const step = MIGRATIONS[v];
    if (!step) throw new Error(`no migration from ${what} schema ${v}`);
    out = step(out);
    v++;
  }
  out.schema = SCHEMA_VERSION;
  return out;
}

// Count caps (SA-25): an overlay is one file and `readTextFile` rejects past 1 MiB, so its arrays are bounded. Over a cap the
// oldest closed records go, by `ms`; an open record is never dropped: a decision or handoff still `pending` delivery, an
// active binding (only detached bindings are counted).
const time = (r, ...keys) => {
  for (const k of keys) if (typeof r?.[k] === "number" && Number.isFinite(r[k])) return r[k];
  return -Infinity;
};

// → the list with its oldest closed records removed until it holds `cap` counted records (open ones are not counted when
// `counted` says so). Order is kept. A record with no time is the oldest.
function capList(list, cap, { open = () => false, ms = (r) => time(r, "ms"), counted = () => true } = {}) {
  if (!Array.isArray(list)) return list;
  const n = list.filter(counted).length;
  if (n <= cap) return list;
  const closed = list
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => counted(r) && !open(r))
    .sort((a, b) => ms(a.r) - ms(b.r) || a.i - b.i);
  const drop = new Set(closed.slice(0, n - cap).map((x) => x.i));
  return list.filter((_, i) => !drop.has(i));
}

export function applyCaps(ov) {
  const pending = (r) => r?.delivery === "pending";
  const detached = (b) => b?.status === "detached";
  ov.decisions = capList(ov.decisions, OVERLAY_CAPS.decisions, { open: pending });
  ov.handoffs = capList(ov.handoffs, OVERLAY_CAPS.handoffs, { open: pending });
  ov.defers = capList(ov.defers, OVERLAY_CAPS.defers);
  ov.bindings = capList(ov.bindings, OVERLAY_CAPS.detachedBindings, { counted: detached, ms: (b) => time(b, "lastSeenMs", "firstSeenMs", "ms") });
  ov.activity = capList(ov.activity, OVERLAY_CAPS.activity);
  return ov;
}

// Returns an overlay at the current schema with every known field present; unknown fields are kept. The count caps apply.
export function migrate(obj) {
  const out = upgrade(obj, "overlay");
  const base = emptyOverlay(out.projectId);
  for (const k of Object.keys(base)) {
    if (k !== "projectId" && out[k] === undefined) out[k] = base[k];
  }
  return applyCaps(out);
}

export function migrateRegistry(obj) {
  const out = upgrade(obj, "registry");
  if (!Array.isArray(out.projects)) out.projects = [];
  return out;
}

export function validateRegistry(obj) {
  const errors = [];
  if (!isObj(obj)) return { ok: false, errors: ["registry must be an object"] };
  if (obj.schema !== SCHEMA_VERSION) errors.push(`schema must be ${SCHEMA_VERSION}`);
  if (!Array.isArray(obj.projects)) {
    errors.push("projects must be an array");
    return { ok: false, errors };
  }
  const seen = new Set();
  obj.projects.forEach((p, i) => {
    const at = `projects[${i}]`;
    if (!isObj(p)) return errors.push(`${at} must be an object`);
    if (typeof p.id !== "string" || !PROJECT_ID.test(p.id)) errors.push(`${at}.id must match ${PROJECT_ID}`);
    else if (seen.has(p.id)) errors.push(`${at}.id duplicate project id "${p.id}"`);
    else seen.add(p.id);
    if (typeof p.name !== "string" || !p.name) errors.push(`${at}.name must be a non-empty string`);
    if (!isObj(p.tz) || typeof p.tz.name !== "string" || typeof p.tz.offsetMin !== "number") {
      errors.push(`${at}.tz must be {name: string, offsetMin: number}`);
    }
    const wf = p.workspaceFolder;
    if (wf !== undefined && wf !== null && (!isObj(wf) || typeof wf.path !== "string" || !wf.path)) {
      errors.push(`${at}.workspaceFolder must be null or {path, machine}`);
    }
    if (!Array.isArray(p.repos)) errors.push(`${at}.repos must be an array`);
    else {
      p.repos.forEach((r, j) => {
        const rat = `${at}.repos[${j}]`;
        if (!isObj(r)) return errors.push(`${rat} must be an object`);
        if (typeof r.id !== "string" || !r.id) errors.push(`${rat}.id must be a non-empty string`);
        if (typeof r.root !== "string" || !r.root) errors.push(`${rat}.root must be a non-empty string`);
        if (r.machine !== null && r.machine !== undefined && typeof r.machine !== "string") errors.push(`${rat}.machine must be a string or null`);
        if (r.label !== undefined && typeof r.label !== "string") errors.push(`${rat}.label must be a string`);
      });
    }
    if (p.sources !== undefined) {
      if (!isObj(p.sources)) errors.push(`${at}.sources must be an object`);
      else if (p.sources.snapshot !== undefined && p.sources.snapshot !== null && typeof p.sources.snapshot !== "string") {
        errors.push(`${at}.sources.snapshot must be a file name or null`);
      }
    }
    if (p.sensitive !== undefined && (!Array.isArray(p.sensitive) || p.sensitive.some((g) => typeof g !== "string"))) {
      errors.push(`${at}.sensitive must be an array of strings`);
    }
  });
  return { ok: errors.length === 0, errors };
}

// ---- pure mutators: each returns a new overlay and leaves its input alone ----

function upsert(list, item, same) {
  const i = list.findIndex((x) => same(x, item));
  if (i < 0) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

export function addBinding(ov, b) {
  const out = copy(ov);
  out.bindings = upsert(out.bindings || [], copy(b), (x, y) => x.id === y.id);
  return out;
}

export function detachBinding(ov, id, ms) {
  const out = copy(ov);
  out.bindings = (out.bindings || []).map((b) => (b.id === id ? { ...b, status: "detached", lastSeenMs: ms } : b));
  return out;
}

export function recordDecision(ov, d) {
  const out = copy(ov);
  out.decisions = d.id === undefined ? [...(out.decisions || []), copy(d)] : upsert(out.decisions || [], copy(d), (x, y) => x.id === y.id);
  return out;
}

export function recordHandoff(ov, h) {
  const out = copy(ov);
  out.handoffs = h.id === undefined ? [...(out.handoffs || []), copy(h)] : upsert(out.handoffs || [], copy(h), (x, y) => x.id === y.id);
  return out;
}

// A session defer is keyed by sessionId + since (SA-5 matches on both); an owner-item defer has no sessionId and
// is keyed by itemKey. An entry with neither key is never replaced.
function deferKey(d) {
  if (d.sessionId != null) return `s\u0000${d.sessionId}\u0000${d.since}`;
  if (d.itemKey != null) return `i\u0000${d.itemKey}`;
  return null;
}

export function addDefer(ov, { sessionId, since, reason, ms, itemKey }) {
  const out = copy(ov);
  const item = { sessionId, since, reason, ms };
  if (itemKey !== undefined) item.itemKey = itemKey;
  out.defers = upsert(out.defers || [], item, (x, y) => deferKey(y) !== null && deferKey(x) === deferKey(y));
  return out;
}

export function pushActivity(ov, e, max = 500) {
  const out = copy(ov);
  const list = [...(out.activity || []), copy(e)];
  out.activity = list.length > max ? list.slice(list.length - max) : list;
  return out;
}
