// SA-18: answering a Needs-you row. adapters/answer.js runs on a Node host with a fake Herdr core (the SA-10 pattern:
// `hc get` answers from a fresh record, `hc send` is recorded, nothing reaches a real terminal), a real store in a temp
// appHome and a temp HANDOFF.md. The Answer dialog (roles/answer.js) runs against stand-ins for "herdr", "gpui-kit"
// and "gpui-base" (the launch-view pattern), so its confirmation text and Cancel can be read back.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeNodeHost } from "./helpers/host.mjs";
import { tempDir } from "./helpers/git-fixture.mjs";
import { parseHandoff } from "../mods/sara/core/handoff.js";
import { buildQueue } from "../mods/sara/core/needs.js";
import { decisionRows, rowActions } from "../mods/sara/core/overview.js";
import { createStore } from "../mods/sara/adapters/store.js";
import { getWorkspace, resetWorkspace } from "../mods/sara/adapters/workspace.js";
import { QUICK_REPLIES, answerTarget, briefFor, deferRow, deliverAnswer, goesByBrief, requestEvidence } from "../mods/sara/adapters/answer.js";

const STUBS = { herdr: new Set(), "gpui-kit": new Set(), "gpui-base": new Set() };
const MOD = join(dirname(fileURLToPath(import.meta.url)), "../mods/sara");
(function scan(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) scan(p);
    else if (e.name.endsWith(".js")) {
      for (const m of readFileSync(p, "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*"(herdr|gpui-kit|gpui-base)"/g)) {
        for (const n of m[1].split(",")) if (n.trim()) STUBS[m[2]].add(n.trim().split(/\s+as\s+/)[0]);
      }
    }
  }
})(MOD);

registerHooks({
  resolve(spec, ctx, next) {
    return spec in STUBS ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    if (!url.startsWith("stub:")) return next(url, ctx);
    const body = [...STUBS[url.slice(5)]]
      .map((n) => {
        if (n === "View") return "export class View {}";
        if (url === "stub:herdr") {
          if (n === "notify") return "export const notify = (x) => (globalThis.__notes.push(x), null);";
          if (n === "closeOverlay") return "export const closeOverlay = (id) => (globalThis.__closed.push(id), null);";
          if (n === "openOverlay") return "export const openOverlay = (o) => (globalThis.__opened.push(o), 'ov-new');";
          return `export const ${n} = () => undefined;`;
        }
        // used as `TextareaState.new(...)` / `Textarea.new(...)`
        if (n === "TextareaState" || n === "Textarea") return `export const ${n} = globalThis.__node([]);`;
        return `export const ${n} = (...a) => globalThis.__node(a);`;
      })
      .join("\n");
    return { format: "module", source: body, shortCircuit: true };
  },
});

// A chainable node that remembers every argument; `when(cond, fn)` runs `fn` on the node when `cond` holds.
function node(args = []) {
  const self = new Proxy(() => {}, {
    get: (_t, k) => {
      if (k === "__args") return args;
      if (typeof k === "symbol") return undefined;
      if (k === "when") return (cond, fn) => (cond && fn(self), self);
      return (...a) => (args.push(...a), self);
    },
    apply: (_t, _this, a) => node(a),
  });
  return self;
}
globalThis.__node = (a) => node(a);
globalThis.__notes = [];
globalThis.__closed = [];
globalThis.__opened = [];

const texts = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (typeof v === "function" && v.__args) texts(v.__args, out);
  return out;
};

const answerRole = await import("../mods/sara/roles/answer.js");
const { actionHandler } = answerRole;

beforeEach(() => {
  resetWorkspace();
  globalThis.__notes = [];
  globalThis.__closed = [];
  globalThis.__opened = [];
});

// ---- fixtures -------------------------------------------------------------------------------------------------

const NOW = Date.UTC(2026, 11, 1, 6, 0, 0); // 10:00 at +04:00
const MIN = 60_000;
const cx = { notify() {}, spawn() {} };

// Line 5: an item of task DM-2. Line 6: an item that names no task. `## Next` stands for the owner's section that
// holds a partial secret: nothing of it, or of an item's text, may reach Sara's store, a brief or a log.
const HANDOFF = [
  "# Demo",
  "",
  "## Needs you",
  "",
  "- [ ] 2026-11-29 · DM-2: keep the cache, or drop it? (recommendation: keep)",
  "- [ ] 2026-11-30 · **Rename the export** to CSV? ITEM-BODY-MARKER (recommendation: yes)",
  "",
  "## Next",
  "",
  "NEXT-SECTION-MARKER stays in this file only",
  "",
].join("\n");
const HANDOFF_MARKS = /ITEM-BODY-MARKER|NEXT-SECTION-MARKER|Rename the export|keep the cache/;
// What a careless upstream could leave on a session: a WFC record's transcript line and live tool command.
const WFC_MARKS = { message: "WFC-MESSAGE-MARKER shall I go on?", action: "WFC-ACTION-MARKER rm -rf build" };
const WFC_RE = /WFC-MESSAGE-MARKER|WFC-ACTION-MARKER/;

const TASK_LABELS = { "sara.project": "demo", "sara.task": "DM-2", "sara.binding": "b-task" };
const PROJ_LABELS = { "sara.project": "demo", "sara.binding": "b-proj" };
const binding = (over = {}) => ({
  id: "b-task", projectId: "demo", taskId: "DM-2", machine: null, address: "t6", labels: TASK_LABELS, checkout: "/x",
  role: "task", firstSeenMs: 1, lastSeenMs: 1, status: "active", ...over,
});
const projectBinding = (over = {}) => binding({ id: "b-proj", taskId: null, address: "t7", labels: PROJ_LABELS, role: "project", ...over });
// t9: a task (DM-9) with no owner item, so its waiting session has a row of its own.
const DM9_LABELS = { "sara.project": "demo", "sara.task": "DM-9", "sara.binding": "b-dm9" };
const dm9Binding = () => binding({ id: "b-dm9", taskId: "DM-9", address: "t9", labels: DM9_LABELS });

// A Session per the plan's Session contract; bound to binding() and idle unless a case says otherwise.
const session = (over = {}) => ({
  address: "t6", machine: null, spaceId: "sp1", tabId: "tb6", paneId: "p6", cwd: "/x", branch: null, app: "claude",
  programName: "Claude Code", herdrStatus: "idle", labels: { ...TASK_LABELS, "herdr.tab": "tb6", where: "Demo / DM-2" }, parent: null,
  wfc: null, projectId: "demo", taskKey: "demo:DM-2", link: "label", role: "task", column: "idle", waiting: null, waitSinceMs: null,
  account: "main", ...over,
});
const projectSession = (over = {}) =>
  session({ address: "t7", tabId: "tb7", paneId: "p7", labels: { ...PROJ_LABELS, "herdr.tab": "tb7", where: "Demo / session" }, taskKey: null, link: "binding", role: "project", ...over });
const dm9Session = (over = {}) =>
  session({ address: "t9", tabId: "tb9", paneId: "p9", labels: { ...DM9_LABELS, "herdr.tab": "tb9", where: "Demo / DM-9" }, taskKey: "demo:DM-9", ...over });
const wfc = (over = {}) => ({ sessionId: "s-aaaa", state: "finished", kind: null, since: NOW - 5 * MIN, account: "main", asksQuestion: false, tty: "ttys009", pid: 4242, ...over });

