import { test } from "node:test";
import assert from "node:assert/strict";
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
  taskIdsOf,
} from "../mods/sara/core/gitparse.js";

// Captured from git 2.55.0 and BSD stat on macOS 26.7 (2026-12-01, temp repos; SA-20 scratch capture.mjs and
// capture2.mjs), with the formats the service uses. Edge cases below are cut or altered copies of these.
// The log records and statBsd are from fix round 1 (scratch sa20-fix1/capture.mjs, the bounded LOG_FORMAT and the
// stat inode); the log records are byte-identical under Apple Git 2.54. Git pads each bounded field with spaces, so
// long runs of one character are written as R(character, count).
const R = (ch, n) => ch.repeat(n);
const CAP = {
  log: `715943ac532015245a098406d3062a599fe79502\u0000715943a\u00009447878306e5a09fc9e353b12dab3c4c19753d25${R(" ", 960)}\u0000Sara Test${R(" ", 191)}\u00001796104800\u0000fix: second${R(" ", 989)}\u0000SA-1, SA-8b${R(" ", 1989)}\u00009447878306e5a09fc9e353b12dab3c4c19753d25\u00009447878\u0000${R(" ", 1000)}\u0000Sara Test${R(" ", 191)}\u00001796104800\u0000feat: first${R(" ", 989)}\u0000SA-3${R(" ", 1996)}\u0000`,
  // one commit whose four bounded fields are all over their bound: 26 parents, a 300-character author, a
  // 1,500-character subject, and "Task: SA-1, <1,985 x>, SA-12345", cut inside the last id
  logCut: `73ec72cac51cbeebdb88a440d0dce9515da88b24\u000073ec72c\u0000409e79f701380f327f1033a7e7f1108934fec976 6a146c49ac523d00b5b6e6ae8e906508f416e579 1cfbde9a263f317b0c27627afa6dc60173f2a8ce 754685d6b70e9c7fc6ab1f2aa67329fe558baef8 6496f8c9f5f3b9f16065795458680512ae9f53e8 b0bc3b9aace3c14368aa8d0c929b698ca1f5c705 0eb41163cd1972f610b23a771f3823bf8d0b3390 6f5547378c16e5c29ef67ee40f10905d480111bd b82c2d806186aa80dea984c289731a9ec751cdce 7af918c4aff50e28060fd5cc6448ac5d309f7cf4 eaaf5715ebc033169c2a0267490a13d0fc3027ce fed0feeef4042b512120d544feb9d0eaea2c5ad2 233cae55b519fe303e5cb78e10256733b1d9d4fa 4aee0a2d10c3a0631f8fabc9ce93269159bcccd4 a2e5acef8f629ca1283fb8519627647cbd0ee606 88006f643a33af42b42b8227adb3ff0208307adb 1dda59f1cdfd731fa6c3a60dcc4c07fe04464fb4 c33485b943ed8c9ed2497a46e03e80f0743c944f c706d94eabf486875ffd39b5064c65ae1d9c3fc8 9a11c6abaee4a3931962860974dc34e8969581a4 72cbacf2016780916e2196291b0d3d17e9ea2b84 eb41ead721a9286a413da8e43e10617cc4ea07f1 3c80f6532429cc81b2335a9d3d48b6fceb1d7feb 5a1b9fd0f77e7ce55d12da7581a2fb017aeec145 722a6506bd5c25..\u0000${R("N", 198)}..\u00001796104800\u0000${R("S", 998)}..\u0000SA-1, ${R("x", 1985)}, SA-12..\u0000`,
  // a root commit whose author, subject and Task value end in ".." on their own
  logDots: `34df7d45128c6aa27254d470918b787af9e61777\u000034df7d4\u0000${R(" ", 1000)}\u0000Name..${R(" ", 194)}\u00001796104800\u0000wip..${R(" ", 995)}\u0000SA-5..${R(" ", 1994)}\u0000`,
  status: "# branch.oid d23a2b27cb1f582a90113a8b0e876ed59ca07cc9\u0000# branch.head main\u00001 .M N... 100644 100644 100644 422c2b7ab3b3c668038da977e4e93a5fc623169c 422c2b7ab3b3c668038da977e4e93a5fc623169c a.txt\u00001 .M N... 100644 100644 100644 c3027df660b44a7a17b1411eed91fe252dd4f46b c3027df660b44a7a17b1411eed91fe252dd4f46b bin.dat\u00002 R. N... 100644 100644 100644 5626abf0f72e58d7a153368ba57db4c673c0e171 5626abf0f72e58d7a153368ba57db4c673c0e171 R100 moved.txt\u0000dir with space/ü ñ.txt\u0000? new file.txt\u0000",
  statusAb: "# branch.oid 4f4a222a9561b40119c8b1a37f41151375d090d2\u0000# branch.head main\u0000# branch.upstream origin/main\u0000# branch.ab +1 -2\u0000",
  statusConflict: "# branch.oid 46e22844c56c4d002b28a9c4784f1e83e9aebcb9\u0000# branch.head x2\u0000u UU N... 100644 100644 100644 100644 d00491fd7e5bb6fa28c517a0bb32b8b506539d4d d735d349cd07d14df2401dd401efccb2818872ab 9e35a1c81996422d0d7950fd2a1f8af69b3e349a a\u0000",
  statusDetached: "# branch.oid 8b10c87a19afbefb27f2c344e4aac3b757701069\u0000# branch.head (detached)\u0000",
  worktrees: "worktree /private/var/folders/vj/p576stg52gjd7ddz0hh3_6p40000gn/T/sara-cap-ZazAO6/c\u0000HEAD 4f4a222a9561b40119c8b1a37f41151375d090d2\u0000branch refs/heads/main\u0000\u0000worktree /private/var/folders/vj/p576stg52gjd7ddz0hh3_6p40000gn/T/sara-cap-ZazAO6/det\u0000HEAD 96007f2ea10bb36068a17a2ec074bee6fc985e57\u0000detached\u0000\u0000worktree /private/var/folders/vj/p576stg52gjd7ddz0hh3_6p40000gn/T/sara-cap-ZazAO6/locked wt\u0000HEAD 4f4a222a9561b40119c8b1a37f41151375d090d2\u0000branch refs/heads/lk\u0000locked on a usb disk\u0000\u0000worktree /private/var/folders/vj/p576stg52gjd7ddz0hh3_6p40000gn/T/sara-cap-ZazAO6/prunable\u0000HEAD 4f4a222a9561b40119c8b1a37f41151375d090d2\u0000branch refs/heads/pr\u0000prunable gitdir file points to non-existent location\u0000\u0000",
  refs: "refs/heads/gone-up\u00008b10c87a19afbefb27f2c344e4aac3b757701069\u0000commit\u0000refs/remotes/origin/vanish\u0000gone\u00001796104800\u0000 \u0000\u0000\nrefs/heads/main\u00004f4a222a9561b40119c8b1a37f41151375d090d2\u0000commit\u0000refs/remotes/origin/main\u0000ahead 1, behind 2\u00001796104800\u0000*\u0000\u0000\nrefs/heads/side\u0000255c457325e6b9ea18e795ef076db2ec7d2a098a\u0000commit\u0000refs/remotes/origin/main\u0000behind 1\u00001796104800\u0000 \u0000\u0000\nrefs/remotes/origin/HEAD\u00008b10c87a19afbefb27f2c344e4aac3b757701069\u0000commit\u0000\u0000\u00001796104800\u0000 \u0000refs/remotes/origin/main\u0000\nrefs/remotes/origin/main\u00008b10c87a19afbefb27f2c344e4aac3b757701069\u0000commit\u0000\u0000\u00001796104800\u0000 \u0000\u0000\n",
  refsTag: "refs/tags/v1\u0000d23a2b27cb1f582a90113a8b0e876ed59ca07cc9\u0000commit\u0000\u0000\u00001796104800\u0000 \u0000\u0000\n",
  numstat: "1\t2\ta.txt\u0000-\t-\tbin.dat\u00000\t1\tdir with space/ü ñ.txt\u00001\t0\tmoved.txt\u0000",
  numstatRenames: "0\t0\t\u0000dir with space/ü ñ.txt\u0000moved.txt\u0000",
  lsTree: "100644 blob 422c2b7ab3b3c668038da977e4e93a5fc623169c       4\ta.txt\u0000100644 blob c3027df660b44a7a17b1411eed91fe252dd4f46b       3\tbin.dat\u0000040000 tree 5bb77ba1b1dbb4b1470f01a079523a8bf5a03615       -\tdir with space\u0000",
  config: "filter.evil.clean\n/x/clean.sh\u0000filter.Evil Two.required\ntrue\u0000filter.a.b.smudge\ns\u0000",
  statBsd: "Regular File\t8\t1\t1796120553\t638053451\ta.txt\nSymbolic Link\t5\t1\t1796120553\t638053452\tlink\nDirectory\t64\t2\t1796120553\t638053453\tdir with space\n",
};

