// SA-15 plants: one apply → test → revert each, run by the reviewer. Each named test must fail on its own assertion.
// P1-P3 are the first implementer's; R1-R3 are the review's, moved here; F1-F6 are the fix round's; S1-S3 are SA-26's; V1 and W1-W3 are SA-26's fix round 1.
const MODEL = "mods/sara/core/gantt-model.js";
const ROLE = "mods/sara/roles/gantt.js";
const MODEL_TEST = "test/gantt-model.test.mjs";
const VIEW_TEST = "test/gantt-view.test.mjs";

export default [
  {
    id: "P1",
    file: MODEL,
    find: 'if (s !== null && (t.delivery === "in_progress" || t.delivery === "in_review")) {',
    replace: 'if (s !== null && t.delivery === "in_progress") {',
    test: MODEL_TEST,
    name: "gantt: running task open end",
  },
  {
    id: "P2",
    file: MODEL,
    find: "const earliest = new Map(src.constraints.map((c) => [c.taskId, time(c.earliestStart)]));",
    replace: "const earliest = new Map();",
    test: MODEL_TEST,
    name: 'gantt: MD-12 marker "8 Dec or later" and no bar',
  },
  {
    id: "P3",
    file: MODEL,
    find: "  const { started: s, finished: f } = t;\n",
    replace: "  const { started: s, finished: f } = t;\n  if (s === null && f !== null) return { startMs: f, endMs: f, open: false, reversed: false };\n",
    test: MODEL_TEST,
    name: "gantt: heron snapshot 64 bars",
  },
  {
    // Clipping: connector x positions no longer held inside the chart's width (the rail past a right-edge bar).
    id: "R1",
    file: MODEL,
    find: "  const clamp = (x) => Math.max(0, Math.min(W, x));\n",
    replace: "  const clamp = (x) => x;\n",
    test: MODEL_TEST,
    name: "gantt: connector paths stay in their rows",
  },
  {
    // Zoom cap: − and wheel zoom go through zoomView; skip the clamp so the span grows without limit.
    id: "R2",
    file: MODEL,
    find: "  const z = clampRange(zoomRange(ok, factor, anchor), ok);\n",
    replace: "  const z = zoomRange(ok, factor, anchor);\n",
    test: MODEL_TEST,
    name: "gantt: zoom out stops at 50 years",
  },
  {
    // Ungrouped: the plain row moves to the top, as if it were the first report group.
    id: "R3",
    file: MODEL,
    find: "  if (rest.length) groups.push({ id: UNGROUPED,",
    replace: "  if (rest.length) groups.unshift({ id: UNGROUPED,",
    test: MODEL_TEST,
    name: "gantt: heron snapshot 64 bars",
  },
  {
    // M2: a repeated group id searches for its suffix from 2 again (quadratic: 9 s at 20,000 groups).
    id: "F1",
    file: MODEL,
    find: "      let n = nextSuffix.get(base) ?? 2;\n",
    replace: "      let n = 2;\n",
    test: MODEL_TEST,
    name: "gantt: duplicate group ids stay linear",
  },
  {
    // M3: a snapshot's open bars run to the live clock, so they grow every day after the report was taken.
    id: "F2",
    file: MODEL,
    find: '  const clock = source === "snapshot" ? data.asOfMs : now;\n',
    replace: "  const clock = now;\n",
    test: MODEL_TEST,
    name: "gantt: snapshot open bars end at the as-of time",
  },
  {
    // M9: a group keeps its listed order instead of the report's start-time order.
    id: "F3",
    file: MODEL,
    find: "groups.push({ id, code: g.code, name: g.name, tasks: byStart(tasks, drawn) });",
    replace: "groups.push({ id, code: g.code, name: g.name, tasks });",
    test: MODEL_TEST,
    name: "gantt: rows in a group follow the report's order",
  },
  {
    // M10: the empty view is a window around the clock with no clamp: a 1960 or last-Date clock leaves the allowed dates.
    // (SA-26 moved the line from roles/gantt.js into `viewFor`, which the view calls.)
    id: "F4",
    file: MODEL,
    find: "  const idle = clampRange(windowAround(centre, p.idleMs), clampRange(windowAround(VIEW_MIN_MS, p.idleMs)));\n",
    replace: "  const idle = windowAround(centre, p.idleMs);\n",
    test: VIEW_TEST,
    name: "gantt view: the empty view stays inside the dates the chart may show",
  },
  {
    // M8: the wheel position skips the size helper while the width still goes through it.
    id: "F5",
    file: ROLE,
    find: "units.toLogical(e.local_position.x) - LABEL_W",
    replace: "e.local_position.x - LABEL_W",
    test: VIEW_TEST,
    name: "gantt view: the chart width and the wheel position go through one size helper",
  },
  {
    // M12: a reversed bar is drawn as a filled bar of its delivery colour again.
    id: "F6",
    file: "mods/sara/roles/gantt/chart.js",
    find: "cell.child(row.bar.reversed ? body.border(1).border_color(c.red) : planned ? body.border(2).border_color(color).bg(`${color}33`) : body.bg(color));",
    replace: "cell.child(body.bg(color));",
    test: VIEW_TEST,
    name: "gantt view: a reversed bar is an outline, 1 px red, with no fill",
  },
  {
    // SA-26: the roadmap lists a group's tasks again, so it is Sprint with a different name.
    id: "S1",
    file: MODEL,
    find: "    if (open && !road) for (const c of children) rows.push(c);\n",
    replace: "    if (open) for (const c of children) rows.push(c);\n",
    test: MODEL_TEST,
    name: "gantt: roadmap groups only",
  },
  {
    // SA-26: the planned set is ignored: a task draws its actual bar whatever the switch says.
    id: "S2",
    file: MODEL,
    find: '      const bar = drawn === "planned" ? plannedBar(t) : barOf(t, clock);\n',
    replace: "      const bar = barOf(t, clock);\n",
    test: MODEL_TEST,
    name: "gantt: the drawn set picks actual or planned bars",
  },
  {
    // SA-26 (SA-15 question 2): zoomView and panView default to a window that starts before 1971 again.
    id: "S3",
    file: MODEL,
    find: "const startWindow = () => clampRange(windowAround(VIEW_MIN_MS));\n",
    replace: "const startWindow = () => windowAround(VIEW_MIN_MS);\n",
    test: MODEL_TEST,
    name: "gantt: zoomView and panView default to a window inside 1971-2200",
  },
  {
    // SA-26 fix 1 (review V1): the Roadmap reveal loses its group-row fallback, so a task selected in the WBS scrolls nowhere.
    id: "V1",
    file: ROLE,
    find: "      const i = at >= 0 ? at : rows.findIndex((r) => r.key === model.groupOf.get(reveal));\n",
    replace: "      const i = at;\n",
    test: VIEW_TEST,
    name: "gantt view: a task selected elsewhere scrolls to its own row in Sprint and to its group's row in Roadmap",
  },
  {
    // SA-26 fix 1 (M3): a planned group span is drawn solid again, like an actual one.
    id: "W1",
    file: "mods/sara/roles/gantt/chart.js",
    find: "cell.child(planned ? span.border(2).border_color(c.quiet).bg(`${c.quiet}33`) : span.bg(c.quiet));\n",
    replace: "cell.child(span.bg(c.quiet));\n",
    test: VIEW_TEST,
    name: "gantt view: under Planned a group's span is a 2 px quiet outline over a wash, under Actual it stays solid",
  },
  {
    // SA-26 fix 1 (M4): the catch-all is dropped from the Roadmap even when the owner picked it from the menu.
    id: "W2",
    file: MODEL,
    find: "    if (road && g.id === UNGROUPED && !span && filter !== UNGROUPED) continue;\n",
    replace: "    if (road && g.id === UNGROUPED && !span) continue;\n",
    test: MODEL_TEST,
    name: "gantt: roadmap filtered to Ungrouped keeps its row",
  },
  {
    // SA-26 fix 1 (M6): a range under 1 ms comes back as a zero-width one again.
    id: "W3",
    file: MODEL,
    find: "e === null || e - s < 1) return fallback;\n",
    replace: "e === null || e <= s) return fallback;\n",
    test: MODEL_TEST,
    name: "gantt: clampRange gives the fallback under 1 ms and keeps exactly 1 ms",
  },
];
