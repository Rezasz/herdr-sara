// Read-only git evidence service (SA-20). Every later evidence view (Git report, Files, Activity, Prepare
// handoff) reads the owner's repos through this file, while Claude sessions work in them.
// - Argument arrays only, never a shell. Refs pass validateRef, then `rev-parse --verify --end-of-options`;
//   later commands get the resolved id. Paths pass validateRelPath and follow `--` as `:(literal)` pathspecs.
// - Read-only: every git call carries --no-optional-locks; nothing fetches, writes, or reaches the network.
// - A repo's config never runs a program: pager, fsmonitor, hooks, external diff, textconv, filters,
//   signature checks and a promisor remote's lazy fetch (--no-lazy-fetch, with every transport refused as a
//   second layer) are switched off per call.
// - Bounded: caps below; a blob or file is sized before it is read, and a working file is read with a byte limit.
// - At most PER_MACHINE calls in flight per machine; a call lost to a mod reload frees its slot after
//   LOST_AFTER_MS, the next time a call has to wait (or sweep() runs).
// Results are data ({ ok, reason, … }); a refusal or failure carries a reason code, never repo content.

import { expandHome } from "../core/model.js";
import {
  LOG_FORMAT,
  REF_FORMAT,
  cutUtf8,
  filterDriverNames,
  isBinary,
  parseConfigZ,
  parseLog,
  parseLsFilesZ,
  parseLsTreeZ,
  parseNumstatZ,
  parseRefs,
  parseStatLines,
  parseStatusV2Z,
  parseWorktreesZ,
} from "../core/gitparse.js";
import { MAX_PATH_BYTES, MAX_REF_LENGTH, excludePathspecs, isSensitive, utf8Bytes, validateGlobs, validateRef, validateRelPath } from "../core/paths.js";

export const GIT_TIMEOUT_MS = 15_000;
export const LOST_AFTER_MS = GIT_TIMEOUT_MS + 5_000;
export const PER_MACHINE = 2;
export const CAPS = Object.freeze({
  log: 100,
  diffBytes: 200_000,
  readBytes: 524_288,
  files: 20_000,
  refs: 1_000,
  worktrees: 200,
  statusEntries: 20_000,
  numstatFiles: 5_000,
  // A whole-tree diff names its files after `--`: at most this many, in at most this many argument bytes. The stat
  // that checks a working-tree numstat's files names them in at most diffArgBytes too.
  diffFiles: 200,
  diffArgBytes: 64 * 1024,
  filterDrivers: 64,
});

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const BINARY_DIFF = /^Binary files .* differ$/m;
const PROTOCOLS = ["file", "git", "ssh", "http", "https", "ext"];
// Every diff, patch or numstat: no program the repo names (external diff, textconv), no rename pairing, no submodules.
const DIFF_BASE = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=all"];
// A patch. numstat takes DIFF_BASE alone: --unified implies --patch, and with it `diff --numstat` printed the whole
// patch after its counts (git 2.54 and 2.55), so every listing read it and was reported as cut.
const DIFF_FLAGS = [...DIFF_BASE, "--src-prefix=a/", "--dst-prefix=b/", "--unified=3"];

export class Lost extends Error {
  constructor() {
    super("lost");
    this.name = "Lost";
  }
}

// The host could not run a call (it rejected: timeout, no such machine, no such program). Only names travel.
export class GitExecError extends Error {
  constructor(cause) {
    super("exec-failed");
    this.name = "GitExecError";
    this.reason = "exec-failed";
    this.causeName = typeof cause?.name === "string" ? cause.name : null;
  }
}

const cfg = (...pairs) => pairs.flatMap((kv) => ["-c", kv]);

// No network, in two layers. A blobless or partial clone fetches a missing object on demand, and that lazy fetch
// can start a program the repo names (a `<name>::` URL or remote.<r>.vcs runs git-remote-<name>) or reach the
// network: a repo's own protocol.<name>.allow=always beats the generic protocol.allow=never. So --no-lazy-fetch,
// which needs git 2.44 or later on every machine: Apple Git 2.54 here has it, and an older git rejects the option
// (exit 129), so every call there fails closed. The protocol overrides stay as the second layer.
const NO_NETWORK = ["--no-lazy-fetch", ...cfg("protocol.allow=never", ...PROTOCOLS.map((p) => `protocol.${p}.allow=never`))];

