// The terminal dock (design §5.2, §6.5): which session it shows, how tall it may be, and what Expand and Restore ask of
// the layout. Pure: no IO, no clock (the caller passes `now`), no Herdr.
import { normalizePath } from "./sessions.js";
import { elapsedLabel } from "./time.js";

export const DOCK_ID = "sara-dock";
export const VIEWS_ID = "sara-views";
export const WBS_ID = "sara-wbs";
export const INSPECTOR_ID = "sara-inspector";

export const MIN_PX = 120;
export const STEP_PX = 24;
export const DEFAULT_PX = 240; // layouts/sara.json: sara-dock size
const WINDOW_GAP = 200; // the dock never takes the last 200 px of the window
export const NARROW_BELOW = 1100; // under this width Expand hides the side columns too

const finite = (n) => typeof n === "number" && Number.isFinite(n);
const text = (s) => (typeof s === "string" && s !== "" ? s : null);

// Dock height in whole px: at least MIN_PX and at most `windowH` − 200. A window too short for that range keeps the
// minimum; an unknown window height leaves only the minimum.
export function clampHeight(px, windowH) {
  const wanted = finite(px) ? Math.round(px) : MIN_PX;
  const max = finite(windowH) ? windowH - WINDOW_GAP : Infinity;
  return Math.max(MIN_PX, Math.min(wanted, max));
}

// Up grows the dock and Down shrinks it by 24 px; Home goes to the minimum and End to the maximum (as a slider's
// value does). Any other key → null.
export function nextHeight(px, key, windowH) {
  const at = clampHeight(px, windowH);
  switch (key) {
    case "up": return clampHeight(at + STEP_PX, windowH);
    case "down": return clampHeight(at - STEP_PX, windowH);
    case "home": return MIN_PX;
    case "end": return finite(windowH) ? clampHeight(windowH - WINDOW_GAP, windowH) : at;
    default: return null;
  }
}

// The bar's height text, each number beside its bound: "312 px · 120–700" (max = window height − 200), or
// "312 px · min 120" while the window's height is unknown. A window too short for the range keeps the minimum.
export function heightLabel(px, windowH) {
  const max = finite(windowH) ? Math.max(MIN_PX, windowH - WINDOW_GAP) : null;
  return `${px} px · ${max === null ? `min ${MIN_PX}` : `${MIN_PX}–${max}`}`;
}

// Which bar buttons answer a click. Restore stays on while docked: it shows the views and resizes to the stored height,
// so one press always returns the owner to the docked layout.
export function buttonStates({ session, mode }) {
  const has = Boolean(session);
  return { show: has, peek: has, expand: mode !== "expanded", restore: true };
}

// The empty state's actions (nothing to dock): a task selected → Start it; only a project → Resume its session; either
// way Link an existing terminal. Nothing selected offers nothing.
export function emptyActions(sel) {
  const taskKey = text(sel?.taskKey);
  const projectId = text(sel?.projectId) ?? (taskKey ? taskKey.split(":")[0] : null);
  if (!projectId) return [];
  return [taskKey ? { id: "start", label: "Start" } : { id: "resume", label: "Resume" }, { id: "link", label: "Link" }];
}

// "harbor:UI-3" → "UI-3". A task key is `<projectId>:<ID>` and an ID holds no colon.
export function taskIdOf(taskKey) {
  const s = text(taskKey);
  const i = s ? s.indexOf(":") : -1;
  return i >= 0 ? s.slice(i + 1) : s;
}

// design §6.5 precedence of a task link; an inferred one (branch, name) is weaker than a label or a binding
const LINK_RANK = { label: 0, binding: 1, branch: 2, name: 3 };

// The binding most recently seen on this session's address, 0 when none: it breaks ties between equal links.
function seenMs(session, bindings) {
  let ms = 0;
  for (const b of Array.isArray(bindings) ? bindings : []) {
    if (b?.status !== "active" || b.address !== session.address || (b.machine ?? null) !== (session.machine ?? null)) continue;
    if (finite(b.lastSeenMs) && b.lastSeenMs > ms) ms = b.lastSeenMs;
  }
  return ms;
}

function best(candidates, bindings) {
  let top = null;
  let topKey = null;
  for (const s of candidates) {
    const key = [LINK_RANK[s.link] ?? 9, -seenMs(s, bindings)];
    if (!topKey || key[0] < topKey[0] || (key[0] === topKey[0] && key[1] < topKey[1])) {
      top = s;
      topKey = key;
    }
  }
  return top;
}

// A live terminal whose cwd is one of the project's folders (its workspace folder or its first repo's main checkout:
// the folder Resume starts in; `folders[projectId]`). Never a subfolder, another task's session, a terminal on another
// machine or a read-only record.
function cwdSession(docked, projectId, folders, bindings) {
  const roots = (Array.isArray(folders?.[projectId]) ? folders[projectId] : []).map(normalizePath).filter(Boolean);
  if (!roots.length) return null;
  return best(docked.filter((s) => s.projectId === projectId && !s.taskKey && !s.machine && roots.includes(normalizePath(s.cwd))), bindings);
}

