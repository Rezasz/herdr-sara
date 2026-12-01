import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeNodeHost } from "./helpers/host.mjs";
import { initCx, initDrops, within } from "./helpers/herdr-init.mjs";
import { makeRepo, tempDir } from "./helpers/git-fixture.mjs";
import { inspectRepo, listCheckouts, loadProjectSources, pickLiveHandoff, probeSources, statFiles } from "../mods/sara/adapters/sources.js";
import { FIRST_LOAD_CHECK_MS, FIRST_LOAD_IDLE_MS, STUCK_MS, createWorkspace, getWorkspace, resetWorkspace } from "../mods/sara/adapters/workspace.js";
import { createStore } from "../mods/sara/adapters/store.js";
import { addBinding } from "../mods/sara/core/store-schema.js";
import { CHECK_MODEL, CHECK_SESSIONS } from "../mods/sara/data/check-model.js";
import { parseStamp } from "../mods/sara/core/time.js";

const at = (stamp) => parseStamp(stamp).ms;
const MiB = 1024 * 1024;

// A HANDOFF with front matter `updated:` and one task row; `pad` makes it a given size.
function handoffText(updated, { rows = [["X-1", "One", "done"]], needs = [] } = {}) {
  return [
    "---",
    "status: active",
    `updated: ${updated}`,
    "---",
    "",
    "## Needs you",
    "",
    ...needs,
    "",
    "## Tasks",
    "",
    "Plan (code X) — plan `p.md`.",
    "",
    "| ID | Task | Status | Started | Finished |",
    "|---|---|---|---|---|",
    ...rows.map((r) => `| ${r[0]} | ${r[1]} | ${r[2]} | | |`),
    "",
  ].join("\n");
}

const setMtime = (path, seconds) => utimesSync(path, seconds, seconds);

// A repo whose path holds a space (like "Side Projects") with one extra worktree "wt feature".
function twoCheckouts({ mainText = handoffText("2026-12-01 05:00 +04"), wtText = handoffText("2026-12-01 06:00 +04") } = {}) {
  const base = tempDir("sara-src-");
  const dir = join(base, "main repo");
  const wt = join(base, "wt feature");
  const repo = makeRepo(dir, { files: { "README.md": "x\n", "HANDOFF.md": mainText }, worktrees: [{ path: wt, branch: "feature", files: { "HANDOFF.md": wtText } }] });
  return { base, dir, wt, repo, reg: { id: "r", root: dir, machine: null, label: "r" } };
}

const hostFor = (over = {}) => makeNodeHost({ home: tempDir("sara-home-"), ...over });

test("sources: listCheckouts reads git worktree list -z", async () => {
  const { dir, wt, reg } = twoCheckouts();
  const host = hostFor();
  assert.deepEqual(await listCheckouts(host, reg), [
    { path: dir, branch: "main", isMain: true },
    { path: wt, branch: "feature", isMain: false },
  ]);
  assert.deepEqual(host.calls.exec[0].args, ["worktree", "list", "--porcelain", "-z"]);
  assert.equal(host.calls.exec[0].cwd, dir);
  // not a git repo, a missing folder, an exec that rejects: no checkouts, never a throw
  assert.deepEqual(await listCheckouts(host, { id: "n", root: tempDir(), machine: null }), []);
  assert.deepEqual(await listCheckouts(host, { id: "m", root: join(tempDir(), "gone"), machine: null }), []);
  const broken = hostFor({});
  broken.exec = () => Promise.reject(new Error("spawn failed"));
  assert.deepEqual(await listCheckouts(broken, reg), []);
  // a detached worktree has no branch
  const { repo, dir: d2 } = twoCheckouts();
  repo.git(["worktree", "add", "-q", "--detach", join(d2, "..", "wt detached")]);
  const list = await listCheckouts(hostFor(), { id: "r", root: d2, machine: null });
  assert.equal(list.length, 3);
  assert.equal(list.find((c) => c.path.endsWith("wt detached")).branch, null);
  assert.equal(list.filter((c) => c.isMain).length, 1);
  assert.equal(list[0].isMain, true);
});

test("sources: statFiles gives mtime and size through exec stat", async () => {
  const dir = tempDir();
  const a = join(dir, "a b.md");
  const b = join(dir, "c.md");
  writeFileSync(a, "12345");
  writeFileSync(b, "");
  utimesSync(a, 1_700_000_000.5, 1_700_000_000.5);
  const host = hostFor();
  const m = await statFiles(host, [a, join(dir, "missing.md"), b]);
  assert.deepEqual([...m.keys()].sort(), [a, b].sort(), "a missing file is simply absent");
  assert.deepEqual(m.get(a), { mtimeMs: 1_700_000_000_500, size: 5 });
  assert.equal(m.get(b).size, 0);
  assert.equal(host.calls.exec.filter((c) => c.cmd === "stat").length, 1, "one exec for all paths");
  assert.deepEqual((await statFiles(host, [])).size, 0);
  // a symlink is followed: the target's size, the link's own name
  const link = join(dir, "link.md");
  symlinkSync(a, link);
  assert.deepEqual((await statFiles(host, [link])).get(link).size, 5);
});

