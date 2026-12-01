// Herdr live data for Sessions: the terminal lists (host.herdr()), one `ps` that gives each local terminal's tty and
// says which live WFC records are in front of their tty (cached 15 s), and the two read-only actions, focus and peek.
// Nothing here types into a terminal: focus is space.select → tab.select → pane.focus, peek is terminal.peek; neither
// calls `hc`.
//
// O-2 measured that terminals() carries `foreground.pid` but no tty, and `hc get` adds nothing; `ps -o tty=` gives
// it in the WFC record's format (`ttys009`). ps's `stat` says whether a process is in the foreground process group of
// its tty ("+"): the join's tty fallback needs that of the record's own pid (core/sessions.js joinWfc).
import { normalizeTty } from "../core/sessions.js";

export const TTY_TTL_MS = 15_000;
// Render starts ps, so its rate is bounded whatever the terminal set does: one in flight, starts this far apart.
export const PS_GAP_MS = 2_000;
// A ps in flight this long is abandoned and its late answer ignored, so a lost host call cannot stop every refresh.
export const PS_STUCK_MS = 60_000;
// "t5", or "<machine>/t5" on another machine (as SA-10's send gate): nothing a command could read as an option.
const ADDRESS = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)?t\d+$/;

const arr = (x) => (Array.isArray(x) ? x : []);

export function readHerdr(host) {
  const h = host.herdr() ?? {};
  return { terminals: arr(h.terminals), agents: arr(h.agents), panes: arr(h.panes), spaces: arr(h.spaces), machines: arr(h.machines) };
}

// A pid ps accepts: one it rejects makes it print nothing for every pid. macOS pids run from 1 to 99999.
function psPid(pid) {
  return Number.isInteger(pid) && pid >= 1 && pid <= 99999;
}
const psPids = (pids) => [...new Set(arr(pids).filter(psPid))].sort((a, b) => a - b);

// `ps -o pid=,tty=,stat=` output → Map<pid, {tty, fg}>. ps right-aligns the pid and pads the columns (captured:
// "    1 ??      "); a tty of "??", "?" or "-" is no tty (null). fg: stat has "+", so the process is in the
// foreground process group of its tty. Odd lines are skipped.
export function parsePs(stdout) {
  const out = new Map();
  for (const line of String(stdout ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\S+)(?:\s+(\S+))?\s*$/.exec(line);
    if (!m) continue;
    out.set(Number(m[1]), { tty: normalizeTty(m[2]), fg: m[3] !== undefined && m[3].includes("+") });
  }
  return out;
}

// The terminals ps is asked about: live, on this Mac (a remote terminal's pid means nothing here), with a pid ps
// accepts.
function candidates(terminals) {
  const out = [];
  for (const t of arr(terminals)) {
    const pid = t?.foreground?.pid;
    if (!t || typeof t.address !== "string" || t.address.includes("/") || t.state !== "live") continue;
    if (!psPid(pid)) continue;
    out.push({ address: t.address, pid });
  }
  return out;
}

// address → tty, for terminals whose current foreground pid has a tty in `procs` (parsePs). A terminal whose
// foreground pid changed since `ps` ran gets nothing until the next run (never the old pid's tty).
export function ttysFor(terminals, procs) {
  const out = new Map();
  for (const { address, pid } of candidates(terminals)) {
    const tty = procs instanceof Map ? procs.get(pid)?.tty : null;
    if (tty) out.set(address, tty);
  }
  return out;
}

// pid → tty, for those of `pids` that ps saw in the foreground process group of their tty: the only records the tty
// fallback may join. A stopped, background, tty-less or missing pid is left out.
export function fgTtysFor(pids, procs) {
  const out = new Map();
  for (const pid of psPids(pids)) {
    const p = procs instanceof Map ? procs.get(pid) : null;
    if (p && p.fg === true && p.tty) out.set(pid, p.tty);
  }
  return out;
}

// What ps is asked about: every (address, foreground pid) pair and every record pid. "" = no candidate terminal, so
// no tty can join and ps is not needed.
function keyOf(terminals, pids) {
  const pairs = candidates(terminals)
    .map((c) => `${c.address}:${c.pid}`)
    .sort();
  return pairs.length ? `${pairs.join(",")}|${psPids(pids).join(",")}` : "";
}

const caches = new WeakMap(); // host → {key, at, procs, startedAt, pending: {startedAt, promise}|null}

