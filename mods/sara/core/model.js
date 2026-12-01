// Workspace model (plan: Shared contracts → Model): the registry, each repo's live HANDOFF and the store overlay in,
// one Project per registry project out. Pure: no IO, no clock (`now` and `home` are arguments).
//
// `sources` = {<projectId>: {repos: [{id, state, error, live: {checkout, path, text, updatedMs, mtimeMs, sizeBytes,
// pinned}|null}], plans, snapshotJson}} as adapters/sources.js `loadProjectSources` returns it.
import { parseHandoff } from "./handoff.js";
import { buildGraph, findCycles } from "./deps.js";
import { parseTaskId } from "./ids.js";
import { parsePlan, readDepends, titleNeeds } from "./planfile.js";
import { formatTime, parseLocalTime } from "./time.js";

const DELIVERY = { todo: "planned", active: "in_progress", fix: "in_progress", review: "in_review", blocked: "blocked", done: "complete" };

// The plan cells one project reads, counted in the ids they produce (readDepends' meter). Past it, later cells are not
// read and their tasks stay planned, as with a cell that cannot be read. readDepends caps one cell at 1,000 range
// members; this caps a plan of thousands of such cells (4,000 rows of X-1..999 held buildModel for 2.4 s at 23bbc26).
// Real plans name a few hundred.
const DEP_COST_MAX = 50_000;

// An unknown status is Planned; the task keeps the status text as written.
export function deliveryOf(status) {
  return typeof status === "string" && Object.hasOwn(DELIVERY, status) ? DELIVERY[status] : "planned";
}

// "~/x" → "<home>/x". Only a leading "~/" (or a bare "~") is expanded.
export function expandHome(path, home) {
  if (typeof path !== "string" || !home) return path;
  if (path === "~") return home;
  return path.startsWith("~/") ? `${home.replace(/\/+$/, "")}${path.slice(1)}` : path;
}

// The code of an id: "RD-12" → "RD", a range row "RD-25..31" → "RD"; null when it is not an id.
function codeOf(id) {
  return parseTaskId(String(id).replace(/\.\..*$/, ""))?.code ?? null;
}

// Groups by id prefix, in first-seen order, then "Other" for ids that do not parse. `names`: Map code → {name, planPath}
// from the Tasks tables' preambles. Sets `task.group` on each task and returns the groups.
export function groupTasks(tasks, names = new Map()) {
  const byId = new Map();
  for (const t of tasks) {
    const code = codeOf(t.id);
    const gid = code ?? "other";
    if (!byId.has(gid)) {
      const n = code ? names.get(code) : null;
      byId.set(gid, { id: gid, code, name: code ? (n?.name ?? code) : "Other", planPath: n?.planPath ?? null, taskIds: [] });
    }
    byId.get(gid).taskIds.push(t.id);
    t.group = gid;
  }
  const groups = [...byId.values()];
  return [...groups.filter((g) => g.code), ...groups.filter((g) => !g.code)];
}

// A plan's title as a group name: "Heron Count Redesign Implementation Plan" → "Heron Count Redesign".
function planName(title) {
  const name = typeof title === "string" ? title.replace(/\s+(?:Implementation\s+)?Plan\s*$/i, "").trim() : "";
  return name || null;
}

// The owner's dependencies for a task (SA-14): overlay `dependencies: [{taskId|task, deps: [id]}]`, merged per task.
// A task with an entry has its set decided by the owner, even when the list is empty.
function storeDeps(overlay) {
  const out = new Map();
  // a hand-edited overlay may hold anything here: only a list counts
  for (const d of Array.isArray(overlay?.dependencies) ? overlay.dependencies : []) {
    const id = d?.taskId ?? d?.task;
    if (typeof id !== "string" || !Array.isArray(d.deps)) continue;
    if (!out.has(id)) out.set(id, []);
    for (const dep of d.deps) if (typeof dep === "string" && !out.get(id).includes(dep)) out.get(id).push(dep);
  }
  return out;
}

const finite = (x) => typeof x === "number" && Number.isFinite(x);

const MAX_MS = 8.64e15; // Date's range; anything past it is not a date

const plainObject = (x) => typeof x === "object" && x !== null && !Array.isArray(x);

// A task's planned dates (SA-16): overlay `planned: {[taskId]: {start, finish}}`, each half UTC ms or null. A half that is
// not a finite number in Date's range is null; an entry with neither half, or one that is no object, is no entry. Only
// the project's own overlay and only own keys count, so a task id such as "constructor" reads nothing it was not given.
function plannedOf(planned, id) {
  if (!plainObject(planned) || !Object.hasOwn(planned, id) || !plainObject(planned[id])) return null;
  const half = (x) => (finite(x) && Math.abs(x) <= MAX_MS ? x : null);
  const start = half(planned[id].start);
  const finish = half(planned[id].finish);
  return start === null && finish === null ? null : { start, finish };
}

