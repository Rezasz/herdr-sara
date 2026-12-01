// core/gitview.js: what the Git report says, decided on in-memory data (no git, no host). The view tests are in
// git-view.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEBOUNCE_MS,
  LOST_MS,
  changeGroups,
  cleanText,
  commitsForTask,
  countText,
  createQueries,
  defaultBranchOf,
  diffView,
  finishQuery,
  mergeEvidence,
  mergedRemovable,
  pushText,
  queryState,
  reasonText,
  settle,
  skippedText,
  startQuery,
  takeDue,
  touchQuery,
  wantQuery,
  worktreeRows,
  worktreeVerdict,
} from "../mods/sara/core/gitview.js";
import { DEFAULT_SENSITIVE, validateGlobs } from "../mods/sara/core/paths.js";

// A git log, newest first, as adapters/git.js returns it.
const c = (hash, ms, taskIds = [], subject = hash) => ({ hash: hash.padEnd(40, "0"), short: hash, parents: [], author: "A", ms, subject, taskIds });
const LOG = [
  c("a5", 5000, ["SA-21"]),
  c("a4", 4000, []),
  c("a3", 3000, ["SA-21", "SA-20"]),
  c("a2", 2000, ["SA-2"]),
  c("a1", 1000, ["SA-21"]),
  c("a0", 500, []),
];

test("gitview: first and last task commit", () => {
  const r = commitsForTask(LOG, "SA-21");
  assert.equal(r.count, 3);
  assert.equal(r.first.short, "a1", "the first is the oldest commit that names the task");
  assert.equal(r.last.short, "a5", "the last is the newest");
  assert.equal(commitsForTask(LOG, "SA-20").count, 1);
  assert.equal(commitsForTask(LOG, "SA-20").first.short, "a3");
  assert.equal(commitsForTask(LOG, "SA-20").last.short, "a3", "one commit is both the first and the last");
  assert.equal(commitsForTask(LOG, "SA-2").count, 1, "SA-2 is not SA-21");
  assert.deepEqual(commitsForTask(LOG, "SA-99"), { first: null, last: null, count: 0 });
  assert.deepEqual(commitsForTask([], "SA-21"), { first: null, last: null, count: 0 });
  assert.deepEqual(commitsForTask(null, "SA-21"), { first: null, last: null, count: 0 });
  // two commits in the same second: the one later in the log (older in the history) is the first
  const tie = [c("b2", 9000, ["X-1"]), c("b1", 9000, ["X-1"])];
  assert.equal(commitsForTask(tie, "X-1").first.short, "b1");
  assert.equal(commitsForTask(tie, "X-1").last.short, "b2");
  // a log that is not in order still gives the earliest and the latest by time
  const shuffled = [LOG[4], LOG[0], LOG[2]];
  assert.equal(commitsForTask(shuffled, "SA-21").first.short, "a1");
  assert.equal(commitsForTask(shuffled, "SA-21").last.short, "a5");
});

// The default branch's history, newest first, as `log` gives it: 13 <- 12 <- 11 <- 10 are its first parents; 12 is a merge
// of task branch tip 21 (21 <- 20 <- 11). So the heads that were merged are {21}; 20 is only inside that branch.
const hh = (n) => String(n).padStart(40, "0");
const rec = (n, parents) => ({ hash: hh(n), short: String(n), parents: parents.map(hh), author: "A", ms: n, subject: `c${n}`, taskIds: [] });
const MAIN_LOG = [rec(13, [12]), rec(12, [11, 21]), rec(21, [20]), rec(20, [11]), rec(11, [10]), rec(10, [])];
const EV = mergeEvidence(MAIN_LOG);

