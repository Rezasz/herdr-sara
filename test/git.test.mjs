import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { makeNodeHost } from "./helpers/host.mjs";
import { gitIn, makeRepo, tempDir } from "./helpers/git-fixture.mjs";
import { CAPS, GIT_TIMEOUT_MS, LOST_AFTER_MS, createGit } from "../mods/sara/adapters/git.js";
import { isSensitive } from "../mods/sara/core/paths.js";

// A host whose exec calls are recorded; `intercept(call)` may answer one instead of the real exec.
function recording(base = makeNodeHost(), intercept = null) {
  const calls = [];
  const host = {
    ...base,
    exec(cmd, args, opts) {
      const call = { cmd, args: [...args], opts: { ...opts } };
      calls.push(call);
      return intercept?.(call) ?? base.exec(cmd, args, opts);
    },
  };
  return { host, calls };
}

const repoOf = (root, machine = null) => ({ root, machine });
const bytes = (s) => Buffer.byteLength(s ?? "", "utf8");
const pick = (r) => ({ ok: r.ok, reason: r.reason, text: r.text });

// The git subcommand of a recorded call: the first argument after the global options.
function subOf(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-c") i++;
    else if (!a.startsWith("--no-") && !a.startsWith("--git-dir=") && !a.startsWith("--work-tree=")) return a;
  }
  return null;
}
const hasConfig = (args, kv) => args.some((a, i) => a === "-c" && args[i + 1] === kv);

// A commit object written as raw text, for fields git's own commands would refuse to make.
function rawCommit(dir, { parent, author, message, extraHeaders = "" }) {
  const tree = gitIn(dir, ["rev-parse", "HEAD^{tree}"]).trim();
  const text = `tree ${tree}\n${parent ? `parent ${parent}\n` : ""}author ${author} 1764547200 +0400\ncommitter Sara Test <sara@example.invalid> 1764547200 +0400\n${extraHeaders}\n${message}`;
  const file = join(tempDir("sara-commit-"), "commit");
  writeFileSync(file, text);
  return gitIn(dir, ["hash-object", "-t", "commit", "--literally", "-w", file]).trim();
}

// Lets every held exec answer, including the ones the service starts after an earlier one settled: waits for
// each released answer (a real git run), then for the service's settle handlers, then looks again.
async function drainHeld(gate) {
  for (let rounds = 0; rounds < 1_000; rounds++) {
    if (gate.held.length === 0) return;
    await Promise.allSettled(gate.held.splice(0).map((release) => release()));
    await new Promise((r) => setImmediate(r));
  }
  throw new Error("calls kept coming");
}

async function everyFunction(git, repo) {
  const out = {};
  const run = async (name, f) => {
    try {
      out[name] = await f();
    } catch (e) {
      out[name] = { thrown: e?.name };
    }
  };
  await run("resolve", () => git.resolve(repo, "HEAD"));
  await run("log", () => git.log(repo));
  await run("status", () => git.status(repo));
  await run("worktrees", () => git.worktrees(repo));
  await run("refs", () => git.refs(repo));
  await run("aheadBehind", () => git.aheadBehind(repo, "main", "main"));
  await run("mergedInto", () => git.mergedInto(repo, "main", "main"));
  await run("lastFetchMs", () => git.lastFetchMs(repo));
  await run("show", () => git.show(repo, "HEAD", "a.txt"));
  await run("diffPath", () => git.diff(repo, { path: "a.txt" }));
  await run("diffAll", () => git.diff(repo, {}));
  await run("diffTo", () => git.diff(repo, { base: "main", to: "HEAD" }));
  await run("numstat", () => git.numstat(repo, {}));
  await run("lsFiles", () => git.lsFiles(repo));
  await run("readWorking", () => git.readWorking(repo, "a.txt"));
  return out;
}

test("git: names with spaces and non-ASCII", async () => {
  const names = ["dir with space/file name.txt", "ünïcödé/naïve café.md", "日本語/ファイル.txt", "emoji 🎉.txt", "-leading-dash.txt", "quote's \"double\".txt"];
  const files = Object.fromEntries(names.map((n, i) => [n, `line ${i}\n`]));
  const { dir } = makeRepo(tempDir(), { files: { ...files, "tab\there.txt": "t\n" } });
  names.forEach((n, i) => writeFileSync(join(dir, n), `line ${i}\nchanged ${i}\n`));
  writeFileSync(join(dir, "new ✓ file.txt"), "n\n");
  const git = createGit(makeNodeHost());
  const repo = repoOf(dir);

  const ls = await git.lsFiles(repo);
  assert.equal(ls.ok, true);
  for (const n of [...names, "tab\there.txt", "new ✓ file.txt"]) assert.ok(ls.files.includes(n), n);
  const st = await git.status(repo);
  assert.deepEqual(st.entries.filter((e) => e.kind === "changed").map((e) => e.path).sort(), [...names].sort());
  assert.ok(st.entries.some((e) => e.kind === "untracked" && e.path === "new ✓ file.txt"));
  const ns = await git.numstat(repo);
  assert.deepEqual(ns.files.map((f) => f.path).sort(), [...names].sort());
  for (const [i, n] of names.entries()) {
    assert.equal((await git.readWorking(repo, n)).text, `line ${i}\nchanged ${i}\n`, n);
    assert.equal((await git.show(repo, "HEAD", n)).text, `line ${i}\n`, n);
    const d = await git.diff(repo, { path: n });
    assert.ok(d.text.includes(`+changed ${i}`), n);
  }
  // a tab is a control character: listed, never read
  assert.equal((await git.readWorking(repo, "tab\there.txt")).reason, "control");
});

test("git: detached HEAD", async () => {
  const r = makeRepo(tempDir(), { commits: [{ message: "feat: two", files: { "b.txt": "b\n" } }] });
  const first = gitIn(r.dir, ["rev-parse", "HEAD~1"]).trim();
  gitIn(r.dir, ["checkout", "-q", "--detach", first]);
  const git = createGit(makeNodeHost());
  const repo = repoOf(r.dir);

  const st = await git.status(repo);
  assert.equal(st.ok, true);
  assert.deepEqual([st.branch.detached, st.branch.head, st.branch.oid], [true, null, first]);
  assert.deepEqual((await git.log(repo)).commits.map((c) => [c.hash, c.subject]), [[first, "chore: initial"]]);
  const wt = await git.worktrees(repo);
  assert.deepEqual([wt.worktrees[0].detached, wt.worktrees[0].branch, wt.worktrees[0].head], [true, null, first]);
  const refs = await git.refs(repo);
  assert.ok(refs.refs.some((x) => x.kind === "branch" && x.name === "main"));
  assert.ok(!refs.refs.some((x) => x.head), "no branch is checked out");
  assert.deepEqual(await git.resolve(repo, "HEAD"), { ok: true, reason: null, oid: first });
  assert.deepEqual(await git.aheadBehind(repo, "main", "HEAD"), { ok: true, reason: null, ahead: 1, behind: 0 });
  assert.deepEqual(await git.mergedInto(repo, "HEAD", "main"), { ok: true, reason: null, merged: true });
  assert.deepEqual(await git.mergedInto(repo, "main", "HEAD"), { ok: true, reason: null, merged: false });
});

