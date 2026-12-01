// Answering a Needs-you row (design §6.6, D5; risk class 2). The owner's decision is recorded in Sara's store first,
// then exactly one explicit delivery: typed into a Claude session through the send gate (adapters/send.js), or written
// to the HANDOFF.md the item came from by a guarded write that changes that item's line and nothing else. A refused
// delivery is reported, never followed by the other one: the owner chooses again. Defer and "Request more evidence"
// change only the store.
//
// Order of every delivery: checks on what Sara sees now (no IO: the row still in the live queue, the session's WFC
// record unchanged since the dialog opened) → the decision into the store → the checks right before acting (Sara's view
// of the session and the terminal's fresh record; the file read again, and not a symbolic link) → the send or the write
// → its outcome into the store.
//
// What never leaves here: a WFC record's `message` and `action` (only the session fields named in sessionRef and the
// gate are read), and HANDOFF content (the store keeps an item's key, file and line; a brief names the item by its
// place, not its words).
import { labelsMatch } from "../core/binding.js";
import { answerText, briefFileName, pointerLine, sanitizeLine } from "../core/brief.js";
import { parseTaskId } from "../core/ids.js";
import { PROJECT_ID, addDefer, recordDecision } from "../core/store-schema.js";
import { ItemChanged, tickItem } from "../core/writeback.js";
import { briefsRoot } from "./briefs.js";
import { ensureDir } from "./fsutil.js";
import { readTerminal, sendGate, sendToSession } from "./send.js";
import { getWorkspace } from "./workspace.js";

export const QUICK_REPLIES = ["yes", "go ahead", "continue"];
export const INLINE_CAP = 200; // design §8: a longer answer, or one of more than one line, goes by brief
export const ANSWER_CAP = 7000; // a brief holds at most 8,000 characters (core/brief.js BRIEF_CAP) with its header
const LABEL_CAP = 80; // the item's name in a typed answer
const QUICK_STATUS = new Set(["done", "idle"]);
const LINE_BREAK = /[\n\v\f\r\u0085\u2028\u2029]/;
const ITEM_CHANGED = "the item changed since Sara read it: nothing was written (answer it again from the queue)";
const EXEC_MS = 15_000;

const list = (v) => (Array.isArray(v) ? v : []);
const refuse = (reason) => ({ ok: false, reason });
const errorName = (e) => (e && typeof e.name === "string" && e.name ? e.name : "Error");
const validProject = (id) => typeof id === "string" && PROJECT_ID.test(id);

function newId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const hex = (n) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;
}

// What the dialog and the deliveries consult: the workspace's store, sessions, bindings, projects and queue. Tests and
// the live test pass their own object of the same shape.
export function liveOf(host) {
  const ws = getWorkspace(host);
  return {
    store: ws.store,
    sessions: () => ws.sessions(),
    bindings: () => ws.bindings(),
    projects: () => list(ws.model?.projects),
    queue: () => ws.queue(),
    refresh: (projectId) => ws.refresh(projectId),
  };
}

// ---- targets ------------------------------------------------------------------------------------------------------

// The active binding a live session carries: same address and machine, and Sara's labels still on the terminal.
export function bindingFor(session, bindings) {
  if (!session || typeof session.address !== "string" || session.address === "") return null;
  const machine = session.machine ?? null;
  return list(bindings).find((b) => b && b.status === "active" && b.address === session.address && (b.machine ?? null) === machine && labelsMatch(session.labels, b)) ?? null;
}

// A session on this Mac that the send gate lets an answer reach, judged on what Sara sees now → its binding, or null.
function sendableBinding(session, bindings) {
  if (!session || session.machine != null) return null;
  const binding = bindingFor(session, bindings);
  if (!binding) return null;
  const wfc = session.wfc ?? null;
  return sendGate({ session, binding, wfcAtOpen: wfc, wfcNow: wfc }).ok ? binding : null;
}