// Hashes and the truncated flag of a parse, so a wrong shape fails as an assertion.
const logOf = (text, opts) => {
  const r = parseLog(text, opts);
  return { hashes: (r?.commits ?? []).map((c) => c.hash), truncated: r?.truncated };
};
const FIRST = "715943ac532015245a098406d3062a599fe79502";
const SECOND = "9447878306e5a09fc9e353b12dab3c4c19753d25";

test("gitparse: log records are NUL fields with a fixed count", () => {
  assert.equal(LOG_FORMAT, "%H%x00%h%x00%<(1000,trunc)%P%x00%<(200,trunc)%an%x00%ct%x00%<(1000,trunc)%s%x00%<(2000,trunc)%(trailers:key=Task,valueonly,separator=%x2C)");
  // git's padding is trimmed
  assert.deepEqual(parseLog(CAP.log), {
    commits: [
      { hash: FIRST, short: "715943a", parents: [SECOND], author: "Sara Test", ms: 1796104800000, subject: "fix: second", taskIds: ["SA-1", "SA-8b"] },
      { hash: SECOND, short: "9447878", parents: [], author: "Sara Test", ms: 1796104800000, subject: "feat: first", taskIds: ["SA-3"] },
    ],
    truncated: false,
  });
  assert.deepEqual(logOf(CAP.log, { max: 1 }), { hashes: [FIRST], truncated: true });
  // a field that ends in ".." on its own is padded, so it was not cut
  const dots = parseLog(CAP.logDots);
  assert.deepEqual(dots, { commits: [{ hash: "34df7d45128c6aa27254d470918b787af9e61777", short: "34df7d4", parents: [], author: "Name..", ms: 1796104800000, subject: "wip..", taskIds: [] }], truncated: false });
});

