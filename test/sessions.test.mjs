import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { boardColumn, buildSessions, joinWfc, normalizePath, projectForCwd } from "../mods/sara/core/sessions.js";
import { parseWfcRecord } from "../mods/sara/core/wfc.js";
import { buildQueue } from "../mods/sara/core/needs.js";
import { fgTtysFor, focusSession, parsePs, peek, PS_GAP_MS, PS_STUCK_MS, readHerdr, terminalTtys, ttysFor, TTY_TTL_MS } from "../mods/sara/adapters/herdr.js";
import { createWorkspace } from "../mods/sara/adapters/workspace.js";
import { labelsMatch as sendLabelsMatch, sendGate } from "../mods/sara/adapters/send.js";
import { labelsMatch } from "../mods/sara/core/binding.js";
import { makeNodeHost } from "./helpers/host.mjs";

// Herdr records are O-2's capture (test/fixtures/herdr), WFC records SA-0's (test/fixtures/wfc, message/action
// blanked). Projects are built by hand from the Shared contracts (plan: Model, Session).
const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = (p) => JSON.parse(readFileSync(join(ROOT, "test/fixtures", p), "utf8"));
const HOME = "/Users/owner";
const NOW = Date.UTC(2026, 11, 1, 4, 0, 0);
const MIN = 60_000;

const T = fixture("herdr/terminals.json");
const P = fixture("herdr/panes.json");
const S = fixture("herdr/spaces.json");
const clone = (x) => JSON.parse(JSON.stringify(x));
const base = (address) => clone(T.find((t) => t.address === address));
const basePane = (address) => clone(P.find((p) => p.terminal === address));

// A terminal shaped like the fixture's t3, with its own address, foreground pid, labels and cwd.
function term(address, { pid = 50_000, labels = {}, cwd = `${HOME}/Developer/sara-local`, state = "live", status = null, agent = false } = {}) {
  const t = base("t3");
  t.address = address;
  t.pid = pid;
  t.foreground = { ...t.foreground, pid, cwd };
  t.cwd = cwd;
  t.state = state;
  t.status = status;
  t.labels = { ...t.labels, "herdr.tab": `tb-${address}`, ...labels };
  if (agent) t.program = { ...t.program, key: "claude", name: "Claude Code", shell: false, agent: true };
  return t;
}
function pane(address, { cwd = `${HOME}/Developer/sara-local`, branch = null, name = null, status = null } = {}) {
  const p = basePane("t3");
  return { ...p, pane: `pn-${address}`, terminal: address, tab: `tb-${address}`, cwd, branch, name, status };
}
function space(tabs) {
  return { ...clone(S[1]), id: "sp-test", tabs: tabs.map(([id, name], i) => ({ ...clone(S[1].tabs[0]), id, index: i + 1, name, named: true })) };
}
const herdrOf = (terminals, { panes = [], agents = [], spaces = [] } = {}) => ({ terminals, agents, panes, spaces, machines: [{ name: null, layout: "ready" }] });

// A live WFC record from a fixture, with a chosen pid/tty/session id.
function wfc(file, over = {}) {
  const rec = parseWfcRecord(readFileSync(join(ROOT, "test/fixtures/wfc", file), "utf8"), file, HOME);
  return { ...rec, live: true, ...over };
}

function task(projectId, id, delivery = "in_progress") {
  return { key: `${projectId}:${id}`, id, title: `task ${id}`, status: delivery === "complete" ? "done" : "active", delivery, group: id.split("-")[0], deps: [], gates: [] };
}
function project(id, { workspace = null, repos = [], tasks = [] } = {}) {
  return {
    id,
    name: id,
    tz: { name: "UTC+04:00", offsetMin: 240 },
    workspaceFolder: workspace ? { path: workspace, machine: null } : null,
    sensitive: [],
    repos: repos.map(([rid, root, checkout = null]) => ({ id: rid, root, machine: null, label: rid, live: checkout ? { checkout } : null })),
    source: { state: "live", asOfMs: NOW, error: null },
    hasSnapshot: false,
    frontMatter: {},
    groups: [],
    tasks,
    needs: [],
    followups: [],
    milestones: [],
    unparsed: 0,
  };
}
const HERON = project("heron-count", {
  workspace: `${HOME}/code/heron`,
  repos: [
    ["frontend", `${HOME}/code/heron/heron-web`, `${HOME}/code/heron-redesign`],
    ["backend", `${HOME}/code/heron/pipeline`],
  ],
  tasks: [task("heron-count", "RD-12"), task("heron-count", "RD-15"), task("heron-count", "MD-1")],
});
const SARA = project("sara", { repos: [["sara", `${HOME}/Projects/Side Projects/Herdr-Sara`]], tasks: [task("sara", "SA-8")] });
const MODEL = { builtAt: NOW, projects: [HERON, SARA] };
const FRONT = `${HOME}/code/heron/heron-web`;

const binding = (id, address, { projectId = "heron-count", taskId = "RD-12", status = "active" } = {}) => {
  const labels = { "sara.project": projectId };
  if (taskId) labels["sara.task"] = taskId;
  labels["sara.binding"] = id;
  const slash = address.indexOf("/");
  return { id, projectId, taskId, machine: slash > 0 ? address.slice(0, slash) : null, address, labels, checkout: FRONT, role: taskId ? "task" : "project", firstSeenMs: NOW - 60 * MIN, lastSeenMs: NOW, status };
};
const labelsOf = (b) => ({ ...b.labels });
const one = (sessions, address) => sessions.find((s) => s.address === address);

// ---- the 12 named tests (plan SA-8) ----

test("sessions: longest prefix wins", () => {
  // Heron's workspace folder holds its repo roots: a session in a repo belongs to Heron either way, and the repo
  // root is the longer match; a session in the workspace folder itself matches only the folder.
  assert.equal(projectForCwd(`${HOME}/code/heron`, MODEL.projects), "heron-count");
  assert.equal(projectForCwd(`${FRONT}/src/app`, MODEL.projects), "heron-count");
  assert.equal(projectForCwd(`${HOME}/code/heron-redesign/lib`, MODEL.projects), "heron-count");
  // nested projects: the inner (longer) root wins over the outer one
  const outer = project("outer", { workspace: "/a" });
  const inner = project("inner", { repos: [["r", "/a/b"]] });
  assert.equal(projectForCwd("/a/b/c", [outer, inner]), "inner");
  assert.equal(projectForCwd("/a/b/c", [inner, outer]), "inner");
  assert.equal(projectForCwd("/a/x", [outer, inner]), "outer");
  // whole path segments only: /a/b never matches /a/bc
  assert.equal(projectForCwd("/a/bc", [inner]), null);
  assert.equal(projectForCwd("/a/b", [inner]), "inner");
  assert.equal(projectForCwd(`${HOME}/code/heron-old`, MODEL.projects), null);
  assert.equal(projectForCwd(`${HOME}/Projects/Side Projects/Herdr-Sara2`, MODEL.projects), null);
});