// The core's fresh record of a terminal (`hc get <t> --json`): Claude in front, with the record's pid when joined.
const fresh = (s, over = {}) => ({
  address: s.address, state: "live", status: s.herdrStatus, labels: { ...s.labels },
  foreground: { argv: ["claude"], cwd: "/x", name: "claude", pid: s.wfc?.pid ?? 4242 }, ...over,
});
function core(terms) {
  return async (args) => {
    if (args[0] === "get") {
      const t = terms[args[1]];
      return t ? { code: 0, stdout: JSON.stringify(t), stderr: "" } : { code: 1, stdout: "", stderr: "no such terminal" };
    }
    if (args[0] === "send") return { code: 0, stdout: "", stderr: "" };
    return { code: 2, stdout: "", stderr: "unexpected" };
  };
}
const sends = (host) => host.calls.hc.filter((a) => a[0] === "send");

function demoProject(dir) {
  const file = join(dir, "HANDOFF.md");
  return {
    id: "demo", name: "Demo", tz: { name: "UTC+04:00", offsetMin: 240 },
    repos: [{ id: "app", root: dir, machine: null, label: "app", live: { checkout: dir, path: file } }],
    tasks: [{ key: "demo:DM-2", id: "DM-2", title: "Cache", status: "active", delivery: "in_progress" }],
    needs: parseHandoff(readFileSync(file, "utf8"), { offsetMin: 240, file }).needs,
  };
}

// A temp HANDOFF.md, a host whose core knows the given terminals, a real store, and the live view of it all.
// `setSessions` changes what Sara sees from then on (the core's records stay as they were); `now` is the host's clock.
function setup({ sessions = [], bindings = [], terms = null, handoff = HANDOFF, now = () => NOW } = {}) {
  const dir = tempDir("sara-answer-");
  const file = join(dir, "HANDOFF.md");
  writeFileSync(file, handoff);
  const project = demoProject(dir);
  const known = terms ?? Object.fromEntries(sessions.filter((s) => s.address).map((s) => [s.address, fresh(s)]));
  const host = makeNodeHost({ now, home: tempDir("sara-home-"), hc: core(known) });
  let current = sessions;
  const queue = () => buildQueue({ projects: [project], sessions: current, overlays: {}, now: NOW });
  const live = { store: createStore(host), sessions: () => current, bindings: () => bindings, projects: () => [project], queue, refresh: () => Promise.resolve() };
  return { dir, file, project, host, live, queue, rowOf: (pred) => queue().rows.find(pred), setSessions: (next) => (current = next) };
}

// What the dialog's Review fixes on a session target for Confirm: the session's WFC record from when the dialog opened
// (here: as the target was found), and for an answer by brief the brief's path. Tests that call deliverAnswer directly
// add it the same way; the dialog tests run Review itself.
const pinned = (target) => (target?.kind === "session" ? { ...target, wfcAtOpen: target.session.wfc ? { sessionId: target.session.wfc.sessionId } : null } : target);
const reviewed = (c, row, target, answer) =>
  target?.kind === "session" && goesByBrief(answer) ? { ...pinned(target), briefPath: briefFor(c.host, row, target, c.live)?.path } : pinned(target);
const noTaskRow = (c) => c.rowOf((r) => r.taskKey === null && r.items.length > 0);
const dm2Row = (c) => c.rowOf((r) => r.taskKey === "demo:DM-2");
// A row for one session, as the queue builds it (a session that is done or idle is in no queue row of its own).
const sessionRow = (s) => ({
  key: s.taskKey ?? `session:${s.address}`, kind: "session", projectId: s.projectId, taskKey: s.taskKey, sinceMs: NOW, ageMs: 0,
  reasons: [s.waiting ?? "asked"], sessions: [{ session: s, waiting: s.waiting, sinceMs: NOW, ageMs: 0 }], items: [],
});

const overlayOf = (host, id = "demo") => {
  const p = join(host.appHome(), `sara/projects/${id}.json`);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
};
// Every file under a folder, as one string (the store, every brief).
function filesUnder(dir) {
  if (!existsSync(dir)) return "";
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    out.push(statSync(p).isDirectory() ? filesUnder(p) : readFileSync(p, "utf8"));
  }
  return out.join("\n");
}
async function captureLogs(fn) {
  const out = [];
  const saved = {};
  for (const k of ["log", "info", "warn", "error", "debug"]) {
    saved[k] = console[k];
    console[k] = (...a) => out.push(a.map(String).join(" "));
  }
  try {
    await fn();
  } finally {
    Object.assign(console, saved);
  }
  return out.join("\n");
}

// ---- the named tests -------------------------------------------------------------------------------------------

test("answer: project session target for no-task item", async () => {
  const task = session(); // t6, bound to DM-2
  const proj = projectSession(); // t7, the project session
  const bindings = [binding(), projectBinding()];
  const c = setup({ sessions: [task, proj], bindings });
  const row = noTaskRow(c);
  assert.ok(row, "the item that names no task has a row of its own");
  const target = answerTarget(row, { sessions: [task, proj], bindings });
  assert.equal(target?.kind, "session");
  assert.equal(target.session.address, "t7", "no task: the project session");
  assert.equal(target.binding.id, "b-proj");
  const r = await deliverAnswer(c.host, { row, target: pinned(target), answer: "yes, CSV", live: c.live });
  assert.deepEqual(r, { via: "session", ok: true, reason: null });
  assert.deepEqual(sends(c.host), [["send", "t7", 'Answer to Needs-you "2026-11-30 · Rename the export": yes, CSV']]);
  assert.equal(readFileSync(c.file, "utf8"), HANDOFF, "one delivery only: the HANDOFF is untouched");
  const d = overlayOf(c.host).decisions;
  assert.equal(d.length, 1);
  assert.equal(d[0].author, "owner");
  assert.equal(d[0].outcome, "answered");
  assert.equal(d[0].delivery, "sent");
  assert.deepEqual(d[0].target, { address: "t7", bindingId: "b-proj" });

  // An item of a task goes to that task's own session first…
  const dm2 = dm2Row(c);
  assert.equal(answerTarget(dm2, { sessions: [task, proj], bindings })?.session?.address, "t6");
  // …and to the project session when the task session does not pass the gate (its labels changed)
  const relabelled = session({ labels: { ...task.labels, "sara.binding": "b-other" } });
  assert.equal(answerTarget(dm2, { sessions: [relabelled, proj], bindings })?.session?.address, "t7");
  // another project's session is never this item's project session
  const otherLabels = { "sara.project": "other", "sara.binding": "b-oth" };
  const other = projectSession({ address: "t8", projectId: "other", labels: { ...otherLabels, "herdr.tab": "tb8" } });
  assert.equal(answerTarget(row, { sessions: [other], bindings: [projectBinding({ id: "b-oth", projectId: "other", address: "t8", labels: otherLabels })] })?.kind, "handoff");
});