test("gitparse: a cut or malformed log keeps only whole, valid records", () => {
  // the host stopped mid-record: the first record stays and the cut is reported
  assert.deepEqual(logOf(CAP.log.slice(0, CAP.log.length - 12)), { hashes: [FIRST], truncated: true });
  // only the final NUL is missing: the last field may be incomplete, so its record is dropped
  assert.deepEqual(logOf(CAP.log.slice(0, -1)), { hashes: [FIRST], truncated: true });
  // the output ends right after a NUL, inside the second record
  const tenth = CAP.log.split("\u0000").slice(0, 10).join("\u0000") + "\u0000";
  assert.deepEqual(logOf(tenth), { hashes: [FIRST], truncated: true });
  // a record whose hash field is not hex stops the parse: nothing after it is trusted, and the stop is reported
  const bad = CAP.log.replace(`${SECOND}\u00009447878`, "not-a-hash\u00009447878");
  assert.deepEqual(logOf(bad), { hashes: [FIRST], truncated: true });
  // a parent that is not a whole id of the commit's own length stops it too
  assert.deepEqual(logOf(CAP.log.replace(`${SECOND}${R(" ", 960)}`, `${SECOND.slice(0, 39)}${R(" ", 961)}`)), { hashes: [], truncated: true });
  assert.deepEqual(parseLog(""), { commits: [], truncated: false });
  assert.deepEqual(parseLog(null), { commits: [], truncated: false });
});

