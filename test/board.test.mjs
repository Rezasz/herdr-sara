import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { boardModel, filterOptions, LOCAL, rowAction, shownOrder } from "../mods/sara/core/board.js";
import { buildSessions } from "../mods/sara/core/sessions.js";
import { buildQueue } from "../mods/sara/core/needs.js";
import { parseWfcRecord } from "../mods/sara/core/wfc.js";

// Sessions are built by hand from the Shared contracts (plan: Session) for the ordering and filter rules; the
// read-only test runs SA-0's captured WFC record (message/action blanked) through buildSessions.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const NOW = Date.UTC(2026, 11, 1, 4, 0, 0);
const MIN = 60_000;

const wfcOf = (state, sinceMin, over = {}) => ({
  sessionId: `sid-${Math.abs(sinceMin)}`, state, kind: state === "waiting" ? "permission" : null,
  since: NOW - sinceMin * MIN, account: "main", asksQuestion: false, tty: "ttys004", pid: 41_000, ...over,
});

function sess(address, over = {}) {
  return {
    address, machine: null, spaceId: "sp1", tabId: `tb-${address}`, paneId: `pn-${address}`, cwd: "/Users/owner/Projects/harbor",
    branch: null, app: "claude", programName: "Claude Code", herdrStatus: "idle", labels: {}, parent: null, wfc: null,
    projectId: "harbor", taskKey: null, link: null, role: null, column: "idle", waiting: null, waitSinceMs: null, account: null,
    ...over,
  };
}
const waiting = (address, sinceMin, over = {}) =>
  sess(address, {
    waiting: "permission", column: "needs", waitSinceMs: NOW - sinceMin * MIN, account: "main",
    wfc: wfcOf("waiting", sinceMin), herdrStatus: "blocked", ...over,
  });
const working = (address, sinceMin, over = {}) =>
  sess(address, { column: "working", wfc: wfcOf("working", sinceMin), account: "main", herdrStatus: "working", ...over });
const finished = (address, sinceMin, over = {}) =>
  sess(address, { column: "finished", wfc: wfcOf("finished", sinceMin), account: "second", herdrStatus: "done", ...over });

const PROJECTS = [
  { id: "harbor", name: "Harbor Notes", tasks: [{ id: "UI-3", title: "Search palette" }, { id: "API-2", title: "Sync endpoint" }] },
  { id: "sara", name: "Sara", tasks: [{ id: "SA-8", title: "Sessions core" }] },
];
const OPTS = { projects: PROJECTS, now: NOW };
const addresses = (rows) => rows.map((r) => r.address);

// A mixed set: three waiting (listed out of order), working, finished, idle, plus a task-linked one of each kind.
function mixed() {
  return [
    waiting("t5", 5, { taskKey: "harbor:UI-3", role: "task", link: "label" }),
    sess("t9"),
    waiting("t3", 90, { taskKey: "harbor:API-2", role: "task", link: "branch" }),
    finished("t7", 20, { role: "project", link: "binding" }),
    working("t4", 12, { taskKey: "sara:SA-8", projectId: "sara", role: "task", link: "label", machine: "dev", address: "dev/t4" }),
    waiting("t6", 30),
    finished("t8", 2, { taskKey: "harbor:UI-3", role: "task", link: "name" }),
    working("t2", 40),
  ];
}

