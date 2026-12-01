// core/gantt-model.js is pure: a project (live) or the Heron report snapshot in, rows for the Gantt out. The expected
// values below come from the shipped snapshot's own JSON strings read with Date.parse and plain filters, not from the
// code under test (which reads them through snapshot.js and time.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_SPAN_MS,
  ROW_H,
  barGeometry,
  clampRange,
  connectorPlan,
  connectorSegments,
  connectors,
  ganttRows,
  panView,
  windowAround,
  zoomView,
} from "../mods/sara/core/gantt-model.js";
import { makeScale, ticksFor } from "../mods/sara/core/timeline.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SNAP = JSON.parse(readFileSync(join(ROOT, "test/fixtures/snapshots/heron-count-2026-12-01T0459.json"), "utf8"));
const H = 3600000;
const DAY = 86400000;
const NOW = Date.UTC(2026, 11, 1, 1, 0); // 1 Dec 05:00 in Heron
const HERON = { name: "UTC+04:00", offsetMin: 240 };

const project = { id: "heron-count", name: "Heron Count", tz: HERON, groups: [], tasks: [], needs: [], milestones: [] };
const build = (o = {}) => ganttRows(project, { scale: "sprint", source: "snapshot", snapshot: SNAP, now: NOW, ...o });
const taskRows = (r) => r.rows.filter((x) => x.kind === "task");
const rowOf = (r, id) => {
  const row = r.rows.find((x) => x.kind === "task" && x.id === id);
  assert.ok(row, `${id} has a row`);
  return row;
};

const GROUPS = SNAP.groups.map((g) => g.name);
const measured = (t) => t.status === "done" && t.started && t.finished;

test("gantt: heron snapshot 64 bars", () => {
  const r = build({ expanded: null });
  assert.equal(r.state, "ok");
  const tasks = taskRows(r);
  assert.equal(tasks.length, 73, "every report row is a row");
  assert.equal(tasks.filter((t) => t.bar).length, 64, "64 measured rows draw a bar");
  assert.equal(new Set(r.rows.map((x) => x.key)).size, r.rows.length, "row keys are unique");

  // the 8 report groups in report order, then one plain "Ungrouped" row for the 7 rows the report left out
  const groups = r.rows.filter((x) => x.kind === "group" && x.label !== "Milestones");
  assert.deepEqual(groups.map((g) => g.label), [...GROUPS, "Ungrouped"]);
  assert.equal(tasks.filter((t) => t.parent === groups[groups.length - 1].key).length, 7);
  assert.equal(groups.length, 9);

  // keys are <snapshot.project>:<ID>; a group's id is built from its name
  assert.ok(tasks.every((t) => t.key === `heron-count:${t.id}`));
  assert.equal(groups[1].key, "heron-count#M1 · Foundations");

  // every bar is the report's own time, to the minute
  for (const t of SNAP.tasks.filter(measured)) {
    const bar = rowOf(r, t.id).bar;
    assert.equal(bar.startMs, Date.parse(t.started), t.id);
    assert.equal(bar.endMs, Date.parse(t.finished), t.id);
    assert.equal(bar.open, false, t.id);
  }

  // a group's summary bar is the earliest child start to the latest child finish
  for (const g of SNAP.groups) {
    const kids = SNAP.tasks.filter((t) => g.ids.includes(t.id) && measured(t));
    const row = groups.find((x) => x.label === g.name);
    assert.equal(row.bar.startMs, Math.min(...kids.map((t) => Date.parse(t.started))), g.name);
    assert.equal(row.bar.endMs, Math.max(...kids.map((t) => Date.parse(t.finished))), g.name);
  }

  // five release events are diamonds
  const diamonds = r.rows.filter((x) => x.kind === "milestone");
  assert.deepEqual(diamonds.map((m) => m.milestone.label), SNAP.events.map((e) => e.label));
  assert.deepEqual(diamonds.map((m) => m.milestone.ms), SNAP.events.map((e) => Date.parse(e.at)));

  // folding: a closed group keeps its row and its summary bar but shows no tasks
  const one = build({ expanded: new Set(["heron-count#M1 · Foundations"]) });
  assert.equal(taskRows(one).length, 7);
  assert.equal(one.rows.filter((x) => x.kind === "group" && x.expanded).length, 1);
  assert.ok(one.rows.filter((x) => x.kind === "group" && x.label !== "Milestones").slice(0, 8).every((g) => g.bar));
  assert.equal(one.unscheduled.length, r.unscheduled.length, "folding does not change the list under the chart");

  // a view that folds one group starts from the keys of all of them
  assert.equal(r.groupKeys.length, 10);
  assert.equal(taskRows(build({ expanded: new Set(r.groupKeys) })).length, 73);
  assert.equal(taskRows(build({ expanded: new Set(r.groupKeys.slice(0, -1)) })).length, 73, "the milestones group folds apart from the rest");

  // the fit covers every bar and diamond
  assert.ok(r.range.startMs <= Math.min(...tasks.filter((t) => t.bar).map((t) => t.bar.startMs)));
  assert.ok(r.range.endMs >= Math.max(...tasks.filter((t) => t.bar).map((t) => t.bar.endMs)));
});

test("gantt: unscheduled lists RD-20 RD-21 RD-22 MIG-7 MD-12 and todo rows", () => {
  const r = build();
  const expected = SNAP.tasks.filter((t) => !measured(t)).map((t) => t.id);
  assert.equal(expected.length, 9);
  assert.deepEqual(r.unscheduled.map((u) => u.id).sort(), [...expected].sort());
  for (const id of ["RD-20", "RD-21", "RD-22", "MIG-7", "MD-12"]) assert.ok(r.unscheduled.some((u) => u.id === id), id);
  for (const id of ["RD-18", "RD-39", "RD-25..31", "RD-55"]) assert.ok(r.unscheduled.some((u) => u.id === id && u.delivery === "planned"), id);
  const by = (id) => r.unscheduled.find((u) => u.id === id);
  assert.equal(by("RD-20").delivery, "blocked");
  assert.equal(by("RD-21").delivery, "blocked");
  // finish only: no bar, and the entry says why
  assert.equal(rowOf(r, "RD-22").bar, null);
  assert.equal(rowOf(r, "MIG-7").bar, null);
  assert.match(by("RD-22").reason, /no start/i);
  assert.match(by("MIG-7").reason, /no start/i);
  assert.match(by("RD-20").reason, /blocked/i);
  // rows that draw a bar are not listed
  assert.ok(!r.unscheduled.some((u) => u.id === "RD-1"));
});

test('gantt: MD-12 marker "8 Dec or later" and no bar', () => {
  const r = build();
  const row = rowOf(r, "MD-12");
  assert.equal(row.bar, null);
  // the whole object, so a missing marker fails here and not on a property read of null
  assert.deepEqual(row.marker, { ms: Date.parse("2026-12-08T00:00+04:00"), label: "8 Dec or later" });
  const entry = r.unscheduled.find((u) => u.id === "MD-12");
  assert.equal(entry.marker.label, "8 Dec or later");
  assert.equal(entry.reason, "8 Dec or later");
  // the report's 8-10 Dec roadmap span is not a bar, and no other row carries a marker
  assert.deepEqual(taskRows(r).filter((t) => t.marker).map((t) => t.id), ["MD-12"]);
  // MD-12 stays in its own group
  const group = r.rows.find((x) => x.key === row.parent);
  assert.equal(group.label, "M6 · Migration Dashboard (MD)");
  // the marker is not part of the fit: it would squeeze the week of work into a sliver
  assert.ok(r.range.endMs < row.marker.ms);
});

