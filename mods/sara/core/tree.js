// The WBS tree (projects → groups → tasks) and the text rules of the header and status bar. Pure: no IO, no clock
// (`now` is an argument wherever time matters), nothing imported from "herdr" or "gpui-kit", so Node tests load it.
// The bar helpers live here because SA-7's file list names no other core file; they take plain values.
import { byFresh } from "./model.js";
import { formatTime, parseStamp } from "./time.js";

export const DELIVERY_TEXT = {
  planned: "Planned",
  ready: "Ready",
  in_progress: "In progress",
  in_review: "In review",
  blocked: "Blocked",
  complete: "Done",
};

const STAMP = "D MMM HH:mm";
const HANDOFF_BOUND_KB = 25;

// ---- rows ---------------------------------------------------------------------------------------------------------

export const groupKey = (project, group) => `${project.id}#${group.id}`;

// `expanded`: the keys of the open projects and groups (a Set or an array); null or undefined = everything open.
function isOpen(expanded, key) {
  if (expanded == null) return true;
  return expanded instanceof Set ? expanded.has(key) : expanded.includes(key);
}

// Open decisions, per task id (an item that names two tasks counts once on each) and per project.
function openItems(project) {
  return (project.needs ?? []).filter((n) => n && !n.done);
}

// A task's time: done shows its finish; active, review and fix show their start; everything else none.
function taskTime(task, offsetMin) {
  const ms = task.delivery === "complete" ? task.finished : task.delivery === "in_progress" || task.delivery === "in_review" ? task.started : null;
  return Number.isFinite(ms) ? formatTime(ms, offsetMin, STAMP) : null;
}

const matches = (task, needle) =>
  [task.id, task.title, DELIVERY_TEXT[task.delivery] ?? task.status].some((s) => typeof s === "string" && s.toLowerCase().includes(needle));

// Rows of the WBS, depth-first in model order. A row is {kind: "project"|"group"|"task", key, depth, parent, projectId,
// label, id, delivery, openNeeds, waiting, progress: {done, total}, time, expanded}. `expanded` is true/false on
// projects and groups and null on tasks. `queue` (buildQueue's result) says which tasks have a waiting session.
// A filter keeps the tasks whose id, title or delivery text contain it, with the rows above them, all open.
export function wbsRows(model, { expanded = null, filter = "", queue = null } = {}) {
  const needle = String(filter ?? "").trim().toLowerCase();
  const waitingTasks = new Set();
  const waitingProjects = new Set();
  for (const row of queue?.rows ?? []) {
    for (const s of row.sessions ?? []) {
      const taskKey = s.session?.taskKey ?? row.taskKey ?? null;
      const projectId = s.session?.projectId ?? row.projectId ?? null;
      if (taskKey) waitingTasks.add(taskKey);
      if (projectId) waitingProjects.add(projectId);
    }
  }

  const rows = [];
  for (const project of model?.projects ?? []) {
    const offsetMin = project.tz?.offsetMin ?? 0;
    const items = openItems(project);
    const byTask = new Map(); // task id → open items naming it
    for (const item of items) for (const id of new Set(item.taskIds ?? [])) byTask.set(id, (byTask.get(id) ?? 0) + 1);
    const taskById = new Map(project.tasks.map((t) => [t.id, t]));

    const groupRows = [];
    for (const group of project.groups ?? []) {
      const tasks = group.taskIds.map((id) => taskById.get(id)).filter(Boolean);
      const shown = needle ? tasks.filter((t) => matches(t, needle)) : tasks;
      if (needle && shown.length === 0) continue;
      const key = groupKey(project, group);
      const open = needle ? true : isOpen(expanded, key);
      const ids = new Set(tasks.map((t) => t.id));
      const gRow = {
        kind: "group",
        key,
        depth: 1,
        parent: project.id,
        projectId: project.id,
        label: group.name,
        id: group.code ?? null,
        delivery: null,
        openNeeds: items.filter((n) => (n.taskIds ?? []).some((id) => ids.has(id))).length,
        waiting: tasks.some((t) => waitingTasks.has(t.key)),
        progress: { done: tasks.filter((t) => t.delivery === "complete").length, total: tasks.length },
        time: null,
        expanded: open,
      };
      groupRows.push(gRow);
      if (!open) continue;
      for (const t of shown) {
        groupRows.push({
          kind: "task",
          key: t.key,
          depth: 2,
          parent: key,
          projectId: project.id,
          label: t.title,
          id: t.id,
          delivery: t.delivery,
          openNeeds: byTask.get(t.id) ?? 0,
          waiting: waitingTasks.has(t.key),
          progress: { done: t.delivery === "complete" ? 1 : 0, total: 1 },
          time: taskTime(t, offsetMin),
          expanded: null,
        });
      }
    }
    if (needle && groupRows.length === 0) continue;

    const open = needle ? true : isOpen(expanded, project.id);
    rows.push({
      kind: "project",
      key: project.id,
      depth: 0,
      parent: null,
      projectId: project.id,
      label: project.name,
      id: project.id,
      delivery: null,
      openNeeds: items.length,
      waiting: waitingProjects.has(project.id),
      progress: { done: project.tasks.filter((t) => t.delivery === "complete").length, total: project.tasks.length },
      time: null,
      expanded: open,
    });
    if (open) rows.push(...groupRows);
  }
  return rows;
}

