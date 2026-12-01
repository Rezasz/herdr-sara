// What the Git report says (design §7): decided here on in-memory data, drawn by roles/git.js and roles/git/*.
// Pure: no IO, no clock (`now` is an argument), no Herdr. Repo text (subjects, authors, names, diffs) is data:
// everything that reaches the screen goes through cleanText first.
import { expandHome } from "./model.js";
import { isSensitive } from "./paths.js";
import { formatTime } from "./time.js";

export const DEBOUNCE_MS = 250; // a selection waits this long before it starts a query
export const LOST_MS = 20_000; // a query silent for this long (since its last answered call) is shown as "Still waiting…"
export const REFRESH_MS = 30_000; // the open Git report reads again after this long
export const DIFF_BYTES = 200_000; // adapters/git.js CAPS.diffBytes: a patch is cut here
// What the service reads at most (adapters/git.js CAPS.numstatFiles, statusEntries, refs): shown beside the counts.
export const LIST_CAPS = { files: 5_000, changes: 20_000, branches: 1_000 };
export const SHOW = { commits: 100, files: 200, entries: 100, branches: 60, worktrees: 40, diffLines: 400, lineChars: 400, candidates: 20 };

const arr = (x) => (Array.isArray(x) ? x : []);
// toLocaleString does not group digits in the mod runtime.
const grouped = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

// "12 / 5,000": a count beside the cap it is read under, with a "+" when the list was cut.
export const countText = (n, cut, cap) => `${grouped(n)}${cut ? "+" : ""} / ${grouped(cap)}`;

// "Not counted: 1 hard link, 2 past the check limit, 1 unusual name": what a working-tree numstat left out, by reason
// (adapters/git.js `skipped`: `hardlink`, `budget`, else a path refusal code from core/paths.js). No file name is drawn.
// "" when nothing was left out.
export function skippedText(skipped) {
  const n = { hardlink: 0, budget: 0, name: 0 };
  for (const x of arr(skipped)) n[x?.reason === "hardlink" ? "hardlink" : x?.reason === "budget" ? "budget" : "name"]++;
  const parts = [
    n.hardlink > 0 ? `${grouped(n.hardlink)} hard link${n.hardlink === 1 ? "" : "s"}` : null,
    n.budget > 0 ? `${grouped(n.budget)} past the check limit` : null,
    n.name > 0 ? `${grouped(n.name)} unusual name${n.name === 1 ? "" : "s"}` : null,
  ].filter(Boolean);
  return parts.length ? `Not counted: ${parts.join(", ")}` : "";
}

// ---- repo text ----------------------------------------------------------------------------------------------------

// ANSI escapes whole (CSI, OSC up to BEL or ST, two-byte), then the C0 and C1 controls, DEL, and the bidi embeddings,
// overrides and isolates (U+202A–U+202E, U+2066–U+2069). The ZWNJ (U+200C) and the bidi marks stay: Persian needs them.
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;
const BREAKS = /[\t\n\u000b\u000c\r\u2028\u2029]+/g;
const DROP = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

function scrub(x) {
  const t = typeof x === "string" ? x : x == null ? "" : String(x);
  return t.replace(ANSI, "");
}