test("gantt: RD-21 linked to RD-20 from title", () => {
  const r = build();
  const row = rowOf(r, "RD-21");
  assert.deepEqual(row.deps.map(({ id, source }) => ({ id, source })), [{ id: "RD-20", source: "title" }]);
  const entry = r.unscheduled.find((u) => u.id === "RD-21");
  assert.deepEqual(entry.deps.map(({ id, source }) => ({ id, source })), [{ id: "RD-20", source: "title" }]);
  assert.match(entry.deps[0].text, /RD-20/);
  assert.match(entry.deps[0].text, /from title/);
  // RD-20 itself needs nothing, and no other row is linked
  assert.deepEqual(rowOf(r, "RD-20").deps, []);
  assert.deepEqual(taskRows(r).filter((t) => t.deps.length).map((t) => t.id), ["RD-21"]);
  // the selected task's connector is dashed: an inference, not a recorded link
  assert.deepEqual(connectors(r.rows, "heron-count:RD-21"), [
    { from: "heron-count:RD-20", to: "heron-count:RD-21", source: "title", tentative: true },
  ]);
  assert.deepEqual(connectors(r.rows, "heron-count:RD-20").map((l) => l.to), ["heron-count:RD-21"]);
  assert.deepEqual(connectors(r.rows, "heron-count:RD-1"), []);
  assert.deepEqual(connectors(r.rows, "heron-count:nope"), []);
});

// A small live project: Heron wall clock written as UTC minus four hours.
const heron = (mo, d, h, mi) => Date.UTC(2026, mo - 1, d, h - 4, mi);
const task = (id, delivery, over = {}) => ({
  key: `harbor:${id}`, id, title: `${id} title`, status: delivery, delivery, group: "UI", started: null, finished: null,
  earliestStart: null, risk: null, deps: [], gates: [], source: {}, conflicts: [], ...over,
});
const liveProject = (tasks, extra = {}) => ({
  id: "harbor", name: "Harbor", tz: HERON,
  groups: [{ id: "UI", code: "UI", name: "Interface", taskIds: tasks.map((t) => t.id) }],
  tasks, needs: [], milestones: [], ...extra,
});

test("gantt: running task open end", () => {
  const p = liveProject([
    task("UI-1", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 28, 11, 40) }),
    task("UI-2", "in_review", { started: heron(11, 29, 9, 15) }),
    task("UI-3", "in_progress", { started: heron(12, 1, 8, 5), deps: [{ id: "UI-2", source: "plan", raw: "UI-2" }] }),
    task("UI-4", "planned", { started: heron(12, 1, 8, 5) }),
    task("UI-5", "complete", { started: heron(12, 1, 8, 5) }),
  ]);
  const now = heron(12, 1, 12, 0);
  const r = ganttRows(p, { scale: "sprint", source: "live", now, expanded: null });
  const run = rowOf(r, "UI-3");
  assert.deepEqual(run.bar, { startMs: heron(12, 1, 8, 5), endMs: now, open: true, reversed: false });
  // a task in review has its start only: the whole bar, so a missing bar fails on this assertion
  assert.deepEqual(rowOf(r, "UI-2").bar, { startMs: heron(11, 29, 9, 15), endMs: now, open: true, reversed: false });
  assert.equal(rowOf(r, "UI-1").bar.open, false);
  assert.equal(rowOf(r, "UI-1").bar.endMs, heron(11, 28, 11, 40));
  // a planned or finished row with a start only has no bar: the report has nothing to measure
  assert.equal(rowOf(r, "UI-4").bar, null);
  assert.equal(rowOf(r, "UI-5").bar, null);
  assert.deepEqual(r.unscheduled.map((u) => u.id), ["UI-4", "UI-5"]);
  // the group's summary runs to now with its running child
  const group = r.rows.find((x) => x.kind === "group" && x.label === "Interface");
  assert.equal(group.bar.endMs, now);
  assert.equal(group.bar.startMs, heron(11, 28, 9, 0));
  // links recorded in the plan are solid
  assert.deepEqual(connectors(r.rows, "harbor:UI-3"), [{ from: "harbor:UI-2", to: "harbor:UI-3", source: "plan", tentative: false }]);
  // no clock was given: an open bar has no length rather than a guess
  assert.equal(rowOf(ganttRows(p, { source: "live" }), "UI-3").bar.endMs, heron(12, 1, 8, 5));
});

test("gantt: milestones from answered gates and the store", () => {
  const p = liveProject([task("UI-1", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 28, 11, 0) })], {
    needs: [
      { key: "a", done: true, text: "Fuzzy search or prefix only?", answeredAt: heron(11, 30, 10, 0), answer: "SECRET-ANSWER", taskIds: [], blocks: [] },
      { key: "b", done: false, text: "Still open", answeredAt: null, taskIds: [], blocks: [] },
      { key: "c", done: true, text: "Answered without a time", answeredAt: null, taskIds: [], blocks: [] },
    ],
    milestones: [{ ms: heron(12, 8, 0, 0), label: "Release window opens", kind: "milestone" }],
  });
  const r = ganttRows(p, { source: "live", now: heron(12, 1, 12, 0) });
  const ms = r.rows.filter((x) => x.kind === "milestone").map((x) => x.milestone);
  assert.deepEqual(ms.map((m) => m.kind), ["gate", "milestone"]);
  assert.deepEqual(ms.map((m) => m.ms), [heron(11, 30, 10, 0), heron(12, 8, 0, 0)]);
  assert.match(ms[0].label, /Fuzzy search/);
  assert.ok(!JSON.stringify(r).includes("SECRET-ANSWER"), "an answer's text never reaches the rows");
  // store milestones belong to Sara's live data: the report snapshot shows its own events only
  const snap = ganttRows({ ...p, hasSnapshot: true }, { source: "snapshot", snapshot: SNAP, now: NOW });
  assert.ok(!snap.rows.some((x) => x.kind === "milestone" && x.milestone.label === "Release window opens"));
});

test("gantt: group filter recomputes the list and the range", () => {
  const all = build();
  const m1 = build({ filter: "M1 · Foundations" });
  assert.deepEqual(m1.rows.filter((x) => x.kind === "group" && x.label !== "Milestones").map((g) => g.label), ["M1 · Foundations"]);
  assert.equal(taskRows(m1).length, 7);
  assert.equal(m1.unscheduled.length, 0);
  assert.ok(m1.range.endMs < all.range.endMs, "the fit follows the shown rows");
  const md = build({ filter: "M6 · Migration Dashboard (MD)" });
  assert.deepEqual(md.unscheduled.map((u) => u.id), ["MD-12"]);
  assert.deepEqual(m1.groups.map((g) => g.name), [...GROUPS, "Ungrouped"], "the menu still offers every group");
  // a group that is gone after a refresh filters nothing
  assert.equal(taskRows(build({ filter: "no such group" })).length, 73);
  // no snapshot for the snapshot source
  assert.deepEqual(ganttRows(project, { source: "snapshot", snapshot: null, now: NOW }).rows, []);
  assert.equal(ganttRows(project, { source: "snapshot", snapshot: null, now: NOW }).state, "no-snapshot");
  assert.equal(ganttRows(project, { source: "snapshot", snapshot: { schema: "nope" }, now: NOW }).state, "no-snapshot");
});