// Options in front of every git call. --git-dir/--work-tree pin the checkout: git never walks up to a parent
// repo, and a core.worktree in the repo's config cannot move the work tree outside the root.
function baseArgs(root) {
  return [
    "--no-pager",
    "--no-optional-locks",
    ...NO_NETWORK,
    `--git-dir=${root}/.git`,
    `--work-tree=${root}`,
    ...cfg(
      "core.fsmonitor=false",
      "core.hooksPath=/dev/null",
      // `git diff <commit>` rewrites the index after a stat-only change, --no-optional-locks or not (git 2.55).
      "diff.autoRefreshIndex=false",
      "core.quotePath=false",
      "color.ui=false",
      "log.showSignature=false",
      "status.submoduleSummary=false",
      "submodule.recurse=false",
      "gc.auto=0",
      "maintenance.auto=false",
    ),
  ];
}

// --- the per-machine limit ---
// One set of lanes per host object, and main.js makes one host per copy, so the real bound is PER_MACHINE calls per
// machine × the open copies that use git (kept per host, review Q3: a closed copy's lost call never blocks another).

const LANES = new WeakMap();

function laneOf(host, key) {
  let lanes = LANES.get(host);
  if (!lanes) {
    lanes = new Map();
    LANES.set(host, lanes);
  }
  let lane = lanes.get(key);
  if (!lane) {
    lane = { active: [], queue: [] };
    lanes.set(key, lane);
  }
  return lane;
}

// Starts the call in the caller's frame when its machine has a free slot; otherwise it waits in line and
// starts when a call ahead of it settles (or a lost one is swept). Never from a promise job of our own.
function submit(host, key, cmd, args, opts) {
  return new Promise((resolve, reject) => {
    const lane = laneOf(host, key);
    const job = { cmd, args, opts, resolve, reject };
    if (lane.active.length < PER_MACHINE && lane.queue.length === 0) start(host, lane, job);
    else {
      lane.queue.push(job);
      sweepLane(host, lane);
    }
  });
}

function start(host, lane, job) {
  const slot = { since: host.now(), done: false, job };
  lane.active.push(slot);
  let pending;
  try {
    pending = host.exec(job.cmd, job.args, job.opts);
  } catch (e) {
    finish(host, lane, slot, () => job.reject(e));
    return;
  }
  pending.then(
    (v) => finish(host, lane, slot, () => job.resolve(v)),
    (e) => finish(host, lane, slot, () => job.reject(e)),
  );
}

function finish(host, lane, slot, answer) {
  if (slot.done) return; // lost earlier: its slot was freed and its caller answered; a late settle changes nothing
  slot.done = true;
  lane.active.splice(lane.active.indexOf(slot), 1);
  answer();
  pump(host, lane);
}

function pump(host, lane) {
  while (lane.active.length < PER_MACHINE && lane.queue.length > 0) start(host, lane, lane.queue.shift());
}

// A slot held past LOST_AFTER_MS belongs to a call the host lost (it times out at GIT_TIMEOUT_MS otherwise).
function sweepLane(host, lane) {
  const now = host.now();
  for (const slot of lane.active.slice()) {
    if (now - slot.since > LOST_AFTER_MS) {
      slot.done = true;
      lane.active.splice(lane.active.indexOf(slot), 1);
      slot.job.reject(new Lost());
    }
  }
  pump(host, lane);
}

// --- one checkout ---

function contextOf(host, repo) {
  if (!repo || typeof repo !== "object" || typeof repo.root !== "string") return null;
  const on = repo.machine ?? null;
  if (on !== null && (typeof on !== "string" || on === "" || CONTROL.test(on))) return null;
  // `~` is this machine's home: on another machine it would name a different checkout, or none.
  if (on !== null && repo.root.startsWith("~")) return null;
  let root = expandHome(repo.root, host.home());
  while (root.length > 1 && root.endsWith("/")) root = root.slice(0, -1);
  if (!root.startsWith("/") || root === "/" || CONTROL.test(root) || utf8Bytes(root) > MAX_PATH_BYTES) return null;
  if (root.slice(1).split("/").some((s) => s === "" || s === "." || s === "..")) return null;
  return { host, root, on, key: on ?? "", base: baseArgs(root) };
}