test("git: deleted ref rejected", async () => {
  const r = makeRepo(tempDir(), { branches: ["feat"] });
  gitIn(r.dir, ["tag", "v0"]);
  gitIn(r.dir, ["branch", "-D", "feat"]);
  gitIn(r.dir, ["tag", "-d", "v0"]);
  const { host, calls } = recording();
  const git = createGit(host);
  const repo = repoOf(r.dir);
  for (const ref of ["feat", "v0"]) {
    assert.deepEqual(await git.resolve(repo, ref), { ok: false, reason: "bad-ref", oid: null }, ref);
    assert.equal((await git.log(repo, { ref })).reason, "bad-ref");
    assert.equal((await git.aheadBehind(repo, ref, "main")).reason, "bad-ref");
    assert.equal((await git.aheadBehind(repo, "main", ref)).reason, "bad-ref");
    assert.equal((await git.mergedInto(repo, ref, "main")).reason, "bad-ref");
    assert.equal((await git.show(repo, ref, "README.md")).reason, "bad-ref");
    assert.equal((await git.diff(repo, { base: ref })).reason, "bad-ref");
    assert.equal((await git.diff(repo, { base: "main", to: ref })).reason, "bad-ref");
    assert.equal((await git.numstat(repo, { base: ref })).reason, "bad-ref");
  }
  // only rev-parse ran: a deleted ref never reached log, diff, ls-tree, rev-list or merge-base
  assert.deepEqual([...new Set(calls.map((c) => subOf(c.args)))], ["rev-parse"]);
});

test("git: binary marked", async () => {
  const img = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0x0d, 0xff, 0xfe]);
  const early = Buffer.concat([Buffer.from("a".repeat(7999)), Buffer.from([0]), Buffer.from("tail\n")]);
  const late = Buffer.concat([Buffer.from("a".repeat(8000)), Buffer.from([0]), Buffer.from("tail\n")]);
  const r = makeRepo(tempDir(), { files: { "img.png": img, "early.dat": early, "late.txt": late } });
  writeFileSync(join(r.dir, "img.png"), Buffer.concat([img, Buffer.from([1, 0, 2])]));
  const git = createGit(makeNodeHost());
  const repo = repoOf(r.dir);

  for (const p of ["img.png", "early.dat"]) {
    const w = await git.readWorking(repo, p);
    assert.deepEqual([w.ok, w.binary, w.text, w.reason], [true, true, null, "binary"], p);
    const s = await git.show(repo, "HEAD", p);
    assert.deepEqual([s.ok, s.binary, s.text, s.reason], [true, true, null, "binary"], p);
  }
  const t = await git.readWorking(repo, "late.txt");
  assert.deepEqual([t.binary, t.text.length, t.text[8000]], [false, 8006, "\u0000"], "a NUL past the first 8,000 bytes is text");
  const d = await git.diff(repo, { path: "img.png" });
  assert.deepEqual([d.ok, d.binary, d.text, d.reason], [true, true, null, "binary"]);
  const ns = await git.numstat(repo);
  assert.deepEqual(ns.files, [{ path: "img.png", oldPath: null, added: null, deleted: null, binary: true }]);
});

test("git: oversized truncated", async () => {
  const line = `${"0123456789abcdef".repeat(4).slice(0, 63)}\n`; // 64 bytes
  const big = line.repeat(9375); // 600,000 bytes
  const small = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`s/f${String(i).padStart(2, "0")}.txt`, line.repeat(160)]));
  const r = makeRepo(tempDir(), { files: { "big.txt": big, ...small } });
  writeFileSync(join(r.dir, "big.txt"), big.toUpperCase());
  for (const k of Object.keys(small)) writeFileSync(join(r.dir, k), line.toUpperCase().repeat(160));
  const { host, calls } = recording();
  const git = createGit(host);
  const repo = repoOf(r.dir);
  assert.deepEqual([CAPS.readBytes, CAPS.diffBytes], [524_288, 200_000]);

  const w = await git.readWorking(repo, "big.txt");
  assert.deepEqual([w.ok, w.truncated, w.binary, w.size, w.reason], [true, true, false, 600_000, null]);
  assert.equal(w.text, big.toUpperCase().slice(0, CAPS.readBytes));
  const w1 = await git.readWorking(repo, "big.txt", { maxBytes: 1000 });
  assert.deepEqual([w1.text, w1.truncated], [big.toUpperCase().slice(0, 1000), true]);
  assert.equal((await git.readWorking(repo, "big.txt", { maxBytes: 50_000_000 })).text.length, CAPS.readBytes, "maxBytes cannot raise the cap");
  const heads = calls.filter((c) => c.cmd === "head");
  assert.equal(heads.length, 3);
  for (const c of heads) assert.ok(c.args[0] === "-c" && Number(c.args[1]) <= CAPS.readBytes, `read with a byte limit: ${c.args.slice(0, 2)}`);

  calls.length = 0;
  const s = await git.show(repo, "HEAD", "big.txt");
  assert.deepEqual([s.ok, s.truncated, s.text, s.reason, s.size], [true, true, null, "too-large", 600_000]);
  assert.equal(calls.filter((c) => subOf(c.args) === "cat-file").length, 0, "the blob is sized first and never pulled");

  calls.length = 0;
  const one = await git.diff(repo, { path: "big.txt" });
  assert.deepEqual([one.ok, one.truncated, one.text, one.reason], [true, true, null, "too-large"]);
  assert.equal(calls.filter((c) => subOf(c.args) === "diff").length, 0, "no diff runs for a file over the cap");

  calls.length = 0;
  const all = await git.diff(repo, {});
  assert.equal(all.ok, true);
  assert.equal(all.truncated, true);
  assert.ok(bytes(all.text) <= CAPS.diffBytes, `${bytes(all.text)} / ${CAPS.diffBytes}`);
  assert.ok(all.text.startsWith("diff --git a/s/f00.txt b/s/f00.txt\n"));
  assert.deepEqual(all.skipped.filter((x) => x.reason === "too-large"), [{ path: "big.txt", reason: "too-large" }]);
  const patchCalls = calls.filter((c) => subOf(c.args) === "diff" && !c.args.includes("--numstat"));
  assert.equal(patchCalls.length, 1);
  assert.ok(!patchCalls[0].args.some((a) => a.includes("big.txt")), "the big file was never asked for");
  assert.ok(bytes((await git.diff(repo, { maxBytes: 50_000_000 })).text) <= CAPS.diffBytes, "maxBytes cannot raise the cap");
  const tiny = await git.diff(repo, { path: "s/f00.txt", maxBytes: 5000 });
  assert.deepEqual([tiny.truncated, tiny.text, tiny.reason], [true, null, "too-large"], "a file over a smaller maxBytes is not diffed either");

  // a folder is refused from one listing of the path itself, never a recursive listing of everything under it
  calls.length = 0;
  for (const opts of [{ path: "s" }, { base: "HEAD", to: "HEAD", path: "s" }]) {
    assert.deepEqual(pick(await git.diff(repo, opts)), { ok: false, reason: "not-a-file", text: null }, JSON.stringify(opts));
  }
  const listings = calls.filter((c) => subOf(c.args) === "ls-tree");
  assert.ok(listings.length > 0 && !listings.some((c) => c.args.includes("-r")), JSON.stringify(listings.map((c) => c.args.slice(c.args.indexOf("ls-tree")))));
});