test("gantt: 500 rows builds < 50 ms", () => {
  const tasks = [];
  for (let i = 1; i <= 500; i++) {
    const g = `G${i % 10}`;
    const done = i % 3 !== 0;
    tasks.push(task(`${g}-${i}`, done ? "complete" : i % 3 === 0 && i % 2 ? "in_progress" : "planned", {
      group: g,
      started: done || i % 2 ? heron(11, 28, 9, 0) + i * 17 * 60000 : null,
      finished: done ? heron(11, 28, 10, 0) + i * 23 * 60000 : null,
      deps: i > 1 ? [{ id: tasks[i - 2].id, source: "plan", raw: "x" }] : [],
    }));
  }
  const p = {
    id: "gen", name: "Generated", tz: HERON, tasks, needs: [], milestones: [],
    groups: Array.from({ length: 10 }, (_, g) => ({ id: `G${g}`, code: `G${g}`, name: `Group ${g}`, taskIds: tasks.filter((t) => t.group === `G${g}`).map((t) => t.id) })),
  };
  const opts = { scale: "sprint", source: "live", now: heron(12, 1, 12, 0), expanded: null };
  const warm = ganttRows(p, opts);
  assert.equal(taskRows(warm).length, 500);
  assert.ok(taskRows(warm).filter((t) => t.bar).length > 300);
  const times = [];
  for (let i = 0; i < 7; i++) {
    const t0 = performance.now();
    ganttRows(p, opts);
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  // judged on the median of seven runs, so one scheduler hiccup does not fail the build
  assert.ok(times[3] < 50, `median ${times[3].toFixed(1)} ms of ${times.map((x) => x.toFixed(1)).join(", ")} (bound 50)`);
});

test("gantt: bars stay inside the chart", () => {
  const start = heron(11, 28, 0, 0);
  const scale = makeScale({ startMs: start, endMs: start + 10 * H, widthPx: 1000 });
  assert.deepEqual(barGeometry({ startMs: start + 2 * H, endMs: start + 4 * H }, scale), { x: 200, w: 200, clippedLeft: false, clippedRight: false });
  // a one-minute bar on the right edge is a 4 px mark that fits, not one that passes the edge
  const edge = barGeometry({ startMs: start + 10 * H, endMs: start + 10 * H }, scale);
  assert.ok(edge.x >= 0 && edge.x + edge.w <= 1000, JSON.stringify(edge));
  const near = barGeometry({ startMs: start + 10 * H - 60000, endMs: start + 10 * H - 30000 }, scale);
  assert.ok(near.x + near.w <= 1000, JSON.stringify(near));
  const wide = barGeometry({ startMs: start - 5 * H, endMs: start + 50 * H }, scale);
  assert.deepEqual([wide.x, wide.w], [0, 1000]);
  assert.equal(barGeometry({ startMs: start + 20 * H, endMs: start + 21 * H }, scale), null);
  assert.equal(barGeometry({ startMs: start, endMs: start + H }, makeScale({ startMs: start, endMs: start + H, widthPx: 0 })), null);
});

test("gantt: connector paths stay in their rows", () => {
  const p = liveProject([
    task("UI-1", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 28, 10, 0) }),
    task("UI-2", "complete", { started: heron(11, 28, 12, 0), finished: heron(11, 28, 14, 0) }),
    task("UI-3", "complete", { started: heron(11, 29, 9, 0), finished: heron(11, 29, 10, 0), deps: [{ id: "UI-1", source: "title", raw: null }] }),
  ]);
  const r = ganttRows(p, { source: "live", now: heron(12, 1, 0, 0) });
  const scale = makeScale({ startMs: heron(11, 28, 0, 0), endMs: heron(11, 30, 0, 0), widthPx: 960 });
  const links = connectors(r.rows, "harbor:UI-1");
  assert.equal(links.length, 1);
  const plan = connectorPlan(links, r.rows, scale);
  const from = r.rows.findIndex((x) => x.id === "UI-1");
  const to = r.rows.findIndex((x) => x.id === "UI-3");
  assert.ok(to - from === 2, "UI-2 sits between them");
  const paths = new Map();
  for (let i = 0; i < r.rows.length; i++) if (connectorSegments(plan, i).length) paths.set(i, connectorSegments(plan, i));
  assert.deepEqual([...paths.keys()], [from, from + 1, to]);
  for (const segs of paths.values()) {
    for (const s of segs) {
      assert.equal(s.dashed, true);
      for (const [x, y] of [...s.pts, ...(s.head ?? [])]) {
        assert.ok(x >= 0 && x <= 960 && y >= 0 && y <= ROW_H, `(${x}, ${y}) inside a ${ROW_H} px row`);
      }
    }
  }
  // the row between them carries the vertical stroke from edge to edge, and the arrow lands on the successor
  const mid = paths.get(from + 1)[0].pts;
  assert.deepEqual([mid[0][1], mid[mid.length - 1][1]], [0, ROW_H]);
  assert.ok(paths.get(to)[0].head, "the target row has the arrow head");
  assert.equal(paths.get(from)[0].head ?? null, null);
  // a predecessor that runs past the right edge: its rail and every point stay inside the chart's width
  const edge = makeScale({ startMs: heron(11, 28, 0, 0), endMs: heron(11, 28, 12, 0), widthPx: 960 });
  const q = ganttRows(liveProject([
    task("UI-1", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 29, 10, 0) }),
    task("UI-2", "complete", { started: heron(11, 28, 11, 0), finished: heron(11, 28, 11, 30), deps: [{ id: "UI-1", source: "plan", raw: "UI-1" }] }),
  ]), { source: "live", now: heron(12, 1, 0, 0) });
  const edgePlan = connectorPlan(connectors(q.rows, "harbor:UI-2"), q.rows, edge);
  assert.equal(edgePlan.length, 1);
  const edgePts = [];
  for (let i = 0; i < q.rows.length; i++) for (const s of connectorSegments(edgePlan, i)) edgePts.push(...s.pts, ...(s.head ?? []));
  assert.ok(edgePts.length > 0);
  for (const [x, y] of edgePts) assert.ok(x >= 0 && x <= 960 && y >= 0 && y <= ROW_H, `(${x}, ${y}) inside the 960 px chart`);
  assert.deepEqual([edgePlan[0].x1, edgePlan[0].xm], [960, 960], "the rail hugs the right edge");
  // a link to a row with no bar draws nothing
  const none = ganttRows(liveProject([task("UI-1", "planned"), task("UI-2", "planned", { deps: [{ id: "UI-1", source: "plan", raw: "" }] })]), { source: "live", now: 0 });
  assert.deepEqual(connectorPlan(connectors(none.rows, "harbor:UI-2"), none.rows, scale), []);
});

test("gantt: zoom out stops at 50 years", () => {
  let range = { startMs: NOW - 15 * DAY, endMs: NOW + 15 * DAY };
  for (let i = 0; i < 40; i++) range = zoomView(range, 2, (range.startMs + range.endMs) / 2);
  const span = range.endMs - range.startMs;
  assert.ok(span <= MAX_SPAN_MS, `${span / DAY / 365.25} years`);
  assert.ok(span >= 49 * 365.25 * DAY, "it gets to about 50 years");
  assert.ok(Math.abs(MAX_SPAN_MS - 50 * 365.25 * DAY) < DAY);
  const { ticks } = ticksFor(range, 800, 240);
  assert.ok(ticks.length > 0 && ticks.length < 200 && ticks.every((t) => Number.isFinite(t.ms)));
  // zoom in still goes down to the hour and no further
  let tight = range;
  for (let i = 0; i < 60; i++) tight = zoomView(tight, 0.5, (tight.startMs + tight.endMs) / 2);
  assert.equal(tight.endMs - tight.startMs, H);
  // a pan cannot leave the dates the ticks can name
  const far = panView(range, 1e18);
  assert.ok(Number.isFinite(far.startMs) && far.startMs < Date.UTC(2300, 0, 1) && far.endMs - far.startMs === span);
  const back = panView(range, -1e18);
  assert.ok(back.startMs >= Date.UTC(1970, 0, 1));
  // unusable input falls back to what the caller offers
  const fallback = windowAround(NOW);
  assert.deepEqual(clampRange({ startMs: NaN, endMs: 5 }, fallback), fallback);
  assert.deepEqual(clampRange({ startMs: 10, endMs: 5 }, fallback), fallback);
  assert.deepEqual(zoomView(fallback, NaN, NOW), fallback);
  assert.equal(fallback.endMs - fallback.startMs, 7 * DAY);
});

