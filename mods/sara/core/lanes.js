// Agent lanes (design §7, M3): a task's subagents, read from Claude's meta files, the transcript's mtime and the last
// line of a scratch `progress.md`. Pure: no IO, no clock (callers pass `now`). Everything a meta file, a progress file
// or a path says is data: it goes through safeText (control characters and bidi marks out, ZWNJ kept) and is cut.
import { extractTaskIds } from "./ids.js";
import { safeText } from "./launch-view.js";

export const SILENT_MS = 10 * 60_000; // no transcript write for this long: silent
export const MAX_AGENTS = 3; // "running agents n / 3"
// What one project's read may touch: the newest session folders, their meta files, and the tail of a progress file.
export const LIMITS = { sessions: 20, metas: 200, progressBytes: 4096, progressFiles: 40 };

const MIN = 60_000;
const finite = (n) => typeof n === "number" && Number.isFinite(n);
const text = (x, cap) => (typeof x === "string" && x !== "" ? safeText(x, cap) || null : null);

// Claude's folder for a cwd: every character outside [A-Za-z0-9] becomes "-" (measured, Claude Code 2.1.326).
export const encodeCwd = (path) => String(path).replace(/[^A-Za-z0-9]/g, "-");

// → "handed back" | "orphaned" | "silent" | "running". A lane that handed back is done whatever else is true; an
// unfinished lane whose parent session is gone is orphaned (`parentAlive: false`; null = not known, never claimed gone).
export function laneState({ finished, mtimeMs, parentAlive }, now) {
  if (finished === true) return "handed back";
  if (parentAlive === false) return "orphaned";
  if (finite(mtimeMs) && finite(now) && now - mtimeMs >= SILENT_MS) return "silent";
  return "running";
}

// A meta file's text → {agentType, description, model, effort, finished} or null when it is not an object. Only
// `finished: true` hands back (`null`, absent or anything else is a lane still going). `model` falls back to the model
// the effort pick named.
export function parseMeta(raw) {
  let o;
  try {
    o = JSON.parse(raw);
  } catch {
    return null;
  }
  if (o === null || typeof o !== "object" || Array.isArray(o)) return null;
  return {
    agentType: text(o.agentType, 40),
    description: text(o.description, 80),
    model: text(o.model, 40) ?? text(o.pickedEffortModel, 40),
    effort: text(o.effort, 20),
    finished: o.finished === true,
  };
}

// The task a lane belongs to: the first id in its label that is in the project's Tasks table, else none.
export function taskIdFor(description, known) {
  if (!known || typeof description !== "string") return null;
  return extractTaskIds(description, known)[0] ?? null;
}

// Scratch folders are named `<id>`, `<id>-review`, `<id>-fix1`: the id (lower case, the way the owner writes both) and
// which run of that task it holds. Other names are not task folders.
const SCRATCH = /^([a-z][a-z0-9]{0,5}-[a-z]?\d+[a-z]{0,2})(?:-(.*))?$/i;
export function scratchRef(name) {
  const m = SCRATCH.exec(String(name));
  if (!m) return null;
  const rest = m[2];
  const kind = rest === undefined || rest === "" || /^impl/i.test(rest) ? "implement" : /^(re-?)?review/i.test(rest) ? "review" : /^fix/i.test(rest) ? "fix" : "other";
  return { id: m[1].toLowerCase(), kind };
}

// The run a lane is, from its label: the same three kinds as the folder names.
export function kindOf(description) {
  const d = String(description ?? "");
  return /review/i.test(d) ? "review" : /\bfix/i.test(d) ? "fix" : "implement";
}

// The last non-empty line of a progress file's tail, one bullet or checkbox marker off. `cut`: the text starts mid-file,
// so its first line is partial and is not used.
export function lastLine(raw, { cut = false, cap = 160 } = {}) {
  const lines = String(raw ?? "").split(/\r?\n/);
  if (cut) lines.shift();
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = safeText(lines[i].replace(/^\s*(?:[-*+]\s+)?(?:\[[ xX]\]\s+)?/, ""), cap);
    if (t !== "") return t;
  }
  return "";
}

const RANK = { running: 0, silent: 1, orphaned: 2, "handed back": 3 };

