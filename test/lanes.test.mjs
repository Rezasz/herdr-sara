// SA-23: agent lanes. The pure core (core/lanes.js), the adapter over a fake `~/.claude` tree in temp folders
// (adapters/lanes.js; never a transcript, never the owner's folders), the workspace's lane feed, and the views against
// GPUI stand-ins (the Live tabs, the Inspector's section and the Gantt's strip under `herdr-app check`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, linkSync, mkdirSync, readFileSync, readdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STUBS = { herdr: new Set(), "gpui-kit": new Set(), "gpui-base": new Set() };
const MOD = join(dirname(fileURLToPath(import.meta.url)), "../mods/sara");
const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures/lanes");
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
    const names = [...STUBS[url.slice(5)]];
    const body = names
      .map((n) =>
        url === "stub:herdr"
          ? `export const ${n} = (...a) => (globalThis.__herdr?.[${JSON.stringify(n)}] ?? (() => undefined))(...a);`
          : `export const ${n} = (...a) => globalThis.__node(${JSON.stringify(n)}, a);`,
      )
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
globalThis.__node = (_name, a) => node(a);
const texts = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (typeof v === "function" && v.__args) texts(v.__args, out);
  return out;
};

const { makeNodeHost } = await import("./helpers/host.mjs");
const { tempDir, makeRepo } = await import("./helpers/git-fixture.mjs");
const { initCx, within } = await import("./helpers/herdr-init.mjs");
const lanes = await import("../mods/sara/core/lanes.js");
const { lanesForProject, createLanesFeed } = await import("../mods/sara/adapters/lanes.js");
const { POLL_MS, createWorkspace, getWorkspace, resetWorkspace } = await import("../mods/sara/adapters/workspace.js");
const { createStore } = await import("../mods/sara/adapters/store.js");
const { CHECK_MODEL } = await import("../mods/sara/data/check-model.js");
const { SAMPLE_LANES, laneState, taskIdFor, parseMeta, encodeCwd, lastLine, scratchRef, kindOf, agentsInUse, readyNotDispatched, lanesOfSession, lanesOfTask } = lanes;

const MIN = 60_000;
// The real clock, to the minute: the session-folder `find -mtime -14` reads the machine's clock, so a fixed date would
// fall out of its window in two weeks.
const NOW = Math.floor(Date.now() / 60_000) * 60_000;
const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const secs = (ms) => ms / 1000;
const enc = (path) => path.replace(/[^A-Za-z0-9]/g, "-");

// ---- the pure core -----------------------------------------------------------------------------------------------

test("lanes: silent after 10 min", () => {
  const base = { finished: false, parentAlive: true };
  assert.equal(laneState({ ...base, mtimeMs: NOW - 9 * MIN - 59_000 }, NOW), "running");
  assert.equal(laneState({ ...base, mtimeMs: NOW - 10 * MIN }, NOW), "silent", "no write for 10 minutes");
  assert.equal(laneState({ ...base, mtimeMs: NOW - 3 * 60 * MIN }, NOW), "silent");
  assert.equal(laneState({ ...base, mtimeMs: NOW + 5_000 }, NOW), "running", "a clock a little behind the file's is not silence");
  assert.equal(laneState({ ...base, mtimeMs: null }, NOW), "running", "no time known: no claim of silence");
  assert.equal(laneState({ finished: true, parentAlive: true, mtimeMs: NOW - 5 * 60 * MIN }, NOW), "handed back", "finished beats silence");
  assert.equal(lanes.SILENT_MS, 10 * MIN);
});

test("lanes: orphaned", () => {
  const stale = NOW - 30 * MIN;
  assert.equal(laneState({ finished: false, parentAlive: false, mtimeMs: NOW - 1000 }, NOW), "orphaned", "the parent is gone and the lane never handed back");
  assert.equal(laneState({ finished: false, parentAlive: false, mtimeMs: stale }, NOW), "orphaned", "orphaned beats silent");
  assert.equal(laneState({ finished: true, parentAlive: false, mtimeMs: stale }, NOW), "handed back", "a handed-back lane is not orphaned");
  assert.equal(laneState({ finished: false, parentAlive: null, mtimeMs: NOW - 1000 }, NOW), "running", "parent unknown: never claimed gone");
  assert.equal(laneState({ finished: undefined, parentAlive: true, mtimeMs: NOW }, NOW), "running");
});

test("lanes: id kept only if in a Tasks table", () => {
  const known = new Set(["SA-18", "SA-3", "MD-8a"]);
  assert.equal(taskIdFor("SA-18 review (security)", known), "SA-18");
  assert.equal(taskIdFor("Oracle round 4: plan approval", known), null, "no id in the label");
  assert.equal(taskIdFor("ZZ-9 implement", known), null, "an id that is not in the table is dropped");
  assert.equal(taskIdFor("ZZ-9 then SA-3", known), "SA-3", "the first id that is in the table");
  assert.equal(taskIdFor("MD-8a fix 1", known), "MD-8a");
  assert.equal(taskIdFor("SA-18 review", new Set()), null);
  assert.equal(taskIdFor(undefined, known), null);
  assert.equal(taskIdFor("SA-18", ["SA-18"]), "SA-18", "an array of ids works too");
});

test("lanes: meta files that are not what Claude writes", () => {
  assert.equal(parseMeta("not json"), null);
  assert.equal(parseMeta("[]"), null);
  assert.equal(parseMeta("null"), null);
  assert.equal(parseMeta('"x"'), null);
  const m = parseMeta(JSON.stringify({ agentType: 7, description: { a: 1 }, model: ["x"], effort: null, finished: "true" }));
  assert.notEqual(m, null, "an object with odd values still parses");
  assert.deepEqual([m?.agentType, m?.description, m?.model, m?.effort, m?.finished], [null, null, null, null, false], "wrong types give nulls; only `true` hands back");
  const h = parseMeta(JSON.stringify({ agentType: "reviewer", description: `SA-1 re‮view\n${"x".repeat(500)}`, finished: true }));
  assert.equal(h?.finished, true);
  assert.ok(!/[‪-‮\n]/.test(h.description), "bidi overrides and line breaks are removed");
  assert.ok(h.description.length <= 80);
  const fa = parseMeta(JSON.stringify({ description: "نمی‌دانم ‮" }));
  assert.equal(fa.description, "نمی‌دانم", "ZWNJ stays, the override goes");
});