// A synchronous loop that never ends freezes all of Herdr, so hostile input runs in a child process with a cap.
function hostileChild(body) {
  const url = new URL("../mods/sara/core/gantt-model.js", import.meta.url).href;
  const snapUrl = new URL("./fixtures/snapshots/heron-count-2026-12-01T0459.json", import.meta.url).href;
  const tlUrl = new URL("../mods/sara/core/timeline.js", import.meta.url).href;
  const src = `const g = await import(${JSON.stringify(url)});
const tl = await import(${JSON.stringify(tlUrl)});
const { default: SNAP } = await import(${JSON.stringify(snapUrl)}, { with: { type: "json" } });
const HERON = { name: "UTC+04:00", offsetMin: 240 };
${body}`;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const t0 = performance.now();
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], { encoding: "utf8", timeout: 10000, env });
  const ms = performance.now() - t0;
  assert.notEqual(r.error?.code, "ETIMEDOUT", "no result in 10 s");
  assert.equal(r.status, 0, r.stderr);
  return { out: JSON.parse(r.stdout), ms };
}

test("gantt: hostile input returns at once", () => {
  const { out, ms } = hostileChild(`
const task = (id, over = {}) => ({ key: "p:" + id, id, title: id, status: "todo", delivery: "planned", group: "G", started: null, finished: null,
  earliestStart: null, risk: null, deps: [], gates: [], source: {}, conflicts: [], ...over });
const tasks = [];
const odd = [NaN, Infinity, -Infinity, "x", null, undefined, {}, 1e308, -1e308, 8.64e15 + 1];
for (let i = 0; i < 10000; i++) {
  tasks.push(task("T-" + i, {
    delivery: ["planned", "in_progress", "in_review", "complete", "blocked"][i % 5],
    started: i % 4 === 0 ? odd[i % odd.length] : 1.7e12 + i * 6e4,
    finished: i % 3 === 0 ? odd[(i + 3) % odd.length] : 1.7e12 - i * 6e4, // reversed: finish before start
    earliestStart: i % 7 === 0 ? NaN : null,
    deps: [{ id: "T-" + i, source: "title", raw: "self" }, { id: "T-" + ((i + 1) % 10000), source: "plan", raw: "" }, { id: "T-0", source: "store", raw: "" }],
  }));
}
const p = { id: "p", name: "P", tz: HERON, groups: [{ id: "G", code: "G", name: "G", taskIds: tasks.map((t) => t.id) }], tasks,
  needs: [{ done: true, text: "x", answeredAt: NaN, taskIds: [], blocks: [] }], milestones: [{ ms: NaN, label: "x" }, { ms: 1e300, label: "y" }] };
const live = g.ganttRows(p, { scale: "sprint", source: "live", now: NaN, expanded: null });
const sel = g.connectors(live.rows, "p:T-5");
const scale = tl.makeScale({ startMs: 1.7e12, endMs: 1.7e12 + 864e5, widthPx: 800 });
const plan = g.connectorPlan(g.connectors(live.rows, "p:T-0"), live.rows, scale);
const segs = [0, 1, 5000, 9999].map((i) => g.connectorSegments(plan, i).length);
// a task that depends on itself and on a cycle
const selfSnap = JSON.parse(JSON.stringify(SNAP));
selfSnap.tasks[0].title = "needs RD-1";
selfSnap.tasks[1].title = "needs RD-2 and RD-3";
const self = g.ganttRows({ id: "heron-count", tz: HERON, tasks: [], groups: [] }, { source: "snapshot", snapshot: selfSnap, now: 1.7e12 });
// ten thousand snapshot rows
const big = JSON.parse(JSON.stringify(SNAP));
big.tasks = Array.from({ length: 10000 }, (_, i) => ({ id: "BIG-" + i, title: "needs BIG-" + (i + 1), status: "done", started: "2026-11-28T06:32+04:00", finished: "2026-11-28T06:40+04:00", workstream: "x", group: null }));
big.groups = []; big.constraints = [];
const bigRows = g.ganttRows({ id: "heron-count", tz: HERON, tasks: [], groups: [] }, { source: "snapshot", snapshot: big, now: 1.7e12 });
// ranges that cannot be drawn
const ranges = [{ startMs: NaN, endMs: NaN }, { startMs: 5, endMs: 1 }, { startMs: -Infinity, endMs: Infinity }, { startMs: 1e300, endMs: 1e301 }, null, undefined, { startMs: 0, endMs: 1e300 }];
const fallbacks = ranges.map((r) => g.clampRange(r, g.windowAround(1.7e12)));
const zooms = ranges.map((r) => g.zoomView(r ?? {}, 3, NaN));
const pans = ranges.map((r) => g.panView(r ?? {}, Infinity));
const ticks = ranges.concat(fallbacks.filter(Boolean)).map((r) => tl.ticksFor(r ?? {}, 800, 240).ticks.length);
console.log(JSON.stringify({
  rows: live.rows.length, tasks: live.rows.filter((r) => r.kind === "task").length, unscheduled: live.unscheduled.length,
  selLinks: sel.length, planned: plan.length, segs, selfDeps: self.rows.filter((r) => r.kind === "task" && r.deps.length).map((r) => r.id),
  bigTasks: bigRows.rows.filter((r) => r.kind === "task").length, bigState: bigRows.state, fallbacksOk: fallbacks.every((r) => !r || (Number.isFinite(r.startMs) && Number.isFinite(r.endMs))),
  zoomsOk: zooms.every((r) => r && Number.isFinite(r.startMs)), pansOk: pans.every((r) => r && Number.isFinite(r.startMs)), maxTicks: Math.max(...ticks),
}));`);
  assert.equal(out.tasks, 10000, "10,000 rows are 10,000 rows");
  assert.equal(out.rows, 10000 + 1, "one group row and its tasks; no milestone has a time a Date can hold");
  assert.ok(out.unscheduled > 0);
  assert.ok(out.selLinks <= 3, "a self-link is no link");
  assert.ok(out.planned <= 100, "a task that thousands need draws at most 100 links");
  assert.ok(!out.selfDeps.includes("RD-1"), "RD-1 does not depend on itself");
  assert.ok(out.selfDeps.includes("RD-2"), "RD-2 needs RD-3: that link stays");
  assert.ok(out.bigState === "ok" || out.bigState === "no-snapshot");
  assert.ok(out.bigState === "no-snapshot" || out.bigTasks === 10000);
  assert.ok(out.fallbacksOk && out.zoomsOk && out.pansOk);
  assert.ok(out.maxTicks < 2000);
  assert.ok(ms < 8000, `took ${ms.toFixed(0)} ms (bound 8000)`);
});