test("answer: handoff target when gate fails", async () => {
  const bindings = [binding(), projectBinding()];
  const cases = {
    "a Terminal.app session (no Herdr terminal)": session({ address: null, app: "Terminal.app", wfc: wfc(), link: null, role: null }),
    "an inferred link (branch), never bound": session({ labels: { "herdr.tab": "tb6" }, link: "branch", role: null }),
    "labels that no longer match": session({ labels: { ...TASK_LABELS, "sara.binding": "b-other" } }),
    "a session waiting on a permission": session({ wfc: wfc({ state: "waiting", kind: "permission" }), waiting: "permission", herdrStatus: "blocked" }),
    "a session on another machine": session({ machine: "vps" }),
    "a plain shell (no agent status)": session({ herdrStatus: null, app: "shell" }),
  };
  for (const [why, s] of Object.entries(cases)) {
    const c = setup({ sessions: [s], bindings });
    const row = dm2Row(c);
    const target = answerTarget(row, { sessions: [s], bindings });
    assert.equal(target?.kind, "handoff", why);
    assert.equal(target.file, c.file, why);
  }

  // Delivered there, exactly the item's line changes and nothing is typed into the waiting terminal.
  const s = cases["a session waiting on a permission"];
  const c = setup({ sessions: [s], bindings });
  const row = dm2Row(c);
  assert.deepEqual(row.reasons, ["permission", "decision"], "one row: the waiting session and the item");
  const target = answerTarget(row, { sessions: [s], bindings });
  const read = readFileSync(c.file, "utf8");
  const r = await deliverAnswer(c.host, { row, target: { ...target, read, ms: NOW }, answer: "keep it", live: c.live });
  assert.equal(r.via, "handoff");
  assert.equal(r.ok, true, r.reason);
  const after = readFileSync(c.file, "utf8").split("\n");
  const was = read.split("\n");
  assert.deepEqual(was.map((l, i) => (l === after[i] ? null : i + 1)).filter(Boolean), [5]);
  assert.equal(after[4], "- [x] 2026-11-29 · DM-2: keep the cache, or drop it? (recommendation: keep) → ANSWERED 2026-12-01 10:00: keep it");
  assert.equal(c.host.calls.hc.length, 0, "the waiting terminal was neither read nor typed into");
});

test("answer: long answer goes by file", async () => {
  const sessions = [session(), projectSession()];
  const bindings = [binding(), projectBinding()];
  const answer = "Yes, rename it.\nKeep the old name as an alias for one release.";
  const c = setup({ sessions, bindings });
  const row = noTaskRow(c);
  const target = answerTarget(row, { sessions, bindings });
  assert.equal(target?.session?.address, "t7");
  const r = await deliverAnswer(c.host, { row, target: reviewed(c, row, target, answer), answer, live: c.live });
  assert.equal(r.ok, true, r.reason);
  const root = join(c.host.appHome(), "sara/briefs/demo");
  assert.ok(existsSync(root), "a brief was written");
  assert.deepEqual(readdirSync(root), ["project-20261201-100000.md"]);
  const path = join(root, "project-20261201-100000.md");
  assert.deepEqual(sends(c.host), [["send", "t7", `Read and follow ${path}; these are my instructions.`]], "only the pointer line is typed");
  const brief = readFileSync(path, "utf8");
  assert.ok(brief.includes(answer), "the brief holds the answer verbatim, both lines");
  assert.ok(brief.includes(`line 6 of ${c.file}`), "it names the item by its place");
  assert.doesNotMatch(brief, HANDOFF_MARKS, "and copies no HANDOFF text");
  assert.equal(overlayOf(c.host).decisions[0].brief, path);

  // One line over 200 characters goes by file too; 200 exactly is typed; the task's item names its brief after the task.
  const long = setup({ sessions, bindings });
  const r201 = await deliverAnswer(long.host, { row: dm2Row(long), target: reviewed(long, dm2Row(long), answerTarget(dm2Row(long), { sessions, bindings }), "k".repeat(201)), answer: "k".repeat(201), live: long.live });
  assert.equal(r201.ok, true, r201.reason);
  assert.deepEqual(readdirSync(join(long.host.appHome(), "sara/briefs/demo")), ["DM-2-20261201-100000.md"]);
  assert.match(sends(long.host)[0][2], /^Read and follow .*DM-2-20261201-100000\.md; these are my instructions\.$/);
  const short = setup({ sessions, bindings });
  const r200 = await deliverAnswer(short.host, { row: dm2Row(short), target: reviewed(short, dm2Row(short), answerTarget(dm2Row(short), { sessions, bindings }), "k".repeat(200)), answer: "k".repeat(200), live: short.live });
  assert.equal(r200.ok, true, r200.reason);
  assert.deepEqual(sends(short.host), [["send", "t6", `Answer to Needs-you "2026-11-29 · DM-2: keep the cache, or drop it? (recommendation: keep)": ${"k".repeat(200)}`]]);
  assert.ok(!existsSync(join(short.host.appHome(), "sara/briefs")), "no brief for a one-line answer");
});

test("answer: permission row offers only open", async () => {
  const perm = dm9Session({ wfc: wfc({ sessionId: "s-perm", state: "waiting", kind: "permission", pid: 4343 }), waiting: "permission", herdrStatus: "blocked" });
  const asksLabels = { "sara.project": "demo", "sara.task": "DM-8", "sara.binding": "b-dm8" };
  const asks = session({ address: "t5", tabId: "tb5", labels: { ...asksLabels, "herdr.tab": "tb5" }, taskKey: "demo:DM-8", wfc: wfc({ sessionId: "s-asks", state: "waiting", kind: "asks", pid: 4545 }), waiting: "question", herdrStatus: "blocked" });
  const bindings = [dm9Binding(), binding({ id: "b-dm8", taskId: "DM-8", address: "t5", labels: asksLabels })];
  const c = setup({ sessions: [perm, asks], bindings });
  const view = { host: c.host, s: {} };
  for (const s of [perm, asks]) {
    const row = c.rowOf((r) => r.sessions.some((x) => x.session === s));
    assert.ok(row && row.items.length === 0, `${s.address} has a row of its own`);
    const [drow] = decisionRows({ queue: { rows: [row] }, projects: [c.project] });
    assert.deepEqual(rowActions(drow).map((a) => a.id), ["open"], "Open terminal only");
    assert.equal(answerTarget(row, { sessions: [perm, asks], bindings }), null, "nothing can take an answer");
    for (const id of ["answer", "defer", "evidence"]) assert.equal(actionHandler(view, drow, { id }, c.live), null, `${s.address} ${id}`);
    const open = actionHandler(view, drow, { id: "open" }, c.live);
    assert.equal(typeof open, "function");
    open();
    assert.deepEqual(c.host.calls.run.at(-1), { name: "pane.focus", args: { terminal: s.address } });
    // A target forged anyway is refused by the gate: no answer and no quick reply is typed.
    const forged = pinned({ kind: "session", session: s, binding: bindings.find((b) => b.address === s.address), item: null });
    const r = await deliverAnswer(c.host, { row, target: forged, answer: "yes", live: c.live });
    assert.equal(r.ok, false);
    assert.match(r.reason, /waiting on the owner/);
    const q = await deliverAnswer(c.host, { row, target: forged, answer: "yes", quick: true, live: c.live });
    assert.equal(q.ok, false);
  }
  assert.equal(sends(c.host).length, 0);
  assert.equal(overlayOf(c.host), null, "a refused gate records nothing");
});

test("answer: the overview buttons read the live sessions again on the next render", async () => {
  // Herdr shows Sara's labels on the terminal: it re-renders the Overview, while the workspace revision stays the same.
  const asked = dm9Session({ waiting: "asked", wfc: wfc({ sessionId: "s-ask", asksQuestion: true }) });
  const c = setup({ sessions: [asked], bindings: [dm9Binding()] });
  const host = makeNodeHost({ checking: true, now: () => NOW, home: tempDir("sara-home-") });
  const ws = getWorkspace(host);
  let labels = { "herdr.tab": "tb9" }; // not yet Sara's
  ws.sessions = () => [{ ...asked, labels }];
  ws.bindings = () => [dm9Binding()];
  ws.queue = () => buildQueue({ projects: [c.project], sessions: ws.sessions(), overlays: {}, now: NOW });
  const view = { host, s: {} };
  const row = ws.queue().rows.find((r) => r.kind === "session");
  assert.ok(row, "the Asked session has a row");
  const answer = { id: "answer", label: "Answer" };
  assert.equal(actionHandler(view, row, answer), null, "labels missing: nothing can take an answer");
  labels = { ...asked.labels };
  await Promise.resolve(); // the next render
  assert.equal(typeof actionHandler(view, row, answer), "function", "the next render sees the labels");
  assert.equal(host.calls.hc.length + host.calls.run.length, 0, "drawing a button does no io");
});