function cacheOf(host) {
  let c = caches.get(host);
  if (!c) {
    c = { key: null, at: -Infinity, procs: new Map(), startedAt: -Infinity, pending: null };
    caches.set(host, c);
  }
  return c;
}

function fresh(c, key, now) {
  return c.key === key && now - c.at < TTY_TTL_MS;
}

// A refresh is due when the answer does not hold for `key`. It may start only when no ps is in flight and the last
// one started at least PS_GAP_MS ago, whatever the keys do: render runs it, and under foreground churn every render
// brings a new key. A run in flight past PS_STUCK_MS is abandoned (a host call can be lost; as adapters/serial.js).
function mayStart(c, key, now) {
  if (key === "" || fresh(c, key, now)) return false;
  if (c.pending && now - c.pending.startedAt <= PS_STUCK_MS) return false;
  return now - c.startedAt >= PS_GAP_MS;
}

// Starts the one ps. host.exec is called here, inside the caller: never from a queued promise job (runtime notes,
// "host calls queued during init").
function start(host, c, key, asked, now) {
  const token = { startedAt: now, promise: null };
  c.pending = token;
  c.startedAt = now;
  token.promise = (async () => {
    let procs = new Map();
    try {
      const r = await host.exec("ps", ["-o", "pid=,tty=,stat=", "-p", asked.join(",")]);
      // exit 1 with nothing on stderr: none of the pids is running, which is an answer
      if (r.code === 0 || (r.code === 1 && String(r.stderr ?? "").trim() === "")) procs = parsePs(r.stdout);
      else console.warn(`herdr: ps exit ${r.code}`);
    } catch (e) {
      console.warn(`herdr: ps: ${e && typeof e.name === "string" ? e.name : "Error"}`);
    }
    // an abandoned run answers nobody: the run that replaced it owns the cache
    if (c.pending !== token) return;
    c.pending = null;
    c.key = key;
    c.at = host.now();
    c.procs = procs;
  })();
}

// → Promise<{ttys: Map<address, tty>, fgTtys: Map<pid, tty>}>. One `ps -o pid=,tty=,stat=` for the foreground pids
// of the candidate terminals and the record pids in `pids`; reused for 15 s (host.now()) while that set is
// unchanged, refreshed when it changes, as mayStart allows. Until then the last answer serves, for the pairs that
// still hold. A failed ps answers "no ttys, nobody in front" for that period: the tty fallback then joins nothing,
// which is the safe side.
export function terminalTtys(host, terminals, pids = []) {
  const c = cacheOf(host);
  const key = keyOf(terminals, pids);
  const answer = () => ({ ttys: ttysFor(terminals, c.procs), fgTtys: fgTtysFor(pids, c.procs) });
  if (key === "") return Promise.resolve({ ttys: new Map(), fgTtys: new Map() });
  const now = host.now();
  if (fresh(c, key, now)) return Promise.resolve(answer());
  if (mayStart(c, key, now)) start(host, c, key, psPids([...candidates(terminals).map((x) => x.pid), ...arr(pids)]), now);
  // the run in flight (this one, or one asked for another key) answers when it settles
  return c.pending ? c.pending.promise.then(answer) : Promise.resolve(answer());
}

// What render can use now, without IO: the last ps answer, for the pairs that still hold. `stale` = a refresh is due
// and may start now (terminalTtys then starts it).
export function cachedTtys(host, terminals, pids = []) {
  const c = cacheOf(host);
  const key = keyOf(terminals, pids);
  return { ttys: ttysFor(terminals, c.procs), fgTtys: fgTtysFor(pids, c.procs), stale: mayStart(c, key, host.now()) };
}

// Brings a session's terminal to the front. A read-only session (no address) and anything under `herdr-app check`
// do nothing. → true when the commands ran.
export function focusSession(host, session) {
  if (host.checking()) return false;
  const address = session?.address;
  if (typeof address !== "string" || !ADDRESS.test(address)) return false;
  if (typeof session.spaceId === "string" && session.spaceId) host.run("space.select", { id: session.spaceId });
  if (typeof session.tabId === "string" && session.tabId) host.run("tab.select", { id: session.tabId });
  host.run("pane.focus", { terminal: address });
  return true;
}

// Opens Herdr's read-only peek over the tab. Never sends input.
export function peek(host, address) {
  if (host.checking()) return false;
  if (typeof address !== "string" || !ADDRESS.test(address)) return false;
  host.run("terminal.peek", { terminal: address });
  return true;
}