test("gantt: duplicate group ids stay linear", () => {
  // 20,000 groups with one name: the suffix search must not restart at 2 for each (it took 9 s at 20,000 before)
  const { out, ms } = hostileChild(`
const groups = Array.from({ length: 20000 }, () => ({ id: "G", code: null, name: "Same", taskIds: [] }));
const p = { id: "p", name: "P", tz: HERON, groups, tasks: [], needs: [], milestones: [] };
const t0 = performance.now();
const r = g.ganttRows(p, { scale: "sprint", source: "live", now: 1.7e12, expanded: null });
const took = performance.now() - t0;
const keys = r.rows.map((x) => x.key);
console.log(JSON.stringify({ took, rows: keys.length, unique: new Set(keys).size, head: keys.slice(0, 3), menu: r.groups.length }));`);
  assert.equal(out.rows, 20000);
  assert.equal(out.unique, 20000, "every group keeps its own key");
  assert.deepEqual(out.head, ["p#G", "p#G~2", "p#G~3"]);
  assert.ok(out.took < 200, `ganttRows took ${out.took.toFixed(0)} ms for 20,000 groups with one id (bound 200; child process ${ms.toFixed(0)} ms, cap 10000)`);
  // a source id that already looks like a suffix is not taken twice
  const p = liveProject([]);
  p.groups = ["G", "G~2", "G", "G"].map((id) => ({ id, code: null, name: id, taskIds: [] }));
  const keys = ganttRows(p, { source: "live", now: 0 }).rows.map((x) => x.key);
  assert.deepEqual(keys, ["harbor#G", "harbor#G~2", "harbor#G~3", "harbor#G~4"]);
});

test("gantt: snapshot open bars end at the as-of time", () => {
  // the report is a photograph: a running row grows no longer after it was taken
  const snap = JSON.parse(JSON.stringify(SNAP));
  const run = snap.tasks.find((t) => t.id === "RD-1");
  const review = snap.tasks.find((t) => t.id === "RD-2");
  run.status = "active";
  run.finished = null;
  review.status = "review";
  review.finished = null;
  const asOf = Date.parse(SNAP.asOf);
  const later = asOf + 30 * DAY;
  const r = ganttRows(project, { source: "snapshot", snapshot: snap, now: later, expanded: null });
  assert.deepEqual(rowOf(r, "RD-1").bar, { startMs: Date.parse(run.started), endMs: asOf, open: true, reversed: false });
  assert.deepEqual(rowOf(r, "RD-2").bar, { startMs: Date.parse(review.started), endMs: asOf, open: true, reversed: false });
  assert.equal(r.asOfMs, asOf);
  // the live source still runs to the clock
  const p = liveProject([task("UI-1", "in_progress", { started: heron(12, 1, 8, 0) })]);
  assert.equal(rowOf(ganttRows(p, { source: "live", now: heron(12, 1, 12, 0) }), "UI-1").bar.endMs, heron(12, 1, 12, 0));
});

test("gantt: rows in a group follow the report's order", () => {
  const r = build({ expanded: null });
  const startOf = (t) => Date.parse(t.started);
  // the report's own rule (drawSprint): the group's measured rows sorted by start, ties in the report's row order;
  // the rows it does not draw have no start, and stay last in report order
  for (const g of SNAP.groups) {
    const mine = SNAP.tasks.filter((t) => g.ids.includes(t.id));
    const drawn = mine.filter(measured).sort((a, b) => startOf(a) - startOf(b));
    const rest = mine.filter((t) => !measured(t));
    assert.ok(rest.every((t) => !t.started), `${g.name}: the undrawn rows have no start`);
    const row = r.rows.find((x) => x.kind === "group" && x.label === g.name);
    const got = taskRows(r).filter((t) => t.parent === row.key).map((t) => t.id);
    assert.deepEqual(got, [...drawn, ...rest].map((t) => t.id), g.name);
  }
  // the four groups the review found out of order, by the report's text
  const order = (name) => taskRows(r).filter((t) => t.parent === `heron-count#${name}`).map((t) => t.id);
  assert.deepEqual(order("M5 · Maps and regions"), ["RD-47", "RD-53", "RD-23", "RD-24", "RD-54"]);
  assert.deepEqual(order("M2 · Data").slice(0, 4), ["RD-8", "RD-32", "RD-33", "RD-9"]);

  // live rows sort the same way: by start, a tie keeps the listed order, a row with no start goes last
  const p = liveProject([
    task("UI-1", "complete", { started: heron(11, 28, 10, 0), finished: heron(11, 28, 11, 0) }),
    task("UI-2", "planned"),
    task("UI-3", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 28, 9, 30) }),
    task("UI-4", "complete", { started: heron(11, 28, 10, 0), finished: heron(11, 28, 10, 5) }),
    task("UI-5", "complete", { finished: heron(11, 28, 10, 5) }),
    task("UI-6", "in_progress", { started: heron(11, 28, 9, 45) }),
  ]);
  const live = ganttRows(p, { source: "live", now: heron(12, 1, 0, 0), expanded: null });
  assert.deepEqual(taskRows(live).map((t) => t.id), ["UI-3", "UI-6", "UI-1", "UI-4", "UI-2", "UI-5"]);
});

// ---- SA-26: the Roadmap scale, the planned set, and the view's default windows ----------------------------------------
// New exports are read through the namespace, so a missing one fails on an assertion of its own and not on the import.
const GM = await import("../mods/sara/core/gantt-model.js");
const groupRows = (r) => r.rows.filter((x) => x.kind === "group" && x.label !== "Milestones");
const roadmap = (o = {}) => build({ scale: "roadmap", ...o });
const VIEW_MIN = Date.UTC(1971, 0, 1);
const VIEW_MAX = Date.UTC(2200, 0, 1);

test("gantt: roadmap groups only", () => {
  const r = roadmap();
  assert.equal(r.scale, "roadmap", "the result names its scale");
  assert.equal(r.state, "ok");
  // the Heron snapshot: the 8 report groups, no task rows (the catch-all "Ungrouped" has nothing to draw, so it has no row)
  assert.deepEqual(groupRows(r).map((g) => g.label), GROUPS);
  assert.equal(groupRows(r).length, 8);
  assert.equal(r.rows.filter((x) => x.kind === "task").length, 0);
  // the same keys as Sprint, so a selection or a fold means the same thing in both
  const sprint = build({ expanded: null });
  assert.deepEqual(groupRows(r).map((g) => g.key), groupRows(sprint).slice(0, 8).map((g) => g.key));
  // a group row is not a fold: a closed set of groups changes nothing, and the row has no chevron state
  const closed = roadmap({ expanded: new Set() });
  assert.deepEqual(groupRows(closed).map((g) => g.key), groupRows(r).map((g) => g.key));
  assert.ok(groupRows(r).every((g) => g.expanded === null && g.parent === null && g.depth === 1));
  // the rows the chart cannot draw stay listed, and the counts still cover every task
  assert.equal(r.unscheduled.length, 9);
  assert.equal(r.counts.tasks, 73);
  assert.equal(r.counts.bars, 64);
  // the filter still picks a group
  assert.deepEqual(groupRows(roadmap({ filter: "M1 · Foundations" })).map((g) => g.label), ["M1 · Foundations"]);
  // the default scale is Sprint, and an unknown one is Sprint too
  assert.equal(build().scale, "sprint");
  assert.equal(build({ scale: "decade" }).scale, "sprint");
  assert.ok(build({ scale: "decade" }).rows.some((x) => x.kind === "task"));
  // a live group with no task that has a date still has its row, with no bar; a project without groups has no rows
  const live = liveProject([task("UI-1", "planned"), task("UI-2", "planned")]);
  const lr = ganttRows(live, { scale: "roadmap", source: "live", now: NOW });
  assert.deepEqual(groupRows(lr).map((g) => ({ label: g.label, bar: g.bar })), [{ label: "Interface", bar: null }]);
  assert.deepEqual(ganttRows({ id: "x", tz: HERON }, { scale: "roadmap", source: "live", now: NOW }).rows, []);
  // a live task no group lists lands in "Ungrouped", and the roadmap keeps that row when it has a bar to show
  const stray = liveProject([task("UI-1", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 28, 10, 0) })], { groups: [] });
  assert.deepEqual(groupRows(ganttRows(stray, { scale: "roadmap", source: "live", now: NOW })).map((g) => g.label), ["Ungrouped"]);
});