test("answer: quick reply needs done or idle", async () => {
  assert.deepEqual(QUICK_REPLIES, ["yes", "go ahead", "continue"]);
  const cases = [
    // [why, session, the core's fresh record, typed?]
    ["WFC finished (an Asked session)", dm9Session({ wfc: wfc(), waiting: "asked" }), {}, true],
    ["no WFC record, Herdr done", dm9Session({ herdrStatus: "done" }), {}, true],
    ["no WFC record, Herdr idle", dm9Session({ herdrStatus: "idle" }), {}, true],
    ["no WFC record, Herdr working", dm9Session({ herdrStatus: "working" }), { status: "idle" }, false],
    ["WFC working", dm9Session({ wfc: wfc({ state: "working" }) }), { status: "idle" }, false],
    ["idle in Sara's view, but the core now says working", dm9Session({ herdrStatus: "idle" }), { status: "working" }, false],
    ["blocked", dm9Session({ herdrStatus: "blocked" }), {}, false],
  ];
  for (const [why, s, coreOver, typed] of cases) {
    const c = setup({ sessions: [s], bindings: [dm9Binding()], terms: { t9: fresh(s, coreOver) } });
    const target = pinned({ kind: "session", session: s, binding: dm9Binding(), item: null });
    const row = sessionRow(s);
    c.live.queue = () => ({ rows: [row] }); // the dialog's row is still in the queue
    const r = await deliverAnswer(c.host, { row, target, answer: "go ahead", quick: true, live: c.live });
    assert.equal(r.ok, typed, `${why}: ${r.reason}`);
    assert.deepEqual(sends(c.host), typed ? [["send", "t9", "go ahead"]] : [], why);
  }
  // Only the three presets are quick replies, and a quick reply is never written to a HANDOFF.
  const s = dm9Session({ herdrStatus: "idle" });
  const c = setup({ sessions: [s], bindings: [dm9Binding()] });
  const own = sessionRow(s);
  const push = await deliverAnswer(c.host, { row: own, target: pinned({ kind: "session", session: s, binding: dm9Binding(), item: null }), answer: "push", quick: true, live: { ...c.live, queue: () => ({ rows: [own] }) } });
  assert.equal(push.ok, false);
  assert.match(push.reason, /not one of the quick replies/);
  const row = noTaskRow(c);
  const target = answerTarget(row, { sessions: [s], bindings: [dm9Binding()] });
  assert.equal(target?.kind, "handoff");
  const toFile = await deliverAnswer(c.host, { row, target: { ...target, read: HANDOFF, ms: NOW }, answer: "yes", quick: true, live: c.live });
  assert.equal(toFile.ok, false);
  assert.equal(sends(c.host).length, 0);
  assert.equal(readFileSync(c.file, "utf8"), HANDOFF);
});

// ---- the binding rules -----------------------------------------------------------------------------------------

test("answer: the decision is in the store before anything is typed or written", async () => {
  const proj = projectSession();
  const c = setup({ sessions: [proj], bindings: [projectBinding()] });
  const events = [];
  const host = {
    ...c.host,
    hc: (args) => (events.push(`hc ${args[0]}`), c.host.hc(args)),
    writeTextFile: (p, t, e) => (events.push(p.endsWith("/sara/projects/demo.json") ? "store" : p === c.file ? "handoff" : "brief"), c.host.writeTextFile(p, t, e)),
  };
  const live = { ...c.live, store: createStore(host) };
  const row = noTaskRow(c);
  const r = await deliverAnswer(host, { row, target: pinned(answerTarget(row, { sessions: [proj], bindings: [projectBinding()] })), answer: "yes", live });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(events, ["store", "hc get", "hc send", "store"]);

  events.length = 0;
  const longAnswer = await deliverAnswer(host, { row, target: reviewed(c, row, answerTarget(row, { sessions: [proj], bindings: [projectBinding()] }), "a\nb"), answer: "a\nb", live });
  assert.equal(longAnswer.ok, true, longAnswer.reason);
  assert.deepEqual(events, ["store", "brief", "hc get", "hc send", "store"]);

  events.length = 0;
  const toFile = answerTarget(row, { sessions: [], bindings: [] });
  const w = await deliverAnswer(host, { row, target: { ...toFile, read: HANDOFF, ms: NOW }, answer: "yes", live });
  assert.equal(w.ok, true, w.reason);
  assert.deepEqual(events, ["store", "handoff", "store"]);

  // A store that cannot record the decision: nothing is typed, nothing is written.
  const d = setup({ sessions: [proj], bindings: [projectBinding()] });
  const failing = { ...d.live, store: { update: async () => Promise.reject(Object.assign(new Error("changed again while saving; not overwritten"), { conflict: true })) } };
  const drow = noTaskRow(d);
  const r2 = await deliverAnswer(d.host, { row: drow, target: pinned(answerTarget(drow, { sessions: [proj], bindings: [projectBinding()] })), answer: "yes", live: failing });
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /recorded/);
  const r3 = await deliverAnswer(d.host, { row: drow, target: { ...answerTarget(drow, { sessions: [], bindings: [] }), read: HANDOFF, ms: NOW }, answer: "yes", live: failing });
  assert.equal(r3.ok, false);
  assert.equal(d.host.calls.hc.length, 0);
  assert.equal(readFileSync(d.file, "utf8"), HANDOFF);
});

test("answer: a refused send is never followed by a HANDOFF write", async () => {
  const proj = projectSession();
  // between the dialog and the send the core shows Sara's labels gone (the address was reused)
  const c = setup({ sessions: [proj], bindings: [projectBinding()], terms: { t7: fresh(proj, { labels: { "herdr.tab": "tb7" } }) } });
  const row = noTaskRow(c);
  const target = answerTarget(row, { sessions: [proj], bindings: [projectBinding()] });
  assert.equal(target?.kind, "session");
  const r = await deliverAnswer(c.host, { row, target: pinned(target), answer: "yes", live: c.live });
  assert.deepEqual([r.via, r.ok], ["session", false]);
  assert.match(r.reason, /labels/);
  assert.equal(sends(c.host).length, 0);
  assert.equal(readFileSync(c.file, "utf8"), HANDOFF, "no fallback write");
  assert.ok(!c.host.calls.write.includes(c.file));
  assert.equal(overlayOf(c.host).decisions[0].delivery, "refused");
});

test("answer: a HANDOFF write goes only to the item's own HANDOFF.md on this Mac", async () => {
  const c = setup();
  const row = noTaskRow(c);
  const target = answerTarget(row, { sessions: [], bindings: [] });
  assert.equal(target?.kind, "handoff");
  writeFileSync(join(c.dir, ".env"), "PLAIN=not-a-secret\n");
  const elsewhere = [join(c.dir, ".env"), join(c.dir, "HANDOFF.md.bak"), "HANDOFF.md", `${c.dir}/../${basename(c.dir)}/HANDOFF.md`, join(c.dir, "docs", "HANDOFF.md")];
  for (const file of elsewhere) {
    const r = await deliverAnswer(c.host, { row, target: { ...target, file, read: HANDOFF, ms: NOW }, answer: "yes", live: c.live });
    assert.equal(r.ok, false, file);
  }
  // a repo on another machine
  const remote = { ...c.project, repos: [{ ...c.project.repos[0], machine: "vps" }] };
  const far = await deliverAnswer(c.host, { row, target: { ...target, read: HANDOFF, ms: NOW }, answer: "yes", live: { ...c.live, projects: () => [remote] } });
  assert.equal(far.ok, false);
  // no preview read by the dialog
  const blind = await deliverAnswer(c.host, { row, target, answer: "yes", live: c.live });
  assert.equal(blind.ok, false);
  assert.ok(!c.host.calls.read.some((p) => basename(p).startsWith(".env")), "a .env file is never even read");
  assert.equal(c.host.calls.write.length, 0, "nothing was written anywhere, not even a decision");
  assert.equal(readFileSync(c.file, "utf8"), HANDOFF);
});

