// Agent lanes of a project (design §7): Claude's subagent meta files, the mtime of each transcript and of the parent
// session's, and the last line of a scratch `progress.md`. IO only through `host`, and only these:
//   find/stat   folder listings and times (a transcript `.jsonl` is stat-ed, never opened: it holds the conversation)
//   readTextFile  the meta files (a few hundred bytes each), at most LIMITS.metas of them
//   tail -c       the last LIMITS.progressBytes of a progress.md that `find -type f -links 1` listed
// `find -type f` never lists a symbolic link and `-links 1` never a hard link, so a repo cannot point a lane at another
// file. Bounded per project: session folders touched in the last SESSION_DAYS days (older ones are never stat-ed), then
// the newest LIMITS.sessions of them, LIMITS.metas meta files, LIMITS.progressFiles progress files. A meta file is read
// again only when it is new or its mtime or size changed (`metaCache`, kept for the chosen files only). Local checkouts
// only. Never throws: a step that fails gives nothing.
import { LIMITS, buildLanes, encodeCwd, lastLine, parseMeta, scratchRef } from "../core/lanes.js";
import { createGit } from "./git.js";
import { statFiles } from "./sources.js";

export const LOST_AFTER_MS = 20_000; // a refresh with no answer for this long shows "Still waiting…"
const EXEC_MS = 15_000;
const CHUNK = 100;
const FIND_CHUNK = 20;
const MAX_CWDS = 40;
const SESSION_DAYS = 14;
const MAX_META_BYTES = 16 * 1024;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const META = /\/([^/]+)\/subagents\/agent-([A-Za-z0-9]{1,64})\.meta\.json$/;
const SAFE_PATH = /^\/[^\0-\x1f\x7f]*$/;
const SAFE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

const errorName = (e) => (e && typeof e.name === "string" && e.name ? e.name : "Error");
const base = (p) => p.slice(p.lastIndexOf("/") + 1);
const dir = (p) => p.slice(0, p.lastIndexOf("/"));
const chunks = (list, n) => Array.from({ length: Math.ceil(list.length / n) }, (_v, i) => list.slice(i * n, (i + 1) * n));

async function run(host, cmd, args) {
  try {
    const r = await host.exec(cmd, args, { timeout: EXEC_MS });
    return typeof r?.stdout === "string" ? r.stdout : "";
  } catch {
    return "";
  }
}

// `find` exits non-zero when one of its roots is missing but lists the others, so the output counts either way.
const findPaths = async (host, roots, rest) => (await run(host, "find", [...roots, ...rest, "-print0"])).split("\0").filter(Boolean);

async function statAll(host, paths) {
  const out = new Map();
  for (const part of chunks(paths, CHUNK)) for (const [k, v] of await statFiles(host, part)) out.set(k, v);
  return out;
}

// Every local folder a Claude session of this project may have run in: its workspace folder, its repos' roots and
// checkouts, and their worktrees (through SA-20).
async function cwdsOf(host, project, git) {
  const set = new Set();
  const add = (p) => {
    if (typeof p === "string" && SAFE_PATH.test(p) && p.length > 1) set.add(p.replace(/\/+$/, ""));
  };
  if (project.workspaceFolder && !project.workspaceFolder.machine) add(project.workspaceFolder.path);
  for (const repo of project.repos ?? []) {
    if (repo.machine) continue;
    add(repo.root);
    add((repo.lastGood ?? repo.live)?.checkout);
    try {
      const wt = await git.worktrees({ root: repo.root, machine: null });
      if (wt.ok) for (const w of wt.worktrees) add(w.path);
    } catch {
      // the checkouts it has are enough
    }
  }
  return [...set].slice(0, MAX_CWDS);
}

