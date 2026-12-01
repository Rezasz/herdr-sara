import { test } from "node:test";
import assert from "node:assert/strict";
import { buildQueue } from "../mods/sara/core/needs.js";
import { waitingKind } from "../mods/sara/core/wfc.js";

// Projects, NeedItems and Sessions are built by hand from the Shared contracts (plan: Model, NeedItem, Session).
const NOW = Date.UTC(2026, 11, 1, 4, 0, 0); // 2026-12-01 08:00 at +04:00
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function project(id, needs = [], over = {}) {
  return {
    id,
    name: id,
    tz: { name: "UTC+04:00", offsetMin: 240 },
    workspaceFolder: null,
    sensitive: [],
    repos: [],
    source: { state: "live", asOfMs: NOW, error: null },
    hasSnapshot: false,
    frontMatter: {},
    groups: [],
    tasks: [],
    needs,
    followups: [],
    milestones: [],
    unparsed: 0,
    ...over,
  };
}

function item(key, date, over = {}) {
  return {
    key,
    done: false,
    date,
    text: `decision ${key}`,
    recommendation: "(recommend yes)",
    answeredAt: null,
    answer: null,
    taskIds: [],
    blocks: [],
    source: { file: "HANDOFF.md", line: 1 },
    ...over,
  };
}

function wfcRecord(id, state, kind, sinceMs, over = {}) {
  return { sessionId: id, state, kind, since: sinceMs, account: "main", asksQuestion: false, tty: "ttys001", pid: 100, ...over };
}

function session(id, waiting, waitSinceMs, over = {}) {
  const { wfc = null, ...rest } = over;
  const rec = wfc ?? (waiting === "blocked" ? null : wfcRecord(id, "waiting", waiting === "permission" ? "permission" : "asks", waitSinceMs));
  return {
    address: null,
    machine: "local",
    spaceId: null,
    tabId: null,
    paneId: null,
    cwd: "/Users/owner/code/heron",
    branch: null,
    app: "Terminal.app",
    programName: "claude",
    herdrStatus: null,
    labels: {},
    parent: null,
    wfc: rec,
    projectId: "heron",
    taskKey: null,
    link: null,
    role: null,
    column: "needs",
    waiting,
    waitSinceMs,
    account: "main",
    ...rest,
  };
}

const keys = (q) => q.rows.map((r) => r.key);

test("needs: order sessions first", () => {
  const p = project("heron", [item("i-old", Date.UTC(2026, 9, 24, 0, 0)), item("i-new", Date.UTC(2026, 10, 30, 0, 0))]);
  const sessions = [
    session("s-new", "permission", NOW - 2 * MIN, { address: "t1" }),
    session("s-old", "asked", NOW - 4 * DAY, { wfc: wfcRecord("s-old", "finished", null, NOW - 4 * DAY, { asksQuestion: true }) }),
    session("s-mid", "question", NOW - 3 * HOUR),
  ];
  const q = buildQueue({ projects: [p], sessions, overlays: {}, now: NOW });
  assert.equal(q.rows.length, 5);
  // session rows first, the oldest wait first, then the owner items
  assert.deepEqual(q.rows.map((r) => r.kind), ["session", "session", "session", "owner", "owner"]);
  assert.deepEqual(
    q.rows.slice(0, 3).map((r) => r.sessions[0].session.wfc.sessionId),
    ["s-old", "s-mid", "s-new"],
  );
  assert.deepEqual(q.rows.slice(3).map((r) => r.items[0].item.key), ["i-old", "i-new"]);
  assert.deepEqual(q.rows.slice(0, 3).map((r) => r.ageMs), [4 * DAY, 3 * HOUR, 2 * MIN]);
  assert.deepEqual(q.counts, { total: 5, decisions: 2, sessions: 3 });
});

test("needs: blocks before age", () => {
  const p = project("heron", [
    item("old-free", Date.UTC(2026, 9, 1)),
    item("new-blocking", Date.UTC(2026, 10, 29), { blocks: ["RD-20"], taskIds: ["RD-20"] }),
    item("mid-free", Date.UTC(2026, 10, 1)),
    item("older-blocking", Date.UTC(2026, 10, 20), { blocks: ["RD-21"], taskIds: ["RD-21"] }),
    item("answered", Date.UTC(2026, 8, 1), { done: true, answeredAt: Date.UTC(2026, 8, 2), answer: "ok" }),
  ]);
  const q = buildQueue({ projects: [p], sessions: [], overlays: {}, now: NOW });
  assert.deepEqual(q.rows.map((r) => r.items[0].item.key), ["older-blocking", "new-blocking", "old-free", "mid-free"]);
  assert.deepEqual(q.counts, { total: 4, decisions: 4, sessions: 0 });
  // age in days from the item's date; dates may be written as text, bare times use the project offset
  const t = project("heron", [item("a", "2026-11-30"), item("b", "2026-11-20 09:30"), item("c", "2026-11-25T10:00:00+0400")]);
  const q2 = buildQueue({ projects: [t], sessions: [], overlays: {}, now: NOW });
  assert.deepEqual(q2.rows.map((r) => r.items[0].item.key), ["b", "c", "a"]);
  assert.equal(q2.rows[0].ageMs, NOW - (Date.UTC(2026, 10, 20, 9, 30) - 240 * MIN));
});

