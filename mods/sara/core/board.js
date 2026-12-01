// Board model (design §6.5, §7 Live work): Sessions grouped into the four columns, filtered, ordered, and cut down to
// the fields a row shows. Pure: no IO, no clock (`now` is an argument), no import from Herdr.
//
// A row is built from a whitelist of Session fields. WFC `message` and `action` are not on a Session (core/sessions.js
// wfcView drops them) and are not copied here either, so a row can never carry them.

import { boardColumn } from "./sessions.js";

export const COLUMNS = ["needs", "working", "finished", "idle"];
// The machine filter's value for this Mac (a Session's `machine` is null there). `null` = every machine. An empty
// string can't be a machine name: core/sessions.js reads a name only before a "/" that is not the first character.
export const LOCAL = "";

const arr = (x) => (Array.isArray(x) ? x : []);
const finite = (n) => (Number.isFinite(n) ? n : null);

// The moment a session's current state began, for ordering and for the wait age: when it started waiting (Needs you),
// or WFC's `since` (a working or finished record), else Herdr's status time (a session with no WFC time). Null when
// nothing says.
function sinceOf(s, column) {
  if (column === "needs") return finite(s.waitSinceMs) ?? finite(s.wfc?.since);
  return finite(s.wfc?.since) ?? finite(s.statusSinceMs);
}

// "UI-3 Search palette" for a linked task (the ID alone when the model doesn't know it), "Project session" for a
// session bound to the project with no task, null for a terminal linked to nothing (the view says "Unassigned").
function labelOf(s, projects) {
  if (s.taskKey) {
    const cut = s.taskKey.indexOf(":");
    const projectId = s.taskKey.slice(0, cut);
    const id = s.taskKey.slice(cut + 1);
    const task = arr(projects.find((p) => p?.id === projectId)?.tasks).find((t) => t?.id === id);
    return task?.title ? `${id} ${task.title}` : id;
  }
  return s.role === "project" ? "Project session" : null;
}

export const rowKey = (s) => s.address ?? `wfc:${s.wfc?.sessionId ?? ""}:${s.wfc?.pid ?? ""}`;

// Where a session sits. Needs you is the queue's waiting sessions (design §6.5: "the waiting rows of §6.6"), so a waiting
// session the queue does not hold (an Asked one the owner deferred) is placed by its WFC state instead: finished.
// `held` = the set of row keys the queue holds, or null (no queue given): then Session.column stands.
function placed(s, held) {
  if (s.column !== "needs" || !held || held.has(rowKey(s))) return { column: s.column, waiting: s.waiting ?? null };
  return { column: boardColumn({ ...s, waiting: null }), waiting: null };
}

function rowOf(s, projects, now, held) {
  const readOnly = s.address === null || s.address === undefined;
  const { column, waiting } = placed(s, held);
  const since = sinceOf(s, column);
  const aged = column === "needs" || column === "finished";
  return {
    key: rowKey(s),
    address: s.address ?? null,
    program: s.programName ?? (s.wfc ? "Claude Code" : (s.app ?? "Terminal")),
    label: labelOf(s, projects),
    account: s.account ?? null,
    waitAgeMs: aged && since !== null ? Math.max(0, now - since) : null,
    machine: s.machine ?? null,
    readOnly,
    // where a record that joined no terminal runs: nothing to focus there, so the row says it instead
    runsIn: readOnly ? `runs in ${s.app ?? "another app"}${s.wfc?.tty ? ` ${s.wfc.tty}` : ""}` : null,
    column,
    waiting,
    projectId: s.projectId ?? null,
    taskKey: s.taskKey ?? null,
    inferred: s.link === "branch" || s.link === "name",
    parent: s.parent ?? null,
    app: s.app ?? null,
    sinceMs: since,
  };
}

