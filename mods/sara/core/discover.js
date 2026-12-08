// Finding and registering repos (design §6.1): the bounded directory walk, and the pure registry edits behind Add
// project, Add repo, Remove repo and Import snapshot. No IO and no clock: the walk takes its `list` function, the edits
// take the registry (the store hands a copy to its mutator and re-runs it on a conflict).
//
// Registry edits are additive: nothing here removes a folder, a worktree or a file, and a refusal is a `Refused` error
// whose message is safe to show (it never carries a file's content).
import { expandHome } from "./model.js";
import { normalizePath } from "./sessions.js";
import { PROJECT_ID } from "./store-schema.js";

export const DEFAULT_DEPTH = 3; // design §6.1: depth ≤ 3 below the folder
export const MAX_DEPTH = 6;
export const MAX_DIRS = 2000; // directories listed in one walk
export const MAX_NAME = 60;
// What a new project gets until the owner edits the registry: the seed's list (plan: Shared contracts → Seed registry).
export const DEFAULT_SENSITIVE = [".env*", "*.pem", "*.key", "**/secrets/**", "**/*blob.env", "**/credentials*"];
const UTC_TZ = { name: "UTC", offsetMin: 0 };

// Control characters, and every bidi, separator or zero-width character that can hide or reorder what a name shows.
const UNSAFE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
const SKIP_DIRS = new Set(["node_modules"]);

export class Refused extends Error {
  constructor(message) {
    super(message);
    this.name = "Refused";
  }
}
const refuse = (message) => {
  throw new Refused(message);
};

const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);
const parentOf = (p) => p.slice(0, p.lastIndexOf("/"));

// An absolute path Sara can keep in the registry and the launcher can use: normalised (no `..`, `//` or trailing
// slash), no control or bidi characters, not the filesystem root. null otherwise.
export function cleanPath(p) {
  if (typeof p !== "string" || p === "/" || UNSAFE.test(p)) return null;
  return normalizePath(p) === p ? p : null;
}

const sameFolder = (a, b) => a.toLowerCase() === b.toLowerCase(); // macOS volumes are case-insensitive: refusing is the safe side
const localRoot = (repo, home) => {
  if (!isObj(repo) || repo.machine || typeof repo.root !== "string") return null;
  return normalizePath(expandHome(repo.root, home));
};

// The project (other than `exceptId`) that holds the repo at `root`, or null.
export function heldBy(projects, root, home, exceptId = null) {
  for (const p of Array.isArray(projects) ? projects : []) {
    if (p?.id === exceptId) continue;
    for (const r of Array.isArray(p?.repos) ? p.repos : []) {
      const held = localRoot(r, home);
      if (held && sameFolder(held, root)) return p;
    }
  }
  return null;
}

// ---- the walk ----

const usableName = (name) => name !== "" && !UNSAFE.test(name);
const descendInto = (name) => usableName(name) && !name.startsWith(".") && !SKIP_DIRS.has(name);