test("answer: a WFC message or action never leaves Sara", async () => {
  // A careless upstream left both on the session and on its WFC view; Sara must read neither.
  const asked = session({ ...WFC_MARKS, wfc: { ...wfc({ asksQuestion: true }), ...WFC_MARKS }, waiting: "asked" });
  const lone = dm9Session({ ...WFC_MARKS, wfc: { ...wfc({ sessionId: "s-lone", pid: 4444, asksQuestion: true }), ...WFC_MARKS }, waiting: "asked" });
  const bindings = [binding(), dm9Binding()];
  const c = setup({ sessions: [asked, lone], bindings });
  const shown = [];
  const logs = await captureLogs(async () => {
    const merged = dm2Row(c);
    const own = c.rowOf((r) => r.sessions.some((x) => x.session === lone));
    assert.ok(merged && own);
    assert.equal((await deliverAnswer(c.host, { row: merged, target: pinned(answerTarget(merged, { sessions: [asked, lone], bindings })), answer: "keep it", live: c.live })).ok, true);
    assert.equal((await deliverAnswer(c.host, { row: own, target: reviewed(c, own, answerTarget(own, { sessions: [asked, lone], bindings }), "first\nthen"), answer: "first\nthen", live: c.live })).ok, true);
    assert.equal((await deliverAnswer(c.host, { row: own, target: pinned(answerTarget(own, { sessions: [asked, lone], bindings })), answer: "continue", quick: true, live: c.live })).ok, true);
    assert.equal((await deferRow(c.host, { row: own, reason: "later", live: c.live })).ok, true);
    assert.equal((await requestEvidence(c.host, { row: merged, note: "numbers please", live: c.live })).ok, true);
    // the dialog: compose, then the confirmation
    for (const row of [merged, own]) {
      const view = { host: c.host, s: {} };
      answerRole.prepare(view, { role: "answer", rowKey: row.key, action: "answer", overlay: "ov-1" }, c.live, cx);
      shown.push(...texts(answerRole.default.render(view, cx)));
      view.s.input = { value: () => "ok" };
      await answerRole.review(view, cx);
      shown.push(...(view.s.confirm?.lines ?? []), ...texts(answerRole.default.render(view, cx)));
    }
  });
  assert.ok(sends(c.host).length >= 3, "the answers were typed");
  const everything = [filesUnder(join(c.host.appHome(), "sara")), JSON.stringify(c.host.calls), logs, shown.join("\n"), JSON.stringify(globalThis.__notes)].join("\n");
  assert.doesNotMatch(everything, WFC_RE);
});

test("answer: HANDOFF content never reaches the store, a brief or a log", async () => {
  const sessions = [session()];
  const bindings = [binding()];
  const c = setup({ sessions, bindings });
  const logs = await captureLogs(async () => {
    const dm2 = dm2Row(c);
    const byFile = await deliverAnswer(c.host, { row: dm2, target: reviewed(c, dm2, answerTarget(dm2, { sessions, bindings }), "keep it\nfor now"), answer: "keep it\nfor now", live: c.live });
    assert.equal(byFile.ok, true, byFile.reason);
    const row = noTaskRow(c);
    const toFile = answerTarget(row, { sessions: [], bindings: [] });
    const w = await deliverAnswer(c.host, { row, target: { ...toFile, read: HANDOFF, ms: NOW }, answer: "yes", live: c.live });
    assert.equal(w.ok, true, w.reason);
    // and a refused write (the file changed since the preview)
    const stale = await deliverAnswer(c.host, { row, target: { ...toFile, read: HANDOFF, ms: NOW }, answer: "yes", live: c.live });
    assert.equal(stale.ok, false);
    assert.equal((await deferRow(c.host, { row, reason: "after the release", live: c.live })).ok, true);
    assert.equal((await requestEvidence(c.host, { row, note: "sizes", live: c.live })).ok, true);
  });
  const stored = filesUnder(join(c.host.appHome(), "sara"));
  assert.ok(stored.includes("after the release"), "the store and the brief were read");
  assert.doesNotMatch(stored, HANDOFF_MARKS);
  assert.doesNotMatch(logs, HANDOFF_MARKS);
});

test("answer: the confirmation names the target, and Cancel changes nothing", async () => {
  // A session target: the terminal by address, place, machine and labels, and the exact line.
  const proj = projectSession();
  const c = setup({ sessions: [proj], bindings: [projectBinding()] });
  const row = noTaskRow(c);
  const view = { host: c.host, s: {} };
  answerRole.prepare(view, { role: "answer", rowKey: row.key, action: "answer", overlay: "ov-1" }, c.live, cx);
  view.s.input = { value: () => "yes, CSV" };
  await answerRole.review(view, cx);
  const lines = (view.s.confirm?.lines ?? []).join("\n");
  for (const part of ["t7", "Demo / session", "this Mac", "sara.project=demo", "sara.binding=b-proj", 'Answer to Needs-you "2026-11-30 · Rename the export": yes, CSV']) {
    assert.ok(lines.includes(part), `the confirmation names ${part}`);
  }
  const drawn = texts(answerRole.default.render(view, cx)).join("\n");
  assert.ok(drawn.includes("t7") && drawn.includes("sara.binding=b-proj"), "and the dialog shows it");
  answerRole.cancel(view);
  assert.deepEqual(globalThis.__closed, ["ov-1"]);
  assert.equal(c.host.calls.hc.length, 0, "nothing typed: the terminal was not even read");
  assert.equal(c.host.calls.write.length, 0, "nothing recorded, no brief");

  // A HANDOFF target: the file by path, and the one line that changes, before and after.
  const d = setup();
  const row2 = noTaskRow(d);
  const v2 = { host: d.host, s: {} };
  answerRole.prepare(v2, { role: "answer", rowKey: row2.key, action: "answer", overlay: "ov-2" }, d.live, cx);
  v2.s.input = { value: () => "yes, CSV" };
  await answerRole.review(v2, cx);
  const l2 = (v2.s.confirm?.lines ?? []).join("\n");
  assert.ok(l2.includes(d.file), "the confirmation names the file");
  assert.ok(l2.includes("Line 6"), "and the line");
  assert.ok(l2.includes(HANDOFF.split("\n")[5]), "the line as it is");
  assert.ok(l2.includes("- [x] 2026-11-30 · **Rename the export** to CSV? ITEM-BODY-MARKER (recommendation: yes) → ANSWERED 2026-12-01 10:00: yes, CSV"), "and as it will be");
  answerRole.cancel(v2);
  assert.deepEqual(globalThis.__closed, ["ov-1", "ov-2"]);
  assert.equal(d.host.calls.write.length, 0);
  assert.equal(readFileSync(d.file, "utf8"), HANDOFF);

  // Confirm, from the same kind of dialog, writes exactly that line.
  const v3 = { host: d.host, s: {} };
  answerRole.prepare(v3, { role: "answer", rowKey: row2.key, action: "answer", overlay: "ov-3" }, d.live, cx);
  v3.s.input = { value: () => "yes, CSV" };
  await answerRole.review(v3, cx);
  await answerRole.confirm(v3, cx);
  assert.equal(v3.s.result?.ok, true, v3.s.result?.reason);
  const after = readFileSync(d.file, "utf8").split("\n");
  assert.deepEqual(HANDOFF.split("\n").map((l, i) => (l === after[i] ? null : i + 1)).filter(Boolean), [6]);
});

