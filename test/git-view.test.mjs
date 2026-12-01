// roles/git.js, roles/git/*, roles/inspector/commits.js and roles/overview/commits.js laid out against GPUI stand-ins
// (every builder call recorded; `when` runs its body) over real temp repos and the real git service. Real pixels need
// the live window; see the SA-21 report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { linkSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

// A chainable node that records every call as [method, args]; `when(cond, fn)` runs `fn` on the node when `cond` holds.
function node(calls = []) {
  const self = new Proxy(() => {}, {
    get: (_t, k) => {
      if (k === "__calls") return calls;
      if (typeof k === "symbol" || k === "then") return undefined; // an element is never a thenable (await would hang)
      if (k === "when") return (cond, fn) => (cond && fn(self), self);
      return (...a) => (calls.push([k, a]), self);
    },
    apply: (_t, _this, a) => node([["$call", a]]),
  });
  return self;
}
globalThis.__node = () => node();

const isNode = (v) => typeof v === "function" && Array.isArray(v.__calls);
// The text a node shows: strings passed to child() and children(), however deep. Ids, colours and sizes are not text.
function textsOf(v, out = []) {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => textsOf(x, out));
  else if (isNode(v)) for (const [k, a] of v.__calls) if (k === "child" || k === "children") textsOf(a, out);
  return out;
}
function walk(v, fn) {
  if (isNode(v)) {
    fn(v);
    for (const [k, a] of v.__calls) if (k === "child" || k === "children") walk(a, fn);
  } else if (Array.isArray(v)) v.forEach((x) => walk(x, fn));
}
const handlersOf = (n, method = "on_click") => n.__calls.filter(([k]) => k === method).map(([, a]) => a[0]).filter((f) => typeof f === "function");
// Every node with an on_click handler: its text (its descendants' included) and the handler.
function clickables(tree) {
  const out = [];
  walk(tree, (n) => {
    const id = n.__calls.find(([k]) => k === "id")?.[1][0] ?? "";
    for (const h of handlersOf(n)) out.push({ text: textsOf(n).join("\n"), handler: h, node: n, id });
  });
  return out;
}
// The smallest clickable whose text holds `needle`.
function clickOn(tree, needle) {
  const hits = clickables(tree).filter((c) => c.text.includes(needle)).sort((a, b) => a.text.length - b.text.length);
  return hits[0] ?? null;
}
// Presses the smallest clickable that holds `needle`; fails on its own assertion when there is none.
function press(tree, needle, cx) {
  const hit = clickOn(tree, needle);
  assert.ok(hit, `nothing to press for "${needle}"`);
  hit.handler({}, cx);
}
// The text of the smallest list row (an id starting "sara-git-row-") that holds `needle`. "" when there is none.
function rowOf(tree, needle) {
  let best = null;
  walk(tree, (n) => {
    const isRow = n.__calls.some(([k, a]) => k === "id" && typeof a[0] === "string" && a[0].startsWith("sara-git-row-"));
    const t = textsOf(n).join("\n");
    if (isRow && t.includes(needle) && (best === null || t.length < best.length)) best = t;
  });
  return best ?? "";
}
const allText = (tree) => textsOf(tree).join("\n");
const clickById = (tree, id) => clickables(tree).find((c) => c.id === id) ?? null;
// Presses the control with this element id (a key, not its text); fails on its own assertion when there is none.
function pressId(tree, id, cx) {
  const hit = clickById(tree, id);
  assert.ok(hit, `no control "${id}"`);
  hit.handler({}, cx);
}

const { default: gitRole } = await import("../mods/sara/roles/git.js");
const { default: inspectorCommits } = await import("../mods/sara/roles/inspector/commits.js");
const { default: overviewCommits } = await import("../mods/sara/roles/overview/commits.js");
const { default: inspectorRole } = await import("../mods/sara/roles/inspector.js");
const { default: overviewRole } = await import("../mods/sara/roles/overview.js");
const { feedPut, feedView, resetGitFeed } = await import("../mods/sara/roles/git/history.js");
const { checkoutKey } = await import("../mods/sara/core/gitview.js");
const { getWorkspace, resetWorkspace } = await import("../mods/sara/adapters/workspace.js");
const { CHECK_MODEL } = await import("../mods/sara/data/check-model.js");
const { DEFAULT_SENSITIVE } = await import("../mods/sara/core/paths.js");
const { tokens } = await import("../mods/sara/ui/tokens.js");
const { makeNodeHost } = await import("./helpers/host.mjs");
const { initCx } = await import("./helpers/herdr-init.mjs");
const { gitIn, makeRepo, tempDir } = await import("./helpers/git-fixture.mjs");

const T0 = Date.UTC(2026, 11, 1, 8, 0, 0);

const projectOf = (root, o = {}) => ({
  id: "sara",
  name: "Sara",
  tz: { name: "UTC+04:00", offsetMin: 240 },
  sensitive: [...DEFAULT_SENSITIVE],
  repos: [{ id: "sara", root, machine: null, label: "sara", state: "live", live: null }],
  tasks: [{ key: "sara:SA-21", id: "SA-21", title: "Git report view", status: "active", delivery: "in_progress" }],
  groups: [],
  needs: [],
  followups: [],
  milestones: [],
  unparsed: 0,
  source: { state: "live", asOfMs: null, error: null },
  hasSnapshot: false,
  frontMatter: {},
  ...o,
});

// A view of the Git role over the real git service. `exec` replaces the host's (a gate, or one that never answers);
// `shared` is what the role reads from Herdr.
function setup({ project, checking = false, exec = null, sel = { projectId: "sara", view: "git" }, clock = { t: T0 } } = {}) {
  resetWorkspace();
  resetGitFeed();
  const real = makeNodeHost({ checking, home: "/Users/owner", now: () => clock.t });
  const host = exec ? { ...real, exec: (...a) => exec(real, ...a) } : real;
  const ws = getWorkspace(host);
  // the live workspace reads its model through a getter: the test pins one project
  if (project) Object.defineProperty(ws, "model", { value: { ...CHECK_MODEL, projects: [project] }, configurable: true });
  const sets = [];
  const notices = [];
  globalThis.__herdr = {
    shared: (k) => (k === "sara.sel" ? sel : undefined),
    settings: () => ({ dark: true }),
    notify: (n) => notices.push(n),
  };
  const baseSetShared = real.setShared;
  host.setShared = (k, v) => {
    sets.push({ key: k, value: v });
    return baseSetShared(k, v);
  };
  const cx = initCx();
  const view = { host, s: {}, role: "git" };
  return { host, real, view, cx, clock, sets, notices };
}