test("needs: dedupe by task", () => {
  const p = project("heron", [
    item("blocks-rd-20", Date.UTC(2026, 10, 1), { taskIds: ["RD-20"], blocks: ["RD-20"] }),
    item("also-rd-20", Date.UTC(2026, 10, 5), { taskIds: ["RD-20"] }),
    item("no-task", Date.UTC(2026, 10, 2)),
    item("other-no-task", Date.UTC(2026, 10, 3)),
    item("rd-18", Date.UTC(2026, 10, 4), { taskIds: ["RD-18"] }),
  ]);
  const sessions = [
    session("s1", "permission", NOW - HOUR, { taskKey: "heron:RD-20", link: "label" }),
    session("s2", "asked", NOW - 5 * HOUR, { taskKey: "heron:RD-20", wfc: wfcRecord("s2", "finished", null, NOW - 5 * HOUR, { asksQuestion: true }) }),
    session("s3", "question", NOW - 2 * HOUR), // no task: stands alone
  ];
  const q = buildQueue({ projects: [p], sessions, overlays: {}, now: NOW });
  const rd20 = q.rows.filter((r) => r.taskKey === "heron:RD-20");
  assert.equal(rd20.length, 1, "one row per task key");
  assert.equal(rd20[0].kind, "session");
  assert.deepEqual(rd20[0].sessions.map((x) => x.session.wfc.sessionId), ["s2", "s1"]);
  assert.deepEqual(rd20[0].items.map((x) => x.item.key), ["blocks-rd-20", "also-rd-20"]);
  assert.deepEqual(rd20[0].reasons, ["asked", "permission", "decision"]);
  assert.equal(rd20[0].ageMs, 5 * HOUR); // the oldest reason sets the age
  // the rest: s3 and the three owner rows (no-task, other-no-task, rd-18); items without a task ID stand alone
  assert.equal(q.rows.length, 5);
  assert.equal(new Set(keys(q)).size, 5);
  assert.deepEqual(q.rows.map((r) => r.kind), ["session", "session", "owner", "owner", "owner"]);
  assert.deepEqual(q.counts, { total: 5, decisions: 3, sessions: 2 });
  // the same task id in another project is another task
  const other = project("sara", [item("x", Date.UTC(2026, 10, 1), { taskIds: ["RD-20"] })]);
  const q2 = buildQueue({ projects: [p, other], sessions: [], overlays: {}, now: NOW });
  assert.equal(q2.rows.filter((r) => (r.items[0].item.key === "x" || r.items[0].item.key === "blocks-rd-20")).length, 2);
});

test("needs: glance keeps row", () => {
  const wfc = wfcRecord("s-ask", "finished", null, NOW - 27 * HOUR, { asksQuestion: true });
  const asked = (herdrStatus) =>
    session("s-ask", waitingKind(wfc), NOW - 27 * HOUR, { address: "dev/t7", herdrStatus, column: "needs", wfc, taskKey: "heron:RD-12" });
  // Herdr says done, the owner glances, Herdr says idle: WFC is still finished-with-"?", so the row stays
  for (const status of ["done", "idle", "working", null]) {
    const q = buildQueue({ projects: [project("heron")], sessions: [asked(status)], overlays: {}, now: NOW });
    assert.equal(q.rows.length, 1, `herdr status ${status}`);
    assert.equal(q.rows[0].sessions[0].waiting, "asked");
    assert.equal(q.rows[0].ageMs, 27 * HOUR);
  }
  // it leaves only when the session itself stops waiting
  const gone = { ...asked("idle"), waiting: null, waitSinceMs: null, wfc: { ...wfc, state: "working" } };
  assert.equal(buildQueue({ projects: [project("heron")], sessions: [gone], overlays: {}, now: NOW }).rows.length, 0);
  // a plain finished or working session never counts
  const quiet = [session("a", null, null, { wfc: wfcRecord("a", "finished", null, NOW - DAY) }), session("b", null, null, { column: "working" })];
  assert.equal(buildQueue({ projects: [project("heron")], sessions: quiet, overlays: {}, now: NOW }).rows.length, 0);
});