test("sources: freshest handoff across worktrees", async () => {
  const { dir, wt, reg } = twoCheckouts();
  const host = hostFor();
  const live = await pickLiveHandoff(host, reg);
  assert.equal(live.checkout, wt, "the worktree HANDOFF says updated 06:00, main says 05:00");
  assert.equal(live.path, join(wt, "HANDOFF.md"));
  assert.equal(live.text, handoffText("2026-12-01 06:00 +04"));
  assert.equal(live.updatedMs, at("2026-12-01 06:00 +04"));
  assert.equal(live.sizeBytes, Buffer.byteLength(live.text));
  assert.ok(live.mtimeMs > 1_000_000_000_000);
  assert.equal(live.pinned, false);

  // not the file with the newest mtime: main is touched last but says it is older
  setMtime(join(dir, "HANDOFF.md"), 2_000_000_000);
  setMtime(join(wt, "HANDOFF.md"), 1_700_000_000);
  assert.equal((await pickLiveHandoff(host, reg)).checkout, wt);

  // a bare stamp uses the project offset, a stamp with an offset keeps it
  const bare = twoCheckouts({ mainText: handoffText("2026-12-01 05:00"), wtText: handoffText("2026-12-01 05:30 +0000") });
  const l2 = await pickLiveHandoff(hostFor(), bare.reg, null, { offsetMin: 240 });
  assert.equal(l2.checkout, bare.wt, "05:30 UTC is later than 05:00 at +04:00 (01:00 UTC)");
  assert.equal(l2.updatedMs, at("2026-12-01 05:30 +00:00"));
  const l3 = await pickLiveHandoff(hostFor(), bare.reg, null, { offsetMin: -300 });
  assert.equal(l3.checkout, bare.dir, "05:00 at -05:00 is 10:00 UTC");

  // a HANDOFF with no updated: loses to one that has it
  const noStamp = twoCheckouts({ mainText: "# no front matter\n", wtText: handoffText("2026-12-01 01:00 +04") });
  assert.equal((await pickLiveHandoff(hostFor(), noStamp.reg)).checkout, noStamp.wt);
});

test("sources: updated tie → newer mtime", async () => {
  const same = handoffText("2026-12-01 05:57 +04");
  const { dir, wt, reg } = twoCheckouts({ mainText: same, wtText: `${same}<!-- worktree copy -->\n` });
  const host = hostFor();
  setMtime(join(dir, "HANDOFF.md"), 1_700_000_000);
  setMtime(join(wt, "HANDOFF.md"), 1_700_000_100);
  const a = await pickLiveHandoff(host, reg);
  assert.equal(a.checkout, wt);
  assert.equal(a.updatedMs, at("2026-12-01 05:57 +04"));
  assert.equal(a.mtimeMs, 1_700_000_100_000);
  // flip the mtimes: the winner flips with them, so the order of the worktree list is not what decided
  setMtime(join(dir, "HANDOFF.md"), 1_700_000_200);
  const b = await pickLiveHandoff(host, reg);
  assert.equal(b.checkout, dir);
  assert.equal(b.mtimeMs, 1_700_000_200_000);
});

test("sources: pinned checkout wins", async () => {
  const { dir, wt, reg } = twoCheckouts();
  const host = hostFor();
  const pinned = await pickLiveHandoff(host, reg, dir);
  assert.equal(pinned.checkout, dir, "main is older but pinned");
  assert.equal(pinned.pinned, true);
  assert.equal(pinned.updatedMs, at("2026-12-01 05:00 +04"));
  // a pin names a worktree too
  const h2 = hostFor();
  assert.equal((await pickLiveHandoff(h2, { ...reg, root: dir }, `${wt}`)).pinned, true);
  // a pin to something that is not a checkout of this repo is ignored
  const stale = await pickLiveHandoff(host, reg, join(dir, "nowhere"));
  assert.equal(stale.checkout, wt);
  assert.equal(stale.pinned, false);
  // a pinned checkout that has no HANDOFF.md is ignored too, rather than showing nothing
  const bare = twoCheckouts();
  bare.repo.git(["worktree", "add", "-q", "-b", "empty", join(bare.base, "empty wt")]);
  rmSync(join(bare.base, "empty wt", "HANDOFF.md"));
  const e = await pickLiveHandoff(hostFor(), bare.reg, join(bare.base, "empty wt"));
  assert.equal(e.pinned, false);
  assert.equal(e.checkout, bare.wt);
});

test("sources: repo states offline, none, failed", async () => {
  const host = hostFor();
  const missing = { id: "m", root: join(tempDir(), "nope"), machine: null };
  assert.deepEqual(await pickLiveHandoff(host, missing), null);
  const m = await inspectRepo(host, missing);
  assert.deepEqual([m.id, m.state, m.error, m.live], ["m", "offline", null, null]);
  const notGit = await inspectRepo(host, { id: "n", root: tempDir(), machine: null });
  assert.equal(notGit.state, "offline");

  const none = makeRepo(join(tempDir(), "plain"), {});
  const n = await inspectRepo(host, { id: "p", root: none.dir, machine: null });
  assert.deepEqual([n.state, n.live], ["none", null], "a git repo with no HANDOFF.md anywhere");
  assert.equal(await pickLiveHandoff(host, { id: "p", root: none.dir, machine: null }), null);

  // exactly 1 MiB reads; one byte more cannot be read by Herdr, so the repo fails with a named error
  const pad = (n) => handoffText("2026-12-01 05:00 +04") + "x".repeat(n - Buffer.byteLength(handoffText("2026-12-01 05:00 +04")));
  const ok = makeRepo(join(tempDir(), "ok"), { files: { "HANDOFF.md": pad(MiB) } });
  const o = await inspectRepo(host, { id: "ok", root: ok.dir, machine: null });
  assert.equal(o.state, "live");
  assert.equal(o.live.sizeBytes, MiB);
  const big = makeRepo(join(tempDir(), "big"), { files: { "HANDOFF.md": pad(MiB + 1) } });
  const reg = { id: "big", root: big.dir, machine: null };
  const f = await inspectRepo(host, reg);
  assert.deepEqual([f.state, f.error, f.live], ["failed", "HandoffTooLarge", null]);
  await assert.rejects(() => pickLiveHandoff(host, reg), (e) => e.name === "HandoffTooLarge");
  assert.ok(!host.calls.read.some((p) => p.startsWith(big.dir)), "an oversized file is not even read");
  // the project loader never throws for it
  const src = await loadProjectSources(host, { id: "pb", tz: { offsetMin: 240 }, repos: [reg], sources: {} }, {});
  assert.equal(src.repos[0].state, "failed");

  // a read that rejects for another reason keeps the error's name, never its message (which holds a path)
  const bad = makeRepo(join(tempDir(), "bad"), { files: { "HANDOFF.md": handoffText("2026-12-01 05:00 +04") } });
  const h = hostFor();
  h.readTextFile = () => Promise.reject(Object.assign(new Error(`secret ${bad.dir}`), { name: "PermissionDenied" }));
  const r = await inspectRepo(h, { id: "bad", root: bad.dir, machine: null });
  assert.deepEqual([r.state, r.error], ["failed", "PermissionDenied"]);
  assert.ok(!JSON.stringify(r).includes("secret"));

  // a pinned checkout that fails does not fall back to another
  const both = twoCheckouts();
  const h2 = hostFor();
  const realRead = h2.readTextFile;
  h2.readTextFile = (p, o) => (p.startsWith(both.dir) ? Promise.reject(new Error("nope")) : realRead(p, o));
  const pinnedFail = await inspectRepo(h2, both.reg, { pin: both.dir });
  assert.equal(pinnedFail.state, "failed");
  const unpinned = await inspectRepo(h2, both.reg, {});
  assert.equal(unpinned.state, "live", "an unpinned repo uses the checkout that reads");
  assert.equal(unpinned.live.checkout, both.wt);
});