test("gitparse: a log field git cut keeps its record", () => {
  const r = parseLog(CAP.logCut);
  assert.equal(r.truncated, true, "a cut field is reported");
  assert.equal(r.commits?.length, 1, "and its record is kept");
  const [c] = r.commits;
  assert.equal(c.hash, "73ec72cac51cbeebdb88a440d0dce9515da88b24");
  // the 25th parent was cut inside its id: only the 24 whole ids are kept
  assert.equal(c.parents.length, 24);
  assert.ok(c.parents.every((p) => /^[0-9a-f]{40}$/.test(p)), JSON.stringify(c.parents.slice(-2)));
  assert.deepEqual([c.parents[0], c.parents[23]], ["409e79f701380f327f1033a7e7f1108934fec976", "5a1b9fd0f77e7ce55d12da7581a2fb017aeec145"]);
  assert.equal(c.author, `${R("N", 198)}..`);
  assert.equal(c.subject, `${R("S", 998)}..`);
  // "SA-12345" was cut to "SA-12..": no id is made from its first characters
  assert.deepEqual(c.taskIds, ["SA-1"]);
});

test("gitparse: a log field git did not cut is capped in js", () => {
  // Git counts display columns, so it pads a field of zero-width characters to its bound and never cuts it. These are
  // altered copies of CAP.log's first record: record() with no change is that record exactly.
  const ZW = "\u200b";
  const record = (o = {}) => {
    const f = { parents: `${SECOND}${R(" ", 960)}`, author: `Sara Test${R(" ", 191)}`, subject: `fix: second${R(" ", 989)}`, trailers: `SA-1, SA-8b${R(" ", 1989)}`, ...o };
    return [FIRST, "715943a", f.parents, f.author, "1796104800", f.subject, f.trailers].map((x) => `${x}\u0000`).join("");
  };
  assert.equal(record(), CAP.log.slice(0, CAP.log.indexOf(`${SECOND}\u00009447878`)));
  const one = (o) => {
    const r = parseLog(record(o));
    return { c: r.commits?.[0], n: r.commits?.length, truncated: r.truncated };
  };
  // subject 4,000 and author 800 UTF-16 units (4 x their column bounds), cut the way git cuts: ending in ".."
  const s = one({ subject: `${R(ZW, 5000)}${R(" ", 1000)}`, author: `${R(ZW, 1000)}${R(" ", 200)}` });
  assert.deepEqual([s.n, s.truncated, s.c?.subject.length, s.c?.author.length], [1, true, 4000, 800]);
  assert.deepEqual([s.c.subject.slice(-3), s.c.author.slice(-3)], [`${ZW}..`, `${ZW}..`]);
  // trailers 8,000: the id the cut lands in is not read ("SA-12345" cut to a bare "SA-12" would be a valid id)
  const t = one({ trailers: `SA-1, ${R(ZW, 7985)}, SA-12345${R(" ", 1984)}` });
  assert.deepEqual([t.truncated, t.c?.taskIds], [true, ["SA-1"]]);
  // parents 4,000, whole ids only (git cuts %P at 1,000 columns itself, so this bound is the second one)
  const p = one({ parents: Array.from({ length: 100 }, () => SECOND).join(" ") });
  assert.deepEqual([p.truncated, p.c?.parents.length], [true, 97]);
  // a cut never splits a surrogate pair
  const astral = one({ subject: `${ZW}${R("\u{E0100}", 3000)}${R(" ", 1000)}` }).c?.subject ?? "";
  assert.ok(astral.length <= 4000 && !/[\ud800-\udbff](?![\udc00-\udfff])/.test(astral), `${astral.length} units`);
});