async function idle(cx) {
  let n = -1;
  while (n !== cx.tasks.length) {
    n = cx.tasks.length;
    await Promise.all(cx.tasks);
    await new Promise((r) => setImmediate(r));
  }
}

// Polls until `pred()` holds (a bounded wait on real child processes); fails on its own assertion otherwise.
async function until(pred, ms = 5000) {
  const end = Date.now() + ms;
  while (!pred()) {
    assert.ok(Date.now() < end, "timed out waiting for the view");
    await new Promise((r) => setTimeout(r, 5));
  }
}

// Runs the role's timer once, `ms` later, and lets what it started finish.
async function tickAfter(ctx, ms) {
  ctx.clock.t += ms;
  for (const t of ctx.cx.timers) t.fn(ctx.cx);
  await idle(ctx.cx);
}

async function open(ctx, tab = "history") {
  gitRole.init(ctx.view, {}, ctx.cx);
  await idle(ctx.cx);
  ctx.view.s.tab = tab;
  return gitRole.render(ctx.view, ctx.cx);
}

// A repository with three commits, two of them naming SA-21 and one ZZ-9 (a task the project does not have).
function trailerRepo() {
  const dir = tempDir("sara-gv-");
  const root = join(dir, "main");
  makeRepo(root, {
    commits: [
      { message: "feat: first change\n\nTask: SA-21", files: { "alpha.txt": "a\n" }, date: "2026-12-01T08:00:00+04:00" },
      { message: "fix: second change\n\nTask: ZZ-9", files: { "beta.txt": "b\n" }, date: "2026-12-01T09:00:00+04:00" },
      { message: "feat: third change\n\nTask: SA-21", files: { "gamma.txt": "c\n" }, date: "2026-12-01T10:00:00+04:00" },
    ],
  });
  return { dir, root };
}

const git = (cwd, args) => gitIn(cwd, args);

test("git view: the check render makes no git call", async () => {
  const ctx = setup({ checking: true });
  gitRole.init(ctx.view, {}, ctx.cx);
  const tree = gitRole.render(ctx.view, ctx.cx);
  for (const tab of ["history", "refs", "changes", "pr"]) {
    ctx.view.s.tab = tab;
    assert.ok(allText(gitRole.render(ctx.view, ctx.cx)).length > 0);
  }
  const text = allText(tree);
  assert.ok(text.includes("Git report"));
  assert.ok(text.includes("sample"), "the sample says it is one");
  // the two sections that borrow the log render a sample too
  const project = projectOf("/x");
  const task = project.tasks[0];
  const insp = inspectorCommits(ctx.view, ctx.cx, { project, task });
  const over = overviewCommits({ view: ctx.view, c: tokens(true), project, source: "live" });
  assert.ok(allText(insp).length > 0 && allText(over).length > 0);
  // their auto-load hooks start nothing under check
  inspectorRole.init(ctx.view, {}, ctx.cx);
  overviewRole.init(ctx.view, {}, ctx.cx);
  await idle(ctx.cx);
  assert.equal(ctx.real.calls.exec.length, 0, "no exec");
  assert.equal(ctx.real.calls.hc.length + ctx.real.calls.run.length + ctx.real.calls.write.length, 0);
  assert.equal(ctx.cx.timers.length, 0, "no timer under check");
  assert.equal(ctx.cx.tasks.length, 0, "no task under check");
});

test("git view: History lists commits with Task chips; a chip links only a task the project has", async () => {
  const { root } = trailerRepo();
  const ctx = setup({ project: projectOf(root) });
  const tree = await open(ctx);
  const text = allText(tree);
  for (const want of ["first change", "second change", "third change", "Sara Test", "SA-21", "ZZ-9", "Git report"]) assert.ok(text.includes(want), `missing "${want}"`);
  // 3 + the initial commit, newest first
  assert.ok(text.indexOf("third change") < text.indexOf("first change"));
  const known = clickOn(tree, "SA-21");
  assert.ok(known, "an SA-21 chip can be clicked");
  const chipClick = clickables(tree).filter((c) => c.text === "SA-21");
  assert.ok(chipClick.length >= 2, "both SA-21 commits carry a chip that is clickable");
  chipClick[0].handler({}, ctx.cx);
  const set = ctx.sets.find((s) => s.key === "sara.sel");
  assert.ok(set, "the click sets sara.sel");
  assert.equal(set.value.taskKey, "sara:SA-21");
  assert.equal(set.value.projectId, "sara");
  assert.equal(set.value.view, "git", "the view stays");
  assert.equal(clickables(tree).filter((c) => c.text === "ZZ-9").length, 0, "ZZ-9 is not in the project's Tasks table: shown, not linked");
});

test("git view: a subject with ANSI and bidi controls is shown clean", async () => {
  const dir = tempDir("sara-gv-");
  const root = join(dir, "main");
  makeRepo(root);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_COMMITTER_NAME: "C", GIT_COMMITTER_EMAIL: "c@example.invalid" };
  const commit = (subject, author, file) => {
    writeFileSync(join(root, file), "x\n");
    execFileSync("git", ["add", "-A"], { cwd: root, env });
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "--cleanup=verbatim", `--author=${author} <a@example.invalid>`, "-m", subject], { cwd: root, env });
  };
  commit("\u001b[31mred\u001b[0m \u202eevil\u2069 ok\u0007", "Mal\u202elory\u2066", "one.txt");
  const fa = "رفع خطا در می\u200cخواهم نوشتن";
  commit(fa, "سارا\u200c", "two.txt");
  writeFileSync(join(root, "untracked\u202egnp.txt"), "u\n");
  const ctx = setup({ project: projectOf(root) });
  const hist = await open(ctx);
  const text = allText(hist);
  assert.ok(text.includes("red evil ok"), "ESC sequences, the bell and the bidi controls are gone");
  assert.ok(text.includes("Mallory"));
  assert.ok(text.includes(fa), "Persian with its ZWNJ is intact");
  assert.ok(text.includes("سارا\u200c"));
  ctx.view.s.tab = "changes";
  const changes = gitRole.render(ctx.view, ctx.cx);
  const all = `${text}\n${allText(changes)}`;
  assert.ok(allText(changes).includes("untrackedgnp.txt"), "a file name is cleaned the same way");
  assert.doesNotMatch(all, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
});