// Breadth-first over directories, `depth` levels below `root` (the root is level 0), never more than `maxDirs`
// directories listed. `list(dirs)` returns the child directories of `dirs` as full paths (`.git` included when it is a
// directory) or `{paths, cut, stop}`: `cut` when some of `dirs` could not be listed, `stop` when the walk should go no
// deeper (it ran out of time); both mark the result truncated. A symlink is not a directory to it, so none is followed. A directory holding a `.git` directory is a main
// checkout (a worktree or submodule has a `.git` file, so it never shows up) and is not descended into. Hidden folders,
// `node_modules` and names with control or bidi characters are skipped.
// → {checkouts: [path], visited, truncated}
export async function scanTree({ root, depth = DEFAULT_DEPTH, maxDirs = MAX_DIRS, list }) {
  const levels = Math.max(0, Math.min(MAX_DEPTH, Math.floor(Number.isFinite(depth) ? depth : DEFAULT_DEPTH)));
  const cap = Math.max(1, Math.floor(Number.isFinite(maxDirs) ? maxDirs : MAX_DIRS));
  const checkouts = [];
  let visited = 0;
  let truncated = false;
  let frontier = [root];
  for (let level = 0; level <= levels && frontier.length > 0; level++) {
    const take = frontier.slice(0, cap - visited);
    if (take.length < frontier.length) truncated = true;
    if (take.length === 0) break;
    visited += take.length;
    const kids = new Map(take.map((d) => [d, []]));
    const listed = await list(take);
    const paths = Array.isArray(listed) ? listed : listed?.paths ?? [];
    if (!Array.isArray(listed) && listed?.cut) truncated = true; // a batch was not listed
    for (const child of paths) {
      const parent = kids.get(parentOf(child));
      if (parent) parent.push(baseName(child));
    }
    const next = [];
    for (const dir of take) {
      const names = kids.get(dir);
      if (names.includes(".git")) {
        checkouts.push(dir);
        continue;
      }
      if (level < levels) for (const name of names.filter(descendInto).sort()) next.push(`${dir}/${name}`);
    }
    if (!Array.isArray(listed) && listed?.stop) {
      truncated = true; // out of time: what is below this level was not looked at
      break;
    }
    frontier = next;
  }
  return { checkouts: checkouts.sort(), visited, truncated };
}

// Newest HANDOFF first (its mtime), the ones without a HANDOFF last, then by path.
export function sortFound(items) {
  const rank = (x) => (typeof x.updatedMs === "number" ? x.updatedMs : -Infinity);
  return items.slice().sort((a, b) => (rank(b) === rank(a) ? (a.root < b.root ? -1 : a.root > b.root ? 1 : 0) : rank(b) > rank(a) ? 1 : -1));
}

// The tick list: ticked = has a HANDOFF.md and no other project holds it; a held repo cannot be ticked.
export function candidateRows(items, projects, home) {
  return items.map((it) => {
    const owner = heldBy(projects, it.root, home);
    return { root: it.root, hasHandoff: it.hasHandoff === true, updatedMs: it.updatedMs ?? null, heldBy: owner?.name ?? null, ticked: it.hasHandoff === true && !owner, disabled: owner !== null };
  });
}

// ---- ids and names ----

export function tidyName(name) {
  return String(name ?? "").replace(new RegExp(UNSAFE.source, "g"), " ").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
}