// Rows that can open and close: the keys of every project and group.
export function containerKeys(model) {
  const keys = [];
  for (const p of model?.projects ?? []) {
    keys.push(p.id);
    for (const g of p.groups ?? []) keys.push(groupKey(p, g));
  }
  return keys;
}

// The next `expanded` after opening or closing one row; from "everything open" (null) it lists all the others.
export function toggleKey(model, expanded, key) {
  const open = new Set(expanded == null ? containerKeys(model) : expanded);
  if (open.has(key)) open.delete(key);
  else open.add(key);
  return open;
}

// ---- keyboard -----------------------------------------------------------------------------------------------------

// The key of the row after (dir > 0, "next", "down") or before (dir < 0, "prev", "up") `key`. The ends hold. With no
// cursor, next is the first row and prev the last.
export function nextKey(rows, key, dir) {
  if (!rows.length) return null;
  const back = typeof dir === "number" ? dir < 0 : dir === "prev" || dir === "up";
  const i = rows.findIndex((r) => r.key === key);
  if (i < 0) return (back ? rows[rows.length - 1] : rows[0]).key;
  return rows[Math.max(0, Math.min(rows.length - 1, i + (back ? -1 : 1)))].key;
}

// What a keystroke does at the cursor: {move: key}, {toggle: key, open}, {activate: key} or null.
// Up/Down move; Left closes an open row, else goes to the parent; Right opens a closed row, else goes to its first
// child; Enter activates; Home/End jump. A chord with a modifier ("shift-down") is not handled.
export function keyAction(rows, key, keystroke) {
  if (!rows.length) return null;
  const at = rows.findIndex((r) => r.key === key);
  const row = at < 0 ? null : rows[at];
  switch (keystroke) {
    case "down":
      return { move: nextKey(rows, key, "next") };
    case "up":
      return { move: nextKey(rows, key, "prev") };
    case "home":
      return { move: rows[0].key };
    case "end":
      return { move: rows[rows.length - 1].key };
    case "enter":
      return row ? { activate: row.key } : null;
    case "left":
      if (!row) return null;
      if (row.expanded === true) return { toggle: row.key, open: false };
      return row.parent ? { move: row.parent } : null;
    case "right":
      if (!row || row.expanded === null) return null;
      if (row.expanded === false) return { toggle: row.key, open: true };
      return rows[at + 1]?.parent === row.key ? { move: rows[at + 1].key } : null;
    default:
      return null;
  }
}

// The next `sara.sel` after activating a row. A task selects itself, a project selects the project (and no task),
// a group is no selection (null). The view, section and source stay as they were.
export function applySelection(sel, row) {
  if (row.kind === "task") return { ...(sel ?? {}), projectId: row.projectId, taskKey: row.key };
  if (row.kind === "project") return { ...(sel ?? {}), projectId: row.projectId, taskKey: null };
  return null;
}

// Rail mode: up to two letters, one per word.
export function initials(name) {
  const words = String(name ?? "").trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  return words.slice(0, 2).map((w) => w[0].toUpperCase()).join("");
}

// What a click on a row does: {select, toggle}. A project row only selects (the chevron opens and closes it, so picking
// a project never folds its tasks away); a group has nothing to select, so a click opens or closes it; a task selects.
export function clickActions(row, onChevron = false) {
  if (row.kind === "task") return { select: true, toggle: false };
  if (row.kind === "group") return { select: false, toggle: true };
  return onChevron ? { select: false, toggle: true } : { select: true, toggle: false };
}

// Keys of the containers above `key`, nearest first: a task's group then its project, a group's project.
function ancestorKeys(model, key) {
  for (const p of model?.projects ?? []) {
    if (key === p.id) return [];
    const byId = new Map((p.tasks ?? []).map((t) => [t.id, t]));
    for (const g of p.groups ?? []) {
      const gk = groupKey(p, g);
      if (key === gk) return [p.id];
      if (g.taskIds.some((id) => byId.get(id)?.key === key)) return [gk, p.id];
    }
  }
  return [];
}

// The cursor to act from: `key` when its row is on screen, else the nearest ancestor that is (a task inside a closed
// group acts from the group). A key the model no longer has stays as it is.
export function visibleCursor(rows, model, key) {
  if (key == null || rows.some((r) => r.key === key)) return key;
  return ancestorKeys(model, key).find((k) => rows.some((r) => r.key === k)) ?? key;
}

