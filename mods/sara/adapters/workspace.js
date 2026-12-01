// The workspace singleton (plan: Shared contracts → Workspace). One per realm, created on the first getWorkspace call
// and never at import. Under `herdr-app check` (or with no host) it serves data/check-model.js and does no IO.
//
// The `header` copy calls ensureStarted(cx): that starts the first load and a 15 s timer which, while the window is
// visible, re-checks each repo's HANDOFF mtimes and rebuilds the model when one changed. Nothing here keeps a `cx`:
// the timer hands every callback its own. Loads and ticks go through createSerial (adapters/serial.js): the first load
// starts inside init, because Herdr drops host calls queued from init as promise jobs, and a load stuck for over a
// minute stops blocking the poll. Until the first load lands, a 2 s check also restarts a first load that has heard
// back from no host call for 6 s: right after a layout switch, a reload or another copy's init can lose a call the
// load has in flight (measured at O-3), and "Loading projects…" must not wait a minute for it. A run given up either
// way is marked lost (adapters/serial.js); if its call settles after all, it stops at its next await and writes nothing.
//
// A repo that cannot be reached, or whose HANDOFF cannot be read, keeps the last good read (core/carry.js): the model is
// built from it and says `offline` or `failed` with the reason, and the next good read clears it. A project in `failed` is
// read again on every tick (its files may not change when the cause goes away). At most one tick waits behind a load or
// tick in flight: a slow host call must not make the queue grow by one tick every 15 s (SA-6 m3).
//
// After each rebuild the task states are compared with the model before it (core/activity.js) and what changed is pushed
// to that project's activity ring through the store, once, and never by a run that was given up. The push starts after
// the model is set and is never awaited by the run: a host call that is lost (a reload can lose one) must not hold the
// poll. One push per project is in flight at a time; changes that arrive meanwhile are dropped and counted, and a push with
// no answer for PUSH_STUCK_MS is abandoned (its late answer is ignored) and the next one starts. Agent lanes
// (adapters/lanes.js) refresh in the background on the poll, while the window is visible, one refresh at a time.
import { CHECK_MODEL, CHECK_SESSIONS } from "../data/check-model.js";
import { SAMPLE_ACTIVITY, addEvents, diffTaskStates, observeSessions } from "../core/activity.js";
import { keepLastGood } from "../core/carry.js";
import { SAMPLE_LANES, stateText } from "../core/lanes.js";
import { buildModel } from "../core/model.js";
import { buildQueue } from "../core/needs.js";
import { buildSessions } from "../core/sessions.js";
import { elapsedLabel } from "../core/time.js";
import { cachedTtys, readHerdr, terminalTtys } from "./herdr.js";
import { createStore } from "./store.js";
import { createLanesFeed } from "./lanes.js";
import { createSerial } from "./serial.js";
import { createWfcSource } from "./wfc.js";
import { loadProjectSources, probeSources } from "./sources.js";

export const POLL_MS = 15_000;
export const STUCK_MS = 4 * POLL_MS; // a load or tick in flight this long is abandoned
export const FIRST_LOAD_CHECK_MS = 2_000;
export const LANES_MS = 30_000; // at most one lane refresh this often
export const PUSH_STUCK_MS = 20_000; // an activity write with no answer for this long is given up
// A first load that has heard back from no host call this long is presumed lost. Live, a whole first load took
// 1,966 ms and its slowest step 848 ms (O-3). The bound doubles after each restart, up to STUCK_MS, so a slow repo
// still loads.
export const FIRST_LOAD_IDLE_MS = 6_000;
const EMPTY_SESSIONS = [];
const EMPTY_TTYS = new Map();
const EMPTY_ACTIVITY = { activity: [], decisions: [], defers: [], handoffs: [], dropped: 0 };