test("sessions: link precedence", () => {
  const b7 = binding("b7", "t7"); // RD-12
  const bp = binding("bp", "t8", { taskId: null }); // project session
  const terminals = [
    // label: sara.task + sara.binding naming a store binding, even though branch and name say other tasks
    term("t7", { labels: labelsOf(b7), cwd: FRONT }),
    // binding by address, labels still match, no sara.task: the project session
    term("t8", { labels: labelsOf(bp), cwd: FRONT }),
    // branch only (rd-15 → RD-15), its tab name says MD-1
    term("t9", { cwd: FRONT }),
    // tab name only
    term("t10", { cwd: FRONT }),
    // pane name only
    term("t11", { cwd: FRONT }),
    // an ID nobody has in this project
    term("t12", { cwd: FRONT }),
  ];
  const panes = [
    pane("t7", { cwd: FRONT, branch: "rd-15" }),
    pane("t8", { cwd: FRONT, branch: "rd-15" }),
    pane("t9", { cwd: FRONT, branch: "rd-15" }),
    pane("t10", { cwd: FRONT, branch: "main" }),
    pane("t11", { cwd: FRONT, branch: null, name: "RD-15 · fix" }),
    pane("t12", { cwd: FRONT, branch: "zz-99" }),
  ];
  const spaces = [space([["tb-t7", "MD-1 · dashboard"], ["tb-t8", "x"], ["tb-t9", "MD-1 · dashboard"], ["tb-t10", "MD-1 · dashboard ui"], ["tb-t11", "2"], ["tb-t12", "ZZ-99"]])];
  const sessions = buildSessions({ herdr: herdrOf(terminals, { panes, spaces }), wfcSessions: [], ttys: new Map(), model: MODEL, bindings: [b7, bp] });
  const view = (a) => {
    const s = one(sessions, a);
    return [s.link, s.taskKey, s.role, s.projectId];
  };
  assert.deepEqual(view("t7"), ["label", "heron-count:RD-12", "task", "heron-count"]);
  assert.deepEqual(view("t8"), ["binding", null, "project", "heron-count"]);
  assert.deepEqual(view("t9"), ["branch", "heron-count:RD-15", null, "heron-count"]);
  assert.deepEqual(view("t10"), ["name", "heron-count:MD-1", null, "heron-count"]);
  assert.deepEqual(view("t11"), ["name", "heron-count:RD-15", null, "heron-count"]);
  assert.deepEqual(view("t12"), [null, null, null, "heron-count"]);
  // a detached binding links nothing: t7 falls back to its branch
  const detached = buildSessions({ herdr: herdrOf(terminals, { panes, spaces }), wfcSessions: [], ttys: new Map(), model: MODEL, bindings: [{ ...b7, status: "detached" }] });
  assert.deepEqual([one(detached, "t7").link, one(detached, "t7").taskKey], ["branch", "heron-count:RD-15"]);
});

test("sessions: wfc join by foreground pid", () => {
  // t3 and t5 are the O-2 capture's terminals; the record's claude_pid is t5's foreground pid
  const terminals = [base("t3"), base("t5")];
  const rec = wfc("working.json", { pid: terminals[1].foreground.pid, tty: "ttys001" });
  const joined = joinWfc({ terminals, wfcSessions: [rec], ttys: new Map() });
  assert.deepEqual([...joined.keys()], ["t5"]);
  assert.equal(joined.get("t5"), rec);
  const sessions = buildSessions({ herdr: herdrOf(terminals, { panes: P, spaces: S }), wfcSessions: [rec], ttys: new Map(), model: MODEL, bindings: [] });
  assert.equal(sessions.length, 2, "the joined record is not listed again as an unjoined session");
  const t5 = one(sessions, "t5");
  assert.equal(t5.wfc.sessionId, rec.sessionId);
  assert.equal(t5.wfc.pid, rec.pid);
  assert.equal(t5.spaceId, "sp0ee816bbcefbe1c911fc2790bce4beb3");
  assert.equal(t5.tabId, "tb63aa6d9ab03553295a0023ad0055d5a8");
  assert.equal(t5.paneId, "pc1b626277fa49b4cb7204d494c3f2979");
  assert.equal(one(sessions, "t3").wfc, null);
  // no pid match and no tty → no join
  assert.equal(joinWfc({ terminals, wfcSessions: [{ ...rec, pid: 1234, tty: null }], ttys: new Map() }).size, 0);
});

test("sessions: tty fallback", () => {
  const terminals = [term("t3", { pid: 44570 }), term("t5", { pid: 45004 })];
  // claude is not the terminal's foreground pid (a wrapper is) but ps saw it in the foreground group of ttys009
  const rec = wfc("waiting-asks.json", { pid: 48213, tty: "ttys009" });
  const ttys = new Map([["t3", "ttys008"], ["t5", "ttys009"]]);
  const fgTtys = new Map([[48213, "ttys009"]]);
  const joined = joinWfc({ terminals, wfcSessions: [rec], ttys, fgTtys });
  assert.deepEqual([...joined.keys()], ["t5"]);
  // the same tty written as a device path joins too
  assert.deepEqual([...joinWfc({ terminals, wfcSessions: [{ ...rec, tty: "/dev/ttys009" }], ttys, fgTtys }).keys()], ["t5"]);
  // ps's "no tty" (??) never matches a record
  assert.equal(joinWfc({ terminals, wfcSessions: [{ ...rec, tty: "??" }], ttys: new Map([["t5", "??"]]), fgTtys: new Map([[48213, "??"]]) }).size, 0);
});

