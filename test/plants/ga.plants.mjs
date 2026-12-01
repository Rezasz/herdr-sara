// SA-25 plants: one apply → test → revert each, run by the reviewer (never by the implementer). Each names the test that must
// catch it. The first six are the ones the brief requires; the rest are one per item, and one for each test that passed on
// its first run (the 500-row timing and the licence notice). Fix round 1 adds the reviewer's R3 and R4 (R4 replaces
// A3-slow) and one `fix1-` plant per finding it fixed (B2 twice, M1, M2). Fix round 2 adds one `fix2-` plant each for
// its Q1 and Q4.
export default [
  // ---- required ----
  {
    id: "B1",
    file: "mods/sara/core/store-schema.js",
    find: ".filter(({ r }) => counted(r) && !open(r))",
    replace: ".filter(({ r }) => counted(r))",
    test: "test/ga.test.mjs",
    name: "ga: overlay caps drop the oldest closed record, never an open one",
  },
  {
    id: "B2",
    file: "mods/sara/adapters/store.js",
    find: "if (budget) ({ next, out } = fitBudget(next, out));",
    replace: "if (false) ({ next, out } = fitBudget(next, out));",
    test: "test/ga.test.mjs",
    name: "ga: byte budget keeps every array full of its largest records under 768 KiB",
  },
  {
    // a link named like a brief is listed and pruned (and the file it points at is not what is removed)
    id: "A4-link",
    file: "mods/sara/adapters/brief-prune.js",
    find: '"-maxdepth", "1", "-type", "f", "-links", "1"',
    replace: '"-maxdepth", "1"',
    test: "test/ga.test.mjs",
    name: "ga: brief pruning keeps 200",
  },
  {
    // a file that is not a brief (notes.txt) counts as the oldest brief and goes
    id: "A4-notes",
    file: "mods/sara/adapters/brief-prune.js",
    find: "if (stamp !== null) briefs.push({ name, stamp });",
    replace: 'briefs.push({ name, stamp: stamp ?? "0" });',
    test: "test/ga.test.mjs",
    name: "ga: brief pruning keeps 200",
  },
  {
    id: "C1",
    file: "mods/sara/adapters/workspace.js",
    find: "if (tickWaiting) return;",
    replace: "// no bound on the ticks that wait",
    test: "test/ga.test.mjs",
    name: "ga: ten ticks behind a held load start at most one more run",
  },
  {
    id: "C2",
    file: "mods/sara/adapters/wfc.js",
    find: "if (looping && watchSince !== null && host.now() - watchSince > REARM_MS) rearm();",
    replace: "if (false) rearm();",
    test: "test/ga.test.mjs",
    name: "ga: the WFC watch is re-armed after 60 s",
  },
  {
    // the event copies the whole record: a `message` or `action` field would come with it
    id: "F-message",
    file: "mods/sara/core/activity.js",
    find: '      source: "wfc",\n    });',
    replace: '      source: "wfc",\n      ...s,\n    });',
    test: "test/activity.test.mjs",
    name: "activity: no WFC message or action in a session observation",
  },

  // ---- A ----
  {
    id: "A1-carry",
    file: "mods/sara/core/carry.js",
    find: "if (!old?.live) return r;",
    replace: "return r;",
    test: "test/ga.test.mjs",
    name: "ga: offline source keeps last model with state offline",
  },
  {
    // a failed project is not read again on the tick, so it never clears
    id: "A2-retry",
    file: "mods/sara/adapters/workspace.js",
    find: 'const failed = model.projects.some((q) => q.id === p.id && q.source.state === "failed");',
    replace: "const failed = false;",
    test: "test/ga.test.mjs",
    name: "ga: refresh failed state",
  },
  {
    // a stat that cannot run reads as "no HANDOFF anywhere"
    id: "A2-stat",
    file: "mods/sara/adapters/sources.js",
    find: "if (!stats.size && probe.failed) return",
    replace: "if (false) return",
    test: "test/ga.test.mjs",
    name: "ga: refresh failed state",
  },
  {
    // passed on its first run: 60 ms of real work in the WBS builder (the reviewer's R4; it replaces A3-slow, which survived)
    id: "R4-a3-slow-60ms",
    file: "mods/sara/core/tree.js",
    find: '  const needle = String(filter ?? "").trim().toLowerCase();\n  const waitingTasks = new Set();',
    replace: '  { const t0 = Date.now(); while (Date.now() - t0 < 60) {} }\n  const needle = String(filter ?? "").trim().toLowerCase();\n  const waitingTasks = new Set();',
    test: "test/ga.test.mjs",
    name: "ga: 500 rows wbs + gantt build < 50 ms",
  },
  // ---- A4 ----
  {
    id: "A4-keep",
    file: "mods/sara/adapters/brief-prune.js",
    find: "export const KEEP_BRIEFS = 200;",
    replace: "export const KEEP_BRIEFS = 2000;",
    test: "test/ga.test.mjs",
    name: "ga: brief pruning keeps 200",
  },
  {
    id: "A4-batch",
    file: "mods/sara/adapters/brief-prune.js",
    find: "export const RM_BATCH = 50;",
    replace: "export const RM_BATCH = 500;",
    test: "test/ga.test.mjs",
    name: "ga: brief pruning removes in batches of at most 50, each path exact",
  },
  {
    // sorted by name instead of by the timestamp in it
    id: "A4-name-order",
    file: "mods/sara/adapters/brief-prune.js",
    find: "briefs.sort((a, b) => (a.stamp < b.stamp ? 1",
    replace: "briefs.sort((a, b) => (a.name < b.name ? 1",
    test: "test/ga.test.mjs",
    name: "ga: brief pruning keeps 200",
  },
  {
    id: "A4-wiring",
    file: "mods/sara/adapters/launch.js",
    find: "      pruneBriefs(host, project.id);",
    replace: "      // pruneBriefs(host, project.id);",
    test: "test/ga.test.mjs",
    name: "ga: launch prunes after writing a brief, and a prune that fails or never answers does not touch the launch",
  },
  {
    // the launch waits for the prune
    id: "A4-await",
    file: "mods/sara/adapters/launch.js",
    find: "      pruneBriefs(host, project.id);",
    replace: "      await pruneBriefs(host, project.id);",
    test: "test/ga.test.mjs",
    name: "ga: launch prunes after writing a brief, and a prune that fails or never answers does not touch the launch",
  },
  // ---- B ----
  {
    id: "B2-refuse",
    file: "mods/sara/adapters/store.js",
    find: 'if (size > BUDGET) throw Object.assign(new Error("store-full"), { name: "StoreFull" });',
    replace: "if (false) throw new Error();",
    test: "test/ga.test.mjs",
    name: "ga: an overlay of open records over the budget is refused and the file is unchanged",
  },
  {
    id: "B2-order",
    file: "mods/sara/adapters/store.js",
    find: "return [...activity, ...rest];",
    replace: "return [...rest, ...activity];",
    test: "test/ga.test.mjs",
    name: "ga: byte budget drops activity before any decision, and only when over 768 KiB",
  },
  {
    // the byte budget drops an open (pending) handoff (the reviewer's R3, which survived before fix round 1)
    id: "R3-budget-drops-pending-handoff",
    file: "mods/sara/adapters/store.js",
    find: 'take("handoffs", pending)',
    replace: 'take("handoffs", () => false)',
    test: "test/ga.test.mjs",
    name: "ga: an overlay of open records over the budget is refused and the file is unchanged",
  },
  {
    // an active binding is counted against the cap of detached ones
    id: "B1-active",
    file: "mods/sara/core/store-schema.js",
    find: "{ counted: detached, ms:",
    replace: "{ ms:",
    test: "test/ga.test.mjs",
    name: "ga: overlay caps drop the oldest closed record, never an open one",
  },
  // ---- C ----
  {
    id: "C3-epoch",
    file: "mods/sara/adapters/wfc.js",
    find: "if (mine !== epoch) return { ok: true, changed: false };",
    replace: "",
    test: "test/ga.test.mjs",
    name: "wfc: a read in flight when stop is called changes nothing",
  },
  // ---- D ----
  {
    id: "D-m4",
    file: "mods/sara/adapters/sources.js",
    find: "if (newerUnreadable) return failed(newerUnreadable.error);",
    replace: "",
    test: "test/ga.test.mjs",
    name: "ga: an unreadable freshest HANDOFF is failed with its reason, never an older file shown as live",
  },
  {
    id: "D-m8",
    file: "mods/sara/adapters/sources.js",
    find: 'if (!top) return failed("not-repo-top");',
    replace: "",
    test: "test/ga.test.mjs",
    name: "ga: a root that is not the top of its checkout is failed with not-repo-top",
  },
  {
    id: "D-m9-model",
    file: "mods/sara/core/model.js",
    find: "root: r.machine ? r.root : expandHome(r.root, home),",
    replace: "root: expandHome(r.root, home),",
    test: "test/ga.test.mjs",
    name: "ga: a remote machine's ~ path is bad-root and never expanded with this Mac's home",
  },
  {
    id: "D-m9-survey",
    file: "mods/sara/adapters/sources.js",
    find: 'if (remoteTilde(repo)) return { state: "bad-root", checkouts: [], stats: new Map() };',
    replace: "",
    test: "test/ga.test.mjs",
    name: "ga: a remote machine's ~ path is bad-root and never expanded with this Mac's home",
  },
  {
    id: "D-m10",
    file: "mods/sara/adapters/sources.js",
    find: "if (checkouts.some((c) => BAD_PATH.test(c.path)))",
    replace: "if (false)",
    test: "test/ga.test.mjs",
    name: "ga: a checkout path with a newline is bad-path, not missing",
  },
  {
    id: "D-m11",
    file: "mods/sara/adapters/sources.js",
    find: "!SNAPSHOT_NAME.test(file) || ",
    replace: "",
    test: "test/sources.test.mjs",
    name: "sources: loadProjectSources expands ~, loads the snapshot and keeps plans empty",
  },
  {
    id: "D-m12",
    file: "mods/sara/adapters/workspace.js",
    find: "if (now - lastTick < POLL_MS / 2) return;",
    replace: "if (false) return;",
    test: "test/sources.test.mjs",
    name: "workspace: the poll rebuilds only when a HANDOFF changed, and only while visible",
  },
  // ---- E, F, G ----
  {
    id: "E-rows",
    file: "mods/sara/core/needs.js",
    find: "if (!s.taskKey && !s.address && s.wfc && rows.has(key)) {",
    replace: "if (false) {",
    test: "test/needs.test.mjs",
    name: "needs: two unjoined records sharing a session_id stay two rows",
  },
  {
    // the first read reports every status as a change from nothing
    id: "F-first-read",
    file: "mods/sara/core/activity.js",
    find: "    if (prev === null || prev === undefined || !prev.has(key)) continue;\n    const from = prev.get(key);",
    replace: '    if (prev && !prev.has(key)) continue;\n    const from = prev ? prev.get(key) : "none";',
    test: "test/activity.test.mjs",
    name: "activity: session status observations",
  },
  {
    // an id that holds the observation time: two copies of the mod no longer agree on it
    id: "F-id",
    file: "mods/sara/core/activity.js",
    find: "finite(s.updated) ? s.updated : finite(s.since) ? s.since : ms}`",
    replace: "ms}`",
    test: "test/activity.test.mjs",
    name: "activity: session status observations",
  },
  {
    // the workspace never pushes what it saw
    id: "F-push",
    file: "mods/sara/adapters/workspace.js",
    find: "if (seen.events.length) pushActivity(seen.events);",
    replace: "",
    test: "test/activity.test.mjs",
    name: "activity: the workspace records a session's status change once, after the first read",
  },
  {
    // passed on its first run: the installer treats the notice as litter and never copies it
    id: "G-licence",
    file: "scripts/install.mjs",
    find: 'return l.startsWith(".") || l === "jsconfig.json" || l.endsWith(".d.ts");',
    replace: 'return l.startsWith(".") || l === "jsconfig.json" || l.endsWith(".d.ts") || l.startsWith("license");',
    test: "test/ga.test.mjs",
    name: "ga: licence notices ship",
  },

  // ---- fix round 1 ----
  {
    // review B2: a failed repo's carried HANDOFF is `live` again (the pre-fix expression), so the write-back gate takes it
    id: "fix1-B2-live",
    file: "mods/sara/core/model.js",
    find: 'live: state === "live" ? read : null,',
    replace: "live: read,",
    test: "test/ga.test.mjs",
    name: "ga: a failed project's carried handoff is not a write-back target",
  },
  {
    // review B2: a display reader reads only `live`, so the Overview's "HANDOFF from …" is gone for an offline project
    id: "fix1-B2-display",
    file: "mods/sara/core/tree.js",
    find: "live: repo.lastGood ?? repo.live, index",
    replace: "live: repo.live, index",
    test: "test/ga.test.mjs",
    name: "ga: an offline project's carried handoff is shown but not writable",
  },
  {
    // review M1: the `${dir}/` check removed: a line from a name with a line break is skipped and the rest is pruned
    id: "fix1-M1-odd-name",
    file: "mods/sara/adapters/brief-prune.js",
    find: 'if (!line.startsWith(prefix)) return fail(result(false, 0, 0, "odd-name"));',
    replace: "if (!line.startsWith(prefix)) continue;",
    test: "test/ga.test.mjs",
    name: "ga: brief pruning removes nothing when a name holds a line break",
  },
  {
    // review M2: the observation id built from `since` again
    id: "fix1-M2-id-since",
    file: "mods/sara/core/activity.js",
    find: "finite(s.updated) ? s.updated : finite(s.since) ? s.since : ms}`",
    replace: "finite(s.since) ? s.since : ms}`",
    test: "test/activity.test.mjs",
    name: "activity: each status change of one session is stored once",
  },

  // ---- fix round 2 ----
  {
    // Q1: the worktree guard reads only `live`, so a failed repo's carried checkout reads "merged, removable" again
    id: "fix2-Q1-carried-checkout",
    file: "mods/sara/core/gitview.js",
    find: ".map((r) => (r?.lastGood ?? r?.live)?.checkout)",
    replace: ".map((r) => r?.live?.checkout)",
    test: "test/gitview.test.mjs",
    name: "gitview: a failed repo's carried checkout is never removable",
  },
  {
    // Q4: the WFC signature holds `updated` again, so every WFC write reports a change
    id: "fix2-Q4-sign-updated",
    file: "mods/sara/adapters/wfc.js",
    find: 'const next = JSON.stringify(live, (k, v) => (k === "updated" ? undefined : v));',
    replace: "const next = JSON.stringify(live);",
    test: "test/wfc.test.mjs",
    name: "wfc: a write that moves only updated is not a change",
  },
];