test("gitview: mergeEvidence follows the first parents and collects the merged heads", () => {
  assert.ok(EV, "a log gives evidence");
  assert.deepEqual([...EV.chain].sort(), [hh(10), hh(11), hh(12), hh(13)], "the default branch's own history");
  assert.deepEqual([...EV.merges], [hh(21)], "the second parent of a merge");
  assert.equal(EV.window, 6, "how many commits were read");
  // an octopus merge: every parent after the first
  const octo = mergeEvidence([rec(5, [4, 7, 8]), rec(4, [])]);
  assert.deepEqual([...octo.merges].sort(), [hh(7), hh(8)]);
  // the window ends: the first parent of the oldest record is still on the chain, nothing older is known
  const cut = mergeEvidence([rec(13, [12]), rec(12, [11, 21])]);
  assert.ok(cut.chain.has(hh(11)));
  assert.ok(!cut.chain.has(hh(10)));
  assert.deepEqual([...cut.merges], [hh(21)]);
  // no log, no evidence
  assert.equal(mergeEvidence([]), null);
  assert.equal(mergeEvidence(null), null);
  assert.equal(mergeEvidence([{ hash: "x" }]), null, "a record without parents is not a commit record");
});

const wt = (path, branch, extra = {}) => ({ path, head: hh(21), branch, detached: false, bare: false, locked: false, prunable: false, dirty: false, ...extra });
const OPTS = { defaultBranch: "main", evidence: EV };

test("gitview: merged worktree removable", () => {
  const rows = [
    wt("/r", "main", { primary: true, head: hh(13) }),
    wt("/w/done", "sa-1"),
    wt("/w/open", "sa-2", { head: hh(30) }),
    wt("/w/also-done", "sa-3"),
  ];
  assert.deepEqual(mergedRemovable(rows, new Set(["main", "sa-1", "sa-3"]), OPTS), ["/w/done", "/w/also-done"]);
  assert.deepEqual(mergedRemovable(rows, ["sa-1"], OPTS), ["/w/done"], "an array of branch names works as well");
  assert.deepEqual(mergedRemovable(rows, new Set(), OPTS), [], "nothing merged, nothing removable");
  assert.deepEqual(mergedRemovable([], new Set(["sa-1"]), OPTS), []);
  assert.deepEqual(mergedRemovable(null, null), []);
  const v = worktreeVerdict(rows[1], new Set(["sa-1"]), OPTS);
  assert.equal(v.removable, true);
  assert.equal(v.label, "merged, removable");
  assert.match(v.reason, /merged into main/);
  assert.match(v.reason, /no uncommitted changes/);
  assert.match(v.reason, /ignored files \(such as \.env\) are not checked/, "git worktree remove deletes ignored files too");
  assert.equal(worktreeVerdict(rows[2], new Set(["sa-1"]), OPTS).label, null, "an unmerged branch has no label");
});

test("gitview: a worktree is merged only when a merge of its head is in the default branch's history", () => {
  const merged = new Set(["sa-1"]);
  const none = (row, opts = OPTS) => {
    const v = worktreeVerdict(row, merged, opts);
    assert.equal(v.removable, false);
    assert.equal(v.label, null);
    return v.note;
  };
  assert.equal(worktreeVerdict(wt("/w/a", "sa-1"), merged, OPTS).removable, true, "the control: its head is a merged second parent");
  // is-ancestor says merged, but the head is a commit inside the merged branch: no merge of it
  assert.match(none(wt("/w/mid", "sa-1", { head: hh(20) })), /no merge of it was found in the last 6 commits of main/);
  // the head is on the default branch's own first-parent chain: nothing of its own (a fresh worktree, a fast-forward)
  assert.match(none(wt("/w/fresh", "sa-1", { head: hh(13) })), /no commits of its own/);
  assert.match(none(wt("/w/ff", "sa-1", { head: hh(11) })), /no commits of its own/);
  // another local branch is at the same commit: a fresh worktree at a merged branch's tip cannot be told from it
  assert.match(none(wt("/w/twin", "sa-1", { twin: true })), /another branch is at the same commit/);
  // no log evidence (the read failed or was lost): no label, and the note says the facts are unknown
  assert.match(none(wt("/w/a", "sa-1"), { defaultBranch: "main" }), /not known whether it is merged/);
  assert.match(none(wt("/w/a", "sa-1"), { defaultBranch: "main", evidence: null }), /facts were not read/);
  assert.deepEqual(mergedRemovable([wt("/w/a", "sa-1")], merged, { defaultBranch: "main" }), []);
});

