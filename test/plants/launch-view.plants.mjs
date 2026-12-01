// SA-11 plants: one apply → test → revert each, run by the reviewer (never by the implementer). L1–L4 are the
// implementer's; RV1–RV3 the reviewer's from the first review (kept, finds updated); F1–F14 the fix round's.
export default [
  {
    // a live session that runs the same account warns, and one that runs another does not
    id: "L1",
    file: "mods/sara/core/launch-view.js",
    find: "ours !== null && d.account !== null && d.account !== ours);",
    replace: "ours !== null && d.account !== null && d.account === ours);",
    test: "test/launch-view.test.mjs",
    name: "launch view: account differs warning",
  },
  {
    // Resume starts in the first repo's live worktree instead of its main checkout
    id: "L2",
    file: "mods/sara/core/launch-view.js",
    find: "  const root = str(arr(project?.repos)[0]?.root);\n  return root ? noSlash(root) : null;",
    replace: "  const root = str(arr(project?.repos)[0]?.live?.checkout ?? arr(project?.repos)[0]?.root);\n  return root ? noSlash(root) : null;",
    test: "test/launch-view.test.mjs",
    name: "launch view: resume folder",
  },
  {
    // a clash on the brief name is reported as a plain failure, with no "try again"
    id: "L3",
    file: "mods/sara/core/launch-view.js",
    find: "if (!str(result.briefPath) && COLLISION.test(String(result.reason ?? \"\"))) {",
    replace: "if (false) {",
    test: "test/launch-view.test.mjs",
    name: "launch dialog: two Starts on one brief name say try again and overwrite nothing",
  },
  {
    // Resume writes a brief and types its pointer line instead of `continue`
    id: "L4",
    file: "mods/sara/roles/launch.js",
    find: "firstMessage: \"continue\", machine: v.machine };",
    replace: "briefText: \"# resume\\n\", machine: v.machine };",
    test: "test/launch-view.test.mjs",
    name: "launch dialog: Resume types `continue` with no brief, in the workspace folder",
  },
  {
    // a second Start/Resume press while the first launch runs is no longer ignored (a double click launches twice)
    id: "RV1",
    file: "mods/sara/roles/launch.js",
    find: "if (s.busy || s.mode === \"link\" || !s.project) return;",
    replace: "if (s.mode === \"link\" || !s.project) return;",
    test: "test/launch-view.test.mjs",
    name: "launch dialog: Resume types `continue` with no brief, in the workspace folder",
  },
  {
    // a second Confirm press while the link runs labels the terminal again
    id: "RV2",
    file: "mods/sara/roles/confirm.js",
    find: "if (s.busy || s.result?.ok || !s.op) return;",
    replace: "if (s.result?.ok || !s.op) return;",
    test: "test/launch-view.test.mjs",
    name: "confirm dialog: the op runs only on Confirm, and the result is shown",
  },
  {
    // a folder on another machine counts as a local project folder for the dock's cwd fallback
    id: "RV3",
    file: "mods/sara/core/launch-view.js",
    find: "if (p && !machine && !out.includes(noSlash(p))) out.push(noSlash(p));",
    replace: "if (p && !out.includes(noSlash(p))) out.push(noSlash(p));",
    test: "test/launch-view.test.mjs",
    name: "launch view: resume folder",
  },
  {
    // Cancel stays live while a launch runs (M1)
    id: "F1",
    file: "mods/sara/roles/launch.js",
    find: "label: done ? \"Close\" : \"Cancel\", disabled: s.busy,",
    replace: "label: done ? \"Close\" : \"Cancel\", disabled: false,",
    test: "test/launch-view.test.mjs",
    name: "launch dialog: while Start or Resume runs, Cancel is disabled, the button says what runs, and Escape is not let through",
  },
  {
    // Cancel stays live while a Confirm runs (M1)
    id: "F2",
    file: "mods/sara/roles/confirm.js",
    find: "label: \"Cancel\", disabled: s.busy,",
    replace: "label: \"Cancel\", disabled: false,",
    test: "test/launch-view.test.mjs",
    name: "confirm dialog: while the op runs, Cancel is disabled, the button says Linking…, and Escape is not let through",
  },
  {
    // Escape travels on while busy (M1)
    id: "F3",
    file: "mods/sara/roles/confirm.js",
    find: "if (view.s.busy && (event?.key === \"escape\" || event?.keystroke === \"escape\")) cx?.stop_propagation?.();",
    replace: "if (false) cx?.stop_propagation?.();",
    test: "test/launch-view.test.mjs",
    name: "launch dialog: while Start or Resume runs, Cancel is disabled, the button says what runs, and Escape is not let through",
  },
  {
    // Start no longer waits for the account read (M2)
    id: "F4",
    file: "mods/sara/roles/launch.js",
    find: "disabled: !v.canStart || s.busy || !s.accountDone,",
    replace: "disabled: !v.canStart || s.busy,",
    test: "test/launch-view.test.mjs",
    name: "launch dialog: Start is disabled until the account read settles; an unknown account is said so and Start is enabled",
  },
  {
    // a rejected account read never settles, so Start stays disabled for good (M2)
    id: "F5",
    file: "mods/sara/roles/launch.js",
    find: "        s.account = null;\n        s.accountDone = true;\n",
    replace: "        s.account = null;\n",
    test: "test/launch-view.test.mjs",
    name: "launch dialog: Start is disabled until the account read settles; an unknown account is said so and Start is enabled",
  },
  {
    // the Inspector does not look for the project's session when no task is selected (M3)
    id: "F6",
    file: "mods/sara/roles/inspector/session.js",
    find: "mine = t.session ? [t.session] : [];",
    replace: "mine = [];",
    test: "test/launch-view.test.mjs",
    name: "inspector sessions: a project with no task lists its bound session, and its inferred one, and Open live work is enabled",
  },
  {
    // re-link offers scan every terminal for every binding again, normalising each cwd in the inner loop (M5)
    id: "F7",
    file: "mods/sara/core/launch-view.js",
    find: "    const g = groups.get(k);\n    if (!g) continue;",
    replace: "    const g = [...groups.values()].flat().filter((s) => key(s.machine ?? null, normalizePath(s.cwd)) === k);\n    if (!g.length) continue;",
    test: "test/launch-view.test.mjs",
    name: "launch view: re-link offers at 2,000 detached bindings and 2,000 terminals take under 100 ms",
  },
  {
    // the Inspector shows every detached binding (M5)
    id: "F8",
    file: "mods/sara/core/launch-view.js",
    find: "export const CAPS = { detached: 5,",
    replace: "export const CAPS = { detached: 500,",
    test: "test/launch-view.test.mjs",
    name: "inspector sessions: the newest 5 detached bindings and 5 re-link offers show, with their counts",
  },
  {
    // the Link dialog lists every terminal (M5)
    id: "F9",
    file: "mods/sara/core/launch-view.js",
    find: "candidates: 50 };",
    replace: "candidates: 5000 };",
    test: "test/launch-view.test.mjs",
    name: "launch dialog (Link): at most 50 terminals and 5 re-link offers list, with their counts",
  },
  {
    // a terminal's where label reaches the confirmation as it came (M6)
    id: "F10",
    file: "mods/sara/core/launch-view.js",
    find: "const whereOf = (s) => safeText(str(s.labels?.where) ?? str(s.programName) ?? str(s.app) ?? \"terminal\") || \"terminal\";",
    replace: "const whereOf = (s) => str(s.labels?.where) ?? str(s.programName) ?? str(s.app) ?? \"terminal\";",
    test: "test/launch-view.test.mjs",
    name: "launch view: a terminal's where label, folder and address cannot spoof the confirmation",
  },
  {
    // the bidi marks sanitizeLine misses (U+200E, U+200F, U+061C) are kept (M6)
    id: "F11",
    file: "mods/sara/core/launch-view.js",
    find: "const t = sanitizeLine(x).replace(BIDI_MARKS, \"\").trim();",
    replace: "const t = sanitizeLine(x).trim();",
    test: "test/launch-view.test.mjs",
    name: "launch view: a terminal's where label, folder and address cannot spoof the confirmation",
  },
  {
    // an unnormalised folder is no longer blocked early (M7)
    id: "F12",
    file: "mods/sara/core/launch-view.js",
    find: "else if (normalizePath(folder) !== folder) blocker =",
    replace: "else if (false) blocker =",
    test: "test/launch-view.test.mjs",
    name: "launch view: a folder that is not an absolute, normalised path blocks Start and Resume",
  },
  {
    // a binding in another project is worded as a detach again (N1)
    id: "F13",
    file: "mods/sara/core/launch-view.js",
    find: "const elsewhere = replaced && replaced.projectId !== project?.id;",
    replace: "const elsewhere = false;",
    test: "test/launch-view.test.mjs",
    name: "launch view: link confirmation names the terminal, the labels and the binding it replaces",
  },
  {
    // the Start dialog shows a paraphrase of the first message (N2)
    id: "F14",
    file: "mods/sara/roles/launch.js",
    find: "field(c, \"First message\", v.firstMessage)",
    replace: "field(c, \"First message\", resume ? \"continue\" : \"one line pointing to the brief file below\")",
    test: "test/launch-view.test.mjs",
    name: "launch dialog: Start shows the first message literally, Resume shows continue",
  },
];
