// SA-23: the activity feed's pure core (core/activity.js) and the workspace's push after a rebuild
// (adapters/workspace.js). The view side is in test/lanes.test.mjs, which has the GPUI stand-ins.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeNodeHost } from "./helpers/host.mjs";
import { initCx, initDrops, within } from "./helpers/herdr-init.mjs";
import { makeRepo, tempDir } from "./helpers/git-fixture.mjs";
import { EVENT, SAMPLE_ACTIVITY, addEvents, decisionCounts, diffTaskStates, feedRows, observeSessions } from "../mods/sara/core/activity.js";
import { emptyOverlay, pushActivity } from "../mods/sara/core/store-schema.js";
import { POLL_MS, STUCK_MS, createWorkspace } from "../mods/sara/adapters/workspace.js";
import { createStore } from "../mods/sara/adapters/store.js";

const task = (id, status, delivery, file = "/p/HANDOFF.md") => ({ key: `p:${id}`, id, status, delivery, source: { file } });
const model = (tasks, { state = "live", builtAt = 1 } = {}) => ({ builtAt, projects: [{ id: "p", source: { state }, tasks }] });
const T0 = Date.UTC(2026, 11, 1, 10, 0, 0);
const PUSH_STUCK_MS = 20_000; // the bound the brief names: an activity write with no answer for this long is given up

test("activity: transition vs observation types", () => {
  const prev = model([
    task("A-1", "todo", "planned"),
    task("A-2", "active", "in_progress"),
    task("A-3", "done", "complete"),
    task("A-4", "review", "in_review"),
    task("A-5", "todo", "planned", "/other/HANDOFF.md"),
  ]);
  const next = model([
    task("A-1", "active", "in_progress"), // the delivery state moved
    task("A-2", "fix", "in_progress"), // the HANDOFF word changed, the delivery state did not
    task("A-3", "done", "complete"), // nothing
    task("A-6", "todo", "planned"), // a new row in a file that was read before
    task("A-5", "done", "complete", "/moved/HANDOFF.md"), // another file wins now: no claim about what changed
  ]);
  const events = diffTaskStates(prev, next, T0);
  const by = (id) => events.filter((e) => e.taskId === id);
  assert.notEqual(EVENT.transition, EVENT.observation, "the two types are distinct values");
  assert.equal(by("A-1").length, 1);
  assert.equal(by("A-1")[0].type, EVENT.transition);
  assert.deepEqual([by("A-1")[0].from, by("A-1")[0].to], ["planned", "in_progress"]);
  assert.equal(by("A-2").length, 1);
  assert.equal(by("A-2")[0].type, EVENT.observation, "same delivery state: an observation, never a transition");
  assert.deepEqual([by("A-2")[0].what, by("A-2")[0].from, by("A-2")[0].to], ["status", "active", "fix"]);
  assert.equal(by("A-3").length, 0, "unchanged: no event");
  assert.equal(by("A-5").length, 0, "a task whose source file changed: no event");
  const appeared = by("A-6");
  assert.equal(appeared.length, 1);
  assert.equal(appeared[0].type, EVENT.observation);
  assert.equal(appeared[0].what, "appeared");
  const gone = by("A-4");
  assert.equal(gone.length, 1);
  assert.equal(gone[0].what, "gone");
  assert.equal(events.length, 4);
  for (const e of events) {
    assert.equal(e.ms, T0);
    assert.equal(e.projectId, "p");
    assert.equal(e.taskKey, `p:${e.taskId}`);
    assert.equal(e.source, "handoff");
    assert.deepEqual(Object.keys(e).filter((k) => !["id", "type", "what", "ms", "projectId", "taskKey", "taskId", "from", "to", "source"].includes(k)), [], "only whitelisted fields");
  }
  // nothing before a first model, and nothing for a project that is not read live on both sides
  assert.deepEqual(diffTaskStates(model([], { builtAt: 0 }), next, T0), []);
  assert.deepEqual(diffTaskStates(model(prev.projects[0].tasks, { state: "offline" }), next, T0), []);
  assert.deepEqual(diffTaskStates(prev, model(next.projects[0].tasks, { state: "failed" }), T0), []);
  assert.deepEqual(diffTaskStates(prev, prev, T0), []);
});

test("activity: addEvents drops a repeat and keeps a ring", () => {
  const prev = model([task("A-1", "todo", "planned")]);
  const next = model([task("A-1", "active", "in_progress")]);
  const e1 = diffTaskStates(prev, next, T0);
  let ov = addEvents(emptyOverlay("p"), e1);
  ov = addEvents(ov, diffTaskStates(prev, next, T0 + 5_000)); // a second copy saw the same change a moment later
  assert.equal(ov.activity.length, 1, "one transition, one event");
  // the same pair again after the task went back and forth is a new event
  ov = addEvents(ov, diffTaskStates(next, prev, T0 + 10_000));
  ov = addEvents(ov, diffTaskStates(prev, next, T0 + 20_000));
  assert.equal(ov.activity.length, 3);
  const many = Array.from({ length: 30 }, (_v, i) => ({ id: `x${i}`, type: EVENT.observation, what: "status", ms: i, projectId: "p", taskKey: `p:T-${i}`, taskId: `T-${i}`, from: "a", to: "b", source: "handoff" }));
  assert.equal(addEvents(emptyOverlay("p"), many, 10).activity.length, 10, "the ring is capped");
});