test("lanes: names and the scratch folder rules", () => {
  assert.equal(encodeCwd("/Users/owner/Projects/Side Projects/Herdr-Sara"), "-Users-owner-Projects-Side-Projects-Herdr-Sara");
  assert.equal(encodeCwd("/tmp/a_b.c/ü"), "-tmp-a-b-c--");
  assert.deepEqual(scratchRef("SA-23"), { id: "sa-23", kind: "implement" });
  assert.deepEqual(scratchRef("SA-23-review"), { id: "sa-23", kind: "review" });
  assert.deepEqual(scratchRef("sa-23-fix2"), { id: "sa-23", kind: "fix" });
  assert.deepEqual(scratchRef("MD-8a"), { id: "md-8a", kind: "implement" });
  assert.equal(scratchRef("notes"), null);
  assert.equal(scratchRef(".."), null);
  assert.equal(kindOf("SA-18 review (security)"), "review");
  assert.equal(kindOf("SA-3 implement: x"), "implement");
  assert.equal(kindOf("RD-4 fix 2"), "fix");
  assert.equal(lastLine("a\n\n- b done\n\n", { cut: false }), "b done");
  assert.equal(lastLine("partial\nreal line\n", { cut: true }), "real line");
  assert.equal(lastLine("only a partial line", { cut: true }), "", "a cut file's first line is not whole");
  assert.equal(lastLine("", { cut: false }), "");
});

test("lanes: the counts and the Gantt's ready list", () => {
  const L = (state, taskId) => ({ state, taskId, sessionId: "s" });
  assert.deepEqual(agentsInUse([L("running", "A-1"), L("silent", "A-2"), L("orphaned", "A-3"), L("handed back", "A-4"), L("running", null)]), { running: 2, silent: 1, used: 3 });
  const project = { tasks: [{ id: "A-1", key: "p:A-1", delivery: "ready" }, { id: "A-2", key: "p:A-2", delivery: "ready" }, { id: "A-3", key: "p:A-3", delivery: "planned" }, { id: "A-4", key: "p:A-4", delivery: "ready" }] };
  const sessions = [{ taskKey: "p:A-4", address: "t1" }];
  assert.deepEqual(readyNotDispatched(project, [L("running", "A-1")], sessions), ["A-2"], "a running lane or a session counts as dispatched");
  assert.deepEqual(readyNotDispatched(project, [L("handed back", "A-1"), L("orphaned", "A-2")], []), ["A-1", "A-2", "A-4"], "a handed-back or orphaned lane does not");
  assert.deepEqual(lanesOfSession([{ sessionId: "x" }, { sessionId: "y" }], "y"), [{ sessionId: "y" }]);
  assert.deepEqual(lanesOfSession([{ sessionId: "x" }], null), []);
  assert.deepEqual(lanesOfTask([{ taskId: "A-1" }, { taskId: null }], "A-1"), [{ taskId: "A-1" }]);
});

// ---- the adapter, over a fake ~/.claude tree --------------------------------------------------------------------

// sessions: [{n, dirSec, agents: [{id, meta, metaSec?, jsonlSec?, jsonl?}]}] under <home>/.claude/projects/<enc cwd>/
function claudeTree(home, cwd, sessions) {
  const root = join(home, ".claude", "projects", enc(cwd));
  mkdirSync(root, { recursive: true });
  for (const s of sessions) {
    const sub = join(root, uuid(s.n), "subagents");
    mkdirSync(sub, { recursive: true });
    for (const a of s.agents ?? []) {
      const meta = join(sub, `agent-${a.id}.meta.json`);
      writeFileSync(meta, typeof a.meta === "string" ? a.meta : JSON.stringify(a.meta));
      if (a.metaSec) utimesSync(meta, a.metaSec, a.metaSec);
      if (a.jsonl !== undefined) {
        const j = join(sub, `agent-${a.id}.jsonl`);
        writeFileSync(j, a.jsonl);
        if (a.jsonlSec) utimesSync(j, a.jsonlSec, a.jsonlSec);
      }
    }
    if (s.parentSec !== undefined) {
      const p = join(root, `${uuid(s.n)}.jsonl`);
      writeFileSync(p, "PARENT-TRANSCRIPT-SECRET");
      utimesSync(p, s.parentSec, s.parentSec);
    }
    if (s.dirSec) utimesSync(join(root, uuid(s.n)), s.dirSec, s.dirSec);
  }
  return root;
}

function setup({ ids = ["SA-18", "SA-3", "SA-13", "SA-5", "SA-99"], pid = "sara" } = {}) {
  const home = tempDir("sara-lanes-home-");
  const cwd = join(home, "Projects", "Side Projects", "Herdr-Sara");
  mkdirSync(cwd, { recursive: true });
  const host = makeNodeHost({ home, now: () => NOW });
  const project = { id: pid, name: "Sara", workspaceFolder: { path: cwd, machine: null }, repos: [{ id: "sara", root: cwd, machine: null, live: { checkout: cwd } }], tasks: ids.map((id) => ({ id, key: `${pid}:${id}` })) };
  return { home, cwd, host, project };
}
const meta = (over = {}) => ({ agentType: "implementer", isBuiltIn: false, description: "SA-3 implement: time", toolUseId: "toolu_x", spawnDepth: 1, requestShape: "background", requestNonInteractive: true, pickedEffortModel: "claude-opus-5-5", ...over });

test("lanes: the captured meta files parse", async () => {
  const { home, cwd, host, project } = setup();
  const sub = join(home, ".claude", "projects", enc(cwd), uuid(1), "subagents");
  mkdirSync(sub, { recursive: true });
  for (const name of readdirSync(FIXTURES)) copyFileSync(join(FIXTURES, name), join(sub, name));
  // the one that was running when captured is the one with no `finished`; it wrote a minute ago
  const running = "agent-a5fc900134bc579d3.meta.json";
  for (const name of readdirSync(sub)) utimesSync(join(sub, name), secs(NOW - (name === running ? MIN : 3 * 60 * MIN)), secs(NOW - (name === running ? MIN : 3 * 60 * MIN)));
  const got = await lanesForProject(host, project, { liveSessionIds: new Set([uuid(1)]) });
  assert.equal(got.length, 4);
  const by = (id) => got.find((l) => l.agentId === id);
  const a = by("a5fc900134bc579d3");
  assert.deepEqual([a.agentType, a.taskId, a.model, a.effort, a.state], ["general-purpose", "SA-18", "opus", "high", "running"]);
  const handed = got.filter((l) => l.state === "handed back");
  assert.equal(handed.length, 3);
  assert.deepEqual(handed.map((l) => l.taskId).sort(), ["SA-13", "SA-3", null], "Oracle's label names no task");
  assert.equal(by("a7edc712b162abb22").taskId, null);
  assert.equal(by("a96159c7aaf850e1c").model, "claude-opus-5-5", "no `model` key: the picked model stands in");
  assert.deepEqual([by("ad89d47ca6313d7b4").agentType, by("ad89d47ca6313d7b4").taskId], ["reviewer", "SA-13"]);
  assert.equal(got[0].state, "running", "running lanes sort first");
  assert.ok(got.every((l) => l.sessionId === uuid(1)));
  assert.ok(got.every((l) => ["agentType", "model", "effort", "state", "lastProgress", "ageMs", "taskId"].every((k) => k in l)));
});

