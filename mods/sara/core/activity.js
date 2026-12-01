// The Activity feed (design §7): task state changes seen between HANDOFF reads, the decisions and handoffs Sara
// recorded, and commits. Pure: no IO, no clock. Event types keep an observation (a word changed, a row appeared) apart
// from a delivery transition (the task moved between planned/ready/in progress/in review/blocked/complete).
//
// What reaches a row is whitelisted field by field: ids, times, enum words, task ids, item keys and addresses. A WFC
// `message`/`action`, an answer, a note, a defer reason, a brief and a Needs-you text are never copied, whatever the
// record holds; text from the repo (commit subjects, authors, status words) goes through safeText.
import { extractTaskIds } from "./ids.js";
import { safeText } from "./launch-view.js";
import { projectForCwd } from "./sessions.js";
import { pushActivity } from "./store-schema.js";

const WORD = 24; // a status word kept in an event: the ring holds up to 500 of them next to SA-18's decisions, under 1 MiB
export const EVENT = { transition: "task.transition", observation: "task.observation", session: "session.observation" };

const finite = (n) => typeof n === "number" && Number.isFinite(n);
const str = (x) => (typeof x === "string" && x !== "" ? x : null);
const fileOf = (t) => t?.source?.file ?? null;
export const DELIVERY = { planned: "Planned", ready: "Ready", in_progress: "In progress", in_review: "In review", blocked: "Blocked", complete: "Complete" };

// What changed between two models, as events stamped `ms`. Only a project read live on both sides is compared, only a
// task read from the same HANDOFF file on both, and a first model (builtAt 0) has nothing to compare with.
export function diffTaskStates(prev, model, ms) {
  if (!prev?.builtAt || !Array.isArray(prev.projects) || !Array.isArray(model?.projects)) return [];
  const before = new Map(prev.projects.map((p) => [p?.id, p]));
  const out = [];
  for (const p of model.projects) {
    const q = before.get(p?.id);
    if (!q || q.source?.state !== "live" || p.source?.state !== "live") continue;
    const old = new Map((q.tasks ?? []).map((t) => [t.key, t]));
    const now = new Map((p.tasks ?? []).map((t) => [t.key, t]));
    const oldFiles = new Set((q.tasks ?? []).map(fileOf));
    const newFiles = new Set((p.tasks ?? []).map(fileOf));
    // The id is one per task, kind and push: `from` and `to` are not in it (they would double each status word in the ring).
    const ev = (type, what, t, from, to) =>
      out.push({ id: `${type}|${t.key}|${what}|${ms}`, type, what, ms, projectId: p.id, taskKey: t.key, taskId: t.id, from, to, source: "handoff" });
    for (const t of p.tasks ?? []) {
      const o = old.get(t.key);
      if (!o) {
        if (oldFiles.has(fileOf(t))) ev(EVENT.observation, "appeared", t, null, safeText(t.status, WORD));
      } else if (fileOf(o) === fileOf(t)) {
        if (o.delivery !== t.delivery) ev(EVENT.transition, "delivery", t, String(o.delivery), String(t.delivery));
        else if (o.status !== t.status) ev(EVENT.observation, "status", t, safeText(o.status, WORD), safeText(t.status, WORD));
      }
    }
    for (const o of q.tasks ?? []) if (!now.has(o.key) && newFiles.has(fileOf(o))) ev(EVENT.observation, "gone", o, safeText(o.status, WORD), null);
  }
  return out;
}