// The scratch roots to search for progress files (design §7), as `find` roots.
function scratchRoots(host, project, cwds) {
  const names = new Set();
  for (const p of [project.id, base(project.workspaceFolder?.path ?? ""), ...(project.repos ?? []).map((r) => base(String(r.root ?? "")))]) if (SAFE_NAME.test(p)) names.add(p.toLowerCase());
  const roots = [...names].map((n) => `${host.home()}/Developer/${n}-local/agents`);
  for (const c of cwds) roots.push(`${c}/.agents`, `${c}/.superpowers`);
  return roots.slice(0, 2 * MAX_CWDS);
}

export async function lanesForProject(host, project, { liveSessionIds = null, git = createGit(host), metaCache = new Map() } = {}) {
  const now = host.now();
  const projects = `${host.home()}/.claude/projects`;
  const cwds = await cwdsOf(host, project, git);
  if (!cwds.length) return [];

  // the newest session folders over every cwd
  const roots = [...new Set(cwds.map((c) => `${projects}/${encodeCwd(c)}`))];
  const sessionDirs = [];
  for (const part of chunks(roots, FIND_CHUNK)) sessionDirs.push(...(await findPaths(host, part, ["-mindepth", "1", "-maxdepth", "1", "-type", "d", "-mtime", `-${SESSION_DAYS}`])));
  const sessions = sessionDirs.filter((p) => p.startsWith(`${projects}/`) && UUID.test(base(p)));
  const dirTimes = await statAll(host, sessions);
  const newest = sessions.filter((p) => dirTimes.has(p)).sort((a, b) => dirTimes.get(b).mtimeMs - dirTimes.get(a).mtimeMs).slice(0, LIMITS.sessions);
  if (!newest.length) return [];

  // their meta files, the newest few
  const found = [];
  for (const part of chunks(newest.map((d) => `${d}/subagents`), FIND_CHUNK)) found.push(...(await findPaths(host, part, ["-maxdepth", "1", "-type", "f", "-links", "1", "-name", "agent-*.meta.json"])));
  const metaPaths = found.filter((p) => p.startsWith(`${projects}/`) && META.test(p));
  const metaTimes = await statAll(host, metaPaths);
  const chosen = metaPaths
    .filter((p) => metaTimes.has(p) && metaTimes.get(p).size <= MAX_META_BYTES)
    .sort((a, b) => metaTimes.get(b).mtimeMs - metaTimes.get(a).mtimeMs)
    .slice(0, LIMITS.metas);

  // a meta file already read whose mtime and size are as they were is not read again
  const metas = new Map(); // path → parsed meta (or null when it is not an object)
  const stale = chosen.filter((p) => {
    const hit = metaCache.get(p);
    const st = metaTimes.get(p);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      metas.set(p, hit.meta);
      return false;
    }
    return true;
  });
  for (const part of chunks(stale, 8)) {
    await Promise.all(
      part.map(async (p) => {
        try {
          const t = await host.readTextFile(p);
          if (typeof t === "string") metas.set(p, parseMeta(t));
        } catch {
          // an unreadable meta file is no lane
        }
      }),
    );
  }
  metaCache.clear();
  for (const p of chosen) if (metas.has(p)) metaCache.set(p, { mtimeMs: metaTimes.get(p).mtimeMs, size: metaTimes.get(p).size, meta: metas.get(p) });

  // transcript times (stat only): each lane's own, and its parent session's
  const transcripts = chosen.map((p) => p.replace(/\.meta\.json$/, ".jsonl"));
  const parents = [...new Set(chosen.map((p) => `${dir(dir(dir(p)))}/${META.exec(p)[1]}.jsonl`))];
  const times = await statAll(host, [...transcripts, ...parents]);

  const entries = chosen.map((p, i) => {
    const [, sessionId, agentId] = META.exec(p);
    return {
      agentId,
      sessionId,
      meta: metas.get(p) ?? null,
      metaMtimeMs: metaTimes.get(p).mtimeMs,
      transcriptMtimeMs: times.get(transcripts[i])?.mtimeMs ?? null,
      parentMtimeMs: times.get(`${dir(dir(dir(p)))}/${sessionId}.jsonl`)?.mtimeMs ?? null,
    };
  });
  const knownIds = new Set((project.tasks ?? []).map((t) => t.id));

  // progress files: find them once, then read the tail of the ones the lanes name
  const scratch = (await findPaths(host, scratchRoots(host, project, cwds), ["-maxdepth", "4", "-type", "f", "-links", "1", "-name", "progress.md"])).slice(0, 400);
  const lower = new Map([...knownIds].map((id) => [id.toLowerCase(), id]));
  const candidates = scratch
    .map((path) => ({ path, ref: scratchRef(base(dir(path))) }))
    .filter((c) => c.ref && lower.has(c.ref.id));
  const progressTimes = candidates.length ? await statAll(host, candidates.map((c) => c.path)) : new Map();
  const pick = (taskId, kind) =>
    candidates
      .filter((c) => lower.get(c.ref.id) === taskId && c.ref.kind === kind && progressTimes.has(c.path))
      .sort((a, b) => progressTimes.get(b.path).mtimeMs - progressTimes.get(a.path).mtimeMs)[0] ?? null;
  const needed = [];
  buildLanes({ entries, liveSessionIds, knownIds, now, progress: (id, kind) => (needed.push(pick(id, kind)), null) });
  const paths = [...new Set(needed.filter(Boolean).map((c) => c.path))].slice(0, LIMITS.progressFiles);
  const tails = new Map();
  for (const part of chunks(paths, 4)) {
    await Promise.all(
      part.map(async (p) => {
        const out = await run(host, "tail", ["-c", String(LIMITS.progressBytes), "--", p]);
        tails.set(p, lastLine(out, { cut: progressTimes.get(p).size > LIMITS.progressBytes }));
      }),
    );
  }
  return buildLanes({
    entries, liveSessionIds, knownIds, now,
    progress: (id, kind) => {
      const c = pick(id, kind);
      return c && tails.has(c.path) ? { text: tails.get(c.path), mtimeMs: progressTimes.get(c.path).mtimeMs } : null;
    },
  });
}

