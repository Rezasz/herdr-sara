// SA-24 planted defects (risk class 2: typing into a Claude session, and handing file content to Claude). Reviewers run
// this with `node scripts/run-plants.mjs test/plants/handoff.plants.mjs`; implementers never do. Each plant must make
// the test it names fail on its own assertion. handoff-1 and handoff-2 are the plan's two; the rest cover the open-time
// pin, the exact brief path, the fence, the copy command and the cap. R1–R6 are the review's, B1 its clipboard
// finding, and Q5 the cap at the two adapters. The three plants in ops.js (handoff-6, B1, Q5-ops) name tests whose exec
// only records: no shell and no pbcopy run.
export default [
  {
    id: "handoff-1 the draft takes a line above and below the selection",
    file: "mods/sara/core/handoff-draft.js",
    find: '  return lines.slice(from - first, to - first + 1).join("\\n");\n',
    replace: '  return lines.slice(Math.max(0, from - first - 1), to - first + 2).join("\\n");\n',
    test: "test/handoff-draft.test.mjs",
    name: "handoff: only selected lines",
  },
  {
    id: "handoff-2 the sensitive filter is dropped",
    file: "mods/sara/core/handoff-draft.js",
    find: "if (isSensitive(path, project?.sensitive)) {",
    replace: "if (false) {",
    test: "test/handoff-draft.test.mjs",
    name: "handoff: sensitive path excluded",
  },
  {
    id: "handoff-3 Review pins the sessions it sees now instead of those the dialog opened with",
    file: "mods/sara/roles/handoff.js",
    find: "const pin = checkOpened(target, s.opened);",
    replace: "const pin = checkOpened(target, pinSessions(null, s.live));",
    test: "test/handoff-draft.test.mjs",
    name: "handoff: the session is pinned when the dialog opens",
  },
  {
    id: "handoff-4 Confirm names the brief again from its own clock instead of the confirmed path",
    file: "mods/sara/roles/handoff.js",
    find: "written = await writeBriefAt(host, { projectId: r.projectId, path: r.briefPath, text: r.text });",
    replace:
      "written = await writeBriefAt(host, { projectId: r.projectId, path: `${briefsRoot(host)}/${r.projectId}/${briefFileName(r.briefTask, host.now(), r.offsetMin)}`, text: r.text });",
    test: "test/handoff-draft.test.mjs",
    name: "handoff: the brief is written at exactly the path the confirmation shows",
  },
  {
    id: "handoff-5 the fence is always three backticks",
    file: "mods/sara/core/handoff-draft.js",
    find: 'return "`".repeat(Math.max(3, longest + 1));',
    replace: 'return "```";',
    test: "test/handoff-draft.test.mjs",
    name: "handoff: an excerpt cannot break out of its fence",
  },
  {
    id: "handoff-6 the copied text is interpolated into the shell command",
    file: "mods/sara/adapters/ops.js",
    find: "r = await host.exec(\"sh\", [\"-c\", 'printf %s \"$1\" | LANG=en_US.UTF-8 pbcopy', \"_\", text], { timeout: COPY_MS });",
    replace: 'r = await host.exec("sh", ["-c", `printf %s "${text}" | LANG=en_US.UTF-8 pbcopy`], { timeout: COPY_MS });',
    test: "test/handoff-draft.test.mjs",
    name: "handoff: copy argv safe",
  },
  {
    id: "handoff-7 the brief cap is dropped",
    file: "mods/sara/core/handoff-draft.js",
    find: "if (text.length > BRIEF_CAP) return refuse(",
    replace: "if (false) return refuse(",
    test: "test/handoff-draft.test.mjs",
    name: "handoff: over the brief cap is refused with the count beside the bound",
  },
  {
    // Rule 1: the Files button hands on the lines of whichever file the viewer shows, labelled with the selection's path.
    id: "R1",
    file: "mods/sara/roles/files/handoff.js",
    find: 'typeof file.text !== "string" || file.path !== selection.path) {',
    replace: 'typeof file.text !== "string") {',
    test: "test/handoff-draft.test.mjs",
    name: "handoff: the Files button hands on no lines from a file other than the selection's",
  },
  {
    // Rule 2: the Files button ignores the project's own sensitive globs (the defaults still apply).
    id: "R2",
    file: "mods/sara/roles/files/handoff.js",
    find: "!isSensitive(selection.path, project.sensitive);",
    replace: "!isSensitive(selection.path, []);",
    test: "test/handoff-draft.test.mjs",
    name: "handoff: sensitive path excluded",
  },
  {
    // Rule 3: the dialog draws a shortened brief, not the text the file will hold.
    id: "R3",
    file: "mods/sara/roles/handoff.js",
    find: '.children(text.split("\\n").map((line) => div().child(line === "" ? " " : line)));',
    replace: '.children(text.split("\\n").map((line) => div().child(line === "" ? " " : line.slice(0, 12))));',
    test: "test/handoff-draft.test.mjs",
    name: "handoff: the dialog draws exactly the text the brief file holds",
  },
  {
    // Rule 4: `>=` for `>`: a brief of exactly 8,000 characters is refused.
    id: "R4",
    file: "mods/sara/core/handoff-draft.js",
    find: "if (text.length > BRIEF_CAP) return refuse(",
    replace: "if (text.length >= BRIEF_CAP) return refuse(",
    test: "test/handoff-draft.test.mjs",
    name: "handoff: a brief of exactly 8,000 characters passes whole, and 8,001 is refused",
  },
  {
    // Rule 5: the check right before typing compares the open-time Claude session with itself.
    id: "R5",
    file: "mods/sara/roles/handoff.js",
    find: "wfcNow: latest.wfc ?? null, text: written.line });",
    replace: "wfcNow: latest.wfc ? { ...latest.wfc, sessionId: r.wfcAtOpen?.sessionId ?? null } : null, text: written.line });",
    test: "test/handoff-draft.test.mjs",
    name: "handoff: the session is pinned when the dialog opens",
  },
  {
    // Rule 6: a failed store write no longer stops a send.
    id: "R6",
    file: "mods/sara/roles/handoff.js",
    find: "return refuse(`the handoff could not be recorded in Sara's store (${errorName(e)}): nothing was written or sent`);",
    replace: "void e;",
    test: "test/handoff-draft.test.mjs",
    name: "handoff: no excerpt text reaches the store",
  },
  {
    // B1: the empty-text refusal is gone, so a copy with "" reaches exec. The named test's copies run on an exec that
    // only records, and the test fails on its "0 calls" assertion.
    id: "B1",
    file: "mods/sara/adapters/ops.js",
    find: '    if (typeof text !== "string" || text === "") return { ok: false, type: "copy", reason: "nothing to copy" };\n',
    replace: "",
    test: "test/launch-view.test.mjs",
    name: "ops: a refused or unknown op reports instead of throwing",
  },
  {
    // Q5 (fix round 1, ruled by the orchestrator): the 8,000 cap at the brief writer. Killed at a merge of main and
    // sa-24 before the merge.
    id: "Q5-briefs the brief writer refuses exactly 8,000",
    file: "mods/sara/adapters/briefs.js",
    find: "if (text.length > BRIEF_CAP) throw new Error(",
    replace: "if (text.length >= BRIEF_CAP) throw new Error(",
    test: "test/handoff-draft.test.mjs",
    name: "handoff: a brief of exactly 8,000 characters passes whole, and 8,001 is refused",
  },
  {
    // Q5: the same cap at the copy op. `>=` only narrows what reaches exec, and the named test's exec only records.
    id: "Q5-ops the copy op refuses exactly 8,000",
    file: "mods/sara/adapters/ops.js",
    find: 'if (text.length > BRIEF_CAP) return { ok: false, type: "copy"',
    replace: 'if (text.length >= BRIEF_CAP) return { ok: false, type: "copy"',
    test: "test/handoff-draft.test.mjs",
    name: "handoff: a brief of exactly 8,000 characters passes whole, and 8,001 is refused",
  },
];