test("lanes: never opens jsonl", async () => {
  const { home, cwd, host, project } = setup();
  claudeTree(home, cwd, [
    { n: 1, parentSec: secs(NOW - 2 * 60 * MIN), agents: [{ id: "aaa", meta: meta({ description: "SA-3 implement" }), metaSec: secs(NOW - MIN), jsonl: "JSONL-SECRET-CONTENT", jsonlSec: secs(NOW - 15 * MIN) }] },
  ]);
  // a meta file that is a symbolic link, and one that is a hard link, to a transcript that holds a marker
  const sub = join(home, ".claude", "projects", enc(cwd), uuid(1), "subagents");
  writeFileSync(join(home, "transcript.jsonl"), '{"description":"SA-3 JSONL-MARKER"}');
  symlinkSync(join(home, "transcript.jsonl"), join(sub, "agent-sym1.meta.json"));
  linkSync(join(home, "transcript.jsonl"), join(sub, "agent-hard1.meta.json"));
  const results = [];
  const read = host.readTextFile;
  host.readTextFile = async (...a) => {
    const r = await read(...a);
    results.push(r);
    return r;
  };
  const got = await lanesForProject(host, project, { liveSessionIds: new Set([uuid(1)]) });
  assert.equal(got.length, 1, "only the real meta file is a lane");
  assert.equal(got[0].state, "silent", "the transcript's mtime decides, not the meta file's");
  assert.equal(Math.round(got[0].ageMs / MIN), 15);
  const opened = host.calls.read.filter((p) => /\.jsonl$/.test(p));
  assert.deepEqual(opened, [], "no jsonl was read");
  assert.ok(host.calls.read.length >= 1 && host.calls.read.every((p) => p.endsWith(".meta.json")), "only meta files are read");
  assert.ok(!host.calls.read.some((p) => /agent-(sym1|hard1)/.test(p)), "a linked meta file is not even opened");
  for (const c of host.calls.exec) {
    const touchesJsonl = c.args.some((a) => /\.jsonl$/.test(String(a)));
    if (touchesJsonl) assert.equal(c.cmd, "stat", `${c.cmd} was given a transcript`);
    assert.ok(["find", "stat", "tail", "git", "ls"].includes(c.cmd), `unexpected command ${c.cmd}`);
  }
  assert.ok(!JSON.stringify(got).includes("SECRET"));
  assert.ok(!JSON.stringify(got).includes("JSONL-MARKER"), "the marker is in no lane");
  assert.ok(!results.some((r) => typeof r === "string" && r.includes("JSONL-MARKER")), "the marker is in no readTextFile result");
  // and in no rendered text
  globalThis.__herdr = { shared: () => undefined, settings: () => ({ dark: true }) };
  const { laneRow } = await import("../mods/sara/roles/live/lanes.js");
  const { colors } = await import("../mods/sara/ui/kit.js");
  assert.ok(!texts(got.map((l) => laneRow(colors(), l))).join("\n").includes("MARKER"), "the marker is in no rendered text");
  // the parent's transcript is stat-ed too (it decides "parent gone"), never read
  const stats = host.calls.exec.filter((c) => c.cmd === "stat").flatMap((c) => c.args);
  assert.ok(stats.some((a) => String(a).endsWith(`${uuid(1)}.jsonl`)));
});

test("lanes: parent alive or gone", async () => {
  const { home, cwd, host, project } = setup();
  claudeTree(home, cwd, [
    { n: 1, parentSec: secs(NOW - 3 * 60 * MIN), agents: [{ id: "a1", meta: meta(), metaSec: secs(NOW - MIN), jsonl: "", jsonlSec: secs(NOW - MIN) }] }, // WFC says live
    { n: 2, parentSec: secs(NOW - 3 * 60 * MIN), agents: [{ id: "a2", meta: meta(), metaSec: secs(NOW - MIN), jsonl: "", jsonlSec: secs(NOW - MIN) }] }, // no one: gone
    { n: 3, parentSec: secs(NOW - MIN), agents: [{ id: "a3", meta: meta(), metaSec: secs(NOW - MIN), jsonl: "", jsonlSec: secs(NOW - MIN) }] }, // WFC missing it, but its transcript is fresh
    { n: 4, parentSec: secs(NOW - 3 * 60 * MIN), agents: [{ id: "a4", meta: meta({ finished: true }), metaSec: secs(NOW - MIN) }] },
  ]);
  const got = await lanesForProject(host, project, { liveSessionIds: new Set([uuid(1)]) });
  const state = (id) => got.find((l) => l.agentId === id)?.state;
  assert.deepEqual(["a1", "a2", "a3", "a4"].map(state), ["running", "orphaned", "running", "handed back"]);
});

test("lanes: bounded", async () => {
  const { home, cwd, host, project } = setup();
  const sessions = [];
  for (let n = 1; n <= 25; n++) {
    sessions.push({ n, dirSec: secs(NOW - (26 - n) * MIN), agents: Array.from({ length: 12 }, (_v, i) => ({ id: `s${n}a${i}`, meta: meta({ finished: true }), metaSec: secs(NOW - (26 - n) * MIN - i * 1000) })) });
  }
  claudeTree(home, cwd, sessions);
  const got = await lanesForProject(host, project, { liveSessionIds: new Set() });
  const metaReads = host.calls.read.filter((p) => p.endsWith(".meta.json"));
  assert.equal(metaReads.length, 200, "at most 200 meta files (300 exist across 25 sessions; 240 in the newest 20)");
  assert.ok(got.length <= 200);
  const readSessions = new Set(metaReads.map((p) => p.split("/").slice(-3)[0]));
  assert.ok(readSessions.size <= 20, `${readSessions.size} sessions read (bound 20)`);
  for (let n = 1; n <= 5; n++) assert.ok(!readSessions.has(uuid(n)), `the oldest sessions are left out (${n})`);
  assert.ok(readSessions.has(uuid(25)), "the newest is in");
});

