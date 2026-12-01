// SA-8 planted defects (reviewer-only: node scripts/run-plants.mjs test/plants/sessions.plants.mjs). Each `find`
// occurs exactly once in `file`; with `replace` applied, the test called `name` must fail on its own assertion.
const SESSIONS = "mods/sara/core/sessions.js";
const BINDING = "mods/sara/core/binding.js";
const NEEDS = "mods/sara/core/needs.js";
const HERDR = "mods/sara/adapters/herdr.js";
const TEST = "test/sessions.test.mjs";

export default [
  // the four the plan names
  {
    id: "tty-join-on-shared-tty",
    file: SESSIONS,
    find: 'if (ttyHits.length === 1) claim(ttyHits[0], "tty", rec);',
    replace: 'if (ttyHits.length >= 1) claim(ttyHits[0], "tty", rec);',
    test: TEST,
    name: "sessions: ambiguous tty no join",
  },
  {
    id: "accept-dead-record",
    file: SESSIONS,
    find: "if (!rec || rec.live !== true) continue;",
    replace: "if (!rec) continue;",
    test: TEST,
    name: "sessions: dead wfc record never joins",
  },
  {
    id: "prefix-not-whole-segment",
    file: SESSIONS,
    find: "if (path !== root && !path.startsWith(`${root}/`)) continue;",
    replace: "if (!path.startsWith(root)) continue;",
    test: TEST,
    name: "sessions: longest prefix wins",
  },
  {
    // fix 1 (M6): the label rule moved to core/binding.js
    id: "keep-binding-after-relabel",
    file: BINDING,
    find: 'if (l["sara.binding"] !== binding.id || l["sara.project"] !== binding.projectId) return false;',
    replace: "return true;",
    test: TEST,
    name: "sessions: relabelled terminal loses binding",
  },
  // extras (security judgement)
  {
    id: "pid-tie-falls-back-to-tty",
    file: SESSIONS,
    find: "if (pidHits.length > 1) continue;",
    replace: "",
    test: TEST,
    name: "sessions: two records claim one terminal",
  },
  {
    id: "tty-claim-cancels-pid-join",
    file: SESSIONS,
    find: "if (c.pid.length === 1) out.set(address, c.pid[0]);",
    replace: "if (c.pid.length === 1 && c.tty.length === 0) out.set(address, c.pid[0]);",
    test: TEST,
    name: "sessions: pid beats tty",
  },
  {
    id: "remote-terminal-joins",
    file: SESSIONS,
    find: 'machineOf(t.address) === null && t.state === "live"',
    replace: 't.state === "live"',
    test: TEST,
    name: "sessions: only live local terminals join",
  },
  {
    id: "whole-wfc-record-on-session",
    file: SESSIONS,
    find: "wfc: rec ? wfcView(rec) : null,",
    replace: "wfc: rec ? { ...rec } : null,",
    test: TEST,
    name: "sessions: wfc text never reaches a session",
  },
  {
    id: "glance-clears-wait",
    file: SESSIONS,
    find: "s.waiting = rec ? waitingKind(rec) :",
    replace: 's.waiting = rec && s.herdrStatus !== "idle" ? waitingKind(rec) :',
    test: TEST,
    name: "needs: glance keeps row through the workspace",
  },
  // fix round 1 (review B1-B3, M1-M4)
  {
    // B1: a suspended Claude A joins the terminal where Claude B is in front
    id: "B1-tty-join-ignores-foreground",
    file: SESSIONS,
    find: "const inFront = tty !== null && fgTtys instanceof Map && normalizeTty(fgTtys.get(rec.pid)) === tty;",
    replace: "const inFront = tty !== null;",
    test: TEST,
    name: "sessions: tty fallback needs claude in the foreground",
  },
  {
    // B1: ps's stat is read but "+" is not required, so a stopped process (T) counts as in front
    id: "B1-stat-plus-ignored",
    file: HERDR,
    find: 'm[3] !== undefined && m[3].includes("+")',
    replace: "m[3] !== undefined",
    test: TEST,
    name: "sessions: tty fallback needs claude in the foreground",
  },
  {
    // B2: unjoined rows keyed by session id again, so two records sharing one collapse into one row
    // (re-aimed after SA-25 added the `#n` suffix for a repeated key: the plant drops that too, or the second record
    // would keep its own row as `#2` and the defect would be masked)
    id: "B2-queue-key-by-session-id",
    file: NEEDS,
    find:
      "let key = s.taskKey ?? (s.address ? `session:${s.address}` : s.wfc ? `session:wfc:${s.wfc.sessionId}:${s.wfc.pid}` : `session:#${rows.size}`);\n" +
      "    if (!s.taskKey && !s.address && s.wfc && rows.has(key)) {\n" +
      "      let n = 2;\n" +
      "      while (rows.has(`${key}#${n}`)) n++;\n" +
      "      key = `${key}#${n}`;\n" +
      "    }\n",
    replace: "const key = s.taskKey ?? `session:${s.address ?? s.wfc?.sessionId ?? rows.size}`;\n",
    test: TEST,
    name: "sessions: shared session id stays two sessions",
  },
  {
    // B3: a second ps starts while one is in flight (the reviewer's R12, on the new code)
    id: "B3-second-ps-while-one-in-flight",
    file: HERDR,
    find: "if (c.pending && now - c.pending.startedAt <= PS_STUCK_MS) return false;",
    replace: "",
    test: TEST,
    name: "herdr: one ps in flight",
  },
  {
    id: "B3-no-gap-between-starts",
    file: HERDR,
    find: "return now - c.startedAt >= PS_GAP_MS;",
    replace: "return true;",
    test: TEST,
    name: "herdr: one ps in flight",
  },
  {
    // a lost host call would stop every later refresh
    id: "B3-stuck-ps-never-abandoned",
    file: HERDR,
    find: "now - c.pending.startedAt <= PS_STUCK_MS",
    replace: "true",
    test: TEST,
    name: "herdr: one ps in flight",
  },
  {
    id: "B3-abandoned-answer-taken",
    file: HERDR,
    find: "if (c.pending !== token) return;",
    replace: "",
    test: TEST,
    name: "herdr: one ps in flight",
  },
  {
    // M1 (the reviewer's R1): a duplicate address in terminals() takes part in the join
    id: "R1-dup-address-joins",
    file: SESSIONS,
    find: "count.get(t.address) === 1 && ",
    replace: "",
    test: TEST,
    name: "sessions: only live local terminals join",
  },
  {
    // M2 (R9): a folder on another machine claims a session on this Mac
    id: "R9-machine-filter-dropped",
    file: SESSIONS,
    find: "if (machine !== undefined && f.machine !== (machine ?? null)) continue;",
    replace: "",
    test: TEST,
    name: "sessions: other sessions",
  },
  {
    // M3 (R11, on the new psPid): a pid past 99999 reaches ps and empties its answer
    id: "R11-ps-pid-upper-bound-dropped",
    file: HERDR,
    find: "pid >= 1 && pid <= 99999",
    replace: "pid >= 1",
    test: TEST,
    name: "herdr: tty cache refreshes when the terminal set changes",
  },
  {
    // M4 (R24, now in core/binding.js): labels the binding recorded are not checked
    id: "R24-binding-extra-labels-ignored",
    file: BINDING,
    find: "return Object.entries(want).every(([k, v]) => l[k] === v);",
    replace: "return true;",
    test: TEST,
    name: "sessions: relabelled terminal loses binding",
  },
];
