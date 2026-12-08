// Add project, Add repo, Remove repo, Discover and Import snapshot (design §6.1, §6.3). Everything here changes only
// Sara's own registry and snapshot folder; nothing deletes or rewrites a folder, a worktree or a file of the owner's.
// A repo is always a main checkout (a worktree resolves to its main one), and a repo can belong to one project.
//
// Reading the owner's folders is bounded and light: a walk of at most MAX_DIRS directories, `find` without symlinks, and
// a stat to see whether a HANDOFF.md exists. A HANDOFF is never read here. Registry writes go through the workspace's
// one store (its guarded queue); a conflict surfaces as the store's error and is never forced.
import { DEFAULT_DEPTH, MAX_DIRS, Refused, cleanPath, planAddProject, planAddProjects, planAddRepos, planRemoveProject, planRemoveRepo, planSnapshot, safeText, scanTree, snapshotErrorText, snapshotFileName, sortFound } from "../core/discover.js";
import { expandHome } from "../core/model.js";
import { SCHEMA, validateSnapshot } from "../core/snapshot.js";
import { PROJECT_ID } from "../core/store-schema.js";
import { offsetLabel } from "../core/time.js";
import { ensureDir } from "./fsutil.js";
import { listCheckouts, statFiles } from "./sources.js";
import { getWorkspace } from "./workspace.js";

const EXEC_MS = 15_000;

// This machine's UTC offset now, as a fixed zone: what a new project gets when nothing else names one. Herdr's runtime
// has no Intl, but Date knows the local offset (runtime notes). Under daylight saving it is the offset of the day the
// project was added.
export function machineZone(host) {
  const off = -new Date(host.now()).getTimezoneOffset() || 0; // `|| 0`: UTC gives -0
  return Number.isInteger(off) && Math.abs(off) <= 14 * 60 ? { name: offsetLabel(off), offsetMin: off } : { name: "UTC", offsetMin: 0 };
}
const FIND_CHUNK = 100; // directories per `find`, well inside the argument-size limit
const MAX_SNAPSHOT_BYTES = 1024 * 1024; // readTextFile's own cap, in bytes
const WALK_MS = 60_000; // one discover walk, all its `find`s together
const MAX_PROJECT_ID = 64;
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const HANDOFF = "HANDOFF.md";

const refuse = (message) => {
  throw new Refused(message);
};

// The one store of the realm; null under `herdr-app check`, which must write nothing.
function storeOf(host) {
  const store = host.checking() ? null : getWorkspace(host).store;
  return store ?? refuse("Sara is in check mode: nothing is written");
}

// ---- resolving a folder ----

// SA-19 M6: a plain folder inside a repo resolves to that repo, which a folder picked under a dotfiles repo at `~` would
// make a surprise. → {picked, top} when `dir` is a subfolder of its worktree and the main checkout lies strictly above it,
// else null (its own folder, a linked worktree, or a main checkout somewhere else). Both paths are compared as git spells
// them, links resolved: `--show-toplevel` is a real path, and `--show-prefix` is where `dir` sits below it.
// It fails closed (SA-27 M1, M3): when a probe fails or times out, or the pick is inside `.git`, nothing can be decided, so
// any folder other than the main checkout itself gets the note. A rare extra note on a linked worktree is harmless; a
// silent add of the outer repo is what this note exists to stop.
async function parentRepoOf(host, dir, mainCheckout) {
  const probe = async (cwd, args) => {
    try {
      const r = await host.exec("git", ["rev-parse", ...args], { cwd, timeout: EXEC_MS });
      return r.code === 0 ? String(r.stdout ?? "").split("\n") : null;
    } catch {
      return null;
    }
  };
  const undecided = dir === mainCheckout ? null : { picked: dir, top: mainCheckout };
  const here = await probe(dir, ["--show-toplevel", "--show-prefix"]);
  if (!here || here[0] === "") return undecided; // the probe failed, or the pick is inside .git
  const prefix = (here[1] ?? "").replace(/\/+$/, "");
  if (prefix === "") return null; // the worktree's own top
  const top = await probe(mainCheckout, ["--show-toplevel"]);
  if (!top || top[0] === "") return undecided;
  const real = `${here[0]}/${prefix}`;
  return real.startsWith(`${top[0]}/`) ? { picked: dir, top: mainCheckout } : null;
}