// Whether a row is drawn as the selected one. The tree lights the selected task (or the project when no task is
// selected); the rail has only project tiles, so it lights the selected task's project.
export function isSelected(row, sel, { rail = false } = {}) {
  if (row.kind === "task") return row.key === sel?.taskKey;
  if (row.kind !== "project") return false;
  return rail ? row.projectId === sel?.projectId : row.key === sel?.projectId && !sel?.taskKey;
}

// The next `sara.sel` after a header tab or the need-you button. The section is one-shot: a tab click clears it, only
// the need-you button names one ("decisions").
export function tabSelection(sel, view, section = null) {
  return { ...(sel ?? {}), view, section: section ?? null };
}

// ---- header and status bar text -----------------------------------------------------------------------------------

// counts = buildQueue(...).counts: total rows = session rows + decision-only rows.
export function needsText(counts) {
  const total = counts?.total ?? 0;
  if (total <= 0) return { headline: "Nothing needs you", split: "" };
  const part = (n, one) => (n > 0 ? `${n} ${one}${n === 1 ? "" : "s"}` : null);
  return {
    headline: `${total} ${total === 1 ? "needs" : "need"} you`,
    split: [part(counts.decisions, "decision"), part(counts.sessions, "session")].filter(Boolean).join(" · "),
  };
}

// `36.2 KB / 25 KB`: the size always sits beside its bound; `over` is true only past it (1 KB = 1024 bytes).
export function handoffSize(bytes) {
  if (!Number.isFinite(bytes)) return null;
  return { text: `${(bytes / 1024).toFixed(1)} KB / ${HANDOFF_BOUND_KB} KB`, over: bytes > HANDOFF_BOUND_KB * 1024 };
}

const SOURCE = {
  live: ["Live source", "mint"],
  snapshot: ["Report snapshot", "cobalt"],
  offline: ["Offline with last known data", "amber"],
  failed: ["Refresh failed", "red"],
  none: ["No source configured", "neutral"],
};

const shortStamp = (ms, offsetMin) => (Number.isFinite(ms) ? formatTime(ms, offsetMin, STAMP) : "");

// A snapshot's `asOf` ("2026-12-01T04:59+04:00") in UTC ms; a bare time takes the project's offset.
export function snapshotAsOfMs(snapshot, offsetMin) {
  return parseStamp(snapshot?.asOf, offsetMin)?.ms ?? null;
}

// The source a project shows: {text, tone, asOf}. `source` is the owner's choice (sara.sel.source); the snapshot wins
// only when the project has one. `snapshotMs` is the snapshot's own time.
export function sourceLabel(project, source, snapshotMs = null) {
  const offsetMin = project?.tz?.offsetMin ?? 0;
  if (source === "snapshot" && project?.hasSnapshot) return { text: SOURCE.snapshot[0], tone: SOURCE.snapshot[1], asOf: shortStamp(snapshotMs, offsetMin) };
  const [text, tone] = SOURCE[project?.source?.state] ?? SOURCE.none;
  return { text, tone, asOf: shortStamp(project?.source?.asOfMs, offsetMin) };
}

// The repo whose shown HANDOFF is the freshest, ranked by the model's own comparator: {repo, live}, or null when none is
// shown. For display only: an offline or failed repo shows the HANDOFF it last read (`lastGood`), which nothing may act on.
export function primaryLive(project) {
  const live = (project?.repos ?? []).map((repo, index) => ({ repo, live: repo.lastGood ?? repo.live, index })).filter((c) => c.live);
  live.sort(byFresh);
  return live.length ? { repo: live[0].repo, live: live[0].live } : null;
}

const trimSlash = (p) => String(p).replace(/\/+$/, "");

// "from <worktree folder>" when the live HANDOFF is not in the repo's main checkout, else null.
export function fromCheckout(project) {
  const pick = primaryLive(project);
  if (!pick || trimSlash(pick.live.checkout) === trimSlash(pick.repo.root)) return null;
  return `from ${trimSlash(pick.live.checkout).split("/").pop()}`;
}

// machines() = [{name: string|null, layout: "loading"|"ready"|"unavailable"}]; null names this computer.
export function machineLabel(machines) {
  if (!machines?.length) return { text: "No machines", tone: "neutral" };
  const text = machines.map((m) => `${m.name ?? "This Mac"} ${m.layout}`).join(" · ");
  const tone = machines.some((m) => m.layout === "unavailable") ? "amber" : machines.every((m) => m.layout === "ready") ? "mint" : "neutral";
  return { text, tone };
}

// The Dock badge follows the total of what needs the owner: set on a change, cleared at zero. `prev` is the last
// total this copy set (null = none yet, so a zero total has nothing to clear).
export function badgeChange(prev, total) {
  const text = total > 0 ? String(total) : null;
  return { changed: total !== (prev ?? 0), text, next: total };
}