function constraintMs(value, offsetMin) {
  if (finite(value)) return value;
  return typeof value === "string" ? parseLocalTime(value, offsetMin) : null;
}

// failed beats offline-with-last-known-data (a repo that is offline but still shows its last HANDOFF) beats live: a project
// shows one repo's stale data as such. An offline repo with nothing to show does not hide a live one.
function stateOf(repos) {
  if (repos.some((r) => r.state === "failed")) return "failed";
  if (repos.some((r) => r.state === "offline" && (r.lastGood ?? r.live))) return "offline";
  if (repos.some((r) => r.state === "live")) return "live";
  if (repos.some((r) => r.state === "offline")) return "offline";
  return "none";
}

// Newest `updated:` first, then newest file mtime, then registry order. A missing value ranks last.
const rank = (x) => (finite(x) ? x : -Infinity);
export const byFresh = (a, b) => {
  const u = rank(b.live.updatedMs) - rank(a.live.updatedMs);
  if (u === u && u !== 0) return u; // NaN when both are -Infinity
  const m = rank(b.live.mtimeMs) - rank(a.live.mtimeMs);
  return m === m && m !== 0 ? m : a.index - b.index;
};

const TIMES = new Set(["started", "finished"]);

// The disagreements of a losing row with the winning one, as short strings for the inspector.
function disagreements(win, lose, repoId, offsetMin) {
  const show = (f, v) => (v === null || v === undefined || v === "" ? "none" : TIMES.has(f) ? formatTime(v, offsetMin, "YYYY-MM-DD HH:mm") : JSON.stringify(v));
  const out = [];
  for (const f of ["status", "title", "started", "finished"]) {
    if ((win[f] ?? null) !== (lose[f] ?? null)) out.push(`${repoId}: ${f} ${show(f, lose[f])} (kept ${show(f, win[f])})`);
  }
  return out;
}

// The Needs-you items the owner answered in Sara (adapters/answer.js): an "answered" decision whose delivery was typed
// into a session ("sent") or written to the file ("written"). A pending one may never have left Sara and a refused one
// reached nothing: their items stay open. A hand-edited overlay may hold anything. → Map item key → {ms, answer}
function answeredInSara(overlay) {
  const out = new Map();
  for (const d of Array.isArray(overlay?.decisions) ? overlay.decisions : []) {
    if (d?.outcome !== "answered" || (d.delivery !== "sent" && d.delivery !== "written") || !Array.isArray(d.items)) continue;
    const ms = finite(d.deliveredMs) ? d.deliveredMs : finite(d.ms) ? d.ms : null;
    for (const it of d.items) if (typeof it?.key === "string") out.set(it.key, { ms, answer: typeof d.answer === "string" ? d.answer : null });
  }
  return out;
}