async function exec(ctx, cmd, args) {
  try {
    return await submit(ctx.host, ctx.key, cmd, args, { cwd: ctx.root, on: ctx.on, timeout: GIT_TIMEOUT_MS });
  } catch (e) {
    if (e instanceof Lost) throw e;
    throw new GitExecError(e);
  }
}

const git = (ctx, args) => exec(ctx, "git", [...ctx.base, ...args]);
const literal = (p) => `:(literal)${p}`;

function clampInt(v, lo, hi, fallback) {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  return Math.min(hi, Math.max(lo, Math.floor(v)));
}

// The second ref check: git reads the argument as a revision, never as an option, and it must name a commit.
async function revParse(ctx, rev) {
  const r = await git(ctx, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]);
  const oid = r.stdout.trim();
  return r.code === 0 && OID.test(oid) ? oid : null;
}

// Both checks for every ref; the first one for all of them before any call.
async function resolveRefs(ctx, refs) {
  if (!refs.every((ref) => validateRef(ref).ok)) return null;
  const oids = [];
  for (const ref of refs) {
    const oid = await revParse(ctx, ref);
    if (!oid) return null;
    oids.push(oid);
  }
  return oids;
}

// Filter drivers can only be switched off by name, so the names are read first. A name that cannot be
// overridden, or a config git cannot read, stops the call.
async function filterArgs(ctx) {
  const r = await git(ctx, ["config", "-z", "--get-regexp", "^filter\\."]);
  if (r.code === 1 && r.stdout === "") return { ok: true, args: [] };
  if (r.code !== 0) return { ok: false, reason: "config-failed" };
  const { names, unsafe } = filterDriverNames(parseConfigZ(r.stdout));
  if (unsafe || names.length > CAPS.filterDrivers) return { ok: false, reason: "unsafe-config" };
  return { ok: true, args: names.flatMap((n) => cfg(`filter.${n}.clean=`, `filter.${n}.smudge=`, `filter.${n}.process=`, `filter.${n}.required=false`)) };
}

// stat's format flag differs between BSD (macOS) and GNU/BusyBox (Linux); asked once per host and machine.
const FLAVORS = new WeakMap();

async function statFlavor(ctx) {
  let known = FLAVORS.get(ctx.host);
  if (!known) {
    known = new Map();
    FLAVORS.set(ctx.host, known);
  }
  if (known.has(ctx.key)) return known.get(ctx.key);
  let flavor = null;
  const gnu = await exec(ctx, "stat", ["-c", "%F", "--", "/"]);
  if (gnu.code === 0 && gnu.stdout.trim() === "directory") flavor = "gnu";
  else {
    const bsd = await exec(ctx, "stat", ["-f", "%HT", "--", "/"]);
    if (bsd.code === 0 && bsd.stdout.trim() === "Directory") flavor = "bsd";
  }
  if (flavor) known.set(ctx.key, flavor);
  return flavor;
}

// lstat of each path (a link is reported as a link): Map name → { type, size, nlink, mtimeMs, ino }; a missing
// path is absent. null when stat is not usable on that machine.
async function statPaths(ctx, paths) {
  const flavor = await statFlavor(ctx);
  if (!flavor) return null;
  const format = flavor === "gnu" ? ["-c", "%F\t%s\t%h\t%Y\t%i\t%n"] : ["-f", "%HT\t%z\t%l\t%m\t%i\t%N"];
  const r = await exec(ctx, "stat", [...format, "--", ...paths]);
  return parseStatLines(r.stdout, flavor);
}