// Cut to `cap` UTF-16 units ending in "…", never between the halves of a surrogate pair.
function clip(t, cap) {
  if (t.length <= cap) return t;
  let end = Math.max(0, cap - 1);
  const last = t.charCodeAt(end - 1);
  if (end > 0 && last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${t.slice(0, end)}…`;
}

// One line of clean text: no escapes, no controls, no bidi overrides; line breaks and tabs become one space.
export function cleanText(x, cap = 200) {
  return clip(scrub(x).replace(BREAKS, " ").replace(DROP, "").trim(), cap);
}

// A line of a diff: as cleanText, but the indentation stays (a tab is four spaces).
function cleanLine(x, cap) {
  return clip(scrub(x).replace(/\t/g, "    ").replace(DROP, ""), cap);
}

export function shortPath(path, home) {
  const p = typeof path === "string" ? path : "";
  const h = typeof home === "string" ? home.replace(/\/+$/, "") : "";
  return h && (p === h || p.startsWith(`${h}/`)) ? `~${p.slice(h.length)}` : p;
}

const REASONS = {
  sensitive: "sensitive, not shown",
  binary: "binary file",
  "too-large": "too large to show",
  symlink: "a link, not read",
  hardlink: "not a plain file",
  outside: "outside the checkout",
  "not-a-file": "not a file",
  "not-found": "not in that revision",
  "bad-ref": "revision not found",
  "bad-root": "this checkout cannot be read",
  "bad-glob": "a sensitive-path pattern is invalid",
  "git-failed": "git could not read this",
  "exec-failed": "git could not run",
  failed: "git could not run", // an error that named no reason (settle)
  "unsafe-config": "the repo's git settings were refused",
  root: "a root commit has no parent to compare with",
  lost: "no answer",
};

// A refusal or failure code in words. Never repo content.
export function reasonText(reason) {
  if (typeof reason !== "string" || reason === "") return "no answer";
  return Object.hasOwn(REASONS, reason) ? REASONS[reason] : `refused (${cleanText(reason, 30)})`;
}

// ---- commits ------------------------------------------------------------------------------------------------------

// `log` is a git log, newest first. first = the earliest commit that names the task, last = the latest, count = how many
// do; ties in time go by log order. The Inspector shows these as the task's actual-time evidence.
export function commitsForTask(log, taskId) {
  let first = null;
  let last = null;
  let count = 0;
  arr(log).forEach((c, i) => {
    if (!Array.isArray(c?.taskIds) || !c.taskIds.includes(taskId)) return;
    count++;
    const ms = Number.isFinite(c.ms) ? c.ms : 0;
    // a later position in a newest-first log is an older commit
    if (first === null || ms < first.ms || (ms === first.ms && i > first.i)) first = { ms, i, c };
    if (last === null || ms > last.ms || (ms === last.ms && i < last.i)) last = { ms, i, c };
  });
  return { first: first?.c ?? null, last: last?.c ?? null, count };
}

// The chips of a commit: its Task ids, each linked to the project's task only when that ID is in its Tasks table.
export function taskChips(commit, project) {
  const byId = new Map(arr(project?.tasks).map((t) => [t.id, t]));
  return arr(commit?.taskIds).map((id) => ({ id, key: byId.get(id)?.key ?? null }));
}

// ---- refs and worktrees -------------------------------------------------------------------------------------------

// "3 not pushed", "2 behind", "no upstream": from the counts git gave for the branch against its upstream, as of the
// last fetch (Sara never fetches).
export function pushText(ref) {
  if (!ref?.upstream) return { text: "no upstream", tone: "neutral" };
  if (ref.gone) return { text: "upstream gone", tone: "amber" };
  const ahead = ref.ahead ?? 0;
  const behind = ref.behind ?? 0;
  if (ahead > 0 && behind > 0) return { text: `${ahead} not pushed · ${behind} behind`, tone: "amber" };
  if (ahead > 0) return { text: `${ahead} not pushed`, tone: "amber" };
  if (behind > 0) return { text: `${behind} behind`, tone: "neutral" };
  return { text: "up to date", tone: "mint" };
}

// The branch the others are compared with: what origin/HEAD points at (its local branch when there is one), else main,
// else master. → {name, ref, oid} or null.
export function defaultBranchOf(refs) {
  const all = arr(refs);
  const heads = all.filter((r) => r.kind === "branch");
  const origin = all.find((r) => r.kind === "remote" && /^[^/]+\/HEAD$/.test(r.name) && typeof r.symref === "string");
  if (origin) {
    const remote = origin.name.slice(0, -"HEAD".length);
    const prefix = `refs/remotes/${remote}`;
    if (origin.symref.startsWith(prefix) && origin.symref.length > prefix.length) {
      const name = origin.symref.slice(prefix.length);
      const local = heads.find((r) => r.name === name);
      if (local) return { name, ref: local.ref, oid: local.oid };
      const remoteRef = all.find((r) => r.kind === "remote" && r.ref === origin.symref);
      if (remoteRef) return { name, ref: remoteRef.ref, oid: remoteRef.oid };
    }
  }
  for (const name of ["main", "master"]) {
    const local = heads.find((r) => r.name === name);
    if (local) return { name, ref: local.ref, oid: local.oid };
  }
  return null;
}

const setOf = (m) => (m instanceof Set ? m : m instanceof Map ? new Set([...m].filter(([, v]) => v).map(([k]) => k)) : new Set(arr(m)));
const trimSlash = (p) => (typeof p === "string" && p.length > 1 ? p.replace(/\/+$/, "") : p);
const NEVER = (note) => ({ removable: false, label: null, reason: null, note });

// What the default branch's own history says about merges. `commits` = a `log` of the default branch, newest first (at
// most 100). The chain is the tip and its first parents, the line the default branch itself grew along; a merge's later
// parents are the heads that were merged into it. Only a head in `merges` was merged: a head on the chain has no commits
// of its own (a fresh worktree, a fast-forward), and one that is neither has no merge of it in this window. null when the
// log is empty or is not a log.
export function mergeEvidence(commits) {
  const list = arr(commits);
  if (list.length === 0 || list.some((c) => typeof c?.hash !== "string" || !Array.isArray(c.parents))) return null;
  const byHash = new Map(list.map((c) => [c.hash, c]));
  const chain = new Set();
  const merges = new Set();
  let hash = list[0].hash;
  while (hash && !chain.has(hash)) {
    chain.add(hash); // also the first parent of the oldest record: it is on the chain, nothing older is known
    const c = byHash.get(hash);
    if (!c) break;
    for (const p of c.parents.slice(1)) merges.add(p);
    hash = c.parents[0];
  }
  return { chain, merges, window: list.length };
}

// Whether a worktree may be called "merged, removable": a label with its reason, never a button. Row: a worktree of
// `git worktree list` plus `primary` (the main checkout), `live`, `dirty` (true or false; anything else is "not known"
// and blocks) and `twin` (another local branch is at its commit). `merged` = the branch names that are ancestors of the
// default branch; that alone is not a merge (a fresh worktree is an ancestor once main moves on), so the head must also
// be a merged head in `evidence` (mergeEvidence of the default branch's log); without evidence nothing is labelled. It
// never applies to the default branch, the main checkout, the project's live source, a worktree with uncommitted changes
// (or not known to be clean), a locked one, a detached one or one whose folder is gone.
export function worktreeVerdict(row, merged, { defaultBranch = "main", liveCheckouts = [], evidence = null } = {}) {
  if (!row || typeof row.path !== "string") return NEVER(null);
  if (row.bare) return NEVER("bare repository");
  if (row.branch && (row.branch === defaultBranch || row.branch === "main" || row.branch === "master")) return NEVER("default branch: never removable");
  if (row.primary) return NEVER("the main checkout: never removable");
  if (!row.branch) return NEVER("detached head: no branch to be merged");
  const base = cleanText(defaultBranch, 80); // a branch name is repo text
  if (!evidence?.chain) return NEVER("not known whether it is merged: the facts were not read");
  if (row.head && evidence.chain.has(row.head)) return NEVER(`on ${base}'s own history: no commits of its own`);
  if (!evidence.merges.has(row.head) || !setOf(merged).has(row.branch)) return NEVER(`no merge of it was found in the last ${evidence.window} commits of ${base}`);
  if (row.twin) return NEVER("another branch is at the same commit: a merge of that branch is not a merge of this one");
  const blocked = (why) => ({ removable: false, label: "merged", reason: null, note: `not removable: ${why}` });
  const live = arr(liveCheckouts).map(trimSlash);
  if (row.live === true || live.includes(trimSlash(row.path))) return blocked("it is the live source");
  if (row.prunable) return blocked("its folder is already gone");
  if (row.locked) return blocked("it is locked");
  if (row.dirty === true) return blocked("it has uncommitted changes");
  if (row.dirty !== false) return blocked("uncommitted changes not checked");
  return {
    removable: true,
    label: "merged, removable",
    // git worktree remove deletes ignored files too, and the status read leaves them out
    reason: `merged into ${base}, no uncommitted changes, not locked, not the live source; ignored files (such as .env) are not checked`,
    note: null,
  };
}

// The paths of the worktrees that may be called "merged, removable".
export function mergedRemovable(worktrees, merged, opts = {}) {
  return arr(worktrees).filter((r) => worktreeVerdict(r, merged, opts).removable).map((r) => r.path);
}

// The Refs & worktrees rows: each worktree of `git worktree list` with its verdict. `facts` = {merged: Set of branch
// names, dirty: Map path → boolean, evidence: mergeEvidence of the default branch's log}; `home` expands "~" in the repo's
// root and the live checkouts. git lists the main worktree first, whatever way the root was written down.
export function worktreeRows({ worktrees, refs, facts = {}, repo, project, home }) {
  const base = defaultBranchOf(refs);
  const root = trimSlash(expandHome(repo?.root ?? "", home));
  const liveCheckouts = arr(project?.repos).map((r) => (r?.lastGood ?? r?.live)?.checkout).filter((p) => typeof p === "string").map((p) => trimSlash(expandHome(p, home)));
  const heads = arr(refs).filter((r) => r.kind === "branch");
  const byBranch = new Map(heads.map((r) => [r.name, r]));
  const dirty = facts.dirty instanceof Map ? facts.dirty : new Map();
  return arr(worktrees).slice(0, SHOW.worktrees).map((w, i) => {
    const twin = typeof w.head === "string" && heads.some((r) => r.name !== w.branch && r.oid === w.head);
    const row = { ...w, primary: i === 0 || trimSlash(w.path) === root, dirty: dirty.get(w.path), twin };
    const ref = w.branch ? byBranch.get(w.branch) : null;
    return {
      ...row,
      name: String(w.path).split("/").filter(Boolean).pop() ?? w.path,
      push: ref ? pushText(ref) : null,
      verdict: worktreeVerdict(row, facts.merged, { defaultBranch: base?.name ?? "main", liveCheckouts, evidence: facts.evidence ?? null }),
      live: liveCheckouts.includes(trimSlash(w.path)),
    };
  });
}

// ---- changes ------------------------------------------------------------------------------------------------------

// `status` entries as the Changes lists: staged, unstaged and untracked (a conflicted path apart). A sensitive path is
// listed, marked, and left out of the counts. A path in both columns (MM) is in both lists.
export function changeGroups(entries, globs) {
  const out = { staged: [], unstaged: [], untracked: [], conflicted: [], counts: { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }, sensitive: 0 };
  const sens = new Set();
  const add = (list, key, e, mark) => {
    const sensitive = isSensitive(e.path, globs);
    if (sensitive) sens.add(e.path);
    else out.counts[key]++;
    list.push({ path: e.path, origPath: e.origPath ?? null, mark, sensitive, kind: e.kind });
  };
  for (const e of arr(entries)) {
    if (e.kind === "untracked") add(out.untracked, "untracked", e, "?");
    else if (e.kind === "unmerged") add(out.conflicted, "conflicted", e, "U");
    else if (e.kind !== "ignored") {
      if (e.xy?.[0] && e.xy[0] !== ".") add(out.staged, "staged", e, e.xy[0]);
      if (e.xy?.[1] && e.xy[1] !== ".") add(out.unstaged, "unstaged", e, e.xy[1]);
    }
  }
  out.sensitive = sens.size;
  return out;
}

const KIND = [
  [/^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|old mode|new mode|similarity |rename |copy |Binary files|\\ )/, "meta"],
  [/^@@/, "hunk"],
  [/^\+/, "add"],
  [/^-/, "del"],
];