test("gitview: main never removable", () => {
  const merged = new Set(["main", "master", "trunk"]);
  const onMain = { head: hh(21) };
  assert.deepEqual(mergedRemovable([wt("/r", "main", onMain)], merged, OPTS), [], "the default branch, by name");
  assert.deepEqual(mergedRemovable([wt("/r", "main", { ...onMain, primary: true })], merged, OPTS), []);
  assert.deepEqual(mergedRemovable([wt("/w/m", "main", onMain)], merged, OPTS), [], "main checked out in a linked worktree");
  assert.deepEqual(mergedRemovable([wt("/w/t", "trunk")], merged, { ...OPTS, defaultBranch: "trunk" }), [], "the project's default branch, whatever its name");
  assert.deepEqual(mergedRemovable([wt("/w/ma", "master")], merged, OPTS), [], "master counts as a default branch too");
  assert.deepEqual(mergedRemovable([wt("/r", "sa-5", { primary: true })], new Set(["sa-5"]), OPTS), [], "the primary worktree is never removable");
  const v = worktreeVerdict(wt("/r", "main"), merged, OPTS);
  assert.equal(v.removable, false);
  assert.equal(v.label, null);
  assert.match(v.note, /default branch/);
});

test("gitview: dirty, locked and live-source worktrees are never removable", () => {
  const merged = new Set(["sa-1"]);
  const base = wt("/w/sa-1", "sa-1");
  assert.deepEqual(mergedRemovable([base], merged, OPTS), ["/w/sa-1"], "the control: clean, unlocked, merged");
  const blocked = (extra, opts = {}) => mergedRemovable([{ ...base, ...extra }], merged, { ...OPTS, ...opts });
  assert.deepEqual(blocked({ dirty: true }), [], "uncommitted changes");
  assert.deepEqual(blocked({ dirty: undefined }), [], "dirtiness not known is not clean");
  assert.deepEqual(blocked({ dirty: null }), []);
  assert.deepEqual(blocked({ locked: true }), [], "locked");
  assert.deepEqual(blocked({}, { liveCheckouts: ["/w/sa-1"] }), [], "the checkout Sara reads as the live source");
  assert.deepEqual(blocked({}, { liveCheckouts: ["/w/sa-1/"] }), [], "a trailing slash is the same checkout");
  assert.deepEqual(blocked({}, { liveCheckouts: ["/other"] }), ["/w/sa-1"]);
  assert.deepEqual(blocked({ live: true }), [], "a row flagged live");
  assert.deepEqual(blocked({ detached: true, branch: null }), [], "a detached head has no branch to be merged");
  assert.deepEqual(blocked({ prunable: true }), [], "a worktree whose folder is gone");
  assert.deepEqual(blocked({ bare: true }), []);
  assert.deepEqual(blocked({ head: hh(13) }), [], "a branch on the default branch's own history has no commits of its own");
  assert.match(worktreeVerdict({ ...base, dirty: true }, merged, OPTS).note, /uncommitted changes/);
  assert.match(worktreeVerdict({ ...base, locked: true }, merged, OPTS).note, /locked/);
  assert.match(worktreeVerdict(base, merged, { ...OPTS, liveCheckouts: ["/w/sa-1"] }).note, /live source/);
  // a merged but blocked branch still says it is merged, and why it cannot be removed
  assert.equal(worktreeVerdict({ ...base, locked: true }, merged, OPTS).label, "merged");
});

test("gitview: the first worktree is the main checkout, however the root is spelled", () => {
  // git lists the main worktree first, by its real path; the project registered it through a link
  const rows = worktreeRows({
    worktrees: [wt("/real/x/main", "side"), wt("/real/x/wt-b", "sa-b")],
    refs: [],
    facts: { merged: new Set(["side", "sa-b"]), dirty: new Map([["/real/x/main", false], ["/real/x/wt-b", false]]), evidence: EV },
    repo: { root: "/link/x/main" },
    project: { repos: [] },
    home: "/h",
  });
  assert.equal(rows[0].primary, true, "the first worktree of `git worktree list` is the main checkout");
  assert.equal(rows[0].verdict.label, null);
  assert.match(rows[0].verdict.note, /main checkout/);
  assert.equal(rows[1].primary, false);
  assert.equal(rows[1].verdict.label, "merged, removable", "the control: a linked worktree");
  // and the registered root spelled as git prints it
  const same = worktreeRows({ worktrees: [wt("/real/x/wt-b", "sa-b"), wt("/real/x/main", "side")], refs: [], facts: {}, repo: { root: "/real/x/main/" }, project: { repos: [] }, home: "/h" });
  assert.equal(same[1].primary, true, "or by its path, when the main checkout is not first");
});