test("git view: a file list that answers late is not shown for another commit", async () => {
  const { root } = trailerRepo();
  const held = [];
  const exec = (real, cmd, args, opts) => {
    if (cmd === "git" && args.includes("--numstat")) return new Promise((resolve, reject) => held.push(() => real.exec(cmd, args, opts).then(resolve, reject)));
    return real.exec(cmd, args, opts);
  };
  const ctx = setup({ project: projectOf(root), exec });
  let tree = await open(ctx);
  // select the first commit, and 300 ms later the third: both numstat calls are on the wire, unanswered
  press(tree, "first change", ctx.cx);
  ctx.clock.t += 300;
  for (const t of ctx.cx.timers) t.fn(ctx.cx);
  await until(() => held.length === 1);
  tree = gitRole.render(ctx.view, ctx.cx);
  press(tree, "third change", ctx.cx);
  ctx.clock.t += 300;
  for (const t of ctx.cx.timers) t.fn(ctx.cx);
  await until(() => held.length === 2);
  // the second answers first, then the first, late
  held[1]();
  await until(() => allText(gitRole.render(ctx.view, ctx.cx)).includes("gamma.txt"));
  held[0]();
  await idle(ctx.cx);
  const text = allText(gitRole.render(ctx.view, ctx.cx));
  assert.ok(text.includes("gamma.txt"), "still the newer query's files");
  assert.ok(!text.includes("alpha.txt"), "the older query answered last and was dropped");
});

test("git view: a stale answer is dropped", async () => {
  const { root } = trailerRepo();
  // The first read's `git status` runs at once but its answer is held back: it is the older data, answering last.
  const held = [];
  const exec = async (real, cmd, args, opts) => {
    const r = await real.exec(cmd, args, opts);
    if (held.length === 0 && cmd === "git" && args.includes("--porcelain=v2")) return new Promise((resolve) => held.push(() => resolve(r)));
    return r;
  };
  const ctx = setup({ project: projectOf(root), exec });
  gitRole.init(ctx.view, {}, ctx.cx);
  await until(() => held.length === 1);
  // a file appears, and the owner presses Refresh: a second read starts and finishes with the newer data
  writeFileSync(join(root, "late.txt"), "new\n");
  ctx.view.s.tab = "changes";
  press(gitRole.render(ctx.view, ctx.cx), "Refresh", ctx.cx);
  await until(() => allText(gitRole.render(ctx.view, ctx.cx)).includes("late.txt"));
  // now the first read's answer arrives, with the data from before the file existed
  held[0]();
  await idle(ctx.cx);
  const text = allText(gitRole.render(ctx.view, ctx.cx));
  assert.ok(text.includes("late.txt"), "the newer read's answer is still what the view shows");
  assert.ok(!text.includes("Still waiting"));
});

test("git view: a quick second selection starts only one query (debounce 250 ms)", async () => {
  const { root } = trailerRepo();
  const numstats = [];
  const exec = (real, cmd, args, opts) => {
    if (cmd === "git" && args.includes("--numstat")) numstats.push(args);
    return real.exec(cmd, args, opts);
  };
  const ctx = setup({ project: projectOf(root), exec });
  let tree = await open(ctx);
  press(tree, "first change", ctx.cx);
  await tickAfter(ctx, 100);
  tree = gitRole.render(ctx.view, ctx.cx);
  press(tree, "second change", ctx.cx);
  await tickAfter(ctx, 100);
  assert.equal(numstats.length, 0, "200 ms after the first click, nothing has started");
  await tickAfter(ctx, 200);
  assert.equal(numstats.length, 1, "one query, for the last selection");
  const after = allText(gitRole.render(ctx.view, ctx.cx));
  assert.ok(after.includes("beta.txt"));
  assert.ok(/CHANGED FILES \(1 \/ 5,000\)/.test(after), "the count sits beside its cap, with no \"+\": the list is whole");
});

test("git view: a lost query offers Retry", async () => {
  const { root } = trailerRepo();
  let hang = true;
  const exec = (real, cmd, args, opts) => (hang ? new Promise(() => {}) : real.exec(cmd, args, opts));
  const ctx = setup({ project: projectOf(root), exec });
  gitRole.init(ctx.view, {}, ctx.cx); // returns although the host never answers
  ctx.view.s.tab = "history";
  let text = allText(gitRole.render(ctx.view, ctx.cx));
  assert.ok(!text.includes("Still waiting"), "not before 20 s");
  assert.equal(clickOn(gitRole.render(ctx.view, ctx.cx), "Retry"), null);
  const calls = ctx.real.calls.exec.length;
  ctx.clock.t += 20_001;
  for (const t of ctx.cx.timers) t.fn(ctx.cx);
  await idle(ctx.cx);
  const tree = gitRole.render(ctx.view, ctx.cx);
  text = allText(tree);
  assert.ok(text.includes("Still waiting…"), "after 20 s the view says so");
  const retry = clickOn(tree, "Retry");
  assert.ok(retry, "and offers Retry");
  // the host answers again: Retry reads again, and what the lost call says later changes nothing
  hang = false;
  retry.handler({}, ctx.cx);
  await idle(ctx.cx);
  assert.ok(ctx.real.calls.exec.length > calls, "Retry made new git calls");
  text = allText(gitRole.render(ctx.view, ctx.cx));
  assert.ok(!text.includes("Still waiting"), "the retry answered");
  assert.ok(text.includes("third change"));
});