function buildProject(p, src, overlay, now, home) {
  const offsetMin = finite(p.tz?.offsetMin) ? p.tz.offsetMin : 0;
  const entries = src?.repos ?? [];

  // Repos: what the loader found, plus each live HANDOFF parsed.
  const repos = (p.repos ?? []).map((r, index) => {
    const e = entries.find((x) => x.id === r.id);
    let state = e?.state ?? "none";
    let error = e?.error ?? null;
    const live = e?.live ?? null;
    if (state === "live" && !live) state = "none";
    // A repo that is offline or failed may still carry the last HANDOFF it was read from (adapters/workspace.js keeps it):
    // that is parsed and shown, as of its own time.
    let parsed = null;
    if (live && (state === "live" || state === "offline" || state === "failed")) {
      try {
        parsed = parseHandoff(live.text, { offsetMin, file: live.path });
      } catch (err) {
        state = "failed";
        error = err?.name ?? "Error";
      }
    }
    const read = parsed ? { checkout: live.checkout, path: live.path, updatedMs: live.updatedMs ?? null, mtimeMs: live.mtimeMs ?? null, sizeBytes: live.sizeBytes ?? null, pinned: Boolean(live.pinned) } : null;
    const out = {
      id: r.id,
      // `~` is this Mac's home: on another machine it names nothing here, so it is shown as written
      root: r.machine ? r.root : expandHome(r.root, home),
      machine: r.machine ?? null,
      label: r.label ?? r.id,
      state,
      error,
      // `live` is set only when this read found the HANDOFF: it is what a write-back, a launch, a send or an answer may act
      // on. A repo that is offline or failed shows the last good read it carries as `lastGood`, which nothing acts on (an
      // older checkout's file must never pass for the current one, review B2). Every repo has both; at most one is set.
      live: state === "live" ? read : null,
      lastGood: state === "offline" || state === "failed" ? read : null,
    };
    return { out, parsed, live, index, repoId: r.id };
  });
  const liveRepos = repos.filter((r) => r.parsed).sort(byFresh);

  // Group names and plan paths come from the preambles ("Redesign (code RD)"), freshest source first.
  const names = new Map();
  for (const r of liveRepos) {
    for (const t of r.parsed.tables) {
      const { code, name, planPath } = t.preamble;
      if (code && !names.has(code)) names.set(code, { name, planPath });
      else if (code && names.get(code).name === null && name) names.set(code, { name, planPath: names.get(code).planPath ?? planPath });
    }
  }

  // Plans (SA-14): each plan's rows by id; a code with no preamble name is named by its plan's title, and the plan that
  // was found is the group's plan path (the preamble's is only a hint).
  const planRows = new Map(); // id → first plan row, with the code of its plan
  const byMilestone = new Map(); // "X\0M3" (plan code, milestone) → [id] of every live (not superseded) plan row in it
  const mileKey = (code, milestone) => `${code ?? ""}\0${milestone}`;
  for (const pl of src?.plans ?? []) {
    const parsed = parsePlan(pl?.text);
    const code = parsed.code ?? pl?.code ?? null;
    if (code) {
      const cur = names.get(code);
      names.set(code, { name: cur?.name ?? planName(parsed.title), planPath: pl?.path ?? cur?.planPath ?? null });
    }
    for (const t of parsed.tables) {
      for (const row of t.rows) {
        if (!planRows.has(row.id)) planRows.set(row.id, { ...row, plan: code });
        if (row.milestone && !row.superseded) {
          const key = mileKey(code, row.milestone);
          if (!byMilestone.has(key)) byMilestone.set(key, []);
          byMilestone.get(key).push(row.id);
        }
      }
    }
  }

  // Tasks: every row of every live HANDOFF, one task per id. The freshest source wins; first-seen order is the order of
  // the registry's repos, then of the file.
  const order = [];
  const seen = new Map(); // id → [candidate]
  for (const r of [...liveRepos].sort((a, b) => a.index - b.index)) {
    for (const t of r.parsed.tables) {
      for (const row of t.rows) {
        if (!seen.has(row.id)) {
          seen.set(row.id, []);
          order.push(row.id);
        }
        seen.get(row.id).push({ r, row });
      }
    }
  }
  const freshIndex = new Map(liveRepos.map((r, i) => [r, i]));
  const constraints = new Map();
  for (const c of Array.isArray(overlay?.constraints) ? overlay.constraints : []) {
    const id = c?.taskId ?? c?.task;
    const ms = constraintMs(c?.earliestStart, offsetMin);
    if (typeof id === "string" && ms !== null && !constraints.has(id)) constraints.set(id, ms);
  }
  const tasks = order.map((id) => {
    const cands = seen.get(id).slice().sort((a, b) => freshIndex.get(a.r) - freshIndex.get(b.r));
    const [win, ...losers] = cands;
    const { row } = win;
    return {
      key: `${p.id}:${id}`,
      id,
      title: row.title,
      status: row.status,
      delivery: deliveryOf(row.status),
      group: null,
      started: row.started ?? null,
      finished: row.finished ?? null,
      earliestStart: constraints.get(id) ?? null,
      planned: plannedOf(overlay?.planned, id),
      risk: null,
      deps: [],
      gates: [],
      source: { repoId: win.r.repoId, checkout: win.r.live.checkout, file: win.r.live.path, line: row.line },
      conflicts: losers.flatMap((l) => disagreements(row, l.row, l.r.repoId, offsetMin)),
    };
  });
  const groups = groupTasks(tasks, names);

  // Dependencies (design §6.2: Sara store > plan > title), then Ready. A task has the dependencies of the first source
  // that has something to say about it: a store entry, a plan row whose Depends cell could be read, a "needs" title.
  const known = new Set(tasks.map((t) => t.id));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const owner = storeDeps(overlay);
  const sureOf = new Map(); // id → true when the dependency set is known to be complete
  const meter = { cost: 0 }; // ids this project's plan cells produced so far (DEP_COST_MAX)
  for (const t of tasks) {
    // a self-link and a repeat are just dropped
    const own = (ids) => {
      const once = new Set();
      return ids.filter((id) => id !== t.id && known.has(id) && !once.has(id) && once.add(id));
    };
    const row = planRows.get(t.id);
    if (row) t.risk = row.risk;
    if (owner.has(t.id)) {
      const named = owner.get(t.id);
      t.deps = own(named).map((id) => ({ id, source: "store", raw: id }));
      // an id that is not a task row may be open, as in a plan cell: the set is not known to be complete
      sureOf.set(t.id, named.every((id) => known.has(id)));
      continue;
    }
    const hasCell = row && typeof row.dependsRaw === "string";
    if (hasCell && meter.cost >= DEP_COST_MAX) {
      sureOf.set(t.id, false); // not read: the plan has something to say, so no title fallback
      continue;
    }
    const cell = hasCell ? readDepends(row.dependsRaw, known, meter) : null;
    const readable = cell && (cell.ids.length > 0 || cell.gates.length > 0 || !cell.unresolved);
    if (readable) {
      t.deps = own(cell.ids).map((id) => ({ id, source: "plan", raw: row.dependsRaw }));
      t.gates = cell.gates;
      sureOf.set(t.id, !cell.unresolved);
    } else {
      t.deps = titleNeeds(t.title, known, t.id).map((d) => ({ ...d, source: "title" }));
      sureOf.set(t.id, t.deps.length > 0);
    }
  }

  // A loop is shown on each of its tasks as a conflict and keeps them from being Ready; its links stay.
  const graph = buildGraph(tasks.flatMap((t) => t.deps.map((d) => [d.id, t.id])));
  const inCycle = new Set();
  for (const cycle of findCycles(graph)) {
    for (const id of cycle) {
      inCycle.add(id);
      byId.get(id).conflicts.push(`dependency cycle: ${cycle.join(", ")}`);
    }
  }

  // Ready: a to-do task whose dependency set is known, with every dependency complete, no unmet gate and no loop.
  // A gate "M3 gate" is met when every other live row of the task's own plan in milestone M3 is a complete task.
  const gateMet = (gate, self, planCode) => {
    const members = (byMilestone.get(mileKey(planCode, /^(M\S+)/.exec(gate)?.[1] ?? "")) ?? []).filter((id) => id !== self);
    return members.length > 0 && members.every((id) => byId.get(id)?.delivery === "complete");
  };
  for (const t of tasks) {
    if (t.status !== "todo" || !sureOf.get(t.id) || planRows.get(t.id)?.superseded || inCycle.has(t.id)) continue;
    if (t.deps.every((d) => byId.get(d.id).delivery === "complete") && t.gates.every((g) => gateMet(g, t.id, planRows.get(t.id)?.plan))) t.delivery = "ready";
  }

  // Needs you: the freshest source's copy of an item wins; ids that are not task rows are dropped. An item the owner
  // answered in Sara is answered from then on, though its line may be ticked later or never (SA-29).
  const needs = [];
  const needKeys = new Set();
  const answered = answeredInSara(overlay);
  for (const r of liveRepos) {
    for (const n of r.parsed.needs) {
      if (needKeys.has(n.key)) continue;
      needKeys.add(n.key);
      const a = n.done ? null : answered.get(n.key);
      needs.push({ ...n, ...(a ? { done: true, answeredAt: a.ms, answer: a.answer } : {}), taskIds: n.taskIds.filter((id) => known.has(id)), blocks: n.blocks.filter((id) => known.has(id)) });
    }
  }
  const followups = [];
  const fuIds = new Set();
  for (const r of liveRepos) {
    for (const f of r.parsed.followups) if (!fuIds.has(f.id)) fuIds.add(f.id), followups.push(f);
  }

  const milestones = (overlay?.milestones ?? [])
    .filter((m) => m && finite(m.ms) && typeof m.label === "string")
    .map((m) => ({ ms: m.ms, label: m.label, kind: typeof m.kind === "string" ? m.kind : "milestone" }));

  const failed = repos.find((r) => r.out.state === "failed");
  const asOf = liveRepos.map((r) => r.live.updatedMs ?? r.live.mtimeMs).filter(finite);
  const wf = p.workspaceFolder;

  return {
    id: p.id,
    name: p.name,
    tz: { name: p.tz?.name ?? null, offsetMin },
    workspaceFolder: wf ? { path: wf.machine ? wf.path : expandHome(wf.path, home), machine: wf.machine ?? null } : null,
    sensitive: Array.isArray(p.sensitive) ? [...p.sensitive] : [],
    repos: repos.map((r) => r.out),
    source: { state: stateOf(repos.map((r) => r.out)), asOfMs: asOf.length ? Math.max(...asOf) : null, error: failed?.out.error ?? null },
    hasSnapshot: src?.snapshotJson != null,
    frontMatter: liveRepos[0]?.parsed.frontMatter ?? {},
    groups,
    tasks,
    needs,
    followups,
    milestones,
    unparsed: liveRepos.reduce((n, r) => n + r.parsed.unparsed, 0),
  };
}

export function buildModel({ registry, sources = {}, overlays = {}, now, home = null }) {
  const projects = (registry?.projects ?? []).map((p) => buildProject(p, sources[p.id], overlays[p.id], now, home));
  return { builtAt: now, projects };
}
