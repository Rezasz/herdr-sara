// SA-25: GA hardening. A host that is offline, a refresh that fails, a store that keeps growing, a host call that never
// answers, 500-task projects, brief pruning, the sources' edge cases and the licence notice.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeNodeHost } from "./helpers/host.mjs";
import { gitIn, makeRepo, tempDir } from "./helpers/git-fixture.mjs";
import { run as installRun } from "../scripts/install.mjs";
import { OVERLAY_CAPS, emptyOverlay, migrate } from "../mods/sara/core/store-schema.js";
import { createStore } from "../mods/sara/adapters/store.js";
import { createWorkspace, getWorkspace, resetWorkspace } from "../mods/sara/adapters/workspace.js";
import { answerTarget, deliverAnswer, previewHandoff } from "../mods/sara/adapters/answer.js";
import { createWfcSource } from "../mods/sara/adapters/wfc.js";
import { KEEP_BRIEFS, pruneBriefs } from "../mods/sara/adapters/brief-prune.js";
import { launchClaude } from "../mods/sara/adapters/launch.js";
import { briefsRoot } from "../mods/sara/adapters/briefs.js";
import { inspectRepo, listCheckouts, loadProjectSources, probeSources } from "../mods/sara/adapters/sources.js";
import { buildModel } from "../mods/sara/core/model.js";
import { bannerFor } from "../mods/sara/core/overview.js";
import { sourceLabel, wbsRows } from "../mods/sara/core/tree.js";
import { ganttRows } from "../mods/sara/core/gantt-model.js";
import { briefFileName } from "../mods/sara/core/brief.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const MiB = 1024 * 1024;
const KiB = 1024;
const bytes = (s) => Buffer.byteLength(s, "utf8");

// ---- shared helpers -------------------------------------------------------------------------------------------------

function handoffText(updated, { rows = [["X-1", "One", "done"]], needs = [] } = {}) {
  return [
    "---", "status: active", `updated: ${updated}`, "---", "", "## Needs you", "", ...needs.flatMap((n) => [n, ""]), "## Tasks", "",
    "Plan (code X) — plan `p.md`.", "", "| ID | Task | Status | Started | Finished |", "|---|---|---|---|---|",
    ...rows.map((r) => `| ${r[0]} | ${r[1]} | ${r[2]} | | |`), "",
  ].join("\n");
}

const setMtime = (path, seconds) => utimesSync(path, seconds, seconds);

function fakeCx() {
  const cx = {
    timers: [], tasks: [], notified: 0,
    timer: { every: (ms, fn) => cx.timers.push({ ms, fn }) },
    spawn: (fn) => {
      const p = Promise.resolve().then(() => fn(cx));
      cx.tasks.push(p);
      return p;
    },
    notify: () => cx.notified++,
    async settle() {
      while (cx.tasks.length) await cx.tasks.shift();
    },
    async fire(i = 0) {
      cx.timers[i].fn(cx);
      await cx.settle();
    },
  };
  return cx;
}

const named = (name, extra = {}) => Object.assign(new Error(`${name} secret-message`), { name, ...extra });

// A live workspace over one real repo. `state` switches failures on and off: `offline` (the git exec rejects, as for a
// machine nobody can reach), `statFails` (the stat exec rejects) and `readFails` (HANDOFF.md cannot be read).
async function liveWorkspace({ rows = [["X-1", "One", "done"], ["X-2", "Two", "active"]], needs = [], visible = () => true } = {}) {
  const home = tempDir("sara-home-");
  const appHome = tempDir("sara-apphome-");
  mkdirSync(join(home, "Library", "Application Support", "WidgetForClaude", "sessions"), { recursive: true });
  const dir = join(home, "Projects", "App");
  makeRepo(dir, { files: { "HANDOFF.md": handoffText("2026-12-01 05:00 +04", { rows, needs }) } });
  const state = { now: Date.UTC(2026, 11, 1, 6, 0, 0), offline: false, statFails: false, readFails: false, held: null };
  const host = makeNodeHost({ home, appHome, now: () => state.now, visible });
  const exec = host.exec;
  host.exec = (cmd, args, o) => {
    if (state.offline && cmd === "git") return Promise.reject(named("Unreachable"));
    if (state.statFails && cmd === "stat") return Promise.reject(named("ExecTimeout"));
    if (state.held && cmd === "git") return state.held(cmd, args, o) ?? exec(cmd, args, o);
    return exec(cmd, args, o);
  };
  const read = host.readTextFile;
  host.readTextFile = (path, o) => (state.readFails && path.endsWith("/HANDOFF.md") ? Promise.reject(named("PermissionDenied")) : read(path, o));
  host.setShared = () => null;
  await createStore(host).updateRegistry(() => ({
    schema: 1,
    projects: [{ id: "app", name: "App", tz: { name: "UTC+04:00", offsetMin: 240 }, workspaceFolder: null, repos: [{ id: "app", root: "~/Projects/App", machine: null, label: "app" }], sources: { handoff: true, snapshot: null }, sensitive: [] }],
  }));
  return { host, state, dir, home, appHome };
}

// ---- A1, A2: the last model survives ------------------------------------------------------------------------------

test("ga: offline source keeps last model with state offline", async (t) => {
  const { host, state } = await liveWorkspace();
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = fakeCx();
  ws.ensureStarted(cx);
  await cx.settle();
  const before = ws.model.projects[0];
  assert.equal(before.source.state, "live");
  assert.deepEqual(before.tasks.map((x) => x.id), ["X-1", "X-2"]);
  assert.ok(Number.isFinite(before.source.asOfMs));
  const liveLabel = sourceLabel(before, "live");

  // the machine cannot be reached: the next tick sees it and keeps the model
  state.offline = true;
  state.now += 15_000;
  await cx.fire();
  let p = ws.model.projects[0];
  assert.equal(p.source.state, "offline");
  assert.deepEqual(p.tasks.map((x) => x.id), ["X-1", "X-2"], "the last model's tasks are still there");
  assert.equal(p.source.asOfMs, before.source.asOfMs, "as of the last good read");
  assert.equal(p.repos[0].state, "offline");
  assert.deepEqual(sourceLabel(p, "live"), { text: "Offline with last known data", tone: "amber", asOf: liveLabel.asOf });
  assert.notEqual(liveLabel.asOf, "", "the as-of time is shown");
  assert.equal(bannerFor("decisions", p, "live").state, "offline");

  // still offline a tick later: still the same model, not an emptier one
  state.now += 15_000;
  await cx.fire();
  p = ws.model.projects[0];
  assert.equal(p.source.state, "offline");
  assert.equal(p.tasks.length, 2);

  // the next good read clears it
  state.offline = false;
  state.now += 15_000;
  await cx.fire();
  p = ws.model.projects[0];
  assert.equal(p.source.state, "live");
  assert.equal(p.repos[0].state, "live");
  assert.equal(sourceLabel(p, "live").text, "Live source");
});