// main with an origin it is 3 commits ahead of, and four linked worktrees: merged and clean, merged and dirty, merged
// and locked, not merged.
function worktreeRepo() {
  const dir = tempDir("sara-gv-");
  const root = join(dir, "main");
  const origin = join(dir, "origin.git");
  const repo = makeRepo(root);
  git(dir, ["init", "-q", "--bare", "-b", "main", origin]);
  git(root, ["remote", "add", "origin", origin]);
  for (const [name, merged] of [["sa-clean", true], ["sa-dirty", true], ["sa-locked", true], ["sa-open", false]]) {
    const p = join(dir, `wt-${name}`);
    git(root, ["worktree", "add", "-q", "-b", name, p]);
    writeFileSync(join(p, `${name}.txt`), `${name}\n`);
    git(p, ["add", "-A"]);
    git(p, ["commit", "-q", "-m", `feat: ${name}`]);
    if (merged) git(root, ["merge", "-q", "--no-ff", "-m", `Merge ${name}`, name]);
  }
  git(root, ["worktree", "lock", join(dir, "wt-sa-locked")]);
  writeFileSync(join(dir, "wt-sa-dirty", "scratch.txt"), "wip\n");
  git(root, ["push", "-q", "-u", "origin", "main"]);
  for (const i of [1, 2, 3]) {
    writeFileSync(join(root, `later${i}.txt`), `${i}\n`);
    git(root, ["add", "-A"]);
    git(root, ["commit", "-q", "-m", `chore: later ${i}`]);
  }
  return { dir, root, repo };
}

test('git view: Refs show "3 not pushed", "no upstream" and "merged, removable" with its reason', async () => {
  const { dir, root } = worktreeRepo();
  const ctx = setup({ project: projectOf(root) });
  const tree = await open(ctx, "refs");
  const text = allText(tree);
  assert.ok(text.includes("3 not pushed"), "main is 3 commits ahead of origin/main");
  assert.ok(text.includes("no upstream"));
  assert.equal(text.split("merged, removable").length - 1, 1, "exactly one worktree is removable");
  const clean = rowOf(tree, "wt-sa-clean");
  assert.ok(clean.includes("merged, removable"), "the merged, clean, unlocked one");
  assert.ok(clean.includes("merged into main"), "with its reason");
  assert.ok(clean.includes("ignored files (such as .env) are not checked"), "and what the check does not cover");
  assert.ok(/BRANCHES \(\d+ \/ 1,000\)/.test(text), "the branch count sits beside its cap");
  assert.ok(!rowOf(tree, "wt-sa-dirty").includes("merged, removable"));
  assert.ok(rowOf(tree, "wt-sa-dirty").includes("uncommitted changes"));
  assert.ok(!rowOf(tree, "wt-sa-locked").includes("merged, removable"));
  assert.ok(rowOf(tree, "wt-sa-locked").includes("locked"));
  assert.ok(!rowOf(tree, "wt-sa-open").includes("merged"), "an unmerged branch has no merged label");
  // the live source checkout is never removable: mark the clean worktree as the project's live HANDOFF
  const live = projectOf(root, { repos: [{ id: "sara", root, machine: null, label: "sara", state: "live", live: { checkout: join(dir, "wt-sa-clean"), path: "HANDOFF.md", updatedMs: null, mtimeMs: null, sizeBytes: null, pinned: false } }] });
  const ctx2 = setup({ project: live });
  const tree2 = await open(ctx2, "refs");
  assert.ok(!allText(tree2).includes("merged, removable"));
  assert.ok(rowOf(tree2, "wt-sa-clean").includes("live source"));
});

test("git view: the header facts, last fetch and PR and CI", async () => {
  const { root } = worktreeRepo();
  const ctx = setup({ project: projectOf(root) });
  const tree = await open(ctx, "history");
  const text = allText(tree);
  for (const want of ["main", "Branch", "HEAD", "Base", "Uncommitted", "Last fetch", "Sara · sara · This Mac"]) assert.ok(text.includes(want), `missing "${want}"`);
  assert.ok(text.includes("never fetched"), "no fetch happened; Sara never fetches");
  assert.ok(!ctx.real.calls.exec.some((c) => c.args.includes("fetch")), "no fetch");
  ctx.view.s.tab = "pr";
  assert.ok(allText(gitRole.render(ctx.view, ctx.cx)).includes("No source configured"));
});

test("git view: Changes list staged, unstaged and untracked, with a capped diff and the Herdr button", async () => {
  const dir = tempDir("sara-gv-");
  const root = join(dir, "main");
  makeRepo(root, { files: { "keep.txt": "one\n", "staged.txt": "s\n", "bin.dat": Buffer.from([1, 2, 0, 3, 4]) } });
  writeFileSync(join(root, "keep.txt"), "one\ntwo\n");
  writeFileSync(join(root, "staged.txt"), "s2\n");
  git(root, ["add", "staged.txt"]);
  writeFileSync(join(root, "bin.dat"), Buffer.from([9, 0, 9, 0]));
  writeFileSync(join(root, "new.txt"), "n\n");
  writeFileSync(join(root, ".env"), "SECRET=hunter2\n");
  const ctx = setup({ project: projectOf(root) });
  let tree = await open(ctx, "changes");
  let text = allText(tree);
  for (const want of ["STAGED (1 / 20,000)", "UNSTAGED (2 / 20,000)", "UNTRACKED (", "staged.txt", "keep.txt", "new.txt"]) assert.ok(text.includes(want), `missing "${want}"`);
  assert.ok(text.includes(".env"), "a sensitive path is listed");
  assert.ok(text.includes("sensitive, not shown"));
  assert.ok(!text.includes("hunter2"));
  assert.equal(clickOn(tree, ".env"), null, "and it cannot be opened");
  // a file's diff
  press(tree, "keep.txt", ctx.cx);
  await tickAfter(ctx, 300);
  text = allText(gitRole.render(ctx.view, ctx.cx));
  assert.ok(text.includes("+two"));
  // a binary file is marked, not shown
  tree = gitRole.render(ctx.view, ctx.cx);
  press(tree, "bin.dat", ctx.cx);
  await tickAfter(ctx, 300);
  text = allText(gitRole.render(ctx.view, ctx.cx));
  assert.ok(text.includes("Binary file"));
  // the base toggle: the working tree against main
  tree = gitRole.render(ctx.view, ctx.cx);
  press(tree, "vs main", ctx.cx);
  await tickAfter(ctx, 300);
  assert.ok(allText(gitRole.render(ctx.view, ctx.cx)).includes("keep.txt"));
  // Sara's layout has no Changes panel, so the button is disabled with its reason and does nothing
  tree = gitRole.render(ctx.view, ctx.cx);
  text = allText(tree);
  assert.ok(text.includes("Open Herdr's Changes panel"), "the button is shown");
  assert.equal(clickOn(tree, "Open Herdr's Changes panel"), null, "and has no handler");
  assert.ok(text.includes("Herdr's Changes panel is part of Herdr's main layout; Sara's layout has none."), "its reason is on screen");
  assert.equal(ctx.real.calls.run.length, 0, "no layout command");
});