test("activity: the feed lists decisions by outcome, target and time, and never an answer", () => {
  const ov = {
    ...emptyOverlay("p"),
    decisions: [
      { id: "d1", ms: T0 + 1000, author: "owner", outcome: "answered", taskKey: "p:A-1", items: [{ key: "c0ffee01", file: "/p/HANDOFF.md", line: 8 }], sessions: [{ address: "dev/t7", sessionId: "s-1", since: 5 }], answer: "SECRET-ANSWER-TEXT", quick: false, delivery: "sent", via: "session", target: { address: "dev/t7" } },
      { id: "d2", ms: T0 + 2000, outcome: "evidence", taskKey: null, items: [{ key: "c0ffee02" }], note: "SECRET-NOTE-TEXT", rowKey: "owner:c0ffee02" },
      { id: "d3", ms: T0 + 500, outcome: "something-new", taskKey: "p:A-9", answer: "SECRET-ANSWER-TEXT" },
    ],
    defers: [
      { sessionId: null, since: null, reason: "SECRET-REASON-TEXT", ms: T0 + 3000, itemKey: "c0ffee03" },
      { sessionId: "s-2", since: 9, reason: "SECRET-REASON-TEXT", ms: T0 + 100 },
    ],
    handoffs: [{ id: "h1", ms: T0 + 4000, taskKey: "p:A-1", brief: "SECRET-BRIEF-TEXT" }],
    activity: [
      { id: "e1", type: EVENT.transition, what: "delivery", ms: T0 + 6000, projectId: "p", taskKey: "p:A-1", taskId: "A-1", from: "planned", to: "in_progress", source: "handoff", message: "SECRET-WFC-MESSAGE", action: "SECRET-WFC-ACTION", text: "SECRET-NEEDS-TEXT" },
      { id: "e2", type: "made-up", ms: T0 + 7000 },
    ],
  };
  const commits = [{ hash: "a".repeat(40), short: "aaaaaaa", author: "Sara‮ Tester", ms: T0 + 8000, subject: "feat: x‮ evil", taskIds: ["A-1"] }];
  const rows = feedRows({ overlay: ov, commits, projectId: "p", knownIds: new Set(["A-1", "A-9"]) });
  assert.deepEqual(rows.map((r) => r.ms), [...rows.map((r) => r.ms)].sort((a, b) => b - a), "newest first");
  const kinds = rows.map((r) => r.kind);
  assert.deepEqual(decisionCounts(rows), { answered: 1, deferred: 2, evidence: 1 });
  assert.equal(kinds.filter((k) => k === "commit").length, 1);
  assert.equal(kinds.filter((k) => k === "transition").length, 1);
  assert.equal(kinds.filter((k) => k === "handoff").length, 1);
  assert.ok(!rows.some((r) => r.label === "made-up"), "an unknown event type is not shown");
  const answered = rows.find((r) => r.kind === "decision" && r.outcome === "answered");
  assert.equal(answered.target, "A-1", "the target is the task");
  assert.equal(answered.machine, "dev");
  assert.equal(answered.session, "dev/t7");
  assert.equal(rows.find((r) => r.outcome === "evidence").target, "c0ffee02", "no task: the item key");
  assert.equal(rows.find((r) => r.outcome === "deferred" && r.target === "c0ffee03").ms, T0 + 3000);
  const unknown = rows.find((r) => r.outcome === "decision");
  assert.equal(unknown.target, "A-9", "an outcome this Sara does not know shows generically");
  const commit = rows.find((r) => r.kind === "commit");
  assert.equal(commit.taskId, "A-1");
  assert.ok(!/[‪-‮⁦-⁩]/.test(JSON.stringify(rows)), "bidi controls are removed");
  assert.equal(rows.length <= 200, true);
});