// The host, with every settle of `exec` and `readTextFile` reported to `heard`: a repo's sources step can make hundreds
// of calls (O-3 fix review, B2), and each one that settles shows the load is alive.
function tapHost(host, heard) {
  const tap = (f) => (...a) => {
    const p = f(...a);
    p?.then?.(heard, heard);
    return p;
  };
  return { ...host, exec: tap(host.exec), readTextFile: tap(host.readTextFile) };
}
const errorName = (e) => (e && typeof e.name === "string" && e.name ? e.name : "Error");

const CHECK_LANES = { lanes: SAMPLE_LANES, asOfMs: CHECK_MODEL.builtAt, error: null, waiting: false, loaded: true };

function createCheckWorkspace() {
  const queue = buildQueue({ projects: CHECK_MODEL.projects, sessions: CHECK_SESSIONS, overlays: {}, now: CHECK_MODEL.builtAt });
  return {
    model: CHECK_MODEL,
    rev: 0,
    lastError: null,
    ensureStarted() {},
    refresh() {
      return Promise.resolve();
    },
    store: null,
    wfc: null,
    sessions: () => CHECK_SESSIONS,
    bindings: () => [],
    queue: () => queue,
    snapshot: () => null,
    // what the views show under `herdr-app check`: a sample, and no IO
    lanes: () => CHECK_LANES,
    refreshLanes: () => Promise.resolve(),
    activityData: () => SAMPLE_ACTIVITY,
  };
}