// Where an answer to this row goes (design §6.6): the item's task session, else the project session, else the
// HANDOFF.md the item came from. A row with no owner item can be answered only in its own session.
// → {kind: "session", session, binding, item} | {kind: "handoff", file, item} | null (nothing can take it).
// `itemKey` picks one of the row's items (default: its first).
export function answerTarget(row, { sessions = [], bindings = [], itemKey = null } = {}) {
  if (!row || typeof row !== "object") return null;
  const items = list(row.items).filter((x) => x && x.item && typeof x.item.key === "string");
  const own = list(row.sessions).map((x) => x?.session).filter(Boolean);
  const entry = itemKey == null ? (items[0] ?? null) : (items.find((x) => x.item.key === itemKey) ?? null);
  if (itemKey != null && !entry) return null;
  const pick = (candidates) => {
    for (const session of candidates) {
      const binding = sendableBinding(session, bindings);
      if (binding) return { kind: "session", session, binding, item: entry?.item ?? null };
    }
    return null;
  };
  // the gate itself refuses every waiting kind but Asked
  if (!entry) return pick(own);
  const all = [...own, ...list(sessions).filter(Boolean)];
  const projectId = entry.projectId ?? row.projectId ?? null;
  const task = typeof row.taskKey === "string" ? pick(all.filter((s) => s.role === "task" && s.taskKey === row.taskKey)) : null;
  if (task) return task;
  const project = projectId ? pick(all.filter((s) => s.role === "project" && s.projectId === projectId)) : null;
  if (project) return project;
  const file = entry.item.source?.file;
  return typeof file === "string" && file !== "" ? { kind: "handoff", file, item: entry.item } : null;
}

// ---- what gets typed -----------------------------------------------------------------------------------------------

// The item's name in a typed answer: its bold title when it opens with one, else its first words; at most 80 characters.
export function itemLabel(item) {
  const text = sanitizeLine(item?.text ?? "").trim();
  const bold = /^\*\*(.+?)\*\*/.exec(text);
  const name = (bold ? bold[1] : text).trim();
  return name.length > LABEL_CAP ? `${name.slice(0, LABEL_CAP - 1)}…` : name;
}

// The one line typed for an answer: to a session's own question the answer itself; for an owner item the item named
// first (D5), e.g. Answer to Needs-you "2026-11-30 · Stray remote branch": delete it
export function plannedLine(item, answer) {
  const said = sanitizeLine(answer).trim();
  return item ? answerText({ date: item.date, text: itemLabel(item) }, said) : said;
}

// More than one line, or over 200 characters: the answer goes by a brief file and its pointer line (design §8).
export function goesByBrief(answer) {
  const s = String(answer ?? "").trim();
  return LINE_BREAK.test(s) || s.length > INLINE_CAP;
}

// Quick replies are typed only into a session that has finished its turn (design §6.6): WFC `finished` when Sara
// joined it to a record, else Herdr's `done` or `idle`.
export function quickReplyGate(session) {
  const state = session?.wfc ? session.wfc.state : session?.herdrStatus;
  if (session?.wfc ? state === "finished" : QUICK_STATUS.has(state)) return { ok: true };
  return refuse(`a quick reply waits until the session is done or idle (it is ${state ?? "unknown"})`);
}

// A brief names the item by its place: HANDOFF text is never copied into it.
function briefText(item, answer) {
  const head = item ? `Answer to the Needs-you item on line ${item.source?.line ?? "?"} of ${item.source?.file ?? "HANDOFF.md"}:` : "Answer to your last question:";
  return `${head}\n\n${answer.trim()}\n`;
}

// ---- the store's records ------------------------------------------------------------------------------------------

const itemRef = (item) => ({ key: item.key, file: item.source?.file ?? null, line: item.source?.line ?? null });
// the only session fields a record keeps
const sessionRef = (s) => ({ address: s.address ?? null, sessionId: s.wfc?.sessionId ?? null, since: s.wfc?.since ?? null });