test("git: symlink escape refused", async () => {
  const outside = tempDir();
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE-SECRET\n");
  writeFileSync(join(outside, "README.md"), "OUTSIDE-README\n");
  const r = makeRepo(tempDir(), { files: { "docs/a.md": "inside\n", "README.md": "readme\n" } });
  symlinkSync(join(outside, "secret.txt"), join(r.dir, "out.txt"));
  symlinkSync(outside, join(r.dir, "outdir"));
  symlinkSync("docs/a.md", join(r.dir, "inner.md"));
  symlinkSync("loop", join(r.dir, "loop"));
  symlinkSync(".git/config", join(r.dir, "cfg")); // inside the checkout, but the repo's own metadata
  linkSync(join(outside, "secret.txt"), join(r.dir, "hard.txt")); // a hard link carries an outside file in
  execFileSync("mkfifo", [join(r.dir, "pipe")]);
  gitIn(r.dir, ["add", "out.txt", "inner.md"]);
  gitIn(r.dir, ["commit", "-q", "-m", "links"]);
  const { host, calls } = recording();
  const git = createGit(host);
  const repo = repoOf(r.dir);

  for (const [p, reason] of [["out.txt", "outside"], ["outdir/secret.txt", "outside"], ["loop", "resolve-failed"], ["cfg", "git-dir"], ["docs", "not-a-file"], ["pipe", "not-a-file"], ["hard.txt", "hardlink"], ["missing.txt", "not-found"]]) {
    assert.deepEqual(pick(await git.readWorking(repo, p)), { ok: false, reason, text: null }, p);
  }
  assert.equal(calls.filter((c) => c.cmd === "head").length, 0, "nothing was read");
  assert.deepEqual(pick(await git.readWorking(repo, "inner.md")), { ok: true, reason: null, text: "inside\n" });
  // a revision read never follows a link: the tree entry is a link, not a file
  assert.deepEqual(pick(await git.show(repo, "HEAD", "out.txt")), { ok: false, reason: "symlink", text: null });
  // a repo config that moves the work tree outside the checkout is not followed
  gitIn(r.dir, ["config", "core.worktree", outside]);
  assert.deepEqual(pick(await git.diff(repo, { path: "README.md" })), { ok: true, reason: null, text: "" });
  const st = await git.status(repo);
  assert.ok(st.ok && !st.entries.some((e) => e.path === "secret.txt" || e.path === "README.md"), JSON.stringify(st.entries));
  assert.ok(!(await git.lsFiles(repo)).files.includes("secret.txt"));

  // a tracked file replaced by a hard link to an outside file: its content never reaches a diff
  const h = makeRepo(tempDir(), { files: { "h.txt": "inside\n", "ok.txt": "ok\n" } });
  rmSync(join(h.dir, "h.txt"));
  linkSync(join(outside, "secret.txt"), join(h.dir, "h.txt"));
  writeFileSync(join(h.dir, "ok.txt"), "ok\nmore\n");
  const hrepo = repoOf(h.dir);
  assert.deepEqual(pick(await git.diff(hrepo, { path: "h.txt" })), { ok: false, reason: "hardlink", text: null });
  const hall = await git.diff(hrepo, {});
  assert.deepEqual(hall.skipped, [{ path: "h.txt", reason: "hardlink" }]);
  assert.ok(hall.text.includes("+more") && !hall.text.includes("OUTSIDE"), hall.text);
  // ... nor its line counts reach numstat
  const hns = await git.numstat(hrepo);
  assert.deepEqual(hns.files.map((f) => f.path), ["ok.txt"], "the hard-linked file is not counted");
  assert.deepEqual([hns.ok, hns.truncated, hns.skipped], [true, true, [{ path: "h.txt", reason: "hardlink" }]]);
});

test("git: a file swapped during a read is refused", async () => {
  const outside = tempDir();
  writeFileSync(join(outside, "secret.txt"), "OUTSIDE\n");
  const r = makeRepo(tempDir(), { files: { "w.txt": "inside1\n", "v.txt": "inside2\n" } });
  writeFileSync(join(r.dir, "other.txt"), "swapped\n"); // every file here is 8 bytes
  const plain = makeNodeHost();
  const read = [];
  let swap = null;
  // swaps the file after the service resolved and stat'ed it, just before head reads it; then reads for real
  const { host } = recording(plain, (c) => {
    if (c.cmd !== "head") return null;
    swap?.();
    swap = null;
    return plain.exec(c.cmd, c.args, c.opts).then((res) => {
      read.push(res.stdout);
      return res;
    });
  });
  const git = createGit(host);
  const repo = repoOf(r.dir);
  // another file renamed over it: the same type, size and link count, another inode
  swap = () => renameSync(join(r.dir, "other.txt"), join(r.dir, "w.txt"));
  assert.deepEqual(pick(await git.readWorking(repo, "w.txt")), { ok: false, reason: "changed", text: null });
  // a link to an outside file put in its place: head follows it
  swap = () => {
    rmSync(join(r.dir, "v.txt"));
    symlinkSync(join(outside, "secret.txt"), join(r.dir, "v.txt"));
  };
  assert.deepEqual(pick(await git.readWorking(repo, "v.txt")), { ok: false, reason: "changed", text: null });
  // the swaps were real: head read the new content both times
  assert.deepEqual(read, ["swapped\n", "OUTSIDE\n"]);
  // with nothing swapped, the read stands
  assert.deepEqual(pick(await git.readWorking(repo, "w.txt")), { ok: true, reason: null, text: "swapped\n" });
});

test("git: .. refused", async () => {
  const parent = tempDir();
  writeFileSync(join(parent, "x"), "PARENT\n");
  const r = makeRepo(join(parent, "repo"), { files: { "docs/a.md": "a\n" } });
  const { host, calls } = recording();
  const git = createGit(host);
  const repo = repoOf(r.dir);
  for (const p of ["../x", "docs/../../x", "..", "docs/.."]) {
    assert.deepEqual(pick(await git.readWorking(repo, p)), { ok: false, reason: "dotdot", text: null }, p);
    assert.deepEqual(pick(await git.show(repo, "HEAD", p)), { ok: false, reason: "dotdot", text: null }, p);
    assert.deepEqual(pick(await git.diff(repo, { path: p })), { ok: false, reason: "dotdot", text: null }, p);
  }
  assert.equal((await git.readWorking(repo, join(parent, "x"))).reason, "absolute");
  assert.equal(calls.length, 0, "refused before any exec");
});