test("gantt: roadmap filtered to Ungrouped keeps its row", () => {
  // the owner picked the catch-all from the menu: its row is there though none of its 7 tasks has a bar
  const r = roadmap({ filter: "~ungrouped" });
  assert.deepEqual(groupRows(r).map((g) => ({ label: g.label, bar: g.bar })), [{ label: "Ungrouped", bar: null }]);
  assert.equal(r.rows.filter((x) => x.kind === "milestone").length, SNAP.events.length, "the diamonds stay");
  assert.equal(r.unscheduled.length, 7, "its 7 tasks are listed under the chart");
  assert.deepEqual(r.counts, { tasks: 7, bars: 0 });
  // not filtered, the catch-all with nothing to draw still has no row
  assert.ok(!groupRows(roadmap()).some((g) => g.label === "Ungrouped"));
});

test("gantt: clampRange gives the fallback under 1 ms and keeps exactly 1 ms", () => {
  const fb = windowAround(NOW);
  assert.deepEqual(clampRange({ startMs: 0, endMs: 1e-300 }, fb), fb);
  assert.deepEqual(clampRange({ startMs: NOW, endMs: NOW + 0.5 }, fb), fb);
  assert.deepEqual(clampRange({ startMs: NOW, endMs: NOW + 1 }, fb), { startMs: NOW, endMs: NOW + 1 });
});

test("gantt: roadmap rollup spans children", () => {
  const r = roadmap();
  assert.equal(r.scale, "roadmap", "the result names its scale");
  const sprint = build({ expanded: null });
  for (const g of SNAP.groups) {
    const kids = SNAP.tasks.filter((t) => g.ids.includes(t.id) && measured(t));
    const row = groupRows(r).find((x) => x.label === g.name);
    assert.ok(row, `${g.name} has a row`);
    // the earliest child start to the latest child finish, from the snapshot's own strings
    assert.deepEqual(row.bar, { startMs: Math.min(...kids.map((t) => Date.parse(t.started))), endMs: Math.max(...kids.map((t) => Date.parse(t.finished))), open: false, reversed: false }, g.name);
    assert.deepEqual(row.bar, groupRows(sprint).find((x) => x.label === g.name).bar, `${g.name}: Sprint and Roadmap draw one span`);
  }
  // the fit is the same range as Sprint's: every group's bar lies inside it
  assert.deepEqual(r.range, sprint.range);
  assert.ok(groupRows(r).every((g) => g.bar.startMs >= r.range.startMs && g.bar.endMs <= r.range.endMs));

  // a running child carries the group to the clock, and a planned child with a start only adds nothing
  const p = liveProject([
    task("UI-1", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 28, 11, 40) }),
    task("UI-2", "in_progress", { started: heron(12, 1, 8, 5) }),
    task("UI-3", "planned", { started: heron(12, 3, 8, 0) }),
  ]);
  const now = heron(12, 1, 12, 0);
  const live = ganttRows(p, { scale: "roadmap", source: "live", now });
  assert.deepEqual(groupRows(live).map((g) => g.bar), [{ startMs: heron(11, 28, 9, 0), endMs: now, open: false, reversed: false }]);
  // a filter recomputes it: the group alone, and the fit follows
  const two = { ...p, groups: [...p.groups, { id: "OPS", code: "OPS", name: "Ops", taskIds: [] }] };
  const only = ganttRows(two, { scale: "roadmap", source: "live", now, filter: "OPS" });
  assert.deepEqual(groupRows(only).map((g) => [g.label, g.bar]), [["Ops", null]]);
  assert.equal(only.range, null);
});

test("gantt: roadmap keeps milestones", () => {
  const r = roadmap();
  assert.equal(r.scale, "roadmap", "the result names its scale");
  const diamonds = r.rows.filter((x) => x.kind === "milestone");
  assert.deepEqual(diamonds.map((m) => m.milestone.label), SNAP.events.map((e) => e.label));
  assert.deepEqual(diamonds.map((m) => m.milestone.ms), SNAP.events.map((e) => Date.parse(e.at)));
  assert.equal(r.rows[0].label, "Milestones", "the diamonds' group stays at the top");
  assert.equal(r.rows[0].expanded, true, "and it still folds");
  assert.deepEqual(roadmap({ expanded: new Set() }).rows.filter((x) => x.kind === "milestone"), [], "folded: the head alone");
  assert.equal(r.groupKeys.length, 10, "the fold keys are Sprint's");
  // live: answered gates and the store's milestones, as in Sprint; a group filter does not hide them
  const p = liveProject([task("UI-1", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 28, 11, 0) })], {
    needs: [{ key: "a", done: true, text: "Fuzzy search or prefix only?", answeredAt: heron(11, 30, 10, 0), taskIds: [], blocks: [] }],
    milestones: [{ ms: heron(12, 8, 0, 0), label: "Release window opens", kind: "milestone" }],
  });
  p.groups.push({ id: "OPS", code: "OPS", name: "Ops", taskIds: [] });
  const live = ganttRows(p, { scale: "roadmap", source: "live", now: heron(12, 1, 12, 0), filter: "OPS" });
  assert.deepEqual(live.rows.filter((x) => x.kind === "milestone").map((m) => m.milestone.kind), ["gate", "milestone"]);
  assert.equal(live.rows.filter((x) => x.kind === "task").length, 0);
  // the fit covers the diamonds
  assert.equal(live.range.endMs >= heron(12, 8, 0, 0), true);
});

// A live project with planned dates. UI-1..UI-6: a full planned span, start only, finish only, none, reversed, and a field
// the model never set (SA-16's `planned` can be missing or null).
function plannedProject() {
  const tasks = [
    task("UI-1", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 28, 11, 0), planned: { start: heron(12, 2, 9, 0), finish: heron(12, 4, 17, 0) } }),
    task("UI-2", "in_progress", { started: heron(11, 29, 9, 0), planned: { start: heron(12, 5, 9, 0), finish: null } }),
    task("UI-3", "planned", { planned: { start: null, finish: heron(12, 9, 9, 0) } }),
    task("UI-4", "planned", { planned: null }),
    task("UI-5", "blocked", { planned: { start: heron(12, 8, 9, 0), finish: heron(12, 6, 9, 0) } }),
    task("UI-6", "planned", { started: heron(11, 30, 9, 0), finished: heron(11, 30, 10, 0) }),
  ];
  for (const t of tasks) if (t.id === "UI-6") delete t.planned;
  return liveProject(tasks);
}