function rowItem(row, item) {
  return item ? (list(row?.items).find((x) => x?.item?.key === item.key) ?? null) : null;
}

function offsetOf(L, projectId) {
  const p = list(L.projects()).find((x) => x && x.id === projectId);
  return Number.isFinite(p?.tz?.offsetMin) ? p.tz.offsetMin : 0;
}

// the brief's file name: the row's task, else the bound session's, else "project"
function briefTask(row, binding) {
  const key = typeof row?.taskKey === "string" ? row.taskKey : "";
  const fromRow = row?.projectId && key.startsWith(`${row.projectId}:`) ? key.slice(row.projectId.length + 1) : null;
  const id = fromRow ?? binding?.taskId ?? null;
  return id && parseTaskId(id) ? id : "project";
}

function refreshSoon(L, projectId) {
  try {
    const p = L.refresh?.(projectId);
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch (e) {
    console.warn(`answer: refresh failed: ${errorName(e)}`);
  }
}

// The project a decision is recorded in: the item's, else the row's, else the binding's.
const projectOf = (row, item, binding) => rowItem(row, item)?.projectId ?? row?.projectId ?? binding?.projectId ?? null;

// ---- what the dialog fixes before Confirm ---------------------------------------------------------------------------

// An answer reaches a session joined to WFC only while its session_id is unchanged since the dialog opened (design §6.6).
// The dialog keeps that id per terminal and nothing else of the record (never a WFC message or action).
const pinKey = (s) => `${s.machine ?? ""}\u0000${s.address}`;
const wfcPin = (s) => (s.wfc ? { sessionId: typeof s.wfc.sessionId === "string" ? s.wfc.sessionId : null } : null);

// Every terminal an answer to this row could reach, as Sara sees it when the dialog opens: the row's own sessions and
// every live one. → Map(terminal → {sessionId}, or null for a terminal without a WFC record)
export function pinSessions(row, live) {
  const pins = new Map();
  for (const s of [...list(row?.sessions).map((x) => x?.session), ...list(live?.sessions?.())]) {
    if (s && typeof s.address === "string" && s.address !== "") pins.set(pinKey(s), wfcPin(s));
  }
  return pins;
}

// Review checks a session target against the dialog's open-time record with the gate Confirm runs again: refused when
// the terminal was not there when the dialog opened, or its Claude session changed since. No IO.
// → {ok: true, wfcAtOpen} (Confirm checks against this same record) | {ok: false, reason}
export function checkOpened(target, pins) {
  const se = target?.session;
  const key = typeof se?.address === "string" && se.address !== "" ? pinKey(se) : null;
  if (key === null || !(pins instanceof Map) || !pins.has(key)) {
    return refuse(`${se?.address ?? "this terminal"} was not there when this dialog opened: close it and answer again`);
  }
  const wfcAtOpen = pins.get(key);
  const gate = sendGate({ session: se, binding: target.binding, wfcAtOpen, wfcNow: se.wfc ?? null });
  return gate.ok ? { ok: true, wfcAtOpen } : refuse(`${gate.reason}: close it and answer again`);
}

// The brief an answer by file goes to, named when the owner presses Review so the confirmation shows the exact line that
// will be typed (design §8). Confirm writes exactly this file, create-only, or nothing. No IO.
// → {path, line} | null (no project to keep it in)
export function briefFor(host, row, target, live = null) {
  const L = live ?? liveOf(host);
  const projectId = projectOf(row, target?.item ?? null, target?.binding ?? null);
  if (!validProject(projectId)) return null;
  const root = briefsRoot(host);
  try {
    const path = `${root}/${projectId}/${briefFileName(briefTask(row, target?.binding), host.now(), offsetOf(L, projectId))}`;
    return { path, line: pointerLine(path, root) };
  } catch {
    return null;
  }
}

// ---- answering ----------------------------------------------------------------------------------------------------

function checkAnswer(text, quick) {
  if (text.trim() === "") return refuse("the answer is empty");
  if (text.length > ANSWER_CAP) return refuse(`the answer is over ${ANSWER_CAP} characters`);
  if (quick && !QUICK_REPLIES.includes(text)) return refuse("not one of the quick replies");
  return { ok: true };
}

// Checks a session delivery against what Sara sees now and what Review fixed on the target: `wfcAtOpen`, the session's
// WFC record from when the dialog opened (null: it had none), and for an answer by brief its `briefPath`. No IO.
function planSession(host, row, target, text, quick, L) {
  const base = checkAnswer(text, quick);
  if (!base.ok) return base;
  if (target.wfcAtOpen === undefined) return refuse("this answer was not reviewed: nothing was sent");
  const item = target.item ?? null;
  const entry = rowItem(row, item);
  if (item && !entry) return refuse("that item is not on this row");
  const at = target.session;
  const current = list(L.sessions()).find((s) => s && s.address === at?.address && (s.machine ?? null) === (at?.machine ?? null)) ?? null;
  if (!current || typeof current.address !== "string" || current.address === "") return refuse("the session is gone: nothing was sent");
  if (current.machine != null) return refuse("the session runs on another machine: nothing was sent");
  const binding = list(L.bindings()).find((b) => b && b.id === target.binding?.id) ?? null;
  if (!binding) return refuse("not bound: link the session first");
  if (quick) {
    const q = quickReplyGate(current);
    if (!q.ok) return q;
  }
  const wfcAtOpen = target.wfcAtOpen;
  const gate = sendGate({ session: current, binding, wfcAtOpen, wfcNow: current.wfc ?? null });
  if (!gate.ok) return gate;
  const projectId = projectOf(row, item, binding);
  if (!validProject(projectId)) return refuse("no project to record the decision in: nothing was sent");
  const byBrief = !quick && goesByBrief(text);
  let line = byBrief ? null : plannedLine(item, text);
  let briefPath = null;
  if (byBrief) {
    // the brief Review named, in this project's folder, and no other
    const root = briefsRoot(host);
    const path = target.briefPath;
    try {
      if (typeof path !== "string" || !path.startsWith(`${root}/${projectId}/`)) throw new Error("not this project's brief");
      line = pointerLine(path, root);
    } catch {
      return refuse("this answer goes by brief, and its review named no brief for this project: nothing was sent");
    }
    briefPath = path;
  }
  return {
    ok: true, via: "session", projectId, current, binding, wfcAtOpen, item, text, quick, line, briefPath,
    decision: {
      rowKey: row.key ?? null, projectId, taskKey: row.taskKey ?? null, items: item ? [itemRef(item)] : [], sessions: [sessionRef(current)],
      answer: text, quick, via: "session", target: { address: current.address, bindingId: binding.id },
    },
  };
}

// The only file a write-back touches: the HANDOFF.md the item was read from, in one of this project's repos on this Mac.
function checkHandoff(row, target, L) {
  const item = target?.item;
  const entry = rowItem(row, item);
  if (!entry) return refuse("that item is not on this row");
  const projectId = entry.projectId ?? row.projectId ?? null;
  const project = list(L.projects()).find((p) => p && p.id === projectId) ?? null;
  const file = target.file;
  const parts = typeof file === "string" ? file.split("/") : [];
  const fileOk =
    typeof file === "string" &&
    file.startsWith("/") &&
    !/[\u0000-\u001f\u007f]/.test(file) &&
    !parts.slice(1).some((p) => p === "" || p === "." || p === "..") &&
    parts[parts.length - 1] === "HANDOFF.md" &&
    item.source?.file === file &&
    list(project?.repos).some((r) => r && (r.machine ?? null) === null && r.live?.path === file);
  if (!fileOk || !validProject(projectId)) return refuse("not the HANDOFF.md this item came from on this Mac: nothing was written");
  return { ok: true, projectId, file, item, offsetMin: Number.isFinite(project.tz?.offsetMin) ? project.tz.offsetMin : 0 };
}

// Checks a HANDOFF delivery: the file, and the preview the owner confirmed (`read`, the text it was made from, and
// `ms`, the time it shows). No IO.
function planHandoff(row, target, text, quick, L) {
  const base = checkAnswer(text, quick);
  if (!base.ok) return base;
  if (quick) return refuse("a quick reply is typed into a session, never written to HANDOFF.md");
  const checked = checkHandoff(row, target, L);
  if (!checked.ok) return checked;
  if (typeof target.read !== "string" || !Number.isFinite(target.ms)) return refuse("no preview of the change: review it first");
  return {
    ok: true, via: "handoff", projectId: checked.projectId, file: checked.file, item: checked.item, read: target.read, ms: target.ms,
    text, offsetMin: checked.offsetMin,
    decision: {
      rowKey: row.key ?? null, projectId: checked.projectId, taskKey: row.taskKey ?? null, items: [itemRef(checked.item)], sessions: [],
      answer: text, quick: false, via: "handoff", target: { file: checked.file, line: checked.item.source?.line ?? null },
    },
  };
}

async function toSession(host, p, L) {
  if (p.quick) {
    // a quick reply is typed only after a finished turn: right before typing, the core's own status must be done or
    // idle, with or without a WFC record (design §6.6)
    const fresh = await readTerminal(host, p.binding.address);
    const status = fresh?.status ?? null;
    if (!QUICK_STATUS.has(status)) return refuse(`a quick reply waits until the session is done or idle (it is ${status ?? "unknown"})`);
  }
  let brief = null;
  if (p.briefPath) {
    try {
      await ensureDir(host, p.briefPath.slice(0, p.briefPath.lastIndexOf("/")));
      // create-only, at exactly the path the confirmation showed: if that file exists nothing is sent, and no other name
      // is picked after the owner confirmed this one
      await host.writeTextFile(p.briefPath, briefText(p.item, p.text), null);
    } catch (e) {
      return refuse(`the brief ${p.briefPath} could not be created (${errorName(e)}): nothing was sent (review it again)`);
    }
    brief = p.briefPath;
  }
  // Sara's view of the session once more, right before typing: the dialog's open-time record is checked against it.
  const latest = list(L.sessions()).find((s) => s && s.address === p.current.address && (s.machine ?? null) === null) ?? null;
  if (!latest) return { ...refuse("the session is gone: nothing was sent"), brief };
  const r = await sendToSession(host, { session: latest, binding: p.binding, wfcAtOpen: p.wfcAtOpen, wfcNow: latest.wfc ?? null, text: p.line });
  return { ...r, brief };
}

// HANDOFF.md must be the file itself, not a symbolic link: a write through a link changes a file the confirmation never
// named, and one that replaces the link turns it into a plain file. The host has no lstat: `test -L` exits 0 on a link
// and 1 on anything else; any other outcome is refused too. The reason names the file only.
// → null (not a link) | {ok: false, reason}
async function refuseLink(host, file) {
  let r;
  try {
    r = await host.exec("test", ["-L", file], { timeout: EXEC_MS });
  } catch (e) {
    return refuse(`${file} could not be checked (${errorName(e)}): nothing was written`);
  }
  if (r?.code === 1) return null;
  return refuse(r?.code === 0 ? `${file} is a symbolic link: nothing was written` : `${file} could not be checked (test exited ${r?.code}): nothing was written`);
}

async function toHandoff(host, p) {
  let fresh;
  try {
    fresh = await host.readTextFile(p.file);
  } catch (e) {
    return refuse(`HANDOFF.md could not be read (${errorName(e)}): nothing was written`);
  }
  if (typeof fresh !== "string") return refuse("HANDOFF.md is gone: nothing was written");
  // Guarded: the file must be exactly the text the preview was made from.
  if (fresh !== p.read) return refuse("HANDOFF.md changed since the preview: nothing was written (review it again)");
  let next;
  try {
    next = tickItem(fresh, p.item, p.text, p.ms, p.offsetMin);
  } catch (e) {
    return refuse(e instanceof ItemChanged ? ITEM_CHANGED : "this answer cannot be written to HANDOFF.md: nothing was written");
  }
  // right before the write: a link swapped in after the preview is refused as well
  const linked = await refuseLink(host, p.file);
  if (linked) return linked;
  try {
    await host.writeTextFile(p.file, next.text, fresh);
  } catch (e) {
    return refuse(`HANDOFF.md was not written (it changed, or the write failed: ${errorName(e)}): review it again`);
  }
  return { ok: true };
}

// → {via, ok, reason}. `target` comes from answerTarget and the dialog's Review: a session target also carries the
// session's WFC record from when the dialog opened (`wfcAtOpen`, see checkOpened) and, for an answer by brief, the brief
// Review named (`briefPath`, see briefFor); a HANDOFF target carries the preview (`read`, `ms`). `quick`: `answer` is
// one of QUICK_REPLIES, typed only into a done or idle session.
export async function deliverAnswer(host, { row, target, answer, quick = false, live = null } = {}) {
  const via = target?.kind === "handoff" ? "handoff" : "session";
  const done = (r) => ({ via, ok: r.ok === true, reason: r.ok === true ? null : (r.reason ?? "not delivered") });
  if (host.checking()) return done(refuse("herdr-app check: nothing is sent or written"));
  if (!row || typeof row.key !== "string" || (target?.kind !== "session" && target?.kind !== "handoff")) return done(refuse("nothing to deliver to"));
  const L = live ?? liveOf(host);
  // the row as the live queue has it now: once answered, deferred or gone, nothing is recorded, typed or written
  const liveRow = list(L.queue()?.rows).find((r) => r?.key === row.key) ?? null;
  if (!liveRow) return done(refuse("this row has left the queue (answered, deferred or gone): nothing was sent or written"));
  const text = typeof answer === "string" ? answer : "";
  const plan = via === "session" ? planSession(host, liveRow, target, text, quick === true, L) : planHandoff(liveRow, target, text, quick === true, L);
  if (!plan.ok) return done(plan);

  // The store comes first: without the decision on record nothing is typed or written.
  const decision = { id: newId(), ms: host.now(), author: "owner", outcome: "answered", ...plan.decision, delivery: "pending" };
  try {
    await L.store.update(plan.projectId, (ov) => recordDecision(ov, decision));
  } catch (e) {
    return done(refuse(`the decision could not be recorded in Sara's store (${errorName(e)}): nothing was sent or written`));
  }

  let out;
  try {
    out = via === "session" ? await toSession(host, plan, L) : await toHandoff(host, plan);
  } catch (e) {
    out = refuse(`not delivered (${errorName(e)})`);
  }
  const outcome = { ...decision, delivery: out.ok ? (via === "session" ? "sent" : "written") : "refused", reason: out.ok ? null : out.reason, deliveredMs: host.now() };
  if (out.brief) outcome.brief = out.brief;
  try {
    await L.store.update(plan.projectId, (ov) => recordDecision(ov, outcome));
  } catch (e) {
    console.warn(`answer: the delivery was not recorded: ${errorName(e)}`);
  }
  refreshSoon(L, plan.projectId);
  return done(out);
}

// ---- defer and evidence (the store only) --------------------------------------------------------------------------

const askedSessions = (row) =>
  list(row?.sessions).map((x) => x?.session).filter((s) => s?.waiting === "asked" && typeof s.wfc?.sessionId === "string" && s.wfc.sessionId !== "" && s.wfc.since != null);
const rowItems = (row) => list(row?.items).filter((x) => x?.item && typeof x.item.key === "string");

// Defer: an Asked session leaves Needs you until its `since` changes; an owner item is kept, with the reason on record.
export function deferrable(row) {
  return validProject(row?.projectId) && (askedSessions(row).length > 0 || rowItems(row).length > 0);
}
export function evidenceable(row) {
  return validProject(row?.projectId) && rowItems(row).length > 0;
}

// Session rows are keyed by sessionId + since (core/needs.js hides those); owner items by their key, with a reason.
export async function deferRow(host, { row, reason = "", live = null } = {}) {
  if (host.checking()) return refuse("herdr-app check: nothing is recorded");
  if (!deferrable(row)) return refuse("nothing on this row can be deferred");
  const why = sanitizeLine(reason).trim();
  const asked = askedSessions(row);
  const items = rowItems(row);
  if (items.length && why === "") return refuse("an owner item is deferred with a reason");
  const L = live ?? liveOf(host);
  const ms = host.now();
  try {
    await L.store.update(row.projectId, (ov) => {
      let out = ov;
      for (const s of asked) out = addDefer(out, { sessionId: s.wfc.sessionId, since: s.wfc.since, reason: why || null, ms });
      for (const x of items) out = addDefer(out, { sessionId: null, since: null, reason: why, ms, itemKey: x.item.key });
      return out;
    });
  } catch (e) {
    return refuse(`the defer could not be recorded in Sara's store (${errorName(e)})`);
  }
  refreshSoon(L, row.projectId);
  return { ok: true, reason: null };
}

// "Request more evidence": a decision in the store, nothing else.
export async function requestEvidence(host, { row, note = "", live = null } = {}) {
  if (host.checking()) return refuse("herdr-app check: nothing is recorded");
  if (!evidenceable(row)) return refuse("only an owner item can ask for more evidence");
  const L = live ?? liveOf(host);
  const decision = {
    id: newId(), ms: host.now(), author: "owner", outcome: "evidence", rowKey: row.key ?? null, projectId: row.projectId,
    taskKey: row.taskKey ?? null, items: rowItems(row).map((x) => itemRef(x.item)), note: sanitizeLine(note).trim() || null,
  };
  try {
    await L.store.update(row.projectId, (ov) => recordDecision(ov, decision));
  } catch (e) {
    return refuse(`the request could not be recorded in Sara's store (${errorName(e)})`);
  }
  refreshSoon(L, row.projectId);
  return { ok: true, reason: null };
}

// ---- the dialog's preview ------------------------------------------------------------------------------------------

// Reads the HANDOFF.md (only after the file passes the same checks the write does: the item's own file on this Mac, and
// not a symbolic link) and shows the one line the answer changes. → {ok: true, file, read, ms, diff} | {ok: false,
// reason}. The dialog passes `read` and `ms` back to deliverAnswer, which writes only if the file is still exactly `read`.
export async function previewHandoff(host, { row, target, answer, live = null } = {}) {
  if (host.checking()) return refuse("herdr-app check: nothing is read");
  const L = live ?? liveOf(host);
  const text = typeof answer === "string" ? answer : "";
  const base = checkAnswer(text, false);
  if (!base.ok) return base;
  const checked = checkHandoff(row, target, L);
  if (!checked.ok) return checked;
  const link = await refuseLink(host, checked.file);
  if (link) return link;
  let read;
  try {
    read = await host.readTextFile(checked.file);
  } catch (e) {
    return refuse(`HANDOFF.md could not be read (${errorName(e)})`);
  }
  if (typeof read !== "string") return refuse("HANDOFF.md is gone");
  const ms = host.now();
  try {
    return { ok: true, file: checked.file, read, ms, diff: tickItem(read, checked.item, text, ms, checked.offsetMin).diff };
  } catch (e) {
    return refuse(e instanceof ItemChanged ? ITEM_CHANGED : "this answer cannot be written to HANDOFF.md");
  }
}