test("gitview: a failed repo's carried checkout is never removable", () => {
  // A failed repo has `live: null` and carries its last good read in `lastGood` (core/model.js). The checkout that read
  // came from is still where the work is: the owner acts on "merged, removable", so it must never say that.
  const R = "/h/Projects/App";
  const W1 = "/h/Projects/App-w1";
  const rowOf = (repoFields) =>
    worktreeRows({
      worktrees: [{ path: R, branch: "main", head: "c0" }, { path: W1, branch: "feat", head: "h1" }],
      refs: [{ kind: "branch", name: "main", oid: "c0" }, { kind: "branch", name: "feat", oid: "h1" }],
      facts: { merged: new Set(["feat"]), dirty: new Map([[W1, false]]), evidence: { chain: new Set(["c0"]), merges: new Set(["h1"]), window: 10 } },
      repo: { root: R },
      project: { repos: [{ root: R, machine: null, ...repoFields }] },
      home: "/h",
    }).find((w) => w.path === W1);
  // the control: the carried read came from the main checkout, so the merged, clean linked worktree is removable
  assert.equal(rowOf({ state: "failed", live: null, lastGood: { checkout: R } }).verdict.label, "merged, removable");
  for (const checkout of [W1, "~/Projects/App-w1", `${W1}/`]) {
    const w = rowOf({ state: "failed", live: null, lastGood: { checkout } });
    assert.equal(w.verdict.removable, false, `${checkout}: a failed repo's carried checkout is not removable`);
    assert.equal(w.verdict.label, "merged");
    assert.equal(w.verdict.note, "not removable: it is the live source");
    assert.equal(w.live, true, "the row keeps its live source chip");
  }
  // a live repo's checkout stays blocked as before
  const live = rowOf({ state: "live", live: { checkout: W1 }, lastGood: null });
  assert.equal(live.verdict.removable, false);
  assert.equal(live.verdict.note, "not removable: it is the live source");
  assert.equal(live.live, true);
});

test("gitview: the default branch's name is cleaned wherever a note or reason draws it", () => {
  const evil = "ma\u{202e}in\u0085x";
  const ok = worktreeVerdict(wt("/w/a", "sa-1"), new Set(["sa-1"]), { defaultBranch: evil, evidence: EV });
  assert.equal(ok.removable, true);
  assert.match(ok.reason, /merged into mainx,/, "the name without its controls");
  const fresh = worktreeVerdict(wt("/w/f", "sa-1", { head: hh(13) }), new Set(["sa-1"]), { defaultBranch: evil, evidence: EV });
  const unmerged = worktreeVerdict(wt("/w/u", "sa-1", { head: hh(20) }), new Set(["sa-1"]), { defaultBranch: evil, evidence: EV });
  for (const text of [ok.reason, fresh.note, unmerged.note]) assert.doesNotMatch(text, /[\u0080-\u009f\u{202a}-\u{202e}\u{2066}-\u{2069}]/u);
});

test("gitview: cleanText turns U+2028 and U+2029 into spaces", () => {
  assert.equal(cleanText("a\u{2028}b\u{2029}c"), "a b c");
  assert.equal(cleanText("one\u{2028}\u{2029}two"), "one two", "a run of breaks is one space");
});

test("gitview: a thrown error without a reason reads 'git could not run'", async () => {
  assert.equal(reasonText("failed"), "git could not run");
  const q = createQueries();
  const t = startQuery(q, "repo", "k", 0);
  const r = await settle(q, "repo", t, async () => {
    throw new TypeError("x is undefined");
  });
  assert.equal(r.reason, "failed");
  assert.equal(reasonText(r.reason), "git could not run");
});