test("board: columns and order", () => {
  const m = boardModel(mixed(), OPTS);
  assert.deepEqual(Object.keys(m.columns), ["needs", "working", "finished", "idle"]);
  // Needs you: the longest wait first
  assert.deepEqual(addresses(m.columns.needs), ["t3", "t6", "t5"]);
  assert.deepEqual(m.columns.needs.map((r) => r.waitAgeMs), [90 * MIN, 30 * MIN, 5 * MIN]);
  // Working and Finished: the most recent change first
  assert.deepEqual(addresses(m.columns.working), ["dev/t4", "t2"]);
  assert.deepEqual(addresses(m.columns.finished), ["t8", "t7"]);
  assert.deepEqual(m.columns.finished.map((r) => r.waitAgeMs), [2 * MIN, 20 * MIN]);
  assert.deepEqual(addresses(m.columns.idle), ["t9"]);
  assert.deepEqual(m.other, []);
  assert.deepEqual(m.counts, { shown: 8, total: 8 });

  const t3 = m.columns.needs[0];
  assert.equal(t3.label, "API-2 Sync endpoint");
  assert.equal(t3.program, "Claude Code");
  assert.equal(t3.account, "main");
  assert.equal(t3.machine, null);
  assert.equal(t3.readOnly, false);
  assert.equal(t3.waiting, "permission");
  assert.equal(t3.inferred, true); // a branch link is inferred
  assert.equal(m.columns.needs[2].inferred, false); // a label link is not
  assert.equal(m.columns.needs[1].label, null); // linked to nothing
  assert.equal(m.columns.finished[1].label, "Project session");
  assert.equal(m.columns.working[0].label, "SA-8 Sessions core");
  assert.equal(m.columns.working[0].machine, "dev");
  // only the waiting and finished columns carry a wait age
  assert.equal(m.columns.working[0].waitAgeMs, null);
  assert.equal(m.columns.idle[0].waitAgeMs, null);
  // a task the model does not know still shows its ID
  const ghost = boardModel([sess("t1", { taskKey: "harbor:ZZ-9", role: "task", link: "name" })], OPTS);
  assert.equal(ghost.columns.idle[0].label, "ZZ-9");
  // the order Herdr's agent navigation gets: the shown order, column by column
  assert.deepEqual(shownOrder(m), ["t3", "t6", "t5", "dev/t4", "t2", "t8", "t7", "t9"]);
  // Idle has no time: by address, digit runs as numbers
  assert.deepEqual(addresses(boardModel([sess("t10"), sess("t9"), sess("t2")], OPTS).columns.idle), ["t2", "t9", "t10"]);
  // a waiting session whose wait time is unknown comes last in its column
  const unknown = boardModel([waiting("t1", 1, { waitSinceMs: null, wfc: null }), waiting("t2", 50)], OPTS);
  assert.deepEqual(addresses(unknown.columns.needs), ["t2", "t1"]);
  assert.equal(unknown.columns.needs[1].waitAgeMs, null);
  // Working and Finished too: a session with no known time (no WFC record) sorts after the timed one, whatever the input order
  for (const make of [working, finished]) {
    const col = make === working ? "working" : "finished";
    for (const list of [[make("t1", 0, { wfc: null }), make("t2", 40)], [make("t2", 40), make("t1", 0, { wfc: null })]]) {
      const m2 = boardModel(list, OPTS);
      assert.deepEqual(addresses(m2.columns[col]), ["t2", "t1"], col);
      assert.equal(m2.columns[col][1].sinceMs, null);
      assert.equal(m2.columns[col][1].waitAgeMs, null);
    }
  }
  // a Herdr-only session has no WFC time: its age is Herdr's status time (Session.statusSinceMs), ordered with the timed ones
  const herdrOnly = boardModel(
    [finished("t1", 0, { wfc: null, statusSinceMs: NOW - 7 * MIN }), finished("t2", 40), finished("t3", 0, { wfc: null }), working("t4", 0, { wfc: null, statusSinceMs: NOW - 3 * MIN }), working("t5", 40)],
    OPTS,
  );
  assert.deepEqual(addresses(herdrOnly.columns.finished), ["t1", "t2", "t3"]);
  assert.deepEqual(herdrOnly.columns.finished.map((r) => r.waitAgeMs), [7 * MIN, 40 * MIN, null]);
  assert.deepEqual(addresses(herdrOnly.columns.working), ["t4", "t5"]);
  assert.equal(herdrOnly.columns.working[0].sinceMs, NOW - 3 * MIN);
  assert.equal(herdrOnly.columns.working[0].waitAgeMs, null); // Working shows no age
  // WFC's time wins when both exist
  const both = boardModel([finished("t1", 5, { statusSinceMs: NOW - 90 * MIN })], OPTS);
  assert.equal(both.columns.finished[0].waitAgeMs, 5 * MIN);
});