test("gitparse: Task trailer values keep only task ids", () => {
  assert.deepEqual(taskIdsOf("SA-1,SA-8b"), ["SA-1", "SA-8b"]);
  assert.deepEqual(taskIdsOf("SA-1, SA-2\n  SA-3,SA-4"), ["SA-1", "SA-2", "SA-3", "SA-4"]);
  assert.deepEqual(taskIdsOf("banana,SA-7,$(rm -rf ~),../x,SA-7"), ["SA-7"]);
  assert.deepEqual(taskIdsOf("SA-8\u001fSA-99"), [], "a control character never splits a value into ids");
  assert.deepEqual(taskIdsOf(""), []);
  assert.deepEqual(taskIdsOf(undefined), []);
});

test("gitparse: status v2 entries, counts and branch", () => {
  const s = parseStatusV2Z(CAP.status);
  assert.deepEqual(s.branch, { oid: "d23a2b27cb1f582a90113a8b0e876ed59ca07cc9", head: "main", detached: false, upstream: null, ahead: null, behind: null });
  assert.deepEqual(s.entries, [
    { kind: "changed", xy: ".M", path: "a.txt", origPath: null },
    { kind: "changed", xy: ".M", path: "bin.dat", origPath: null },
    { kind: "renamed", xy: "R.", path: "moved.txt", origPath: "dir with space/ü ñ.txt" },
    { kind: "untracked", xy: "??", path: "new file.txt", origPath: null },
  ]);
  assert.deepEqual(s.counts, { staged: 1, unstaged: 2, untracked: 1, conflicted: 0 });
  assert.equal(s.truncated, false);
  assert.deepEqual(parseStatusV2Z(CAP.statusAb).branch, { oid: "4f4a222a9561b40119c8b1a37f41151375d090d2", head: "main", detached: false, upstream: "origin/main", ahead: 1, behind: 2 });
  assert.deepEqual(parseStatusV2Z(CAP.statusDetached).branch, { oid: "8b10c87a19afbefb27f2c344e4aac3b757701069", head: null, detached: true, upstream: null, ahead: null, behind: null });
  const c = parseStatusV2Z(CAP.statusConflict);
  assert.deepEqual(c.entries, [{ kind: "unmerged", xy: "UU", path: "a", origPath: null }]);
  assert.deepEqual(c.counts, { staged: 0, unstaged: 0, untracked: 0, conflicted: 1 });
});

test("gitparse: status is capped and a cut record is dropped", () => {
  const capped = parseStatusV2Z(CAP.status, { max: 2 });
  assert.deepEqual(capped.entries.map((e) => e.path), ["a.txt", "bin.dat"]);
  assert.equal(capped.truncated, true);
  const cut = parseStatusV2Z(CAP.status.slice(0, -5));
  assert.deepEqual(cut.entries.map((e) => e.path), ["a.txt", "bin.dat", "moved.txt"]);
  assert.equal(cut.truncated, true);
});

test("gitparse: worktree list", () => {
  const base = "/private/var/folders/vj/p576stg52gjd7ddz0hh3_6p40000gn/T/sara-cap-ZazAO6";
  assert.deepEqual(parseWorktreesZ(CAP.worktrees), {
    worktrees: [
      { path: `${base}/c`, head: "4f4a222a9561b40119c8b1a37f41151375d090d2", branch: "main", detached: false, bare: false, locked: false, prunable: false },
      { path: `${base}/det`, head: "96007f2ea10bb36068a17a2ec074bee6fc985e57", branch: null, detached: true, bare: false, locked: false, prunable: false },
      { path: `${base}/locked wt`, head: "4f4a222a9561b40119c8b1a37f41151375d090d2", branch: "lk", detached: false, bare: false, locked: true, prunable: false },
      { path: `${base}/prunable`, head: "4f4a222a9561b40119c8b1a37f41151375d090d2", branch: "pr", detached: false, bare: false, locked: false, prunable: true },
    ],
    truncated: false,
  });
  const capped = parseWorktreesZ(CAP.worktrees, { max: 1 });
  assert.deepEqual([capped.worktrees?.length, capped.truncated], [1, true]);
});