test("git view: files numstat did not count are named", async () => {
  const dir = tempDir("sara-gv-");
  const root = join(dir, "main");
  makeRepo(root, { files: { "h.txt": "one\n", "plain.txt": "a\n", "quiet.txt": "q\n" } });
  // h.txt has a second link (a file from anywhere may be behind it), so its counts are never read
  linkSync(join(root, "h.txt"), join(dir, "elsewhere.txt"));
  writeFileSync(join(root, "h.txt"), "one\ntwo\n");
  writeFileSync(join(root, "plain.txt"), "a\nb\n");
  const ctx = setup({ project: projectOf(root) });
  let tree = await open(ctx, "changes");
  press(tree, "vs main", ctx.cx);
  await tickAfter(ctx, 300);
  tree = gitRole.render(ctx.view, ctx.cx);
  const text = allText(tree);
  assert.ok(text.includes("plain.txt"), "a file that was counted is listed");
  assert.ok(text.includes("Not counted: 1 hard link"), `the line names what was left out: ${text}`);
  assert.ok(!/Not counted:[^\n]*h\.txt/.test(text), "and no file name");
  assert.ok(!text.includes("h.txt +"), "the hard-linked file has no counts");
  assert.ok(text.includes("CHANGED AGAINST THE DEFAULT BRANCH ("), "the heading is there");
  assert.match(text, /CHANGED AGAINST THE DEFAULT BRANCH \(1\+ \/ 5,000\)/, "with its cap, and the plus: the list is not whole");
  // with nothing left out, the line is not drawn
  const clean = tempDir("sara-gv-");
  const cleanRoot = join(clean, "main");
  makeRepo(cleanRoot, { files: { "plain.txt": "a\n" } });
  writeFileSync(join(cleanRoot, "plain.txt"), "a\nb\n");
  const ctx2 = setup({ project: projectOf(cleanRoot) });
  let tree2 = await open(ctx2, "changes");
  press(tree2, "vs main", ctx2.cx);
  await tickAfter(ctx2, 300);
  const text2 = allText(gitRole.render(ctx2.view, ctx2.cx));
  assert.ok(!text2.includes("Not counted"), "no line when nothing was skipped");
  assert.match(text2, /CHANGED AGAINST THE DEFAULT BRANCH \(1 \/ 5,000\)/, "the cap shows beside a whole list too");
});

test("git view: a repo on another machine is read on that machine, and the Herdr Changes button stays disabled", async () => {
  const { root } = trailerRepo();
  const project = projectOf(root, { repos: [{ id: "sara", root, machine: "vps", label: "sara", state: "live", live: null }] });
  // the temp repo stands in for the one on the other machine: the call is made with on: "vps", and run here
  const seen = [];
  const exec = (real, cmd, args, opts) => {
    seen.push(opts.on);
    return real.exec(cmd, args, { ...opts, on: null });
  };
  const ctx = setup({ project, exec });
  gitRole.init(ctx.view, {}, ctx.cx);
  await idle(ctx.cx);
  ctx.view.s.tab = "changes";
  const tree = gitRole.render(ctx.view, ctx.cx);
  const text = allText(tree);
  assert.ok(text.includes("Open Herdr's Changes panel"));
  assert.equal(clickOn(tree, "Open Herdr's Changes panel"), null, "no handler");
  assert.ok(text.includes("Sara's layout has none"), "the reason is on screen");
  assert.ok(text.includes("vps"), "the picker names the machine");
  assert.equal(ctx.real.calls.run.length, 0);
  assert.ok(seen.length > 0 && seen.every((on) => on === "vps"), "every git call goes to the repo's machine");
});

test("git view: no remove action anywhere", async () => {
  const { dir, root } = worktreeRepo();
  writeFileSync(join(root, "later1.txt"), "changed\n");
  const ctx = setup({ project: projectOf(root) });
  await open(ctx, "history");
  const snapshot = () => ({
    worktrees: git(root, ["worktree", "list", "--porcelain"]),
    branches: git(root, ["branch", "--list", "-a"]),
    status: git(root, ["status", "--porcelain"]),
    log: git(root, ["rev-list", "--all", "--count"]),
    stash: git(root, ["stash", "list"]),
    dirty: readFileSync(join(dir, "wt-sa-dirty", "scratch.txt"), "utf8"),
  });
  const before = snapshot();
  const labels = [];
  let pressed = 0;
  for (const tab of ["history", "refs", "changes", "pr"]) {
    ctx.view.s.tab = tab;
    // two passes: pressing a row makes the next render show more buttons
    for (let pass = 0; pass < 2; pass++) {
      const tree = gitRole.render(ctx.view, ctx.cx);
      for (const c of clickables(tree)) {
        // a row or a picker line is repo data (a path may hold "clean"); everything else is a control with a label
        if (!/^sara-git-(row|pick|task)-/.test(c.id)) labels.push(c.text.replace(/\n/g, " "));
        c.handler({}, { ...ctx.cx, stop_propagation() {} });
        pressed++;
      }
      await tickAfter(ctx, 300);
      await tickAfter(ctx, 300);
    }
  }
  assert.ok(pressed >= 10, `pressed ${pressed} handlers`);
  for (const l of labels) assert.doesNotMatch(l, /\b(remove|delete|prune|checkout|reset|discard|clean|kill|stop|force)\b/i, `a button says "${l}"`);
  // what the buttons did: reads and a selection
  const READ = new Set(["rev-parse", "log", "status", "worktree", "for-each-ref", "rev-list", "merge-base", "diff", "config", "ls-tree", "cat-file", "ls-files"]);
  for (const c of ctx.real.calls.exec) {
    if (c.cmd !== "git") {
      assert.ok(["stat", "realpath", "head"].includes(c.cmd), `exec ${c.cmd}`);
      continue;
    }
    const sub = c.args.find((a) => /^[a-z][a-z-]*$/.test(a));
    assert.ok(READ.has(sub), `git ${sub}`);
    if (sub === "worktree") assert.equal(c.args[c.args.indexOf("worktree") + 1], "list");
  }
  assert.deepEqual(ctx.real.calls.run, [], "no Herdr command at all");
  assert.equal(ctx.real.calls.hc.length, 0);
  assert.equal(ctx.real.calls.write.length, 0);
  assert.ok(ctx.sets.every((s) => s.key === "sara.sel"), "setShared only for the selection");
  assert.deepEqual(snapshot(), before, "no worktree, branch, file or ref changed");
});