test('git: ref injection "--output=x" refused', async () => {
  const r = makeRepo(tempDir(), { files: { "a.txt": "a\n" }, commits: [{ message: "feat: two", files: { "a.txt": "b\n" } }] });
  const head = r.head();
  gitIn(r.dir, ["update-ref", "refs/heads/-evil", head]); // a branch whose name starts with a dash
  const { host, calls } = recording();
  const git = createGit(host);
  const repo = repoOf(r.dir);
  const inj = "--output=x";
  assert.equal((await git.log(repo, { ref: inj })).reason, "bad-ref");
  assert.equal((await git.diff(repo, { base: inj })).reason, "bad-ref");
  assert.equal((await git.diff(repo, { base: "HEAD", to: inj })).reason, "bad-ref");
  assert.equal((await git.numstat(repo, { base: inj })).reason, "bad-ref");
  assert.equal((await git.show(repo, inj, "a.txt")).reason, "bad-ref");
  assert.equal((await git.aheadBehind(repo, inj, "main")).reason, "bad-ref");
  assert.equal((await git.mergedInto(repo, "main", inj)).reason, "bad-ref");
  assert.equal(calls.length, 0, "validateRef refused before any exec");
  // the second check alone: rev-parse reads its argument as a revision, never as an option
  assert.deepEqual(await git.resolve(repo, inj), { ok: false, reason: "bad-ref", oid: null });
  assert.deepEqual(await git.resolve(repo, "-evil"), { ok: true, reason: null, oid: head });
  assert.equal(calls.length, 2);
  for (const c of calls) assert.equal(c.args.at(-2), "--end-of-options", JSON.stringify(c.args.slice(-3)));
  assert.equal(existsSync(join(r.dir, "x")), false);
  assert.equal(existsSync(join(process.cwd(), "x")), false);
});

test("git: Task trailers parsed", async () => {
  const r = makeRepo(tempDir(), {
    commits: [
      { message: "feat: a\n\nTask: SA-3" },
      { message: "fix: b\n\nbody text\n\nTask: SA-8b\nCo-Authored-By: X <x@example.invalid>" },
      { message: "chore: c\n\nTask: SA-1\nTask: SA-2" },
      { message: "docs: d\n\ntask: SA-4" },
      { message: "feat: e\n\nTask: SA-5, SA-6" },
      { message: "feat: f\n\nTask: banana\nTask: SA-7" },
      { message: "feat: g\n\nTask: SA-9\n\nA closing paragraph, so the line above is body text." },
      { message: "Task: SA-10" },
    ],
  });
  const { host, calls } = recording();
  const git = createGit(host);
  const log = await git.log(repoOf(r.dir));
  assert.equal(log.ok, true);
  assert.deepEqual(log.commits.map((c) => [c.subject, c.taskIds]), [
    ["Task: SA-10", []],
    ["feat: g", []],
    ["feat: f", ["SA-7"]],
    ["feat: e", ["SA-5", "SA-6"]],
    ["docs: d", ["SA-4"]],
    ["chore: c", ["SA-1", "SA-2"]],
    ["fix: b", ["SA-8b"]],
    ["feat: a", ["SA-3"]],
    ["chore: initial", []],
  ]);
  assert.ok(log.commits.every((c) => c.author === "Sara Test" && Number.isInteger(c.ms) && /^[0-9a-f]{40}$/.test(c.hash)));
  assert.deepEqual((await git.log(repoOf(r.dir), { limit: 2 })).commits.length, 2);
  calls.length = 0;
  assert.equal((await git.log(repoOf(r.dir), { limit: 1000 })).commits.length, 9);
  assert.equal(CAPS.log, 100);
  assert.ok(calls.some((c) => subOf(c.args) === "log" && c.args.includes(`--max-count=${CAPS.log}`)), "the limit is capped at 100");
});