// A diff result of adapters/git.js as lines to draw: each cleaned and classed, at most `maxLines`, with how many were
// left out and a note (binary, too large, cut at its byte cap, refused).
export function diffView(result, { maxLines = SHOW.diffLines } = {}) {
  const none = (note, tone = "neutral", extra = {}) => ({ note, tone, lines: [], hidden: 0, binary: false, ...extra });
  if (!result) return none(null);
  if (!result.ok) return none(reasonText(result.reason), "amber");
  if (result.binary) return none("Binary file: no diff shown", "neutral", { binary: true });
  if (result.reason === "too-large") return none(`Larger than ${grouped(DIFF_BYTES)} bytes: not diffed`, "amber");
  if (typeof result.text !== "string") return none("No diff");
  if (result.text === "") return none("No changes");
  const all = result.text.split("\n");
  if (all.at(-1) === "") all.pop();
  const lines = all.slice(0, maxLines).map((raw) => ({ kind: KIND.find(([re]) => re.test(raw))?.[1] ?? "ctx", text: cleanLine(raw, SHOW.lineChars) }));
  const notes = [];
  if (result.truncated) notes.push(`Cut at ${grouped(DIFF_BYTES)} bytes`);
  if (all.length > lines.length) notes.push(`${all.length - lines.length} more lines not shown`);
  return { note: notes.length ? notes.join(" · ") : null, tone: "amber", lines, hidden: Math.max(0, all.length - lines.length), binary: false };
}