test("sessions: tty fallback needs claude in the foreground", async () => {
  // A terminal's tty comes from its foreground pid, so "tty matches, pid doesn't" means the record's Claude is on that
  // tty but is not the foreground process. ps's stat says whether it is in the tty's foreground process group ("+");
  // fgTtys = pid → tty for the processes ps saw with "+" (adapters/herdr.js fgTtysFor).
  // 1. Claude A (pid 500, Asked) suspended with ctrl-Z (stat T); Claude B (pid 600, no record) started in the same tab
  const a = wfc("finished.json", { pid: 500, tty: "ttys009", sessionId: "a", asksQuestion: true });
  const t3 = term("t3", { pid: 600 });
  const ttys = new Map([["t3", "ttys009"]]);
  const fgB = new Map([[600, "ttys009"]]);
  assert.equal(joinWfc({ terminals: [t3], wfcSessions: [a], ttys, fgTtys: fgB }).size, 0, "A must not join B's terminal");
  const sessions = buildSessions({ herdr: herdrOf([t3]), wfcSessions: [a], ttys, fgTtys: fgB, model: MODEL, bindings: [] });
  assert.equal(one(sessions, "t3").wfc, null);
  assert.equal(one(sessions, "t3").waiting, null, "A's question is not shown on B's terminal");
  assert.deepEqual(sessions.filter((s) => s.address === null).map((s) => [s.wfc.sessionId, s.waiting]), [["a", "asked"]]);
  // 2. a stale record after /exit: the login shell (pid 400) is in front; the record's pid is gone (no ps row) or
  //    alive but not in front (stat S)
  const shell = term("t4", { pid: 400 });
  const stale = wfc("working.json", { pid: 501, tty: "ttys010", sessionId: "stale" });
  for (const fgTtys of [new Map([[400, "ttys010"]]), new Map()]) {
    assert.equal(joinWfc({ terminals: [shell], wfcSessions: [stale], ttys: new Map([["t4", "ttys010"]]), fgTtys }).size, 0);
  }
  // no foreground answer at all (ps failed or has not run): no tty join
  assert.equal(joinWfc({ terminals: [shell], wfcSessions: [stale], ttys: new Map([["t4", "ttys010"]]) }).size, 0);
  // 3. the plain tty case: Claude under a wrapper (the terminal's foreground pid 650), in the foreground group: joins
  const wrapped = wfc("waiting-asks.json", { pid: 700, tty: "ttys011", sessionId: "w" });
  const t5 = term("t5", { pid: 650 });
  const fgW = new Map([[650, "ttys011"], [700, "ttys011"]]);
  assert.deepEqual([...joinWfc({ terminals: [t5], wfcSessions: [wrapped], ttys: new Map([["t5", "ttys011"]]), fgTtys: fgW }).keys()], ["t5"]);
  // the record's tty must be the tty ps saw its pid in front of
  assert.equal(joinWfc({ terminals: [t5], wfcSessions: [{ ...wrapped, tty: "ttys012" }], ttys: new Map([["t5", "ttys012"]]), fgTtys: fgW }).size, 0);
  // 4. through the workspace: one ps asks about the terminals' foreground pids and the live records' pids, with stat.
  // Its rows are hand-written in the captured column shape (see `herdr: ps tty parsing`); pid 501 has no row (gone).
  const table = { 400: ["ttys010", "Ss+"], 500: ["ttys009", "T"], 600: ["ttys009", "S+"], 650: ["ttys011", "Ss+"], 700: ["ttys011", "S+"] };
  const host = makeNodeHost({ now: () => NOW, herdr: () => herdrOf([t3, shell, t5]) });
  host.exec = (cmd, args) => {
    host.calls.exec.push({ cmd, args: [...args] });
    const rows = String(args.at(-1)).split(",").filter((p) => table[p]).map((p) => `${p.padStart(5)} ${table[p][0].padEnd(8)} ${table[p][1].padEnd(4)}`);
    return Promise.resolve({ code: 0, stdout: `${rows.join("\n")}\n`, stderr: "" });
  };
  const ws = createWorkspace(host);
  ws.wfc.sessions = () => [a, stale, wrapped].map(({ live: _live, ...r }) => r);
  ws.sessions();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(host.calls.exec.map((c) => [c.cmd, ...c.args]), [["ps", "-o", "pid=,tty=,stat=", "-p", "400,500,501,600,650,700"]]);
  const live = ws.sessions();
  assert.deepEqual(live.filter((s) => s.wfc).map((s) => [s.address, s.wfc.sessionId]), [["t5", "w"], [null, "a"], [null, "stale"]]);
});

test("sessions: ambiguous tty no join", () => {
  const terminals = [term("t3", { pid: 44570 }), term("t5", { pid: 45004 }), term("t6", { pid: 45100 })];
  const rec = wfc("waiting-permission.json", { pid: 48213, tty: "ttys009" });
  const ttys = new Map([["t3", "ttys009"], ["t5", "ttys009"], ["t6", "ttys002"]]);
  const fgTtys = new Map([[48213, "ttys009"]]); // in front of its tty: only the shared tty stops the join
  assert.equal(joinWfc({ terminals, wfcSessions: [rec], ttys, fgTtys }).size, 0);
  const sessions = buildSessions({ herdr: herdrOf(terminals), wfcSessions: [rec], ttys, fgTtys, model: MODEL, bindings: [] });
  // neither terminal carries the record; it stays a read-only session of its own
  assert.ok(sessions.filter((s) => s.address).every((s) => s.wfc === null));
  const loose = sessions.filter((s) => s.address === null);
  assert.equal(loose.length, 1);
  assert.equal(loose[0].wfc.sessionId, rec.sessionId);
});

test("sessions: dead wfc record never joins", () => {
  const terminals = [term("t3", { pid: 44570 }), term("t5", { pid: 45004 })];
  const ttys = new Map([["t5", "ttys001"]]);
  for (const dead of [
    wfc("working.json", { pid: 45004, live: false }),
    wfc("working.json", { pid: 45004, tty: "ttys001", live: undefined }), // liveness unknown counts as dead
    (() => {
      const r = wfc("working.json", { pid: 45004 });
      delete r.live;
      return r;
    })(),
  ]) {
    assert.equal(joinWfc({ terminals, wfcSessions: [dead], ttys }).size, 0);
    const sessions = buildSessions({ herdr: herdrOf(terminals), wfcSessions: [dead], ttys, model: MODEL, bindings: [] });
    assert.equal(sessions.length, 2, "a dead record is not a session either");
    assert.ok(sessions.every((s) => s.wfc === null));
  }
});