test("git view: Inspector and Overview read the log through a Load click, and the Inspector shows the first and last task commit", async () => {
  const { root } = trailerRepo();
  const project = projectOf(root);
  const task = project.tasks[0];
  const ctx = setup({ project });
  let tree = inspectorCommits(ctx.view, ctx.cx, { project, task });
  assert.equal(ctx.real.calls.exec.length, 0, "render reads nothing");
  assert.ok(allText(tree).includes("COMMITS"));
  const load = clickOn(tree, "Load commits");
  assert.ok(load, "a click starts the read");
  load.handler({}, ctx.cx);
  await idle(ctx.cx);
  tree = inspectorCommits(ctx.view, ctx.cx, { project, task });
  const text = allText(tree);
  assert.ok(text.includes("first change"), "the first commit");
  assert.ok(text.includes("third change"), "the last commit");
  assert.ok(!text.includes("second change"), "the commit for ZZ-9 is not SA-21's");
  assert.ok(text.includes("2 commits"));
  // the Overview reads the same log, already loaded
  const over = overviewCommits({ view: ctx.view, c: tokens(true), project, source: "live" });
  const otext = allText(over);
  assert.ok(otext.includes("third change") && otext.includes("second change") && otext.includes("first change"));
  assert.ok(otext.toLowerCase().includes("latest commits"));
  // a task with no commit says so, with the bound
  const none = inspectorCommits(ctx.view, ctx.cx, { project, task: { ...task, id: "SA-77", key: "sara:SA-77" } });
  assert.ok(allText(none).includes("No commit names SA-77"));
  assert.ok(/latest \d+ commits/.test(allText(none)));
});

test("git view: a repo that is not there says why, with Retry", async () => {
  const dir = tempDir("sara-gv-");
  const ctx = setup({ project: projectOf(join(dir, "missing")) });
  const tree = await open(ctx, "history");
  assert.ok(allText(tree).includes("Could not read this checkout: git could not run"), allText(tree));
  // the error body's own Retry (not the header's Refresh) reads the checkout again
  const calls = ctx.real.calls.exec.length;
  pressId(tree, "sara-git-retry-load", ctx.cx);
  await idle(ctx.cx);
  assert.ok(ctx.real.calls.exec.length > calls, "Retry made new git calls");
  assert.ok(allText(gitRole.render(ctx.view, ctx.cx)).includes("Could not read this checkout: git could not run"), "and the answer is shown");
});

test("git view: a read that throws says 'git could not run', and the body's own Retry reads again", async () => {
  const { root } = trailerRepo();
  // a host answer the service cannot parse: the read throws an error that names no reason
  let broken = true;
  const exec = (real, cmd, args, opts) => (broken ? Promise.resolve({ code: 0, stdout: undefined, stderr: "" }) : real.exec(cmd, args, opts));
  const ctx = setup({ project: projectOf(root), exec });
  const tree = await open(ctx, "history");
  assert.ok(allText(tree).includes("Could not read this checkout: git could not run"), allText(tree));
  assert.ok(!allText(tree).includes("refused (failed)"));
  broken = false;
  pressId(tree, "sara-git-retry-load", ctx.cx);
  await idle(ctx.cx);
  const text = allText(gitRole.render(ctx.view, ctx.cx));
  assert.ok(!text.includes("Could not read"), "the retry read the repo");
  assert.ok(text.includes("third change"));
});

// ---- the merge evidence, the main checkout and the default branch's name ----------------------------------------------

test("git view: the main checkout is never removable, however its root is spelled", async () => {
  const dir = tempDir("sara-gv-");
  const root = join(dir, "main");
  makeRepo(root);
  // the main checkout sits on a branch that is merged into main and clean
  git(root, ["switch", "-q", "-c", "side"]);
  writeFileSync(join(root, "side.txt"), "s\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "feat: side"]);
  git(root, ["switch", "-q", "main"]);
  git(root, ["merge", "-q", "--no-ff", "-m", "Merge side", "side"]);
  git(root, ["switch", "-q", "side"]);
  git(root, ["worktree", "add", "-q", "-b", "other", join(dir, "wt-other"), "main"]);
  // the project registered it through a link; git prints the real path
  symlinkSync(dir, `${dir}-link`);
  const linkRoot = join(`${dir}-link`, "main");
  const ctx = setup({ project: projectOf(linkRoot) });
  const tree = await open(ctx, "refs");
  const text = allText(tree);
  assert.ok(!text.includes("merged, removable"), text);
  const row = rowOf(tree, "main checkout");
  assert.ok(row.includes("side"), "the main checkout row is on its branch");
  assert.ok(!row.includes("merged"), "and carries no merged label");
  // the picker names it once: the registered root, then the other worktree
  const picks = clickables(tree).filter((c) => c.id.startsWith("sara-git-pick-"));
  assert.equal(picks.length, 2, picks.map((p) => p.text).join(" | "));
  assert.equal(picks.filter((p) => p.text.includes(linkRoot)).length, 1);
  assert.equal(picks.filter((p) => p.text.includes("wt-other")).length, 1);
  assert.ok(!picks.some((p) => p.text.includes(`${dir}/main`)), "the real path of the same checkout is not listed again");
});

test("git view: a fresh worktree is not merged, even after main moves on", async () => {
  const dir = tempDir("sara-gv-");
  const root = join(dir, "main");
  makeRepo(root);
  git(root, ["worktree", "add", "-q", "-b", "sa-23", join(dir, "wt-sa-23")]);
  writeFileSync(join(root, "later.txt"), "l\n");
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "chore: main moves on"]);
  const ctx = setup({ project: projectOf(root) });
  const tree = await open(ctx, "refs");
  const row = rowOf(tree, "wt-sa-23");
  assert.ok(row.includes("sa-23"));
  assert.ok(!row.includes("merged"), `a never-used worktree reads:\n${row}`);
  assert.ok(row.includes("no commits of its own"), "and says why");
});