// ---- header facts and the picker ----------------------------------------------------------------------------------

// The facts under the title: branch, HEAD, comparison base, uncommitted counts, last fetch. [{label, value}].
export function repoFacts(d, { offsetMin = 0, globs = [], base = null } = {}) {
  const st = d?.status;
  const branch = st?.branch;
  const groups = changeGroups(st?.entries, globs);
  const c = groups.counts;
  const parts = [];
  if (c.staged) parts.push(`${c.staged} staged`);
  if (c.unstaged) parts.push(`${c.unstaged} unstaged`);
  if (c.untracked) parts.push(`${c.untracked} untracked`);
  if (c.conflicted) parts.push(`${c.conflicted} conflicted`);
  let uncommitted = st?.ok ? (parts.length ? parts.join(" · ") : "clean") : "not read";
  if (st?.ok && st.truncated) uncommitted += " (list cut)";
  if (groups.sensitive) uncommitted += ` · ${groups.sensitive} sensitive, not counted`;
  const oid = branch?.oid ?? d?.log?.commits?.[0]?.hash ?? null;
  const fetch = d?.fetch;
  return [
    { label: "Branch", value: branch ? (branch.detached ? "detached HEAD" : cleanText(branch.head, 80) || "unknown") : "unknown" },
    { label: "HEAD", value: oid ? oid.slice(0, 7) : "none yet" },
    { label: "Base", value: base ? cleanText(base, 80) : "no main or master found" },
    { label: "Uncommitted", value: uncommitted },
    { label: "Last fetch", value: fetch?.ok ? (fetch.ms ? `${formatTime(fetch.ms, offsetMin, "D MMM YYYY HH:mm")} (read from the repo)` : "never fetched") : "not known" },
  ];
}