// → {kind: "repo", mainCheckout, picked, parentRepo?} when `git rev-parse --git-common-dir` succeeds there (a worktree, or any folder inside
// a repo, resolves to the main checkout; `parentRepo: {picked, top}` says it was a plain subfolder, see parentRepoOf), else {kind: "workspace", candidates: [{root, updatedMs, hasHandoff}], visited,
// maxDirs, truncated}: the main checkouts inside it (depth ≤ 3, no worktrees), newest HANDOFF first.
export async function resolveFolder(host, path) {
  const dir = cleanPath(typeof path === "string" ? path.replace(/\/+$/, "") : path);
  if (dir === null) refuse("choose an absolute folder path");
  let probe;
  try {
    probe = await host.exec("git", ["rev-parse", "--git-common-dir"], { cwd: dir, timeout: EXEC_MS });
  } catch {
    refuse(`${dir} was not found or cannot be opened`);
  }
  if (probe.code === 0) {
    const main = (await listCheckouts(host, { root: dir, machine: null })).find((c) => c.isMain);
    const mainCheckout = main ? cleanPath(main.path) : null;
    if (mainCheckout === null) refuse(`${dir} is a bare repository or has no main checkout Sara can use`);
    const parentRepo = await parentRepoOf(host, dir, mainCheckout);
    return { kind: "repo", mainCheckout, picked: dir, ...(parentRepo ? { parentRepo } : {}) };
  }
  const scan = await discoverScan(host, dir, DEFAULT_DEPTH);
  return { kind: "workspace", candidates: scan.items, visited: scan.visited, maxDirs: scan.maxDirs, truncated: scan.truncated, picked: dir };
}

// ---- discover ----

// The child directories of `dirs` as NUL-separated full paths. `find` does not follow symlinks (a link is not `-type d`).
// → {paths, cut, stop}: `cut` when a batch failed (its folders are not listed), `stop` when the walk is out of time
// (`started` is the clock when it began, `host.now()` is read before each batch).
async function listChildren(host, dirs, started) {
  const paths = [];
  let cut = false;
  for (let i = 0; i < dirs.length; i += FIND_CHUNK) {
    if (host.now() - started > WALK_MS) return { paths, cut: true, stop: true };
    let r;
    try {
      r = await host.exec("find", [...dirs.slice(i, i + FIND_CHUNK), "-mindepth", "1", "-maxdepth", "1", "-type", "d", "-print0"], { timeout: EXEC_MS });
    } catch {
      cut = true; // an unreadable batch lists nothing; the walk goes on with what it has, and says so
      continue;
    }
    for (const p of String(r.stdout ?? "").split("\0")) if (p !== "") paths.push(p);
  }
  return { paths, cut, stop: false };
}

// → {items: [{root, updatedMs, hasHandoff}], visited, maxDirs, truncated}. `updatedMs` is the HANDOFF's mtime (a stat;
// the file is not read, so the front matter's `updated:` is not consulted), null without one.
export async function discoverScan(host, root = `${host.home()}/Projects`, depth = DEFAULT_DEPTH, { maxDirs = MAX_DIRS } = {}) {
  const base = cleanPath(expandHome(root, host.home()));
  if (base === null) refuse("the folder to scan is not an absolute, normalised path");
  const started = host.now();
  const scan = await scanTree({ root: base, depth, maxDirs, list: (dirs) => listChildren(host, dirs, started) });
  const stats = await statFiles(host, scan.checkouts.map((c) => `${c}/${HANDOFF}`));
  const items = sortFound(scan.checkouts.map((c) => ({ root: c, updatedMs: stats.get(`${c}/${HANDOFF}`)?.mtimeMs ?? null, hasHandoff: stats.has(`${c}/${HANDOFF}`) })));
  return { items, visited: scan.visited, maxDirs: Math.max(1, Math.floor(maxDirs)), truncated: scan.truncated };
}

export async function discover(host, root, depth, opts) {
  return (await discoverScan(host, root, depth, opts)).items;
}

// ---- registry edits ----

// A path the owner chose becomes its repo's main checkout: a plain folder is refused.
async function mainCheckoutOf(host, path) {
  const r = await resolveFolder(host, path);
  if (r.kind !== "repo") refuse(`${r.picked} is not a git repository`);
  return r.mainCheckout;
}

// Settles after the workspace has re-read what changed, so the caller's next render sees it.
async function refreshed(host, projectId) {
  await getWorkspace(host).refresh(projectId);
}

// {name, workspaceFolder: path|null, repos: [path], tz?} → the new registry project. Every repo path resolves to its
// main checkout; at least one repo is required and none may be held by another project.
export async function addProject(host, { name, workspaceFolder = null, repos = [], tz } = {}) {
  const store = storeOf(host);
  const roots = [];
  for (const p of repos) roots.push(await mainCheckoutOf(host, p));
  const folder = workspaceFolder === null ? null : cleanPath(String(workspaceFolder).replace(/\/+$/, ""));
  if (workspaceFolder !== null && folder === null) refuse("the workspace folder is not an absolute, normalised path");
  let added = null;
  await store.updateRegistry((registry) => {
    added = planAddProject(registry, { name, workspaceFolder: folder, roots, tz, defaultTz: machineZone(host), home: host.home() });
  });
  await refreshed(host, null);
  return added;
}

// Discover's "a project each" → the new projects, in order; all of them or none (one registry update). Each path
// resolves to its main checkout, as in Add project.
export async function addProjects(host, paths) {
  const store = storeOf(host);
  const roots = [];
  for (const p of Array.isArray(paths) ? paths : []) roots.push(await mainCheckoutOf(host, p));
  let added = null;
  await store.updateRegistry((registry) => {
    added = planAddProjects(registry, roots, { defaultTz: machineZone(host), home: host.home() });
  });
  await refreshed(host, null);
  return added;
}