test("gitview: counts sit beside their caps", () => {
  assert.equal(countText(3, false, 1000), "3 / 1,000");
  assert.equal(countText(1000, true, 1000), "1,000+ / 1,000", "the plus stays when the list was cut");
  assert.equal(countText(0, false, 20000), "0 / 20,000");
});

test("gitview: skipped files are counted by reason", () => {
  const s = (reason, n = 1) => Array.from({ length: n }, (_, i) => ({ path: `${reason}-${i}.txt`, reason }));
  assert.equal(skippedText([]), "", "nothing left out: no line");
  assert.equal(skippedText(undefined), "");
  assert.equal(skippedText(null), "");
  assert.equal(skippedText(s("hardlink")), "Not counted: 1 hard link");
  assert.equal(skippedText(s("hardlink", 2)), "Not counted: 2 hard links");
  assert.equal(skippedText(s("budget", 3)), "Not counted: 3 past the check limit");
  assert.equal(skippedText(s("control")), "Not counted: 1 unusual name");
  // every path refusal code is an unusual name; a code the view has not heard of is too
  assert.equal(skippedText(["control", "chars", "dash", "dotdot", "too-long", "absolute", "not-canonical", "git-dir", "something-new"].flatMap((r) => s(r))), "Not counted: 9 unusual names");
  // one line, by reason, in a fixed order whatever order they came in
  const mixed = [...s("control"), ...s("budget", 2), ...s("hardlink")];
  assert.equal(skippedText(mixed), "Not counted: 1 hard link, 2 past the check limit, 1 unusual name");
  // no file name reaches the line
  assert.ok(!/\.txt/.test(skippedText(mixed)));
  assert.equal(skippedText([{ path: "a\u202e.txt", reason: "control" }]), "Not counted: 1 unusual name");
});

test('gitview: pushText says "3 not pushed" and "no upstream"', () => {
  const ref = (o) => ({ kind: "branch", name: "b", upstream: "origin/b", ahead: 0, behind: 0, gone: false, ...o });
  assert.equal(pushText(ref({ ahead: 3 })).text, "3 not pushed");
  assert.equal(pushText(ref({ ahead: 1 })).text, "1 not pushed");
  assert.equal(pushText(ref({ ahead: 3 })).tone, "amber");
  assert.equal(pushText(ref({ upstream: null, ahead: null, behind: null })).text, "no upstream");
  assert.equal(pushText(ref({})).text, "up to date");
  assert.equal(pushText(ref({ behind: 2 })).text, "2 behind");
  assert.equal(pushText(ref({ ahead: 2, behind: 1 })).text, "2 not pushed · 1 behind");
  assert.equal(pushText(ref({ gone: true, ahead: null, behind: null })).text, "upstream gone");
});

test("gitview: cleanText strips controls and bidi, keeps Persian", () => {
  assert.equal(cleanText("\u001b[31mred\u001b[0m ok"), "red ok");
  assert.equal(cleanText("\u001b]0;title\u0007after"), "after", "an OSC title sequence goes whole");
  assert.equal(cleanText("a\u202eb\u202ac\u2066d\u2069e\u202dd"), "abcded", "embeddings, overrides and isolates");
  assert.equal(cleanText("a\u0000b\u0007c\u007fd\u009be"), "abcde");
  assert.equal(cleanText("line one\nline two\r\n\ttabbed"), "line one line two tabbed");
  const fa = "می\u200cخواهم نوشتن";
  assert.equal(cleanText(fa), fa, "the ZWNJ stays");
  assert.equal(cleanText("x".repeat(300), 20), `${"x".repeat(19)}…`);
  assert.equal(cleanText("😀".repeat(30), 5).length <= 5, true, "never splits a surrogate pair");
  assert.equal(cleanText(null), "");
  assert.equal(cleanText(42), "42");
});