test("sources: loadProjectSources expands ~, loads the snapshot and keeps plans empty", async () => {
  const home = tempDir("sara-home-");
  const repoDir = join(home, "Projects", "App");
  makeRepo(repoDir, { files: { "HANDOFF.md": handoffText("2026-12-01 05:00 +04") } });
  const appHome = tempDir("sara-apphome-");
  mkdirSync(join(appHome, "sara", "snapshots"), { recursive: true });
  writeFileSync(join(appHome, "sara", "snapshots", "snap.json"), JSON.stringify({ schema: "sara.snapshot/1", tasks: [] }));
  writeFileSync(join(appHome, "sara", "snapshots", "broken.json"), "{ not json");
  const host = makeNodeHost({ home, appHome });
  const project = (snapshot) => ({
    id: "app",
    name: "App",
    tz: { name: "UTC+04:00", offsetMin: 240 },
    repos: [{ id: "app", root: "~/Projects/App", machine: null, label: "app" }],
    sources: { handoff: true, snapshot },
  });
  const s = await loadProjectSources(host, project("snap.json"), {});
  assert.equal(s.repos.length, 1);
  assert.equal(s.repos[0].id, "app");
  assert.equal(s.repos[0].state, "live");
  assert.equal(s.repos[0].live.path, join(repoDir, "HANDOFF.md"));
  assert.deepEqual(s.plans, []);
  assert.deepEqual(s.snapshotJson, { schema: "sara.snapshot/1", tasks: [] });
  assert.equal(typeof s.signature, "string");
  // no snapshot configured, a file that is not there, a file that is not JSON, a name that climbs out of the folder
  // `a/b.json` exists and is valid, so only the name check keeps it from being read (a missing file also gives null)
  mkdirSync(join(appHome, "sara", "snapshots", "a"), { recursive: true });
  writeFileSync(join(appHome, "sara", "snapshots", "a", "b.json"), JSON.stringify({ schema: "sara.snapshot/1", tasks: ["nested"] }));
  for (const name of [null, undefined, "missing.json", "broken.json", "../registry.json", "a/b.json", ""]) {
    assert.equal((await loadProjectSources(host, project(name), {})).snapshotJson, null, String(name));
  }
  assert.ok(!host.calls.read.some((p) => p.includes("..")), "no read climbs out of the snapshot folder");
  assert.ok(!host.calls.read.some((p) => p.endsWith("a/b.json")), "a name with a slash is never read, although the file is there");
  // a project with no repos and no sources block
  const e = await loadProjectSources(host, { id: "e", tz: { offsetMin: 0 }, repos: [] }, undefined);
  assert.deepEqual([e.repos, e.plans, e.snapshotJson], [[], [], null]);
  // a pin comes from prefs.pins by repo id
  const pinned = await loadProjectSources(host, project(null), { pins: { app: repoDir } });
  assert.equal(pinned.repos[0].live.pinned, true);
});

test("sources: probe signature follows files, worktrees and pins", async () => {
  const { dir, wt, reg, repo, base } = twoCheckouts();
  const host = hostFor();
  const project = { id: "p", tz: { offsetMin: 240 }, repos: [reg], sources: {} };
  const loaded = await loadProjectSources(host, project, {});
  const sig = await probeSources(host, project, {});
  assert.equal(sig, loaded.signature, "the probe and the loader describe the same state the same way");
  assert.equal(await probeSources(host, project, {}), sig, "stable while nothing changes");
  const reads = host.calls.read.length;
  await probeSources(host, project, {});
  assert.equal(host.calls.read.length, reads, "a probe stats and lists, it never reads a file");

  setMtime(join(wt, "HANDOFF.md"), 1_800_000_000);
  const afterTouch = await probeSources(host, project, {});
  assert.notEqual(afterTouch, sig, "a changed mtime");
  writeFileSync(join(dir, "HANDOFF.md"), handoffText("2026-12-01 07:00 +04") + "more\n");
  setMtime(join(dir, "HANDOFF.md"), 1_800_000_000);
  assert.notEqual(await probeSources(host, project, {}), afterTouch, "a changed size");
  const beforeNew = await probeSources(host, project, {});
  repo.git(["worktree", "add", "-q", "-b", "third", join(base, "third")]);
  assert.notEqual(await probeSources(host, project, {}), beforeNew, "a new worktree");
  assert.notEqual(await probeSources(host, project, { pins: { r: dir } }), await probeSources(host, project, {}), "a pin");
  const gone = { ...project, repos: [{ id: "r", root: join(base, "gone"), machine: null }] };
  assert.ok((await probeSources(host, gone, {})).length > 0, "an offline repo has a signature too");
});