// Session status observations (design §7): what each live WFC record's status word did between two reads.
//   prev     → the Map a read before returned as `next` (record key → status word), or null at the first read, which only
//              sets the baseline: nothing is said about a status that was already there.
//   sessions → the live WFC records of this read ({sessionId, pid, state, since, cwd}). A record is `sessionId` + `pid`: a
//              session id can repeat (a resumed session in two windows).
//   joined   → Sessions as the workspace last joined them (address, taskKey, projectId, wfc.sessionId/pid); used for what is
//              known of a record, never required.
// An event is made only for a record in both reads whose word changed, and only when its project is known (the joined
// session's, else the one whose folder holds its cwd). It holds ids, times and the two status words: never a WFC `message` or
// `action`, whatever else the record object carries. Its id is the record and the time WFC wrote it (`updated`, else
// `since`, else the read's time), so another copy of the mod that reads the same write builds the same id; addEvents drops
// the repeat. `since` alone is not enough: it can stay at the session's start, and every later change would share its id.
// → {next, events}
export function observeSessions(prev, sessions, { projects = [], joined = [], ms } = {}) {
  const keyOf = (s) => `${s?.sessionId}\u0000${s?.pid}`;
  const next = new Map();
  const events = [];
  const known = new Map();
  for (const j of Array.isArray(joined) ? joined : []) if (j?.wfc) known.set(keyOf(j.wfc), j);
  for (const s of Array.isArray(sessions) ? sessions : []) {
    if (!s || typeof s.state !== "string" || s.state === "") continue;
    const key = keyOf(s);
    const to = safeText(s.state, WORD);
    next.set(key, to);
    if (prev === null || prev === undefined || !prev.has(key)) continue;
    const from = prev.get(key);
    if (from === to) continue;
    const j = known.get(key) ?? null;
    const projectId = str(j?.projectId) ?? projectForCwd(s.cwd, projects, null);
    if (!projectId) continue;
    const taskKey = str(j?.taskKey);
    const sid = safeText(s.sessionId, 64);
    events.push({
      id: `${EVENT.session}|${sid}|${s.pid ?? ""}|status|${finite(s.updated) ? s.updated : finite(s.since) ? s.since : ms}`,
      type: EVENT.session,
      what: "status",
      ms,
      projectId,
      sessionId: sid,
      taskKey,
      taskId: taskKey && taskKey.startsWith(`${projectId}:`) ? taskKey.slice(projectId.length + 1) : null,
      address: str(j?.address) ? safeText(j.address, 40) : null,
      from,
      to,
      source: "wfc",
    });
  }
  return { next, events };
}

// Appends events to an overlay's ring. An event is dropped when its id is there, or when it repeats the last event kept
// for that task (another copy of the mod read the same change a moment later).
export function addEvents(overlay, events, max = 500) {
  let out = overlay;
  for (const e of events) {
    // a session's events repeat against that session's last one; a task's against that task's (a session event for the
    // same task does not hide a task change)
    const same = e.type === EVENT.session ? (x) => x?.type === EVENT.session && x?.sessionId === e.sessionId : (x) => x?.type !== EVENT.session && x?.taskKey === e.taskKey;
    const mine = (out.activity ?? []).filter(same);
    const last = mine[mine.length - 1];
    if ((out.activity ?? []).some((x) => x?.id === e.id)) continue;
    if (last && last.type === e.type && last.what === e.what && last.from === e.from && last.to === e.to) continue;
    out = pushActivity(out, e, max);
  }
  return out;
}

const OUTCOMES = new Set(["answered", "evidence"]);
const DELIVERIES = new Set(["pending", "sent", "written", "refused"]);
const machineOf = (address) => (typeof address === "string" && address.includes("/") ? safeText(address.slice(0, address.indexOf("/")), 20) || null : null);
const idOf = (taskKey, projectId) => {
  const k = str(taskKey);
  if (!k) return null;
  return safeText(k.startsWith(`${projectId}:`) ? k.slice(projectId.length + 1) : k, 40) || null;
};