// Resolves a working path on the repo's own machine and refuses it unless it ends inside the checkout, is
// not sensitive or under .git once resolved, and is a regular file with one link.
async function locate(ctx, rel, globs) {
  const asked = `${ctx.root}/${rel}`;
  const r = await exec(ctx, "realpath", ["--", ctx.root, asked]);
  const lines = r.stdout.split("\n");
  if (r.code !== 0 || lines.length !== 3 || lines[2] !== "" || !lines[0].startsWith("/") || !lines[1].startsWith("/")) {
    const st = await statPaths(ctx, [asked]);
    if (st === null) return { ok: false, reason: "stat-failed" };
    return { ok: false, reason: st.has(asked) ? "resolve-failed" : "not-found" };
  }
  const [canonRoot, canon] = lines;
  if (!canon.startsWith(`${canonRoot}/`)) return { ok: false, reason: "outside" };
  const inner = canon.slice(canonRoot.length + 1);
  const v = validateRelPath(inner);
  if (!v.ok) return { ok: false, reason: v.reason };
  if (isSensitive(inner, globs)) return { ok: false, reason: "sensitive" };
  const st = await statPaths(ctx, [canon]);
  if (st === null) return { ok: false, reason: "stat-failed" };
  const s = st.get(canon);
  if (!s) return { ok: false, reason: "not-found" };
  if (s.type !== "file") return { ok: false, reason: "not-a-file" };
  // A hard link can carry a file from outside the checkout in, where no path check sees it.
  if (s.nlink > 1) return { ok: false, reason: "hardlink" };
  return { ok: true, path: canon, size: s.size, stat: s };
}

// The same file before and after a read: type, inode, size and link count all unchanged.
const sameFile = (a, b) => !!b && a.type === b.type && a.ino === b.ino && a.size === b.size && a.nlink === b.nlink;

function asText(raw, truncated, size) {
  if (isBinary(raw)) return { ok: true, reason: "binary", text: null, truncated, binary: true, size };
  // A byte limit can end inside a character; its decoded remnant is dropped.
  const text = truncated && raw.endsWith("�") ? raw.slice(0, -1) : raw;
  return { ok: true, reason: null, text, truncated, binary: false, size };
}

// Tree entries for `paths`. Recursive lists every file under a folder path; otherwise a folder path is a single
// `tree` entry and nothing under it is listed.
async function treeEntries(ctx, oid, paths, recursive) {
  const r = await git(ctx, ["ls-tree", ...(recursive ? ["-r"] : []), "-l", "-z", "--full-tree", "--end-of-options", oid, "--", ...paths.map(literal)]);
  return r.code === 0 ? parseLsTreeZ(r.stdout) : null;
}

// Old and new byte sizes per path (0 when absent), from the trees and, for the working tree, from lstat, which
// also gives a working file's link count (`nlink`, 0 when absent). `dir` marks a path that is a folder on either
// side. With `recursive: false` each path is listed by itself, never what a folder holds.
async function sizesOf(ctx, range, paths, { recursive = true } = {}) {
  const sizes = new Map(paths.map((p) => [p, { old: 0, new: 0, dir: false, nlink: 0 }]));
  const note = (entries, side) => {
    for (const e of entries) {
      const s = sizes.get(e.path);
      if (s) {
        if (e.type === "tree") s.dir = true;
        else s[side] = e.size ?? 0;
      } else {
        const owner = paths.find((p) => e.path.startsWith(`${p}/`));
        if (owner) sizes.get(owner).dir = true;
      }
    }
  };
  const before = await treeEntries(ctx, range.base, paths, recursive);
  if (!before) return null;
  note(before, "old");
  if (range.to) {
    const after = await treeEntries(ctx, range.to, paths, recursive);
    if (!after) return null;
    note(after, "new");
  } else {
    const st = await statPaths(ctx, paths.map((p) => `${ctx.root}/${p}`));
    if (st === null) return null;
    for (const p of paths) {
      const s = st.get(`${ctx.root}/${p}`);
      if (s?.type === "dir") sizes.get(p).dir = true;
      else if (s) {
        sizes.get(p).new = s.size;
        sizes.get(p).nlink = s.nlink;
      }
    }
  }
  return sizes;
}

const revsOf = (range) => (range.to ? [range.base, range.to] : [range.base]);

async function numstatOf(ctx, range, fargs, globs) {
  const r = await git(ctx, [...fargs, "diff", "--numstat", "-z", ...DIFF_BASE, "--end-of-options", ...revsOf(range), "--", ".", ...excludePathspecs(globs)]);
  if (r.code !== 0) return { ok: false, reason: "git-failed" };
  const { files, truncated } = parseNumstatZ(r.stdout, { max: CAPS.numstatFiles });
  // git's exclude pathspecs are the first filter; this one decides.
  const keep = files.filter((f) => !isSensitive(f.path, globs) && (f.oldPath === null || !isSensitive(f.oldPath, globs)));
  return { ok: true, files: keep, truncated };
}