test("lanes: progress.md under the four scratch roots, last line only", async () => {
  const { home, cwd, host, project } = setup();
  const put = (dir, text) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "progress.md"), text);
  };
  put(join(home, "Developer", "sara-local", "agents", "SA-18-review"), "- 12:01 started\n- 12:40 wrote the review\n\n");
  put(join(home, "Developer", "sara-local", "agents", "SA-18"), "- implement line\n");
  put(join(cwd, ".agents", "SA-3"), "step 1\nstep 2 done\n");
  // 2 MiB: readTextFile would reject it; the last line must come from a bounded tail
  put(join(cwd, ".superpowers", "runs", "W1", "SA-13"), `${"x".repeat(200)}\n`.repeat(10_000) + "- the very last line\n");
  put(join(cwd, ".superpowers", "sa", "sa-5"), "- نمی‌دانم ‮evil\n");
  mkdirSync(join(cwd, ".agents", "SA-99"), { recursive: true });
  writeFileSync(join(home, "outside-secret.txt"), "SYMLINK-SECRET\n");
  symlinkSync(join(home, "outside-secret.txt"), join(cwd, ".agents", "SA-99", "progress.md"));
  const old = secs(NOW - 5 * MIN);
  for (const p of [join(cwd, ".agents", "SA-3", "progress.md")]) utimesSync(p, old, old);
  const fresh = (id, description, extra = {}) => ({ id, meta: meta({ description, ...extra }), metaSec: secs(NOW - MIN), jsonl: "", jsonlSec: secs(NOW - MIN) });
  claudeTree(home, cwd, [
    { n: 1, agents: [fresh("r", "SA-18 review (security)"), fresh("i", "SA-3 implement: x"), fresh("w", "SA-13 review: x"), fresh("p", "SA-5 implement"), fresh("l", "SA-99 implement")] },
  ]);
  const got = await lanesForProject(host, project, { liveSessionIds: new Set([uuid(1)]) });
  const line = (id) => got.find((l) => l.agentId === id)?.lastProgress;
  assert.equal(line("r"), "12:40 wrote the review", "a review lane reads the -review folder");
  assert.equal(line("i"), "step 2 done");
  assert.equal(line("w"), null, "a review lane has no progress in a folder meant for the implementer");
  assert.equal(line("p"), "نمی‌دانم evil", "ZWNJ kept, the bidi override removed, the id matched in lower case");
  assert.equal(line("l"), null, "a symbolic link is never followed");
  assert.equal(got.find((l) => l.agentId === "i")?.progressAgeMs, 5 * MIN);
  assert.ok(!host.calls.read.some((p) => p.endsWith("progress.md")), "progress.md is never read whole");
  const tails = host.calls.exec.filter((c) => c.cmd === "tail");
  assert.ok(tails.length >= 3);
  for (const c of tails) assert.deepEqual(c.args.slice(0, 2), ["-c", "4096"], "a byte bound on every tail");
  assert.ok(!JSON.stringify(got).includes("SYMLINK-SECRET"));
});

test("lanes: the 2 MiB progress file gives its last line", async () => {
  const { home, cwd, host, project } = setup();
  const dir = join(cwd, ".superpowers", "runs", "W1", "SA-13");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "progress.md"), `${"x".repeat(200)}\n`.repeat(10_000) + "- the very last line\n");
  claudeTree(home, cwd, [{ n: 1, agents: [{ id: "i", meta: meta({ description: "SA-13 implement" }), metaSec: secs(NOW - MIN), jsonl: "", jsonlSec: secs(NOW - MIN) }] }]);
  const got = await lanesForProject(host, project, { liveSessionIds: new Set([uuid(1)]) });
  assert.equal(got[0]?.lastProgress, "the very last line");
});

test("lanes: sessions of a worktree and a project with nothing", async () => {
  const base = tempDir("sara-lanes-wt-");
  const home = tempDir("sara-lanes-home2-");
  const dir = join(base, "main repo");
  const wt = join(base, "wt one");
  makeRepo(dir, { worktrees: [{ path: wt, branch: "one" }] });
  claudeTree(home, wt, [{ n: 7, agents: [{ id: "w1", meta: meta({ description: "SA-3 implement" }), metaSec: secs(NOW - MIN), jsonl: "", jsonlSec: secs(NOW - MIN) }] }]);
  const host = makeNodeHost({ home, now: () => NOW });
  const project = { id: "sara", workspaceFolder: null, repos: [{ id: "r", root: dir, machine: null, live: { checkout: dir } }], tasks: [{ id: "SA-3" }] };
  const got = await lanesForProject(host, project, { liveSessionIds: new Set([uuid(7)]) });
  assert.deepEqual(got.map((l) => l.agentId), ["w1"], "the worktree's own session folder is found");
  // a project whose folders have no Claude history, a remote repo, and a repo that is not there: no lanes, no throw
  const none = await lanesForProject(makeNodeHost({ home: tempDir(), now: () => NOW }), { id: "x", workspaceFolder: { path: join(base, "gone"), machine: null }, repos: [{ id: "r", root: join(base, "gone"), machine: "vps", live: null }], tasks: [] }, { liveSessionIds: new Set() });
  assert.deepEqual(none, []);
});

test("lanes: the session cap alone leaves old sessions out", async () => {
  const { home, cwd, host, project } = setup();
  // 25 sessions with one meta each: far under the 200-meta cap, and the OLD sessions' metas are the newest files
  const sessions = [];
  for (let n = 1; n <= 25; n++) sessions.push({ n, dirSec: secs(NOW - (26 - n) * MIN), agents: [{ id: `s${n}`, meta: meta({ finished: true }), metaSec: secs(NOW - n * 1000) }] });
  claudeTree(home, cwd, sessions);
  await lanesForProject(host, project, { liveSessionIds: new Set() });
  const read = new Set(host.calls.read.filter((p) => p.endsWith(".meta.json")).map((p) => p.split("/").slice(-3)[0]));
  assert.equal(read.size, 20, "the newest 20 session folders are read, no more");
  for (let n = 1; n <= 5; n++) assert.ok(!read.has(uuid(n)), `session ${n} is older than the newest 20`);
});

const DAY = 24 * 60 * MIN;

test("lanes: a session folder older than 14 days is never stat-ed", async () => {
  const { home, cwd, host, project } = setup();
  const agent = (id) => [{ id, meta: meta({ finished: true }), metaSec: secs(NOW - MIN) }];
  claudeTree(home, cwd, [
    { n: 1, dirSec: secs(NOW - 15 * DAY), agents: agent("old") },
    { n: 2, dirSec: secs(NOW - 13 * DAY), agents: agent("recent") },
    { n: 3, agents: agent("fresh") },
  ]);
  const got = await lanesForProject(host, project, { liveSessionIds: new Set() });
  assert.deepEqual(got.map((l) => l.agentId).sort(), ["fresh", "recent"], "the 15-day-old session gives no lane");
  const statted = host.calls.exec.filter((c) => c.cmd === "stat").flatMap((c) => c.args.map(String));
  assert.ok(!statted.some((a) => a.includes(uuid(1))), "its folder was never stat-ed");
  assert.ok(statted.some((a) => a.includes(uuid(2))), "a 13-day-old one is");
  assert.ok(!host.calls.read.some((p) => p.includes(uuid(1))));
});