// What the dock shows for the selection (design §6.5, §5.2): the task's own session, else the project session (a bound
// one, else a terminal sitting in the project's folder: `via: "cwd"`, an inference), else nothing. A read-only session
// (no address: an unjoined WFC record) is never docked, whatever it claims.
// → {session, label: "<ID>" | "Project session" | null, via?: "cwd"}.
export function dockTarget(sel, sessions, bindings, folders) {
  const docked = (Array.isArray(sessions) ? sessions : []).filter((s) => s && text(s.address));
  const taskKey = text(sel?.taskKey);
  if (taskKey) {
    const own = best(docked.filter((s) => s.taskKey === taskKey), bindings);
    if (own) return { session: own, label: taskIdOf(taskKey) };
  }
  const projectId = text(sel?.projectId) ?? (taskKey ? taskKey.split(":")[0] : null);
  if (projectId) {
    const project = best(docked.filter((s) => s.role === "project" && s.projectId === projectId), bindings);
    if (project) return { session: project, label: "Project session" };
    const byFolder = cwdSession(docked, projectId, folders, bindings);
    if (byFolder) return { session: byFolder, label: "Project session", via: "cwd" };
  }
  return { session: null, label: null };
}

const STATUS = { needs: "Needs you", working: "Working", finished: "Finished", idle: "Idle" };

// The dock bar's fields for a session: address, machine, checkout, status, account, wait age.
export function dockFields(session, { now, home }) {
  const cwd = text(session?.cwd);
  const checkout = cwd && text(home) && (cwd === home || cwd.startsWith(`${home}/`)) ? `~${cwd.slice(home.length)}` : cwd;
  const waiting = session?.column === "needs" || session?.column === "finished";
  return {
    address: session?.address ?? null,
    machine: text(session?.machine) ?? "this Mac",
    checkout,
    branch: text(session?.branch),
    status: STATUS[session?.column] ?? STATUS.idle,
    account: text(session?.account),
    waitAge: waiting && finite(session?.waitSinceMs) && finite(now) ? elapsedLabel(now - session.waitSinceMs) : null,
    inferred: session?.link === "branch" || session?.link === "name",
  };
}

// `sara.dock` = {mode: "docked"|"expanded", px, terminal, hidden}: the selection-level state (Shared contracts) plus the
// ids Expand hid, so Restore shows exactly those. A missing or odd value reads as docked at the layout's own height.
export function readDock(raw) {
  const o = raw && typeof raw === "object" ? raw : {};
  return {
    mode: o.mode === "expanded" ? "expanded" : "docked",
    px: finite(o.px) ? o.px : DEFAULT_PX,
    terminal: text(o.terminal),
    hidden: Array.isArray(o.hidden) ? o.hidden.filter((id) => typeof id === "string") : [],
  };
}

// Expand: the views hide and the dock takes the work column; in a window under 1,100 px the side columns hide as well,
// except an inspector the owner already closed. Hiding alone is not enough: the dock is sized in px, and it kept that
// height with an empty band below (O-3 live gate), so it is resized to a weight, which takes what fixed siblings leave
// (AGENTS.md, layout nodes). Restore gives it its px back. → {dock, commands: [[name, args]]}.
export function expandDock(dock, { windowW, terminal = null, inspector = true } = {}) {
  const d = readDock(dock);
  if (d.mode === "expanded") return { dock: d, commands: [] };
  const hidden = [VIEWS_ID];
  if (finite(windowW) && windowW < NARROW_BELOW) {
    hidden.push(WBS_ID);
    if (inspector) hidden.push(INSPECTOR_ID);
  }
  return {
    dock: { mode: "expanded", px: d.px, terminal: text(terminal), hidden },
    commands: [...hidden.map((id) => ["layout.hide", { id }]), ["layout.resize", { id: DOCK_ID, weight: 1 }]],
  };
}

// Restore: show what Expand hid, then give the dock its stored height back. On a docked dock it still shows the views
// and resizes (the views may have been hidden by hand, or by an Expand that failed half way), so one Restore always
// returns the docked layout; showing what is already shown is harmless.
export function restoreDock(dock, { windowH } = {}) {
  const d = readDock(dock);
  const px = clampHeight(d.px, windowH);
  const show = d.mode === "expanded" ? d.hidden : [VIEWS_ID];
  return {
    dock: { mode: "docked", px, terminal: d.terminal, hidden: [] },
    commands: [...show.map((id) => ["layout.show", { id }]), ["layout.resize", { id: DOCK_ID, px }]],
  };
}

// A height key on the docked bar. → {dock, commands} or null (expanded, or not a height key).
export function resizeDock(dock, key, { windowH } = {}) {
  const d = readDock(dock);
  if (d.mode !== "docked") return null;
  const px = nextHeight(d.px, key, windowH);
  if (px === null) return null;
  return { dock: { ...d, px }, commands: [["layout.resize", { id: DOCK_ID, px }]] };
}

