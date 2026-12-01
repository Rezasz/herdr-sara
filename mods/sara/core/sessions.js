// Sessions (plan: Shared contracts → Session; design §6.5): Herdr terminals joined with Widget For Claude records,
// placed in a project and linked to a task. Pure: no IO, no clock.
//
// The WFC-to-terminal join is a security boundary (design §9, class 2): a wrong join would show, link or later send
// to the wrong Claude session. So every rule here fails closed: a record joins only when exactly one terminal
// qualifies, only a record marked `live: true` joins or becomes a session, and only live terminals on this Mac take
// part (a WFC record's pid and tty are this Mac's; another machine's terminal can report the same numbers).
import { labelsMatch } from "./binding.js";
import { branchToTaskId, extractTaskIds } from "./ids.js";
import { waitingKind } from "./wfc.js";

const arr = (x) => (Array.isArray(x) ? x : []);
const str = (x) => (typeof x === "string" && x !== "" ? x : null);
const validPid = (p) => Number.isInteger(p) && p > 0;

// "dev/t7" → "dev"; "t7" → null (this Mac).
function machineOf(address) {
  const i = typeof address === "string" ? address.indexOf("/") : -1;
  return i > 0 ? address.slice(0, i) : null;
}

// "/a//b/./c/../" → "/a/b". Absolute paths only (anything else → null); `..` above the root stays at the root.
// Lexical: a cwd that Herdr or WFC reports is already resolved, and `..` must not move a path across a segment
// boundary (`/a/b/../bc` is `/a/bc`, never under `/a/b`).
export function normalizePath(p) {
  if (typeof p !== "string" || !p.startsWith("/") || p.includes("\0")) return null;
  const out = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return `/${out.join("/")}`;
}

function* folders(project) {
  if (project?.workspaceFolder?.path) yield { path: project.workspaceFolder.path, machine: project.workspaceFolder.machine ?? null };
  for (const r of arr(project?.repos)) {
    if (r?.root) yield { path: r.root, machine: r.machine ?? null };
    if (r?.live?.checkout) yield { path: r.live.checkout, machine: r.machine ?? null };
  }
}

// The project whose workspace folder, repo root or live checkout is the longest whole-segment prefix of `cwd`.
// `machine` (optional): only folders on that machine count (null = this Mac). A folder at `/` claims nothing; two
// projects holding the same longest folder → null (ambiguous).
export function projectForCwd(cwd, projects, machine) {
  const path = normalizePath(cwd);
  if (!path) return null;
  let best = null;
  let bestLen = -1;
  let tie = false;
  for (const p of arr(projects)) {
    for (const f of folders(p)) {
      if (machine !== undefined && f.machine !== (machine ?? null)) continue;
      const root = normalizePath(f.path);
      if (!root || root === "/") continue;
      if (path !== root && !path.startsWith(`${root}/`)) continue;
      // two roots that are both whole-segment prefixes of one path and have the same length are the same folder
      if (root.length > bestLen) {
        best = p.id;
        bestLen = root.length;
        tie = false;
      } else if (root.length === bestLen && best !== p.id) {
        tie = true;
      }
    }
  }
  return tie ? null : best;
}