test("sessions: wfc state wins", () => {
  const t5 = term("t5", { pid: 45004, status: "working", agent: true });
  const agents = [{ address: "t5", pane: "pn-t5", space: "sp-test", space_name: "s", tab: "tb-t5", tab_index: 1, tab_name: "x", status: "working", app: "claude-code", program: t5.program, title: "", pane_name: null, seq: 1, pinned: false, focused: false }];
  const rec = wfc("waiting-permission.json", { pid: 45004 });
  const [s] = buildSessions({ herdr: herdrOf([t5], { agents }), wfcSessions: [rec], ttys: new Map(), model: MODEL, bindings: [] });
  assert.equal(s.herdrStatus, "working", "Herdr's own status is kept as reported");
  assert.equal(s.wfc.state, "waiting");
  assert.equal(s.waiting, "permission");
  assert.equal(s.waitSinceMs, rec.since);
  assert.equal(s.column, "needs");
  assert.equal(s.app, "claude-code");
  // Herdr blocked, WFC working: WFC wins, nothing waits
  const blocked = [{ ...agents[0], status: "blocked" }];
  const [w] = buildSessions({ herdr: herdrOf([{ ...t5, status: "blocked" }], { agents: blocked }), wfcSessions: [wfc("working.json", { pid: 45004 })], ttys: new Map(), model: MODEL, bindings: [] });
  assert.equal(w.waiting, null);
  assert.equal(w.column, "working");
});

test("sessions: board columns", () => {
  const terminals = [
    term("t1x", { pid: 101 }),
    term("t2x", { pid: 102 }),
    term("t3x", { pid: 103 }),
    term("t4x", { pid: 104, status: "blocked", agent: true }),
    term("t5x", { pid: 105, status: "done", agent: true }),
    term("t6x", { pid: 106, status: "working", agent: true }),
    term("t7x", { pid: 107 }), // a plain shell
  ];
  const recs = [
    wfc("working.json", { pid: 101, sessionId: "w" }),
    wfc("finished.json", { pid: 102, sessionId: "f" }),
    wfc("finished.json", { pid: 103, sessionId: "q", asksQuestion: true }),
  ];
  const sessions = buildSessions({ herdr: herdrOf(terminals), wfcSessions: recs, ttys: new Map(), model: MODEL, bindings: [] });
  const cols = Object.fromEntries(sessions.map((s) => [s.address, [s.column, s.waiting]]));
  assert.deepEqual(cols, {
    t1x: ["working", null],
    t2x: ["finished", null],
    t3x: ["needs", "asked"],
    t4x: ["needs", "blocked"],
    t5x: ["finished", null],
    t6x: ["working", null],
    t7x: ["idle", null],
  });
  for (const s of sessions) assert.equal(boardColumn(s), s.column);
  assert.equal(boardColumn({ waiting: null, wfc: null, herdrStatus: "idle" }), "idle");
  assert.equal(boardColumn({ waiting: null, wfc: { state: "waiting" }, herdrStatus: "blocked" }), "idle", "an uncounted WFC wait is not Herdr's blocked");
});

test("sessions: status time kept for display", () => {
  // Herdr's status_ms (an absolute UTC ms, like created_ms) is kept as statusSinceMs on every session, waiting or not;
  // waitSinceMs keeps its meaning (only a waiting session has one).
  const at = NOW - 9 * MIN;
  const done = { ...term("t5x", { pid: 105, status: "done", agent: true }), status_ms: at };
  const blocked = { ...term("t4x", { pid: 104, status: "blocked", agent: true }), status_ms: at - MIN };
  const shell = term("t7x", { pid: 107 });
  shell.status_ms = null;
  const rec = wfc("working.json", { pid: 101, sessionId: "w" });
  const joined = { ...term("t1x", { pid: 101 }), status_ms: at - 2 * MIN };
  const sessions = buildSessions({ herdr: herdrOf([done, blocked, shell, joined]), wfcSessions: [rec, wfc("working.json", { pid: 999, sessionId: "u" })], ttys: new Map(), model: MODEL, bindings: [] });
  const by = Object.fromEntries(sessions.map((s) => [s.address ?? "unjoined", s]));
  assert.equal(by.t5x.statusSinceMs, at);
  assert.equal(by.t5x.waitSinceMs, null, "a finished session does not wait");
  assert.equal(by.t4x.statusSinceMs, at - MIN);
  assert.equal(by.t4x.waitSinceMs, at - MIN, "a blocked one keeps its wait time as before");
  assert.equal(by.t7x.statusSinceMs, null);
  assert.equal(by.t1x.statusSinceMs, at - 2 * MIN, "kept under a WFC record too");
  assert.equal(by.unjoined.statusSinceMs, null, "a record outside Herdr has no Herdr status time");
});

test("sessions: other sessions", () => {
  const terminals = [term("t3", { cwd: `${HOME}/Developer/sara-local` }), term("t4", { cwd: "/tmp" })];
  const sessions = buildSessions({ herdr: herdrOf(terminals), wfcSessions: [], ttys: new Map(), model: MODEL, bindings: [] });
  assert.deepEqual(sessions.map((s) => s.projectId), [null, null]);
  assert.deepEqual(sessions.map((s) => s.taskKey), [null, null]);
  // the O-2 capture's own terminals all sit outside every project
  const real = buildSessions({ herdr: herdrOf(T, { panes: P, spaces: S }), wfcSessions: [], ttys: new Map(), model: MODEL, bindings: [] });
  assert.equal(real.length, 4);
  assert.ok(real.every((s) => s.projectId === null && s.column === "idle"));
  // a folder on another machine claims that machine's sessions only, never one on this Mac
  const remote = project("remote", { repos: [["r", "/srv/app"]] });
  remote.repos[0].machine = "dev";
  const here = [term("t3", { cwd: "/srv/app/x" }), term("dev/t9", { cwd: "/srv/app/x" })];
  const mixed = buildSessions({ herdr: herdrOf(here), wfcSessions: [wfc("working.json", { pid: 31337, cwd: "/srv/app" })], ttys: new Map(), model: { builtAt: NOW, projects: [remote] }, bindings: [] });
  assert.deepEqual(mixed.map((s) => [s.address, s.projectId]), [["t3", null], ["dev/t9", "remote"], [null, null]]);
});