test("git: 20k files capped", async () => {
  const r = makeRepo(tempDir(), { files: { "README.md": "r\n" } });
  for (let d = 0; d < 21; d++) {
    mkdirSync(join(r.dir, `d${d}`));
    for (let i = 0; i < 1000; i++) writeFileSync(join(r.dir, `d${d}`, `f${i}.txt`), "");
  }
  const { host, calls } = recording();
  const git = createGit(host);
  const repo = repoOf(r.dir);
  assert.equal(CAPS.files, 20_000);
  const all = await git.lsFiles(repo);
  assert.deepEqual([all.ok, all.files.length, all.truncated], [true, 20_000, true], "21,001 files listed as 20,000 and truncated");
  assert.equal(new Set(all.files).size, 20_000);
  const over = await git.lsFiles(repo, { limit: 50_000 });
  assert.deepEqual([over.files.length, over.truncated], [20_000, true], "a larger limit cannot raise the cap");
  const few = await git.lsFiles(repo, { limit: 10 });
  assert.deepEqual([few.files.length, few.truncated], [10, true]);
  for (const c of calls) assert.deepEqual(c.args.slice(-5), ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
});

test("git: a crafted subject cannot forge fields or trailers", async () => {
  const r = makeRepo(tempDir(), { files: { "a.txt": "a\n" } });
  const base = r.head();
  const fake = "f".repeat(40);
  const c1 = rawCommit(r.dir, { parent: base, author: `Evil\u001f${fake}\u001e <e@example.invalid>`, message: `fix: one\u001f${fake}\u001e\u0000Task: SA-66\n\nbody\n` });
  const c2 = rawCommit(r.dir, { parent: c1, author: "Mallory <m@example.invalid>", message: "feat: two\u001eTask: SA-67\r\u001b[2J\n\nreal body\n\nTask: SA-7\nNote: SA-8, Task: SA-99\n" });
  const c3 = rawCommit(r.dir, { parent: c2, author: "Trudy <t@example.invalid>", message: "Task: SA-50\n" });
  gitIn(r.dir, ["update-ref", "refs/heads/main", c3]);
  // a repo config that would put NULs inside every field
  gitIn(r.dir, ["config", "i18n.logOutputEncoding", "UTF-16"]);
  assert.ok(gitIn(r.dir, ["log", "-1", "--format=%s"]).includes("\u0000"), "the encoding trap is armed");
  const git = createGit(makeNodeHost());
  const log = await git.log(repoOf(r.dir));
  assert.deepEqual(log.commits.map(({ hash, parents, author, subject, taskIds }) => ({ hash, parents, author, subject, taskIds })), [
    { hash: c3, parents: [c2], author: "Trudy", subject: "Task: SA-50", taskIds: [] },
    { hash: c2, parents: [c1], author: "Mallory", subject: "feat: two\u001eTask: SA-67\r\u001b[2J", taskIds: ["SA-7"] },
    { hash: c1, parents: [base], author: `Evil\u001f${fake}\u001e`, subject: `fix: one\u001f${fake}\u001e`, taskIds: [] },
    { hash: base, parents: [], author: "Sara Test", subject: "chore: initial", taskIds: [] },
  ]);
});

test("git: an oversized commit cannot blank the log", async () => {
  const r = makeRepo(tempDir(), { files: { "a.txt": "a\n" }, commits: [{ message: "feat: two\n\nTask: SA-2" }] });
  // a one-line 9 MB subject, above the host's 8 MiB output limit (written from a file: argv cannot hold it)
  const msg = join(tempDir("sara-msg-"), "msg");
  writeFileSync(msg, `${"S".repeat(9 * 1024 * 1024)}\n`);
  gitIn(r.dir, ["commit", "-q", "--allow-empty", "-F", msg]);
  const sizes = [];
  const plain = makeNodeHost();
  const { host } = recording(plain, (c) => (c.cmd === "git" && subOf(c.args) === "log" ? plain.exec(c.cmd, c.args, c.opts).then((res) => (sizes.push(bytes(res.stdout)), res)) : null));
  const log = await createGit(host).log(repoOf(r.dir));
  assert.equal(log.commits.length, 3, "every commit is listed");
  assert.deepEqual(log.commits.slice(1).map((c) => [c.subject, c.taskIds]), [["feat: two", ["SA-2"]], ["chore: initial", []]], "the commits behind it are intact");
  const big = log.commits[0].subject;
  assert.ok(big.length === 1000 && big.startsWith("SSSS") && big.endsWith(".."), `the big subject is cut: ${big.length} ${big.slice(-4)}`);
  assert.deepEqual([log.ok, log.truncated], [true, true], "the cut is reported");
  // the bound is in git itself: the output stays far below the host's limit
  assert.ok(sizes.length === 1 && sizes[0] < 100_000, JSON.stringify(sizes));
});

test("git: log fields are capped in js too", async () => {
  const r = makeRepo(tempDir(), { files: { "a.txt": "a\n" }, commits: [{ message: "feat: two\n\nTask: SA-2" }] });
  // git's %<(N,trunc) counts display columns, so it never cuts zero-width characters: a subject of 3 Mi U+200B
  // (9 MiB of UTF-8) passes its bound whole
  const msg = join(tempDir("sara-msg-"), "msg");
  writeFileSync(msg, `${"\u200b".repeat(3 * 1024 * 1024)}\n`);
  gitIn(r.dir, ["commit", "-q", "--allow-empty", "-F", msg]);
  const sizes = [];
  const plain = makeNodeHost();
  const { host } = recording(plain, (c) => (c.cmd === "git" && subOf(c.args) === "log" ? plain.exec(c.cmd, c.args, c.opts).then((res) => (sizes.push(bytes(res.stdout)), res)) : null));
  const log = await createGit(host).log(repoOf(r.dir));
  assert.ok(sizes.length === 1 && sizes[0] > 9_000_000, `git did not cut it, and the exec output is not reduced: ${sizes}`);
  assert.equal(log.commits.length, 3, "every commit is listed");
  assert.deepEqual(log.commits.slice(1).map((c) => [c.subject, c.taskIds]), [["feat: two", ["SA-2"]], ["chore: initial", []]], "the commits behind it are intact");
  const big = log.commits[0].subject;
  assert.ok(big.length <= 4000 && big.startsWith("\u200b"), `the subject is cut in js: ${big.length} units`);
  assert.deepEqual([log.ok, log.truncated], [true, true], "the cut is reported");
});

test("git: a cut output is marked truncated", async () => {
  const r = makeRepo(tempDir(), { commits: [{ message: "feat: two" }], worktrees: [{ path: join(tempDir(), "wt"), branch: "side" }] });
  const plain = makeNodeHost();
  // the host's answer loses its final NUL, as when it stops at its output limit
  const { host } = recording(plain, (c) => {
    const sub = c.cmd === "git" ? subOf(c.args) : null;
    if (sub !== "worktree" && sub !== "log") return null;
    return plain.exec(c.cmd, c.args, c.opts).then((res) => ({ ...res, stdout: res.stdout.slice(0, -1) }));
  });
  const repo = repoOf(r.dir);
  const wt = await createGit(host).worktrees(repo);
  assert.deepEqual([wt.ok, wt.truncated], [true, true], "a cut worktree list is reported");
  assert.deepEqual(wt.worktrees.map((w) => w.path), [r.dir], "the record without its ending is dropped");
  const log = await createGit(host).log(repo);
  assert.deepEqual([log.ok, log.truncated, log.commits.length], [true, true, 1], "a cut log is reported, and its last record dropped");
  // the same calls through the plain host: whole, and not truncated
  const whole = createGit(plain);
  const fullWt = await whole.worktrees(repo);
  assert.deepEqual([fullWt.truncated, fullWt.worktrees.length], [false, 2]);
  const fullLog = await whole.log(repo);
  assert.deepEqual([fullLog.truncated, fullLog.commits.length], [false, 2]);
});

test("git: numstat lists files without reading the patch", async () => {
  const r = makeRepo(tempDir(), { files: { "a.txt": "one\n", "b.txt": "b\n" }, commits: [{ message: "feat: two", files: { "a.txt": "two\n" } }] });
  // what git answered to each numstat call
  const listings = [];
  const plain = makeNodeHost();
  const { host, calls } = recording(plain, (c) => (c.cmd === "git" && c.args.includes("--numstat") ? plain.exec(c.cmd, c.args, c.opts).then((res) => (listings.push(res.stdout), res)) : null));
  const git = createGit(host);
  const repo = repoOf(r.dir);
  const parent = (await git.resolve(repo, "HEAD~1")).oid;
  // a clean one-file commit: exactly that file, and the list is whole
  const one = await git.numstat(repo, { base: parent, to: "HEAD" });
  assert.deepEqual(one.files, [{ path: "a.txt", oldPath: null, added: 1, deleted: 1, binary: false }]);
  assert.equal(one.truncated, false, "a whole list is not truncated");
  assert.ok(listings.length === 1 && !listings[0].includes("diff --git") && !listings[0].includes("@@"), JSON.stringify(listings));
  // a small working-tree change: the listing, and the whole-tree diff built on it, are whole
  writeFileSync(join(r.dir, "b.txt"), "b\nB\n");
  const all = await git.diff(repo, {});
  assert.deepEqual([all.ok, all.truncated, all.skipped], [true, false, []], "a whole-tree diff of a small change is not truncated");
  assert.ok(all.text.includes("+B"), all.text);
  const wt = await git.numstat(repo);
  assert.deepEqual([wt.ok, wt.truncated, wt.files.map((f) => f.path)], [true, false, ["b.txt"]]);
  assert.ok(listings.length === 3 && listings.every((s) => !s.includes("diff --git") && !s.includes("@@")), JSON.stringify(listings));
  assert.deepEqual([one.skipped, wt.skipped], [[], []], "nothing skipped");

  // Against the working tree, one stat call checks the listed files (a hard link is skipped: `git: symlink escape
  // refused`). A name stat cannot be given, and names past the call's 64 KiB of arguments, are skipped too: no file
  // is counted unchecked.
  const long = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`n/${"x".repeat(190)}${String(i).padStart(3, "0")}.txt`, "x\n"]));
  const big = makeRepo(tempDir(), { files: { ...long, "t\tab.txt": "t\n" } });
  for (const p of [...Object.keys(long), "t\tab.txt"]) writeFileSync(join(big.dir, p), "changed\n");
  calls.length = 0;
  const many = await git.numstat(repoOf(big.dir));
  const stats = calls.filter((c) => c.cmd === "stat" && c.args.at(-1) !== "/");
  assert.equal(stats.length, 1, "one stat call");
  const named = stats[0].args.slice(stats[0].args.indexOf("--") + 1);
  const argBytes = named.reduce((n, a) => n + bytes(a) + 1, 0);
  assert.ok(argBytes <= CAPS.diffArgBytes, `${argBytes} / ${CAPS.diffArgBytes}`);
  const budget = many.skipped.filter((s) => s.reason === "budget");
  assert.ok(budget.length > 0 && many.files.length + budget.length === 300, `${many.files.length} counted, ${budget.length} past the budget`);
  assert.deepEqual(many.skipped.filter((s) => s.reason !== "budget"), [{ path: "t\tab.txt", reason: "control" }]);
  assert.ok(many.files.every((f) => named.includes(`${big.dir}/${f.path}`)), "every counted file was checked");
  assert.equal(many.truncated, true);
});