test("activity: no WFC text and no answer text", () => {
  const ov = {
    ...emptyOverlay("p"),
    decisions: [{ id: "d1", ms: T0, outcome: "answered", taskKey: "p:A-1", answer: "SECRET-ANSWER-TEXT", note: "SECRET-NOTE-TEXT", reason: "SECRET-REASON-TEXT", sessions: [{ address: "t1", wfc: { message: "SECRET-WFC-MESSAGE", action: "SECRET-WFC-ACTION" } }], wfc: { message: "SECRET-WFC-MESSAGE" } }],
    activity: [{ id: "e1", type: EVENT.observation, what: "status", ms: T0 + 1, projectId: "p", taskKey: "p:A-1", taskId: "A-1", from: "a", to: "b", source: "handoff", message: "SECRET-WFC-MESSAGE", action: "SECRET-WFC-ACTION", needs: "SECRET-NEEDS-TEXT" }],
    defers: [{ sessionId: "s", since: 1, ms: T0 + 2, reason: "SECRET-REASON-TEXT" }],
  };
  const rows = feedRows({ overlay: ov, projectId: "p", knownIds: new Set(["A-1"]) });
  assert.equal(rows.length, 3, "the decision, the defer and the event are all listed");
  const text = JSON.stringify(rows);
  for (const secret of ["SECRET-ANSWER-TEXT", "SECRET-NOTE-TEXT", "SECRET-REASON-TEXT", "SECRET-WFC-MESSAGE", "SECRET-WFC-ACTION", "SECRET-NEEDS-TEXT"]) {
    assert.ok(!text.includes(secret), `${secret} reached the feed`);
  }
  // and what diffTaskStates builds from a model that carries need text holds none of it
  const withNeeds = (status) => ({ builtAt: 1, projects: [{ id: "p", source: { state: "live" }, needs: [{ key: "k", text: "SECRET-NEEDS-TEXT" }], tasks: [task("A-1", status, status === "todo" ? "planned" : "in_progress")] }] });
  assert.ok(!JSON.stringify(diffTaskStates(withNeeds("todo"), withNeeds("active"), T0)).includes("SECRET-NEEDS-TEXT"));
});

// ---- the workspace: events pushed after a rebuild --------------------------------------------------------------------

const handoff = (status) =>
  ["---", "status: active", "updated: 2026-12-01 05:00 +04", "---", "", "## Tasks", "", "Plan (code X) — plan `p.md`.", "", "| ID | Task | Status | Started | Finished |", "|---|---|---|---|---|", `| X-1 | One | ${status} | | |`, ""].join("\n");