test("ga: refresh failed state", async (t) => {
  const { host, state } = await liveWorkspace();
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = fakeCx();
  ws.ensureStarted(cx);
  await cx.settle();
  assert.equal(ws.model.projects[0].source.state, "live");

  // an unreadable HANDOFF.md
  state.readFails = true;
  state.now += 20_000;
  await ws.refresh();
  let p = ws.model.projects[0];
  assert.equal(p.source.state, "failed");
  assert.equal(p.source.error, "PermissionDenied", "the reason code, never the message");
  assert.deepEqual(p.tasks.map((x) => x.id), ["X-1", "X-2"], "the last model is kept");
  assert.equal(sourceLabel(p, "live").text, "Refresh failed");
  assert.ok(bannerFor("decisions", p, "live").detail.includes("PermissionDenied"));
  assert.ok(!JSON.stringify(p).includes("secret-message"));

  // it is retried on the next tick although no file changed, and clears when the read works
  state.readFails = false;
  state.now += 15_000;
  await cx.fire();
  p = ws.model.projects[0];
  assert.equal(p.source.state, "live");
  assert.equal(p.source.error, null);

  // a failing exec: stat cannot run
  state.statFails = true;
  state.now += 15_000;
  await cx.fire();
  p = ws.model.projects[0];
  assert.equal(p.source.state, "failed");
  assert.equal(p.source.error, "ExecTimeout");
  assert.equal(p.tasks.length, 2, "the last model is kept");
  state.statFails = false;
  state.now += 15_000;
  await cx.fire();
  assert.equal(ws.model.projects[0].source.state, "live", "the next good refresh clears it");
});

// ---- B2 (fix round 1): a carried HANDOFF is shown, never written ----------------------------------------------------

const NEED = "- [ ] 2026-12-01 · Pick one for X-1 (recommend: A)";
const NOT_THIS_HANDOFF = "not the HANDOFF.md this item came from on this Mac: nothing was written";

// The review's m4 probe through the workspace that adapters/answer.js consults (getWorkspace): main checkout A holds a
// HANDOFF with a Needs item and is read live. Then either linked worktree B gets a newer HANDOFF that cannot be read
// (`failed`), or git cannot reach the repo at all (`offline`). Either way the model carries A's last good read.
async function carriedCase(t, how) {
  resetWorkspace();
  t.after(() => resetWorkspace());
  const c = await liveWorkspace({ rows: [["X-1", "One", "active"]], needs: [NEED] });
  const fileA = join(c.dir, "HANDOFF.md");
  setMtime(fileA, 1_900_000_000);
  const ws = getWorkspace(c.host);
  t.after(() => ws.wfc.stop());
  await ws.refresh();
  const before = ws.model.projects[0];
  assert.deepEqual([before.source.state, before.repos[0].live?.path], ["live", fileA], "first read: A is live");
  if (how === "failed") {
    const b = join(c.home, "Projects", "App-b");
    gitIn(c.dir, ["worktree", "add", "-q", "-b", "feat", b]);
    writeFileSync(join(b, "HANDOFF.md"), handoffText("2026-12-01 07:00 +04", { rows: [["X-1", "One", "active"]], needs: [NEED] }));
    setMtime(join(b, "HANDOFF.md"), 1_900_000_500); // B's file is now the freshest, and it cannot be read
    const read = c.host.readTextFile;
    c.host.readTextFile = (p, o) => (p === join(b, "HANDOFF.md") ? Promise.reject(named("PermissionDenied")) : read(p, o));
  } else {
    c.state.offline = true;
  }
  c.state.now += 20_000;
  await ws.refresh();
  return { ...c, ws, fileA, before, p: ws.model.projects[0] };
}

// Answers the carried item through SA-18's real path, as writeback.test.mjs's end-to-end test drives it: the confirmed
// write with the text a preview would have read, then the dialog's preview itself. Both stop at the gate.
async function answerRefused(c) {
  const row = c.ws.queue().rows.find((r) => r.items.some((x) => x.item.source?.file === c.fileA));
  assert.ok(row, "the carried item is in the queue");
  const item = row.items.find((x) => x.item.source?.file === c.fileA).item;
  const target = answerTarget(row, { sessions: c.ws.sessions(), bindings: c.ws.bindings(), itemKey: item.key });
  assert.deepEqual([target?.kind, target?.file], ["handoff", c.fileA], "no session: the answer would go to A's HANDOFF");
  const text = readFileSync(c.fileA, "utf8");
  const writes = c.host.calls.write.length;
  const r = await deliverAnswer(c.host, { row, target: { ...target, read: text, ms: c.state.now }, answer: "A" });
  assert.deepEqual(
    { via: r.via, ok: r.ok, reason: r.reason, writesToA: c.host.calls.write.filter((p) => p === c.fileA).length, writes: c.host.calls.write.length - writes },
    { via: "handoff", ok: false, reason: NOT_THIS_HANDOFF, writesToA: 0, writes: 0 },
    "refused before any write: not A's HANDOFF, not even the store",
  );
  assert.equal(readFileSync(c.fileA, "utf8"), text, "A's HANDOFF is unchanged");
  const preview = await previewHandoff(c.host, { row, target, answer: "A" });
  assert.deepEqual([preview.ok, preview.reason], [false, NOT_THIS_HANDOFF], "the dialog's preview is refused the same way");
}

test("ga: a failed project's carried handoff is not a write-back target", async (t) => {
  const c = await carriedCase(t, "failed");
  assert.deepEqual([c.p.source.state, c.p.source.error, c.p.repos[0].state], ["failed", "PermissionDenied", "failed"]);
  assert.deepEqual(c.p.tasks.map((x) => x.id), ["X-1"], "the last model is kept");
  await answerRefused(c);
  assert.equal(c.p.repos[0].live, null, "a failed repo is not live: nothing acts on its HANDOFF");
  assert.equal(c.p.repos[0].lastGood?.path, c.fileA, "its last good read is kept, as lastGood");
  assert.equal(c.p.repos[0].lastGood.checkout, c.dir);
  assert.equal(c.p.source.asOfMs, c.before.source.asOfMs, "as of the last good read");
  assert.equal(c.before.repos[0].lastGood, null, "a live repo carries nothing: live and lastGood are never both set");
});