test("gitparse: a cut worktree list is reported", () => {
  const paths = (r) => ({ paths: (r?.worktrees ?? []).map((w) => w.path.slice(w.path.lastIndexOf("/") + 1)), truncated: r?.truncated });
  // only the final NUL is missing: the last record has no closing empty line, so it is dropped
  assert.deepEqual(paths(parseWorktreesZ(CAP.worktrees.slice(0, -1))), { paths: ["c", "det", "locked wt"], truncated: true });
  // cut inside a line, and right after the NUL that ends a record's first line
  const cutLine = CAP.worktrees.slice(0, CAP.worktrees.indexOf("/det") + 2);
  assert.deepEqual(paths(parseWorktreesZ(cutLine)), { paths: ["c"], truncated: true });
  const afterNul = CAP.worktrees.slice(0, CAP.worktrees.indexOf("\u0000", CAP.worktrees.indexOf("/det")) + 1);
  assert.deepEqual(paths(parseWorktreesZ(afterNul)), { paths: ["c"], truncated: true });
  // a line before any "worktree" line stops the parse
  assert.deepEqual(paths(parseWorktreesZ(`HEAD ${"a".repeat(40)}\u0000${CAP.worktrees}`)), { paths: [], truncated: true });
  assert.deepEqual(parseWorktreesZ(""), { worktrees: [], truncated: false });
});

test("gitparse: refs with upstream tracking", () => {
  assert.ok(REF_FORMAT.endsWith("%00"));
  const { refs, truncated } = parseRefs(CAP.refs);
  assert.equal(truncated, false);
  assert.deepEqual(refs.map((r) => [r.kind, r.name, r.upstream, r.ahead, r.behind, r.gone, r.head]), [
    ["branch", "gone-up", "refs/remotes/origin/vanish", null, null, true, false],
    ["branch", "main", "refs/remotes/origin/main", 1, 2, false, true],
    ["branch", "side", "refs/remotes/origin/main", 0, 1, false, false],
    ["remote", "origin/HEAD", null, null, null, false, false],
    ["remote", "origin/main", null, null, null, false, false],
  ]);
  assert.equal(refs[3].symref, "refs/remotes/origin/main");
  assert.equal(refs[1].oid, "4f4a222a9561b40119c8b1a37f41151375d090d2");
  assert.equal(refs[1].ms, 1796104800000);
  assert.deepEqual(parseRefs(CAP.refsTag).refs.map((r) => [r.kind, r.name, r.type]), [["tag", "v1", "commit"]]);
  const capped = parseRefs(CAP.refs, { max: 2 });
  assert.deepEqual([capped.refs.length, capped.truncated], [2, true]);
});

test("gitparse: numstat, binary and rename forms", () => {
  assert.deepEqual(parseNumstatZ(CAP.numstat), {
    files: [
      { path: "a.txt", oldPath: null, added: 1, deleted: 2, binary: false },
      { path: "bin.dat", oldPath: null, added: null, deleted: null, binary: true },
      { path: "dir with space/ü ñ.txt", oldPath: null, added: 0, deleted: 1, binary: false },
      { path: "moved.txt", oldPath: null, added: 1, deleted: 0, binary: false },
    ],
    truncated: false,
  });
  assert.deepEqual(parseNumstatZ(CAP.numstatRenames).files, [{ path: "moved.txt", oldPath: "dir with space/ü ñ.txt", added: 0, deleted: 0, binary: false }]);
  assert.deepEqual(parseNumstatZ(CAP.numstat, { max: 1 }).truncated, true);
});