// The push to the store runs beside the rebuild now, not inside it: wait until the ring has `n` events (3 s at most).
async function landed(store, n) {
  let got = -1;
  for (let i = 0; i < 600; i++) {
    got = (await store.loadOverlay("app")).activity.length;
    if (got === n) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  return got;
}
const until = async (pred) => {
  for (let i = 0; i < 600 && !pred(); i++) await new Promise((r) => setTimeout(r, 5));
  return pred();
};
const quiet = async () => {
  for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};

async function live() {
  const home = tempDir("sara-act-home-");
  const appHome = tempDir("sara-act-app-");
  mkdirSync(join(home, "Library", "Application Support", "WidgetForClaude", "sessions"), { recursive: true });
  const dir = join(home, "Projects", "App");
  makeRepo(dir, { files: { "HANDOFF.md": handoff("todo") } });
  const state = { now: Date.UTC(2026, 11, 1, 6, 0, 0), visible: true };
  const host = makeNodeHost({ home, appHome, now: () => state.now, visible: () => state.visible });
  host.setShared = () => null;
  const store = createStore(host);
  await store.updateRegistry(() => ({
    schema: 1,
    projects: [{ id: "app", name: "App", tz: { name: "UTC+04:00", offsetMin: 240 }, workspaceFolder: null, repos: [{ id: "app", root: "~/Projects/App", machine: null, label: "app" }], sources: { handoff: true, snapshot: null }, sensitive: [] }],
  }));
  const write = (status) => writeFileSync(join(dir, "HANDOFF.md"), handoff(status));
  return { host, state, store, write };
}

test("activity: one transition is pushed once", async (t) => {
  const { host, state, store, write } = await live();
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  await ws.refresh();
  assert.equal((await store.loadOverlay("app")).activity.length, 0, "the first load has nothing to compare with");
  write("active");
  await ws.refresh();
  assert.equal(await landed(store, 1), 1);
  const events = (await store.loadOverlay("app")).activity;
  assert.equal(events.length, 1);
  assert.equal(events[0].type, EVENT.transition);
  assert.deepEqual([events[0].taskId, events[0].from, events[0].to], ["X-1", "planned", "in_progress"]);
  await ws.refresh();
  await ws.refresh("app");
  await quiet();
  assert.equal((await store.loadOverlay("app")).activity.length, 1, "a rebuild with no change pushes nothing");
  assert.equal(ws.activityData("app").activity.length, 1, "the workspace's copy of the overlay has it");
  // a second realm (another copy of the mod) that reads the same change a moment later adds nothing
  const second = createWorkspace(host);
  t.after(() => second.wfc.stop());
  await second.refresh();
  write("todo");
  state.now += 1000; // an event's id is its task, kind and time: a second change at the same millisecond would be a repeat
  await ws.refresh();
  assert.equal(await landed(store, 2), 2);
  await second.refresh();
  await quiet();
  assert.equal((await store.loadOverlay("app")).activity.length, 2, "the other copy saw the same change: not pushed twice");
});

test("activity: a lost load pushes nothing", async (t) => {
  const { host, state, store, write } = await live();
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  await ws.refresh();
  const cx = initCx();
  ws.ensureStarted(cx);
  const poll = cx.timers.find((x) => x.ms === POLL_MS);
  assert.ok(poll, "the poll timer runs");
  write("active");
  // the changed HANDOFF's read is slow: the load is in flight when the poll gives it up
  const read = host.readTextFile;
  let release = null;
  host.readTextFile = (path, ...rest) => {
    if (path.endsWith("/HANDOFF.md") && release === null) {
      return new Promise((resolve, reject) => {
        release = () => read(path, ...rest).then(resolve, reject);
      });
    }
    return read(path, ...rest);
  };
  const slow = ws.refresh();
  const until = async (pred) => {
    for (let i = 0; i < 400 && !pred(); i++) await new Promise((r) => setTimeout(r, 5));
    return pred();
  };
  assert.ok(await until(() => release !== null), "the load waits on its HANDOFF read");
  state.now += STUCK_MS + 1;
  state.visible = false; // the tick that follows the give-up does nothing
  poll.fn(cx);
  await release();
  assert.equal(await within(3000, slow), true);
  await quiet();
  assert.equal((await store.loadOverlay("app")).activity.length, 0, "the abandoned load pushed nothing");
  assert.equal(ws.model.projects[0].tasks[0].status, "todo", "and did not replace the model");
  // the next load sees the change once: the abandoned run left the old model in place
  state.visible = true;
  await ws.refresh();
  assert.equal(await landed(store, 1), 1, "the change is pushed once, by the load that landed");
});

// ---- a lost store write never holds the poll or wedges a project (SA-23 fix 1, B1) ------------------------------------

// The first write to a project's overlay never answers (a reload or a second copy's init lost the host call). `late`
// holds what finishes it, should it answer after all.
function loseFirstOverlayWrite(host) {
  const write = host.writeTextFile;
  const late = [];
  host.writeTextFile = (path, ...rest) => {
    if (path.endsWith("/projects/app.json") && late.length === 0) {
      return new Promise((resolve, reject) => late.push(() => write(path, ...rest).then(resolve, reject)));
    }
    return write(path, ...rest);
  };
  return late;
}
const word = (ov) => ov.activity.map((e) => `${e.from}>${e.to}`);

test("activity: a lost activity write does not hold the rebuild, and 21 s later the project's next write runs", async (t) => {
  const { host, state, store, write } = await live();
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  await ws.refresh();
  write("active");
  const late = loseFirstOverlayWrite(host);
  const rebuild = ws.refresh();
  assert.equal(await within(3000, rebuild), true, "the rebuild settles at once");
  assert.equal(ws.model.projects[0].tasks[0].status, "active", "and the model shows the change");
  assert.equal(await until(() => late.length === 1), true, "the activity write was started, and is lost");
  assert.equal(await within(3000, ws.store.update("zzz", (ov) => ov)), true, "another project is never held");
  state.now += PUSH_STUCK_MS + 1000;
  const next = ws.store.update("app", (ov) => pushActivity(ov, { id: "later", ms: 1 }));
  assert.equal(await within(3000, next), true, "21 s later a second update of that project settles");
  const disk = await store.loadOverlay("app");
  assert.deepEqual(disk.activity.map((e) => e.id), ["later"], "and it wrote");
});

test("activity: a late answer from an abandoned write leaves the file as the next write made it", async (t) => {
  const { host, state, store, write } = await live();
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  await ws.refresh();
  write("active");
  const late = loseFirstOverlayWrite(host);
  assert.equal(await within(3000, ws.refresh()), true, "the rebuild settles at once");
  assert.equal(await until(() => late.length === 1), true, "the activity write was started, and is lost");
  state.now += PUSH_STUCK_MS + 1000;
  assert.equal(await within(3000, ws.store.update("app", (ov) => pushActivity(ov, { id: "next", ms: 2 }))), true, "the next write runs");
  const path = join(host.appHome(), "sara", "projects", "app.json");
  const made = readFileSync(path, "utf8");
  const writes = host.calls.write.length;
  late[0](); // the lost write answers after all: its `expected` is stale, so the host refuses it
  await quiet();
  assert.equal(readFileSync(path, "utf8"), made, "the file is as the next write made it");
  assert.equal(host.calls.write.length, writes + 1, "the abandoned run made no write of its own after its host call settled");
  assert.deepEqual((await store.loadOverlay("app")).activity.map((e) => e.id), ["next"]);
});

test("activity: changes that arrive while a push is out are dropped and counted; after 20 s the next push starts", async (t) => {
  const { host, state, store, write } = await live();
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  await ws.refresh();
  assert.equal(ws.activityData("app").dropped, 0);
  write("active");
  const late = loseFirstOverlayWrite(host);
  assert.equal(await within(3000, ws.refresh()), true, "the rebuild settles at once"); // push 1 is out and lost
  assert.equal(await until(() => late.length === 1), true, "push 1 reached the host");
  write("review");
  state.now += 5_000;
  assert.equal(await within(3000, ws.refresh()), true);
  assert.equal(ws.activityData("app").dropped, 1, "the second change is dropped and counted");
  assert.equal(late.length, 1, "no second push while one is out");
  write("done");
  state.now += PUSH_STUCK_MS; // 25 s since push 1: it is abandoned and the next push starts
  assert.equal(await within(3000, ws.refresh()), true);
  assert.equal(await landed(store, 1), 1, "the new push wrote");
  const ring = ws.activityData("app").activity;
  assert.equal(ring.length, 1);
  assert.deepEqual([ring[0].from, ring[0].to], ["in_review", "complete"], "it holds the latest change; the dropped one is not recorded");
  assert.equal(ws.activityData("app").dropped, 1);
  const disk = readFileSync(join(host.appHome(), "sara", "projects", "app.json"), "utf8");
  late[0](); // the abandoned push answers: its result is ignored
  await quiet();
  assert.equal(readFileSync(join(host.appHome(), "sara", "projects", "app.json"), "utf8"), disk);
  assert.equal(ws.activityData("app").activity.length, 1);
  assert.deepEqual(word(await store.loadOverlay("app")), ["in_review>complete"]);
});

test("activity: a store update started in a copy's init settles", async () => {
  const { host } = await live();
  const d = initDrops(host);
  const s = createStore(d.host);
  let p;
  await d.init(() => {
    p = s.update("app", (ov) => pushActivity(ov, { id: "from-init", ms: 1 }));
  });
  assert.equal(await within(3000, p), true, "the update settles");
  assert.deepEqual(d.held, [], "no host call was started from a promise job queued during init");
  assert.deepEqual((await createStore(host).loadOverlay("app")).activity.map((e) => e.id), ["from-init"]);
});

// ---- the ring against the 1 MiB read cap (M5) ------------------------------------------------------------------------

test("activity: event ids carry no status words, from and to are capped, and a full ring stays small", () => {
  const CJK = "漢".repeat(60);
  const mk = (status) => ({ builtAt: 1, projects: [{ id: "heron-count", source: { state: "live" }, tasks: Array.from({ length: 100 }, (_v, i) => ({ key: `heron-count:RD-${i + 100}`, id: `RD-${i + 100}`, status: `${status}${CJK}`, delivery: "in_progress", source: { file: "/Users/x/code/heron/heron-web/HANDOFF.md" } })) }] });
  const one = diffTaskStates(mk("a"), mk("b"), T0)[0];
  assert.equal(one.id, `task.observation|heron-count:RD-100|status|${T0}`, "type, task, what and time make the id");
  assert.ok(!one.id.includes("漢"), "no status word in the id");
  assert.ok(one.from.length <= 24 && one.to.length <= 24, `from and to are capped at 24 (${one.from.length}, ${one.to.length})`);
  let ov = emptyOverlay("heron-count");
  for (let r = 0; r < 6; r++) ov = addEvents(ov, diffTaskStates(mk(String(r)), mk(String(r + 1)), T0 + r * 1000));
  assert.equal(ov.activity.length, 500, "a full ring");
  const bytes = Buffer.byteLength(JSON.stringify(ov, null, 2) + "\n", "utf8");
  assert.ok(bytes < 0.3 * 1024 * 1024, `a full ring of 24-character CJK status words is ${bytes} bytes (bound: 30% of 1 MiB = ${Math.floor(0.3 * 1024 * 1024)})`);
  // two events of one push never share an id
  assert.equal(new Set(ov.activity.map((e) => e.id)).size, 500);
});

// ---- session status observations (design §7; SA-23's Q2) ------------------------------------------------------------

const SID = "68052013-7c30-4a9a-80f8-d3e42274921d";
const MARK = "SESSION-MARKER-0f1e2d3c";
const wfcRec = (over = {}) => ({ sessionId: SID, pid: 100, state: "working", kind: null, since: T0, cwd: "/p/app/sub", ...over });
const projects = [{ id: "p", workspaceFolder: null, repos: [{ root: "/p/app", machine: null, live: null }] }];
const joinedOf = (over = {}) => [{ address: "dev/t3", taskKey: "p:A-1", projectId: "p", wfc: { sessionId: SID, pid: 100 }, ...over }];

test("activity: session status observations", () => {
  assert.equal(EVENT.session, "session.observation");
  // the first read has nothing to compare with: no event, whatever it holds
  const first = observeSessions(null, [wfcRec({ state: "waiting" })], { projects, joined: [], ms: T0 });
  assert.deepEqual(first.events, []);
  // an unchanged read: none
  const same = observeSessions(first.next, [wfcRec({ state: "waiting" })], { projects, joined: [], ms: T0 + 1000 });
  assert.deepEqual(same.events, []);
  // a status change on the next read: one event with the whitelisted fields
  const moved = observeSessions(same.next, [wfcRec({ state: "working", since: T0 + 5000 })], { projects, joined: joinedOf(), ms: T0 + 6000 });
  assert.equal(moved.events.length, 1);
  const e = moved.events[0];
  assert.deepEqual(
    { ...e, id: undefined },
    { id: undefined, type: "session.observation", what: "status", ms: T0 + 6000, projectId: "p", sessionId: SID, taskKey: "p:A-1", taskId: "A-1", address: "dev/t3", from: "waiting", to: "working", source: "wfc" },
  );
  assert.ok(!e.id.includes("waiting") && !e.id.includes("working"), "the id carries no status words");
  assert.deepEqual(Object.keys(e).sort(), ["address", "from", "id", "ms", "projectId", "sessionId", "source", "taskId", "taskKey", "to", "type", "what"]);
  // not joined to a terminal or a task: the fields are null; the project comes from the record's cwd
  const lone = observeSessions(moved.next, [wfcRec({ state: "finished", since: T0 + 9000 })], { projects, joined: [], ms: T0 + 9500 });
  assert.deepEqual([lone.events[0].address, lone.events[0].taskKey, lone.events[0].taskId, lone.events[0].projectId], [null, null, null, "p"]);
  // a session that appears, one that goes, one outside every project, and a record that is not the same process: no event
  const a = observeSessions(moved.next, [wfcRec({ sessionId: "other", pid: 7, state: "working" })], { projects, joined: [], ms: T0 + 10_000 });
  assert.deepEqual(a.events, [], "a new session and a vanished one");
  const out = observeSessions(moved.next, [wfcRec({ state: "waiting", cwd: "/elsewhere" })], { projects, joined: [], ms: T0 + 11_000 });
  assert.deepEqual(out.events, [], "outside every project");
  const pid2 = observeSessions(moved.next, [wfcRec({ pid: 999, state: "waiting" })], { projects, joined: [], ms: T0 + 12_000 });
  assert.deepEqual(pid2.events, [], "the same session id with another pid is another record, not a change");
  // two records sharing a session id are tracked apart
  const both = observeSessions(null, [wfcRec(), wfcRec({ pid: 200 })], { projects, joined: [], ms: T0 });
  const both2 = observeSessions(both.next, [wfcRec({ state: "waiting" }), wfcRec({ pid: 200 })], { projects, joined: [], ms: T0 + 1 });
  assert.equal(both2.events.length, 1);

  // two copies of the mod read one change a moment apart: the same id, so the ring keeps one
  const copy1 = observeSessions(moved.next, [wfcRec({ state: "waiting", since: T0 + 20_000 })], { projects, joined: joinedOf(), ms: T0 + 20_100 }).events;
  const copy2 = observeSessions(moved.next, [wfcRec({ state: "waiting", since: T0 + 20_000 })], { projects, joined: joinedOf(), ms: T0 + 20_900 }).events;
  assert.equal(copy1[0].id, copy2[0].id);
  let ov = addEvents(emptyOverlay("p"), copy1);
  ov = addEvents(ov, copy2);
  assert.equal(ov.activity.length, 1);
  // the same change seen a third time with yet another id (since moved): the repeat rule still drops it
  const copy3 = observeSessions(moved.next, [wfcRec({ state: "waiting", since: T0 + 20_500 })], { projects, joined: joinedOf(), ms: T0 + 21_000 }).events;
  assert.notEqual(copy3[0].id, copy1[0].id);
  assert.equal(addEvents(ov, copy3).activity.length, 1, "a repeat of the last event for that session is dropped");
  // a real change back and forth is kept, and a task event for the same task does not hide it
  ov = addEvents(ov, [{ id: "task|x", type: EVENT.transition, what: "delivery", ms: T0 + 22_000, projectId: "p", taskKey: "p:A-1", taskId: "A-1", from: "planned", to: "in_progress", source: "handoff" }]);
  const waitingNow = observeSessions(moved.next, [wfcRec({ state: "waiting", since: T0 + 20_000 })], { projects, joined: joinedOf(), ms: T0 + 20_100 }).next;
  const back = observeSessions(waitingNow, [wfcRec({ state: "working", since: T0 + 23_000 })], { projects, joined: joinedOf(), ms: T0 + 23_100 }).events;
  assert.deepEqual([back[0].from, back[0].to], ["waiting", "working"]);
  assert.equal(addEvents(ov, back).activity.length, 3, "a change back is a new event");

  // the feed: "session <short id> waiting → working", with the time and the address, and a click opens the task
  const rows = feedRows({ overlay: { ...emptyOverlay("p"), activity: [e] }, projectId: "p", knownIds: new Set(["A-1"]) });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, "session");
  assert.equal(rows[0].label, "session 68052013 waiting → working");
  assert.equal(rows[0].ms, T0 + 6000);
  assert.equal(rows[0].target, "dev/t3");
  assert.equal(rows[0].machine, "dev");
  assert.equal(rows[0].taskKey, "p:A-1");
  assert.equal(rows[0].source, "WFC");
  const loneRow = feedRows({ overlay: { ...emptyOverlay("p"), activity: [lone.events[0]] }, projectId: "p", knownIds: new Set(["A-1"]) })[0];
  assert.deepEqual([loneRow.target, loneRow.taskKey, loneRow.label], [null, null, "session 68052013 working → finished"]);
});