test("ga: an offline project's carried handoff is shown but not writable", async (t) => {
  const c = await carriedCase(t, "offline");
  assert.deepEqual([c.p.source.state, c.p.repos[0].state], ["offline", "offline"]);
  assert.deepEqual(c.p.tasks.map((x) => x.id), ["X-1"], "the last model is kept");
  // the Overview still draws where the HANDOFF it shows was read
  assert.deepEqual(bannerFor("summary", c.p, "live", { home: c.home }), { state: "offline", asOfMs: c.before.source.asOfMs, detail: "HANDOFF from ~/Projects/App" });
  await answerRefused(c);
  assert.equal(c.p.repos[0].live, null, "an offline repo is not live: nothing acts on its HANDOFF");
  assert.equal(c.p.repos[0].lastGood?.path, c.fileA, "its last good read is kept, as lastGood");
  assert.equal(c.p.source.asOfMs, c.before.source.asOfMs, "as of the last good read");
  assert.equal(c.before.repos[0].lastGood, null, "a live repo carries nothing: live and lastGood are never both set");
});

// ---- A3: 500 rows ---------------------------------------------------------------------------------------------------

test("ga: 500 rows wbs + gantt build < 50 ms", (t) => {
  const NOW = Date.UTC(2026, 11, 1, 6, 0);
  const DAY = 86_400_000;
  const DELIVERIES = ["complete", "in_progress", "in_review", "blocked", "planned", "ready"];
  const tasks = [];
  const groups = [];
  for (let g = 0; g < 10; g++) {
    const code = `G${g}`;
    const taskIds = [];
    for (let n = 1; n <= 50; n++) {
      const i = g * 50 + n;
      const id = `${code}-${n}`;
      taskIds.push(id);
      const delivery = DELIVERIES[i % DELIVERIES.length];
      tasks.push({
        key: `big:${id}`, id, title: `Task number ${i} with a title of ordinary length`, status: "active", delivery, group: code,
        started: NOW - (600 - i) * DAY / 10, finished: delivery === "complete" ? NOW - (300 - i) * DAY / 10 : null,
        earliestStart: null, risk: null, deps: n > 1 ? [{ id: `${code}-${n - 1}`, source: "plan", raw: `${code}-${n - 1}` }] : [], gates: [], conflicts: [],
        source: { repoId: "r", checkout: "/x", file: "/x/HANDOFF.md", line: i }, planned: i % 3 === 0 ? { start: NOW + i * DAY / 20, finish: NOW + (i + 5) * DAY / 20 } : null,
      });
    }
    groups.push({ id: code, code, name: `Group ${g}`, planPath: null, taskIds });
  }
  const project = {
    id: "big", name: "Big", tz: { name: "UTC+04:00", offsetMin: 240 }, workspaceFolder: null, sensitive: [], repos: [],
    source: { state: "live", asOfMs: NOW, error: null }, hasSnapshot: false, frontMatter: {}, groups, tasks,
    needs: [], followups: [], milestones: [{ ms: NOW, label: "Now", kind: "milestone" }], unparsed: 0,
  };
  const model = { builtAt: NOW, projects: [project] };
  const once = () => {
    const t0 = performance.now();
    const rows = wbsRows(model, {});
    const g = ganttRows(project, { scale: "sprint", now: NOW });
    const ms = performance.now() - t0;
    assert.equal(rows.filter((r) => r.kind === "task").length, 500, "the WBS has every task row");
    assert.equal(g.rows.filter((r) => r.kind === "task").length, 500, "the Gantt has every task row");
    return ms;
  };
  once(); // warm-up
  const runs = [1, 2, 3, 4, 5].map(once);
  const sorted = [...runs].sort((a, b) => a - b);
  const median = sorted[2];
  t.diagnostic(`500 rows, wbs + gantt: runs ${runs.map((x) => x.toFixed(2)).join(", ")} ms; median ${median.toFixed(2)} ms (bound 50 ms)`);
  assert.ok(median < 50, `median ${median.toFixed(2)} ms is not under 50 ms`);
});

// ---- A4: brief pruning ----------------------------------------------------------------------------------------------

const IDS = ["SA-3", "SA-10", "project", "MD-12", "S10-T8b"];
const BASE = Date.UTC(2026, 10, 1, 0, 0, 0);
const stamped = (i, offsetMin = 240) => briefFileName(IDS[i % IDS.length], BASE + i * 60_000, offsetMin);

function briefHost() {
  const host = makeNodeHost({ now: () => Date.UTC(2026, 11, 1, 5, 0, 0) });
  const execs = [];
  const real = host.exec;
  host.exec = (cmd, args, o) => {
    execs.push({ cmd, args: [...args] });
    return real(cmd, args, o);
  };
  return { host, execs };
}

function seedBriefs(host, projectId, n) {
  const dir = `${briefsRoot(host)}/${projectId}`;
  mkdirSync(dir, { recursive: true });
  const names = [];
  for (let i = 0; i < n; i++) {
    const name = stamped(i);
    writeFileSync(join(dir, name), `brief ${i}\n`);
    names.push(name);
  }
  return { dir, names };
}

test("ga: brief pruning keeps 200", async () => {
  const { host, execs } = briefHost();
  const { dir, names } = seedBriefs(host, "sara", 205);
  const other = seedBriefs(host, "other", 250);
  // things that are not briefs: a link and a directory named like one (older than every brief), a note, and look-alikes
  const outside = join(host.appHome(), "precious.txt");
  writeFileSync(outside, "keep me\n");
  symlinkSync(outside, join(dir, "SA-9-20200101-000000.md"));
  mkdirSync(join(dir, "SA-8-20200101-000000.md"));
  writeFileSync(join(dir, "notes.txt"), "notes\n");
  const lookalikes = ["SA-10-20261201-085907.md.bak", "SA-10-2026120-085907.md", "sa-10-20200101-000000.md", "SA-10-20201301-000000.md", "SA-10-20200101-240000.md", "x y-20200101-000000.md", ".SA-10-20200101-000000.md", "SA-10-20200101-000000.mdx"];
  for (const n of lookalikes) writeFileSync(join(dir, n), "x\n");
  const hard = join(dir, "SA-7-20200101-000000.md");
  writeFileSync(join(host.appHome(), "hard-target.md"), "hard\n");
  linkSync(join(host.appHome(), "hard-target.md"), hard);
  const otherBefore = readdirSync(other.dir).sort();

  const r = await pruneBriefs(host, "sara");
  assert.equal(r.ok, true);
  assert.equal(KEEP_BRIEFS, 200);
  assert.equal(r.removed, 5);

  // the 5 oldest by the timestamp in the name go; the name sorts by task, not by time
  const oldest = names.slice(0, 5);
  const left = new Set(readdirSync(dir));
  for (const n of oldest) assert.equal(left.has(n), false, `${n} is pruned`);
  for (const n of names.slice(5)) assert.equal(left.has(n), true, `${n} stays`);
  assert.equal(names.slice(5).length, 200);
  // everything else stays
  for (const n of ["SA-9-20200101-000000.md", "SA-8-20200101-000000.md", "notes.txt", "SA-7-20200101-000000.md", ...lookalikes]) assert.equal(left.has(n), true, `${n} stays`);
  assert.equal(readFileSync(outside, "utf8"), "keep me\n", "a link is never followed");
  assert.equal(statSync(join(dir, "SA-8-20200101-000000.md")).isDirectory(), true);
  assert.deepEqual(readdirSync(other.dir).sort(), otherBefore, "another project's folder is untouched");

  // the commands: find lists without following links and without recursion, rm gets only exact checked paths
  const finds = execs.filter((e) => e.cmd === "find");
  assert.deepEqual(finds.map((e) => e.args), [[dir, "-maxdepth", "1", "-type", "f", "-links", "1"]]);
  const rms = execs.filter((e) => e.cmd === "rm");
  assert.equal(rms.length, 1);
  assert.deepEqual(rms[0].args.slice(0, 2), ["-f", "--"]);
  assert.deepEqual(rms[0].args.slice(2).sort(), oldest.map((n) => `${dir}/${n}`).sort());
  assert.deepEqual(execs.filter((e) => e.cmd !== "find" && e.cmd !== "rm"), []);

  // a second run has nothing to do and runs no rm
  execs.length = 0;
  assert.equal((await pruneBriefs(host, "sara")).removed, 0);
  assert.equal(execs.filter((e) => e.cmd === "rm").length, 0);
});

