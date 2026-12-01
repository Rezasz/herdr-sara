// Live sources of a project (design §6.2): the checkouts of each repo, the freshest HANDOFF.md among them, and the
// report snapshot. IO only through `host`. The Host has no `stat`, so mtimes and sizes come from `exec("stat")`
// (one call for all of a repo's candidates).
import { parseHandoff } from "../core/handoff.js";
import { parseTaskId } from "../core/ids.js";
import { expandHome } from "../core/model.js";
import { planCode } from "../core/planfile.js";
import { parseLocalTime, parseStamp } from "../core/time.js";

const HANDOFF = "HANDOFF.md";
const MAX_BYTES = 1024 * 1024; // readTextFile rejects a file past exactly 1 MiB
const EXEC_MS = 15_000;
const PLANS_DIR = "docs/superpowers/plans";
const MAX_PLAN_FILES = 100; // per checkout, newest names first
const MAX_PLAN_CODES = 20;
const SNAPSHOT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const on = (repo) => (repo?.machine ? { on: repo.machine } : {});
// `~` is this Mac's home: on another machine it would name another folder, or none (m9). Never expanded for a machine.
const homeOf = (host, repo, path) => (repo?.machine ? path : expandHome(path, host.home()));
const remoteTilde = (repo) => Boolean(repo?.machine) && typeof repo.root === "string" && repo.root.startsWith("~");
// stat's output is read line by line: a name with a line break would forge or hide a line (m10)
const BAD_PATH = /[\n\r\u2028\u2029]/;
const errorName = (e) => (e && typeof e.name === "string" && e.name ? e.name : "Error");