test("activity: each status change of one session is stored once", () => {
  // WFC's `since` may stay at the session's start while `updated` moves with every write (the one real record,
  // test/fixtures/wfc/working.json: since 02:01:05, updated 06:09:34): four changes after the first read are four events
  const MIN = 60_000;
  const seq = ["working", "waiting", "working", "waiting", "working"];
  let prev = null;
  let ov = emptyOverlay("p");
  for (let i = 0; i < seq.length; i++) {
    const r = observeSessions(prev, [wfcRec({ state: seq[i], since: T0, updated: T0 + (i + 1) * MIN })], { projects, joined: [], ms: T0 + (i + 1) * MIN + 400 });
    prev = r.next;
    ov = addEvents(ov, r.events);
  }
  assert.deepEqual(ov.activity.map((e) => `${e.from}>${e.to}`), ["working>waiting", "waiting>working", "working>waiting", "waiting>working"], "4 status changes: 4 stored events");
  assert.equal(new Set(ov.activity.map((e) => e.id)).size, 4);

  // the same change read by two copies of the mod, each at its own time: both read the same write, so the same id
  const base = observeSessions(null, [wfcRec({ state: "working", since: T0, updated: T0 + MIN })], { projects, joined: [], ms: T0 + MIN + 400 }).next;
  const seen = [T0 + 9 * MIN + 100, T0 + 9 * MIN + 900].map((ms) => observeSessions(base, [wfcRec({ state: "waiting", since: T0, updated: T0 + 9 * MIN })], { projects, joined: [], ms }).events);
  assert.equal(seen[0][0].id, seen[1][0].id, "two copies build one id");
  const two = addEvents(addEvents(emptyOverlay("p"), seen[0]), seen[1]);
  assert.equal(two.activity.length, 1, "the same change read by two copies: 1 stored event");
  // a record with no `updated` keeps the id from `since`, then from the read's time
  const old = observeSessions(base, [wfcRec({ state: "waiting", since: T0 + 5 * MIN })], { projects, joined: [], ms: T0 + 9 * MIN }).events[0];
  assert.ok(old.id.endsWith(`|status|${T0 + 5 * MIN}`), old.id);
  const bare = observeSessions(base, [wfcRec({ state: "waiting", since: null })], { projects, joined: [], ms: T0 + 9 * MIN }).events[0];
  assert.ok(bare.id.endsWith(`|status|${T0 + 9 * MIN}`), bare.id);
});