// "ttys009", "/dev/ttys009" → "ttys009"; ps's no-tty marks ("??", "?", "-") and anything odd → null.
export function normalizeTty(t) {
  if (typeof t !== "string") return null;
  const s = t.trim().replace(/^\/dev\//, "");
  return /^[A-Za-z][A-Za-z0-9]*$/.test(s) ? s : null;
}

// Terminals that may carry a WFC record: live, on this Mac, with an address no other entry repeats.
function joinable(terminals) {
  const count = new Map();
  for (const t of arr(terminals)) if (t && typeof t.address === "string") count.set(t.address, (count.get(t.address) ?? 0) + 1);
  return arr(terminals).filter((t) => t && typeof t.address === "string" && count.get(t.address) === 1 && machineOf(t.address) === null && t.state === "live");
}

const push = (m, k, v) => (m.has(k) ? m.get(k).push(v) : m.set(k, [v]));

// → Map<address, WfcSession>. A record marked `live: true` joins the one terminal whose foreground pid is its pid;
// with no pid match, the one terminal whose tty (from `ttys`, address → tty) is its tty, and only when ps saw the
// record's own pid in the foreground process group of that tty (`fgTtys`, pid → tty for stat "+"). A terminal's tty
// comes from its foreground pid, so a record on that tty but not in front is a suspended Claude, a background job or
// a stale record: it joins nothing. No `fgTtys` → no tty joins. Two candidate terminals → no join (and a pid tie
// never falls back to tty). A terminal claimed by two records by pid, or with no pid claim by two records by tty,
// takes neither; a pid claim beats tty claims on the same terminal.
export function joinWfc({ terminals = [], wfcSessions = [], ttys = new Map(), fgTtys = null } = {}) {
  const local = joinable(terminals);
  const byPid = new Map();
  const byTty = new Map();
  for (const t of local) {
    if (validPid(t.foreground?.pid)) push(byPid, t.foreground.pid, t.address);
    const tty = normalizeTty(ttys instanceof Map ? ttys.get(t.address) : null);
    if (tty) push(byTty, tty, t.address);
  }
  const claims = new Map(); // address → {pid: [record], tty: [record]}
  const claim = (address, how, rec) => {
    if (!claims.has(address)) claims.set(address, { pid: [], tty: [] });
    claims.get(address)[how].push(rec);
  };
  for (const rec of arr(wfcSessions)) {
    if (!rec || rec.live !== true) continue;
    const pidHits = validPid(rec.pid) ? (byPid.get(rec.pid) ?? []) : [];
    if (pidHits.length > 1) continue;
    if (pidHits.length === 1) {
      claim(pidHits[0], "pid", rec);
      continue;
    }
    const tty = normalizeTty(rec.tty);
    const inFront = tty !== null && fgTtys instanceof Map && normalizeTty(fgTtys.get(rec.pid)) === tty;
    const ttyHits = inFront ? (byTty.get(tty) ?? []) : [];
    if (ttyHits.length === 1) claim(ttyHits[0], "tty", rec);
  }
  const out = new Map();
  for (const [address, c] of claims) {
    if (c.pid.length === 1) out.set(address, c.pid[0]);
    else if (c.pid.length === 0 && c.tty.length === 1) out.set(address, c.tty[0]);
  }
  return out;
}

// Design §6.5: Needs you = waiting; Working = WFC working (no WFC: Herdr working); Finished = WFC finished without
// "?" (no WFC: Herdr done); Idle = everything else. Herdr's status is read only when no WFC record is joined.
export function boardColumn(session) {
  if (!session) return "idle";
  if (session.waiting) return "needs";
  if (session.wfc) {
    if (session.wfc.state === "working") return "working";
    if (session.wfc.state === "finished") return "finished";
    return "idle";
  }
  if (session.herdrStatus === "working") return "working";
  if (session.herdrStatus === "done") return "finished";
  return "idle";
}

// The binding still holds on the terminal: still active, same address and machine, and the labels Sara set when it
// bound the terminal are all there (core/binding.js: the send gate's label rule too).
function identityHolds(labels, b, address, machine) {
  if (!b || b.status !== "active") return false;
  if (b.address !== address || (b.machine ?? null) !== machine) return false;
  return labelsMatch(labels, b);
}

// Task link, in precedence order (design §6.5): (1) label sara.task whose sara.binding matches a store binding;
// (2) a store binding by address whose labels still match (the project session: no sara.task); (3) the checkout's
// branch; (4) an ID in the tab name, then the pane name. (3) and (4) are inferred: only IDs the cwd's project has.
function linkOf({ labels, address, machine, bindings, cwdProject, projects, branch, names }) {
  const b = arr(bindings).find((x) => identityHolds(labels, x, address, machine));
  if (b) {
    if (b.taskId) return { projectId: b.projectId, taskKey: `${b.projectId}:${b.taskId}`, link: "label", role: "task" };
    return { projectId: b.projectId, taskKey: null, link: "binding", role: "project" };
  }
  const none = { projectId: cwdProject, taskKey: null, link: null, role: null };
  if (!cwdProject) return none;
  const known = new Set(arr(projects.find((p) => p?.id === cwdProject)?.tasks).map((t) => t?.id));
  const fromBranch = branchToTaskId(branch, known);
  if (fromBranch) return { ...none, taskKey: `${cwdProject}:${fromBranch}`, link: "branch" };
  for (const name of names) {
    const [id] = extractTaskIds(name, known);
    if (id) return { ...none, taskKey: `${cwdProject}:${id}`, link: "name" };
  }
  return none;
}

// The fields a Session carries from a WFC record: never `message`, `action`, the transcript path or config folder.
function wfcView(rec) {
  return {
    sessionId: rec.sessionId ?? null,
    state: rec.state ?? null,
    kind: rec.kind ?? null,
    since: Number.isFinite(rec.since) ? rec.since : null,
    account: rec.account ?? null,
    asksQuestion: rec.asksQuestion === true,
    tty: rec.tty ?? null,
    pid: validPid(rec.pid) ? rec.pid : null,
  };
}

function stringLabels(labels) {
  const out = {};
  if (labels && typeof labels === "object") for (const [k, v] of Object.entries(labels)) if (typeof v === "string") out[k] = v;
  return out;
}

function finish(s, rec, isAgent) {
  // a joined record decides waiting; Herdr's blocked counts only for an agent terminal with no record
  s.waiting = rec ? waitingKind(rec) : isAgent && s.herdrStatus === "blocked" ? "blocked" : null;
  s.waitSinceMs = !s.waiting ? null : rec ? (Number.isFinite(rec.since) ? rec.since : null) : s.waitSinceMs;
  s.column = boardColumn(s);
  return s;
}

// herdr = {terminals, agents, panes, spaces}; wfcSessions = WfcSession[] where only `live: true` records count;
// ttys = Map<address, tty>; fgTtys = Map<pid, tty> (see joinWfc); bindings = Binding[] (every project's). → one
// Session per Herdr terminal, then one read-only Session per live record that joined no terminal.
export function buildSessions({ herdr, wfcSessions = [], ttys = new Map(), fgTtys = null, model, bindings = [] } = {}) {
  const h = herdr ?? {};
  const terminals = arr(h.terminals);
  const projects = arr(model?.projects);
  const joined = joinWfc({ terminals, wfcSessions, ttys, fgTtys });
  const joinedRecs = new Set(joined.values());
  const agentBy = new Map(arr(h.agents).filter((a) => a && a.address).map((a) => [a.address, a]));
  const paneBy = new Map();
  for (const p of arr(h.panes)) if (p && p.terminal && !paneBy.has(p.terminal)) paneBy.set(p.terminal, p);
  const tabBy = new Map(); // tab id → {spaceId, tab}
  for (const sp of arr(h.spaces)) for (const tab of arr(sp?.tabs)) if (tab?.id) tabBy.set(tab.id, { spaceId: sp.id, tab });

  const sessions = [];
  for (const t of terminals) {
    if (!t || typeof t.address !== "string" || t.address === "") continue;
    const address = t.address;
    const machine = machineOf(address);
    const labels = stringLabels(t.labels);
    const pane = paneBy.get(address) ?? null;
    const agent = agentBy.get(address) ?? null;
    const tabId = str(pane?.tab) ?? str(agent?.tab) ?? str(labels["herdr.tab"]);
    const tabInfo = tabId ? tabBy.get(tabId) : null;
    const spaceId = str(tabInfo?.spaceId) ?? str(agent?.space) ?? str(labels["herdr.space"]);
    const rec = joined.get(address) ?? null;
    const cwd = str(pane?.cwd) ?? str(t.foreground?.cwd) ?? str(t.cwd) ?? str(rec?.cwd);
    const branch = str(pane?.branch);
    const herdrStatus = agent?.status ?? pane?.status ?? t.status ?? null;
    const cwdProject = projectForCwd(cwd, projects, machine);
    const names = [str(tabInfo?.tab?.name) ?? str(agent?.tab_name), str(pane?.name) ?? str(agent?.pane_name)].filter(Boolean);
    const link = linkOf({ labels, address, machine, bindings, cwdProject, projects, branch, names });
    const s = {
      address,
      machine,
      spaceId,
      tabId,
      paneId: str(pane?.pane) ?? str(agent?.pane),
      cwd,
      branch,
      app: str(agent?.app) ?? str(pane?.app) ?? str(t.program?.key),
      programName: str(t.program?.name) ?? str(pane?.program?.name),
      herdrStatus,
      labels,
      parent: str(t.parent),
      wfc: rec ? wfcView(rec) : null,
      ...link,
      column: "idle",
      waiting: null,
      waitSinceMs: Number.isFinite(t.status_ms) ? t.status_ms : null,
      // Herdr's status time, kept for display only (the Board's age of a working or finished session with no WFC time).
      // `waitSinceMs` above keeps its meaning (it is nulled again unless the session waits). status_ms is an absolute UTC
      // ms like created_ms; that it is the moment of the LAST STATUS CHANGE is measured at O-3 (live), not yet confirmed.
      statusSinceMs: Number.isFinite(t.status_ms) ? t.status_ms : null,
      account: rec?.account ?? null,
    };
    const isAgent = Boolean(agent) || t.program?.agent === true || pane?.program?.agent === true;
    sessions.push(finish(s, rec, isAgent));
  }

  for (const rec of arr(wfcSessions)) {
    if (!rec || rec.live !== true || joinedRecs.has(rec)) continue;
    const cwd = str(rec.cwd);
    const s = {
      address: null,
      machine: null,
      spaceId: null,
      tabId: null,
      paneId: null,
      cwd,
      branch: null,
      app: str(rec.app),
      programName: null,
      herdrStatus: null,
      labels: {},
      parent: null,
      wfc: wfcView(rec),
      projectId: projectForCwd(cwd, projects, null),
      taskKey: null,
      link: null,
      role: null,
      column: "idle",
      waiting: null,
      waitSinceMs: null,
      statusSinceMs: null, // no Herdr terminal, no Herdr status time
      account: rec.account ?? null,
    };
    sessions.push(finish(s, rec, false));
  }
  return sessions;
}