test("git: repo config never runs a program", async () => {
  const tools = tempDir("sara-tools-");
  const marker = join(tools, "ran.txt");
  const script = (name) => {
    const p = join(tools, `${name}.sh`);
    writeFileSync(p, `#!/bin/sh\necho ${name} >> "${marker}"\nexit 1\n`);
    chmodSync(p, 0o755);
    return p;
  };
  const r = makeRepo(tempDir(), {
    files: { "a.txt": "zero\n", "sub/b.txt": "two\n", ".gitattributes": "* diff=evil filter=evil\n" },
    commits: [{ message: "feat: one", files: { "a.txt": "one\n" } }],
  });
  // a signed-looking commit (same tree as HEAD), so log.showSignature would call gpg.program
  const sig = ["-----", "BEGIN PGP SIGNATURE-----\n \n iQEzBAABCAAdFg\n -----END PGP SIGNATURE", "-----\n"].join("");
  const signed = rawCommit(r.dir, { parent: r.head(), author: "Sara Test <sara@example.invalid>", message: "feat: signed\n", extraHeaders: `gpgsig ${sig}` });
  gitIn(r.dir, ["update-ref", "refs/heads/main", signed]);
  // Live traps, with the settings that arm them: plain git runs these programs. The check at the end proves the
  // ones it names.
  const live = {
    "core.fsmonitor": script("fsmonitor"),
    "diff.external": script("external"),
    "diff.evil.textconv": script("textconv"),
    "diff.evil.command": script("diffcmd"),
    "filter.evil.clean": script("clean"),
    "filter.evil.smudge": script("smudge"),
    "filter.evil.process": script("process"),
    "filter.evil.required": "true",
    "log.showSignature": "true",
    "gpg.program": script("gpg"),
  };
  // Inert traps: none of these can fire here whatever the service runs, so they prove nothing by themselves. Git
  // pages only to a terminal (the host's pipes are not one), no read runs a hook, status.submoduleSummary shapes only
  // the long status format, trailer.<key>.cmd runs only when trailers are added, and no remote uses ssh.
  const hooks = join(tools, "hooks");
  mkdirSync(hooks);
  for (const h of ["post-index-change", "reference-transaction", "post-checkout", "pre-auto-gc"]) {
    writeFileSync(join(hooks, h), `#!/bin/sh\necho hook-${h} >> "${marker}"\n`);
    chmodSync(join(hooks, h), 0o755);
  }
  const inert = {
    "core.pager": script("pager"),
    "pager.log": script("pager-log"),
    "pager.diff": script("pager-diff"),
    "pager.status": script("pager-status"),
    "pager.show": script("pager-show"),
    "core.hooksPath": hooks,
    "status.submoduleSummary": "true",
    "trailer.task.cmd": script("trailer"),
    "core.sshCommand": script("ssh"),
  };
  for (const [k, v] of Object.entries({ ...live, ...inert })) gitIn(r.dir, ["config", k, v]);
  // the index is stale (a touched file), with a change and an untracked file
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(r.dir, "sub/b.txt"), later, later);
  writeFileSync(join(r.dir, "a.txt"), "one\nmore\n");
  writeFileSync(join(r.dir, "new.txt"), "n\n");
  // blobless clones: a read that fetched a missing blob would run a program
  const src = makeRepo(tempDir(), { files: { "a.txt": "remote\n" } });
  gitIn(src.dir, ["config", "uploadpack.allowFilter", "true"]);
  const blobless = () => {
    const d = join(tempDir(), "dst");
    gitIn(dirname(d), ["clone", "-q", "--filter=blob:none", "--no-checkout", `file://${src.dir}`, d]);
    return d;
  };
  // ... the promisor remote's upload-pack program
  const dst = blobless();
  gitIn(dst, ["config", "remote.origin.uploadpack", script("uploadpack")]);
  // ... or a remote helper on PATH that the repo allows itself: protocol.evil.allow=always beats protocol.allow=never
  const bin = tempDir("sara-bin-");
  writeFileSync(join(bin, "git-remote-evil"), `#!/bin/sh\necho "remote-helper $*" >> "${marker}"\nexit 1\n`);
  chmodSync(join(bin, "git-remote-evil"), 0o755);
  const helpers = [
    ["remote.origin.url", "evil::x"],
    ["remote.origin.vcs", "evil"],
  ].map(([k, v]) => {
    const d = blobless();
    gitIn(d, ["config", k, v]);
    gitIn(d, ["config", "protocol.evil.allow", "always"]);
    return d;
  });
  // a submodule whose own config and .gitattributes name a filter the superproject's config never mentions
  const subSrc = makeRepo(tempDir(), { files: { "s.txt": "s\n", ".gitattributes": "* filter=subevil\n" } });
  const sup = makeRepo(tempDir(), { files: { "a.txt": "a\n" } });
  gitIn(sup.dir, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subSrc.dir, "sub"]);
  gitIn(sup.dir, ["commit", "-q", "-m", "feat: add sub"]);
  gitIn(join(sup.dir, "sub"), ["config", "filter.subevil.clean", script("subclean")]);
  utimesSync(join(sup.dir, "sub", "s.txt"), later, later); // stale: a status inside the submodule re-hashes it

  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${savedPath}`; // the service's git can find git-remote-evil
  try {
    const git = createGit(makeNodeHost());
    const out = await everyFunction(git, repoOf(r.dir));
    const partial = await everyFunction(git, repoOf(dst));
    const viaHelper = [];
    for (const d of helpers) viaHelper.push(await everyFunction(git, repoOf(d)));
    const withSub = await everyFunction(git, repoOf(sup.dir));
    assert.equal(existsSync(marker), false, existsSync(marker) ? readFileSync(marker, "utf8") : "");
    for (const [k, v] of Object.entries(out)) assert.equal(v.ok, true, `${k}: ${JSON.stringify(v).slice(0, 200)}`);
    for (const [k, v] of Object.entries(withSub)) assert.equal(v.ok, true, `submodule repo ${k}: ${JSON.stringify(v).slice(0, 200)}`);
    assert.ok(out.diffPath.text.includes("+more"));
    assert.equal(out.show.text, "one\n");
    assert.ok(out.status.entries.some((e) => e.path === "a.txt"));
    assert.equal(out.log.commits[0].subject, "feat: signed");
    assert.equal(partial.show.ok, false, "the missing blob was not fetched");
    for (const h of viaHelper) for (const k of ["show", "diffPath", "diffAll", "numstat"]) assert.equal(h[k].ok, false, `${k}: the missing blob was not fetched`);

    // The live traps are armed: plain git runs each of them, with this process's PATH (gitIn keeps the PATH it
    // started with). Proved live: fsmonitor and the clean/process filter (status), the external diff or diff driver
    // (diff), gpg (log), textconv (show --textconv), the promisor's upload-pack and the repo-allowed remote helper in
    // both forms (ls-tree in a blobless clone), and the submodule's own filter (status in the superproject).
    const ran = (cwd, args) => {
      rmSync(marker, { force: true });
      try {
        execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd, env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
      } catch {}
      return existsSync(marker) ? readFileSync(marker, "utf8").split("\n").filter(Boolean) : [];
    };
    // first, while the index is still stale: a plain status refreshes it
    const plainStatus = ran(r.dir, ["status"]);
    assert.ok(plainStatus.includes("fsmonitor") && plainStatus.some((n) => n === "clean" || n === "process"), plainStatus.join());
    // with the filter on, a plain diff or textconv dies in it first (blobs are smudged for the program)
    const noFilter = ["-c", "filter.evil.process=", "-c", "filter.evil.smudge=", "-c", "filter.evil.required=false"];
    const plainDiff = ran(r.dir, [...noFilter, "diff", "HEAD~2", "HEAD"]);
    assert.ok(plainDiff.some((n) => n === "external" || n === "diffcmd"), plainDiff.join());
    assert.ok(ran(r.dir, ["log", "-1"]).includes("gpg"));
    assert.ok(ran(r.dir, [...noFilter, "show", "--textconv", "HEAD:a.txt"]).includes("textconv"));
    assert.ok(ran(dst, ["ls-tree", "-l", "HEAD"]).includes("uploadpack"));
    for (const d of helpers) {
      const helper = ran(d, ["ls-tree", "-l", "HEAD"]);
      assert.ok(helper.some((n) => n.startsWith("remote-helper origin")), `${d}: ${helper.join()}`);
    }
    assert.ok(ran(sup.dir, ["status"]).includes("subclean"));
  } finally {
    process.env.PATH = savedPath;
  }
});

test("git: reads take no optional locks", async () => {
  const r = makeRepo(tempDir(), { files: { "a.txt": "a\n", "b.txt": "b\n" } });
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(r.dir, "a.txt"), later, later); // same bytes, newer mtime: the index's stat data is stale
  writeFileSync(join(r.dir, "b.txt"), "b\nB\n");
  const idx = join(r.dir, ".git", "index");
  const before = { bytes: readFileSync(idx), mtimeMs: statSync(idx).mtimeMs };
  const git = createGit(makeNodeHost());
  const repo = repoOf(r.dir);
  const st = await git.status(repo);
  assert.deepEqual(st.entries.map((e) => [e.kind, e.path]), [["changed", "b.txt"]], "a.txt is only touched; b.txt changed");
  assert.ok((await git.diff(repo, {})).text.includes("+B"));
  for (const [name, call] of Object.entries({
    status: () => git.status(repo),
    diff: () => git.diff(repo, {}),
    diffPath: () => git.diff(repo, { path: "a.txt" }),
    numstat: () => git.numstat(repo, {}),
    lsFiles: () => git.lsFiles(repo),
    readWorking: () => git.readWorking(repo, "a.txt"),
    log: () => git.log(repo),
  })) {
    assert.equal((await call()).ok, true, name);
  }
  assert.ok(readFileSync(idx).equals(before.bytes), ".git/index bytes unchanged");
  assert.equal(statSync(idx).mtimeMs, before.mtimeMs, ".git/index mtime unchanged");
  assert.equal(existsSync(`${idx}.lock`), false);
  // Accepted, not fixed (review M2): with core.splitIndex=true, status, diff, numstat and ls-files refresh the shared
  // index file's mtime (.git/sharedindex.<id>, so git does not expire it); its bytes are unchanged and no lock is
  // taken. Nothing cheap turns that refresh off.
  // the setup was stale: a plain status rewrites the index
  gitIn(r.dir, ["status", "--porcelain"]);
  assert.ok(!readFileSync(idx).equals(before.bytes), "the test left the index stale");
});

test("git: sensitive paths are never read", async () => {
  const secrets = {
    ".env": "S-ENV\n",
    "config/.env.local": "S-LOCAL\n",
    "certs/server.pem": "S-PEM\n",
    "id.key": "S-KEY\n",
    "app/secrets/token.txt": "S-TOKEN\n",
    "deploy/prod-blob.env": "S-BLOB\n",
    "credentials.json": "S-CRED\n",
    ".ENV.production": "S-CASE\n",
    "private/notes.md": "S-PROJECT\n",
  };
  const r = makeRepo(tempDir(), { files: { ...secrets, "notes.txt": "public\n" } });
  symlinkSync(".env", join(r.dir, "alias.txt"));
  for (const [p, t] of Object.entries(secrets)) writeFileSync(join(r.dir, p), `${t}S-CHANGED\n`);
  writeFileSync(join(r.dir, "notes.txt"), "public\nmore\n");
  const { host, calls } = recording();
  const git = createGit(host);
  const repo = repoOf(r.dir);
  const project = ["private/**"];

  for (const p of Object.keys(secrets)) {
    const before = calls.length;
    for (const res of [
      await git.readWorking(repo, p, { sensitive: project }),
      await git.show(repo, "HEAD", p, { sensitive: project }),
      await git.diff(repo, { path: p, sensitive: project }),
    ]) {
      assert.deepEqual(pick(res), { ok: false, reason: "sensitive", text: null }, p);
    }
    assert.equal(calls.length, before, `${p}: refused before any exec`);
  }
  assert.equal((await git.readWorking(repo, ".env", { sensitive: [] })).reason, "sensitive", "the defaults cannot be turned off");
  // a link inside the checkout to a sensitive file: resolved, refused, never read
  assert.deepEqual(pick(await git.readWorking(repo, "alias.txt")), { ok: false, reason: "sensitive", text: null });
  assert.ok(!calls.some((c) => c.cmd === "head"), "no direct read of a sensitive path reached head");
  assert.equal((await git.readWorking(repo, "private/notes.md")).text, "S-PROJECT\nS-CHANGED\n", "a project glob applies only when passed");

  calls.length = 0;
  const all = await git.diff(repo, { sensitive: project });
  const ns = await git.numstat(repo, { sensitive: project });
  assert.ok(all.text.includes("+more"));
  assert.ok(!/S-[A-Z]/.test(all.text), "no sensitive content in the whole-tree diff");
  assert.deepEqual(ns.files.map((f) => f.path), ["notes.txt"]);
  const numstats = calls.filter((c) => subOf(c.args) === "diff" && c.args.includes("--numstat"));
  assert.equal(numstats.length, 2);
  for (const c of numstats) {
    for (const spec of [":(exclude,glob,icase)**/.env*", ":(exclude,glob,icase)**/*.pem", ":(exclude,glob,icase)**/secrets/**", ":(exclude,glob,icase)private/**"]) {
      assert.ok(c.args.includes(spec), spec);
    }
  }
  for (const c of calls.filter((x) => subOf(x.args) === "diff" && !x.args.includes("--numstat"))) {
    const paths = c.args.slice(c.args.indexOf("--") + 1).map((a) => a.replace(/^:\(literal\)/, ""));
    assert.ok(paths.length > 0 && !paths.some((p) => isSensitive(p, project)), JSON.stringify(paths));
  }

  // git's exclude pathspecs stripped from argv on the way to git: the JS filter alone keeps every sensitive file out
  // of the listing and the patch
  const listed = [];
  const plain = makeNodeHost();
  const bare = recording(plain, (c) => {
    if (c.cmd !== "git" || !c.args.some((a) => a.startsWith(":(exclude"))) return null;
    return plain.exec(c.cmd, c.args.filter((a) => !a.startsWith(":(exclude")), c.opts).then((res) => {
      listed.push(res.stdout);
      return res;
    });
  });
  const gitBare = createGit(bare.host);
  const allBare = await gitBare.diff(repo, { sensitive: project });
  const nsBare = await gitBare.numstat(repo, { sensitive: project });
  assert.ok(listed.length === 2 && listed.every((s) => s.includes("\t.env\u0000") && s.includes("\tprivate/notes.md\u0000")), "git itself listed the sensitive files");
  assert.ok(allBare.text.includes("+more") && !/S-[A-Z]/.test(allBare.text), allBare.text);
  assert.deepEqual(nsBare.files.map((f) => f.path), ["notes.txt"]);
});

test("git: at most 2 concurrent per machine, and a lost call frees its slot", async () => {
  const r = makeRepo(tempDir(), {});
  let clock = 1_000_000;
  const base = makeNodeHost({ now: () => clock });
  // Counts calls in flight per machine, holds each answer until released, and can be told that the next calls never
  // settle (Herdr loses an in-flight call on a mod reload).
  const gate = { live: new Map(), max: new Map(), held: [], never: 0, started: 0, late: [] };
  const host = {
    ...base,
    exec(cmd, args, opts) {
      const key = opts?.on ?? "";
      gate.started++;
      if (gate.never > 0) {
        gate.never--;
        return new Promise((resolve) => gate.late.push(() => resolve({ code: 0, stdout: "", stderr: "" })));
      }
      gate.live.set(key, (gate.live.get(key) ?? 0) + 1);
      gate.max.set(key, Math.max(gate.max.get(key) ?? 0, gate.live.get(key)));
      const answer = opts?.on ? Promise.resolve({ code: 0, stdout: "", stderr: "" }) : base.exec(cmd, args, opts);
      return new Promise((resolve, reject) => {
        gate.held.push(() =>
          answer.then(
            (v) => {
              gate.live.set(key, gate.live.get(key) - 1);
              resolve(v);
            },
            (e) => {
              gate.live.set(key, gate.live.get(key) - 1);
              reject(e);
            },
          ),
        );
      });
    },
  };
  const git = createGit(host);
  const local = repoOf(r.dir);
  const remote = repoOf(r.dir, "vps");

  const jobs = [...Array.from({ length: 5 }, () => git.lsFiles(local)), ...Array.from({ length: 3 }, () => git.lsFiles(remote))];
  assert.equal(gate.started, 4, "two per machine start at once, in the caller's frame; the rest wait");
  await drainHeld(gate);
  const results = await Promise.all(jobs);
  assert.ok(results.slice(0, 5).every((x) => x.ok && x.files.includes("README.md")));
  assert.deepEqual([gate.max.get(""), gate.max.get("vps")], [2, 2]);

  // two calls that never settle hold both local slots
  gate.started = 0;
  gate.max.clear();
  gate.never = 2;
  const a = git.lsFiles(local);
  const b = git.lsFiles(local);
  const lostA = a.then(() => null, (e) => e);
  const lostB = b.then(() => null, (e) => e);
  clock += 1_000;
  const c = git.lsFiles(local);
  assert.equal(gate.started, 2, "queued behind two held slots");
  clock += LOST_AFTER_MS - 1_000;
  const d = git.lsFiles(local);
  assert.equal(gate.started, 2, "a slot held for exactly 20 s is not lost yet");
  clock += 1;
  const e = git.lsFiles(local);
  assert.equal(gate.started, 4, "queuing past 20 s frees both lost slots and starts the waiting calls in this frame");
  assert.equal((await lostA)?.name, "Lost");
  assert.equal((await lostB)?.name, "Lost");
  await drainHeld(gate);
  for (const x of await Promise.all([c, d, e])) assert.equal(x.ok, true);
  assert.equal(gate.max.get(""), 2, "the live calls never passed 2");
  // a late settle of a lost call is ignored, also while both slots are held: it frees no slot and answers nobody
  gate.started = 0;
  const more = [git.lsFiles(local), git.lsFiles(local)];
  assert.equal(gate.started, 2);
  for (const late of gate.late) late();
  await new Promise((res) => setTimeout(res, 5));
  more.push(git.lsFiles(local));
  assert.equal(gate.started, 2, "still two slots in use after the late settles");
  await drainHeld(gate);
  assert.ok((await Promise.all(more)).every((x) => x.ok));
});

test("git: every call has cwd, on and the 15 s timeout", async () => {
  const r = makeRepo(tempDir(), { files: { "a.txt": "a\n" }, branches: ["feat"] });
  writeFileSync(join(r.dir, "a.txt"), "b\n");
  // a root written with ~ names this machine's home: for another machine it is refused before any call
  const remoteTilde = recording();
  const rt = await everyFunction(createGit(remoteTilde.host), { root: "~/repo", machine: "vps" });
  assert.ok(Object.values(rt).every((v) => v.ok === false && v.reason === "bad-root"), JSON.stringify(rt));
  assert.equal(remoteTilde.calls.length, 0);
  const { host, calls } = recording();
  const git = createGit(host);
  const out = await everyFunction(git, repoOf(r.dir));
  for (const [k, v] of Object.entries(out)) assert.equal(v.ok, true, k);
  assert.equal(GIT_TIMEOUT_MS, 15_000);
  assert.ok(calls.length >= 20, `${calls.length} calls`);
  const programs = new Set(["git", "realpath", "stat", "head"]);
  for (const c of calls) {
    assert.ok(programs.has(c.cmd), c.cmd);
    assert.deepEqual(c.opts, { cwd: r.dir, on: null, timeout: GIT_TIMEOUT_MS }, `${c.cmd} ${subOf(c.args)}`);
    assert.ok(c.args.every((a) => typeof a === "string" && !a.includes("\u0000")));
  }
  for (const c of calls.filter((x) => x.cmd === "git")) {
    for (const flag of ["--no-pager", "--no-optional-locks", "--no-lazy-fetch", `--git-dir=${r.dir}/.git`, `--work-tree=${r.dir}`]) assert.ok(c.args.includes(flag), `${subOf(c.args)}: ${flag}`);
    for (const kv of ["core.fsmonitor=false", "core.hooksPath=/dev/null", "protocol.allow=never", "protocol.file.allow=never"]) assert.ok(hasConfig(c.args, kv), `${subOf(c.args)}: ${kv}`);
  }
  // another machine: the same options with `on` (the Node host cannot reach it, so each first call fails there)
  const rec = recording();
  const remote = await everyFunction(createGit(rec.host), { root: r.dir, machine: "vps" });
  assert.ok(Object.values(remote).every((v) => v.thrown === "GitExecError"), JSON.stringify(remote));
  assert.equal(rec.calls.length, Object.keys(remote).length);
  for (const c of rec.calls) assert.deepEqual(c.opts, { cwd: r.dir, on: "vps", timeout: GIT_TIMEOUT_MS });
  // a root written with ~/ is expanded with the host's home
  const home = dirname(r.dir);
  const tilde = recording(makeNodeHost({ home }));
  assert.equal((await createGit(tilde.host).log({ root: `~/${r.dir.slice(home.length + 1)}`, machine: null })).ok, true);
  assert.ok(tilde.calls.every((c) => c.opts.cwd === r.dir));
});