test("activity: the check sample has a session observation row with no WFC text", () => {
  // `herdr-app check` renders SAMPLE_ACTIVITY, so each row kind it holds is drawn in the mod runtime: a session observation too
  const events = SAMPLE_ACTIVITY.activity.filter((e) => e.type === EVENT.session);
  assert.equal(events.length, 1);
  assert.deepEqual(Object.keys(events[0]).sort(), ["address", "from", "id", "ms", "projectId", "sessionId", "source", "taskId", "taskKey", "to", "type", "what"], "the fields observeSessions writes, no other");
  const rows = feedRows({ overlay: SAMPLE_ACTIVITY, projectId: "harbor", knownIds: new Set(["UI-3"]) }).filter((r) => r.kind === "session");
  assert.deepEqual(rows.map((r) => [r.label, r.target, r.taskKey, r.source]), [["session check-00 working → waiting", "t3", "harbor:UI-3", "WFC"]]);
  assert.doesNotMatch(JSON.stringify(SAMPLE_ACTIVITY), /message|action/);
});

// The marker in `message` and `action` of the record on disk reaches no event, no stored byte and no row.
async function withSession(t, { attach = null } = {}) {
  const ctx = await live();
  const { host, state } = ctx;
  const FIXTURE_NOW = Date.parse("2026-12-01T06:10:00+04:00");
  state.now = FIXTURE_NOW;
  const dir = join(host.home(), "Library", "Application Support", "WidgetForClaude", "sessions");
  const realExec = host.exec;
  host.exec = (cmd, args, o) => (cmd === "ps" ? Promise.resolve({ code: 0, stdout: "48213 09:00:00 claude\n", stderr: "" }) : realExec(cmd, args, o));
  const fx = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures/wfc/working.json"), "utf8"));
  const cwd = join(host.home(), "Projects", "App");
  const record = (over) => JSON.stringify({ ...fx, cwd, session_id: SID, message: `Should I ${MARK}?`, action: `rm -rf ${MARK}`, ...over });
  writeFileSync(join(dir, "a.json"), record({ state: "working", since: "2026-12-01T02:01:05+04:00" }));
  const wfcRead = async (n) => {
    for (let i = 0; i < 400 && !(ctx.ws.wfc.sessions().length === 1 && ctx.ws.wfc.sessions()[0].state === n); i++) await new Promise((r) => setTimeout(r, 10));
    return ctx.ws.wfc.sessions()[0]?.state;
  };
  return { ...ctx, dir, record, wfcRead, setWs: (ws) => (ctx.ws = ws) };
}