test("lanes: a meta file is read again only when it is new or changed", async () => {
  const { home, cwd, host, project } = setup();
  const root = claudeTree(home, cwd, [
    { n: 1, agents: [
      { id: "a1", meta: meta({ description: "SA-3 implement: time" }), metaSec: secs(NOW - 3 * MIN) },
      { id: "a2", meta: meta({ description: "SA-5 implement: time" }), metaSec: secs(NOW - 3 * MIN) },
      { id: "a3", meta: meta({ finished: true }), metaSec: secs(NOW - 3 * MIN) },
    ] },
  ]);
  const feed = createLanesFeed(host);
  const opts = { liveSessionIds: new Set([uuid(1)]) };
  const metaReads = () => host.calls.read.filter((p) => p.endsWith(".meta.json")).length;
  await feed.refresh([project], opts);
  assert.equal(metaReads(), 3, "the first refresh reads every meta file");
  const first = feed.get(project.id).lanes;
  assert.equal(first.length, 3);
  host.calls.read.length = 0;
  await feed.refresh([project], opts);
  assert.equal(metaReads(), 0, "a second refresh with nothing changed reads none");
  assert.deepEqual(feed.get(project.id).lanes, first, "and gives the same lanes");
  // the same size, a newer mtime: read again, and only that one
  const file = join(root, uuid(1), "subagents", "agent-a1.meta.json");
  writeFileSync(file, JSON.stringify(meta({ description: "SA-3 implement: tame" })));
  utimesSync(file, secs(NOW - MIN), secs(NOW - MIN));
  await feed.refresh([project], opts);
  assert.equal(metaReads(), 1, "a changed mtime reads that file again");
  assert.equal(feed.get(project.id).lanes.find((l) => l.agentId === "a1").description, "SA-3 implement: tame");
  // another size, the same mtime
  host.calls.read.length = 0;
  writeFileSync(file, JSON.stringify(meta({ description: "SA-3 implement: tame, longer" })));
  utimesSync(file, secs(NOW - MIN), secs(NOW - MIN));
  await feed.refresh([project], opts);
  assert.equal(metaReads(), 1, "a changed size reads it again");
  assert.equal(feed.get(project.id).lanes.find((l) => l.agentId === "a1").description, "SA-3 implement: tame, longer");
  // a new meta file
  host.calls.read.length = 0;
  writeFileSync(join(root, uuid(1), "subagents", "agent-a4.meta.json"), JSON.stringify(meta({ finished: true })));
  await feed.refresh([project], opts);
  assert.deepEqual(host.calls.read.filter((p) => p.endsWith(".meta.json")).map((p) => p.split("/").pop()), ["agent-a4.meta.json"], "a new file is read, the rest are not");
});

test("lanes: the meta cache never holds more than the chosen files", async () => {
  const { home, cwd, host, project } = setup();
  const sessions = [];
  for (let n = 1; n <= 25; n++) sessions.push({ n, dirSec: secs(NOW - (26 - n) * MIN), agents: Array.from({ length: 12 }, (_v, i) => ({ id: `s${n}a${i}`, meta: meta({ finished: true }), metaSec: secs(NOW - (26 - n) * MIN - i * 1000) })) });
  claudeTree(home, cwd, sessions);
  const metaCache = new Map();
  await lanesForProject(host, project, { liveSessionIds: new Set(), metaCache });
  assert.equal(metaCache.size, 200, "one entry per chosen meta file (300 exist, 240 in the newest 20)");
  await lanesForProject(host, project, { liveSessionIds: new Set(), metaCache });
  assert.equal(metaCache.size, 200);
});

test("lanes: a hard-linked progress.md is never read", async () => {
  const { home, cwd, host, project } = setup();
  const dir = join(cwd, ".agents", "SA-13");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "outside-secret.txt"), "HARD-SECRET\n");
  linkSync(join(home, "outside-secret.txt"), join(dir, "progress.md"));
  const ok = join(cwd, ".agents", "SA-3");
  mkdirSync(ok, { recursive: true });
  writeFileSync(join(ok, "progress.md"), "a real line\n");
  const fresh = (id, description) => ({ id, meta: meta({ description }), metaSec: secs(NOW - MIN), jsonl: "", jsonlSec: secs(NOW - MIN) });
  claudeTree(home, cwd, [{ n: 1, agents: [fresh("h", "SA-13 implement"), fresh("g", "SA-3 implement")] }]);
  const got = await lanesForProject(host, project, { liveSessionIds: new Set([uuid(1)]) });
  assert.equal(got.find((l) => l.agentId === "g")?.lastProgress, "a real line", "an ordinary progress.md is read");
  assert.equal(got.find((l) => l.agentId === "h")?.lastProgress, null, "a hard link is never followed");
  assert.ok(!JSON.stringify(got).includes("HARD-SECRET"));
  assert.ok(!host.calls.exec.some((c) => c.cmd === "tail" && c.args.some((a) => String(a).includes("SA-13"))), "no tail ran on it");
});

// ---- the workspace's feed ---------------------------------------------------------------------------------------

test("lanes: still waiting after 20 s, and Retry starts a new run", async () => {
  let t = NOW;
  const host = makeNodeHost({ now: () => t });
  const calls = [];
  const release = [];
  const load = (_host, project) =>
    new Promise((resolve) => {
      calls.push(project.id);
      release.push(() => resolve([{ agentId: `run${calls.length}`, taskId: null, state: "running" }]));
    });
  const feed = createLanesFeed(host, { load });
  const projects = [{ id: "p" }];
  const first = feed.refresh(projects, { liveSessionIds: new Set() });
  assert.equal(calls.length, 1);
  assert.equal(feed.get("p").waiting, false);
  t += 19_999;
  assert.equal(feed.get("p").waiting, false, "19.999 s: still within the bound");
  void feed.refresh(projects, { liveSessionIds: new Set() });
  assert.equal(calls.length, 1, "a run in flight is not started twice");
  t += 1;
  assert.equal(feed.get("p").waiting, true, "20 s with no answer: Still waiting…");
  const retry = feed.refresh(projects, { liveSessionIds: new Set(), force: true });
  assert.equal(calls.length, 2, "Retry starts a new run");
  assert.equal(feed.get("p").waiting, false);
  release[0](); // the lost run answers after all
  await first;
  assert.deepEqual(feed.get("p").lanes, [], "the abandoned run's answer is dropped");
  release[1]();
  await retry;
  assert.deepEqual(feed.get("p").lanes.map((l) => l.agentId), ["run2"]);
  assert.equal(feed.get("p").loaded, true);
  assert.equal(feed.get("other").lanes.length, 0);
});