// Text that came from a file the owner picked, made fit to draw: no control or bidi character, one line, at most `max`
// characters and an ellipsis when it was cut.
export function safeText(value, max = 120) {
  const text = String(value ?? "").replace(new RegExp(UNSAFE.source, "g"), " ").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, Math.max(0, max - 1))}…` : text;
}

// What the validator's errors become when shown. A file's values must not reach the owner's screen through them, so:
// the templates that embed an id without quotes (a task id the validator did not accept, or one it did) get a fixed
// sentence, and every quoted value (the validator quotes names with JSON.stringify) is replaced with "…". Only the
// first three errors are shown. The rest of each message is the validator's own words, plus indexes and limits.
const FIXED_ERRORS = [
  [/^task [\s\S]*names (?:an unknown group|group) "[\s\S]*"[\s\S]*$/, () => "a task names a group that does not exist, or that does not list it"],
  [/^(tasks\[\d+\])\.id [\s\S]* appears twice$/, (m) => `${m[1]}.id appears twice`],
  [/^(groups\[\d+\]) lists [\s\S]*, whose group is "[\s\S]*"$/, (m) => `${m[1]} lists a task that belongs to another group`],
  [/^(groups\[\d+\]): [\s\S]* is listed twice in "[\s\S]*"$/, (m) => `${m[1]} lists a task twice`],
  [/^(groups\[\d+\]): [\s\S]* is listed in two groups \([\s\S]*\)$/, (m) => `${m[1]} lists a task that is already in another group`],
];
export function snapshotErrorText(errors) {
  const list = Array.isArray(errors) ? errors : [];
  const shown = list.slice(0, 3).map((e) => {
    const text = String(e);
    for (const [re, say] of FIXED_ERRORS) {
      const m = re.exec(text);
      if (m) return safeText(say(m));
    }
    return safeText(text.replace(/"(?:[^"\\]|\\.)*"/g, '"…"'));
  });
  return `${shown.join("; ")}${list.length > 3 ? ` (+${list.length - 3} more)` : ""}`;
}

function slug(text, fallback) {
  const s = String(text).toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "").slice(0, 40);
  return s === "" ? fallback : s;
}

function uniqueId(base, taken) {
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

// ---- registry edits (each throws Refused, else returns what it added or changed) ----

function projectOf(registry, projectId) {
  const p = registry.projects.find((x) => x.id === projectId);
  return p ?? refuse(`no project "${projectId}" in the registry`);
}

// roots: main checkouts, already resolved. workspaceFolder: a clean absolute path or null. The zone is `tz`, else the
// first project's, else `defaultTz` (the caller passes the machine's current offset), else UTC.
export function planAddProject(registry, { name, workspaceFolder = null, roots, tz, defaultTz = null, home }) {
  const clean = tidyName(name);
  if (clean === "") refuse("the project needs a name");
  const list = [...new Set(Array.isArray(roots) ? roots : [])];
  if (list.length === 0) refuse("a project needs at least one repo");
  if (workspaceFolder !== null && cleanPath(workspaceFolder) === null) refuse("the workspace folder is not an absolute, normalised path");
  for (const root of list) {
    if (cleanPath(root) === null) refuse("a repo path is not an absolute, normalised path");
    const owner = heldBy(registry.projects, root, home);
    if (owner) refuse(`${root} is held by ${owner.name}`);
  }
  if (workspaceFolder !== null) {
    const other = registry.projects.find((p) => typeof p.workspaceFolder?.path === "string" && sameFolder(normalizePath(expandHome(p.workspaceFolder.path, home)) ?? "", workspaceFolder));
    if (other) refuse(`${workspaceFolder} is already the workspace folder of ${other.name}`);
  }
  const taken = new Set(registry.projects.map((p) => p.id));
  const id = uniqueId(slug(clean, "project"), taken);
  if (!PROJECT_ID.test(id)) refuse("the name does not make a valid project id");
  const ids = new Set();
  const repos = list.map((root) => {
    const rid = uniqueId(slug(baseName(root), "repo"), ids);
    ids.add(rid);
    return { id: rid, root, machine: null, label: rid };
  });
  const project = {
    id,
    name: clean,
    tz: isObj(tz) ? { name: tz.name, offsetMin: tz.offsetMin } : isObj(registry.projects[0]?.tz) ? { ...registry.projects[0].tz } : isObj(defaultTz) ? { name: defaultTz.name, offsetMin: defaultTz.offsetMin } : { ...UTC_TZ },
    workspaceFolder: workspaceFolder === null ? null : { path: workspaceFolder, machine: null },
    repos,
    sources: { handoff: true, snapshot: null },
    sensitive: [...DEFAULT_SENSITIVE],
  };
  registry.projects.push(project);
  return project;
}

export function planAddRepo(registry, projectId, root, home) {
  const project = projectOf(registry, projectId);
  if (cleanPath(root) === null) refuse("the repo path is not an absolute, normalised path");
  if ((project.repos ?? []).some((r) => { const held = localRoot(r, home); return held && sameFolder(held, root); })) refuse(`${root} is already in ${project.name}`);
  const owner = heldBy(registry.projects, root, home, projectId);
  if (owner) refuse(`${root} is held by ${owner.name}`);
  const ids = new Set((project.repos ?? []).map((r) => r.id));
  const id = uniqueId(slug(baseName(root), "repo"), ids);
  const repo = { id, root, machine: null, label: id };
  project.repos = [...(project.repos ?? []), repo];
  return repo;
}

// All the roots or none: the first refused one is named, and the registry the caller holds is then discarded unsaved.
export function planAddRepos(registry, projectId, roots, home) {
  const added = [];
  for (const root of Array.isArray(roots) ? roots : []) {
    try {
      added.push(planAddRepo(registry, projectId, root, home));
    } catch (e) {
      if (e instanceof Refused) refuse(`${e.message}; nothing was added`);
      throw e;
    }
  }
  if (added.length === 0) refuse("no repo was chosen");
  return added;
}

// Registry only: nothing on disk is touched. A project keeps at least one repo.
export function planRemoveRepo(registry, projectId, repoId) {
  const project = projectOf(registry, projectId);
  const repos = project.repos ?? [];
  const at = repos.findIndex((r) => r.id === repoId);
  if (at < 0) refuse(`${project.name} has no repo "${repoId}"`);
  if (repos.length === 1) refuse(`${project.name} keeps at least one repo`);
  const [removed] = repos.splice(at, 1);
  return removed;
}

// A free display name for `root`: its folder's name; if taken, its parent folder's name in front ("LabLyzer R&D"), cut
// from the parent's side so the repo's own name stays whole; if that is taken too, " 2", " 3"… Case is ignored.
function eachName(root, taken) {
  const own = tidyName(baseName(root));
  const free = (n) => !taken.has(n.toLowerCase());
  if (free(own)) return own;
  const room = MAX_NAME - own.length - 1;
  const parent = room > 0 ? tidyName(baseName(parentOf(root))).slice(0, room).trim() : "";
  const base = parent === "" ? own : `${parent} ${own}`;
  if (free(base)) return base;
  for (let n = 2; ; n++) {
    const name = `${base.slice(0, MAX_NAME - String(n).length - 1).trim()} ${n}`;
    if (free(name)) return name;
  }
}

// Discover's "a project each": one new project per root, named by eachName. All the roots or none, as planAddRepos: the
// first refused one is named. The registry passed in is changed as far as the refusal; the store discards that copy.
export function planAddProjects(registry, roots, { defaultTz = null, home }) {
  const list = Array.isArray(roots) ? roots : [];
  if (list.length === 0) refuse("no repo was chosen");
  const added = [];
  for (const root of list) {
    try {
      const taken = new Set(registry.projects.map((p) => String(p.name).toLowerCase()));
      const name = eachName(String(root), taken);
      added.push(planAddProject(registry, { name, roots: [root], defaultTz, home }));
    } catch (e) {
      if (e instanceof Refused) refuse(`${e.message}; nothing was added`);
      throw e;
    }
  }
  return added;
}

// Registry only: the repos, their files and Sara's own records for the project (its file under sara/projects/) stay.
// Adding it back under the same name finds those records again.
export function planRemoveProject(registry, projectId) {
  const at = registry.projects.findIndex((p) => p.id === projectId);
  if (at < 0) refuse(`no project "${projectId}" in the registry`);
  const [removed] = registry.projects.splice(at, 1);
  return removed;
}

// Points the project at a snapshot file (already copied into <appHome>/sara/snapshots/) → the previous name or null.
export function planSnapshot(registry, projectId, name, snapshotProject) {
  const project = projectOf(registry, projectId);
  if (snapshotProject !== projectId) refuse(`this snapshot is for "${snapshotProject}", not "${projectId}"`);
  const before = typeof project.sources?.snapshot === "string" ? project.sources.snapshot : null;
  project.sources = { handoff: true, ...(isObj(project.sources) ? project.sources : {}), snapshot: name };
  return before;
}

// `<project>-<as-of date>T<HHmm>.json`, e.g. `heron-count-2026-12-01T0459.json`. Always a name the registry accepts.
export function snapshotFileName({ project, asOf }) {
  const m = /^(\d{4}-\d\d-\d\d)[ T](\d\d):(\d\d)/.exec(String(asOf));
  const stamp = m ? `${m[1]}T${m[2]}${m[3]}` : String(asOf).replace(/[^0-9A-Za-z]+/g, "");
  const who = String(project).replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[^A-Za-z0-9]+|[-.]+$/g, "");
  return `${who === "" ? "snapshot" : who}-${stamp}.json`;
}