test("gantt: the drawn set picks actual or planned bars", () => {
  const p = plannedProject();
  const now = heron(12, 1, 12, 0);
  const run = (o = {}) => ganttRows(p, { source: "live", now, expanded: null, ...o });
  const planned = run({ drawn: "planned" });
  assert.equal(planned.drawn, "planned", "the result names the set it draws");
  assert.equal(run().drawn, "actual", "actual is the default");
  assert.equal(run({ drawn: "elsewhere" }).drawn, "actual");

  // Actual (the default) is today's chart: the planned dates change nothing, whether the field is set, null or missing
  const stripped = liveProject(p.tasks.map(({ planned: _p, ...t }) => t));
  const same = (a, b) => assert.deepEqual(a.rows.map(({ planned: _x, ...x }) => x), b.rows.map(({ planned: _x, ...x }) => x));
  same(run(), ganttRows(stripped, { source: "live", now, expanded: null }));
  assert.deepEqual(run().unscheduled, ganttRows(stripped, { source: "live", now, expanded: null }).unscheduled);
  assert.deepEqual(rowOf(run(), "UI-2").bar, { startMs: heron(11, 29, 9, 0), endMs: now, open: true, reversed: false });

  // Planned: each task's planned bar, never open
  assert.deepEqual(rowOf(planned, "UI-1").bar, { startMs: heron(12, 2, 9, 0), endMs: heron(12, 4, 17, 0), open: false, reversed: false });
  assert.equal(rowOf(planned, "UI-2").bar, null, "a start with no finish has no bar");
  assert.equal(rowOf(planned, "UI-3").bar, null);
  assert.equal(rowOf(planned, "UI-4").bar, null, "no planned dates, no bar");
  assert.equal(rowOf(planned, "UI-6").bar, null, "a task with no `planned` field has no bar, even with actual dates");
  assert.deepEqual(rowOf(planned, "UI-5").bar, { startMs: heron(12, 8, 9, 0), endMs: heron(12, 8, 9, 0), open: false, reversed: true }, "a reversed span is a mark at its start, flagged");
  // the row keeps the planned bar beside the drawn one
  assert.deepEqual(rowOf(run(), "UI-1").planned, rowOf(planned, "UI-1").bar);
  assert.equal(rowOf(run(), "UI-4").planned, null);

  // every task without a planned bar is listed for this set, with the reason (rows follow the planned start: UI-5 is third)
  assert.deepEqual(planned.unscheduled.map((u) => [u.id, u.reasonKind]), [["UI-2", "start-only"], ["UI-5", "blocked"], ["UI-3", "finish-only"], ["UI-4", "no-dates"], ["UI-6", "no-dates"]]);
  const why = Object.fromEntries(planned.unscheduled.map((u) => [u.id, u.reason]));
  assert.equal(why["UI-2"], "Planned start 5 Dec 09:00 · no planned finish time");
  assert.equal(why["UI-3"], "Planned finish 9 Dec 09:00 · no planned start time");
  assert.equal(why["UI-4"], "No planned dates");
  assert.equal(why["UI-6"], "No planned dates");
  assert.equal(planned.unscheduled.find((u) => u.id === "UI-5").reason, "Blocked", "a blocked row with a bar is listed as blocked");
  assert.equal(planned.counts.bars, 2);
  assert.equal(planned.counts.tasks, 6);
  // blocked and unscheduled together
  const blocked = ganttRows(liveProject([task("UI-9", "blocked", { planned: { start: null, finish: null } })]), { source: "live", now, drawn: "planned" });
  assert.equal(blocked.unscheduled[0].reason, "Blocked · no planned dates");

  // the group's span and the fit follow the set drawn
  const g = (r) => r.rows.find((x) => x.kind === "group" && x.label === "Interface");
  assert.deepEqual(g(planned).bar, { startMs: heron(12, 2, 9, 0), endMs: heron(12, 8, 9, 0), open: false, reversed: false });
  assert.equal(planned.range.startMs <= heron(12, 2, 9, 0) && planned.range.endMs >= heron(12, 8, 9, 0), true);
  assert.ok(planned.range.startMs > heron(12, 1, 0, 0), "the fit leaves the actual dates out");
  assert.ok(run().range.endMs < heron(12, 2, 0, 0), "and the actual fit leaves the planned dates out");

  // planned dates are not open: a running task with a planned start only has no bar
  assert.equal(rowOf(planned, "UI-2").bar, null);

  // rows follow the set drawn: by planned start, rows with none last
  const order = ganttRows(liveProject([
    task("A-1", "planned", { planned: { start: heron(12, 5, 9, 0), finish: heron(12, 6, 9, 0) } }),
    task("A-2", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 28, 10, 0) }),
    task("A-3", "planned", { planned: { start: heron(12, 3, 9, 0), finish: heron(12, 4, 9, 0) } }),
  ]), { source: "live", now, drawn: "planned" });
  assert.deepEqual(taskRows(order).map((t) => t.id), ["A-3", "A-1", "A-2"]);

  // odd planned values are no dates: the bar is missing, nothing throws, and no row is invented
  for (const odd of [{ start: NaN, finish: Infinity }, { start: "x", finish: {} }, { start: 1e308, finish: -1e308 }, { start: 8.64e15 + 1, finish: 0 }, "x", 7, [], { start: heron(12, 2, 9, 0) }]) {
    const r = ganttRows(liveProject([task("O-1", "planned", { planned: odd })]), { source: "live", now, drawn: "planned" });
    assert.equal(rowOf(r, "O-1").bar, null, JSON.stringify(odd));
    assert.equal(r.unscheduled.length, 1);
  }

  // the report snapshot has no planned dates: every row is unscheduled for this set, and the state is still ok
  const snap = build({ drawn: "planned" });
  assert.equal(snap.drawn, "planned");
  assert.equal(snap.state, "ok");
  assert.equal(snap.counts.bars, 0);
  assert.equal(snap.unscheduled.length, 73);
  assert.equal(snap.range?.startMs <= snap.rows.find((x) => x.kind === "milestone").milestone.ms, true, "the diamonds still give a fit");
});

test("gantt: roadmap rollup follows the drawn set", () => {
  const p = plannedProject();
  const now = heron(12, 1, 12, 0);
  const r = ganttRows(p, { scale: "roadmap", drawn: "planned", source: "live", now });
  assert.equal(r.scale, "roadmap");
  assert.equal(r.drawn, "planned");
  assert.deepEqual(r.rows.filter((x) => x.kind === "task"), []);
  assert.deepEqual(groupRows(r).map((g) => g.bar), [{ startMs: heron(12, 2, 9, 0), endMs: heron(12, 8, 9, 0), open: false, reversed: false }]);
  // and Actual draws the actual dates of the same project
  const a = ganttRows(p, { scale: "roadmap", drawn: "actual", source: "live", now });
  assert.deepEqual(groupRows(a).map((g) => g.bar), [{ startMs: heron(11, 28, 9, 0), endMs: now, open: false, reversed: false }]);
  // no planned date anywhere: the row stays, with no bar
  const none = ganttRows(liveProject([task("UI-1", "complete", { started: heron(11, 28, 9, 0), finished: heron(11, 28, 10, 0) })]), { scale: "roadmap", drawn: "planned", source: "live", now });
  assert.deepEqual(groupRows(none).map((g) => g.bar), [null]);
  assert.equal(none.range, null);
});