// Registry only. The repos, their files and Sara's records for the project stay as they are.
export async function removeProject(host, projectId) {
  const store = storeOf(host);
  let removed = null;
  await store.updateRegistry((registry) => {
    removed = planRemoveProject(registry, projectId);
  });
  await refreshed(host, null);
  return removed;
}

// → the new repo entries, in order; all of them or none (one registry update): the first refused repo is named, and
// nothing was added. A repo is refused when another project (or this one) holds its main checkout.
export async function addRepos(host, projectId, paths) {
  const store = storeOf(host);
  const roots = [];
  for (const p of Array.isArray(paths) ? paths : []) roots.push(await mainCheckoutOf(host, p));
  let added = null;
  await store.updateRegistry((registry) => {
    added = planAddRepos(registry, projectId, roots, host.home());
  });
  await refreshed(host, projectId);
  return added;
}

// → the new repo entry; refused when another project (or this one) holds the main checkout.
export async function addRepo(host, projectId, path) {
  return (await addRepos(host, projectId, [path]))[0];
}

// Registry only. The folder, its worktrees and its files stay as they are.
export async function removeRepo(host, projectId, repoId) {
  const store = storeOf(host);
  let removed = null;
  await store.updateRegistry((registry) => {
    removed = planRemoveRepo(registry, projectId, repoId);
  });
  await refreshed(host, projectId);
  return removed;
}

// ---- snapshot import ----

// A regular file, not a symlink (`find` does not follow the last component).
async function isPlainFile(host, file) {
  try {
    const r = await host.exec("find", [file, "-maxdepth", "0", "-type", "f", "-print0"], { timeout: EXEC_MS });
    return r.code === 0 && r.stdout === `${file}\0`;
  } catch {
    return false;
  }
}

// Reads and validates a snapshot file the owner picked → {text, snapshot, name, bytes}. Nothing is written. A refusal
// names the reason in words; it never repeats the file's own values: a parse error's message is not shown, the
// validator's errors lose their quoted values (core/discover.js snapshotErrorText), and a project that is not a plain id
// is refused with a fixed sentence.
async function readSnapshotFile(host, file) {
  const path = cleanPath(file);
  if (path === null) refuse("choose a snapshot file by its absolute path");
  if (!(await isPlainFile(host, path))) refuse("the snapshot must be a regular file (a missing file or a symlink is refused)");
  // the cap is in bytes, and the file's size is known before it is read
  const bytes = (await statFiles(host, [path])).get(path)?.size;
  if (typeof bytes !== "number") refuse("the snapshot's size could not be read");
  if (bytes > MAX_SNAPSHOT_BYTES) refuse(`the snapshot is ${thousands(bytes)} bytes; the limit is ${thousands(MAX_SNAPSHOT_BYTES)} bytes`);
  let text;
  try {
    text = await host.readTextFile(path);
  } catch {
    refuse("the snapshot could not be read");
  }
  if (typeof text !== "string") refuse("the snapshot file is missing");
  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch {
    refuse("the file is not valid JSON");
  }
  const v = validateSnapshot(snapshot);
  if (!v.ok) refuse(`not a ${SCHEMA} file: ${snapshotErrorText(v.errors)}`);
  if (snapshot.project.length > MAX_PROJECT_ID || !PROJECT_ID.test(snapshot.project)) refuse("The snapshot does not name a valid project id; nothing was imported");
  return { text, snapshot, name: snapshotFileName(snapshot), bytes };
}

// The read-only step the dialog shows before Import: → {name, project, asOf, tasks, groups, bytes}. The strings are
// cleaned and clipped: they come from the file.
export async function previewSnapshot(host, file) {
  const { snapshot, name, bytes } = await readSnapshotFile(host, file);
  return { name, project: safeText(snapshot.project), asOf: safeText(snapshot.asOf), tasks: snapshot.tasks.length, groups: snapshot.groups.length, bytes };
}

// Copies a validated snapshot into <appHome>/sara/snapshots/, points the project at it and refreshes the workspace (the
// poll's signature covers repos only). An existing file of that name with other content is refused, never overwritten.
// → {name, path, previous}
export async function importSnapshot(host, projectId, file) {
  const store = storeOf(host);
  const { text, snapshot, name } = await readSnapshotFile(host, file);
  const registry = await store.loadRegistry();
  const project = registry.projects.find((p) => p.id === projectId) ?? refuse(`no project "${projectId}" in the registry`);
  if (snapshot.project !== projectId) refuse(`this snapshot is for "${snapshot.project}", not "${project.id}"`);

  const dir = `${host.appHome()}/sara/snapshots`;
  const target = `${dir}/${name}`;
  const existing = await host.readTextFile(target);
  if (existing === null) {
    await ensureDir(host, dir);
    await host.writeTextFile(target, text, null);
  } else if (existing !== text) {
    refuse(`${name} already exists in Sara's snapshots with other content; it is not overwritten`);
  }
  let previous = null;
  await store.updateRegistry((r) => {
    previous = planSnapshot(r, projectId, name, snapshot.project);
  });
  await refreshed(host, projectId);
  return { name, path: target, previous };
}