// The listed working files whose line counts may be shown, from one stat over their paths (lstat, as in sizesOf). A
// file with a second link may be a file from outside the checkout (as in readWorking), so it is skipped as `hardlink`.
// So is a name stat cannot be given (its validateRelPath reason) or one past the call's argument budget (`budget`):
// nothing is counted unchecked. { files, skipped }, or null when stat is not usable on that machine.
async function linkChecked(ctx, files) {
  const asked = [];
  const skipped = [];
  let argBytes = 0;
  for (const f of files) {
    const v = validateRelPath(f.path);
    const bytes = utf8Bytes(`${ctx.root}/${f.path}`) + 1;
    if (!v.ok) skipped.push({ path: f.path, reason: v.reason });
    else if (argBytes + bytes > CAPS.diffArgBytes) skipped.push({ path: f.path, reason: "budget" });
    else {
      asked.push(f);
      argBytes += bytes;
    }
  }
  if (asked.length === 0) return { files: [], skipped };
  const st = await statPaths(ctx, asked.map((f) => `${ctx.root}/${f.path}`));
  if (st === null) return null;
  const kept = [];
  for (const f of asked) {
    const s = st.get(`${ctx.root}/${f.path}`);
    if (s && s.type !== "dir" && s.nlink > 1) skipped.push({ path: f.path, reason: "hardlink" });
    else kept.push(f);
  }
  return { files: kept, skipped };
}

// Shared opening of diff and numstat: root, globs, both ref checks, then the filter switches (the working tree
// runs clean filters; a commit-to-commit diff never should, but costs one config read to make sure).
// Returns { ctx, globs, range, fargs } or { reason }.
async function prepareDiff(host, repo, { base, to, path, sensitive }) {
  const ctx = contextOf(host, repo);
  if (!ctx) return { reason: "bad-root" };
  const g = validateGlobs(sensitive);
  if (!g.ok) return { reason: g.reason };
  if (path !== null) {
    const v = validateRelPath(path);
    if (!v.ok) return { reason: v.reason };
    if (isSensitive(path, g.globs)) return { reason: "sensitive" };
  }
  const oids = await resolveRefs(ctx, to === null ? [base] : [base, to]);
  if (!oids) return { reason: "bad-ref" };
  const range = { base: oids[0], to: oids[1] ?? null };
  const filters = await filterArgs(ctx);
  if (!filters.ok) return { reason: filters.reason };
  return { ctx, globs: g.globs, range, fargs: filters.args };
}