test("lanes: a load that fails keeps the last lanes and says so", async () => {
  const host = makeNodeHost({ now: () => NOW });
  let fail = false;
  const feed = createLanesFeed(host, { load: async () => { if (fail) throw Object.assign(new Error("boom"), { name: "Lost" }); return [{ agentId: "a", state: "running" }]; } });
  await feed.refresh([{ id: "p" }], { liveSessionIds: null });
  fail = true;
  await feed.refresh([{ id: "p" }], { liveSessionIds: null, force: true });
  const g = feed.get("p");
  assert.deepEqual(g.lanes.map((l) => l.agentId), ["a"]);
  assert.equal(g.error, "Lost");
});

async function wsOnTemp(t, { agent = { id: "a1", meta: meta({ description: "X-1 implement" }), metaSec: secs(NOW - MIN), jsonl: "", jsonlSec: secs(NOW - MIN) } } = {}) {
  const home = tempDir("sara-lws-home-");
  const appHome = tempDir("sara-lws-app-");
  mkdirSync(join(home, "Library", "Application Support", "WidgetForClaude", "sessions"), { recursive: true });
  const dir = join(home, "Projects", "App");
  makeRepo(dir, { files: { "HANDOFF.md": ["---", "status: active", "---", "", "## Tasks", "", "Plan (code X) — plan `p.md`.", "", "| ID | Task | Status | Started | Finished |", "|---|---|---|---|---|", "| X-1 | One | active | | |", ""].join("\n") } });
  const state = { now: NOW, visible: true };
  const host = makeNodeHost({ home, appHome, now: () => state.now, visible: () => state.visible });
  host.setShared = () => null;
  await createStore(host).updateRegistry(() => ({
    schema: 1,
    projects: [{ id: "app", name: "App", tz: { name: "UTC+04:00", offsetMin: 240 }, workspaceFolder: null, repos: [{ id: "app", root: "~/Projects/App", machine: null, label: "app" }], sources: { handoff: true, snapshot: null }, sensitive: [] }],
  }));
  claudeTree(home, dir, [{ n: 1, agents: [agent] }]);
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  return { ws, host, state, home };
}

test("lanes: the workspace serves them and the poll starts a refresh while visible", async (t) => {
  const { ws, host, state } = await wsOnTemp(t);
  await ws.refresh();
  assert.equal(ws.lanes("app").loaded, false);
  const cx = initCx();
  ws.ensureStarted(cx);
  const poll = cx.timers.find((x) => x.ms === POLL_MS);
  state.visible = false;
  poll.fn(cx);
  await within(2000, ...cx.tasks);
  assert.equal(host.calls.exec.filter((c) => c.cmd === "find").length, 0, "a hidden window reads nothing");
  state.visible = true;
  state.now += POLL_MS;
  poll.fn(cx);
  await within(5000, ...cx.tasks);
  for (let i = 0; i < 200 && !ws.lanes("app").loaded; i++) await new Promise((r) => setTimeout(r, 10));
  const got = ws.lanes("app");
  assert.equal(got.loaded, true);
  assert.deepEqual(got.lanes.map((l) => [l.agentId, l.taskId, l.state]), [["a1", "X-1", "orphaned"]], "no live WFC record names its parent session");
});

