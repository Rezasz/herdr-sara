// SA-35: adds the repo the owner works in to Sara on its own (the owner's decision of 2026-12-09), so Sara can follow
// it. Only a git repo with a HANDOFF.md is added, as its own project (adapters/projects.js addProjects), and never one
// the owner removed (`dismissed`). Nothing is read beyond a git probe, a stat and, for another machine, one bounded
// Discover walk of ~/Projects at most every SCAN_MS.
import { isDismissed, placeNames } from "../core/follow.js";
import { normalizePath, projectForCwd } from "../core/sessions.js";
import { addProjects, discoverScan } from "./projects.js";
import { statFiles } from "./sources.js";

const EXEC_MS = 15_000;
export const SCAN_MS = 10 * 60_000; // a remote place reuses one ~/Projects walk this long
export const RETRY_MS = 10 * 60_000; // a place that added nothing is not tried again sooner
const HANDOFF = "HANDOFF.md";

const baseOf = (p) => p.slice(p.lastIndexOf("/") + 1).toLowerCase();

// Per realm: the last Discover walk, and when each place was last tried.
const memo = { scan: null, scanAt: -Infinity, tried: new Map() };
export function resetFollowMemo() {
  memo.scan = null;
  memo.scanAt = -Infinity;
  memo.tried.clear();
}

// The main checkout holding `folder` on this Mac, or null (not in a git repo). The probe comes first so a plain
// folder (home, say) never starts resolveFolder's workspace walk.
async function repoHere(host, folder) {
  let top;
  try {
    const r = await host.exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, timeout: EXEC_MS });
    if (r.code !== 0) return null;
    top = normalizePath(String(r.stdout ?? "").trim());
  } catch {
    return null;
  }
  if (!top) return null;
  try {
    const r = await host.exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: top, timeout: EXEC_MS });
    const common = r.code === 0 ? normalizePath(String(r.stdout ?? "").trim()) : null;
    // a linked worktree's common dir is <main>/.git: its main checkout is the repo Sara adds
    return common && common.endsWith("/.git") ? common.slice(0, -"/.git".length) : top;
  } catch {
    return top;
  }
}

// A checkout on this Mac for a place on another machine: the one repo under ~/Projects with a HANDOFF.md named as
// the place is, by the space's name first, then its folder's (core/follow.js placeNames). Two such repos: none.
async function checkoutByName(host, place) {
  const names = placeNames(place).map((n) => n.trim().toLowerCase());
  if (names.length === 0) return null;
  if (memo.scan === null || host.now() - memo.scanAt > SCAN_MS) {
    memo.scan = (await discoverScan(host)).items;
    memo.scanAt = host.now();
  }
  for (const name of names) {
    const hits = memo.scan.filter((it) => it.hasHandoff && baseOf(it.root) === name);
    if (hits.length === 1) return hits[0].root;
    if (hits.length > 1) return null;
  }
  return null;
}

// → {projectId, added} for `place`: the project that already holds its repo (a worktree Sara's folders don't name,
// say), or the one added for it; null when there is nothing (or it was tried within RETRY_MS). `projects` are the
// model's. Refusals (a check-mode host) are null too: the caller only follows.
export async function addForPlace(host, place, { dismissed = [], projects = [] } = {}) {
  if (!place?.folder) return null;
  const last = memo.tried.get(place.key);
  if (last !== undefined && host.now() - last < RETRY_MS) return null;
  memo.tried.set(place.key, host.now());
  let root;
  if (place.machine === null) {
    root = await repoHere(host, place.folder);
    if (!root) return null;
    const held = projectForCwd(root, projects, null);
    if (held) return { projectId: held, added: false };
    if (!(await statFiles(host, [`${root}/${HANDOFF}`])).has(`${root}/${HANDOFF}`)) return null;
  } else {
    root = await checkoutByName(host, place);
    if (!root) return null;
    const held = projectForCwd(root, projects, null);
    if (held) return { projectId: held, added: false };
  }
  if (isDismissed(dismissed, root)) return null;
  try {
    const [project] = await addProjects(host, [root]);
    return project ? { projectId: project.id, added: true } : null;
  } catch (e) {
    if (e?.name === "Refused") return null;
    throw e;
  }
}