// The Needs-you column is the queue's waiting sessions (design §6.5/§6.6): a deferred Asked session is not in the queue,
// so the Board places it by its WFC state (an Asked session's WFC state is finished).
test("board: deferred asked leaves Needs you", () => {
  const asked = (address, sinceMin, over = {}) =>
    waiting(address, sinceMin, { waiting: "asked", wfc: wfcOf("finished", sinceMin, { asksQuestion: true }), herdrStatus: "idle", ...over });
  const sessions = [
    asked("t3", 10, { taskKey: "harbor:UI-3", role: "task", link: "label" }),
    asked("t5", 20, { taskKey: "harbor:UI-3", role: "task", link: "label" }), // same task, not deferred
    waiting("t6", 30), // a deferred Permission would still count: only Asked defers
    asked("t8", 40, { address: null, wfc: wfcOf("finished", 40, { asksQuestion: true, pid: 77 }) }), // unjoined record, deferred
  ];
  const overlays = (...rows) => ({ harbor: { defers: rows.map((s) => ({ sessionId: s.wfc.sessionId, since: s.wfc.since, reason: "later", ms: NOW })) } });
  const place = (queue, list = sessions) => {
    const m = boardModel(list, { ...OPTS, queue });
    return { needs: m.columns.needs.map((r) => r.address ?? r.key), finished: m.columns.finished.map((r) => r.address ?? r.key), model: m };
  };
  const queueOf = (ov) => buildQueue({ projects: [], sessions, overlays: ov, now: NOW });

  // no defer: every waiting session is in the queue and in Needs you
  // (the unjoined record has no address: its key is wfc:<sessionId>:<pid>, as core/needs.js keys it)
  assert.deepEqual(place(queueOf({})).needs, ["wfc:sid-40:77", "t6", "t5", "t3"]);
  // t3 deferred: it leaves Needs you for Finished, the other session of its task stays
  const one = place(queueOf(overlays(sessions[0])));
  assert.deepEqual(one.needs, ["wfc:sid-40:77", "t6", "t5"]);
  assert.deepEqual(one.finished, ["t3"]);
  const t3 = one.model.columns.finished[0];
  assert.equal(t3.column, "finished");
  assert.equal(t3.waiting, null, "no Asked chip once deferred");
  assert.equal(t3.waitAgeMs, 10 * MIN, "Finished carries its age");
  assert.equal(one.model.columns.needs.find((r) => r.address === "t5").waiting, "asked");
  // every Asked one deferred, the unjoined record too; a Permission session is never deferrable
  const all = place(queueOf(overlays(sessions[0], sessions[1], sessions[2], sessions[3])));
  assert.deepEqual(all.needs, ["t6"]);
  assert.deepEqual(all.finished, ["t3", "t5", "wfc:sid-40:77"]);
  // the header's count and the column agree
  assert.equal(queueOf(overlays(sessions[0], sessions[1], sessions[2], sessions[3])).counts.sessions, all.needs.length);
  // without a queue the Board falls back to Session.column
  assert.deepEqual(boardModel(sessions, OPTS).columns.needs.length, 4);
});

test("board: filters", () => {
  const all = mixed();
  const ids = (opts) => {
    const m = boardModel(all, { ...OPTS, ...opts });
    return [...m.columns.needs, ...m.columns.working, ...m.columns.finished, ...m.columns.idle, ...m.other].map((r) => r.address).sort();
  };
  assert.deepEqual(ids({}), ["dev/t4", "t2", "t3", "t5", "t6", "t7", "t8", "t9"]);
  assert.deepEqual(ids({ project: "sara" }), ["dev/t4"]);
  assert.deepEqual(ids({ project: "harbor" }), ["t2", "t3", "t5", "t6", "t7", "t8", "t9"]);
  assert.deepEqual(ids({ machine: "dev" }), ["dev/t4"]);
  assert.deepEqual(ids({ machine: LOCAL }), ["t2", "t3", "t5", "t6", "t7", "t8", "t9"]);
  assert.deepEqual(ids({ machine: "elsewhere" }), []);
  assert.deepEqual(ids({ app: "claude" }), ["dev/t4", "t2", "t3", "t5", "t6", "t7", "t8", "t9"]);
  assert.deepEqual(ids({ app: "zsh" }), []);
  // Unassigned: no task link (a project session or a plain terminal counts)
  assert.deepEqual(ids({ unassigned: true }), ["t2", "t6", "t7", "t9"]);
  assert.deepEqual(ids({ unassigned: true, project: "harbor", machine: LOCAL }), ["t2", "t6", "t7", "t9"]);
  assert.deepEqual(ids({ unassigned: true, project: "sara" }), []);

  const m = boardModel(all, { ...OPTS, project: "sara" });
  assert.deepEqual(m.counts, { shown: 1, total: 8 });

  const opts = filterOptions([...all, sess("t10", { app: "zsh" })], PROJECTS);
  assert.deepEqual(opts.projects, [{ id: "harbor", name: "Harbor Notes" }, { id: "sara", name: "Sara" }]);
  assert.deepEqual(opts.machines, [{ id: LOCAL, label: "This Mac" }, { id: "dev", label: "dev" }]);
  assert.deepEqual(opts.apps, ["claude", "zsh"]);
});

test("board: other sessions group", () => {
  const outside = [
    waiting("t11", 7, { projectId: null, cwd: "/Users/owner/Downloads" }),
    sess("t12", { projectId: null, cwd: "/tmp", app: "zsh", programName: "zsh" }),
    working("t13", 3, { projectId: null, cwd: "/Users/owner/elsewhere" }),
  ];
  const m = boardModel([...outside, ...mixed()], OPTS);
  // outside every project: the group, never a column; columns hold the rest unchanged
  assert.deepEqual(addresses(m.other), ["t11", "t13", "t12"]); // needs, working, then idle
  assert.deepEqual(m.other.map((r) => r.column), ["needs", "working", "idle"]);
  assert.deepEqual(addresses(m.columns.needs), ["t3", "t6", "t5"]);
  assert.equal(m.other[0].waitAgeMs, 7 * MIN);
  assert.equal(m.other[2].label, null);
  assert.deepEqual(m.counts, { shown: 11, total: 11 });
  // a project filter leaves them out (they belong to none), the others keep applying
  assert.deepEqual(boardModel([...outside, ...mixed()], { ...OPTS, project: "harbor" }).other, []);
  assert.deepEqual(addresses(boardModel(outside, { ...OPTS, app: "zsh" }).other), ["t12"]);
  assert.deepEqual(addresses(boardModel(outside, { ...OPTS, unassigned: true }).other), ["t11", "t13", "t12"]);
  // the shown order lists them after the columns
  assert.deepEqual(shownOrder(m).slice(-3), ["t11", "t13", "t12"]);
});