// ---- workspace -------------------------------------------------------------------------------------------------

// A fake cx: timer.every records the callback, spawn runs the task and remembers its promise.
function fakeCx() {
  const cx = {
    timers: [],
    tasks: [],
    notified: 0,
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

async function liveWorkspace({ visible = true, snapshot = null, handoff = handoffText("2026-12-01 05:00 +04", { needs: ["- [ ] 2026-12-01 · Pick one for X-1 (recommend: A)"] }) } = {}) {
  const home = tempDir("sara-home-");
  const appHome = tempDir("sara-apphome-");
  mkdirSync(join(home, "Library", "Application Support", "WidgetForClaude", "sessions"), { recursive: true });
  const dir = join(home, "Projects", "App");
  makeRepo(dir, { files: { "HANDOFF.md": handoff } });
  const state = { now: Date.UTC(2026, 11, 1, 6, 0, 0), visible, shared: [] };
  const host = makeNodeHost({ home, appHome, now: () => state.now, visible: () => state.visible });
  host.setShared = (k, v) => state.shared.push([k, v]);
  const store = createStore(host);
  await store.updateRegistry(() => ({
    schema: 1,
    projects: [{ id: "app", name: "App", tz: { name: "UTC+04:00", offsetMin: 240 }, workspaceFolder: null, repos: [{ id: "app", root: "~/Projects/App", machine: null, label: "app" }], sources: { handoff: true, snapshot }, sensitive: [] }],
  }));
  return { host, state, dir, home, appHome, store };
}

test("workspace: under check it serves the check model and does no io", async () => {
  const host = makeNodeHost({ checking: true });
  resetWorkspace();
  const ws = getWorkspace(host);
  assert.equal(getWorkspace(host), ws, "one singleton");
  assert.equal(ws.model, CHECK_MODEL);
  assert.equal(ws.sessions(), CHECK_SESSIONS);
  assert.equal(ws.store, null);
  assert.equal(ws.wfc, null);
  assert.equal(ws.queue().counts.total, 2);
  assert.equal(ws.snapshot("check"), null);
  const cx = fakeCx();
  ws.ensureStarted(cx);
  await ws.refresh();
  await cx.settle();
  assert.equal(cx.timers.length, 0, "no timers under check");
  // Every kind of call the twin records (exec, hc, run, reads, writes, setShared, …) stays at zero.
  for (const [kind, list] of Object.entries(host.calls)) assert.equal(list.length, 0, `no ${kind} under check`);
  // a null host (SA-1's first shell passes one) is also the check workspace
  resetWorkspace();
  assert.equal(getWorkspace(null).model, CHECK_MODEL);
  resetWorkspace();
});

test("workspace: nothing happens at import or on construction", async () => {
  const { host } = await liveWorkspace();
  const before = host.calls.exec.length + host.calls.read.length;
  const ws = createWorkspace(host);
  assert.equal(host.calls.exec.length + host.calls.read.length, before, "constructing the workspace does no io");
  assert.deepEqual(ws.model.projects, []);
  assert.equal(ws.rev, 0);
  assert.deepEqual(ws.sessions(), []);
  assert.deepEqual(ws.queue().counts, { total: 0, decisions: 0, sessions: 0 });
  assert.equal(ws.snapshot("app"), null);
  assert.ok(ws.store && typeof ws.store.update === "function");
  assert.ok(ws.wfc && typeof ws.wfc.refresh === "function");
});

test("workspace: refresh builds the model, bumps rev and sara.rev", async () => {
  const { host, state, dir } = await liveWorkspace();
  const ws = createWorkspace(host);
  await ws.refresh();
  assert.equal(ws.rev, 1);
  assert.deepEqual(state.shared, [["sara.rev", 1]]);
  const p = ws.model.projects[0];
  assert.equal(p.id, "app");
  assert.equal(p.source.state, "live");
  assert.equal(p.repos[0].root, dir, "~ expanded with the host's home");
  assert.deepEqual(p.tasks.map((t) => t.key), ["app:X-1"]);
  assert.equal(ws.model.builtAt, state.now);
  // the queue reads the model's needs; sessions() is empty until SA-8
  const q = ws.queue();
  assert.equal(q.counts.total, 1);
  assert.equal(q.rows[0].taskKey, "app:X-1");
  // refresh(projectId) and refresh() again bump once each; a project id that does not exist is harmless
  await ws.refresh("app");
  assert.equal(ws.rev, 2);
  await ws.refresh("nope");
  assert.equal(ws.rev, 3);
  assert.deepEqual(state.shared.map((x) => x[1]), [1, 2, 3]);
});

test("workspace: a host without setShared still counts rev", async () => {
  const { host } = await liveWorkspace();
  delete host.setShared;
  const ws = createWorkspace(host);
  await ws.refresh();
  assert.equal(ws.rev, 1);
});

test("workspace: the poll rebuilds only when a HANDOFF changed, and only while visible", async (t) => {
  const { host, state, dir } = await liveWorkspace();
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop()); // the WFC folder watch would keep the test process alive
  const cx = fakeCx();
  ws.ensureStarted(cx);
  await cx.settle();
  assert.deepEqual(cx.timers.map((x) => x.ms), [15_000, FIRST_LOAD_CHECK_MS], "the poll, then the first-load check");
  assert.equal(ws.rev, 1, "the first load");
  assert.ok(cx.notified >= 1);
  assert.equal(ws.model.projects[0].tasks.length, 1);

  // nothing changed: the tick re-checks, rebuilds nothing
  state.now += 15_000;
  await cx.fire();
  assert.equal(ws.rev, 1);

  // the file changes: the next tick rebuilds and bumps
  writeFileSync(join(dir, "HANDOFF.md"), handoffText("2026-12-01 05:30 +04", { rows: [["X-1", "One", "done"], ["X-2", "Two", "active"]] }));
  setMtime(join(dir, "HANDOFF.md"), 1_900_000_000);
  state.now += 15_000;
  await cx.fire();
  assert.equal(ws.rev, 2);
  assert.deepEqual(ws.model.projects[0].tasks.map((t) => t.id), ["X-1", "X-2"]);
  assert.deepEqual(state.shared.at(-1), ["sara.rev", 2]);

  // hidden window: the tick does no io at all, even though the file changed again
  state.visible = false;
  writeFileSync(join(dir, "HANDOFF.md"), handoffText("2026-12-01 06:00 +04", { rows: [["X-1", "One", "done"]] }));
  setMtime(join(dir, "HANDOFF.md"), 1_900_000_100);
  const execs = host.calls.exec.length;
  state.now += 15_000;
  await cx.fire();
  assert.equal(host.calls.exec.length, execs);
  assert.equal(ws.rev, 2);
  // visible again: caught up
  state.visible = true;
  state.now += 15_000;
  await cx.fire();
  assert.equal(ws.rev, 3);
  assert.deepEqual(ws.model.projects[0].tasks.map((t) => t.id), ["X-1"]);

  // two header copies each start a timer; ticks closer than the poll period are coalesced
  const cx2 = fakeCx();
  ws.ensureStarted(cx2);
  await cx2.settle();
  assert.equal(ws.rev, 3, "a second header copy does not reload an already loaded workspace");
  writeFileSync(join(dir, "HANDOFF.md"), handoffText("2026-12-01 06:30 +04"));
  setMtime(join(dir, "HANDOFF.md"), 1_900_000_200);
  state.now += 15_000;
  // the repo checks only: `git worktree list` and the stat of the HANDOFF files (the lanes' own stat calls are not these)
  const probeExecs = () => host.calls.exec.filter((c) => (c.cmd === "git" && c.args[0] === "worktree") || (c.cmd === "stat" && c.args.at(-1).endsWith("/HANDOFF.md"))).length;
  const afterOne = probeExecs();
  await Promise.all([cx.fire(), cx2.fire()]);
  assert.equal(ws.rev, 4, "one rebuild for the change, not two");
  const forTwoTicks = probeExecs() - afterOne;
  // that pair stops at the queue bound (the second fire finds the first tick still waiting) before the half-period guard
  // is reached; fired one after the other with the clock unchanged, the second tick meets the guard alone
  await cx.fire();
  const n = probeExecs();
  await cx2.fire();
  assert.equal(probeExecs(), n, "a tick within half a period runs no git or stat");
  // the same change seen by one header copy alone: the coalesced second tick adds no git or stat run
  writeFileSync(join(dir, "HANDOFF.md"), handoffText("2026-12-01 07:00 +04"));
  setMtime(join(dir, "HANDOFF.md"), 1_900_000_300);
  state.now += 15_000;
  const beforeOne = probeExecs();
  await cx.fire();
  assert.equal(ws.rev, 5);
  assert.equal(forTwoTicks, probeExecs() - beforeOne, "the second tick of the pair ran no git or stat");
});

test("workspace: the first load settles although Herdr drops host calls queued during init", async (t) => {
  const { host } = await liveWorkspace();
  const d = initDrops(host);
  const ws = createWorkspace(d.host);
  t.after(() => ws.wfc.stop());
  const cx = initCx();
  await d.init(() => ws.ensureStarted(cx));
  const settled = await within(5000, ...cx.tasks);
  assert.deepEqual(d.held, [], "every host call starts directly in init or after another one settled");
  assert.equal(settled, true, "the first-load task finished");
  assert.equal(ws.model.projects.length, 1);
  assert.equal(ws.rev, 1);
  assert.ok(cx.notified >= 1);
});

test("workspace: a load that never settles stops blocking the poll after a minute", async (t) => {
  const { host, state } = await liveWorkspace();
  const read = host.readTextFile;
  let registryReads = 0;
  host.readTextFile = (path, ...rest) => {
    if (path.endsWith("/registry.json") && registryReads++ === 0) return new Promise(() => {});
    return read(path, ...rest);
  };
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = initCx();
  ws.ensureStarted(cx);
  assert.equal(await within(200, cx.tasks[0]), false, "the first load hangs");
  state.now += 30_000;
  cx.timers[0].fn(cx);
  assert.equal(await within(200, cx.tasks.at(-1)), false, "half a minute on, the tick still waits behind it");
  assert.equal(ws.model.projects.length, 0);
  state.now += 30_001;
  cx.timers[0].fn(cx);
  assert.equal(await within(5000, cx.tasks.at(-1)), true, "over a minute: the stuck load is abandoned and the tick runs");
  assert.equal(ws.model.projects.length, 1);
  assert.equal(ws.lastError, null);
});

// Measured live at O-3 (docs/herdr-runtime-notes.md, "O-3 live gate"): right after a layout switch, a reload or
// another copy's init can drop a host call the first load has in flight. Until the first load lands, a load that has
// heard back from no host call for FIRST_LOAD_IDLE_MS is abandoned and started again from a timer callback.
test("workspace: a first load whose host call is lost is retried within seconds", async (t) => {
  const { host, state } = await liveWorkspace();
  const read = host.readTextFile;
  let handoffReads = 0;
  host.readTextFile = (path, ...rest) => {
    // the first HANDOFF read is lost mid-load, as the live one was (after the registry and the overlay settled)
    if (path.endsWith("/HANDOFF.md") && handoffReads++ === 0) return new Promise(() => {});
    return read(path, ...rest);
  };
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = initCx();
  ws.ensureStarted(cx);
  assert.equal(cx.timers[0].ms, 15_000, "the poll is still the first timer");
  const check = cx.timers.find((x) => x.ms === FIRST_LOAD_CHECK_MS);
  assert.ok(check, "a first-load check runs every 2 s");
  assert.equal(await within(300, cx.tasks[0]), false, "the first load hangs on the lost read");
  assert.equal(handoffReads, 1);
  state.now += FIRST_LOAD_IDLE_MS;
  check.fn(cx);
  assert.equal(cx.tasks.length, 1, "exactly the idle bound: nothing new starts");
  state.now += 1;
  check.fn(cx);
  assert.equal(cx.tasks.length, 2, "past it, a new load starts");
  assert.equal(await within(5000, cx.tasks[1]), true, "and finishes");
  assert.equal(handoffReads, 2, "the HANDOFF was read again");
  assert.equal(ws.model.projects.length, 1);
  assert.equal(ws.lastError, null);
  state.now += 60 * FIRST_LOAD_IDLE_MS;
  check.fn(cx);
  assert.equal(cx.tasks.length, 2, "once loaded, the check does nothing");
});

test("workspace: a slow first load that keeps hearing back is not abandoned", async (t) => {
  const { host, state } = await liveWorkspace();
  const read = host.readTextFile;
  const held = {};
  let registryReads = 0;
  host.readTextFile = (path, ...rest) => {
    const hold = (name) =>
      new Promise((resolve, reject) => {
        held[name] = () => read(path, ...rest).then(resolve, reject);
      });
    if (path.endsWith("/registry.json") && registryReads++ === 0) return hold("registry");
    if (path.endsWith("/projects/app.json") && !held.overlay) return hold("overlay");
    return read(path, ...rest);
  };
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = initCx();
  ws.ensureStarted(cx);
  const check = cx.timers.find((x) => x.ms === FIRST_LOAD_CHECK_MS);
  assert.ok(check, "a first-load check runs every 2 s");
  state.now += FIRST_LOAD_IDLE_MS - 1_000;
  check.fn(cx);
  held.registry(); // the registry read settles 5 s in: the load heard back
  for (let i = 0; i < 50 && !held.overlay; i++) await new Promise((r) => setImmediate(r));
  assert.ok(held.overlay, "the load went on to the overlay read");
  state.now += FIRST_LOAD_IDLE_MS - 1_000; // 10 s since the start, 5 s since it last heard back
  check.fn(cx);
  assert.equal(cx.tasks.length, 1, "a load that heard back within the bound is kept");
  held.overlay();
  assert.equal(await within(5000, cx.tasks[0]), true, "the one load finishes");
  assert.equal(registryReads, 1, "no second load was started");
  assert.equal(ws.model.projects.length, 1);
});

// Waits (5 ms steps, 5 s at most) until `pred()` holds, for the real git and file reads of a load. → pred()
async function until(pred, ms = 5000) {
  for (let t = 0; t < ms && !pred(); t += 5) await new Promise((r) => setTimeout(r, 5));
  return pred();
}

// O-3 fix review B1: a run given up as lost whose call settles after all must not write over newer state.
test("workspace: a first load abandoned as lost writes nothing when its call settles late", async (t) => {
  const { host, state, store } = await liveWorkspace();
  const read = host.readTextFile;
  let release = null;
  let handoffReads = 0;
  let pending = 0; // host calls not settled yet, so the test can wait for the abandoned load to run to its end
  const track = (p) => {
    pending++;
    p.then(() => pending--, () => pending--);
    return p;
  };
  host.readTextFile = (path, ...rest) => {
    // the first HANDOFF read is slow, not lost: it settles when the test lets it
    if (path.endsWith("/HANDOFF.md") && handoffReads++ === 0) {
      return track(
        new Promise((resolve, reject) => {
          release = () => read(path, ...rest).then(resolve, reject);
        }),
      );
    }
    return track(read(path, ...rest));
  };
  const exec = host.exec;
  host.exec = (...a) => track(exec(...a));
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = initCx();
  ws.ensureStarted(cx);
  const check = cx.timers.find((x) => x.ms === FIRST_LOAD_CHECK_MS);
  assert.ok(check, "a first-load check runs every 2 s");
  assert.ok(await until(() => release !== null), "the first load waits on its slow HANDOFF read");
  state.now += FIRST_LOAD_IDLE_MS + 1;
  check.fn(cx);
  assert.equal(cx.tasks.length, 2, "the slow load is taken for lost and a new one starts");
  assert.equal(await within(5000, cx.tasks[1]), true, "the new load lands");
  // a dialog adds a binding and refreshes, as ops.js does
  await store.update("app", (ov) => addBinding(ov, { id: "b1", sessionId: "s1", taskId: "X-1", since: state.now }));
  await ws.refresh("app");
  assert.equal(ws.bindings().length, 1, "the refresh read the new binding");
  const rev = ws.rev;
  await release(); // the abandoned load's read settles after all
  // it runs on to its end: no host call pending for 20 rounds in a row (2,000 rounds at most)
  for (let quiet = 0, i = 0; quiet < 20 && i < 2000; i++) {
    await new Promise((r) => setImmediate(r));
    quiet = pending === 0 ? quiet + 1 : 0;
  }
  assert.equal(pending, 0, "the abandoned load ran to its end");
  assert.equal(ws.bindings().length, 1, "the late answer did not bring the old overlay back");
  assert.equal(ws.rev, rev, "and bumped nothing");
});

// O-3 fix review B2: progress is any host call settling, not one project step. The test repo's sources step makes
// three calls (git worktree list, stat, the HANDOFF read); here each takes 4 s, so the step takes 12 s.
test("workspace: a first load whose sources step outlasts the bound while its calls keep settling is kept", async (t) => {
  const { host, state } = await liveWorkspace();
  let check = null;
  let cx = null;
  let slowCalls = 0;
  let registryReads = 0;
  // the check runs as each call settles, before the load hears of it
  const slow = (f) => (...a) =>
    f(...a).then((v) => {
      slowCalls++;
      state.now += 4_000;
      check?.fn(cx);
      return v;
    });
  const exec = host.exec;
  const slowExec = slow(exec);
  host.exec = (cmd, ...rest) => (cmd === "git" || cmd === "stat" ? slowExec(cmd, ...rest) : exec(cmd, ...rest));
  const read = host.readTextFile;
  const slowRead = slow(read);
  host.readTextFile = (path, ...rest) => {
    if (path.endsWith("/registry.json")) registryReads++;
    return path.endsWith("/HANDOFF.md") ? slowRead(path, ...rest) : read(path, ...rest);
  };
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  cx = initCx();
  ws.ensureStarted(cx);
  check = cx.timers.find((x) => x.ms === FIRST_LOAD_CHECK_MS);
  assert.ok(check, "a first-load check runs every 2 s");
  assert.equal(await within(5000, cx.tasks[0]), true, "the one load finishes");
  assert.ok(slowCalls >= 3, `the sources step made ${slowCalls} slow calls of 4 s each`);
  assert.equal(cx.tasks.length, 1, "no load was started again");
  assert.equal(registryReads, 1, "the registry was read once");
  assert.equal(ws.model.projects.length, 1);
});

test("workspace: each restart of a lost first load doubles the bound, up to STUCK_MS", async (t) => {
  const { host, state } = await liveWorkspace();
  const read = host.readTextFile;
  let handoffReads = 0;
  host.readTextFile = (path, ...rest) => {
    if (path.endsWith("/HANDOFF.md")) {
      handoffReads++;
      return new Promise(() => {}); // every HANDOFF read is lost
    }
    return read(path, ...rest);
  };
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = initCx();
  ws.ensureStarted(cx);
  const check = cx.timers.find((x) => x.ms === FIRST_LOAD_CHECK_MS);
  assert.ok(check, "a first-load check runs every 2 s");
  const waits = [];
  for (let load = 1; load <= 6; load++) {
    assert.ok(await until(() => handoffReads === load), `load ${load} reached its HANDOFF read`);
    const before = cx.tasks.length;
    let waited = 0;
    while (cx.tasks.length === before && waited <= 2 * STUCK_MS) {
      state.now += 1_000;
      waited += 1_000;
      check.fn(cx);
    }
    waits.push(waited);
  }
  // each restart comes on the first whole second past the bound: 6 s, then doubled, capped at STUCK_MS
  assert.deepEqual(waits, [7_000, 13_000, 25_000, 49_000, STUCK_MS + 1_000, STUCK_MS + 1_000]);
});

// O-3 fix review R2: when a load given up as lost settles late, only its own bookkeeping is cleared; the next load,
// lost in turn, is still the one the check watches.
test("workspace: a lost load that settles late does not hide the next lost load from the check", async (t) => {
  const { host, state } = await liveWorkspace();
  const read = host.readTextFile;
  let release = null;
  let handoffReads = 0;
  let pending = 0; // calls that will settle; the second HANDOFF read never does and is not counted
  const track = (p) => {
    pending++;
    p.then(() => pending--, () => pending--);
    return p;
  };
  host.readTextFile = (path, ...rest) => {
    if (path.endsWith("/HANDOFF.md")) {
      const n = handoffReads++;
      if (n === 0) {
        return track(
          new Promise((resolve, reject) => {
            release = () => read(path, ...rest).then(resolve, reject);
          }),
        );
      }
      if (n === 1) return new Promise(() => {}); // the second load is lost for good
    }
    return track(read(path, ...rest));
  };
  const exec = host.exec;
  host.exec = (...a) => track(exec(...a));
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = initCx();
  ws.ensureStarted(cx);
  const check = cx.timers.find((x) => x.ms === FIRST_LOAD_CHECK_MS);
  assert.ok(check, "a first-load check runs every 2 s");
  assert.ok(await until(() => release !== null), "the first load waits on its slow HANDOFF read");
  state.now += FIRST_LOAD_IDLE_MS + 1;
  check.fn(cx);
  assert.equal(cx.tasks.length, 2, "the first load is given up and a second starts");
  assert.ok(await until(() => handoffReads === 2), "the second load hangs on its lost read");
  await release(); // the first load's read settles after all, and it runs to its end
  for (let quiet = 0, i = 0; quiet < 20 && i < 2000; i++) {
    await new Promise((r) => setImmediate(r));
    quiet = pending === 0 ? quiet + 1 : 0;
  }
  assert.equal(pending, 0, "the first load ran to its end");
  state.now += 2 * FIRST_LOAD_IDLE_MS + 1; // the bound doubled to 12 s
  check.fn(cx);
  assert.equal(cx.tasks.length, 3, "the check still sees the second load, and starts a third");
  assert.equal(await within(5000, cx.tasks[2]), true, "which lands");
  assert.equal(ws.model.projects.length, 1);
});

test("workspace: the first-load check stops once the first load lands", async (t) => {
  const { host } = await liveWorkspace();
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = initCx();
  const handles = [];
  const every = cx.timer.every;
  cx.timer.every = (ms, fn) => {
    every(ms, fn);
    const handle = { ms, cancelled: 0, cancel: () => handle.cancelled++ };
    handles.push(handle);
    return handle;
  };
  ws.ensureStarted(cx);
  const check = cx.timers.find((x) => x.ms === FIRST_LOAD_CHECK_MS);
  assert.ok(check, "a first-load check runs every 2 s");
  assert.equal(await within(5000, cx.tasks[0]), true, "the first load lands");
  check.fn(cx);
  assert.deepEqual(handles.map((h) => [h.ms, h.cancelled]), [[15_000, 0], [FIRST_LOAD_CHECK_MS, 1]], "the check cancels itself; the poll runs on");
});

// O-3 fix review M4: the poll's unstick gives the stuck load up; the check must not then take that load for the tick
// that unstick started, and abandon the tick.
test("workspace: a load the poll gave up on is not mistaken for the run in flight", async (t) => {
  const { host, state } = await liveWorkspace();
  const read = host.readTextFile;
  let handoffReads = 0;
  host.readTextFile = (path, ...rest) => {
    if (path.endsWith("/HANDOFF.md") && handoffReads++ === 0) return new Promise(() => {}); // the first is lost
    return read(path, ...rest);
  };
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = initCx();
  ws.ensureStarted(cx);
  const poll = cx.timers[0];
  const check = cx.timers.find((x) => x.ms === FIRST_LOAD_CHECK_MS);
  assert.ok(check, "a first-load check runs every 2 s");
  assert.ok(await until(() => handoffReads === 1), "the first load hangs on the lost read");
  let letRefresh = null;
  ws.wfc.refresh = () => new Promise((r) => (letRefresh = r)); // the tick's WFC re-read takes a while
  state.now += STUCK_MS + 1;
  poll.fn(cx); // over a minute: the poll gives the stuck load up and starts a tick
  assert.equal(cx.tasks.length, 2);
  assert.ok(await until(() => letRefresh !== null), "the tick is under way");
  check.fn(cx);
  assert.equal(cx.tasks.length, 2, "the check started no other load");
  letRefresh();
  assert.equal(await within(5000, cx.tasks[1]), true, "the tick was not abandoned, and loads");
  assert.equal(ws.model.projects.length, 1);
  assert.equal(handoffReads, 2);
});

// O-3 fix review M3: the check queues the new load before it gives the lost one up, so a spawn that throws leaves
// everything as it was and the next check tries again.
test("workspace: if starting the new load throws, the check gives nothing up and tries again", async (t) => {
  const { host, state } = await liveWorkspace();
  const read = host.readTextFile;
  let handoffReads = 0;
  host.readTextFile = (path, ...rest) => {
    if (path.endsWith("/HANDOFF.md") && handoffReads++ === 0) return new Promise(() => {}); // the first is lost
    return read(path, ...rest);
  };
  const ws = createWorkspace(host);
  t.after(() => ws.wfc.stop());
  const cx = initCx();
  ws.ensureStarted(cx);
  const check = cx.timers.find((x) => x.ms === FIRST_LOAD_CHECK_MS);
  assert.ok(check, "a first-load check runs every 2 s");
  assert.ok(await until(() => handoffReads === 1), "the first load hangs on the lost read");
  const spawn = cx.spawn;
  let fail = true;
  cx.spawn = (fn) => {
    if (fail) {
      fail = false;
      throw new Error("spawn failed");
    }
    return spawn(fn);
  };
  state.now += FIRST_LOAD_IDLE_MS + 1;
  assert.throws(() => check.fn(cx), /spawn failed/);
  check.fn(cx);
  assert.equal(cx.tasks.length, 2, "the next check started the new load");
  assert.equal(await within(5000, cx.tasks[1]), true, "and it lands");
  assert.equal(ws.model.projects.length, 1);
});

test("workspace: refresh keeps the old model and names the error when the store is unreadable", async () => {
  const { host, appHome } = await liveWorkspace();
  const ws = createWorkspace(host);
  await ws.refresh();
  assert.equal(ws.lastError, null);
  const before = ws.model;
  writeFileSync(join(appHome, "sara", "registry.json"), "{ not json");
  await ws.refresh();
  assert.equal(ws.model, before, "the last good model stays");
  assert.equal(ws.rev, 1);
  assert.equal(typeof ws.lastError, "string");
  assert.ok(!ws.lastError.includes(appHome), "the error is a name, not a message with paths");
});

test("workspace: snapshot(projectId) returns the parsed snapshot JSON", async () => {
  const { host, appHome } = await liveWorkspace({ snapshot: "snap.json" });
  mkdirSync(join(appHome, "sara", "snapshots"), { recursive: true });
  writeFileSync(join(appHome, "sara", "snapshots", "snap.json"), JSON.stringify({ schema: "sara.snapshot/1", tasks: [{ id: "X-1" }] }));
  const ws = createWorkspace(host);
  await ws.refresh();
  assert.deepEqual(ws.snapshot("app"), { schema: "sara.snapshot/1", tasks: [{ id: "X-1" }] });
  assert.equal(ws.snapshot("other"), null);
  assert.equal(ws.model.projects[0].hasSnapshot, true);
});