test("gitview: changeGroups leaves sensitive paths out of the counts", () => {
  const g = validateGlobs(DEFAULT_SENSITIVE).globs;
  const e = (kind, xy, path, origPath = null) => ({ kind, xy, path, origPath });
  const out = changeGroups(
    [e("changed", "M.", "a.js"), e("changed", ".M", "b.js"), e("changed", "MM", "c.js"), e("untracked", "??", "n.txt"), e("untracked", "??", ".env"), e("changed", "A.", "keys/server.pem"), e("renamed", "R.", "new.js", "old.js"), e("unmerged", "UU", "x.js")],
    g,
  );
  assert.deepEqual(out.staged.map((f) => f.path), ["a.js", "c.js", "keys/server.pem", "new.js"]);
  assert.deepEqual(out.unstaged.map((f) => f.path), ["b.js", "c.js"]);
  assert.deepEqual(out.untracked.map((f) => f.path), ["n.txt", ".env"]);
  assert.deepEqual(out.counts, { staged: 3, unstaged: 2, untracked: 1, conflicted: 1 });
  assert.equal(out.sensitive, 2, ".env and keys/server.pem, once each, counted apart");
  assert.equal(out.staged.find((f) => f.path === "keys/server.pem").sensitive, true);
  assert.equal(out.untracked.find((f) => f.path === ".env").sensitive, true);
  assert.equal(out.staged.find((f) => f.path === "new.js").origPath, "old.js");
});

test("gitview: defaultBranchOf follows origin/HEAD, then main, then master", () => {
  const b = (name, oid = "1".repeat(40)) => ({ kind: "branch", name, ref: `refs/heads/${name}`, oid, symref: null });
  const origin = (target) => ({ kind: "remote", name: "origin/HEAD", ref: "refs/remotes/origin/HEAD", oid: "1".repeat(40), symref: `refs/remotes/origin/${target}` });
  assert.deepEqual(defaultBranchOf([b("dev"), b("trunk"), origin("trunk")]), { name: "trunk", ref: "refs/heads/trunk", oid: "1".repeat(40) });
  assert.equal(defaultBranchOf([b("feature"), b("main")]).name, "main");
  assert.equal(defaultBranchOf([b("feature"), b("master")]).name, "master");
  assert.equal(defaultBranchOf([b("feature")]), null);
  assert.equal(defaultBranchOf([]), null);
  // origin/HEAD names a branch that has no local copy: the remote ref is the base
  const remote = { kind: "remote", name: "origin/main", ref: "refs/remotes/origin/main", oid: "2".repeat(40), symref: null };
  assert.deepEqual(defaultBranchOf([b("feature"), origin("main"), remote]), { name: "main", ref: "refs/remotes/origin/main", oid: "2".repeat(40) });
});

test("gitview: diffView marks binary, truncated and refused diffs", () => {
  const res = (o) => ({ ok: true, reason: null, text: null, truncated: false, binary: false, skipped: [], ...o });
  assert.match(diffView(res({ binary: true, reason: "binary" })).note, /Binary file/);
  assert.match(diffView(res({ reason: "too-large", truncated: true })).note, /200,000 bytes/);
  assert.equal(diffView(res({ ok: false, reason: "sensitive" })).note, "sensitive, not shown");
  // a reason the service adds later (or a hardlink refusal) is shown generically, never thrown on
  assert.equal(diffView(res({ ok: false, reason: "hardlink" })).note, "not a plain file");
  assert.match(diffView(res({ ok: false, reason: "brand-new-code" })).note, /^refused \(brand-new-code\)$/);
  assert.equal(diffView(res({ ok: false, reason: undefined })).note, "no answer");
  const d = diffView(res({ text: "diff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new\n ctx\n", truncated: true }));
  assert.deepEqual(d.lines.map((l) => l.kind), ["meta", "hunk", "del", "add", "ctx"]);
  assert.match(d.note, /Cut at 200,000 bytes/);
  assert.equal(diffView(res({ text: "" })).note, "No changes");
  const long = diffView(res({ text: Array.from({ length: 1000 }, (_, i) => `+l${i}`).join("\n") }), { maxLines: 10 });
  assert.equal(long.lines.length, 10);
  assert.equal(long.hidden, 990);
  const evil = diffView(res({ text: "+\u001b[31mred\u202e\n" }));
  assert.equal(evil.lines[0].text, "+red");
});