test("sessions: relabelled terminal loses binding", () => {
  const b7 = binding("b7", "t7");
  const run = (labels, { bindings = [b7], address = "t7" } = {}) => {
    const sessions = buildSessions({ herdr: herdrOf([term(address, { labels, cwd: FRONT })], { panes: [pane(address, { cwd: FRONT })] }), wfcSessions: [], ttys: new Map(), model: MODEL, bindings });
    return [sessions[0].link, sessions[0].taskKey, sessions[0].role];
  };
  assert.deepEqual(run(labelsOf(b7)), ["label", "heron-count:RD-12", "task"]);
  // another task on the label
  assert.deepEqual(run({ ...labelsOf(b7), "sara.task": "RD-15" }), [null, null, null]);
  // sara.binding gone or replaced
  const { "sara.binding": _, ...noId } = labelsOf(b7);
  assert.deepEqual(run(noId), [null, null, null]);
  assert.deepEqual(run({ ...labelsOf(b7), "sara.binding": "b8" }), [null, null, null]);
  // another project
  assert.deepEqual(run({ ...labelsOf(b7), "sara.project": "sara" }), [null, null, null]);
  // the address reused by a fresh terminal (core restart): no labels, no binding
  assert.deepEqual(run({}), [null, null, null]);
  // the same labels on a terminal at another address do not carry the binding with them
  assert.deepEqual(run(labelsOf(b7), { address: "t9" }), [null, null, null]);
  // the project binding loses its link when a task label appears on it
  const bp = binding("bp", "t7", { taskId: null });
  assert.deepEqual(run(labelsOf(bp), { bindings: [bp] }), ["binding", null, "project"]);
  assert.deepEqual(run({ ...labelsOf(bp), "sara.task": "RD-12" }, { bindings: [bp] }), [null, null, null]);
  // every label the binding recorded must still be there: one more on the binding, missing on the terminal → no link
  const extra = { ...b7, labels: { ...b7.labels, "sara.role": "task" } };
  assert.deepEqual(run(labelsOf(b7), { bindings: [extra] }), [null, null, null]);
  assert.deepEqual(run({ ...labelsOf(b7), "sara.role": "task" }, { bindings: [extra] }), ["label", "heron-count:RD-12", "task"]);
});

test("sessions: the link rule is the send gate's rule", () => {
  // One label rule (core/binding.js) for the Sessions view and the send gate: as far as labels go, a terminal Sara
  // shows linked to a binding is one the gate would type into, and the other way round.
  const b7 = binding("b7", "t7");
  const cases = [
    ["as bound", labelsOf(b7), b7],
    ["sara.binding replaced", { ...labelsOf(b7), "sara.binding": "b8" }, b7],
    ["another task", { ...labelsOf(b7), "sara.task": "RD-15" }, b7],
    ["another project", { ...labelsOf(b7), "sara.project": "sara" }, b7],
    ["a task label on a project binding", labelsOf(b7), { ...b7, taskId: null, labels: { "sara.project": "heron-count", "sara.binding": "b7" } }],
    ["a label the binding recorded is gone", labelsOf(b7), { ...b7, labels: { ...b7.labels, "sara.role": "task" } }],
    ["a binding without an id", labelsOf(b7), { ...b7, id: "" }],
  ];
  for (const [what, labels, b] of cases) {
    const herdr = herdrOf([term("t7", { labels, cwd: FRONT, status: "idle", agent: true })]);
    const [s] = buildSessions({ herdr, wfcSessions: [], ttys: new Map(), model: MODEL, bindings: [b] });
    assert.equal(sendGate({ session: s, binding: b }).ok, s.link === "label" || s.link === "binding", what);
  }
  // send.js re-exports the core rule (launch.js imports it from there)
  assert.equal(sendLabelsMatch, labelsMatch);
});

test("sessions: finished session leaves delivery unchanged", () => {
  const model = clone(MODEL);
  const before = JSON.stringify(model);
  const b7 = binding("b7", "t7");
  const rec = wfc("finished.json", { pid: 45004 });
  const sessions = buildSessions({ herdr: herdrOf([term("t7", { pid: 45004, labels: labelsOf(b7), cwd: FRONT, status: "done", agent: true })]), wfcSessions: [rec], ttys: new Map(), model, bindings: [b7] });
  assert.equal(sessions[0].column, "finished");
  assert.equal(sessions[0].taskKey, "heron-count:RD-12");
  assert.equal(JSON.stringify(model), before, "the model is not touched");
  assert.equal(model.projects[0].tasks.find((t) => t.id === "RD-12").delivery, "in_progress");
});

test("sessions: unjoined wfc kept", () => {
  const terminals = [base("t3"), base("t5")];
  const rec = wfc("waiting-asks.json"); // pid 48213, ttys001, Terminal.app, cwd = Heron's workspace folder
  const sessions = buildSessions({ herdr: herdrOf(terminals, { panes: P, spaces: S }), wfcSessions: [rec], ttys: new Map([["t3", "ttys004"]]), model: MODEL, bindings: [] });
  assert.equal(sessions.length, 3);
  const s = sessions.find((x) => x.address === null);
  assert.deepEqual(
    { address: s.address, machine: s.machine, app: s.app, projectId: s.projectId, taskKey: s.taskKey, link: s.link, role: s.role, column: s.column, waiting: s.waiting, account: s.account },
    { address: null, machine: null, app: "Terminal.app", projectId: "heron-count", taskKey: null, link: null, role: null, column: "needs", waiting: "question", account: ".claude-work" },
  );
  assert.equal(s.wfc.tty, "ttys001");
  assert.equal(s.waitSinceMs, rec.since);
  const q = buildQueue({ projects: MODEL.projects, sessions, overlays: {}, now: NOW });
  assert.deepEqual(q.counts, { total: 1, decisions: 0, sessions: 1 });
  assert.equal(q.rows[0].sessions[0].session, s);
  assert.equal(q.rows[0].projectId, "heron-count");
  // working and finished records join no terminal either and land in their columns
  const w = buildSessions({ herdr: herdrOf(terminals), wfcSessions: [wfc("working.json"), wfc("finished.json")], ttys: new Map(), model: MODEL, bindings: [] }).filter((x) => !x.address);
  assert.deepEqual(w.map((x) => [x.column, x.projectId]), [["working", "heron-count"], ["finished", null]]);
});

// ---- the glance check through the workspace (SA-6 review, Review Focus 3) ----