// → [{path, branch, isMain}] from `git worktree list --porcelain -z`; the first one listed is the main checkout.
// [] when the folder is missing or not a git repo, or git cannot run: the repo is offline.
export async function listCheckouts(host, repo) {
  if (remoteTilde(repo)) return [];
  const root = homeOf(host, repo, repo.root);
  let r;
  try {
    r = await host.exec("git", ["worktree", "list", "--porcelain", "-z"], { cwd: root, timeout: EXEC_MS, ...on(repo) });
  } catch {
    return [];
  }
  if (r.code !== 0) return [];
  const out = [];
  let cur = null;
  let n = 0;
  const flush = () => {
    if (cur && !cur.bare) out.push({ path: cur.path, branch: cur.branch, isMain: cur.first });
    cur = null;
  };
  for (const field of r.stdout.split("\0")) {
    if (field.startsWith("worktree ")) {
      flush();
      cur = { path: field.slice("worktree ".length), branch: null, bare: false, first: n++ === 0 };
    } else if (!cur) continue;
    else if (field.startsWith("branch ")) cur.branch = field.slice("branch ".length).replace(/^refs\/heads\//, "");
    else if (field === "bare") cur.bare = true;
  }
  flush();
  return out;
}

// → Map path → {mtimeMs, size} for the files that exist; a missing file is absent. One exec for all paths: BSD stat
// (macOS) first, GNU stat (Linux machines) if that did not understand the format.
// `probe`, when given, gets `failed` = the error's name when the stat could not be run at all (a host that rejects), which
// is not the same as the files being absent.
export async function statFiles(host, paths, machine = null, probe = null) {
  const out = new Map();
  if (!paths.length) return out;
  const opts = { timeout: EXEC_MS, ...(machine ? { on: machine } : {}) };
  for (const args of [["-L", "-f", "%Fm %z %N"], ["-L", "-c", "%.9Y %s %n"]]) {
    let r;
    try {
      r = await host.exec("stat", [...args, ...paths], opts);
    } catch (e) {
      if (probe) probe.failed = errorName(e);
      return out;
    }
    for (const line of r.stdout.split("\n")) {
      const m = /^(\d+(?:\.\d+)?) (\d+) (.+)$/.exec(line);
      if (m && paths.includes(m[3])) out.set(m[3], { mtimeMs: Math.round(Number(m[1]) * 1000), size: Number(m[2]) });
    }
    // BSD understood its format (it printed rows, or said the files are missing): no need to try GNU's
    if (out.size || /No such file/i.test(String(r.stderr ?? ""))) break;
  }
  return out;
}

// What a poll compares: the checkouts, each HANDOFF's mtime and size, and the pin.
function signatureOf(sv, pin) {
  return JSON.stringify([sv.state, sv.checkouts.map((c) => [c.path, c.branch, sv.stats.get(`${c.path}/${HANDOFF}`) ?? null]), pin ?? null]);
}

// → {state, checkouts, stats}: "online", or why the repo cannot be read: "bad-root" (a remote `~` path), "offline",
// "bad-path" (a checkout path with a line break) or "stat-failed" (the stat could not run; `error` = its name).
async function survey(host, repo) {
  if (remoteTilde(repo)) return { state: "bad-root", checkouts: [], stats: new Map() };
  const checkouts = await listCheckouts(host, repo);
  if (!checkouts.length) return { state: "offline", checkouts, stats: new Map() };
  if (checkouts.some((c) => BAD_PATH.test(c.path))) return { state: "bad-path", checkouts, stats: new Map() };
  const probe = {};
  const stats = await statFiles(host, checkouts.map((c) => `${c.path}/${HANDOFF}`), repo.machine, probe);
  if (!stats.size && probe.failed) return { state: "stat-failed", error: probe.failed, checkouts, stats };
  return { state: "online", checkouts, stats };
}

// Is `repo.root` the top of its own checkout (the main one or a linked worktree)? `git rev-parse --show-prefix` prints
// nothing there, and the folder's path from the top inside a subfolder. No path comparison, so a root spelled through a
// symlink passes. → true, false, or null when git could not say.
async function isCheckoutTop(host, repo) {
  try {
    const r = await host.exec("git", ["rev-parse", "--show-prefix"], { cwd: homeOf(host, repo, repo.root), timeout: EXEC_MS, ...on(repo) });
    if (r.code !== 0) return null;
    return r.stdout.trim() === "";
  } catch {
    return null;
  }
}

// The `updated:` of a HANDOFF as UTC ms (a bare stamp uses the project's offset); null when absent or unreadable.
function updatedOf(text, offsetMin) {
  const u = parseHandoff(text, { offsetMin }).frontMatter.updated;
  return typeof u === "string" ? (parseStamp(u, offsetMin)?.ms ?? parseLocalTime(u, offsetMin)) : null;
}

const rank = (x) => (typeof x === "number" ? x : -Infinity);
function fresher(a, b) {
  const u = rank(b.updatedMs) - rank(a.updatedMs);
  if (u === u && u !== 0) return u; // NaN when both are missing
  const m = rank(b.mtimeMs) - rank(a.mtimeMs);
  if (m === m && m !== 0) return m;
  return Number(b.isMain) - Number(a.isMain) || (a.path < b.path ? -1 : 1);
}

// The repo's source entry: {id, state: "live"|"offline"|"none"|"failed", error, live, signature}.
//   offline: the folder is missing or not a git repo; none: a git repo with no HANDOFF.md in any checkout;
//   failed: the chosen HANDOFF cannot be read (error = the error's name, never its message).
// A pin names a checkout and wins even when it is older; a pin to something that is not a checkout of this repo, or
// has no HANDOFF.md, is ignored. A pinned HANDOFF that cannot be read fails the repo instead of showing another one.
export async function inspectRepo(host, repo, opts = {}) {
  return (await inspectWithCheckouts(host, repo, opts)).entry;
}

// inspectRepo, plus the checkouts it listed (the plan loader reuses them instead of running `git worktree list` again).
async function inspectWithCheckouts(host, repo, { pin = null, offsetMin = 0 } = {}) {
  const sv = await survey(host, repo);
  const pinPath = pin ? homeOf(host, repo, pin) : null;
  const signature = signatureOf(sv, pinPath);
  const entry = { id: repo.id, state: "live", error: null, live: null, signature };
  const done = (e) => ({ entry: e, checkouts: sv.checkouts });
  const failed = (error) => done({ ...entry, state: "failed", error });
  if (sv.state === "offline") return done({ ...entry, state: "offline" });
  if (sv.state === "bad-root" || sv.state === "bad-path") return failed(sv.state);
  if (sv.state === "stat-failed") return failed(sv.error);
  // once per root per load, never on a poll (probeSources does not come here): a root inside another repo would list that
  // repo's worktrees and show its HANDOFF (m8)
  const top = await isCheckoutTop(host, repo);
  if (top === null) return done({ ...entry, state: "offline" });
  if (!top) return failed("not-repo-top");

  const present = sv.checkouts.filter((c) => sv.stats.has(`${c.path}/${HANDOFF}`));
  if (!present.length) return done({ ...entry, state: "none" });
  const pinned = pinPath ? present.find((c) => c.path === pinPath) : null;

  const read = async (c) => {
    const path = `${c.path}/${HANDOFF}`;
    const st = sv.stats.get(path);
    if (st.size > MAX_BYTES) throw Object.assign(new Error("HANDOFF.md is larger than 1 MiB"), { name: "HandoffTooLarge" });
    const text = await host.readTextFile(path, on(repo));
    if (text === null) return null; // removed since the stat
    return { checkout: c.path, path, text, updatedMs: updatedOf(text, offsetMin), mtimeMs: st.mtimeMs, sizeBytes: st.size, pinned: c === pinned, isMain: c.isMain };
  };

  const found = [];
  const unreadable = []; // {error, mtimeMs}
  for (const c of pinned ? [pinned] : present) {
    try {
      const r = await read(c);
      if (r) found.push(r);
    } catch (e) {
      unreadable.push({ error: errorName(e), mtimeMs: sv.stats.get(`${c.path}/${HANDOFF}`)?.mtimeMs ?? Infinity });
    }
  }
  if (!found.length) return done(unreadable.length ? { ...entry, state: "failed", error: unreadable[0].error } : { ...entry, state: "none" });
  found.sort(fresher);
  // A file that cannot be read and is at least as new (by mtime) as the one that can is the freshest HANDOFF: showing the
  // older one as live would pass stale rows off as current (m4). The repo fails and the last model is kept.
  const newerUnreadable = unreadable.find((u) => u.mtimeMs >= (found[0].mtimeMs ?? -Infinity));
  if (newerUnreadable) return failed(newerUnreadable.error);
  const { isMain, ...live } = found[0];
  return done({ ...entry, live });
}

// → the live HANDOFF {checkout, path, text, updatedMs, mtimeMs, sizeBytes, pinned}, or null when the repo is offline
// or has none. Throws (error.name = the cause) when the HANDOFF that should be shown cannot be read.
export async function pickLiveHandoff(host, repo, pinned = null, { offsetMin = 0 } = {}) {
  const r = await inspectRepo(host, repo, { pin: pinned, offsetMin });
  if (r.state === "failed") throw Object.assign(new Error(`HANDOFF.md unreadable: ${r.error}`), { name: r.error });
  return r.live;
}

// The report snapshot in <appHome>/sara/snapshots/, parsed; null when none is configured, or it is missing or invalid.
async function loadSnapshot(host, project) {
  const file = project.sources?.snapshot;
  if (typeof file !== "string" || !SNAPSHOT_NAME.test(file) || file.includes("..")) return null;
  try {
    const text = await host.readTextFile(`${host.appHome()}/sara/snapshots/${file}`);
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

// One checkout's plans folder, read once → Map code → [path] (newest file name first) for the plans carrying a
// `**Code:** XX` line, plus `text` of the newest of each code (the plan that is used). Stops once every code in `need`
// has a plan. A file over 1 MiB is not read (as with HANDOFF.md, the size comes from one `stat`) and is recorded in
// `errors` as {path, error: "PlanTooLarge"}; any other read failure is recorded by the error's name, never its message.
async function indexPlans(host, root, need, opts, errors) {
  const index = new Map();
  const dir = `${root}/${PLANS_DIR}`;
  let names;
  try {
    const r = await host.exec("ls", ["-1", dir], { timeout: EXEC_MS, ...opts });
    if (r.code !== 0) return index;
    names = r.stdout.split("\n").filter((n) => n.endsWith(".md") && !n.startsWith(".")).sort().reverse().slice(0, MAX_PLAN_FILES);
  } catch {
    return index;
  }
  const stats = await statFiles(host, names.map((n) => `${dir}/${n}`), opts.on ?? null);
  const open = new Set(need);
  for (const name of names) {
    if (!open.size) break;
    const path = `${dir}/${name}`;
    if ((stats.get(path)?.size ?? 0) > MAX_BYTES) {
      errors?.push({ path, error: "PlanTooLarge" });
      continue;
    }
    let text;
    try {
      text = await host.readTextFile(path, opts);
    } catch (e) {
      errors?.push({ path, error: errorName(e) });
      continue;
    }
    const code = planCode(text);
    if (!code) continue;
    if (!index.has(code)) index.set(code, { paths: [], text });
    index.get(code).paths.push(path);
    open.delete(code);
  }
  return index;
}

// → Map code → {path, text, checkout} for the wanted codes: the plan whose `**Code:** XX` line matches, looked for in
// `docs/superpowers/plans/*.md` of each checkout in the order given (the caller's: the live checkout first, then main).
// Each checkout's folder is read once for all the codes; within it the newest file name wins, and the first checkout
// holding a code settles it. Reads only; a folder or file that cannot be read is skipped (and listed in `errors`
// when given). Host calls run one after another, started directly from the caller.
export async function scanPlans(host, codes, checkouts, { machine = null, errors = null } = {}) {
  const want = new Set(codes);
  const found = new Map();
  const opts = machine ? { on: machine } : {};
  const seen = new Set();
  for (const c of checkouts) {
    const root = typeof c === "string" ? c : c?.path;
    if (found.size >= want.size) break;
    if (typeof root !== "string" || !root || seen.has(root)) continue;
    seen.add(root);
    const index = await indexPlans(host, root, [...want].filter((code) => !found.has(code)), opts, errors);
    for (const [code, hit] of index) {
      if (want.has(code) && !found.has(code)) found.set(code, { path: hit.paths[0], text: hit.text, checkout: root });
    }
  }
  return found;
}

// → the path of the plan whose `**Code:** XX` matches, or null. `checkouts`: paths (or {path}) in the order to look.
export async function findPlanFor(host, code, checkouts, opts = {}) {
  return (await scanPlans(host, [code], checkouts, opts)).get(code)?.path ?? null;
}

// The task codes a project's live HANDOFFs mention (preamble codes and the id prefixes of their rows), first-seen order.
function codesOf(entries, offsetMin) {
  const codes = [];
  const add = (c) => c && !codes.includes(c) && codes.push(c);
  for (const e of entries) {
    if (!e.live) continue;
    let parsed;
    try {
      parsed = parseHandoff(e.live.text, { offsetMin, file: e.live.path });
    } catch {
      continue; // the model reports the failure
    }
    for (const t of parsed.tables) {
      add(t.preamble.code);
      for (const row of t.rows) add(parseTaskId(String(row.id).replace(/\.\..*$/, ""))?.code);
    }
  }
  return codes.slice(0, MAX_PLAN_CODES);
}

// The plans of a project's codes → [{code, path, checkout, text}], in the order of `codesOf`. Per repo: its live
// checkout first, then its main checkout (design §6.2; from the checkouts `inspectRepo` already listed); repos in
// registry order. The HANDOFF's own plan path is not used. `errors` collects the plans that could not be read.
async function loadPlans(host, project, inspected, offsetMin, errors) {
  let wanted = codesOf(inspected.map((i) => i.entry), offsetMin);
  const byCode = new Map();
  const order = [...wanted];
  for (let i = 0; i < inspected.length && wanted.length; i++) {
    const { entry, checkouts: listed } = inspected[i];
    const live = entry.live;
    if (!live) continue;
    const checkouts = [live.checkout];
    const main = listed.find((c) => c.isMain);
    if (main && main.path !== live.checkout) checkouts.push(main.path);
    const found = await scanPlans(host, wanted, checkouts, { machine: project.repos[i].machine, errors });
    for (const [code, f] of found) byCode.set(code, { code, ...f });
    wanted = wanted.filter((c) => !found.has(c));
  }
  return order.filter((c) => byCode.has(c)).map((c) => byCode.get(c));
}

// The one entry point the workspace calls. `project` is a registry entry, `prefs` the overlay's prefs (pins by repo id).
// → {repos: [entry], plans: [{code, path, checkout, text}], planErrors: [{path, error}], snapshotJson, signature};
// never throws for a repo that cannot be read. The signature follows the HANDOFFs only: a plan edited alone shows at
// the next HANDOFF change.
export async function loadProjectSources(host, project, prefs) {
  const offsetMin = project.tz?.offsetMin ?? 0;
  const pins = prefs?.pins ?? {};
  const inspected = [];
  for (const r of project.repos ?? []) inspected.push(await inspectWithCheckouts(host, r, { pin: pins[r.id], offsetMin }));
  const repos = inspected.map((i) => i.entry);
  const planErrors = [];
  const plans = await loadPlans(host, project, inspected, offsetMin, planErrors);
  const snapshotJson = await loadSnapshot(host, project);
  return { repos, plans, planErrors, snapshotJson, signature: repos.map((r) => r.signature).join("\n") };
}

// What `loadProjectSources(...).signature` would be now, without reading any HANDOFF: the poll's cheap check.
export async function probeSources(host, project, prefs) {
  const pins = prefs?.pins ?? {};
  const parts = [];
  for (const r of project.repos ?? []) {
    const pin = pins[r.id] ? homeOf(host, r, pins[r.id]) : null;
    parts.push(signatureOf(await survey(host, r), pin));
  }
  return parts.join("\n");
}