export function createWorkspace(host) {
  if (!host || host.checking()) return createCheckWorkspace();

  const store = createStore(host);
  const wfc = createWfcSource(host);
  let model = { builtAt: 0, projects: [] };
  let rev = 0;
  let lastError = null;
  let loaded = false;
  let wfcStarted = false;
  let lastTick = -Infinity;
  let tickWaiting = false; // a tick is queued behind a run in flight; another one is not queued
  let registryProjects = [];
  let inFlight = null; // the load running now: {heardAt: host.now() when it last heard back, job: its serial run}
  let firstIdleMs = FIRST_LOAD_IDLE_MS;
  const cache = new Map(); // project id → {entry: registry project, overlay, sources}
  let lastSessions = EMPTY_SESSIONS;
  let sessionsSig = "[]";
  let ttySig = "[]";
  let lastLanes = -Infinity;
  const lanesFeed = createLanesFeed(host);
  let lanesWaitingSeen = false; // the tick has told the views that a lanes refresh is lost
  const pushing = new Map(); // project id → the activity push in flight: {since, lost}
  const dropped = new Map(); // project id → changes not recorded because a push was out
  // What the views draw of the lanes: each lane's state, line and the age labels as written, so a refresh whose
  // answer shows the same text bumps nothing.
  const lanesSig = () =>
    JSON.stringify(
      model.projects.map((p) => {
        const f = lanesFeed.get(p.id);
        const age = (ms) => (ms === null || ms === undefined ? null : elapsedLabel(ms));
        return [f.error, f.lanes.map((l) => [l.agentId, stateText(l), l.lastProgress, age(l.ageMs), age(l.progressAgeMs)])];
      }),
    );
  const lanesWaiting = () => model.projects.some((p) => lanesFeed.get(p.id).waiting);

  const warn = (what, e) => {
    lastError = errorName(e);
    console.warn(`workspace: ${what}: ${lastError}`);
  };
  // loads and ticks run one at a time
  const serial = createSerial({ now: () => host.now(), stuckMs: STUCK_MS, onStuck: () => warn("queue", { name: "Stuck" }) });

  // Re-renders every copy. The Host has no setShared (SA-1's host.js): a host that carries one gets the bump.
  function bump() {
    rev++;
    try {
      host.setShared?.("sara.rev", rev);
    } catch (e) {
      warn("setShared", e);
    }
  }

  // Loads the registry, then the overlay and sources of the projects in `ids` (all when null); the others keep what
  // they had. A failure keeps the last good model. `job` is the serial run this load belongs to: once it is lost, the
  // load stops at its next await and writes nothing.
  async function load(ids, job = null) {
    if (job?.lost) return;
    const run = { heardAt: host.now(), job };
    inFlight = run;
    const heard = () => {
      run.heardAt = host.now();
    };
    const gone = () => job?.lost === true;
    const tapped = tapHost(host, heard);
    try {
      const registry = await store.loadRegistry();
      if (gone()) return;
      heard();
      registryProjects = registry.projects;
      for (const p of registry.projects) {
        if (ids && !ids.has(p.id) && cache.has(p.id)) {
          cache.get(p.id).entry = p;
          continue;
        }
        const overlay = await store.loadOverlay(p.id);
        if (gone()) return;
        heard();
        const read = await loadProjectSources(tapped, p, overlay.prefs);
        if (gone()) return;
        heard();
        cache.set(p.id, { entry: p, overlay, sources: keepLastGood(cache.get(p.id)?.sources, read) });
      }
      const live = new Set(registry.projects.map((p) => p.id));
      for (const id of [...cache.keys()]) if (!live.has(id)) cache.delete(id);
      const sources = {};
      const overlays = {};
      for (const [id, c] of cache) {
        sources[id] = c.sources;
        overlays[id] = c.overlay;
      }
      const prev = model;
      model = buildModel({ registry, sources, overlays, now: host.now(), home: host.home() });
      loaded = true;
      lastError = null;
      bump();
      // no await since the last `gone()` check: a run that was given up never gets here. The first load has no model to
      // compare with, so the O-3 first-load logic is as it was. The push is not awaited: the run is done with the model.
      const events = diffTaskStates(prev, model, host.now());
      if (events.length) pushActivity(events);
    } catch (e) {
      if (!gone()) warn("load", e);
    } finally {
      if (inFlight === run) inFlight = null;
    }
  }

  // Task changes between two models go to their project's activity ring, one push per project at a time. A push out for
  // less than PUSH_STUCK_MS drops the changes that arrive meanwhile and counts them (the Activity tab says so); an older
  // one is abandoned and the next starts. A failed write is lost (the feed is derived data) and the workspace's copy of
  // the overlay takes what the store has. → a promise that settles when the writes it started have (never rejects); a load
  // does not wait for it.
  function pushActivity(events) {
    const settled = [];
    const by = new Map();
    for (const e of events) by.set(e.projectId, [...(by.get(e.projectId) ?? []), e]);
    for (const [id, list] of by) {
      const out = pushing.get(id);
      if (out && host.now() - out.since <= PUSH_STUCK_MS) {
        dropped.set(id, (dropped.get(id) ?? 0) + list.length);
        bump();
        continue;
      }
      if (out) out.lost = true;
      const mine = { since: host.now(), lost: false };
      pushing.set(id, mine);
      let write;
      try {
        write = store.update(id, (ov) => addEvents(ov, list));
      } catch (e) {
        write = Promise.reject(e);
      }
      settled.push(
        write
          .then(
            (next) => {
              const c = cache.get(id);
              if (c && !mine.lost) c.overlay = next;
            },
            (e) => {
              if (!mine.lost) warn("activity", e);
            },
          )
          .finally(() => {
            if (pushing.get(id) === mine) pushing.delete(id);
          }),
      );
    }
    return Promise.all(settled);
  }

  // What each live WFC record's status word did since the read before, pushed to the project's activity ring through the same
  // path as task changes (one push per project at a time; core/activity.js says what an event holds). The first read only sets
  // the baseline. Another copy of the mod that reads the same change builds the same event id, and the store drops it.
  let sessionStates = null;
  function observeWfc() {
    let seen;
    try {
      seen = observeSessions(sessionStates, wfc.sessions(), { projects: model.projects, joined: lastSessions, ms: host.now() });
    } catch (e) {
      warn("sessions", e);
      return;
    }
    sessionStates = seen.next;
    if (seen.events.length) pushActivity(seen.events);
  }

  // The first load, in this copy's task: queued behind a run in flight, or started at once inside the caller.
  function startFirstLoad(cx) {
    cx.spawn(async (cx) => {
      await serial((job) => (loaded ? undefined : load(null, job)));
      cx.notify?.();
    });
  }

  // The 15 s poll: stat every repo's candidates, rebuild the projects whose files changed. A window that is not
  // visible does nothing. Two header copies each run a timer; a tick that follows another within half a period is
  // dropped.
  async function tick(job) {
    if (!host.visible()) return;
    const now = host.now();
    if (now - lastTick < POLL_MS / 2) return;
    lastTick = now;
    try {
      await wfc.refresh(); // a crashed claude leaves its record behind with no folder event
    } catch (e) {
      warn("wfc", e);
    }
    if (job?.lost) return;
    if (!loaded) return load(null, job);
    // A lanes refresh with no answer for 20 s reads "Still waiting…" with Retry, but nothing re-renders when it crosses
    // that line: the first tick after says so once, and leaves the lost refresh in place until the tick after that.
    const waiting = lanesWaiting();
    const announce = waiting && !lanesWaitingSeen;
    lanesWaitingSeen = waiting;
    if (announce) bump();
    else if (now - lastLanes >= LANES_MS) {
      lastLanes = now;
      workspace.refreshLanes(); // in the background: its own bound, not this queue's
    }
    const stale = new Set();
    for (const p of registryProjects) {
      const c = cache.get(p.id);
      try {
        // a project that failed is read again whatever the files say: the cause may not have touched them
        const failed = model.projects.some((q) => q.id === p.id && q.source.state === "failed");
        if (!c || failed || (await probeSources(host, p, c.overlay.prefs)) !== c.sources.signature) stale.add(p.id);
      } catch (e) {
        warn("probe", e);
      }
      if (job?.lost) return;
    }
    if (stale.size) await load(stale, job);
  }

  const workspace = {
    get model() {
      return model;
    },
    get rev() {
      return rev;
    },
    get lastError() {
      return lastError;
    },
    store,
    wfc,

    ensureStarted(cx) {
      if (!cx) return;
      if (!wfcStarted) {
        wfcStarted = true;
        wfc.start(() => {
          bump();
          observeWfc();
        }).catch((e) => warn("wfc", e));
      }
      cx.timer.every(POLL_MS, (cx) => {
        serial.unstick();
        if (tickWaiting) return;
        tickWaiting = true;
        try {
          cx.spawn(async (cx) => {
            await serial((job) => {
              tickWaiting = false; // it is running now: one more may wait behind it
              return tick(job);
            });
            cx.notify?.();
          });
        } catch (e) {
          tickWaiting = false;
          throw e;
        }
      });
      if (!loaded) {
        startFirstLoad(cx);
        // The new load is queued before the lost one is given up, so a spawn that throws gives nothing up and the next
        // check tries again. `abandon()` then marks the lost run (its late answer writes nothing) and starts what
        // waits next, inside this callback or in the settle of a run queued before it; host calls settle in both
        // (O-1 diagnostic 5). A run the poll's unstick gave up is already lost and is not the one in flight.
        const check = cx.timer.every(FIRST_LOAD_CHECK_MS, (cx) => {
          if (loaded) {
            check?.cancel?.();
            return;
          }
          const run = inFlight;
          if (!run || run.job?.lost || host.now() - run.heardAt <= firstIdleMs) return;
          startFirstLoad(cx);
          firstIdleMs = Math.min(STUCK_MS, firstIdleMs * 2);
          warn("load", { name: "Lost" });
          if (inFlight === run) inFlight = null;
          serial.abandon();
        });
      }
    },

    // Rebuilds now: one project (its overlay and sources are re-read) or all. Never rejects.
    refresh(projectId) {
      return serial((job) => load(projectId ? new Set([projectId]) : null, job));
    },

    // Runs inside render on Herdr's live data (never polled). The last WFC answer and the last ps answer (terminal
    // ttys, and which record pids are in front of their tty) are used as they stand; when the ps cache is due, one
    // `ps` starts right here, in this call (never from a queued promise job), runs in the background, and copies
    // re-render if its answer changed. adapters/herdr.js keeps one in flight and starts 2 s apart. Same inputs give
    // the same array, so copies can compare by identity.
    sessions() {
      const herdr = readHerdr(host);
      // the source returns live records only; the join accepts a record only when it says so
      const wfcSessions = wfc.sessions().map((s) => ({ ...s, live: true }));
      let ttys = EMPTY_TTYS;
      let fgTtys = EMPTY_TTYS;
      if (wfcSessions.length) {
        const pids = wfcSessions.map((s) => s.pid);
        const cached = cachedTtys(host, herdr.terminals, pids);
        ttys = cached.ttys;
        fgTtys = cached.fgTtys;
        if (cached.stale) {
          terminalTtys(host, herdr.terminals, pids).then(
            (m) => {
              const sig = JSON.stringify([[...m.ttys], [...m.fgTtys]]);
              if (sig !== ttySig) {
                ttySig = sig;
                bump();
              }
            },
            (e) => warn("ttys", e),
          );
        }
      }
      const next = buildSessions({ herdr, wfcSessions, ttys, fgTtys, model, bindings: workspace.bindings() });
      const sig = JSON.stringify(next);
      if (sig !== sessionsSig) {
        sessionsSig = sig;
        lastSessions = next;
      }
      return lastSessions;
    },

    // Every project's store bindings (active and detached), as the last load read them: what sessions() joins on, and
    // what the dock, Link and re-link read.
    bindings() {
      const out = [];
      for (const c of cache.values()) for (const b of c.overlay?.bindings ?? []) out.push(b);
      return out;
    },

    queue() {
      const overlays = {};
      for (const [id, c] of cache) overlays[id] = c.overlay;
      return buildQueue({ projects: model.projects, sessions: workspace.sessions(), overlays, now: host.now() });
    },

    snapshot: (projectId) => cache.get(projectId)?.sources.snapshotJson ?? null,

    // The agent lanes of a project: {lanes, asOfMs, error, waiting, loaded}. `waiting`: a refresh has had no answer for
    // 20 s ("Still waiting…", with Retry = refreshLanes({force: true})).
    lanes: (projectId) => lanesFeed.get(projectId),
    // Reads every project's lanes; the parent session counts as alive when WFC lists it. Never rejects.
    async refreshLanes({ force = false } = {}) {
      try {
        // before the WFC source has started, no one is known to be live: not known, so no lane is called orphaned
        const live = wfcStarted ? new Set(wfc.sessions().map((s) => s.sessionId)) : null;
        const before = lanesSig();
        const wasWaiting = model.projects.some((p) => lanesFeed.get(p.id).waiting);
        await lanesFeed.refresh(model.projects, { liveSessionIds: live, force });
        // copies re-render only when something shows differently (a lane's state, its line, its age in minutes)
        if (wasWaiting || lanesSig() !== before) bump();
      } catch (e) {
        warn("lanes", e);
      }
    },

    // What the Activity feed reads of a project's overlay as the last load or push left it, and how many changes were not
    // recorded because a push was out.
    activityData(projectId) {
      const o = cache.get(projectId)?.overlay;
      if (!o) return { ...EMPTY_ACTIVITY, dropped: dropped.get(projectId) ?? 0 };
      return { activity: o.activity ?? [], decisions: o.decisions ?? [], defers: o.defers ?? [], handoffs: o.handoffs ?? [], dropped: dropped.get(projectId) ?? 0 };
    },
  };
  return workspace;
}

let workspace = null;

// Created on first call, then shared by every copy of the mod.
export function getWorkspace(host) {
  if (!workspace) workspace = createWorkspace(host);
  return workspace;
}

// For tests: forget the singleton.
export function resetWorkspace() {
  workspace = null;
}