export const checkoutKey = (repo, root) => `${repo?.machine ?? ""}|${root}`;

// The repo and checkout the picker names. `pick` = {repoId, root}; a root other than the repo's own must be one of
// `knownRoots` (its worktrees), else the repo's own root is used. null when the project has no repo.
export function resolvePick(project, pick, knownRoots = []) {
  const repos = arr(project?.repos);
  if (!repos.length) return null;
  const repo = repos.find((r) => r.id === pick?.repoId) ?? repos[0];
  const root = pick?.repoId === repo.id && typeof pick.root === "string" && (pick.root === repo.root || arr(knownRoots).includes(pick.root)) ? pick.root : repo.root;
  return { repo, root, key: checkoutKey(repo, root) };
}

// "Sara · sara · This Mac · ~/Projects/sara": project · repo · machine · checkout path, in plain text.
export function pickerLine(project, repo, root, home) {
  return [project?.name ?? "", repo?.label || repo?.id || "", repo?.machine ?? "This Mac", shortPath(root, home)].map((t) => cleanText(t, 120)).join(" · ");
}

// ---- queries ------------------------------------------------------------------------------------------------------
// One entry per channel (repo, files, diff, …): every query gets a token, only the newest token's answer is kept, a
// selection waits DEBOUNCE_MS before it starts (compared on the next tick: there is no setTimeout), and a query with no
// answer for LOST_MS is lost.

export const createQueries = () => new Map();

function chan(q, ch) {
  let st = q.get(ch);
  if (!st) {
    st = { token: 0, key: null, want: null, inflight: null, lost: false };
    q.set(ch, st);
  }
  return st;
}

// Wants `key` on `ch` from `now + debounce`. false when it is already wanted or in flight (unless `force`).
export function wantQuery(q, ch, key, now, { debounce = DEBOUNCE_MS, force = false } = {}) {
  const st = chan(q, ch);
  if (!force && st.key === key && (st.want || st.inflight)) return false;
  st.want = { key, dueMs: now + debounce };
  st.key = key;
  return true;
}

export function startQuery(q, ch, key, now) {
  const st = chan(q, ch);
  st.token += 1;
  st.key = key;
  st.want = null;
  st.lost = false;
  st.inflight = { token: st.token, key, since: now };
  return st.token;
}