export function createGit(host) {
  const diffResult = (fields) => ({ ok: true, reason: null, text: null, truncated: false, binary: false, skipped: [], ...fields });
  const diffRefusal = (reason) => ({ ok: false, reason, text: null, truncated: false, binary: false, skipped: [] });
  const readRefusal = (reason) => ({ ok: false, reason, text: null, truncated: false, binary: false, size: null });

  async function diffOne({ ctx, range, fargs }, path, limit) {
    // The path by itself: a folder is refused before anything under it is listed.
    const sizes = await sizesOf(ctx, range, [path], { recursive: false });
    if (!sizes) return diffRefusal("git-failed");
    const s = sizes.get(path);
    if (s.dir) return diffRefusal("not-a-file");
    // A working file with a second link may be a file from outside the checkout (as in readWorking).
    if (s.nlink > 1) return diffRefusal("hardlink");
    if (Math.max(s.old, s.new) > limit) return diffResult({ reason: "too-large", truncated: true });
    const r = await git(ctx, [...fargs, "diff", ...DIFF_FLAGS, "--end-of-options", ...revsOf(range), "--", literal(path)]);
    if (r.code !== 0) return diffRefusal("git-failed");
    if (BINARY_DIFF.test(r.stdout)) return diffResult({ reason: "binary", binary: true });
    const cut = cutUtf8(r.stdout, limit);
    return diffResult({ text: cut.text, truncated: cut.cut });
  }

  async function diffTree({ ctx, range, fargs, globs }, limit) {
    const listing = await numstatOf(ctx, range, fargs, globs);
    if (!listing.ok) return diffRefusal(listing.reason);
    const skipped = [];
    const candidates = [];
    let argBytes = 0;
    for (const f of listing.files) {
      const v = validateRelPath(f.path);
      const bytes = utf8Bytes(f.path) + 12;
      if (!v.ok) skipped.push({ path: f.path, reason: v.reason });
      else if (candidates.length >= CAPS.diffFiles || argBytes + bytes > CAPS.diffArgBytes) skipped.push({ path: f.path, reason: "budget" });
      else {
        candidates.push(f.path);
        argBytes += bytes;
      }
    }
    let text = "";
    let cut = false;
    if (candidates.length > 0) {
      const sizes = await sizesOf(ctx, range, candidates);
      if (!sizes) return diffRefusal("git-failed");
      const chosen = [];
      let budget = 0;
      for (const p of candidates) {
        const s = sizes.get(p);
        if (s.dir) skipped.push({ path: p, reason: "not-a-file" });
        else if (s.nlink > 1) skipped.push({ path: p, reason: "hardlink" });
        else if (Math.max(s.old, s.new) > limit) skipped.push({ path: p, reason: "too-large" });
        else if (budget + s.old + s.new > 2 * limit) skipped.push({ path: p, reason: "budget" });
        else {
          chosen.push(p);
          budget += s.old + s.new;
        }
      }
      if (chosen.length > 0) {
        const r = await git(ctx, [...fargs, "diff", ...DIFF_FLAGS, "--end-of-options", ...revsOf(range), "--", ...chosen.map(literal)]);
        if (r.code !== 0) return diffRefusal("git-failed");
        ({ text, cut } = cutUtf8(r.stdout, limit));
      }
    }
    return diffResult({ text, truncated: cut || listing.truncated || skipped.length > 0, skipped });
  }

  return {
    // Any revision expression (HEAD~1, main^2, @{u}) to a commit id, through the second check alone.
    async resolve(repo, rev) {
      const none = (reason) => ({ ok: false, reason, oid: null });
      const ctx = contextOf(host, repo);
      if (!ctx) return none("bad-root");
      if (typeof rev !== "string" || rev === "" || rev.length > MAX_REF_LENGTH || CONTROL.test(rev)) return none("bad-ref");
      const oid = await revParse(ctx, rev);
      return oid ? { ok: true, reason: null, oid } : none("bad-ref");
    },

    // `truncated`: a field cut to its bound (by git, LOG_FORMAT, or by parseLog where git does not cut), a cut
    // output, or a record that would not parse.
    async log(repo, { ref = "HEAD", limit = CAPS.log } = {}) {
      const none = (reason) => ({ ok: false, reason, commits: [], truncated: false });
      const ctx = contextOf(host, repo);
      if (!ctx) return none("bad-root");
      const n = clampInt(limit, 1, CAPS.log, CAPS.log);
      const oids = await resolveRefs(ctx, [ref]);
      if (!oids) return none("bad-ref");
      const r = await git(ctx, ["log", "-z", "--no-color", "--no-show-signature", "--encoding=UTF-8", `--format=${LOG_FORMAT}`, `--max-count=${n}`, "--end-of-options", oids[0], "--"]);
      if (r.code !== 0) return none("git-failed");
      return { ok: true, reason: null, ...parseLog(r.stdout, { max: n }) };
    },

    async status(repo) {
      const none = (reason) => ({ ok: false, reason, branch: null, entries: [], counts: null, truncated: false });
      const ctx = contextOf(host, repo);
      if (!ctx) return none("bad-root");
      const filters = await filterArgs(ctx);
      if (!filters.ok) return none(filters.reason);
      const r = await git(ctx, [
        ...filters.args,
        "status",
        "--porcelain=v2",
        "-z",
        "--branch",
        "--ahead-behind",
        "--untracked-files=normal",
        "--ignored=no",
        "--ignore-submodules=all",
        "--no-renames",
      ]);
      if (r.code !== 0) return none("git-failed");
      return { ok: true, reason: null, ...parseStatusV2Z(r.stdout, { max: CAPS.statusEntries }) };
    },

    async worktrees(repo) {
      const none = (reason) => ({ ok: false, reason, worktrees: [], truncated: false });
      const ctx = contextOf(host, repo);
      if (!ctx) return none("bad-root");
      const r = await git(ctx, ["worktree", "list", "--porcelain", "-z"]);
      if (r.code !== 0) return none("git-failed");
      // `truncated`: more than the cap, or a cut output (its last record is dropped).
      return { ok: true, reason: null, ...parseWorktreesZ(r.stdout, { max: CAPS.worktrees }) };
    },

    async refs(repo) {
      const none = (reason) => ({ ok: false, reason, refs: [], truncated: false });
      const ctx = contextOf(host, repo);
      if (!ctx) return none("bad-root");
      const r = await git(ctx, ["for-each-ref", `--count=${CAPS.refs + 1}`, `--format=${REF_FORMAT}`, "refs/heads", "refs/remotes", "refs/tags"]);
      if (r.code !== 0) return none("git-failed");
      return { ok: true, reason: null, ...parseRefs(r.stdout, { max: CAPS.refs }) };
    },

    // Commits in `a` and not in `b` (ahead), and in `b` and not in `a` (behind).
    async aheadBehind(repo, a, b) {
      const none = (reason) => ({ ok: false, reason, ahead: null, behind: null });
      const ctx = contextOf(host, repo);
      if (!ctx) return none("bad-root");
      const oids = await resolveRefs(ctx, [a, b]);
      if (!oids) return none("bad-ref");
      const r = await git(ctx, ["rev-list", "--left-right", "--count", "--end-of-options", `${oids[0]}...${oids[1]}`, "--"]);
      const m = /^(\d+)\s+(\d+)\s*$/.exec(r.stdout);
      if (r.code !== 0 || !m) return none("git-failed");
      return { ok: true, reason: null, ahead: Number(m[1]), behind: Number(m[2]) };
    },

    async mergedInto(repo, branch, base) {
      const none = (reason) => ({ ok: false, reason, merged: null });
      const ctx = contextOf(host, repo);
      if (!ctx) return none("bad-root");
      const oids = await resolveRefs(ctx, [branch, base]);
      if (!oids) return none("bad-ref");
      const r = await git(ctx, ["merge-base", "--is-ancestor", "--end-of-options", oids[0], oids[1]]);
      if (r.code !== 0 && r.code !== 1) return none("git-failed");
      return { ok: true, reason: null, merged: r.code === 0 };
    },

    // When FETCH_HEAD last changed (this worktree's or the main one's), or null when the repo never fetched.
    async lastFetchMs(repo) {
      const none = (reason) => ({ ok: false, reason, ms: null });
      const ctx = contextOf(host, repo);
      if (!ctx) return none("bad-root");
      const r = await git(ctx, ["rev-parse", "--git-path", "FETCH_HEAD", "--git-common-dir"]);
      const lines = r.stdout.split("\n");
      if (r.code !== 0 || lines.length !== 3 || !lines.slice(0, 2).every((l) => l.startsWith("/") && !CONTROL.test(l))) return none("git-failed");
      const paths = [...new Set([lines[0], `${lines[1]}/FETCH_HEAD`])];
      const st = await statPaths(ctx, paths);
      if (st === null) return none("stat-failed");
      const times = paths.map((p) => st.get(p)).filter((s) => s?.type === "file").map((s) => s.mtimeMs);
      return { ok: true, reason: null, ms: times.length > 0 ? Math.max(...times) : null };
    },

    // A file as it is in a commit. The tree entry is sized first; a blob over maxBytes is never pulled.
    async show(repo, rev, path, { maxBytes = CAPS.readBytes, sensitive } = {}) {
      const ctx = contextOf(host, repo);
      if (!ctx) return readRefusal("bad-root");
      const g = validateGlobs(sensitive);
      if (!g.ok) return readRefusal(g.reason);
      const v = validateRelPath(path);
      if (!v.ok) return readRefusal(v.reason);
      if (isSensitive(path, g.globs)) return readRefusal("sensitive");
      const limit = clampInt(maxBytes, 1, CAPS.readBytes, CAPS.readBytes);
      const oids = await resolveRefs(ctx, [rev]);
      if (!oids) return readRefusal("bad-ref");
      const r = await git(ctx, ["ls-tree", "-l", "-z", "--full-tree", "--end-of-options", oids[0], "--", literal(path)]);
      if (r.code !== 0) return readRefusal("git-failed");
      const entry = parseLsTreeZ(r.stdout).find((e) => e.path === path);
      if (!entry) return readRefusal("not-found");
      if (entry.mode === "120000") return readRefusal("symlink");
      if (entry.type !== "blob") return readRefusal("not-a-file");
      if (entry.size > limit) return { ok: true, reason: "too-large", text: null, truncated: true, binary: false, size: entry.size };
      const blob = await git(ctx, ["cat-file", "blob", entry.oid]);
      if (blob.code !== 0) return readRefusal("git-failed");
      return asText(blob.stdout, false, entry.size);
    },

    // A patch from `base` to `to` (or the working tree). With a path, that one file; without, every changed
    // file that is not sensitive, each sized first, within maxBytes; `skipped` names what was left out.
    async diff(repo, { base = "HEAD", to = null, path = null, maxBytes = CAPS.diffBytes, sensitive } = {}) {
      const p = await prepareDiff(host, repo, { base, to: to ?? null, path: path ?? null, sensitive });
      if (!p.ctx) return diffRefusal(p.reason);
      const limit = clampInt(maxBytes, 1, CAPS.diffBytes, CAPS.diffBytes);
      return path == null ? diffTree(p, limit) : diffOne(p, path, limit);
    },

    // `skipped` names working files left out of `files` (linkChecked); any of them sets `truncated`, as in diff.
    async numstat(repo, { base = "HEAD", to = null, sensitive } = {}) {
      const none = (reason) => ({ ok: false, reason, files: [], truncated: false, skipped: [] });
      const p = await prepareDiff(host, repo, { base, to: to ?? null, path: null, sensitive });
      if (!p.ctx) return none(p.reason);
      const listing = await numstatOf(p.ctx, p.range, p.fargs, p.globs);
      if (!listing.ok) return none(listing.reason);
      if (p.range.to) return { ok: true, reason: null, files: listing.files, truncated: listing.truncated, skipped: [] };
      const checked = await linkChecked(p.ctx, listing.files);
      if (!checked) return none("stat-failed");
      return { ok: true, reason: null, files: checked.files, truncated: listing.truncated || checked.skipped.length > 0, skipped: checked.skipped };
    },

    // Tracked and untracked (not ignored) files, at most `limit` (≤ 20,000).
    async lsFiles(repo, { limit = CAPS.files } = {}) {
      const none = (reason) => ({ ok: false, reason, files: [], truncated: false });
      const ctx = contextOf(host, repo);
      if (!ctx) return none("bad-root");
      const n = clampInt(limit, 1, CAPS.files, CAPS.files);
      const r = await git(ctx, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
      if (r.code !== 0) return none("git-failed");
      return { ok: true, reason: null, ...parseLsFilesZ(r.stdout, { max: n }) };
    },

    // A working file, read with a byte limit after it resolved inside the checkout as a regular file.
    async readWorking(repo, relPath, { maxBytes = CAPS.readBytes, sensitive } = {}) {
      const ctx = contextOf(host, repo);
      if (!ctx) return readRefusal("bad-root");
      const g = validateGlobs(sensitive);
      if (!g.ok) return readRefusal(g.reason);
      const v = validateRelPath(relPath);
      if (!v.ok) return readRefusal(v.reason);
      if (isSensitive(relPath, g.globs)) return readRefusal("sensitive");
      const limit = clampInt(maxBytes, 1, CAPS.readBytes, CAPS.readBytes);
      const found = await locate(ctx, relPath, g.globs);
      if (!found.ok) return readRefusal(found.reason);
      if (found.size === 0) return { ok: true, reason: null, text: "", truncated: false, binary: false, size: 0 };
      const r = await exec(ctx, "head", ["-c", String(Math.min(found.size, limit)), "--", found.path]);
      if (r.code !== 0) return readRefusal("read-failed");
      // By the time head opened the path it could name another file: one renamed over it, or a link head follows.
      // So stat it again and give no text unless it is still the file that was checked. This narrows the race, it
      // does not close it: a swap undone before this second stat is not seen (review Q4, accepted).
      const after = await statPaths(ctx, [found.path]);
      if (after === null) return readRefusal("stat-failed");
      if (!sameFile(found.stat, after.get(found.path))) return readRefusal("changed");
      return asText(r.stdout, found.size > limit, found.size);
    },

    // Frees slots held past LOST_AFTER_MS on every machine and starts waiting calls: for a caller with a timer,
    // so a call queued behind lost ones does not wait for the next call to arrive.
    sweep() {
      const lanes = LANES.get(host);
      if (lanes) for (const lane of lanes.values()) sweepLane(host, lane);
    },
  };
}