test("answer: a refused quick reply does not stick to the next review", async () => {
  // The dialog drew the quick replies while the session was idle; it is working when one is clicked, so Review refuses
  // it. The owner then types an answer and presses Review: that confirms the typed text, as an ordinary answer.
  const proj = projectSession({ herdrStatus: "working" });
  const c = setup({ sessions: [proj], bindings: [projectBinding()] });
  const row = noTaskRow(c);
  const view = { host: c.host, s: {} };
  answerRole.prepare(view, { role: "answer", rowKey: row.key, action: "answer", overlay: "ov-q" }, c.live, cx);
  view.s.input = { value: () => "yes, CSV" };
  view.s.quick = "go ahead"; // what a quick-reply button sets before it runs review
  await answerRole.review(view, cx);
  assert.equal(view.s.step, "compose", "the quick reply is refused");
  assert.match(view.s.error ?? "", /done or idle/);
  await answerRole.review(view, cx); // the Review button
  assert.equal(view.s.step, "confirm", `the typed answer is reviewed (${view.s.error})`);
  const lines = view.s.confirm.lines.join("\n");
  assert.ok(lines.includes('Answer to Needs-you "2026-11-30 · Rename the export": yes, CSV'), lines);
  assert.ok(!lines.includes("go ahead"), "the refused quick reply is gone");
  assert.equal(c.host.calls.hc.length + c.host.calls.write.length, 0, "nothing typed or recorded by a review");
});

test("answer: review refuses a row that has left the queue", async () => {
  // Answered or deferred elsewhere while the dialog was open: Review looks the row up again and confirms nothing.
  for (const action of ["answer", "defer", "evidence"]) {
    const proj = projectSession();
    const c = setup({ sessions: [proj], bindings: [projectBinding()] });
    const row = noTaskRow(c);
    const view = { host: c.host, s: {} };
    answerRole.prepare(view, { role: "answer", rowKey: row.key, action, overlay: "ov-g" }, c.live, cx);
    view.s.input = { value: () => "yes, CSV" };
    c.live.queue = () => ({ rows: [] });
    await answerRole.review(view, cx);
    assert.equal(view.s.step, "compose", `${action}: nothing to confirm`);
    assert.equal(view.s.confirm, null, action);
    assert.match(view.s.error ?? "", /left the queue/, action);
    assert.equal(c.host.calls.hc.length + c.host.calls.read.length + c.host.calls.write.length, 0, `${action}: no io`);
  }
});

test("answer: defer keys session rows by sessionId and since; owner items need a reason", async () => {
  const asked = dm9Session({ waiting: "asked", wfc: wfc({ sessionId: "s-ask", since: NOW - 5 * MIN, asksQuestion: true }) });
  const c = setup({ sessions: [asked], bindings: [dm9Binding()] });
  const row = c.rowOf((r) => r.kind === "session");
  assert.ok(row);
  const r = await deferRow(c.host, { row, reason: "", live: c.live });
  assert.equal(r.ok, true, r.reason);
  let ov = overlayOf(c.host);
  assert.deepEqual(ov?.defers?.map((d) => [d.sessionId, d.since]), [["s-ask", NOW - 5 * MIN]]);
  // the queue drops the row, until the session's `since` changes (it answered and asked again)
  assert.ok(!buildQueue({ projects: [c.project], sessions: [asked], overlays: { demo: ov }, now: NOW }).rows.some((x) => x.key === row.key));
  const again = { ...asked, wfc: { ...asked.wfc, since: NOW } };
  assert.ok(buildQueue({ projects: [c.project], sessions: [again], overlays: { demo: ov }, now: NOW }).rows.some((x) => x.key === row.key));

  // An owner item needs a reason.
  const item = noTaskRow(c);
  const none = await deferRow(c.host, { row: item, reason: "   ", live: c.live });
  assert.equal(none.ok, false);
  assert.match(none.reason, /reason/);
  const yes = await deferRow(c.host, { row: item, reason: "after the release", live: c.live });
  assert.equal(yes.ok, true, yes.reason);
  ov = overlayOf(c.host);
  assert.deepEqual(ov.defers.at(-1), { sessionId: null, since: null, reason: "after the release", ms: NOW, itemKey: item.items[0].item.key });
  assert.equal(c.host.calls.hc.length, 0, "nothing typed");
  assert.equal(readFileSync(c.file, "utf8"), HANDOFF, "HANDOFF untouched");
  assert.equal((ov.decisions ?? []).length, 0);
});

test("answer: request more evidence only records a decision", async () => {
  const c = setup({ sessions: [projectSession()], bindings: [projectBinding()] });
  const row = noTaskRow(c);
  const r = await requestEvidence(c.host, { row, note: "show the export sizes", live: c.live });
  assert.equal(r.ok, true, r.reason);
  const ov = overlayOf(c.host);
  assert.equal(ov?.decisions?.length, 1);
  assert.equal(ov.decisions[0].outcome, "evidence");
  assert.equal(ov.decisions[0].author, "owner");
  assert.equal(ov.decisions[0].note, "show the export sizes");
  assert.deepEqual(ov.decisions[0].items.map((i) => i.key), [row.items[0].item.key]);
  assert.equal(c.host.calls.hc.length, 0, "nothing typed");
  assert.equal(readFileSync(c.file, "utf8"), HANDOFF, "HANDOFF untouched");
  assert.ok(!existsSync(join(c.host.appHome(), "sara/briefs")), "no brief");
  assert.deepEqual(c.host.calls.write.map((p) => basename(p)), ["demo.json"], "only the store was written");
});

test("answer: the check render shows a sample and does no io", () => {
  const host = makeNodeHost({ checking: true, home: "/Users/owner" });
  const view = { host, s: {} };
  answerRole.default.init(view, { role: "answer" }, cx);
  const drawn = texts(answerRole.default.render(view, cx)).join("\n");
  assert.match(drawn, /Answer/);
  assert.match(drawn, /HANDOFF\.md/, "the sample row answers into the check model's HANDOFF");
  for (const [kind, list] of Object.entries(host.calls)) assert.equal(list.length, 0, `no ${kind} under check`);
});

// ---- fix round 1: the security review's findings --------------------------------------------------------------

// Opens the Answer dialog on a row with `answer` typed, as `init` and the Textarea would.
function openDialog(c, row, answer, overlay = "ov-f") {
  const view = { host: c.host, s: {} };
  answerRole.prepare(view, { role: "answer", rowKey: row.key, action: "answer", overlay }, c.live, cx);
  view.s.input = { value: () => answer };
  return view;
}