test("gitview: queries debounce 250 ms and drop a stale answer", () => {
  const q = createQueries();
  assert.equal(DEBOUNCE_MS, 250);
  assert.equal(wantQuery(q, "files", "k1", 1000), true);
  assert.equal(takeDue(q, "files", 1249), null, "not due before 250 ms");
  // a newer want replaces the older one and restarts the clock
  assert.equal(wantQuery(q, "files", "k2", 1200), true);
  assert.equal(takeDue(q, "files", 1449), null);
  const t2 = takeDue(q, "files", 1450);
  assert.deepEqual(t2, { token: 1, key: "k2" });
  assert.equal(takeDue(q, "files", 1451), null, "taken once");
  // the same key again while it is wanted or in flight is not a new query
  assert.equal(wantQuery(q, "files", "k2", 1500), false);
  // two queries in flight: the first to answer, answering last, is stale
  const t3 = startQuery(q, "files", "k3", 1600);
  assert.equal(t3, 2);
  assert.equal(finishQuery(q, "files", t3), true);
  assert.equal(finishQuery(q, "files", t2.token), false, "the older query answers last and is dropped");
  // the older answering first is dropped too: the newer one will answer
  const a = startQuery(q, "diff", "x", 0);
  const b = startQuery(q, "diff", "y", 1);
  assert.equal(finishQuery(q, "diff", a), false);
  assert.equal(finishQuery(q, "diff", b), true);
});

test("gitview: a query with no answer for 20 s is lost", async () => {
  assert.equal(LOST_MS, 20_000);
  const q = createQueries();
  assert.equal(queryState(q, "repo", 0), "idle");
  const t = startQuery(q, "repo", "k", 1000);
  assert.equal(queryState(q, "repo", 1001), "loading");
  assert.equal(queryState(q, "repo", 21_000), "loading", "20 s exactly is still loading");
  assert.equal(queryState(q, "repo", 21_001), "lost");
  // a retry is a new query and the old answer is dropped
  const t2 = startQuery(q, "repo", "k", 22_000);
  assert.equal(queryState(q, "repo", 22_001), "loading");
  assert.equal(finishQuery(q, "repo", t), false);
  // a Lost error from the git service marks it at once
  const t3 = startQuery(q, "repo", "k", 30_000);
  const lost = await settle(q, "repo", t3, async () => {
    const e = new Error("lost");
    e.name = "Lost";
    throw e;
  });
  assert.equal(lost.lost, true);
  assert.equal(queryState(q, "repo", 30_001), "lost");
  // settle: a value, a failure that names its reason, a stale one
  const t4 = startQuery(q, "repo", "k", 31_000);
  assert.deepEqual(await settle(q, "repo", t4, async () => 7), { stale: false, lost: false, value: 7, reason: null });
  const t5 = startQuery(q, "repo", "k", 32_000);
  const failed = await settle(q, "repo", t5, async () => {
    const e = new Error("exec-failed");
    e.reason = "exec-failed";
    throw e;
  });
  assert.deepEqual([failed.stale, failed.lost, failed.value, failed.reason], [false, false, null, "exec-failed"]);
  const t6 = startQuery(q, "repo", "k", 33_000);
  const slow = settle(q, "repo", t6, async () => "slow");
  startQuery(q, "repo", "k", 33_001);
  assert.equal((await slow).stale, true);
});

test("gitview: an answer from the read resets the lost clock", () => {
  const q = createQueries();
  const t = startQuery(q, "repo", "k", 1000);
  touchQuery(q, "repo", t, 20_000);
  assert.equal(queryState(q, "repo", 39_999), "loading", "20 s after the last answer, not after the start");
  assert.equal(queryState(q, "repo", 40_001), "lost", "silence for more than 20 s is still lost");
  // a stale token, or a read that is over, changes nothing
  const t2 = startQuery(q, "repo", "k", 50_000);
  touchQuery(q, "repo", t, 60_000);
  assert.equal(queryState(q, "repo", 70_001), "lost", "an older query's answer does not keep the newer one alive");
  finishQuery(q, "repo", t2);
  touchQuery(q, "repo", t2, 80_000);
  assert.equal(queryState(q, "repo", 200_000), "idle");
});