test("board: unjoined record read-only", () => {
  const rec = parseWfcRecord(readFileSync(join(ROOT, "test/fixtures/wfc/waiting-permission.json"), "utf8"), "waiting-permission.json", "/Users/owner");
  const model = { projects: [{ id: "heron-count", workspaceFolder: { path: "/Users/owner/code/heron", machine: null }, repos: [], tasks: [] }] };
  const sessions = buildSessions({ herdr: { terminals: [] }, wfcSessions: [{ ...rec, live: true }], model });
  const m = boardModel(sessions, { projects: [{ id: "heron-count", name: "Heron Count", tasks: [] }], now: NOW });
  const [row] = m.columns.needs;
  assert.equal(m.counts.shown, 1);
  assert.equal(row.address, null);
  assert.equal(row.readOnly, true);
  assert.equal(row.runsIn, "runs in Terminal.app ttys001");
  assert.equal(row.program, "Claude Code");
  assert.equal(row.account, ".claude-work");
  assert.equal(row.label, null);
  assert.equal(row.machine, null);
  assert.equal(row.waitAgeMs, NOW - rec.since);
  assert.equal(rowAction(row), null); // nothing to focus, nothing to peek
  assert.deepEqual(shownOrder(m), []); // no address: Herdr's navigation cannot reach it

  // a Herdr terminal is not read-only and says nothing about where it runs
  const live = boardModel([waiting("t3", 4)], OPTS).columns.needs[0];
  assert.equal(live.readOnly, false);
  assert.equal(live.runsIn, null);

  // WFC's `message` and `action` (transcript text and the live command) never reach a row, whatever the input carries
  const hostile = { ...sessions[0], message: "LEAK-MESSAGE", action: "LEAK-ACTION", wfc: { ...sessions[0].wfc, message: "LEAK-MESSAGE", action: "LEAK-ACTION" } };
  const out = JSON.stringify(boardModel([hostile], { projects: [], now: NOW }));
  assert.ok(!out.includes("LEAK"), out);
});

test("board: click action", () => {
  const rows = boardModel([waiting("t3", 4), sess("t5", { parent: "t3" }), sess("dev/t8", { machine: "dev", parent: "dev/t7" })], OPTS);
  const byAddress = Object.fromEntries([...rows.columns.needs, ...rows.columns.idle].map((r) => [r.address, r]));
  assert.deepEqual(Object.keys(byAddress).sort(), ["dev/t8", "t3", "t5"]);
  assert.equal(rowAction(byAddress.t3), "focus");
  assert.equal(byAddress.t5.parent, "t3");
  assert.equal(rowAction(byAddress.t5), "peek"); // a child terminal has no pane of its own
  assert.equal(rowAction(byAddress["dev/t8"]), "peek");

  // the "child of" link acts by the parent's own action: a parent that is itself a child has no pane, so it opens in Peek
  const nest = boardModel([sess("t1"), sess("t2", { parent: "t1" }), sess("t3", { parent: "t2" }), sess("t4", { parent: "t9" })], OPTS);
  const nested = Object.fromEntries(nest.columns.idle.map((r) => [r.address, r]));
  assert.equal(nested.t1.parentAction, null); // no parent, no link
  assert.equal(nested.t2.parentAction, "focus"); // t1 is a plain terminal
  assert.equal(nested.t3.parentAction, "peek"); // t2 is a child
  assert.equal(nested.t4.parentAction, null); // a parent the Board doesn't know can't be opened
  // the parent counts even when a filter hides its own card; a read-only parent does nothing
  const hidden = boardModel([sess("t1", { app: "zsh" }), sess("t2", { parent: "t1" })], { ...OPTS, app: "claude" });
  assert.equal(hidden.columns.idle[0].parentAction, "focus");
  const ro = boardModel([sess("t2", { parent: "t1" }), { ...sess("t1"), address: null, wfc: wfcOf("working", 1) }], OPTS);
  assert.equal(ro.columns.idle.find((r) => r.address === "t2").parentAction, null);
});