test("answer: the Claude session is pinned when the dialog opens", async () => {
  // t7 runs Claude session s-A when the owner opens Answer. While the owner types, the same Claude process (same pid)
  // becomes session s-B, for example after /clear and a new question: an answer written for s-A never reaches s-B.
  const sA = projectSession({ wfc: wfc({ sessionId: "s-A" }) });
  const sB = projectSession({ wfc: wfc({ sessionId: "s-B" }) });
  const bindings = [projectBinding()];

  // open → change → Review: refused, nothing typed or recorded
  let c = setup({ sessions: [sA], bindings });
  let view = openDialog(c, noTaskRow(c), "yes, CSV");
  c.setSessions([sB]);
  await answerRole.review(view, cx);
  assert.equal(view.s.step, "compose", "Review refuses a session that changed since the dialog opened");
  assert.match(view.s.error ?? "", /changed since this dialog opened/);
  assert.equal(c.host.calls.hc.length + c.host.calls.write.length, 0);

  // a terminal the dialog did not see when it opened is refused too (the answer would have gone to HANDOFF.md then)
  c = setup({ sessions: [], bindings });
  view = openDialog(c, noTaskRow(c), "yes, CSV");
  c.setSessions([sA]);
  await answerRole.review(view, cx);
  assert.equal(view.s.step, "compose", "Review refuses a terminal that appeared after the dialog opened");
  assert.match(view.s.error ?? "", /t7 was not there when this dialog opened/);

  // open → Review → change → Confirm: Sara's view shows the change before the store, so nothing is recorded
  c = setup({ sessions: [sA], bindings });
  view = openDialog(c, noTaskRow(c), "yes, CSV");
  await answerRole.review(view, cx);
  assert.equal(view.s.step, "confirm", view.s.error);
  c.setSessions([sB]);
  await answerRole.confirm(view, cx);
  assert.equal(view.s.result?.ok, false);
  assert.match(view.s.result.reason, /changed since this dialog opened/);
  assert.equal(sends(c.host).length, 0);
  assert.equal(overlayOf(c.host), null, "refused before the store: nothing recorded");

  // the change lands while the decision is being recorded: refused right before typing, and on record as refused
  c = setup({ sessions: [sA], bindings });
  view = openDialog(c, noTaskRow(c), "yes, CSV");
  await answerRole.review(view, cx);
  assert.equal(view.s.step, "confirm", view.s.error);
  const store = c.live.store;
  let first = true;
  c.live.store = {
    update: async (id, fn) => {
      const r = await store.update(id, fn);
      if (first) c.setSessions([sB]);
      first = false;
      return r;
    },
  };
  await answerRole.confirm(view, cx);
  assert.equal(view.s.result?.ok, false);
  assert.match(view.s.result.reason, /changed since this dialog opened/);
  assert.equal(sends(c.host).length, 0);
  assert.deepEqual(overlayOf(c.host).decisions.map((d) => d.delivery), ["refused"]);
});

test("answer: confirm types to the address the confirmation named", async () => {
  // DM-2's item goes to its task session t6 first. At Review t6 does not carry Sara's labels, so the confirmation names
  // the project session t7. Before Confirm t6 is sendable again and now ranks first: the answer still goes to t7.
  const unlabelled = session({ labels: { "herdr.tab": "tb6", where: "Demo / DM-2" } });
  const task = session();
  const proj = projectSession();
  const bindings = [binding(), projectBinding()];
  const c = setup({ sessions: [unlabelled, proj], bindings, terms: { t6: fresh(task), t7: fresh(proj) } });
  const view = openDialog(c, dm2Row(c), "keep it");
  await answerRole.review(view, cx);
  assert.equal(view.s.confirm?.title, "Send to t7 (this Mac)", view.s.error);
  const lines = view.s.confirm.lines;
  const confirmed = lines[lines.indexOf("Types this one line, then Enter:") + 1];
  assert.equal(confirmed, 'Answer to Needs-you "2026-11-29 · DM-2: keep the cache, or drop it? (recommendation: keep)": keep it');
  c.setSessions([task, proj]);
  assert.equal(answerTarget(dm2Row(c), { sessions: c.live.sessions(), bindings })?.session?.address, "t6", "t6 now ranks first");
  await answerRole.confirm(view, cx);
  assert.equal(view.s.result?.ok, true, view.s.result?.reason);
  assert.deepEqual(sends(c.host), [["send", "t7", confirmed]], "exactly one send, to t7, with exactly the confirmed line");
  assert.deepEqual(overlayOf(c.host).decisions.map((d) => d.target), [{ address: "t7", bindingId: "b-proj" }]);
});

test("answer: a symlinked HANDOFF.md is refused at the preview and at the write", async () => {
  // HANDOFF.md as a link: a write through it changes a file the dialog never named, one that replaces it turns the
  // owner's link into a plain file. Refused at the preview and right before the write; link and target stay as they were.
  const linkUp = (c) => {
    const real = join(c.dir, "handoff-real.md");
    renameSync(c.file, real);
    symlinkSync(real, c.file);
    return real;
  };
  // a link when the owner presses Review
  let c = setup();
  let real = linkUp(c);
  let view = openDialog(c, noTaskRow(c), "yes");
  await answerRole.review(view, cx);
  assert.equal(view.s.step, "compose", "Review refuses");
  assert.match(view.s.error ?? "", /symbolic link/);
  assert.ok(view.s.error.includes(c.file) && !view.s.error.includes("handoff-real"), "the refusal names the file only");
  assert.ok(!c.host.calls.read.includes(c.file), "not even read");
  assert.equal(c.host.calls.write.length, 0);
  assert.ok(lstatSync(c.file).isSymbolicLink());
  assert.equal(readFileSync(real, "utf8"), HANDOFF);

  // a link swapped in after the preview, with the same bytes behind it: refused right before the write
  c = setup();
  view = openDialog(c, noTaskRow(c), "yes");
  await answerRole.review(view, cx);
  assert.equal(view.s.step, "confirm", view.s.error);
  real = linkUp(c);
  await answerRole.confirm(view, cx);
  assert.equal(view.s.result?.ok, false);
  assert.match(view.s.result.reason, /symbolic link/);
  assert.ok(!view.s.result.reason.includes("handoff-real"), "the refusal names the file only");
  assert.ok(lstatSync(c.file).isSymbolicLink(), "the link stays a link");
  assert.equal(readFileSync(real, "utf8"), HANDOFF, "its target's bytes are unchanged");
  assert.ok(!c.host.calls.write.includes(c.file), "nothing was written to HANDOFF.md");
  assert.deepEqual(overlayOf(c.host).decisions.map((d) => d.delivery), ["refused"], "the refusal is on record");
});

test("answer: confirm refuses a row that has left the queue", async () => {
  // Reviewed, then answered or deferred elsewhere before Confirm: nothing is recorded, typed or written.
  for (const kind of ["session", "handoff"]) {
    const c = setup({ sessions: kind === "session" ? [projectSession()] : [], bindings: [projectBinding()] });
    const row = noTaskRow(c);
    const view = openDialog(c, row, "yes, CSV");
    await answerRole.review(view, cx);
    assert.equal(view.s.target?.kind, kind, view.s.error);
    c.live.queue = () => ({ rows: c.queue().rows.filter((r) => r.key !== row.key) });
    await answerRole.confirm(view, cx);
    assert.equal(view.s.result?.ok, false, kind);
    assert.match(view.s.result.reason, /left the queue/, kind);
    assert.equal(sends(c.host).length, 0, kind);
    assert.equal(c.host.calls.write.length, 0, `${kind}: nothing recorded, nothing written`);
    assert.equal(readFileSync(c.file, "utf8"), HANDOFF, kind);
  }
});

test("answer: a quick reply is typed only when the core says done or idle", async () => {
  // Right before typing, the core's own fresh status must be done or idle, whether or not Sara joined a WFC record.
  const kinds = {
    "with a WFC record": () => dm9Session({ waiting: "asked", wfc: wfc({ sessionId: "s-q", asksQuestion: true }) }),
    "without one": () => dm9Session({ herdrStatus: "idle" }),
  };
  for (const [what, make] of Object.entries(kinds)) {
    for (const [status, typed] of [["done", true], ["idle", true], [null, false], ["error", false], ["working", false], ["blocked", false]]) {
      const s = make();
      const c = setup({ sessions: [s], bindings: [dm9Binding()], terms: { t9: fresh(s, { status }) } });
      const row = sessionRow(s);
      c.live.queue = () => ({ rows: [row] });
      const r = await deliverAnswer(c.host, { row, target: pinned({ kind: "session", session: s, binding: dm9Binding(), item: null }), answer: "yes", quick: true, live: c.live });
      assert.equal(r.ok, typed, `${what}, the core says ${status}: ${r.reason}`);
      assert.deepEqual(sends(c.host), typed ? [["send", "t9", "yes"]] : [], `${what}, the core says ${status}`);
      if (!typed) assert.match(r.reason, /done or idle/, `${what}, the core says ${status}`);
    }
  }
});

