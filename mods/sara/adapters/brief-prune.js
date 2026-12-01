// Brief pruning (design §8, SA-25): a project's brief folder keeps its 200 newest briefs. Briefs are written create-only
// and never overwritten (adapters/briefs.js), so without this the folder only grows.
//
// What counts as a brief: a regular file directly in <briefsRoot>/<projectId>/, not a link, whose name is exactly what
// `briefFileName` produces: `<task id or "project">-YYYYMMDD-HHmmss.md`. "Newest" is by the timestamp in the name (the name
// sorts by task, not by time), ties broken by the name. Anything else in the folder (a note, a directory, a link, another
// project's folder) is never listed and never removed.
//
// The listing is `find <dir> -maxdepth 1 -type f -links 1`: it never follows a link, never recurses, and has no glob. The
// removal is `rm -f -- <exact paths>`, at most 50 to a call, each path `<dir>/<name>` with the name checked against the
// pattern. A failure is logged by reason code only (never a path or a message) and is never the caller's problem.
import { parseTaskId } from "../core/ids.js";
import { PROJECT_ID } from "../core/store-schema.js";
import { briefsRoot } from "./briefs.js";

export const KEEP_BRIEFS = 200;
export const RM_BATCH = 50;
const EXEC_MS = 15_000;
const NAME = /^(.+)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.md$/;

// → "YYYYMMDDHHmmss" (sorts as time) when `name` is exactly a brief file name, else null.
export function briefStamp(name) {
  if (typeof name !== "string") return null;
  const m = NAME.exec(name);
  if (!m) return null;
  const [, id, y, mo, d, h, mi, s] = m;
  if (id !== "project" && !parseTaskId(id)) return null;
  // a real calendar time: month 13 or hour 24 is not something briefFileName writes
  const t = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)));
  const back = `${String(t.getUTCFullYear()).padStart(4, "0")}${String(t.getUTCMonth() + 1).padStart(2, "0")}${String(t.getUTCDate()).padStart(2, "0")}${String(t.getUTCHours()).padStart(2, "0")}${String(t.getUTCMinutes()).padStart(2, "0")}${String(t.getUTCSeconds()).padStart(2, "0")}`;
  const stamp = `${y}${mo}${d}${h}${mi}${s}`;
  return back === stamp ? stamp : null;
}

// The names to remove from `names` (as listed): everything past the `keep` newest briefs; names that are not briefs are
// ignored. Pure.
export function pruneList(names, keep = KEEP_BRIEFS) {
  const briefs = [];
  for (const name of names) {
    const stamp = briefStamp(name);
    if (stamp !== null) briefs.push({ name, stamp });
  }
  briefs.sort((a, b) => (a.stamp < b.stamp ? 1 : a.stamp > b.stamp ? -1 : a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  return briefs.slice(keep).map((b) => b.name);
}

const errorName = (e) => (e && typeof e.name === "string" && e.name ? e.name : "Error");

// → {ok, found, removed, reason}. Never rejects.
export async function pruneBriefs(host, projectId, { keep = KEEP_BRIEFS } = {}) {
  const result = (ok, found, removed, reason) => ({ ok, found, removed, reason });
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) return result(false, 0, 0, "bad-project");
  const dir = `${briefsRoot(host)}/${projectId}`;
  let removed = 0;
  let found = 0;
  try {
    const listed = await host.exec("find", [dir, "-maxdepth", "1", "-type", "f", "-links", "1"], { timeout: EXEC_MS });
    if (listed.code !== 0) return fail(result(false, 0, 0, "find-failed"));
    const prefix = `${dir}/`;
    const names = [];
    const lines = String(listed.stdout).split("\n");
    if (lines[lines.length - 1] === "") lines.pop(); // the line end after the last path
    for (const line of lines) {
      // Every path find prints starts with `<dir>/`, and a name cannot hold a "/": any other line, an empty one included,
      // is the rest of a name with a line break in it. Such a listing cannot be split safely (the name's first line can
      // spell another file's path, a link's for one), so nothing is removed in this run.
      if (!line.startsWith(prefix)) return fail(result(false, 0, 0, "odd-name"));
      if (!line.slice(prefix.length).includes("/")) names.push(line.slice(prefix.length));
    }
    found = names.filter((n) => briefStamp(n) !== null).length;
    const doomed = pruneList(names, keep);
    for (let i = 0; i < doomed.length; i += RM_BATCH) {
      const batch = doomed.slice(i, i + RM_BATCH);
      const r = await host.exec("rm", ["-f", "--", ...batch.map((n) => `${dir}/${n}`)], { timeout: EXEC_MS });
      if (r.code !== 0) return fail(result(false, found, removed, "rm-failed"));
      removed += batch.length;
    }
    return result(true, found, removed, null);
  } catch (e) {
    return fail(result(false, found, removed, errorName(e)));
  }
}

function fail(r) {
  console.warn(`briefs: prune: ${r.reason}`);
  return r;
}
