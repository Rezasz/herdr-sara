// SA-10 planted defects (risk class 2: anything that types into a Claude session). Reviewers run this with
// `node scripts/run-plants.mjs test/plants/send.plants.mjs`; implementers never do. Each plant must make the test it
// names fail on its own assertion.
export default [
  {
    id: "send-1 drop the label re-check",
    file: "mods/sara/adapters/send.js",
    find: '  if (!labelsMatch(session.labels, binding)) return refuse("terminal labels no longer match the binding (sara.binding): not sent");\n',
    replace: "",
    test: "test/send.test.mjs",
    name: "send gate: relabelled terminal",
  },
  {
    id: "send-2 add --force",
    file: "mods/sara/adapters/send.js",
    find: 'return host.hc(["send", address, line]);',
    replace: 'return host.hc(["send", "--force", address, line]);',
    test: "test/send.test.mjs",
    name: "send: never --force",
  },
  {
    id: "send-3 let \\n through sanitizeLine",
    file: "mods/sara/core/brief.js",
    find: 'return String(s ?? "").replace(BREAKS, " ").replace(CONTROLS, "");',
    replace: String.raw`return String(s ?? "").replace(/[\t\v\f\r]+/g, " ").replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");`,
    test: "test/send.test.mjs",
    name: "send: title with quotes/$(…)/backticks/newline stays one argument",
  },
  {
    id: "send-4 skip the session_id check",
    file: "mods/sara/adapters/send.js",
    find: '  if ((wfcAtOpen || wfcNow || session.wfc) && (!wfcAtOpen?.sessionId || wfcAtOpen.sessionId !== wfcNow?.sessionId)) return refuse("the Claude session changed since this dialog opened");\n',
    replace: "",
    test: "test/send.test.mjs",
    name: "send gate: session_id changed",
  },
  {
    id: "send-5 skip the not-waiting check",
    file: "mods/sara/adapters/send.js",
    find: '  if (waitsOnOwner(session.waiting) || session.herdrStatus === "blocked" || wfcNow?.state === "waiting") return refuse("the session is waiting on the owner: open the terminal instead");\n',
    replace: "",
    test: "test/send.test.mjs",
    name: "send gate: waiting session",
  },
  {
    // Beyond the plan's five: the re-read from the core immediately before typing (Review Focus 2).
    id: "send-6 drop the fresh label re-check before the send",
    file: "mods/sara/adapters/send.js",
    find: '  if (!labelsMatch(fresh.labels, binding)) return refuse("terminal labels no longer match the binding (sara.binding): not sent");\n',
    replace: "",
    test: "test/send.test.mjs",
    name: "send: relabelled between the gate and the send",
  },
  {
    // Fix round 1 (B1): back to a denylist of the two synthesised WFC kinds; an unknown waiting kind would pass.
    id: "send-7 an unknown WFC waiting kind passes",
    file: "mods/sara/adapters/send.js",
    find: 'wfcNow?.state === "waiting") return refuse(',
    replace: '(wfcNow?.state === "waiting" && ["permission", "asks"].includes(wfcNow.kind))) return refuse(',
    test: "test/send.test.mjs",
    name: "send gate: waiting session",
  },
  {
    // B2: a WFC-joined session called without the dialog's records skips the session_id check.
    id: "send-8 session.wfc dropped from the session_id condition",
    file: "mods/sara/adapters/send.js",
    find: "if ((wfcAtOpen || wfcNow || session.wfc) && ",
    replace: "if ((wfcAtOpen || wfcNow) && ",
    test: "test/send.test.mjs",
    name: "send gate: session_id changed",
  },
  {
    // FU1: after /exit the labelled login shell would take the line as a command.
    id: "send-9 drop the foreground check before the send",
    file: "mods/sara/adapters/send.js",
    find: '  if (!claudeInForeground(fresh.foreground, wfcNow)) return refuse("Claude is not the terminal\'s foreground process: not sent");\n',
    replace: "",
    test: "test/send.test.mjs",
    name: "send: Claude must be in the foreground",
  },
  {
    // FU3: a typed first message reaches claude's argv (`update` → `claude update`).
    id: "send-10 any launch first message accepted",
    file: "mods/sara/adapters/launch.js",
    find: "    checkFirstMessage(firstMessage, briefText);\n",
    replace: "",
    test: "test/launch.test.mjs",
    name: "launch: refuses unsafe argv, first messages and folders",
  },
  {
    // SA-8 fix 1 (B1): with a WFC record, a foreground named claude is accepted although its pid is not the record's,
    // so A's dialog would type into Claude B.
    id: "send-11 name accepted although the WFC pid differs",
    file: "mods/sara/adapters/send.js",
    find: "if (wfcNow) return Number.isInteger(fg.pid) && fg.pid > 0 && fg.pid === wfcNow.pid;",
    replace: "if (wfcNow && Number.isInteger(fg.pid) && fg.pid > 0 && fg.pid === wfcNow.pid) return true;",
    test: "test/send.test.mjs",
    name: "send: Claude must be in the foreground",
  },
  {
    // SA-8 fix 1 (M6): the send gate keeps its own looser label rule (binding.labels ignored) instead of the core one.
    id: "send-12 the send gate keeps its own looser label rule",
    file: "mods/sara/adapters/send.js",
    find: 'import { labelsMatch } from "../core/binding.js";\n',
    replace:
      'const labelsMatch = (l, b) => typeof b?.id === "string" && b.id !== "" && l?.["sara.binding"] === b.id && l?.["sara.project"] === b.projectId && (l?.["sara.task"] ?? null) === (b.taskId ?? null);\n',
    test: "test/sessions.test.mjs",
    name: "sessions: the link rule is the send gate's rule",
  },
];