test("git view: only a merge into the default branch labels a worktree", async () => {
  const dir = tempDir("sara-gv-");
  const root = join(dir, "main");
  makeRepo(root);
  const task = (name, files) => {
    const p = join(dir, `wt-${name}`);
    git(root, ["worktree", "add", "-q", "-b", name, p]);
    files.forEach((f, i) => {
      writeFileSync(join(p, f), `${name} ${i}\n`);
      git(p, ["add", "-A"]);
      git(p, ["commit", "-q", "-m", `feat: ${name} ${i}`]);
    });
  };
  task("sa-ff", ["ff.txt"]);
  task("sa-a", ["a.txt"]);
  task("sa-b", ["b1.txt", "b2.txt"]);
  git(root, ["merge", "-q", "--ff-only", "sa-ff"]); // fast-forwarded: its commits are main's own
  git(root, ["merge", "-q", "--no-ff", "-m", "Merge sa-a", "sa-a"]);
  git(root, ["merge", "-q", "--no-ff", "-m", "Merge sa-b", "sa-b"]);
  git(root, ["worktree", "add", "-q", "-b", "sa-fresh", join(dir, "wt-sa-fresh"), "sa-a"]); // a new branch at a merged tip
  git(root, ["worktree", "add", "-q", "-b", "sa-mid", join(dir, "wt-sa-mid"), "sa-b~1"]); // inside a merged branch
  const ctx = setup({ project: projectOf(root) });
  const tree = await open(ctx, "refs");
  const text = allText(tree);
  assert.equal(text.split("merged, removable").length - 1, 1, "exactly one worktree is removable");
  const b = rowOf(tree, "wt-sa-b");
  assert.ok(b.includes("merged, removable"), "a --no-ff merged, clean task branch");
  assert.ok(b.includes("merged into main"));
  const ff = rowOf(tree, "wt-sa-ff");
  assert.ok(!ff.includes("merged"), "a fast-forwarded branch has no label");
  assert.ok(ff.includes("no commits of its own"));
  const fresh = rowOf(tree, "wt-sa-fresh");
  assert.ok(!fresh.includes("merged"), "a new worktree at another branch's tip, after that branch was merged");
  assert.ok(fresh.includes("another branch is at the same commit"));
  assert.ok(!rowOf(tree, "wt-sa-a").includes("merged"), "and the branch it shares that tip with is not told apart from it");
  const mid = rowOf(tree, "wt-sa-mid");
  assert.ok(!mid.includes("merged"), "a commit inside a merged branch is an ancestor of main, but no merge of it exists");
  assert.ok(mid.includes("no merge of it was found in the last"));
});