test("lanes: a session WFC lists reads running, not orphaned", async (t) => {
  const { ws, host, state, home } = await wsOnTemp(t);
  // WFC's record of the parent session, and a `ps` that says its claude process is running
  writeFileSync(
    join(home, "Library", "Application Support", "WidgetForClaude", "sessions", `${uuid(1)}.json`),
    JSON.stringify({ session_id: uuid(1), state: "working", since: new Date(NOW - 5 * MIN).toISOString(), claude_pid: 4242, counted: true }),
  );
  const exec = host.exec;
  host.exec = (cmd, args, o) => (cmd === "ps" ? Promise.resolve({ code: 0, stdout: "4242 10:00 claude\n", stderr: "" }) : exec(cmd, args, o));
  await ws.refresh();
  const cx = initCx();
  ws.ensureStarted(cx);
  const poll = cx.timers.find((x) => x.ms === POLL_MS);
  state.now += POLL_MS;
  poll.fn(cx);
  await within(5000, ...cx.tasks);
  for (let i = 0; i < 200 && !ws.lanes("app").loaded; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(ws.wfc.sessions().map((s) => s.sessionId), [uuid(1)], "WFC lists the parent session");
  assert.deepEqual(ws.lanes("app").lanes.map((l) => [l.agentId, l.state]), [["a1", "running"]], "its lane is running, not orphaned");
});

test("lanes: the poll bumps for a lane's age only when the shown age changes", async (t) => {
  // a handed-back lane that wrote 2 days and 45 s ago: "wrote 2d 0h ago" until the hour turns
  const { ws, state } = await wsOnTemp(t, { agent: { id: "a1", meta: meta({ description: "X-1 implement", finished: true }), metaSec: secs(NOW - 2 * DAY - 45_000), jsonl: "", jsonlSec: secs(NOW - 2 * DAY - 45_000) } });
  await ws.refresh();
  await ws.refreshLanes();
  assert.equal(ws.lanes("app").lanes.length, 1);
  const rev = ws.rev;
  state.now += 40_000; // nothing shown changes: the label is "2d 0h" either way, though the minute count moved
  await ws.refreshLanes();
  assert.equal(ws.rev, rev, "two refreshes 40 s apart with nothing else changed give one rev");
  state.now += 2 * 60 * MIN; // "2d 2h": it shows differently now
  await ws.refreshLanes();
  assert.equal(ws.rev, rev + 1, "a shown change bumps once");
});

test("lanes: a refresh in flight for over 20 s bumps once on the next tick, so Still waiting… shows", async (t) => {
  const { ws, host, state } = await wsOnTemp(t);
  await ws.refresh();
  const cx = initCx();
  ws.ensureStarted(cx);
  const poll = cx.timers.find((x) => x.ms === POLL_MS);
  const exec = host.exec;
  // One refresh makes several `find`s; only the session-folder one (`-mindepth`) starts each refresh, so count those.
  let refreshes = 0;
  host.exec = (cmd, args, o) => {
    if (cmd === "find" && args.includes("-mindepth") && args.some((a) => String(a).includes("/.claude/projects"))) {
      refreshes++;
      if (refreshes === 1) return new Promise(() => {}); // the host call is lost
    }
    return exec(cmd, args, o);
  };
  const tick = async () => {
    state.now += POLL_MS;
    poll.fn(cx);
    await within(5000, ...cx.tasks);
  };
  await tick(); // starts the lanes refresh
  for (let i = 0; i < 200 && refreshes < 1; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(refreshes, 1, "the refresh is in flight and lost");
  let rev = ws.rev;
  await tick(); // 15 s in
  assert.equal(ws.lanes("app").waiting, false);
  assert.equal(ws.rev, rev, "nothing to show yet");
  rev = ws.rev;
  await tick(); // 30 s in
  assert.equal(ws.lanes("app").waiting, true, "over 20 s with no answer");
  assert.equal(ws.rev, rev + 1, "one bump, so the views re-render and show Still waiting… with Retry");
  assert.equal(refreshes, 1, "the lost refresh is not replaced in the same tick");
  await tick(); // the next tick retries on its own
  for (let i = 0; i < 200 && refreshes < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(refreshes, 2, "exactly one new refresh started after the lost one");
});

// ---- the views, under `herdr-app check` ---------------------------------------------------------------------------

const live = (await import("../mods/sara/roles/live.js")).default;
const boardLanes = (await import("../mods/sara/roles/live/lanes.js")).default;
const activityView = (await import("../mods/sara/roles/live/activity.js")).default;
const inspectorLanes = (await import("../mods/sara/roles/inspector/lanes.js")).default;
const ganttAgents = (await import("../mods/sara/roles/gantt/agents.js")).default;
const HARBOR = CHECK_MODEL.projects[0];

function checkView(extra = {}) {
  resetWorkspace();
  const host = makeNodeHost({ checking: true, home: "/Users/owner", ...extra });
  globalThis.__herdr = { shared: (k) => (k === "sara.sel" ? { projectId: "harbor", taskKey: "harbor:UI-3" } : undefined), settings: () => ({ dark: true }) };
  const view = { host, s: {} };
  return { host, view, ws: getWorkspace(host) };
}
const noCalls = (host) => {
  for (const [kind, list] of Object.entries(host.calls)) assert.equal(list.length, 0, `no ${kind} under check`);
};

test("live view: the check render makes no host call", () => {
  const { host, view, ws } = checkView();
  const cx = { notify() {} };
  // the sample lane under t3's session (WFC session id check-0001); the Board's own render needs Popover, which the
  // stand-ins lack, so its lane section is called as the Board calls it
  const board = texts(boardLanes(view, { key: "t3", address: "t3" }, cx)).join("\n");
  for (const want of ["UI-3", "running", "tests green"]) assert.ok(board.includes(want), `Board lanes are missing "${want}"`);
  view.s.tab = "activity";
  const feed = texts(live.render(view, cx)).join("\n");
  for (const want of ["answered", "deferred", "In progress", "UI-2"]) assert.ok(feed.includes(want), `Activity is missing "${want}"`);
  assert.ok(!feed.includes("SECRET"));
  const task = HARBOR.tasks.find((x) => x.id === "UI-3");
  const section = texts(inspectorLanes(view, cx, { project: HARBOR, task })).join("\n");
  for (const want of ["Agents", "implementer", "running", "tests green"]) assert.ok(section.includes(want), `Inspector is missing "${want}"`);
  const strip = texts(ganttAgents(view, cx)).join("\n");
  for (const want of ["running agents 2 / 3", "Ready, not dispatched", "QA-1"]) assert.ok(strip.includes(want), `Gantt strip is missing "${want}"`);
  noCalls(host);
  assert.equal(ws.lanes("harbor").loaded, true, "the sample is served as loaded");
});

test("live view: a lane's text is data and stays on one line", () => {
  const { view } = checkView();
  const cx = { notify() {} };
  const ws = getWorkspace(view.host);
  const evil = { agentId: "e", sessionId: "check-0001", taskId: "UI-3", agentType: "x‮", model: null, effort: null, state: "silent", lastProgress: "line⁧ isolate", description: "a\nb", ageMs: 14 * MIN, progressAgeMs: 2 * MIN };
  ws.lanes = () => ({ lanes: [evil], asOfMs: NOW, error: null, waiting: false, loaded: true });
  const task = HARBOR.tasks.find((x) => x.id === "UI-3");
  const text = texts(inspectorLanes(view, cx, { project: HARBOR, task })).join("\n");
  assert.ok(text.includes("silent 14 min"));
  assert.ok(!/[‪-‮⁦-⁩]/.test(text));
});

test("live view: Still waiting… offers Retry", async () => {
  const { view } = checkView();
  const cx = { notify() {} };
  const ws = getWorkspace(view.host);
  let retried = 0;
  ws.lanes = () => ({ lanes: [], asOfMs: null, error: null, waiting: true, loaded: false });
  ws.refreshLanes = () => {
    retried++;
    return Promise.resolve();
  };
  const task = HARBOR.tasks.find((x) => x.id === "UI-3");
  const tree = inspectorLanes(view, cx, { project: HARBOR, task });
  const text = texts(tree).join("\n");
  assert.ok(text.includes("Still waiting"));
  assert.ok(text.includes("Retry"));
  const spawned = [];
  handlerOf(tree, "sara-lanes-retry-inspector")({}, { spawn: (fn) => spawned.push(fn({ notify() {} })) });
  await Promise.all(spawned);
  assert.equal(retried, 1, "Retry asks the workspace for a forced read");
});

// ---- the Activity tab's commit read ---------------------------------------------------------------------------------

// Every recorded node whose arguments hold `id`, and the last function among them (the click handler the kit sets last).
function handlerOf(tree, id) {
  const found = [];
  (function walk(v) {
    if (typeof v === "function" && v.__args) {
      if (v.__args.includes(id)) found.push(v);
      walk(v.__args);
    } else if (Array.isArray(v)) v.forEach(walk);
  })(tree);
  const fns = found.flatMap((n) => n.__args.filter((a) => typeof a === "function" && !a.__args));
  return fns[fns.length - 1];
}

test("activity view: commits load on a click, a stale answer is dropped, and 20 s of silence says so", async () => {
  const dir = tempDir("sara-act-repo-");
  makeRepo(dir, { commits: [{ message: "feat: wire the palette\n\nTask: UI-3" }] });
  let t = NOW;
  resetWorkspace();
  const host = makeNodeHost({ checking: true, home: "/Users/owner", now: () => t });
  globalThis.__herdr = { shared: (k) => (k === "sara.sel" ? { projectId: "harbor" } : undefined), settings: () => ({ dark: true }) };
  const ws = getWorkspace(host);
  ws.model = { ...CHECK_MODEL, projects: [{ ...HARBOR, repos: [{ ...HARBOR.repos[0], root: dir, live: { ...HARBOR.repos[0].live, checkout: dir } }] }] };
  const view = { host, s: {} };
  const spawned = [];
  const cx = { spawn: (fn) => spawned.push(fn({ notify() {} })), notify() {} };
  let text = texts(activityView(view, cx)).join("\n");
  assert.ok(text.includes("Commits are read when you ask"));
  assert.equal(host.calls.exec.length, 0, "rendering reads nothing");
  handlerOf(activityView(view, cx), "sara-activity-commits")({}, cx);
  await spawned[0];
  text = texts(activityView(view, cx)).join("\n");
  assert.ok(text.includes("2 recent commits"), "the repo's log was read through SA-20");
  assert.ok(text.includes("feat: wire the palette"));
  assert.ok(host.calls.exec.every((c) => c.cmd === "git"), "only git, and only through createGit");

  // two reads: the first is held and answers last; its answer is dropped
  const held = [];
  view.s.act.git = { log: () => new Promise((resolve) => held.push(resolve)) };
  handlerOf(activityView(view, cx), "sara-activity-commits")({}, cx);
  assert.equal(handlerOf(activityView(view, cx), "sara-activity-commits"), undefined, "no button while a read is out");
  assert.equal(held.length, 1);
  t += 20_000;
  text = texts(activityView(view, cx)).join("\n");
  assert.ok(text.includes("Still waiting"), "no answer for 20 s");
  handlerOf(activityView(view, cx), "sara-activity-commits")({}, cx); // Retry
  assert.equal(held.length, 2);
  const commit = (subject) => ({ hash: "a".repeat(40), short: "aaaaaaa", author: "x", ms: NOW, subject, taskIds: [] });
  held[1]({ ok: true, commits: [commit("fresh answer")] });
  await spawned[2];
  held[0]({ ok: true, commits: [commit("stale answer")] });
  await spawned[1];
  text = texts(activityView(view, cx)).join("\n");
  assert.ok(text.includes("fresh answer") && !text.includes("stale answer"), "the stale token's answer was dropped");
  // SA-20's Lost reads as waiting too
  view.s.act.git = { log: async () => { throw Object.assign(new Error("lost"), { name: "Lost" }); } };
  handlerOf(activityView(view, cx), "sara-activity-commits")({}, cx);
  await spawned[spawned.length - 1];
  text = texts(activityView(view, cx)).join("\n");
  assert.ok(text.includes("Still waiting") && handlerOf(activityView(view, cx), "sara-activity-commits"), "Lost: waiting, with Retry");
  // a refusal shows its reason, an unknown one too, and never throws
  view.s.act.git = { log: async () => ({ ok: false, reason: "some-new-reason", commits: [] }) };
  view.s.act.commits.clear();
  handlerOf(activityView(view, cx), "sara-activity-commits")({}, cx);
  await spawned[spawned.length - 1];
  assert.ok(texts(activityView(view, cx)).join("\n").includes("some-new-reason"));
});

test("activity view: picking the tab loads the commits once, and again only after 60 s", async () => {
  const dir = tempDir("sara-act-pick-");
  makeRepo(dir, { commits: [{ message: "feat: wire the palette\n\nTask: UI-3" }] });
  let t = NOW;
  resetWorkspace();
  const host = makeNodeHost({ checking: true, home: "/Users/owner", now: () => t });
  globalThis.__herdr = { shared: (k) => (k === "sara.sel" ? { projectId: "harbor" } : undefined), settings: () => ({ dark: true }) };
  const ws = getWorkspace(host);
  ws.model = { ...CHECK_MODEL, projects: [{ ...HARBOR, repos: [{ ...HARBOR.repos[0], root: dir, live: { ...HARBOR.repos[0].live, checkout: dir } }] }] };
  const view = { host, s: { tab: "activity" } };
  const spawned = [];
  const cx = { spawn: (fn) => spawned.push(fn({ notify() {} })), notify() {} };
  const pick = (id) => handlerOf(live.render(view, cx), `sara-live-tabs-${id}`)({}, cx);
  assert.ok(texts(live.render(view, cx)).join("\n").includes("Commits are read when you ask"));
  assert.equal(host.calls.exec.length, 0, "the check render makes no host call");
  assert.equal(spawned.length, 0);
  pick("activity");
  assert.equal(spawned.length, 1, "picking Activity loads once");
  await spawned[0];
  assert.ok(texts(live.render(view, cx)).join("\n").includes("2 recent commits"));
  const gitCalls = host.calls.exec.length;
  assert.ok(gitCalls > 0 && host.calls.exec.every((c) => c.cmd === "git"));
  t += 59_000;
  pick("activity");
  assert.equal(spawned.length, 1, "picking it again within 60 s doesn't");
  assert.equal(host.calls.exec.length, gitCalls);
  t += 2_000;
  pick("activity");
  assert.equal(spawned.length, 2, "after 60 s it loads again");
  await spawned[1];
  // a failed read is loaded again at once; one still out is not loaded twice
  view.s.act.git = { log: async () => ({ ok: false, reason: "some-new-reason", commits: [] }) };
  view.s.act.commits.clear();
  pick("activity");
  await spawned[2];
  assert.ok(texts(live.render(view, cx)).join("\n").includes("some-new-reason"));
  pick("activity");
  assert.equal(spawned.length, 4, "failed: loaded again on the next pick");
  await spawned[3];
  const held = [];
  view.s.act.git = { log: () => new Promise((resolve) => held.push(resolve)) };
  view.s.act.commits.clear();
  pick("activity");
  pick("activity");
  assert.equal(spawned.length, 5, "a read still out is not started twice");
  assert.equal(held.length, 1);
});

test("activity view: the count of changes the store did not record is shown", () => {
  const { view, ws } = checkView();
  const cx = { notify() {} };
  const data = ws.activityData("harbor");
  ws.activityData = () => ({ ...data, dropped: 3 });
  view.s.tab = "activity";
  const text = texts(live.render(view, cx)).join("\n");
  assert.ok(text.includes("3 changes not recorded: the store did not answer"));
  ws.activityData = () => ({ ...data, dropped: 1 });
  assert.ok(texts(live.render(view, cx)).join("\n").includes("1 change not recorded: the store did not answer"));
  ws.activityData = () => ({ ...data, dropped: 0 });
  assert.ok(!texts(live.render(view, cx)).join("\n").includes("not recorded"));
});