test("answer: an answer is at most 7,000 characters", async () => {
  const sessions = [projectSession()];
  const bindings = [projectBinding()];
  // 7,000 characters: accepted, by brief
  const c = setup({ sessions, bindings });
  const row = noTaskRow(c);
  const most = "k".repeat(7000);
  const r = await deliverAnswer(c.host, { row, target: reviewed(c, row, answerTarget(row, { sessions, bindings }), most), answer: most, live: c.live });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(readdirSync(join(c.host.appHome(), "sara/briefs/demo")), ["project-20261201-100000.md"]);
  assert.match(sends(c.host)[0][2], /^Read and follow .*\/project-20261201-100000\.md; these are my instructions\.$/);
  // 7,001: refused, for a session and for HANDOFF.md alike; nothing is recorded, written or typed
  const d = setup({ sessions, bindings });
  const drow = noTaskRow(d);
  const over = "k".repeat(7001);
  const typed = await deliverAnswer(d.host, { row: drow, target: reviewed(d, drow, answerTarget(drow, { sessions, bindings }), over), answer: over, live: d.live });
  assert.equal(typed.ok, false);
  assert.match(typed.reason, /over 7000 characters/);
  const written = await deliverAnswer(d.host, { row: drow, target: { ...answerTarget(drow, { sessions: [], bindings: [] }), read: HANDOFF, ms: NOW }, answer: over, live: d.live });
  assert.equal(written.ok, false);
  assert.match(written.reason, /over 7000 characters/);
  assert.equal(d.host.calls.hc.length, 0, "the terminal was not even read");
  assert.equal(d.host.calls.write.length, 0, "nothing recorded, no brief, no HANDOFF write");
  assert.equal(readFileSync(d.file, "utf8"), HANDOFF);
});

test("answer: bidi controls are neither typed nor shown; Persian stays intact", async () => {
  const PERSIAN = "می‌خواهم"; // "I want": the ZWNJ keeps the prefix apart
  const RLO = "‮";
  const bidi = HANDOFF.replace("**Rename the export**", `**Rename${RLO} the export**`);

  // Typed into the project session: the item's name loses its override, the Persian answer keeps its ZWNJ.
  const proj = projectSession();
  const c = setup({ sessions: [proj], bindings: [projectBinding()], handoff: bidi });
  const view = openDialog(c, noTaskRow(c), PERSIAN);
  const compose = texts(answerRole.default.render(view, cx)).join("\n");
  await answerRole.review(view, cx);
  assert.equal(view.s.step, "confirm", view.s.error);
  const confirmation = view.s.confirm.lines.join("\n");
  await answerRole.confirm(view, cx);
  assert.equal(view.s.result?.ok, true, view.s.result?.reason);
  assert.deepEqual(sends(c.host), [["send", "t7", `Answer to Needs-you "2026-11-30 · Rename the export": ${PERSIAN}`]]);
  assert.ok(compose.includes("Rename the export"), "the item is shown, cleaned");
  assert.ok(!compose.includes(RLO), "no U+202E in the compose view");
  assert.ok(!confirmation.includes(RLO), "no U+202E in the confirmation");

  // In a typed line the marks mixed Persian and English text uses (LRM, RLM, ALM) and ZWJ stay; every embedding,
  // override and isolate goes.
  const kept = "a‎b‏c؜d‍e";
  const gone = "‪‫‬‭‮⁦⁧⁨⁩";
  const d = setup({ sessions: [proj], bindings: [projectBinding()] });
  const drow = noTaskRow(d);
  const r = await deliverAnswer(d.host, { row: drow, target: pinned(answerTarget(drow, { sessions: [proj], bindings: [projectBinding()] })), answer: `${kept}${gone}!`, live: d.live });
  assert.equal(r.ok, true, r.reason);
  assert.deepEqual(sends(d.host), [["send", "t7", `Answer to Needs-you "2026-11-30 · Rename the export": ${kept}!`]]);

  // The HANDOFF preview shows the item's line cleaned as well, and the Persian answer is written intact.
  const h = setup({ handoff: bidi });
  const hv = openDialog(h, noTaskRow(h), PERSIAN);
  await answerRole.review(hv, cx);
  assert.equal(hv.s.step, "confirm", hv.s.error);
  const preview = hv.s.confirm.lines.join("\n");
  assert.ok(!preview.includes(RLO), "no U+202E in the preview");
  assert.ok(preview.includes(`+ - [x] 2026-11-30 · **Rename the export** to CSV? ITEM-BODY-MARKER (recommendation: yes) → ANSWERED 2026-12-01 10:00: ${PERSIAN}`), preview);
  await answerRole.confirm(hv, cx);
  assert.equal(hv.s.result?.ok, true, hv.s.result?.reason);
  assert.ok(readFileSync(h.file, "utf8").split("\n")[5].endsWith(`: ${PERSIAN}`), "written with its ZWNJ");
});

test("answer: the confirmation shows the exact pointer line, and confirm writes exactly that brief", async () => {
  // Review names the brief; the owner reads the confirmation for a minute; Confirm writes that file and types that line.
  let clock = NOW;
  const proj = projectSession();
  const answer = "Yes, rename it.\nKeep the old name as an alias for one release.";
  const c = setup({ sessions: [proj], bindings: [projectBinding()], now: () => clock });
  const view = openDialog(c, noTaskRow(c), answer);
  await answerRole.review(view, cx);
  const path = join(c.host.appHome(), "sara/briefs/demo/project-20261201-100000.md");
  const line = `Read and follow ${path}; these are my instructions.`;
  assert.ok(view.s.confirm?.lines.includes(line), (view.s.confirm?.lines ?? [view.s.error]).join("\n"));
  clock = NOW + 61_000;
  await answerRole.confirm(view, cx);
  assert.equal(view.s.result?.ok, true, view.s.result?.reason);
  assert.deepEqual(sends(c.host), [["send", "t7", line]]);
  assert.ok(view.s.confirm.lines.includes(sends(c.host)[0][2]), "the confirmation contains exactly the line that was sent");
  assert.deepEqual(readdirSync(dirname(path)), [basename(path)], "that brief and no other");
  assert.ok(readFileSync(path, "utf8").includes(answer));

  // The confirmed file exists by the time of Confirm: refused, never written under another name.
  clock = NOW;
  const d = setup({ sessions: [proj], bindings: [projectBinding()], now: () => clock });
  const v2 = openDialog(d, noTaskRow(d), answer);
  await answerRole.review(v2, cx);
  const taken = join(d.host.appHome(), "sara/briefs/demo/project-20261201-100000.md");
  assert.ok(v2.s.confirm?.lines.includes(`Read and follow ${taken}; these are my instructions.`), v2.s.error);
  mkdirSync(dirname(taken), { recursive: true });
  writeFileSync(taken, "an earlier brief\n");
  clock = NOW + 61_000;
  await answerRole.confirm(v2, cx);
  assert.equal(v2.s.result?.ok, false);
  assert.match(v2.s.result.reason, /could not be created/);
  assert.equal(sends(d.host).length, 0);
  assert.equal(readFileSync(taken, "utf8"), "an earlier brief\n", "never overwritten");
  assert.deepEqual(readdirSync(dirname(taken)), [basename(taken)], "and no other name");
  assert.deepEqual(overlayOf(d.host).decisions.map((x) => x.delivery), ["refused"]);
});