test("git view: a default branch named with control characters is cleaned on screen", async () => {
  const dir = tempDir("sara-gv-");
  const root = join(dir, "main");
  makeRepo(root);
  const evil = "ma\u{202e}in\u0085x";
  git(root, ["branch", evil]);
  git(root, ["update-ref", `refs/remotes/origin/${evil}`, "HEAD"]);
  git(root, ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${evil}`]);
  git(root, ["worktree", "add", "-q", "-b", "sa-1", join(dir, "wt-sa-1")]);
  writeFileSync(join(dir, "wt-sa-1", "a.txt"), "a\n");
  git(join(dir, "wt-sa-1"), ["add", "-A"]);
  git(join(dir, "wt-sa-1"), ["commit", "-q", "-m", "feat: a"]);
  git(root, ["switch", "-q", evil]);
  git(root, ["merge", "-q", "--no-ff", "-m", "Merge sa-1", "sa-1"]);
  const ctx = setup({ project: projectOf(root) });
  const tree = await open(ctx, "refs");
  const text = allText(tree);
  assert.ok(text.includes("Compared with mainx."), "the name, without its controls");
  assert.doesNotMatch(text, /[\u0080-\u009f\u{202a}-\u{202e}\u{2066}-\u{2069}]/u);
});

// ---- the facts a label rests on --------------------------------------------------------------------------------------

test("git view: a label comes only from the current read's facts", async () => {
  const { dir, root } = worktreeRepo();
  const held = [];
  let hold = false;
  const exec = (real, cmd, args, opts) => {
    if (hold && cmd === "git" && args.includes("merge-base")) return new Promise((resolve, reject) => held.push(() => real.exec(cmd, args, opts).then(resolve, reject)));
    return real.exec(cmd, args, opts);
  };
  const ctx = setup({ project: projectOf(root), exec });
  const tree = await open(ctx, "refs");
  assert.ok(rowOf(tree, "wt-sa-clean").includes("merged, removable"), "the control: clean and merged");
  // the worktree is dirtied, the owner presses Refresh, and the new facts query is held
  writeFileSync(join(dir, "wt-sa-clean", "wip.txt"), "wip\n");
  hold = true;
  press(tree, "Refresh", ctx.cx);
  await until(() => held.length === 1);
  const meanwhile = gitRole.render(ctx.view, ctx.cx);
  assert.ok(!allText(meanwhile).includes("merged, removable"), "the 30 s old facts no longer decide a label");
  assert.ok(rowOf(meanwhile, "wt-sa-clean").includes("not known whether it is merged"), "the row says the facts are not known");
  // the facts arrive: the worktree is dirty now
  hold = false;
  held.shift()();
  await until(() => allText(gitRole.render(ctx.view, ctx.cx)).includes("uncommitted changes"));
  await idle(ctx.cx);
  const done = gitRole.render(ctx.view, ctx.cx);
  assert.ok(!rowOf(done, "wt-sa-clean").includes("merged, removable"));
  assert.ok(rowOf(done, "wt-sa-clean").includes("uncommitted changes"));
});

test("git view: the lost clock counts silence, not the whole read", async () => {
  const { root } = worktreeRepo();
  // every git call runs at once, but its answer is handed over only when the test releases it
  const held = [];
  const exec = async (real, cmd, args, opts) => {
    const r = await real.exec(cmd, args, opts);
    return new Promise((resolve) => held.push(() => resolve(r)));
  };
  const ctx = setup({ project: projectOf(root), exec });
  gitRole.init(ctx.view, {}, ctx.cx);
  ctx.view.s.tab = "refs";
  let answers = 0;
  for (; answers < 8; answers++) {
    await until(() => held.length > 0);
    ctx.clock.t += 5_000;
    for (const t of ctx.cx.timers) t.fn(ctx.cx);
    const text = allText(gitRole.render(ctx.view, ctx.cx));
    assert.ok(!text.includes("Still waiting"), `after ${(answers + 1) * 5} s of a read that answers every 5 s`);
    held.shift()();
  }
  assert.equal(answers, 8, "the read made at least 8 calls: 40 s");
  // then the host goes silent for 20 s: the read is lost
  await until(() => held.length > 0);
  ctx.clock.t += 20_001;
  for (const t of ctx.cx.timers) t.fn(ctx.cx);
  assert.ok(allText(gitRole.render(ctx.view, ctx.cx)).includes("Still waiting…"), "20 s of silence is still lost");
});

test("git view: the shared commit feed keeps at most 16 checkouts, dropping the oldest", () => {
  resetGitFeed();
  const view = { s: {} };
  const repo = (i) => ({ machine: null, root: `/r/${i}` });
  const put = (i) => feedPut(checkoutKey(repo(i), repo(i).root), 1000 + i, { ok: true, reason: null, commits: [] });
  const phase = (i) => feedView(view, repo(i), 5000).phase;
  for (let i = 0; i < 16; i++) put(i);
  assert.equal(phase(0), "ready", "16 checkouts fit");
  put(0); // read again: it is the newest now
  put(16);
  assert.equal(phase(1), "none", "the oldest was dropped");
  assert.equal(phase(0), "ready", "a checkout read again is kept");
  assert.equal(phase(16), "ready");
  for (let i = 17; i < 40; i++) put(i);
  const kept = Array.from({ length: 40 }, (_, i) => i).filter((i) => phase(i) === "ready");
  assert.equal(kept.length, 16, "never more than 16");
  assert.deepEqual(kept, Array.from({ length: 16 }, (_, i) => 24 + i), "the newest 16");
  resetGitFeed();
});

// ---- the Inspector and the Overview: auto-load and the lost state ----------------------------------------------------

test("git view: the Inspector and the Overview load commits on their first timer tick and again when the task changes", async () => {
  const { root } = trailerRepo();
  const base = projectOf(root);
  const other = { key: "sara:SA-22", id: "SA-22", title: "Another task", status: "active", delivery: "in_progress" };
  const project = projectOf(root, { tasks: [base.tasks[0], other] });
  for (const [name, role] of [["Inspector", inspectorRole], ["Overview", overviewRole]]) {
    const sel = { projectId: "sara", taskKey: "sara:SA-21", view: "git" };
    const ctx = setup({ project, sel });
    role.init(ctx.view, {}, ctx.cx);
    assert.equal(ctx.real.calls.exec.length, 0, `${name}: init itself reads nothing`);
    assert.equal(ctx.cx.timers.length, 1, `${name}: one timer`);
    assert.equal(ctx.cx.timers[0].ms, 250);
    await tickAfter(ctx, 0);
    const first = ctx.real.calls.exec.length;
    assert.ok(first > 0, `${name}: the first tick reads the log`);
    const shown = allText(name === "Inspector" ? inspectorCommits(ctx.view, ctx.cx, { project, task: project.tasks[0] }) : overviewCommits({ view: ctx.view, c: tokens(true), project, source: "live" }));
    assert.ok(shown.includes("third change"), `${name}: and shows the commits without a click`);
    await tickAfter(ctx, 1000);
    assert.equal(ctx.real.calls.exec.length, first, `${name}: an unchanged selection reads nothing more`);
    sel.taskKey = "sara:SA-22";
    await tickAfter(ctx, 100);
    assert.equal(ctx.real.calls.exec.length, first, `${name}: a change waits out the debounce`);
    await tickAfter(ctx, 300);
    assert.ok(ctx.real.calls.exec.length > first, `${name}: a change of task reads again`);
  }
});

test("git view: Inspector and Overview show a lost read with Retry", async () => {
  const { root } = trailerRepo();
  const project = projectOf(root);
  const task = project.tasks[0];
  let hang = true;
  const exec = (real, cmd, args, opts) => (hang ? new Promise(() => {}) : real.exec(cmd, args, opts));
  const ctx = setup({ project, exec });
  const render = {
    Inspector: () => inspectorCommits(ctx.view, ctx.cx, { project, task }),
    Overview: () => overviewCommits({ view: ctx.view, c: tokens(true), project, source: "live" }),
  };
  press(render.Inspector(), "Load commits", ctx.cx); // the host never answers
  for (const [name, draw] of Object.entries(render)) {
    assert.ok(allText(draw()).includes("Reading commits…"), `${name}: reading, before 20 s`);
    assert.ok(!allText(draw()).includes("Still waiting"));
  }
  ctx.clock.t += 20_001;
  for (const [name, draw] of Object.entries(render)) {
    assert.ok(allText(draw()).includes("Still waiting…"), `${name}: after 20 s`);
    assert.ok(clickOn(draw(), "Retry"), `${name}: with Retry`);
  }
  hang = false;
  press(render.Overview(), "Retry", ctx.cx);
  await until(() => allText(render.Inspector()).includes("third change")); // the first read's task never ends: no idle()
  assert.ok(allText(render.Inspector()).includes("third change"), "Retry read again");
  assert.ok(!allText(render.Overview()).includes("Still waiting"));
});