test("needs: glance keeps row through the workspace", () => {
  const pid = process.pid; // the only pid a real `ps` sees from here
  let status = "done";
  const t7 = () => {
    const t = term("t7", { pid, cwd: FRONT, status, agent: true });
    return t;
  };
  const agentRow = () => ({ address: "t7", pane: "pn-t7", space: "sp-test", space_name: "s", tab: "tb-t7", tab_index: 1, tab_name: "RD-12 · x", status, app: "claude-code", program: t7().program, title: "", pane_name: null, seq: 1, pinned: false, focused: status !== "done" });
  const host = makeNodeHost({ now: () => NOW, herdr: () => herdrOf([t7()], { agents: [agentRow()], panes: [pane("t7", { cwd: FRONT, status })] }) });
  const ws = createWorkspace(host);
  // the source's sessions() returns live records only, without a `live` flag: the workspace stamps it
  const { live: _live, ...rec } = wfc("finished.json", { pid, sessionId: "asked-1", since: NOW - 30 * MIN, asksQuestion: true });
  ws.wfc.sessions = () => [{ ...rec }];
  for (const s of ["done", "idle", "working", null]) {
    status = s; // Herdr: done → the owner glances → idle
    const q = ws.queue();
    assert.equal(q.rows.length, 1, `herdr status ${s}`);
    assert.equal(q.rows[0].sessions[0].session.address, "t7");
    assert.equal(q.rows[0].sessions[0].waiting, "asked");
    assert.equal(q.rows[0].ageMs, 30 * MIN);
  }
  // it leaves when WFC leaves finished-with-"?"
  ws.wfc.sessions = () => [{ ...rec, state: "working", asksQuestion: false }];
  assert.equal(ws.queue().rows.length, 0);
});

// ---- extra cases on the join (security judgement) ----

test("sessions: pid beats tty", () => {
  const terminals = [term("t3", { pid: 44570 }), term("t5", { pid: 45004 })];
  const rec = wfc("working.json", { pid: 44570, tty: "ttys009" });
  const joined = joinWfc({ terminals, wfcSessions: [rec], ttys: new Map([["t3", "ttys004"], ["t5", "ttys009"]]) });
  assert.deepEqual([...joined.keys()], ["t3"]);
  // a second record that only shares t3's tty (in front of it) does not displace the pid match, and joins nothing
  const other = wfc("finished.json", { pid: 999, tty: "ttys004", sessionId: "other" });
  const both = joinWfc({ terminals, wfcSessions: [other, rec], ttys: new Map([["t3", "ttys004"], ["t5", "ttys009"]]), fgTtys: new Map([[999, "ttys004"]]) });
  assert.deepEqual([...both.entries()].map(([a, r]) => [a, r.sessionId]), [["t3", rec.sessionId]]);
});

test("sessions: two records claim one terminal", () => {
  // two live records with the same pid (a stale record after /clear): the terminal is ambiguous, neither joins
  const terminals = [term("t5", { pid: 45004 })];
  const a = wfc("working.json", { pid: 45004, sessionId: "a" });
  const b = wfc("finished.json", { pid: 45004, sessionId: "b" });
  assert.equal(joinWfc({ terminals, wfcSessions: [a, b], ttys: new Map() }).size, 0);
  // two records on one tty, both in its foreground group, neither the foreground pid: no join
  const c = wfc("working.json", { pid: 1, tty: "ttys009", sessionId: "c" });
  const d = wfc("working.json", { pid: 2, tty: "ttys009", sessionId: "d" });
  const fgCD = new Map([[1, "ttys009"], [2, "ttys009"]]);
  assert.equal(joinWfc({ terminals, wfcSessions: [c, d], ttys: new Map([["t5", "ttys009"]]), fgTtys: fgCD }).size, 0);
  // two terminals reporting one foreground pid (never expected): no join, and no tty fallback either
  const twins = [term("t5", { pid: 45004 }), term("t6", { pid: 45004 })];
  assert.equal(joinWfc({ terminals: twins, wfcSessions: [{ ...a, tty: "ttys009" }], ttys: new Map([["t5", "ttys009"]]), fgTtys: new Map([[45004, "ttys009"]]) }).size, 0);
});

test("sessions: only live local terminals join", () => {
  // a terminal on another machine has its own pids and ttys; an exited terminal's pid may be reused
  const remote = term("dev/t5", { pid: 45004 });
  const exited = term("t6", { pid: 45005, state: "exited" });
  const rec = wfc("working.json", { pid: 45004, tty: "ttys009" });
  const rec2 = wfc("working.json", { pid: 45005, tty: "ttys010", sessionId: "x" });
  const ttys = new Map([["dev/t5", "ttys009"], ["t6", "ttys010"]]);
  assert.equal(joinWfc({ terminals: [remote, exited], wfcSessions: [rec, rec2], ttys }).size, 0);
  const sessions = buildSessions({ herdr: herdrOf([remote, exited]), wfcSessions: [rec, rec2], ttys, model: MODEL, bindings: [] });
  assert.equal(one(sessions, "dev/t5").machine, "dev");
  assert.equal(one(sessions, "dev/t5").wfc, null);
  assert.equal(sessions.filter((s) => s.address === null).length, 2);
  // two entries with one address (never expected from Herdr): neither takes the record, whatever their pids
  const dup = term("t5", { pid: 45004 });
  assert.equal(joinWfc({ terminals: [dup, term("t5", { pid: 45010 })], wfcSessions: [rec] }).size, 0);
  assert.equal(joinWfc({ terminals: [dup, clone(dup)], wfcSessions: [rec] }).size, 0);
});

test("sessions: shared session id stays two sessions", () => {
  // two waiting, unjoined records with one session_id (a resumed session in two windows): two Sessions, and the
  // queue loses neither of them
  const a = wfc("waiting-permission.json", { pid: 48213, tty: "ttys001" });
  const b = wfc("waiting-asks.json", { pid: 37991, tty: "ttys002" });
  assert.equal(a.sessionId, b.sessionId);
  const sessions = buildSessions({ herdr: herdrOf([]), wfcSessions: [a, b], ttys: new Map(), model: MODEL, bindings: [] });
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessions.map((s) => [s.wfc.pid, s.wfc.tty, s.waiting]), [[48213, "ttys001", "permission"], [37991, "ttys002", "question"]]);
  const q = buildQueue({ projects: MODEL.projects, sessions, overlays: {}, now: NOW });
  const queued = q.rows.flatMap((r) => r.sessions.map((x) => x.session));
  assert.equal(queued.length, 2);
  assert.ok(queued.includes(sessions[0]) && queued.includes(sessions[1]));
  // one row each: two sessions wait, so the header counts two
  assert.equal(q.rows.length, 2);
  assert.equal(q.counts.sessions, 2);
});

test("sessions: wfc text never reaches a session", () => {
  const raw = { ...wfc("finished.json", { pid: 45004 }), message: "SECRET-MESSAGE do the thing?", action: "SECRET-ACTION rm -rf" };
  const loose = { ...raw, pid: 7, sessionId: "loose" };
  const sessions = buildSessions({ herdr: herdrOf([term("t5", { pid: 45004 })]), wfcSessions: [raw, loose], ttys: new Map(), model: MODEL, bindings: [] });
  const text = JSON.stringify(sessions);
  assert.ok(!text.includes("SECRET-"));
  for (const s of sessions) assert.deepEqual(Object.keys(s.wfc).sort(), ["account", "asksQuestion", "kind", "pid", "sessionId", "since", "state", "tty"]);
});