// The workspace's lanes, per project: one refresh at a time; a refresh with no answer for LOST_AFTER_MS reads as "waiting"
// and a later one (Retry, or the next poll) replaces it, after which the lost run's answer is dropped. A failed load
// keeps the lanes it had and carries the error's name.
export function createLanesFeed(host, { load = lanesForProject } = {}) {
  const byProject = new Map();
  const metaCaches = new Map(); // project id → the meta files it has read (adapters' `metaCache`)
  let current = null; // {startedMs, promise}
  return {
    get(projectId) {
      const e = byProject.get(projectId);
      return {
        lanes: e?.lanes ?? [],
        asOfMs: e?.asOfMs ?? null,
        error: e?.error ?? null,
        waiting: current !== null && host.now() - current.startedMs >= LOST_AFTER_MS,
        loaded: Boolean(e),
      };
    },
    refresh(projects, { liveSessionIds = null, force = false } = {}) {
      if (current && !force && host.now() - current.startedMs < LOST_AFTER_MS) return current.promise;
      const mine = { startedMs: host.now(), promise: null };
      current = mine;
      mine.promise = (async () => {
        for (const p of projects) {
          let next;
          try {
            if (!metaCaches.has(p.id)) metaCaches.set(p.id, new Map());
            next = { lanes: await load(host, p, { liveSessionIds, metaCache: metaCaches.get(p.id) }), asOfMs: host.now(), error: null };
          } catch (e) {
            const had = byProject.get(p.id);
            next = { lanes: had?.lanes ?? [], asOfMs: had?.asOfMs ?? null, error: errorName(e) };
          }
          if (current !== mine) return;
          byProject.set(p.id, next);
        }
        if (current === mine) current = null;
      })();
      return mine.promise;
    },
  };
}