// The wanted query, once it is due: started, → {token, key}; else null.
export function takeDue(q, ch, now) {
  const st = chan(q, ch);
  if (!st.want || now < st.want.dueMs) return null;
  const { key } = st.want;
  return { token: startQuery(q, ch, key, now), key };
}

// true when `token` is still the newest query's: its answer may be kept. A stale answer returns false.
export function finishQuery(q, ch, token) {
  const st = chan(q, ch);
  if (token !== st.token) return false;
  st.inflight = null;
  st.lost = false;
  return true;
}

// An answer to one of the read's calls: the lost clock counts silence since the last answer, not the whole read.
export function touchQuery(q, ch, token, now) {
  const st = q.get(ch);
  if (st && st.token === token && st.inflight && !st.lost) st.inflight.since = now;
}

export function markLost(q, ch, token) {
  const st = chan(q, ch);
  if (token === st.token && st.inflight) st.lost = true;
}

// The key the channel last wanted or started, or null.
export const queryKey = (q, ch) => q.get(ch)?.key ?? null;

// idle | waiting (wanted, debouncing) | loading | lost.
export function queryState(q, ch, now) {
  const st = q.get(ch);
  if (!st) return "idle";
  if (st.inflight) return st.lost || now - st.inflight.since > LOST_MS ? "lost" : "loading";
  return st.want ? "waiting" : "idle";
}

// Awaits `work()` for the query `token`: {stale} when a newer query has started meanwhile (nothing is kept), {lost} when
// the git service gave the call up, else {value} or, when it failed, {reason}.
export async function settle(q, ch, token, work) {
  let value = null;
  let error = null;
  try {
    value = await work();
  } catch (e) {
    error = e ?? new Error("failed");
  }
  if (token !== chan(q, ch).token) return { stale: true, lost: false, value: null, reason: null };
  if (error?.name === "Lost") {
    markLost(q, ch, token);
    return { stale: false, lost: true, value: null, reason: "lost" };
  }
  finishQuery(q, ch, token);
  if (error) return { stale: false, lost: false, value: null, reason: typeof error.reason === "string" ? error.reason : "failed" };
  return { stale: false, lost: false, value, reason: null };
}

// ---- the sample the check render shows ----------------------------------------------------------------------------

const H = (c) => c.repeat(40);
const T = Date.UTC(2026, 11, 1, 6, 0, 0);

// A loaded report, shaped as adapters/git.js answers, for `herdr-app check`: no host call is made for it.
export const SAMPLE_REPORT = {
  key: "sample",
  sample: true,
  log: {
    ok: true,
    reason: null,
    commits: [
      { hash: H("a"), short: "aaaaaaa", parents: [H("b")], author: "Sample Author", ms: T + 3_600_000, subject: "feat(search): fuzzy matching, prefix matches first", taskIds: ["UI-3"] },
      { hash: H("b"), short: "bbbbbbb", parents: [H("c")], author: "Sample Author", ms: T + 1_800_000, subject: "fix(sync): replace the placeholder interval", taskIds: [] },
      { hash: H("c"), short: "ccccccc", parents: [], author: "Sample Author", ms: T, subject: "chore: initial", taskIds: [] },
    ],
  },
  status: {
    ok: true,
    reason: null,
    branch: { oid: H("a"), head: "main", detached: false, upstream: "origin/main", ahead: 1, behind: 0 },
    entries: [
      { kind: "changed", xy: "M.", path: "src/search.js", origPath: null },
      { kind: "changed", xy: ".M", path: "README.md", origPath: null },
      { kind: "untracked", xy: "??", path: "notes.txt", origPath: null },
    ],
    counts: { staged: 1, unstaged: 1, untracked: 1, conflicted: 0 },
    truncated: false,
  },
  worktrees: { ok: true, reason: null, truncated: false, worktrees: [{ path: "/sample/harbor", head: H("a"), branch: "main", detached: false, bare: false, locked: false, prunable: false }] },
  refs: {
    ok: true,
    reason: null,
    truncated: false,
    refs: [{ kind: "branch", name: "main", ref: "refs/heads/main", oid: H("a"), type: "commit", upstream: "origin/main", ahead: 1, behind: 0, gone: false, ms: T + 3_600_000, head: true, symref: null }],
  },
  fetch: { ok: true, reason: null, ms: T },
  facts: { merged: new Set(), dirty: new Map() },
};