test("sessions: cwd is normalised before matching", () => {
  assert.equal(normalizePath("/a/b/"), "/a/b");
  assert.equal(normalizePath("/a//b/./c/.."), "/a/b");
  assert.equal(normalizePath("/.."), "/");
  assert.equal(normalizePath("a/b"), null);
  assert.equal(normalizePath("~/x"), null);
  const inner = project("inner", { repos: [["r", "/a/b/"]] });
  assert.equal(projectForCwd("/a/b/", [inner]), "inner");
  assert.equal(projectForCwd("/a/b/c/..", [inner]), "inner");
  assert.equal(projectForCwd("/a/b/../bc", [inner]), null, "`..` cannot smuggle /a/bc in under /a/b");
  assert.equal(projectForCwd("/a/b/..", [inner]), null);
  assert.equal(projectForCwd("relative/a/b", [inner]), null);
  assert.equal(projectForCwd(null, [inner]), null);
  // a project rooted at / would claim every session: it claims none
  assert.equal(projectForCwd("/a/b", [project("root", { repos: [["r", "/"]] })]), null);
  // two projects on one folder: ambiguous, no project
  assert.equal(projectForCwd("/a/b/c", [inner, project("twin", { workspace: "/a/b" })]), null);
});

// ---- adapters/herdr.js ----

test("herdr: ps tty parsing", async () => {
  // Captured on this Mac by the SA-8 reviewer (`ps -o pid=,tty= -p 1`): the pid right-aligned, "??" for no tty and
  // trailing spaces. The row is read, and it has no tty and is in front of nothing.
  assert.deepEqual([...parsePs("    1 ??      ")], [[1, { tty: null, fg: false }]]);
  // Captured on this Mac (O-1, test/fixtures/ps): a job under an interactive zsh in a pty, running and then after
  // SIGTSTP (what ctrl-Z sends). Running, the job is in front ("+") and zsh is not; stopped, zsh has the terminal back
  // and the job is "T" without "+", so a record with the job's pid can no longer tty-join.
  const ps = (f) => readFileSync(join(ROOT, "test/fixtures/ps", f), "utf8");
  const running = parsePs(ps("stat-running.txt"));
  assert.deepEqual([...running], [[12359, { tty: "ttys008", fg: false }], [12360, { tty: "ttys008", fg: true }]]);
  assert.deepEqual([...fgTtysFor([12360], running)], [[12360, "ttys008"]]);
  const suspended = parsePs(ps("stat-suspended.txt"));
  assert.deepEqual([...suspended], [[12359, { tty: "ttys008", fg: true }], [12360, { tty: "ttys008", fg: false }]]);
  assert.deepEqual([...fgTtysFor([12360], suspended)], []);
  // Hand-written rows in the same column shape, for the parser's edge cases (other stats, no tty, odd lines).
  const out = [
    "  600 ttys009  S+  ", // in the foreground process group of its tty
    "  500 ttys009  T   ", // stopped with ctrl-Z: not in front
    "  777 ttys010  Ss  ", // a session leader in the background
    "13944 ??       Ss  ", // no tty
    "45004 ttys011  R+  ",
    "not a row",
    "    9 -        S   ",
    "",
  ].join("\n");
  const procs = parsePs(out);
  assert.deepEqual([...procs], [
    [600, { tty: "ttys009", fg: true }],
    [500, { tty: "ttys009", fg: false }],
    [777, { tty: "ttys010", fg: false }],
    [13944, { tty: null, fg: false }],
    [45004, { tty: "ttys011", fg: true }],
    [9, { tty: null, fg: false }],
  ]);
  const terminals = [term("t5", { pid: 45004 }), term("t6", { pid: 777 }), term("dev/t7", { pid: 45004 }), term("t8", { pid: 13944 })];
  assert.deepEqual([...ttysFor(terminals, procs)], [["t5", "ttys011"], ["t6", "ttys010"]]);
  // a stale map: t5 now runs another foreground pid, so its old tty is not reused
  const moved = [term("t5", { pid: 46000 }), term("t6", { pid: 777 })];
  assert.deepEqual([...ttysFor(moved, procs)], [["t6", "ttys010"]]);
  // of the asked pids, only those ps saw in front of a tty: never a stopped, background, tty-less or missing one
  assert.deepEqual([...fgTtysFor([500, 600, 777, 13944, 45004, 31337, null, 0], procs)], [[600, "ttys009"], [45004, "ttys011"]]);
  // the real column shape on this Mac, from ps on this test's own process
  const r = await makeNodeHost().exec("ps", ["-o", "pid=,tty=,stat=", "-p", String(process.pid)]);
  assert.equal(r.code, 0);
  assert.deepEqual([...parsePs(r.stdout).keys()], [process.pid]);
});

test("herdr: tty cache refreshes when the terminal set changes", async () => {
  let now = NOW;
  const host = makeNodeHost({ now: () => now });
  const pid = process.pid;
  // pid 100000 is past macOS's range: one pid ps rejects would empty the answer for all
  const set1 = [term("t5", { pid }), term("dev/t9", { pid: 1 }), term("t6", { pid: 0 }), term("t8", { pid, state: "exited" }), term("t11", { pid: 100000 })];
  await terminalTtys(host, set1);
  const psCalls = () => host.calls.exec.filter((c) => c.cmd === "ps");
  assert.equal(psCalls().length, 1);
  // only live local terminals with a valid pid are asked about
  assert.deepEqual(psCalls()[0].args, ["-o", "pid=,tty=,stat=", "-p", String(pid)]);
  await terminalTtys(host, set1);
  now += TTY_TTL_MS - 1;
  await terminalTtys(host, set1);
  assert.equal(psCalls().length, 1, "cached within 15 s");
  const set2 = [...set1, term("t10", { pid: process.ppid })];
  await terminalTtys(host, set2);
  assert.equal(psCalls().length, 2, "a new terminal refreshes at once");
  now += TTY_TTL_MS;
  await terminalTtys(host, set2);
  assert.equal(psCalls().length, 3, "and the cache expires after 15 s");
  // the address reused with another foreground pid: refreshed once the last start is PS_GAP_MS behind (the old
  // pid's tty is never reused: `herdr: ps tty parsing`)
  const set3 = [term("t5", { pid: process.ppid }), term("t10", { pid: process.ppid })];
  await terminalTtys(host, set3);
  assert.equal(psCalls().length, 3, "within 2 s of the last start: no new ps");
  now += PS_GAP_MS;
  const m = await terminalTtys(host, set3);
  assert.equal(psCalls().length, 4);
  assert.ok([...m.ttys.keys()].every((a) => a === "t5" || a === "t10"));
  // a live record's pid is asked in the same call (one ps per refresh), with the same pid checks
  now += PS_GAP_MS;
  await terminalTtys(host, set3, [pid, 100000, 0, null]);
  assert.equal(psCalls().length, 5, "a new record pid refreshes too");
  assert.deepEqual(psCalls()[4].args, ["-o", "pid=,tty=,stat=", "-p", [pid, process.ppid].sort((x, y) => x - y).join(",")]);
  // no terminals: no ps at all
  const before = psCalls().length;
  assert.equal((await terminalTtys(host, [], [pid])).ttys.size, 0);
  assert.equal(psCalls().length, before);
});