test("activity: the workspace records a session's status change once, after the first read", async (t) => {
  const c = await withSession(t);
  const mk = () => {
    const ws = createWorkspace(c.host);
    t.after(() => ws.wfc.stop());
    return ws;
  };
  const ws = mk();
  c.setWs(ws);
  const cx = initCx();
  ws.ensureStarted(cx);
  assert.equal(await c.wfcRead("working"), "working", "the first read saw the record");
  await ws.refresh();
  await quiet();
  assert.equal((await c.store.loadOverlay("app")).activity.length, 0, "the first read pushes nothing");
  // a second copy of the mod (a second realm) is up before the change
  const other = mk();
  other.ensureStarted(initCx());
  for (let i = 0; i < 400 && other.wfc.sessions().length !== 1; i++) await new Promise((r) => setTimeout(r, 10));

  // each write stamps `updated`; `since` stays the session's start (02:01:05, from the first record)
  c.state.now += 4_000;
  writeFileSync(join(c.dir, "a.json"), c.record({ state: "waiting", kind: "permission", updated: "2026-12-01T06:10:04+04:00" }));
  assert.equal(await c.wfcRead("waiting"), "waiting");
  assert.equal(await landed(c.store, 1), 1);
  await other.wfc.refresh();
  await quiet();
  const events = (await c.store.loadOverlay("app")).activity;
  assert.equal(events.length, 1, "two copies saw it: one event");
  assert.deepEqual([events[0].type, events[0].sessionId, events[0].from, events[0].to, events[0].projectId, events[0].address, events[0].taskKey], ["session.observation", SID, "working", "waiting", "app", null, null]);
  assert.ok(events[0].ms >= Date.parse("2026-12-01T06:10:00+04:00"), "the observed time is the read's");
  // a refresh with the same record adds nothing; a change back adds the second event
  await ws.wfc.refresh();
  await quiet();
  assert.equal((await c.store.loadOverlay("app")).activity.length, 1);
  c.state.now += 4_000;
  writeFileSync(join(c.dir, "a.json"), c.record({ state: "working", updated: "2026-12-01T06:10:08+04:00" }));
  assert.equal(await c.wfcRead("working"), "working");
  assert.equal(await landed(c.store, 2), 2);
  const rows = feedRows({ overlay: ws.activityData("app"), projectId: "app", knownIds: new Set(["X-1"]) });
  assert.deepEqual(rows.filter((r) => r.kind === "session").map((r) => r.label), ["session 68052013 waiting → working", "session 68052013 working → waiting"]);
});