test("needs: defer hides until since changes", () => {
  const since = NOW - 6 * HOUR;
  const wfc = wfcRecord("s-def", "finished", null, since, { asksQuestion: true });
  const s = session("s-def", "asked", since, { wfc });
  const other = session("s-other", "permission", NOW - HOUR);
  const defers = (list) => ({ heron: { defers: list } });
  const q0 = buildQueue({ projects: [project("heron")], sessions: [s, other], overlays: {}, now: NOW });
  assert.equal(q0.rows.length, 2);

  const deferred = defers([{ sessionId: "s-def", since, reason: "later", ms: NOW - HOUR }]);
  const q1 = buildQueue({ projects: [project("heron")], sessions: [s, other], overlays: deferred, now: NOW });
  assert.deepEqual(q1.rows.map((r) => r.sessions[0].session.wfc.sessionId), ["s-other"]);
  assert.deepEqual(q1.counts, { total: 1, decisions: 0, sessions: 1 });

  // WFC wrote a new `since` (a new finish): the row returns
  const s2 = { ...s, waitSinceMs: since + 3 * HOUR, wfc: { ...wfc, since: since + 3 * HOUR } };
  const q2 = buildQueue({ projects: [project("heron")], sessions: [s2, other], overlays: deferred, now: NOW });
  assert.equal(q2.rows.length, 2);
  // a defer for another session id hides nothing; the overlay list form works too
  const q3 = buildQueue({ projects: [project("heron")], sessions: [s, other], overlays: defers([{ sessionId: "zzz", since }]), now: NOW });
  assert.equal(q3.rows.length, 2);
  const q4 = buildQueue({ projects: [project("heron")], sessions: [s, other], overlays: [{ defers: [{ sessionId: "s-def", since }] }], now: NOW });
  assert.equal(q4.rows.length, 1);
  // deferring a session never hides owner items
  const withItem = project("heron", [item("i", Date.UTC(2026, 10, 1))]);
  assert.equal(buildQueue({ projects: [withItem], sessions: [s], overlays: deferred, now: NOW }).rows.length, 1);
});

test("needs: a defer hides only Asked rows", () => {
  const since = NOW - 6 * HOUR;
  const defers = { heron: { defers: [{ sessionId: "s-p", since }, { sessionId: "s-q", since }, { sessionId: "s-a", since }] } };
  const perm = session("s-p", "permission", since, { wfc: wfcRecord("s-p", "waiting", "permission", since) });
  const ask = session("s-q", "question", since, { wfc: wfcRecord("s-q", "waiting", "asks", since) });
  const asked = session("s-a", "asked", since, { wfc: wfcRecord("s-a", "finished", null, since, { asksQuestion: true }) });
  // Permission and Question rows leave only when WFC leaves `waiting`: the same defer does not hide them
  const q = buildQueue({ projects: [project("heron")], sessions: [perm, ask, asked], overlays: defers, now: NOW });
  assert.deepEqual(q.rows.map((r) => r.sessions[0].waiting).sort(), ["permission", "question"]);
});

test("needs: a session outside every project still counts", () => {
  const s = session("s-out", "permission", NOW - MIN, { projectId: null, cwd: "/Users/owner" });
  const q = buildQueue({ projects: [project("heron")], sessions: [s], overlays: {}, now: NOW });
  assert.equal(q.rows.length, 1);
  assert.equal(q.rows[0].projectId, null);
  assert.equal(q.counts.sessions, 1);
});

test("needs: blocked terminal rows have no WFC record", () => {
  const s = session("t9", "blocked", NOW - 10 * MIN, { address: "dev/t9", wfc: null });
  // the deferral key needs a WFC record: nothing to match, nothing hidden
  const q = buildQueue({ projects: [project("heron")], sessions: [s], overlays: { heron: { defers: [{ sessionId: null, since: null }] } }, now: NOW });
  assert.equal(q.rows.length, 1);
  assert.equal(q.rows[0].reasons[0], "blocked");
});

// SA-5 review: two waiting records that join no terminal and carry no task can share a session_id (a resumed session open
// in two windows, or a stale file beside a fresh one). Each is its own row, keyed by its record.
test("needs: two unjoined records sharing a session_id stay two rows", () => {
  const a = session("dup", "question", NOW - 5 * MIN, { wfc: { ...wfcRecord("dup", "waiting", "asks", NOW - 5 * MIN), pid: 4001 } });
  const b = session("dup", "question", NOW - 3 * MIN, { wfc: { ...wfcRecord("dup", "waiting", "asks", NOW - 3 * MIN), pid: 4001 } });
  const c = session("dup", "permission", NOW - 1 * MIN, { wfc: { ...wfcRecord("dup", "waiting", "permission", NOW - 1 * MIN), pid: 4002 } });
  const q = buildQueue({ projects: [project("heron")], sessions: [a, b, c], overlays: {}, now: NOW });
  assert.equal(q.rows.length, 3, "three records, three rows");
  assert.equal(new Set(keys(q)).size, 3, "three different keys");
  assert.deepEqual(q.rows.map((r) => r.sessions.length), [1, 1, 1], "no row holds two sessions");
  assert.equal(q.counts.total, 3);
  assert.equal(q.counts.sessions, 3);
  // the keys do not depend on how the sessions are ordered among others, and a row keeps its key when another row leaves
  const again = buildQueue({ projects: [project("heron")], sessions: [a, b], overlays: {}, now: NOW });
  assert.deepEqual(keys(again), keys(q).filter((k) => keys(again).includes(k)));
  // joined to a task: still one row per task, as before
  const t1 = session("dup", "question", NOW - 5 * MIN, { taskKey: "heron:RD-1" });
  const t2 = session("dup", "permission", NOW - 2 * MIN, { taskKey: "heron:RD-1" });
  assert.equal(buildQueue({ projects: [project("heron")], sessions: [t1, t2], overlays: {}, now: NOW }).rows.length, 1);
});