// Natural order without localeCompare (the mod runtime has no Intl): digit runs compare as numbers, so t2 < t10.
function natural(a, b) {
  const x = String(a).split(/(\d+)/);
  const y = String(b).split(/(\d+)/);
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    if (x[i] === y[i]) continue;
    if (i % 2 === 1) return Number(x[i]) - Number(y[i]) || (x[i] < y[i] ? -1 : 1);
    return x[i] < y[i] ? -1 : 1;
  }
  return x.length - y.length;
}
// Needs you: the longest wait first. Working and Finished: the latest change first (a finished session that sat for a
// week should not hold the top). Unknown times last; ties by address, then key, so the order never shuffles.
function compare(a, b) {
  if (a.column !== b.column) return COLUMNS.indexOf(a.column) - COLUMNS.indexOf(b.column);
  const x = a.sinceMs;
  const y = b.sinceMs;
  if (a.column !== "idle" && x !== y) {
    if (x === null) return 1;
    if (y === null) return -1;
    return a.column === "needs" ? x - y : y - x;
  }
  return natural(a.address ?? a.key, b.address ?? b.key) || natural(a.key, b.key);
}

// sessions: Session[] (adapters/workspace.js `sessions()`). Options: `projects` ([{id, name, tasks: [{id, title}]}], the
// model's), `now` (ms), and the filters: `project` (a project id), `machine` (a machine name, LOCAL for this Mac),
// `app` (a Session's `app`) — each null for "all" — and `unassigned` (only sessions with no task link).
// → {columns: {needs, working, finished, idle}, other, counts: {shown, total}}. `other` holds the sessions outside
// every project (cwd in none), needs first; they never join a column. A project filter leaves them out.
// `queue`: what workspace `queue()` returns ({rows}); the sessions it holds are the ones in Needs you (null: Session.column).
// Each row's `parentAction` is what the "child of" link does (rowAction of the parent's row, found among every session
// whatever the filters), null with no parent or one the Board doesn't know.
export function boardModel(sessions, { projects = [], now = 0, project = null, machine = null, app = null, unassigned = false, queue = null } = {}) {
  const list = arr(sessions).filter(Boolean);
  const held = queue ? new Set(arr(queue.rows).flatMap((r) => arr(r?.sessions).map((x) => rowKey(x.session)))) : null;
  const byAddress = new Map(list.filter((s) => typeof s.address === "string").map((s) => [s.address, s]));
  const keep = (s) =>
    (project == null || s.projectId === project) &&
    (machine == null || (s.machine ?? LOCAL) === machine) &&
    (app == null || s.app === app) &&
    (!unassigned || !s.taskKey);
  const rows = list
    .filter(keep)
    .map((s) => {
      const row = rowOf(s, arr(projects), now, held);
      const parent = row.parent === null ? null : byAddress.get(row.parent);
      return { ...row, parentAction: parent ? rowAction(rowOf(parent, arr(projects), now, held)) : null };
    })
    .sort(compare);
  const columns = { needs: [], working: [], finished: [], idle: [] };
  const other = [];
  for (const row of rows) (row.projectId === null ? other : columns[row.column]).push(row);
  return { columns, other, counts: { shown: rows.length, total: list.length } };
}

// The choices the filter menus offer: every project of the model, and the machines and apps the sessions show.
export function filterOptions(sessions, projects) {
  const list = arr(sessions).filter(Boolean);
  const machines = new Set(list.map((s) => s.machine ?? LOCAL));
  return {
    projects: arr(projects).map((p) => ({ id: p.id, name: p.name ?? p.id })),
    machines: [...machines].sort((a, b) => natural(a, b)).map((id) => ({ id, label: id === LOCAL ? "This Mac" : id })),
    apps: [...new Set(list.map((s) => s.app).filter(Boolean))].sort(natural),
  };
}

// What a click does: a session with no address (a WFC record outside Herdr) does nothing; a child terminal has no pane
// of its own, so it opens in Peek; anything else is brought to the front.
export function rowAction(row) {
  if (!row || row.readOnly || !row.address) return null;
  return row.parent ? "peek" : "focus";
}

// The addresses of the rows shown, column by column and then the Other group: Herdr's agent navigation order.
export function shownOrder(model) {
  return [...COLUMNS.flatMap((c) => model.columns[c]), ...model.other].map((r) => r.address).filter((a) => typeof a === "string");
}