test("gantt: scales set the default window and the zoom floor", () => {
  assert.equal(typeof GM.viewFor, "function", "gantt-model.js exports viewFor");
  assert.equal(typeof GM.SCALES, "object", "gantt-model.js exports SCALES");
  const span = (r) => r.endMs - r.startMs;
  // nothing to fit: Sprint shows a week around the clock (days), Roadmap half a year (weeks and months)
  assert.equal(span(GM.viewFor("sprint", null, NOW)), 7 * DAY);
  assert.equal(span(GM.viewFor("roadmap", null, NOW)), 26 * 7 * DAY);
  assert.equal(GM.viewFor("roadmap", null, NOW).startMs + 13 * 7 * DAY, NOW, "centred on the clock");
  // a fit is kept in Sprint; in Roadmap it is at least two weeks, around the fit's centre
  const fit = { startMs: NOW - 2 * DAY, endMs: NOW + DAY };
  assert.deepEqual(GM.viewFor("sprint", fit, NOW), fit);
  assert.deepEqual(GM.viewFor("roadmap", fit, NOW), { startMs: NOW - DAY / 2 - 7 * DAY, endMs: NOW - DAY / 2 + 7 * DAY });
  const wide = { startMs: NOW - 90 * DAY, endMs: NOW + 90 * DAY };
  assert.deepEqual(GM.viewFor("roadmap", wide, NOW), wide);
  // whatever the clock or the fit, the window is inside the dates the chart may show and no wider than 50 years
  for (const scale of ["sprint", "roadmap"]) {
    for (const [fitIn, centre] of [[null, Date.UTC(1960, 0, 1)], [null, 8.64e15], [null, NaN], [null, Date.UTC(2500, 0, 1)], [{ startMs: NaN, endMs: 1 }, NOW], [{ startMs: 0, endMs: 1e300 }, NOW], [{ startMs: Date.UTC(1900, 0, 1), endMs: Date.UTC(2300, 0, 1) }, NOW]]) {
      const w = GM.viewFor(scale, fitIn, centre);
      assert.ok(w.startMs >= VIEW_MIN && w.endMs <= VIEW_MAX && span(w) > 0 && span(w) <= MAX_SPAN_MS, `${scale} ${JSON.stringify(fitIn)} ${centre}: ${JSON.stringify(w)}`);
    }
  }
  // zoom in stops at an hour in Sprint and at two weeks in Roadmap; zoom out stops at 50 years in both
  for (const [scale, floor] of [["sprint", H], ["roadmap", 14 * DAY]]) {
    let r = { startMs: NOW - 30 * DAY, endMs: NOW + 30 * DAY };
    for (let i = 0; i < 80; i++) r = zoomView(r, 0.5, (r.startMs + r.endMs) / 2, undefined, scale);
    assert.equal(span(r), floor, `${scale}: zoom in stops at ${floor / H} h`);
    for (let i = 0; i < 80; i++) r = zoomView(r, 2, (r.startMs + r.endMs) / 2, undefined, scale);
    assert.ok(span(r) <= MAX_SPAN_MS && span(r) > 49 * 365.25 * DAY, `${scale}: zoom out stops at 50 years`);
    assert.ok(r.startMs >= VIEW_MIN && r.endMs <= VIEW_MAX);
  }
  // a Roadmap window that is already narrower (a Sprint zoom carried over) widens to the floor, never shrinks further
  const narrow = zoomView({ startMs: NOW, endMs: NOW + 3 * H }, 2, NOW, undefined, "roadmap");
  assert.equal(span(narrow), 14 * DAY);
});

test("gantt: zoomView and panView default to a window inside 1971-2200", () => {
  // no fallback given: unusable input gives the default window, which the view's own dates contain
  const bad = [undefined, null, {}, { startMs: NaN, endMs: NaN }, { startMs: 5, endMs: 1 }, { startMs: -Infinity, endMs: Infinity }, { startMs: 1e300, endMs: 1e301 }];
  for (const r of bad) {
    const z = zoomView(r, 3, NaN);
    const p = panView(r, 1000);
    for (const [what, w] of [["zoomView", z], ["panView", p]]) {
      assert.ok(Number.isFinite(w.startMs) && Number.isFinite(w.endMs), `${what}(${JSON.stringify(r)}) is finite`);
      assert.ok(w.startMs >= VIEW_MIN && w.endMs <= VIEW_MAX, `${what}(${JSON.stringify(r)}) = ${new Date(w.startMs).toISOString()}..${new Date(w.endMs).toISOString()} is inside 1971-2200`);
      assert.equal(w.endMs - w.startMs, 7 * DAY, `${what}: a week`);
    }
  }
  // a fallback the caller gives still wins
  const fb = windowAround(NOW);
  assert.deepEqual(zoomView(null, 3, NOW, fb), fb);
  assert.deepEqual(panView(null, 3, fb), fb);
  // the default is not shared: changing one result changes no other
  const a = zoomView(null, 3, NOW);
  a.startMs = 0;
  assert.notEqual(zoomView(null, 3, NOW).startMs, 0);
});

test("gantt: roadmap and planned input returns at once", () => {
  const { out, ms } = hostileChild(`
const task = (id, over = {}) => ({ key: "p:" + id, id, title: id, status: "todo", delivery: "planned", group: "G", started: null, finished: null,
  earliestStart: null, risk: null, deps: [], gates: [], source: {}, conflicts: [], ...over });
const odd = [NaN, Infinity, -Infinity, "x", null, undefined, {}, 1e308, -1e308, 8.64e15 + 1, 8.64e15, -8.64e15];
// ten thousand groups, each with a few tasks whose planned dates are hostile; some groups have no dated child
const tasks = [];
const groups = [];
for (let i = 0; i < 10000; i++) {
  const ids = [];
  for (let k = 0; k < 2; k++) {
    const id = "T-" + i + "-" + k;
    ids.push(id);
    const pick = (i + k) % 6;
    tasks.push(task(id, {
      delivery: ["planned", "in_progress", "in_review", "complete", "blocked"][(i + k) % 5],
      started: pick === 0 ? odd[i % odd.length] : 1.7e12 + i * 6e4,
      planned: [null, undefined, "x", { start: odd[i % odd.length], finish: odd[(i + 5) % odd.length] }, { start: 1.7e12 + i * 6e4, finish: 1.7e12 - i * 6e4 }, { start: 1.7e12, finish: 1.7e12 + 864e5 * (i % 400) }][pick],
    }));
  }
  groups.push({ id: "G" + (i % 9000), code: null, name: "G" + i, taskIds: i % 7 === 0 ? [] : ids });
}
groups.push(null, "x", { taskIds: "x" }, { id: 5, taskIds: [null, undefined, "T-1-0"] });
const p = { id: "p", name: "P", tz: HERON, groups, tasks, needs: [], milestones: [{ ms: 1.7e12, label: "m" }] };
const out = {};
const t0 = performance.now();
for (const drawn of ["actual", "planned"]) {
  const r = g.ganttRows(p, { scale: "roadmap", drawn, source: "live", now: NaN, expanded: null });
  const view = typeof g.viewFor === "function" ? g.viewFor("roadmap", r.range, NaN) : {};
  out[drawn] = { rows: r.rows.length, tasks: r.rows.filter((x) => x.kind === "task").length, bars: r.rows.filter((x) => x.kind === "group" && x.bar).length,
    finite: r.rows.every((x) => !x.bar || (Number.isFinite(x.bar.startMs) && Number.isFinite(x.bar.endMs))), viewOk: Number.isFinite(view.startMs) && Number.isFinite(view.endMs) && view.endMs > view.startMs,
    state: r.state, unscheduled: r.unscheduled.length };
}
// missing groups: tasks only, no groups at all, groups of the wrong type
const loose = [{ id: "p", tz: HERON, tasks }, { id: "p", tz: HERON, tasks, groups: "x" }, { id: "p", tz: HERON, groups: [{ id: "G", taskIds: ["a"] }] }, null, undefined, {}];
out.loose = loose.map((q) => ["roadmap", "sprint"].map((scale) => ["planned", "actual"].map((drawn) => g.ganttRows(q, { scale, drawn, source: "live", now: 1.7e12 }).state)).flat()).flat();
out.took = performance.now() - t0;
console.log(JSON.stringify(out));`);
  for (const drawn of ["actual", "planned"]) {
    const o = out[drawn];
    assert.equal(o.state, "ok", drawn);
    assert.equal(o.tasks, 0, `${drawn}: groups only`);
    assert.ok(o.rows > 9000, `${drawn}: ${o.rows} rows`);
    assert.ok(o.finite && o.viewOk, `${drawn}: every bar and the window are finite`);
  }
  assert.ok(out.planned.bars > 0 && out.planned.bars < out.planned.rows, "some groups have a planned bar and some have none");
  assert.ok(out.loose.every((s) => s === "ok"), "odd projects still give rows");
  assert.ok(out.took < 4000, `built in ${out.took.toFixed(0)} ms (bound 4000; child process ${ms.toFixed(0)} ms, cap 10000)`);
});