// The rows of one project's feed, newest first: `overlay` is its store file's content, `commits` a git log's commits.
export function feedRows({ overlay, commits = [], projectId, knownIds = null, limit = 200 }) {
  const ov = overlay ?? {};
  const rows = [];
  const known = (id) => (id && (!knownIds || (knownIds.has ? knownIds.has(id) : knownIds.includes(id))) ? id : null);
  // a row opens a task only when it is one of this project's
  const key = (id) => (known(id) ? `${projectId}:${id}` : null);
  const add = (r) => finite(r.ms) && rows.push({ projectId, machine: null, session: null, taskId: null, taskKey: null, outcome: null, delivery: null, detail: null, ...r, key: `${r.kind}:${rows.length}` });

  for (const e of Array.isArray(ov.activity) ? ov.activity : []) {
    if (e?.type === EVENT.session) {
      // "session 68052013 waiting → working": the first 8 characters of the session id, the two words, the address
      const address = str(e.address);
      const taskId = idOf(e.taskKey, projectId);
      add({
        ms: e.ms, kind: "session", label: `session ${safeText(e.sessionId, 64).slice(0, 8) || "?"} ${safeText(e.from, 24) || "none"} → ${safeText(e.to, 24) || "none"}`,
        target: address ? safeText(address, 40) : null, taskId: known(taskId), taskKey: key(taskId), machine: machineOf(address), source: "WFC",
      });
      continue;
    }
    if (e?.type !== EVENT.transition && e?.type !== EVENT.observation) continue;
    const taskId = idOf(e.taskKey, projectId);
    const word = (x) => (x === null || x === undefined ? "none" : (DELIVERY[x] ?? safeText(x, 40)));
    let label;
    if (e.type === EVENT.transition) label = `${word(e.from)} → ${word(e.to)}`;
    else if (e.what === "appeared") label = "appeared in HANDOFF";
    else if (e.what === "gone") label = "left HANDOFF";
    else label = `status ${safeText(e.from, 40) || "none"} → ${safeText(e.to, 40) || "none"}`;
    add({ ms: e.ms, kind: e.type === EVENT.transition ? "transition" : "observation", label, target: taskId, taskId: known(taskId), taskKey: key(taskId), source: "HANDOFF" });
  }

  for (const d of Array.isArray(ov.decisions) ? ov.decisions : []) {
    if (!d || typeof d !== "object") continue;
    const taskId = idOf(d.taskKey, projectId);
    const item = Array.isArray(d.items) ? str(d.items[0]?.key) : null;
    const address = Array.isArray(d.sessions) ? str(d.sessions[0]?.address) : null;
    add({
      ms: d.ms, kind: "decision", outcome: OUTCOMES.has(d.outcome) ? d.outcome : "decision", label: OUTCOMES.has(d.outcome) ? d.outcome : "decision",
      target: taskId ?? (item ? safeText(item, 24) : null), taskId: known(taskId), taskKey: key(taskId),
      session: address ? safeText(address, 40) : null, machine: machineOf(address), delivery: DELIVERIES.has(d.delivery) ? d.delivery : null, source: "Sara store",
    });
  }

  for (const d of Array.isArray(ov.defers) ? ov.defers : []) {
    if (!d || typeof d !== "object") continue;
    const item = str(d.itemKey);
    add({ ms: d.ms, kind: "decision", outcome: "deferred", label: "deferred", target: item ? safeText(item, 24) : d.sessionId != null ? "asked session" : null, source: "Sara store" });
  }

  for (const h of Array.isArray(ov.handoffs) ? ov.handoffs : []) {
    if (!h || typeof h !== "object") continue;
    const taskId = idOf(h.taskKey, projectId);
    add({ ms: h.ms, kind: "handoff", label: "handoff prepared", target: taskId, taskId: known(taskId), taskKey: key(taskId), source: "Sara store" });
  }

  for (const c of Array.isArray(commits) ? commits : []) {
    if (!c || typeof c !== "object" || typeof c.subject !== "string") continue;
    const ids = Array.isArray(c.taskIds) ? c.taskIds : extractTaskIds(c.subject);
    const taskId = ids.find((id) => known(id)) ?? null;
    add({
      ms: c.ms, kind: "commit", label: safeText(c.subject, 100), target: safeText(c.short, 12) || null, detail: safeText(c.author, 30) || null,
      taskId, taskKey: key(taskId), source: "git",
    });
  }

  return rows.sort((a, b) => b.ms - a.ms || (a.key < b.key ? -1 : 1)).slice(0, limit);
}

// The Decisions line: how many rows of each outcome.
export function decisionCounts(rows) {
  const n = { answered: 0, deferred: 0, evidence: 0 };
  for (const r of rows) if (r.kind === "decision" && r.outcome in n) n[r.outcome]++;
  return n;
}

// What `herdr-app check` and the check workspace show (their ids are the check model's).
const t = (h, m) => Date.UTC(2026, 11, 1, h - 4, m);
export const SAMPLE_ACTIVITY = {
  activity: [
    { id: "check-e1", type: EVENT.transition, what: "delivery", ms: t(8, 5), projectId: "harbor", taskKey: "harbor:UI-3", taskId: "UI-3", from: "planned", to: "in_progress", source: "handoff" },
    { id: "check-e2", type: EVENT.transition, what: "delivery", ms: t(9, 12), projectId: "harbor", taskKey: "harbor:UI-2", taskId: "UI-2", from: "in_progress", to: "in_review", source: "handoff" },
    { id: "check-e3", type: EVENT.observation, what: "status", ms: t(9, 20), projectId: "harbor", taskKey: "harbor:API-2", taskId: "API-2", from: "active", to: "fix", source: "handoff" },
    // the check model's waiting session (data/check-model.js), as observeSessions would record it: ids and words only
    { id: "check-e4", type: EVENT.session, what: "status", ms: t(9, 26), projectId: "harbor", sessionId: "check-0001", taskKey: "harbor:UI-3", taskId: "UI-3", address: "t3", from: "working", to: "waiting", source: "wfc" },
  ],
  decisions: [{ id: "check-d1", ms: t(8, 40), outcome: "answered", taskKey: "harbor:UI-3", items: [{ key: "c0ffee01" }], sessions: [{ address: "t3" }], delivery: "sent" }],
  defers: [{ sessionId: null, since: null, ms: t(9, 0), itemKey: "c0ffee02" }],
  handoffs: [],
};
