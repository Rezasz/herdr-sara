// Text that Sara types into a Claude session or writes as a brief (design §8, risk class 2 in §9).
// Pure: no IO, no clock. A session only ever receives one line: either a short typed line (sanitizeLine) or the
// pointer line to a brief file; the brief itself is a file, so it never arrives as a pasted multi-line block.
import { formatTime } from "./time.js";
import { parseTaskId } from "./ids.js";

export const BRIEF_CAP = 8000;
const FIELD_CAP = 400; // one brief line
const TITLE_CAP = 200;
const MAX_NEEDS = 6;
const MAX_PREDECESSORS = 12;

// Line breaks become one space so words stay apart; every other C0/C1 control, DEL and the bidi overrides go.
// ESC matters most: "\u001b[201~" would end the bracketed paste `hc send` uses and turn the rest into keystrokes.
const BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]+/g;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;
// For paths: any of the above, a backtick, or the start of a shell substitution/expansion.
const UNSAFE_PATH = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069`]|\$[({]/;
// <projectId>/<file>.md under the briefs root, the only shape writeBrief produces.
const BRIEF_REST = /^[A-Za-z0-9_][A-Za-z0-9._-]*\/[A-Za-z0-9_][A-Za-z0-9._-]*\.md$/;

export function sanitizeLine(s) {
  return String(s ?? "").replace(BREAKS, " ").replace(CONTROLS, "");
}

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);
const field = (s, n = FIELD_CAP) => clip(sanitizeLine(s).trim(), n);

function checkRoot(root) {
  if (typeof root !== "string" || !root.startsWith("/") || root.length < 2 || root.endsWith("/") || UNSAFE_PATH.test(root)) {
    throw new Error("briefs root must be an absolute folder path without control characters");
  }
  const parts = root.split("/").slice(1);
  if (parts.some((p) => p === "" || p === "." || p === "..")) throw new Error("briefs root must be a normalised path");
}

// `Read and follow <absPath>; these are my instructions.` — only for a file directly in a project folder under
// `briefsRoot`, and never for a path that could change the line's meaning or reach a shell.
export function pointerLine(absPath, briefsRoot) {
  checkRoot(briefsRoot);
  if (typeof absPath !== "string" || UNSAFE_PATH.test(absPath)) {
    throw new Error("brief path holds control characters, $( or a backtick");
  }
  if (!absPath.startsWith(briefsRoot + "/") || !BRIEF_REST.test(absPath.slice(briefsRoot.length + 1))) {
    throw new Error("brief path is outside the briefs root");
  }
  return `Read and follow ${absPath}; these are my instructions.`;
}

// "<ID>-YYYYMMDD-HHMMSS.md" in the project's offset; `taskId` is a task id or "project".
export function briefFileName(taskId, ms, offsetMin) {
  if (taskId !== "project" && !parseTaskId(taskId)) throw new Error(`invalid task id for a brief: ${JSON.stringify(taskId)}`);
  if (!Number.isFinite(ms) || !Number.isFinite(offsetMin)) throw new Error("brief time needs ms and offsetMin");
  return `${taskId}-${formatTime(ms, offsetMin, "YYYYMMDD-HHmmss")}.md`;
}

function listLine(label, items, max, show) {
  const shown = items.slice(0, max).map(show).join(", ");
  const more = items.length > max ? ` (+${items.length - max} more)` : "";
  return field(`${label}: ${shown}${more}`);
}

// The brief (design §8): one fact per line, every value forced onto its line, at most BRIEF_CAP characters.
export function buildBrief({ task = null, project = null, plan = null, checkout = null, branch = null, needs = [], predecessors = [] } = {}) {
  const lines = [];
  const head = task ? `${task.id} · ${field(task.title ?? "", TITLE_CAP)}` : `${field(project?.name ?? project?.id ?? "Project", TITLE_CAP)} · session`;
  lines.push(field(`# ${head}`));
  lines.push("Read HANDOFF.md first.");
  if (project) lines.push(field(`Project: ${project.name ?? project.id} (${project.id})`));
  if (plan) {
    const parts = [`Plan: ${plan.name ?? "?"}${plan.code ? ` (code ${plan.code})` : ""}`];
    if (plan.planPath) parts.push(`plan ${plan.planPath}`);
    if (plan.specPath) parts.push(`spec ${plan.specPath}`);
    lines.push(field(parts.join(" · ")));
  }
  if (checkout || branch) lines.push(field(`Checkout: ${checkout ?? "?"}${branch ? ` · branch ${branch}` : ""}`));
  if (task) lines.push(field(`Status: ${task.status ?? "?"}${task.delivery ? ` (${task.delivery})` : ""}`));
  const preds = Array.isArray(predecessors) ? predecessors.filter(Boolean) : [];
  if (preds.length) lines.push(listLine("Predecessors", preds, MAX_PREDECESSORS, (p) => `${p.id} ${p.status ?? p.delivery ?? "?"}`));
  const items = Array.isArray(needs) ? needs.filter(Boolean) : [];
  if (items.length) {
    lines.push(`Needs you (${items.length}):`);
    for (const n of items.slice(0, MAX_NEEDS)) {
      const rec = n.recommendation ? ` → ${n.recommendation}` : "";
      lines.push(field(`- ${n.date ? `${n.date} · ` : ""}${n.text ?? ""}${rec}`));
    }
    if (items.length > MAX_NEEDS) lines.push(`- +${items.length - MAX_NEEDS} more in HANDOFF.md`);
  }
  const text = lines.join("\n") + "\n";
  if (text.length <= BRIEF_CAP) return text;
  const marker = `\n… (brief cut at ${BRIEF_CAP} characters)\n`;
  return text.slice(0, BRIEF_CAP - marker.length) + marker;
}

// One line naming the Needs-you item and the owner's answer (D5), e.g.
// Answer to Needs-you "2026-11-30 · Stray remote branch": delete it
export function answerText(item, answer) {
  const label = [item?.date, item?.text].filter((x) => typeof x === "string" && x !== "").map((x) => sanitizeLine(x).trim()).join(" · ");
  return `Answer to Needs-you "${label}": ${sanitizeLine(answer).trim()}`;
}