test("herdr: one ps in flight", async () => {
  // Foreground pids change whenever the owner runs a command in a Herdr shell, and each change is a new cache key.
  // Render-time ps stays bounded whatever the keys do: one in flight at most, starts at least PS_GAP_MS apart.
  let now = NOW;
  let fg = 4000;
  const answers = []; // answers[i](stdout) settles the i-th ps
  const host = makeNodeHost({ now: () => now, herdr: () => herdrOf([term("t5", { pid: fg })]) });
  host.exec = (cmd, args) => {
    host.calls.exec.push({ cmd, args: [...args] });
    return new Promise((resolve) => answers.push((stdout = "") => resolve({ code: 0, stdout, stderr: "" })));
  };
  const ps = () => host.calls.exec.filter((c) => c.cmd === "ps").length;
  const flush = () => new Promise((r) => setImmediate(r));
  const ws = createWorkspace(host);
  const { live: _live, ...rec } = wfc("working.json", { pid: 999, tty: "ttys009" });
  ws.wfc.sessions = () => [{ ...rec }];
  ws.sessions();
  assert.equal(ps(), 1, "started directly in the render that found it due");
  for (let i = 1; i < 20; i++) {
    fg = 4000 + i;
    ws.sessions();
  }
  assert.equal(ps(), 1, "20 renders with 20 foreground pids: one ps in flight");
  // it settles half a second after its start; the key has moved, but nothing starts before the gap
  now += 500;
  answers[0]();
  await flush();
  ws.sessions();
  now += PS_GAP_MS - 501;
  ws.sessions();
  assert.equal(ps(), 1, "settled, but not 2 s since it started");
  now += 1;
  ws.sessions();
  assert.equal(ps(), 2, "settled and 2 s passed: the next one");
  // far more than 2 s pass while that one is in flight: still one
  now += 5 * PS_GAP_MS;
  fg += 1;
  ws.sessions();
  assert.equal(ps(), 2, "2 s passed, but it has not settled");
  answers[1]();
  await flush();
  ws.sessions();
  assert.equal(ps(), 3, "settled and 2 s passed");
  // a ps that never settles (a lost host call) holds the slot for PS_STUCK_MS, then it is abandoned
  fg += 1;
  now += PS_STUCK_MS;
  ws.sessions();
  assert.equal(ps(), 3, "in flight for a minute: still waited for");
  now += 1;
  ws.sessions();
  assert.equal(ps(), 4, "stuck past a minute: abandoned, the next one starts");
  // the abandoned one answering late changes nothing; the one in flight is used
  const rows = (...pids) => pids.map((p) => `${String(p).padStart(5)} ttys009  S+  `).join("\n");
  answers[2](rows(fg, 999));
  await flush();
  assert.equal(one(ws.sessions(), "t5").wfc, null, "an abandoned run's answer is ignored");
  answers[3](rows(fg, 999));
  await flush();
  assert.equal(one(ws.sessions(), "t5").wfc?.sessionId, rec.sessionId, "the answer of the run in flight is used");
  assert.equal(ps(), 4);
});

test("herdr: focus and peek only focus", () => {
  const host = makeNodeHost({ hc: () => Promise.reject(new Error("no hc in this test")) });
  const [s] = buildSessions({ herdr: herdrOf(T.filter((t) => t.address === "t5"), { panes: P, spaces: S }), wfcSessions: [], ttys: new Map(), model: MODEL, bindings: [] });
  assert.equal(focusSession(host, s), true);
  assert.deepEqual(host.calls.run, [
    { name: "space.select", args: { id: "sp0ee816bbcefbe1c911fc2790bce4beb3" } },
    { name: "tab.select", args: { id: "tb63aa6d9ab03553295a0023ad0055d5a8" } },
    { name: "pane.focus", args: { terminal: "t5" } },
  ]);
  assert.equal(peek(host, "t5"), true);
  assert.deepEqual(host.calls.run.at(-1), { name: "terminal.peek", args: { terminal: "t5" } });
  // a read-only (unjoined) session and odd addresses are refused
  const n = host.calls.run.length;
  assert.equal(focusSession(host, { ...s, address: null }), false);
  assert.equal(peek(host, null), false);
  assert.equal(peek(host, "--force"), false);
  assert.equal(peek(host, "t5\nrm"), false);
  assert.equal(host.calls.run.length, n);
  assert.equal(host.calls.hc.length, 0);
  assert.equal(host.calls.exec.length, 0);
  // under herdr-app check nothing runs
  const checking = makeNodeHost({ checking: true });
  assert.equal(focusSession(checking, s), false);
  assert.equal(peek(checking, "t5"), false);
  assert.equal(checking.calls.run.length, 0);
});

test("herdr: readHerdr fills missing lists", () => {
  const host = makeNodeHost({ herdr: () => ({ terminals: T, agents: null }) });
  const h = readHerdr(host);
  assert.equal(h.terminals.length, 4);
  assert.deepEqual([h.agents, h.panes, h.spaces, h.machines], [[], [], [], []]);
});

test("sessions: workspace sessions are stable between renders", () => {
  const host = makeNodeHost({ now: () => NOW, herdr: () => herdrOf(clone(T), { panes: clone(P), spaces: clone(S) }) });
  const ws = createWorkspace(host);
  const a = ws.sessions();
  assert.equal(a.length, 4);
  assert.equal(ws.sessions(), a, "same inputs → the same array");
  assert.equal(host.calls.exec.length, 0, "no WFC record: no ps");
});
