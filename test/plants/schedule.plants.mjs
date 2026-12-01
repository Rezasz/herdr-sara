// SA-16 plants: one apply → test → revert each, run by the reviewer (never by the implementer).
export default [
  {
    id: "P1",
    file: "mods/sara/core/schedule-form.js",
    find: "else if (d !== taskId && wouldCycle(g, d, taskId))",
    replace: "else if (false)",
    test: "test/schedule-form.test.mjs",
    name: "schedule: cycle rejected",
  },
  {
    id: "P2",
    file: "mods/sara/core/schedule-form.js",
    find: "when.plannedFinish < when.plannedStart)",
    replace: "when.plannedFinish <= when.plannedStart)",
    test: "test/schedule-form.test.mjs",
    name: "schedule: finish before start",
  },
  {
    // the model reads the first constraint of a task, so a save must leave no older entry in front of the new one
    id: "P3",
    file: "mods/sara/core/schedule-form.js",
    find: "out.constraints = old.constraints.filter((c) => entryId(c) !== taskId);",
    replace: "out.constraints = old.constraints;",
    test: "test/schedule-form.test.mjs",
    name: "schedule: applies to overlay",
  },
  // ---- fix round 1 (SA-16 review M1-M7): the reviewer's R3, retargeted at the role test that now exercises it, and one plant each
  {
    // the form must refresh the workspace after a save (plan: SA-6 review m6); the reviewer's R3 survived the first round
    id: "R3",
    file: "mods/sara/roles/schedule.js",
    find: "await ws.refresh(project.id);",
    replace: "void 0;",
    test: "test/schedule-view.test.mjs",
    name: "schedule form: a save writes once, refreshes the workspace, posts a toast and closes",
  },
  {
    // M1: planned dates are the project's own and own keys only; an inherited entry must read as none
    id: "F1",
    file: "mods/sara/core/model.js",
    find: "!Object.hasOwn(planned, id)",
    replace: "!(id in planned)",
    test: "test/model.test.mjs",
    name: "model: a task's planned dates come from its own project's overlay",
  },
  {
    // M1/M9: the form shows the task's planned dates from the first render
    id: "F2",
    file: "mods/sara/core/schedule-form.js",
    find: "plannedStart: at(task?.planned?.start),",
    replace: "plannedStart: at(task?.planned?.finish),",
    test: "test/schedule-view.test.mjs",
    name: "schedule form: the planned dates are in the form at init, from the model",
  },
  {
    // M2: an overlay field of the wrong type is refused, not coerced or crashed on
    id: "F3",
    file: "mods/sara/core/schedule-form.js",
    find: "if (!isRight(v)) throw Object.assign(",
    replace: "if (false) throw Object.assign(",
    test: "test/schedule-form.test.mjs",
    name: "schedule: an overlay field of the wrong type is refused, not rebuilt",
  },
  {
    // M3: a touched dependency field is written, even when it reads as the plan's own ids
    id: "F4",
    file: "mods/sara/roles/schedule.js",
    find: "else if (s.depsTouched) form.deps = value(\"deps\");",
    replace: "else if (false) form.deps = value(\"deps\");",
    test: "test/schedule-view.test.mjs",
    name: "schedule form: dependencies are written when the field was touched, and the plan can be taken back",
  },
  {
    // M4: a list of thousands of links draws at most 50 rows
    id: "F5",
    file: "mods/sara/roles/inspector/deps.js",
    find: "preds.slice(0, MAX_ROWS).map(",
    replace: "preds.map(",
    test: "test/schedule-view.test.mjs",
    name: "inspector view: dependency rows are bounded and their ids cannot collide",
  },
  {
    // M5: the year is the one typed, not the UTC year after the offset
    id: "F6",
    file: "mods/sara/core/schedule-form.js",
    find: "year = Number(text.replace(/[*`]/g, \"\").trim().slice(0, 4));",
    replace: "year = new Date(ms ?? 0).getUTCFullYear();",
    test: "test/schedule-form.test.mjs",
    name: "schedule: the typed year is checked, whatever the offset",
  },
];