test("activity: no WFC message or action in a session observation", async (t) => {
  // pure: records that carry message and action fields (as a future parse might) leak nothing into an event
  const dirty = (state) => ({ ...wfcRec({ state }), message: `Should I ${MARK}?`, action: `rm ${MARK}`, transcriptPath: `/x/${MARK}.jsonl` });
  const a = observeSessions(null, [dirty("working")], { projects, joined: joinedOf({ message: MARK, action: MARK }), ms: T0 });
  const b = observeSessions(a.next, [dirty("waiting")], { projects, joined: joinedOf({ message: MARK, action: MARK, labels: { x: MARK } }), ms: T0 + 1 });
  assert.equal(b.events.length, 1);
  assert.ok(!JSON.stringify(b).includes(MARK), "no marker in an event or the state kept");
  assert.ok(!JSON.stringify(b).includes("Should I"));
  assert.ok(!JSON.stringify(feedRows({ overlay: { ...emptyOverlay("p"), activity: b.events }, projectId: "p" })).includes(MARK));

  // end to end: the record on disk holds the marker in `message` and `action`; it appears in no stored byte, row or log
  const logs = [];
  const saved = {};
  for (const m of ["log", "info", "warn", "error", "debug"]) {
    saved[m] = console[m];
    console[m] = (...x) => logs.push(x.map((y) => String(y)).join(" "));
  }
  const c = await withSession(t);
  let ws;
  try {
    ws = createWorkspace(c.host);
    t.after(() => ws.wfc.stop());
    c.setWs(ws);
    ws.ensureStarted(initCx());
    assert.equal(await c.wfcRead("working"), "working");
    await ws.refresh(); // the project is known, as it is some seconds after Herdr starts
    c.state.now += 4_000;
    writeFileSync(join(c.dir, "a.json"), c.record({ state: "waiting", kind: "asks", since: "2026-12-01T06:09:30+04:00" }));
    assert.equal(await c.wfcRead("waiting"), "waiting");
    assert.equal(await landed(c.store, 1), 1);
    await quiet();
  } finally {
    for (const m of Object.keys(saved)) console[m] = saved[m];
  }
  const stored = readFileSync(join(c.host.appHome(), "sara/projects/app.json"), "utf8");
  assert.ok(stored.includes("session.observation"), "the event is in the file");
  assert.ok(!stored.includes(MARK) && !stored.includes("Should I") && !stored.includes("rm -rf"), "no message or action in the store");
  const data = ws.activityData("app");
  assert.ok(!JSON.stringify(data).includes(MARK));
  const rows = feedRows({ overlay: data, projectId: "app" });
  assert.equal(rows.filter((r) => r.kind === "session").length, 1);
  assert.ok(!JSON.stringify(rows).includes(MARK), "no message or action in the feed");
  assert.ok(!logs.join("\n").includes(MARK), "none in a log line");
  assert.ok(!JSON.stringify(ws.sessions()).includes(MARK));
});