// entries: [{agentId, sessionId, meta (parseMeta), metaMtimeMs, transcriptMtimeMs, parentMtimeMs}].
// liveSessionIds: a Set of the live parent sessions, or null when not known. `progress(taskId, kind)` →
// {text, mtimeMs} | null. → lanes, running first, then the most recently written.
export function buildLanes({ entries, liveSessionIds = null, knownIds, progress = () => null, now }) {
  const out = [];
  for (const e of entries) {
    if (!e?.meta) continue;
    const mtimeMs = finite(e.transcriptMtimeMs) ? e.transcriptMtimeMs : finite(e.metaMtimeMs) ? e.metaMtimeMs : null;
    const parentFresh = finite(e.parentMtimeMs) && now - e.parentMtimeMs < SILENT_MS;
    const parentAlive = liveSessionIds?.has?.(e.sessionId) || parentFresh ? true : liveSessionIds ? false : null;
    const taskId = taskIdFor(e.meta.description, knownIds);
    const p = taskId ? progress(taskId, kindOf(e.meta.description)) : null;
    out.push({
      agentId: e.agentId,
      sessionId: e.sessionId,
      taskId,
      agentType: e.meta.agentType,
      model: e.meta.model,
      effort: e.meta.effort,
      description: e.meta.description,
      state: laneState({ finished: e.meta.finished, mtimeMs, parentAlive }, now),
      lastProgress: p?.text ? p.text : null,
      progressAgeMs: p && finite(p.mtimeMs) ? Math.max(0, now - p.mtimeMs) : null,
      ageMs: mtimeMs === null ? null : Math.max(0, now - mtimeMs),
    });
  }
  return out.sort((a, b) => RANK[a.state] - RANK[b.state] || (a.ageMs ?? Infinity) - (b.ageMs ?? Infinity) || (String(a.agentId) < String(b.agentId) ? -1 : String(a.agentId) > String(b.agentId) ? 1 : 0));
}

export const lanesOfSession = (lanes, sessionId) => (typeof sessionId === "string" && sessionId !== "" ? lanes.filter((l) => l.sessionId === sessionId) : []);
export const lanesOfTask = (lanes, taskId) => (typeof taskId === "string" ? lanes.filter((l) => l.taskId === taskId) : []);

// "running agents n / 3": a silent lane still holds its place (it may be in a long tool run); orphaned and handed-back
// lanes do not.
export function agentsInUse(lanes) {
  const running = lanes.filter((l) => l.state === "running").length;
  const silent = lanes.filter((l) => l.state === "silent").length;
  return { running, silent, used: running + silent };
}

// Ready tasks (delivery "ready") with no lane at work and no session of their own: "Ready, not dispatched".
export function readyNotDispatched(project, lanes, sessions) {
  const busy = new Set(lanes.filter((l) => l.state === "running" || l.state === "silent").map((l) => l.taskId));
  const held = new Set((sessions ?? []).map((s) => s?.taskKey).filter(Boolean));
  return (project?.tasks ?? []).filter((t) => t.delivery === "ready" && !busy.has(t.id) && !held.has(t.key)).map((t) => t.id);
}

// "silent 14 min" and the like, for the views.
export function stateText(lane) {
  if (lane.state !== "silent") return lane.state;
  return `silent ${Math.floor((lane.ageMs ?? SILENT_MS) / MIN)} min`;
}

// What `herdr-app check` and the check workspace show: the four states, under the check model's sessions.
export const SAMPLE_LANES = [
  { agentId: "check-a1", sessionId: "check-0001", taskId: "UI-3", agentType: "implementer", model: "opus", effort: "high", description: "UI-3 implement: search palette", state: "running", lastProgress: "tests green, wiring the palette", progressAgeMs: 90_000, ageMs: 120_000 },
  { agentId: "check-a2", sessionId: "check-0001", taskId: "UI-2", agentType: "reviewer", model: null, effort: null, description: "UI-2 review: note list", state: "silent", lastProgress: "reading the editor diff", progressAgeMs: 16 * MIN, ageMs: 14 * MIN },
  { agentId: "check-a3", sessionId: "check-0002", taskId: "API-1", agentType: "reviewer", model: "opus", effort: "max", description: "API-1 review (security)", state: "handed back", lastProgress: "APPROVE, 2 minors", progressAgeMs: 3 * 60 * MIN, ageMs: 3 * 60 * MIN },
  { agentId: "check-a4", sessionId: "gone-0009", taskId: "API-2", agentType: "implementer", model: null, effort: "high", description: "API-2 fix 1", state: "orphaned", lastProgress: null, progressAgeMs: null, ageMs: 50 * MIN },
];