test("ga: brief pruning removes in batches of at most 50, each path exact", async () => {
  const { host, execs } = briefHost();
  const { dir, names } = seedBriefs(host, "sara", 305);
  const r = await pruneBriefs(host, "sara");
  assert.equal(r.removed, 105);
  const rms = execs.filter((e) => e.cmd === "rm");
  assert.deepEqual(rms.map((e) => e.args.length - 2), [50, 50, 5]);
  const seen = [];
  for (const e of rms) {
    assert.deepEqual(e.args.slice(0, 2), ["-f", "--"]);
    for (const p of e.args.slice(2)) {
      assert.ok(p.startsWith(`${dir}/`) && names.includes(p.slice(dir.length + 1)), `${p} is a listed brief of this folder`);
      assert.ok(!/[*?\[]/.test(p), "no glob");
      seen.push(p);
    }
  }
  assert.equal(new Set(seen).size, 105);
  assert.equal(readdirSync(dir).length, 200);
  // a bad project id prunes nothing and runs nothing
  execs.length = 0;
  assert.equal((await pruneBriefs(host, "../x")).ok, false);
  assert.deepEqual(execs, []);
});

test("ga: launch prunes after writing a brief, and a prune that fails or never answers does not touch the launch", async () => {
  const project = { id: "sara", name: "Sara", tz: { name: "UTC+04:00", offsetMin: 240 }, tasks: [] };
  const args = { project, taskId: "SA-10", folder: "/Users/owner/Developer/sara-local", briefText: "# SA-10\nRead HANDOFF.md first.\n" };
  const refusing = (extra = {}) => makeNodeHost({ now: () => Date.UTC(2026, 11, 1, 5, 0, 0), run: () => { throw new Error("refused"); }, ...extra });
  const waitFor = async (pred, what) => {
    for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(pred(), what);
  };

  // wiring: the brief is written, then the folder is pruned to 200 (205 + the new one - 6)
  const a = refusing();
  const seeded = seedBriefs(a, "sara", 205);
  const first = await launchClaude(a, args);
  assert.match(first.reason, /refused/);
  assert.ok(first.briefPath);
  await waitFor(() => readdirSync(seeded.dir).length === 200, "the folder holds 200 briefs");
  assert.ok(existsSync(first.briefPath), "the new brief is the newest and stays");

  // a failing find: the launch answers the same, and the log carries a reason code only
  const b = refusing();
  seedBriefs(b, "sara", 205);
  const realExec = b.exec;
  b.exec = (cmd, ...rest) => (cmd === "find" ? Promise.reject(named("FindBroke")) : realExec(cmd, ...rest));
  const logged = [];
  const warn = console.warn;
  console.warn = (...x) => logged.push(x.join(" "));
  let second;
  try {
    second = await launchClaude(b, args);
    await waitFor(() => logged.length > 0, "the failure is logged");
  } finally {
    console.warn = warn;
  }
  assert.equal(second.reason, first.reason);
  assert.match(logged.join("\n"), /FindBroke/);
  assert.ok(!logged.join("\n").includes("secret-message"), "the error's message is not logged");
  assert.ok(!logged.join("\n").includes(briefsRoot(b)), "no path is logged");

  // a find that never answers: the launch is not held
  const c = refusing();
  seedBriefs(c, "sara", 205);
  const realC = c.exec;
  c.exec = (cmd, ...rest) => (cmd === "find" ? new Promise(() => {}) : realC(cmd, ...rest));
  const third = await Promise.race([launchClaude(c, args), new Promise((r) => setTimeout(() => r("held"), 2000))]);
  assert.notEqual(third, "held", "the launch answered");
  assert.equal(third.reason, first.reason);
});

test("ga: brief pruning removes nothing when a name holds a line break", async () => {
  const { host, execs } = briefHost();
  const { dir, names } = seedBriefs(host, "sara", 250);
  // a link named like a brief older than all of them, to a file outside the folder; `find -type f` never lists it, but a
  // regular file whose name is that name, a line break and more makes find print the link's path as a line of its own
  const forged = "SA-5-20200101-000000.md";
  const outside = join(host.appHome(), "outside.md");
  writeFileSync(outside, "keep me\n");
  symlinkSync(outside, join(dir, forged));
  const prune = async () => {
    const logged = [];
    const warn = console.warn;
    console.warn = (...x) => logged.push(x.join(" "));
    try {
      return { r: await pruneBriefs(host, "sara"), logged };
    } finally {
      console.warn = warn;
    }
  };
  const untouched = (what) => {
    assert.ok(lstatSync(join(dir, forged)).isSymbolicLink(), `${what}: the link is still there`);
    assert.equal(readFileSync(outside, "utf8"), "keep me\n", `${what}: and so is its target`);
  };
  for (const odd of [`${forged}\nfoo`, `${forged}\n`]) {
    writeFileSync(join(dir, odd), "x\n");
    execs.length = 0;
    const { r, logged } = await prune();
    assert.deepEqual([r.ok, r.removed, r.reason], [false, 0, "odd-name"], `${JSON.stringify(odd)}: nothing is removed in that run`);
    untouched(JSON.stringify(odd));
    for (const n of names) assert.ok(existsSync(join(dir, n)), `${n} stays`);
    assert.deepEqual(execs.filter((e) => e.cmd === "rm"), [], "no rm ran");
    assert.deepEqual(logged, ["briefs: prune: odd-name"]);
    rmSync(join(dir, odd));
  }
  // once the odd name is gone, the next run prunes as before, and the link is still never listed
  const { r } = await prune();
  assert.deepEqual([r.ok, r.removed], [true, 50]);
  untouched("a normal run");
});

// ---- B1, B2: the store stays readable -------------------------------------------------------------------------------

test("ga: overlay caps drop the oldest closed record, never an open one", () => {
  assert.deepEqual(OVERLAY_CAPS, { decisions: 300, handoffs: 300, defers: 300, detachedBindings: 100, activity: 500 });
  const ov = emptyOverlay("p");
  // the ten oldest decisions and handoffs are still pending: they are open and must stay
  ov.decisions = Array.from({ length: 350 }, (_, i) => ({ id: `d${i}`, ms: 1000 + i, outcome: "answered", delivery: i < 10 ? "pending" : "sent" }));
  ov.handoffs = Array.from({ length: 320 }, (_, i) => ({ id: `h${i}`, ms: 5000 + i, delivery: i < 10 ? "pending" : "written" }));
  ov.defers = Array.from({ length: 330 }, (_, i) => ({ sessionId: `s${i}`, since: i, reason: "later", ms: 9000 + i }));
  ov.bindings = [
    ...Array.from({ length: 3 }, (_, i) => ({ id: `act${i}`, status: "active", firstSeenMs: 1 + i, lastSeenMs: 1 + i })),
    ...Array.from({ length: 130 }, (_, i) => ({ id: `det${i}`, status: "detached", firstSeenMs: 100 + i, lastSeenMs: 100 + i })),
  ];
  ov.activity = Array.from({ length: 530 }, (_, i) => ({ id: `a${i}`, type: "task.transition", ms: 20_000 + i }));
  const before = JSON.stringify(ov);
  const out = migrate(ov);
  assert.equal(JSON.stringify(ov), before, "the input is left alone");

  assert.equal(out.decisions.length, 300);
  assert.deepEqual(out.decisions.slice(0, 10).map((d) => d.id), Array.from({ length: 10 }, (_, i) => `d${i}`), "the open decisions are kept");
  assert.equal(out.decisions.some((d) => d.id === "d10"), false, "the oldest closed one went");
  assert.equal(out.decisions.some((d) => d.id === "d59"), false);
  assert.equal(out.decisions.some((d) => d.id === "d60"), true);
  assert.equal(out.decisions.length - out.decisions.filter((d) => d.delivery === "pending").length, 290);

  assert.equal(out.handoffs.length, 300);
  assert.equal(out.handoffs.filter((h) => h.delivery === "pending").length, 10);
  assert.equal(out.handoffs.some((h) => h.id === "h10"), false);
  assert.equal(out.handoffs.some((h) => h.id === "h30"), true);

  assert.equal(out.defers.length, 300);
  assert.equal(out.defers[0].sessionId, "s30");

  assert.equal(out.bindings.filter((b) => b.status === "detached").length, 100);
  assert.equal(out.bindings.filter((b) => b.status === "active").length, 3, "an active binding is never dropped");
  assert.equal(out.bindings.some((b) => b.id === "det29"), false);
  assert.equal(out.bindings.some((b) => b.id === "det30"), true);

  assert.equal(out.activity.length, 500);
  assert.equal(out.activity[0].id, "a30");

  // all open: nothing is dropped, however many
  const open = emptyOverlay("p");
  open.decisions = Array.from({ length: 350 }, (_, i) => ({ id: `d${i}`, ms: i, delivery: "pending" }));
  assert.equal(migrate(open).decisions.length, 350);
  // idempotent
  assert.deepEqual(migrate(out), out);
});

// The largest records the app writes: a decision with a 7,000-character answer, in non-ASCII text so that characters and
// bytes differ.
const big = (i, pad = "é") => ({
  id: `d${i}`, ms: 1_000_000 + 3 * i, author: "owner", outcome: "answered", delivery: "sent", taskKey: "p:SA-1", items: [{ key: "c0ffee01" }], sessions: [{ address: "t3" }],
  answer: pad.repeat(7000), reason: null, deliveredMs: 1_000_000 + 3 * i,
});

function fullOverlay() {
  const ov = emptyOverlay("p");
  ov.decisions = Array.from({ length: 300 }, (_, i) => big(i));
  ov.handoffs = Array.from({ length: 300 }, (_, i) => ({ ...big(i), id: `h${i}`, ms: 1_000_000 + 3 * i + 1, text: "ü".repeat(2000) }));
  ov.defers = Array.from({ length: 300 }, (_, i) => ({ sessionId: `s${i}`, since: i, reason: "x".repeat(500), ms: 1_000_000 + 3 * i + 2 }));
  ov.bindings = Array.from({ length: 100 }, (_, i) => ({ id: `b${i}`, projectId: "p", taskId: null, machine: "m", address: `t${i}`, labels: { a: "y".repeat(300) }, checkout: "/x", role: "task", firstSeenMs: i, lastSeenMs: i, status: "detached" }));
  ov.activity = Array.from({ length: 500 }, (_, i) => ({ id: `a${i}`, type: "task.transition", what: "delivery", ms: 4_000_000 + i, projectId: "p", taskKey: "p:SA-1", taskId: "SA-1", from: "é".repeat(24), to: "é".repeat(24), source: "handoff" }));
  return ov;
}

test("ga: byte budget keeps every array full of its largest records under 768 KiB", async () => {
  const host = makeNodeHost();
  const store = createStore(host);
  const ov = fullOverlay();
  assert.ok(bytes(JSON.stringify(ov, null, 2)) > 4 * MiB, "the input is far past the read cap");
  let next;
  await assert.doesNotReject(async () => (next = await store.update("p", () => ov)), "the write lands");
  const path = join(host.appHome(), "sara/projects/p.json");
  const size = statSync(path).size;
  assert.ok(size <= 768 * KiB, `${size} bytes is over 768 KiB (786,432)`);
  assert.ok(size > 0);
  assert.ok(size <= MiB, "reads back under the 1 MiB read cap");
  const back = await store.loadOverlay("p"); // the twin's readTextFile rejects past 1 MiB
  assert.equal(back.revision, 1);
  assert.deepEqual(back.decisions.map((d) => d.id), next.decisions.map((d) => d.id));
  // activity is derived, so it goes first; what is kept of the rest is the newest
  assert.equal(back.activity.length, 0, "activity went first");
  assert.ok(back.decisions.length > 0 && back.decisions.length < 300);
  assert.equal(back.decisions.at(-1).id, "d299", "the newest decision is kept");
  assert.ok(back.decisions.length > 10, "the budget drops what it must and no more than needed (target 640 KiB)");
  assert.ok(size >= 500 * KiB, `${size} bytes: the budget did not empty the file (target 640 KiB)`);
  // pretty-printed
  assert.match(readFileSync(path, "utf8"), /\n {2}"schema": 1,/);
});

test("ga: byte budget drops activity before any decision, and only when over 768 KiB", async () => {
  const host = makeNodeHost();
  const store = createStore(host);
  const ov = emptyOverlay("p");
  ov.decisions = Array.from({ length: 36 }, (_, i) => big(i)); // about 515 KB
  ov.activity = Array.from({ length: 500 }, (_, i) => ({ id: `a${i}`, type: "task.observation", what: "status", ms: 4_000_000 + i, projectId: "p", taskKey: "p:SA-1", taskId: "SA-1", from: "a", to: "b", source: "handoff", detail: "y".repeat(600) }));
  const total = bytes(JSON.stringify(ov, null, 2));
  assert.ok(total > 768 * KiB, `the overlay is ${total} bytes: over the budget`);
  await store.update("p", () => ov);
  const back = await store.loadOverlay("p");
  assert.ok(back.activity.length < 500 && back.activity.length > 0, `${back.activity.length} of 500 activity records left: the oldest were dropped, only down to the target`);
  assert.equal(back.activity[0].id, `a${500 - back.activity.length}`, "the oldest activity went");
  assert.equal(back.decisions.length, 36, "no decision was dropped: the activity was enough");
  assert.ok(statSync(join(host.appHome(), "sara/projects/p.json")).size <= 640 * KiB, "down to the 640 KiB target");
  // under the budget nothing is dropped, even above the 640 KiB target
  const host2 = makeNodeHost();
  const ov2 = emptyOverlay("p");
  ov2.decisions = Array.from({ length: 48 }, (_, i) => big(i)); // about 690 KB: between the target and the budget
  ov2.activity = Array.from({ length: 5 }, (_, i) => ({ id: `a${i}`, type: "task.observation", ms: i }));
  const t2 = bytes(JSON.stringify(ov2, null, 2));
  assert.ok(t2 > 640 * KiB && t2 < 768 * KiB, `${t2}`);
  await createStore(host2).update("p", () => ov2);
  const back2 = await createStore(host2).loadOverlay("p");
  assert.equal(back2.decisions.length, 48);
  assert.equal(back2.activity.length, 5);
});

test("ga: an overlay of open records over the budget is refused and the file is unchanged", async () => {
  const host = makeNodeHost();
  const store = createStore(host);
  await store.update("p", (o) => ({ ...o, prefs: { keep: "me" } }));
  const path = join(host.appHome(), "sara/projects/p.json");
  const before = readFileSync(path, "utf8");
  const writes = host.calls.write.length;
  const open = emptyOverlay("p");
  // pending decisions and pending handoffs: each set alone fits the budget, the two together do not, and none may go
  open.decisions = Array.from({ length: 30 }, (_, i) => ({ ...big(i), delivery: "pending" }));
  open.handoffs = Array.from({ length: 30 }, (_, i) => ({ ...big(i), id: `h${i}`, ms: 2_000_000 + i, delivery: "pending" }));
  const alone = (key) => bytes(JSON.stringify({ ...emptyOverlay("p"), [key]: open[key] }, null, 2));
  const together = bytes(JSON.stringify(open, null, 2));
  assert.ok(alone("decisions") < 768 * KiB && alone("handoffs") < 768 * KiB && together > 768 * KiB, `${alone("decisions")} + ${alone("handoffs")} → ${together}`);
  await assert.rejects(store.update("p", () => open), (e) => e.message === "store-full" && e.name === "StoreFull");
  assert.equal(readFileSync(path, "utf8"), before, "nothing was written");
  assert.equal(host.calls.write.length, writes, "no write was even tried");
  // closed records ahead of open ones: the open ones alone fit, so the write goes through. The oldest records of all are
  // open handoffs, and they stay.
  const mixed = emptyOverlay("p");
  mixed.decisions = [...Array.from({ length: 200 }, (_, i) => big(i)), ...Array.from({ length: 5 }, (_, i) => ({ ...big(900 + i), delivery: "pending" }))];
  mixed.handoffs = Array.from({ length: 5 }, (_, i) => ({ ...big(i), id: `h${i}`, ms: i, delivery: "pending" }));
  await store.update("p", () => mixed);
  const back = await store.loadOverlay("p");
  assert.equal(back.decisions.filter((d) => d.delivery === "pending").length, 5);
  assert.deepEqual(back.handoffs.map((h) => h.id), ["h0", "h1", "h2", "h3", "h4"], "the open handoffs stay, though they are the oldest");
  assert.ok(statSync(path).size <= 768 * KiB);
});

// ---- C1: ticks do not pile up ---------------------------------------------------------------------------------------

test("ga: ten ticks behind a held load start at most one more run", async (t) => {
  let ticks = 0;
  const { host, state } = await liveWorkspace({ visible: () => (ticks++, true) });
  // the first load's git call is held until released: a host call that is slow, not lost
  let release;
  const gate = new Promise((r) => (release = r));
  state.held = () => {
    state.held = null;
    return gate;
  };
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = fakeCx();
  ws.ensureStarted(cx);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(ws.model.projects.length, 0, "the first load is held");
  for (let i = 0; i < 10; i++) cx.timers[0].fn(cx);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(ticks, 0, "no tick has started while the load is held");
  release({ code: 128, stdout: "", stderr: "" });
  await cx.settle();
  await new Promise((r) => setTimeout(r, 200));
  await cx.settle();
  // the load, plus the one tick that waited behind it: at most 2 runs, never 10 ticks
  assert.ok(ticks <= 1, `${ticks} ticks ran after the load; at most 1 may wait behind it (bound 2 runs in all)`);
  assert.equal(ticks, 1, "the one waiting tick did run");
});

// ---- C2: the WFC watch is re-armed ----------------------------------------------------------------------------------

const WFC_FIX = join(ROOT, "test/fixtures/wfc");
const FIXTURE_NOW = Date.parse("2026-12-01T06:10:00+04:00");
const wfcRecord = (name, over = {}) => JSON.stringify({ ...JSON.parse(readFileSync(join(WFC_FIX, name), "utf8")), ...over });

// ps as Herdr would run it: a fake exec answering `ps -o pid=,etime=,comm= -p …` with fixed rows.
function hostWithPs(rows, opts = {}) {
  const host = makeNodeHost({ home: "/Users/owner", now: () => FIXTURE_NOW, ...opts });
  const real = host.exec;
  host.exec = (cmd, args, o) => (cmd === "ps" ? Promise.resolve({ code: 0, stdout: rows.map((r) => `${r.pid} ${r.etime} ${r.comm}`).join("\n") + "\n", stderr: "" }) : real(cmd, args, o));
  return host;
}

test("ga: the WFC watch is re-armed after 60 s", async () => {
  const dir = tempDir("sara-wfc-");
  writeFileSync(join(dir, "a.json"), wfcRecord("working.json"));
  const clock = { t: FIXTURE_NOW };
  const host = hostWithPs([{ pid: 48213, etime: "09:00:00", comm: "claude" }, { pid: 51607, etime: "2-03:00:00", comm: "claude" }], { now: () => clock.t });
  // the first watchFolder is lost: it never settles, not even when cancelled. The next one wakes on request.
  const watches = [];
  host.watchFolder = () => {
    const w = { cancelled: 0 };
    w.promise = new Promise((resolve) => (w.wake = () => resolve([dir])));
    w.promise.cancel = () => {
      w.cancelled++;
      if (watches.length > 1) w.wake();
    };
    watches.push(w);
    return w.promise;
  };
  const seen = [];
  const source = createWfcSource(host, { dir });
  try {
    await source.start(() => seen.push(source.sessions().length));
    assert.equal(watches.length, 1);
    assert.equal(source.sessions().length, 1);
    // under a minute: nothing is re-armed
    clock.t += 59_000;
    await source.refresh();
    assert.equal(watches.length, 1, "a watch pending for 59 s stays");
    // over a minute: refresh() cancels it and starts a new one, from its own callback
    clock.t += 2_000;
    await source.refresh();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(watches.length, 2, "61 s on, a second watchFolder has started");
    assert.equal(watches[0].cancelled, 1, "the lost watch was cancelled");
    // a change after that is seen through the new watch
    writeFileSync(join(dir, "b.json"), wfcRecord("waiting-asks.json", { session_id: "b-session", claude_pid: 51607 }));
    watches[1].wake();
    for (let i = 0; i < 100 && source.sessions().length < 2; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(source.sessions().length, 2, "the new watch woke the loop and the change was read");
    // a watch that settles on its own is not re-armed again: the next one is fresh
    const n = watches.length;
    clock.t += 30_000;
    await source.refresh();
    assert.equal(watches.length, n, "a fresh watch is left alone");
  } finally {
    source.stop();
    for (const w of watches) w.wake();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- C3: the flaky "source follows the folder" test: a read in flight when stop() is called ----------------------------

test("wfc: a read in flight when stop is called changes nothing", async () => {
  const dir = tempDir("sara-wfc-");
  writeFileSync(join(dir, "a.json"), wfcRecord("working.json"));
  const host = hostWithPs([{ pid: 48213, etime: "09:00:00", comm: "claude" }, { pid: 51607, etime: "2-03:00:00", comm: "claude" }]);
  let hold = false;
  let releaseLs;
  const realExec = host.exec;
  host.exec = (cmd, args, o) => {
    if (cmd === "ls" && hold) {
      hold = false;
      return new Promise((resolve) => (releaseLs = () => resolve(realExec(cmd, args, o))));
    }
    return realExec(cmd, args, o);
  };
  const watches = [];
  host.watchFolder = () => {
    const w = {};
    w.promise = new Promise((resolve) => (w.wake = () => resolve([dir])));
    w.promise.cancel = () => w.wake();
    watches.push(w);
    return w.promise;
  };
  const source = createWfcSource(host, { dir });
  try {
    await source.start(() => {});
    assert.equal(source.sessions().length, 1);
    // an event starts a second read; its `ls` is in flight when the owner's side calls stop()
    hold = true;
    watches[0].wake();
    for (let i = 0; i < 100 && !releaseLs; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(releaseLs, "the second read is in flight");
    source.stop();
    // a file that lands after stop() must not be read by the read that was already running
    writeFileSync(join(dir, "c.json"), wfcRecord("waiting-asks.json", { session_id: "c-session", claude_pid: 51607 }));
    releaseLs();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(source.sessions().length, 1, "stop() ends the loop: later files are not read");
  } finally {
    source.stop();
    for (const w of watches) w.wake();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- D: sources -----------------------------------------------------------------------------------------------------

function twoCheckouts({ mainText = handoffText("2026-12-01 05:00 +04"), wtText = handoffText("2026-12-01 06:00 +04"), wtName = "wt feature" } = {}) {
  const base = tempDir("sara-src-");
  const dir = join(base, "main repo");
  const wt = join(base, wtName);
  const repo = makeRepo(dir, { files: { "README.md": "x\n", "HANDOFF.md": mainText }, worktrees: [{ path: wt, branch: "feature", files: { "HANDOFF.md": wtText } }] });
  return { base, dir, wt, repo, reg: { id: "r", root: dir, machine: null, label: "r" } };
}

const hostFor = (over = {}) => makeNodeHost({ home: tempDir("sara-home-"), ...over });

test("ga: an unreadable freshest HANDOFF is failed with its reason, never an older file shown as live", async () => {
  const both = twoCheckouts();
  setMtime(join(both.dir, "HANDOFF.md"), 1_900_000_000);
  setMtime(join(both.wt, "HANDOFF.md"), 1_900_000_100); // the worktree's file is the freshest
  const h = hostFor();
  const real = h.readTextFile;
  h.readTextFile = (p, o) => (p.startsWith(both.wt) ? Promise.reject(named("PermissionDenied")) : real(p, o));
  const r = await inspectRepo(h, both.reg);
  assert.deepEqual([r.state, r.error, r.live], ["failed", "PermissionDenied", null]);
  assert.ok(!JSON.stringify(r).includes("secret-message"));
  // the same for a freshest file over 1 MiB (never read)
  const huge = twoCheckouts({ wtText: handoffText("2026-12-01 06:00 +04") + "x".repeat(MiB) });
  setMtime(join(huge.dir, "HANDOFF.md"), 1_900_000_000);
  setMtime(join(huge.wt, "HANDOFF.md"), 1_900_000_100);
  const big2 = await inspectRepo(hostFor(), huge.reg);
  assert.deepEqual([big2.state, big2.error, big2.live], ["failed", "HandoffTooLarge", null]);
  // an unreadable file that is older than the one that reads is not the freshest: the readable one is live
  const older = twoCheckouts();
  setMtime(join(older.dir, "HANDOFF.md"), 1_900_000_000);
  setMtime(join(older.wt, "HANDOFF.md"), 1_900_000_100);
  const h2 = hostFor();
  const real2 = h2.readTextFile;
  h2.readTextFile = (p, o) => (p.startsWith(older.dir) ? Promise.reject(named("PermissionDenied")) : real2(p, o));
  const ok = await inspectRepo(h2, older.reg);
  assert.equal(ok.state, "live");
  assert.equal(ok.live.checkout, older.wt);
});

test("ga: a root that is not the top of its checkout is failed with not-repo-top", async () => {
  const outer = makeRepo(join(tempDir("sara-outer-"), "outer"), { files: { "HANDOFF.md": handoffText("2026-12-01 05:00 +04"), "sub/x.txt": "x\n" } });
  const host = hostFor();
  const sub = { id: "o", root: join(outer.dir, "sub"), machine: null, label: "o" };
  const e = await inspectRepo(host, sub);
  assert.deepEqual([e.state, e.error, e.live], ["failed", "not-repo-top", null]);
  assert.ok(!host.calls.read.some((p) => p.endsWith("HANDOFF.md")), "the outer repo's HANDOFF.md was never read");
  const rev = host.calls.exec.filter((c) => c.cmd === "git" && c.args[0] === "rev-parse");
  assert.deepEqual(rev.map((c) => [c.args, c.cwd]), [[["rev-parse", "--show-prefix"], sub.root]]);
  // the top of the repo passes; so does a linked worktree and a root spelled through a symlink
  const top = await inspectRepo(hostFor(), { id: "o", root: outer.dir, machine: null });
  assert.equal(top.state, "live");
  const two = twoCheckouts();
  assert.equal((await inspectRepo(hostFor(), { id: "w", root: two.wt, machine: null })).state, "live", "a linked worktree is the top of its own checkout");
  const linkDir = tempDir("sara-link-");
  symlinkSync(realpathSync(outer.dir), join(linkDir, "via-link"));
  assert.equal((await inspectRepo(hostFor(), { id: "l", root: join(linkDir, "via-link"), machine: null })).state, "live", "a symlinked root passes: no path comparison");
  // once per root per load, never on a poll
  const h3 = hostFor();
  const project = { id: "p", tz: { offsetMin: 240 }, repos: [{ id: "o", root: outer.dir, machine: null }, { id: "w", root: two.wt, machine: null }], sources: {} };
  await loadProjectSources(h3, project, {});
  const count = (h) => h.calls.exec.filter((c) => c.cmd === "git" && c.args[0] === "rev-parse").length;
  assert.equal(count(h3), 2, "one per root per load");
  await probeSources(h3, project, {});
  await probeSources(h3, project, {});
  assert.equal(count(h3), 2, "a poll does not run it");
});

test("ga: a remote machine's ~ path is bad-root and never expanded with this Mac's home", async () => {
  const host = hostFor();
  const remote = { id: "r", root: "~/Projects/App", machine: "dev", label: "r" };
  const e = await inspectRepo(host, remote);
  assert.deepEqual([e.state, e.error, e.live], ["failed", "bad-root", null]);
  assert.deepEqual(await listCheckouts(host, remote), []);
  await probeSources(host, { id: "p", repos: [remote] }, { pins: { r: "~/x" } });
  assert.deepEqual(host.calls.exec, [], "nothing was run for it");
  assert.ok(!JSON.stringify(host.calls).includes(host.home()), "this Mac's home never reaches a remote path");
  // the model shows the path as written
  const project = { id: "p", name: "P", tz: { name: "UTC+04:00", offsetMin: 240 }, repos: [remote], sources: {} };
  const m = buildModel({ registry: { projects: [project] }, sources: { p: { repos: [e], plans: [] } }, overlays: {}, now: 1, home: "/Users/me" });
  assert.equal(m.projects[0].repos[0].root, "~/Projects/App");
  assert.equal(m.projects[0].source.state, "failed");
  assert.equal(m.projects[0].source.error, "bad-root");
  // a remote absolute path and a local ~ path are unchanged
  const abs = await inspectRepo(hostFor(), { id: "a", root: "/srv/app", machine: "dev" });
  assert.notEqual(abs.error, "bad-root");
  const m2 = buildModel({ registry: { projects: [{ ...project, repos: [{ id: "l", root: "~/Projects/App", machine: null }] }] }, sources: {}, overlays: {}, now: 1, home: "/Users/me" });
  assert.equal(m2.projects[0].repos[0].root, "/Users/me/Projects/App");
});

test("ga: a checkout path with a newline is bad-path, not missing", async () => {
  const bad = twoCheckouts({ wtName: "wt\nfeature" });
  const host = hostFor();
  const e = await inspectRepo(host, bad.reg);
  assert.deepEqual([e.state, e.error, e.live], ["failed", "bad-path", null]);
  // a name with spaces and non-ASCII characters is still fine
  const fine = twoCheckouts({ wtName: "wt dé feature" });
  assert.equal((await inspectRepo(hostFor(), fine.reg)).state, "live");
});

// ---- G: licence notices ---------------------------------------------------------------------------------------------

test("ga: licence notices ship", () => {
  const licence = readFileSync(join(ROOT, "mods/sara/LICENSE-Lucide.txt"), "utf8");
  assert.match(licence, /Lucide/);
  assert.match(licence, /ISC License/);
  assert.match(licence, /Feather|Cole Bemis/);
  // an install of the real tree into a temp home writes it, and the manifest lists it
  const b = tempDir("sara-ga-install-");
  const home = join(b, "home");
  for (const [rel, data] of [["keys.json", "{}\n"], ["settings.json", "{}\n"], ["AGENTS.md", "#\n"], ["layouts/main.json", "{}\n"], ["mods/other/main.js", "export default {};\n"]]) {
    mkdirSync(dirname(join(home, rel)), { recursive: true });
    writeFileSync(join(home, rel), data);
  }
  const out = [];
  const code = installRun(["--home", home], { source: ROOT, log: (l) => out.push(l) });
  assert.equal(code, 0, out.join("\n"));
  // asserted before the installed copy is read, so an install that skips the notice fails here, on an assertion
  const manifest = JSON.parse(readFileSync(join(home, "sara/install-manifest.json"), "utf8"));
  assert.ok(Object.hasOwn(manifest.files, "mods/sara/LICENSE-Lucide.txt"), "the manifest lists the notice");
  assert.ok(existsSync(join(home, "mods/sara/LICENSE-Lucide.txt")), "the install wrote the notice");
  assert.equal(readFileSync(join(home, "mods/sara/LICENSE-Lucide.txt"), "utf8"), licence);
  // Sara ships no font files and no third-party file besides the Lucide icons the notice covers
  const files = [];
  const walk = (d) => {
    for (const n of readdirSync(join(ROOT, d))) {
      const rel = `${d}/${n}`;
      if (statSync(join(ROOT, rel)).isDirectory()) walk(rel);
      else files.push(rel);
    }
  };
  walk("mods/sara");
  const ignored = new Set(spawnSync("git", ["-C", ROOT, "ls-files", "--others", "--ignored", "--exclude-standard", "mods/sara"], { encoding: "utf8" }).stdout.split("\n"));
  const shipped = files.filter((f) => !ignored.has(f));
  assert.deepEqual(shipped.filter((f) => /\.(ttf|otf|woff2?|eot)$/i.test(f)), [], "no font files");
  // sara.png is the owner's own portrait of Sara (the app bar logo), not third-party art
  assert.deepEqual(shipped.filter((f) => !/\.(js|json|svg)$/.test(f)), ["mods/sara/LICENSE-Lucide.txt", "mods/sara/ui/sara.png"], "the licence notice and Sara's portrait are the only other files");
  assert.deepEqual(shipped.filter((f) => f.endsWith(".svg") && !f.startsWith("mods/sara/ui/icons/")), [], "every svg is a Lucide icon under ui/icons");
});