test("gitparse: ls-files and ls-tree", () => {
  assert.deepEqual(parseLsFilesZ("a\u0000b c\u0000a\u0000ü\u0000"), { files: ["a", "b c", "ü"], truncated: false });
  assert.deepEqual(parseLsFilesZ("a\u0000b\u0000c\u0000", { max: 2 }), { files: ["a", "b"], truncated: true });
  assert.deepEqual(parseLsFilesZ("a\u0000partial"), { files: ["a"], truncated: true });
  assert.deepEqual(parseLsTreeZ(CAP.lsTree), [
    { mode: "100644", type: "blob", oid: "422c2b7ab3b3c668038da977e4e93a5fc623169c", size: 4, path: "a.txt" },
    { mode: "100644", type: "blob", oid: "c3027df660b44a7a17b1411eed91fe252dd4f46b", size: 3, path: "bin.dat" },
    { mode: "040000", type: "tree", oid: "5bb77ba1b1dbb4b1470f01a079523a8bf5a03615", size: null, path: "dir with space" },
  ]);
});

test("gitparse: filter drivers from config", () => {
  const entries = parseConfigZ(CAP.config);
  assert.deepEqual(entries, [
    { key: "filter.evil.clean", value: "/x/clean.sh" },
    { key: "filter.Evil Two.required", value: "true" },
    { key: "filter.a.b.smudge", value: "s" },
  ]);
  assert.deepEqual(filterDriverNames(entries), { names: ["evil", "Evil Two", "a.b"], unsafe: false });
  // a name with "=" cannot be overridden with -c, so the caller refuses to run
  assert.equal(filterDriverNames([{ key: "filter.a=b.clean", value: "x" }]).unsafe, true);
  assert.deepEqual(parseConfigZ("filter.bare\u0000"), [{ key: "filter.bare", value: null }]);
});

test("gitparse: stat lines (BSD) by name", () => {
  const m = parseStatLines(CAP.statBsd, "bsd");
  // the inode stays a string: a 64-bit inode number does not fit a JS number exactly
  assert.deepEqual(m.get("a.txt"), { type: "file", size: 8, nlink: 1, mtimeMs: 1796120553000, ino: "638053451" });
  assert.deepEqual(m.get("link"), { type: "symlink", size: 5, nlink: 1, mtimeMs: 1796120553000, ino: "638053452" });
  assert.deepEqual(m.get("dir with space"), { type: "dir", size: 64, nlink: 2, mtimeMs: 1796120553000, ino: "638053453" });
  assert.equal(m.size, 3);
  assert.equal(parseStatLines("garbage\n", "bsd").size, 0);
  // a line without the inode field is not trusted
  assert.equal(parseStatLines("Regular File\t8\t1\t1796120553\ta.txt\n", "bsd").size, 0);
  assert.equal(parseStatLines("Regular File\t8\t1\t1796120553\t18446744073709551615\ta.txt\n", "bsd").get("a.txt")?.ino, "18446744073709551615");
});

test("gitparse: binary is a NUL in the first 8,000 bytes", () => {
  assert.equal(isBinary("a".repeat(7999) + "\u0000"), true);
  assert.equal(isBinary("a".repeat(8000) + "\u0000"), false);
  // 4,000 two-byte characters fill the first 8,000 bytes, so a NUL after them is past the probe
  assert.equal(isBinary("é".repeat(4000) + "\u0000"), false);
  assert.equal(isBinary("é".repeat(3999) + "\u0000"), true);
  assert.equal(isBinary(""), false);
});

test("gitparse: cutUtf8 cuts on a character boundary", () => {
  assert.deepEqual(cutUtf8("abc", 10), { text: "abc", cut: false });
  assert.deepEqual(cutUtf8("abcdef", 3), { text: "abc", cut: true });
  assert.deepEqual(cutUtf8("aé日", 3), { text: "aé", cut: true });
  assert.deepEqual(cutUtf8("a🎉b", 4), { text: "a", cut: true });
  assert.deepEqual(cutUtf8("a🎉b", 5), { text: "a🎉", cut: true });
});
