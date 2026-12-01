// roles/gantt.js and roles/gantt/* laid out against GPUI stand-ins: every builder call is recorded with its name, `when`
// runs its body, and handlers can be called. A render that throws, or draws a mark in the wrong colour, fails here.
// (Real pixels and Herdr's zoom need the live window; see the SA-15 report.)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STUBS = { herdr: new Set(), "gpui-kit": new Set(), "gpui-base": new Set() };
const MOD = join(dirname(fileURLToPath(import.meta.url)), "../mods/sara");
(function scan(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) scan(p);
    else if (e.name.endsWith(".js")) {
      for (const m of readFileSync(p, "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*"(herdr|gpui-kit|gpui-base)"/g)) {
        for (const n of m[1].split(",")) if (n.trim()) STUBS[m[2]].add(n.trim().split(/\s+as\s+/)[0]);
      }
    }
  }
})(MOD);

registerHooks({
  resolve(spec, ctx, next) {
    return spec in STUBS ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    if (!url.startsWith("stub:")) return next(url, ctx);
    const names = [...STUBS[url.slice(5)]];
    // a stub is callable and answers `.new(...)`, `.vertical(...)` and the like with another node
    const body = names
      .map((n) =>
        url === "stub:herdr"
          ? `export const ${n} = (...a) => (globalThis.__herdr?.[${JSON.stringify(n)}] ?? (() => undefined))(...a);`
          : `export const ${n} = globalThis.__stub(${JSON.stringify(n)});`,
      )
      .join("\n");
    return { format: "module", source: body, shortCircuit: true };
  },
});

// A chainable node that remembers every call as [name, args] and every argument, flat; `when(cond, fn)` runs `fn` when
// `cond` holds.
function node(calls = []) {
  const args = calls.flatMap(([, a]) => a);
  const self = new Proxy(() => {}, {
    get: (_t, k) => {
      if (k === "__args") return calls.flatMap(([, a]) => a);
      if (k === "__calls") return calls;
      if (typeof k === "symbol") return undefined;
      if (k === "when") return (cond, fn) => (cond && fn(self), self);
      return (...a) => (calls.push([k, a]), self);
    },
    apply: (_t, _this, a) => node([["", a]]),
  });
  void args;
  return self;
}
globalThis.__stub = (name) =>
  new Proxy(() => {}, {
    get: (_t, k) => (typeof k === "symbol" ? undefined : (...a) => node([[`${name}.${k}`, a]])),
    apply: (_t, _this, a) => node([[name, a]]),
  });

const texts = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (typeof v === "function" && v.__calls) texts(v.__args, out);
  return out;
};
const isNode = (v) => typeof v === "function" && Array.isArray(v.__calls);
// Every recorded node, however deep, for which `pred(node)` holds.
function findNodes(v, pred, out = []) {
  if (isNode(v)) {
    if (pred(v)) out.push(v);
    findNodes(v.__args, pred, out);
  } else if (Array.isArray(v)) v.forEach((x) => findNodes(x, pred, out));
  return out;
}
const called = (n, name, ...want) => n.__calls.some(([k, a]) => k === name && want.every((w, i) => a[i] === w));
const hexes = (tree) => new Set(findNodes(tree, () => true).flatMap((n) => n.__args.filter((a) => typeof a === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(a))));
const allCalls = (tree, name) => findNodes(tree, (n) => n.__calls.some(([k]) => k === name));

// WCAG contrast of two #rrggbb colours.
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = (hex) => rgb(hex).reduce((sum, v, i) => sum + [0.2126, 0.7152, 0.0722][i] * ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4), 0);
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const { default: gantt, units } = await import("../mods/sara/roles/gantt.js");
const { chartCell, gridLayer } = await import("../mods/sara/roles/gantt/chart.js");
const { controls, legend } = await import("../mods/sara/roles/gantt/controls.js");
const { LABEL_W, deliveryColor, labelCell } = await import("../mods/sara/roles/gantt/rows.js");
const { ROW_H, barGeometry } = await import("../mods/sara/core/gantt-model.js");
const { makeScale } = await import("../mods/sara/core/timeline.js");
const { tokens } = await import("../mods/sara/ui/tokens.js");
const { getWorkspace, resetWorkspace } = await import("../mods/sara/adapters/workspace.js");
const { makeNodeHost } = await import("./helpers/host.mjs");
const { CHECK_MODEL } = await import("../mods/sara/data/check-model.js");

const HERON_SNAP = JSON.parse(readFileSync(join(MOD, "../../test/fixtures/snapshots/heron-count-2026-12-01T0459.json"), "utf8"));
const NOW = Date.UTC(2026, 11, 1, 1, 0);
const DAY = 86400000;
const H = 3600000;
const HARBOR = CHECK_MODEL.projects[0];
const cx = { notify() {}, stop_propagation() {}, focus_handle: () => ({ is_focused: () => false, focus() {} }) };
const THEMES = [["dark", true], ["light", false]];

const bare = (over = {}) => ({ ...HARBOR, id: "bare", name: "Bare", tz: { name: "UTC", offsetMin: 0 }, source: { state: "none", asOfMs: null, error: null }, hasSnapshot: false, groups: [], tasks: [], needs: [], milestones: [], ...over });

// Renders the Gantt on the check workspace; `view` and `ws` stay for further renders and handler calls.
function setup({ sel = {}, project = bare(), snapshot = null, now = NOW, dark = true } = {}) {
  resetWorkspace();
  const host = makeNodeHost({ checking: true, home: "/Users/owner", now: () => now });
  const ws = getWorkspace(host);
  ws.model = { ...CHECK_MODEL, projects: [project] };
  ws.snapshot = () => snapshot;
  globalThis.__herdr = { shared: (k) => (k === "sara.sel" ? sel : undefined), settings: () => ({ dark }), setShared() {} };
  const view = { host, s: {} };
  gantt.init(view, {}, cx);
  return { view, ws, render: () => gantt.render(view, cx) };
}
const snapView = (over = {}) => setup({ sel: { projectId: "bare", source: "snapshot" }, project: bare({ hasSnapshot: true }), snapshot: HERON_SNAP, ...over });

test("gantt view: the heron snapshot renders with the count, its bound and a legend of every kind drawn", () => {
  const { render } = snapView();
  const tree = render();
  const text = texts(tree).join("\n");
  assert.ok(text.includes("9 of 73 tasks"), "the unscheduled count shows its bound");
  assert.ok(text.includes("64 of 73 tasks timed"));
  const c = tokens(true);
  const key = legend(c);
  const words = texts(key).join("|");
  for (const want of ["Done", "Running", "In review", "Ready", "Blocked", "Planned", "Group span", "Now / as of", "Earliest start", "Milestone", "Open end", "Ends before it starts"]) {
    assert.ok(words.includes(want), `the legend names "${want}"`);
  }
  // every delivery colour the chart draws has a swatch of its own colour
  const swatches = hexes(key);
  for (const d of ["complete", "in_progress", "in_review", "ready", "blocked", "planned"]) assert.ok(swatches.has(deliveryColor(c, d)), `a swatch for ${d}`);
  assert.ok(swatches.has(c.red), "the reversed mark is drawn in red");
  assert.ok(swatches.has(c.ink), "the open end is an ink post");
});

test("gantt view: marks that carry meaning are amber, never gold, and clear 3:1 in both themes", () => {
  const start = Date.UTC(2026, 10, 28);
  for (const [name, dark] of THEMES) {
    const c = tokens(dark);
    const scale = makeScale({ startMs: start, endMs: start + 4 * DAY, widthPx: 960 });
    const mile = { key: "m", kind: "milestone", depth: 2, label: "Dashboard live", milestone: { ms: start + DAY, label: "Dashboard live", kind: "event" }, bar: null, marker: null, delivery: null, deps: [], id: null };
    const line = gridLayer(c, scale, [], start + 2 * DAY);
    const cell = chartCell(mile, { c, scale, range: { startMs: start, endMs: start + 4 * DAY }, plan: [], index: 0 });
    const label = labelCell(mile, { selected: false, cursor: false }, c);
    const key = legend(c);
    for (const [what, tree] of [["the now line", line], ["the diamond", cell], ["its label row", label], ["the legend", key]]) {
      assert.ok(!hexes(tree).has(c.gold), `${name}: ${what} does not use gold`);
    }
    assert.ok(findNodes(line, (n) => called(n, "w", 2) && called(n, "bg", c.amber)).length === 1, `${name}: the line is a 2 px amber post`);
    assert.ok(hexes(cell).has(c.amber), `${name}: the diamond is amber`);
    for (const bg of [c.stage, c.side]) assert.ok(ratio(c.amber, bg) >= 3, `${name}: amber on ${bg} is ${ratio(c.amber, bg).toFixed(2)}:1 (bound 3)`);
  }
});

test("gantt view: the continuation marks sit on the stage colour", () => {
  const start = Date.UTC(2026, 10, 28);
  for (const [name, dark] of THEMES) {
    const c = tokens(dark);
    const scale = makeScale({ startMs: start, endMs: start + DAY, widthPx: 960 });
    const row = { key: "t", kind: "task", depth: 2, label: "t", id: "T-1", delivery: "complete", bar: { startMs: start - DAY, endMs: start + 2 * DAY, open: false, reversed: false }, marker: null, deps: [] };
    const cell = chartCell(row, { c, scale, range: { startMs: start, endMs: start + DAY }, plan: [], index: 0 });
    for (const mark of ["‹", "›"]) {
      const nodes = findNodes(cell, (n) => n.__args.includes(mark));
      assert.equal(nodes.length, 1, `${mark} is drawn once`);
      assert.ok(called(nodes[0], "bg", c.stage) && called(nodes[0], "px", 2), `${name}: ${mark} has its own stage-coloured background with 2 px padding`);
      assert.ok(ratio(c.ink, c.stage) >= 4.5, `${name}: ink on stage is ${ratio(c.ink, c.stage).toFixed(2)}:1 (bound 4.5)`);
    }
  }
});

test("gantt view: an open end is a 2 px ink post past a bar with no opacity", () => {
  const start = Date.UTC(2026, 10, 28);
  for (const [name, dark] of THEMES) {
    const c = tokens(dark);
    const scale = makeScale({ startMs: start, endMs: start + 10 * H, widthPx: 1000 });
    const bar = { startMs: start + 2 * H, endMs: start + 6 * H, open: true, reversed: false };
    for (const delivery of ["in_progress", "in_review"]) {
      const cell = chartCell({ key: "t", kind: "task", depth: 2, label: "t", id: "T-1", delivery, bar, marker: null, deps: [] }, { c, scale, range: { startMs: start, endMs: start + 10 * H }, plan: [], index: 0 });
      assert.equal(allCalls(cell, "opacity").length, 0, `${name} ${delivery}: the bar has no opacity`);
      assert.ok(!hexes(cell).has(c.gold), `${name} ${delivery}: no gold border`);
      const g = barGeometry(bar, scale);
      const posts = findNodes(cell, (n) => called(n, "bg", c.ink) && called(n, "w", 2));
      assert.equal(posts.length, 1, `${name} ${delivery}: one ink post`);
      assert.ok(called(posts[0], "left", g.x + g.w), "just past the bar's end, on the stage");
      assert.ok(ratio(c.ink, c.stage) >= 3, `${name} ${delivery}: the post on the stage is ${ratio(c.ink, c.stage).toFixed(2)}:1 (bound 3)`);
    }
  }
});

test("gantt view: a reversed bar is an outline, 1 px red, with no fill", () => {
  const start = Date.UTC(2026, 10, 28);
  const c = tokens(true);
  const scale = makeScale({ startMs: start, endMs: start + 10 * H, widthPx: 1000 });
  const bar = { startMs: start + 4 * H, endMs: start + 4 * H, open: false, reversed: true };
  const cell = chartCell({ key: "t", kind: "task", depth: 2, label: "t", id: "T-1", delivery: "complete", bar, marker: null, deps: [] }, { c, scale, range: { startMs: start, endMs: start + 10 * H }, plan: [], index: 0 });
  const outlined = findNodes(cell, (n) => called(n, "border", 1) && called(n, "border_color", c.red));
  assert.equal(outlined.length, 1, "one outlined bar");
  assert.ok(!called(outlined[0], "bg"), "no fill");
  assert.ok(!hexes(cell).has(deliveryColor(c, "complete")), "the delivery colour is not drawn");
  // an ordinary bar keeps its fill
  const plain = chartCell({ key: "t", kind: "task", depth: 2, label: "t", id: "T-1", delivery: "complete", bar: { ...bar, endMs: start + 6 * H, reversed: false }, marker: null, deps: [] }, { c, scale, range: { startMs: start, endMs: start + 10 * H }, plan: [], index: 0 });
  assert.ok(findNodes(plain, (n) => called(n, "bg", deliveryColor(c, "complete"))).length === 1);
});

test("gantt view: the selected row's id text is the body colour", () => {
  for (const [name, dark] of THEMES) {
    const c = tokens(dark);
    const row = { key: "t", kind: "task", depth: 2, label: "A title", id: "UI-2", delivery: "complete", bar: null, marker: null, deps: [] };
    const idOf = (st) => findNodes(labelCell(row, st, c), (n) => n.__args.includes("UI-2"))[0];
    assert.ok(called(idOf({ selected: true, cursor: false }), "text_color", c.body), `${name}: selected`);
    assert.ok(called(idOf({ selected: false, cursor: false }), "text_color", c.quiet), `${name}: not selected`);
    assert.ok(ratio(c.body, c.lift) >= 4.5, `${name}: body on lift is ${ratio(c.body, c.lift).toFixed(2)}:1 (bound 4.5)`);
  }
});

test("gantt view: the empty view stays inside the dates the chart may show", () => {
  const span = (text) => (text.match(/\d{1,2} [A-Z][a-z]{2} (\d{4}) \d\d:\d\d/g) ?? []).map((s) => Number(s.match(/ (\d{4}) /)[1]));
  const cases = [
    ["the clock in 1960", () => setup({ now: Date.UTC(1960, 5, 1) })],
    ["the clock at the last Date", () => setup({ now: 8.64e15 })],
    ["the clock in 2500", () => setup({ now: Date.UTC(2500, 0, 1) })],
    ["an as-of time in 1960", () => {
      const snap = JSON.parse(JSON.stringify(HERON_SNAP));
      Object.assign(snap, { tasks: [], groups: [], events: [], constraints: [], asOf: "1960-06-01T00:00+04:00" });
      return snapView({ snapshot: snap });
    }],
  ];
  for (const [what, make] of cases) {
    const text = texts(make().render()).join("\n");
    assert.ok(!text.includes("NaN"), `${what}: no NaN in\n${text}`);
    const years = span(text);
    assert.ok(years.length >= 2, `${what}: the span text names two dates`);
    assert.ok(years.every((y) => y >= 1971 && y <= 2200), `${what}: years ${years} are inside 1971-2200`);
  }
});

test("gantt view: the chart width and the wheel position go through one size helper", () => {
  assert.ok(units && typeof units.toLogical === "function", "roles/gantt.js exports its size helper");
  const widthOf = 1000;
  // Ctrl-wheel at a quarter of the chart: the time under the pointer stays under it
  function wheel(scaleBy, toLogical) {
    const keep = units.toLogical;
    units.toLogical = toLogical;
    try {
      const { view, render } = snapView({ now: NOW });
      render();
      const r0 = { startMs: NOW - 5 * DAY, endMs: NOW + 5 * DAY };
      view.s.range = r0;
      const tree = render();
      findNodes(tree, (n) => called(n, "on_size_change"))[0].__calls.find(([k]) => k === "on_size_change")[1][0]({ width: (LABEL_W + widthOf) * scaleBy, height: 600 }, cx);
      const tree2 = render();
      const chart = findNodes(tree2, (n) => called(n, "on_scroll_wheel"))[0];
      const onWheel = chart.__calls.find(([k]) => k === "on_scroll_wheel")[1][0];
      onWheel({ delta: { x: 0, y: 1 }, modifiers: { control: true }, local_position: { x: (LABEL_W + widthOf / 4) * scaleBy } }, cx);
      return { r0, r1: view.s.range };
    } finally {
      units.toLogical = keep;
    }
  }
  const plain = wheel(1, (px) => px);
  const anchor = plain.r0.startMs + 0.25 * (plain.r0.endMs - plain.r0.startMs);
  const span1 = plain.r1.endMs - plain.r1.startMs;
  assert.ok(span1 > plain.r0.endMs - plain.r0.startMs, "the wheel zoomed out");
  assert.ok(Math.abs((anchor - plain.r1.startMs) / span1 - 0.25) < 1e-6, "the pointer's time keeps its place");
  // the same input in window px at Herdr's zoom 1.2, divided back once: the same result
  const zoomed = wheel(1.2, (px) => px / 1.2);
  assert.ok(Math.abs(zoomed.r1.startMs - plain.r1.startMs) < 1 && Math.abs(zoomed.r1.endMs - plain.r1.endMs) < 1, `${JSON.stringify(zoomed.r1)} vs ${JSON.stringify(plain.r1)}`);
});

// ---- SA-26: the Sprint/Roadmap and Drawn switches, planned bars -----------------------------------------------------
const GMV = await import("../mods/sara/core/gantt-model.js");
const clickOn = (tree, id) => {
  const hits = findNodes(tree, (n) => called(n, "id", id));
  assert.equal(hits.length, 1, `${id} is drawn once`);
  hits[0].__calls.find(([k]) => k === "on_click")[1][0]({}, cx);
};
const listOf = (tree) => {
  const hit = findNodes(tree, (n) => n.__calls[0]?.[0] === "v_virtual_list")[0];
  assert.ok(hit, "the chart has its virtual list");
  const [, count, , keyFn, renderRows] = hit.__calls[0][1];
  return { count, keyFn, renderRows };
};
const itemClick = (tree) => findNodes(tree, (n) => called(n, "on_item_click"))[0].__calls.find(([k]) => k === "on_item_click")[1][0];
const spanOf = (tree) => texts(tree).find((t) => / → .* · /.test(t)) ?? "";
const TASK_ID = /\b(?:RD|MD|MIG|M\d)-\d/;
const GROUPS = HERON_SNAP.groups.map((g) => g.name);

test("gantt view: the Sprint/Roadmap and Drawn switches sit in the controls and keep their state in view.s", () => {
  const { view, render } = snapView();
  const tree = render();
  assert.equal(view.s.scale, "sprint", "Sprint is the starting scale");
  assert.equal(view.s.drawn, "actual", "Actual is the starting set");
  const sprintRows = listOf(tree).count;
  assert.ok(sprintRows > 80, `Sprint lists the tasks (${sprintRows} rows)`);
  for (const id of ["sara-gantt-scale-sprint", "sara-gantt-scale-roadmap", "sara-gantt-drawn-actual", "sara-gantt-drawn-planned"]) {
    assert.equal(findNodes(tree, (n) => called(n, "id", id)).length, 1, `${id} is in the controls`);
  }
  // a fold and a pan made in Sprint do not survive the switch: Roadmap starts from its own window
  view.s.range = { startMs: NOW, endMs: NOW + DAY };
  view.s.seenTask = "x";
  clickOn(tree, "sara-gantt-scale-roadmap");
  assert.equal(view.s.scale, "roadmap");
  assert.equal(view.s.range, null, "the new scale starts from its own window");
  assert.equal(view.s.seenTask, undefined, "a selected task is revealed again when the rows come back");
  const road = render();
  assert.equal(listOf(road).count, 14, "Roadmap: the milestones' head, five diamonds and the 8 groups");
  // the second switch: the set drawn
  view.s.range = { startMs: NOW, endMs: NOW + DAY };
  clickOn(road, "sara-gantt-drawn-planned");
  assert.equal(view.s.drawn, "planned");
  assert.equal(view.s.range, null, "the fit follows the set drawn");
  const planned = render();
  const text = texts(planned).join("\n");
  assert.ok(text.includes("0 of 73 tasks planned"), "the count names the set and its bound");
  assert.ok(text.includes("73 of 73 tasks"), "every task of the report is unscheduled for the planned set");
  assert.ok(text.includes("Drawn: planned dates"));
  assert.ok(!text.includes("64 of 73 tasks timed"));
  // back again
  clickOn(planned, "sara-gantt-drawn-actual");
  clickOn(planned, "sara-gantt-scale-sprint");
  assert.equal(view.s.scale, "sprint");
  assert.equal(view.s.drawn, "actual");
  assert.equal(listOf(render()).count, sprintRows);
  // the choice outlives a change of project or source
  view.s.scale = "roadmap";
  view.s.scope = "somewhere else";
  assert.equal(listOf(render()).count, 14);
  assert.equal(view.s.scale, "roadmap");
});

test("gantt view: the controls never reach the host, and a hostile click changes nothing", () => {
  const calls = [];
  const { view, render } = snapView();
  for (const k of ["exec", "hc", "readTextFile", "writeTextFile", "watchFolder", "run", "knownAgents", "setShared"]) view.host[k] = (...a) => (calls.push(k), Promise.resolve(null));
  clickOn(render(), "sara-gantt-scale-roadmap");
  clickOn(render(), "sara-gantt-drawn-planned");
  render();
  assert.deepEqual(calls, []);
  // an id the view does not know is Sprint / Actual
  const bad = snapView();
  const t = bad.render();
  const handler = findNodes(t, (n) => called(n, "id", "sara-gantt-scale-roadmap"))[0].__calls.find(([k]) => k === "on_click")[1][0];
  handler({}, cx);
  bad.view.s.scale = "bogus";
  bad.view.s.drawn = "bogus";
  const again = bad.render();
  assert.ok(texts(again).join("\n").includes("Drawn: actual dates"), "an unknown set draws Actual");
  assert.ok(listOf(again).count > 80, "an unknown scale draws Sprint");
});

test("gantt view: roadmap rows are groups and milestones, and a group row does not fold", () => {
  const { view, render } = snapView();
  view.s.scale = "roadmap";
  const tree = render();
  const { count, keyFn, renderRows } = listOf(tree);
  assert.equal(count, 14);
  const keys = Array.from({ length: count }, (_, i) => keyFn(i));
  assert.equal(new Set(keys).size, count);
  const drawn = texts(renderRows({ start: 0, end: count }));
  const joined = drawn.join("\n");
  for (const g of GROUPS) assert.ok(joined.includes(g), `${g} has a row`);
  assert.ok(!TASK_ID.test(joined), "no task id is drawn");
  assert.ok(joined.includes(HERON_SNAP.events[0].label), "the milestones are kept");
  // clicking a group row selects nothing and folds nothing; the milestones' head still folds
  const click = itemClick(tree);
  const groupKey = keys.find((k) => k.includes("M1 · Foundations"));
  click(groupKey, cx);
  assert.equal(view.s.expanded, null, "a group row is not a fold in Roadmap");
  click(keys.find((k) => k.endsWith("#~milestones")), cx);
  assert.ok(view.s.expanded instanceof Set, "the milestones' group folds");
  // a group row has no chevron in Roadmap (the milestones' head keeps its), and Sprint's group rows still have one
  const chevrons = (rowsOut) => findNodes(rowsOut, (n) => n.__args.some((a) => typeof a === "string" && a.includes("/chevron-"))).length;
  assert.equal(chevrons(renderRows({ start: 0, end: count })), 1, "Roadmap: the milestones' head alone has a chevron");
  const sprint = snapView();
  const sl = listOf(sprint.render());
  assert.equal(chevrons(sl.renderRows({ start: 0, end: sl.count })), 10, "Sprint: the head and the 9 groups have one");
});

test("gantt view: the roadmap's group bar is a bar, and a task's planned bar is an outline in its state colour", () => {
  const start = Date.UTC(2026, 10, 28);
  const range = { startMs: start, endMs: start + 10 * DAY };
  for (const [name, dark] of THEMES) {
    const c = tokens(dark);
    const scale = makeScale({ ...range, widthPx: 1000 });
    // the group's span in Roadmap is thicker than Sprint's summary
    const group = { key: "g", kind: "group", depth: 1, label: "G", id: null, delivery: null, bar: { startMs: start + DAY, endMs: start + 4 * DAY, open: false, reversed: false }, marker: null, deps: [], expanded: null };
    const heightOf = (ctx) => findNodes(chartCell(group, { c, scale, range, plan: [], index: 0, ...ctx }), (n) => called(n, "bg", c.quiet) && n.__calls.some(([k]) => k === "h")).map((n) => n.__calls.find(([k]) => k === "h")[1][0]);
    assert.deepEqual(heightOf({ roadmap: false }).slice(0, 1), [4], `${name}: Sprint's summary is 4 px`);
    assert.deepEqual(heightOf({ roadmap: true }).slice(0, 1), [10], `${name}: Roadmap's span is 10 px`);

    for (const delivery of ["complete", "in_progress", "in_review", "ready", "blocked", "planned"]) {
      const color = deliveryColor(c, delivery);
      const bar = { startMs: start + DAY, endMs: start + 4 * DAY, open: false, reversed: false };
      const row = { key: "t", kind: "task", depth: 2, label: "t", id: "T-1", delivery, bar, marker: null, deps: [] };
      const cell = chartCell(row, { c, scale, range, plan: [], index: 0, drawn: "planned" });
      const outlined = findNodes(cell, (n) => called(n, "border", 2) && called(n, "border_color", color));
      assert.equal(outlined.length, 1, `${name} ${delivery}: one 2 px outline in the state colour`);
      const fill = outlined[0].__calls.find(([k]) => k === "bg")?.[1][0];
      assert.ok(typeof fill === "string" && fill.startsWith(color) && fill.length === 9, `${name} ${delivery}: only a wash of the state colour inside (${fill})`);
      assert.ok(ratio(color, c.stage) >= 3, `${name} ${delivery}: the outline on the stage is ${ratio(color, c.stage).toFixed(2)}:1 (bound 3)`);
      // an actual bar is still the solid fill
      const solid = chartCell(row, { c, scale, range, plan: [], index: 0, drawn: "actual" });
      assert.equal(findNodes(solid, (n) => called(n, "bg", color) && !called(n, "border")).length, 1, `${name} ${delivery}: Actual is the solid bar`);
      assert.equal(findNodes(solid, (n) => called(n, "border", 2)).length, 0);
    }
    // a planned span that ends before it starts is the same red outline as an actual one
    const rev = { key: "t", kind: "task", depth: 2, label: "t", id: "T-1", delivery: "complete", bar: { startMs: start + DAY, endMs: start + DAY, open: false, reversed: true }, marker: null, deps: [] };
    const outline = findNodes(chartCell(rev, { c, scale, range, plan: [], index: 0, drawn: "planned" }), (n) => called(n, "border", 1) && called(n, "border_color", c.red));
    assert.equal(outline.length, 1, `${name}: reversed planned bar`);
  }
});

// A task selected elsewhere (the WBS, the Inspector) is scrolled into view once: Sprint to its own row, Roadmap (no task rows)
// to its group's row. Expected indexes come from the snapshot's own groups (the report's order, tasks under each), not from
// the model under test.
const scrollsOf = (view) => view.s.scroll.__calls.filter(([k]) => k === "scroll_to_item").map(([, a]) => a);
const PICK = "heron-count:RD-8"; // the first task listed under "M2 · Data"
const groupIndex = (name) => 6 + HERON_SNAP.groups.findIndex((g) => g.name === name); // the milestones' head and 5 diamonds come first

test("gantt view: a task selected elsewhere scrolls to its own row in Sprint and to its group's row in Roadmap", () => {
  assert.ok(HERON_SNAP.groups.find((g) => g.name === "M2 · Data").ids.includes("RD-8"));
  const sel = { projectId: "bare", source: "snapshot", taskKey: PICK };
  // Roadmap: 6 rows before the groups, so "M2 · Data" is the row after the groups that precede it
  const road = snapView({ sel });
  road.view.s.scale = "roadmap";
  const tree = road.render();
  const { keyFn } = listOf(tree);
  assert.equal(keyFn(groupIndex("M2 · Data")), "bare#M2 · Data", "the expected row is the group's");
  assert.deepEqual(scrollsOf(road.view), [[groupIndex("M2 · Data"), "center"]], "Roadmap scrolls to the group row, centred");
  road.render();
  assert.equal(scrollsOf(road.view).length, 1, "once per selection");
  // Sprint: every group open, each task a row after its group's row
  const sprint = snapView({ sel });
  const sl = listOf(sprint.render());
  const before = HERON_SNAP.groups.slice(0, HERON_SNAP.groups.findIndex((g) => g.name === "M2 · Data")).reduce((n, g) => n + 1 + g.ids.length, 0);
  const own = 6 + before + 1; // the head and diamonds, the groups before M2 with their tasks, M2's own row, then RD-8 first under it
  assert.equal(sl.keyFn(own), PICK, "the expected row is the task's own");
  assert.deepEqual(scrollsOf(sprint.view), [[own, "center"]], "Sprint scrolls to the task's row");
  // Sprint with the group folded: it opens, then the scroll goes to the task
  sprint.view.s.expanded = new Set();
  sprint.view.s.seenTask = undefined;
  const folded = sprint.render();
  assert.ok(sprint.view.s.expanded.has("bare#M2 · Data"), "the folded group opens for the task");
  const at = listOf(folded);
  const last = scrollsOf(sprint.view).at(-1);
  assert.equal(at.keyFn(last[0]), PICK, "the scroll lands on the task, not the group");
});

test("gantt view: under Planned a group's span is a 2 px quiet outline over a wash, under Actual it stays solid", () => {
  const start = Date.UTC(2026, 10, 28);
  const range = { startMs: start, endMs: start + 10 * DAY };
  for (const [name, dark] of THEMES) {
    const c = tokens(dark);
    const scale = makeScale({ ...range, widthPx: 1000 });
    const group = { key: "g", kind: "group", depth: 1, label: "G", id: null, delivery: null, bar: { startMs: start + DAY, endMs: start + 4 * DAY, open: false, reversed: false }, marker: null, deps: [], expanded: null };
    const hOf = (n) => n.__calls.find(([k]) => k === "h")?.[1][0];
    for (const [scaleName, roadmap, thick] of [["Sprint", false, 4], ["Roadmap", true, 10]]) {
      const cell = (drawn) => chartCell(group, { c, scale, range, plan: [], index: 0, drawn, roadmap });
      const spans = (tree) => findNodes(tree, (n) => hOf(n) === thick);
      const planned = spans(cell("planned"));
      assert.equal(planned.length, 1, `${name} ${scaleName}: one span`);
      assert.ok(called(planned[0], "border", 2) && called(planned[0], "border_color", c.quiet), `${name} ${scaleName}: a 2 px quiet outline`);
      assert.ok(called(planned[0], "bg", `${c.quiet}33`), `${name} ${scaleName}: a wash of quiet inside`);
      assert.ok(!called(planned[0], "bg", c.quiet), `${name} ${scaleName}: not the solid colour`);
      const actual = spans(cell("actual"));
      assert.equal(actual.length, 1, `${name} ${scaleName}: one span`);
      assert.ok(called(actual[0], "bg", c.quiet) && !called(actual[0], "border"), `${name} ${scaleName}: Actual is the solid span`);
    }
    // the outline is read against the stage
    assert.ok(ratio(c.quiet, c.stage) >= 3, `${name}: quiet on the stage is ${ratio(c.quiet, c.stage).toFixed(2)}:1 (bound 3)`);
  }
});

test("gantt view: exactly one label in the controls and legend is \"Planned\", the delivery state", () => {
  const c = tokens(true);
  const noop = () => {};
  for (const drawn of ["actual", "planned"]) {
    const o = { scale: "sprint", drawn, groups: [], group: null, range: { startMs: NOW, endMs: NOW + DAY }, offsetMin: 0, source: "snapshot", project: bare(), asOfMs: NOW, timed: { bars: 1, tasks: 2 }, onScale: noop, onDrawn: noop, onZoom: noop, onFit: noop, onToday: noop };
    const words = texts([controls({ s: { menu: null } }, c, o), legend(c, drawn)]);
    assert.equal(words.filter((t) => t === "Planned").length, 1, `${drawn}: one "Planned" label`);
    assert.equal(words.filter((t) => t === "Planned dates").length, 1, `${drawn}: the Drawn switch's planned option`);
    assert.equal(words.filter((t) => t === "Actual dates").length, 1, `${drawn}: the Drawn switch's actual option`);
    assert.equal(words.filter((t) => t === "Planned dates (outline)").length, 1, `${drawn}: the outline's own entry`);
    assert.equal(words.filter((t) => t === "Actual").length, 0, `${drawn}: no bare "Actual"`);
  }
});

test("gantt view: the legend names the set drawn and keys the planned bar", () => {
  for (const [name, dark] of THEMES) {
    const c = tokens(dark);
    const actual = texts(legend(c)).join("|");
    const planned = texts(legend(c, "planned")).join("|");
    assert.ok(actual.includes("Drawn: actual dates") && actual.includes("planned dates are not drawn"), `${name}: ${actual}`);
    assert.ok(!actual.includes("actual dates are not drawn"));
    assert.ok(planned.includes("Drawn: planned dates") && planned.includes("actual dates are not drawn"), `${name}: ${planned}`);
    assert.ok(!planned.includes("planned dates are not drawn"));
    for (const t of [actual, planned]) assert.ok(t.includes("Planned dates (outline)"), `${name}: the planned bar has its legend entry`);
    // the entry's swatch is an outline, read against the stage
    const entry = findNodes(legend(c), (n) => called(n, "border", 2));
    assert.equal(entry.length, 1, `${name}: one outlined swatch`);
    assert.ok(called(entry[0], "border_color", c.body));
    assert.ok(ratio(c.body, c.stage) >= 3, `${name}: ${ratio(c.body, c.stage).toFixed(2)}:1 (bound 3)`);
  }
});

test("gantt view: roadmap opens on weeks and months, sprint on days, and zoom stops at the scale's floor", () => {
  const { view, render } = setup({});
  assert.ok(spanOf(render()).endsWith("7.0 days"), `Sprint: ${spanOf(render())}`);
  view.s.scale = "roadmap";
  assert.ok(spanOf(render()).endsWith("182.0 days"), `Roadmap: ${spanOf(render())}`);
  // a report that spans three days still opens on two weeks in Roadmap, and on its own fit in Sprint
  const snap = snapView();
  assert.ok(!spanOf(snap.render()).endsWith("14.0 days"));
  snap.view.s.scale = "roadmap";
  assert.ok(spanOf(snap.render()).endsWith("14.0 days"), spanOf(snap.render()));
  // + stops at two weeks (Sprint goes down to the hour); − still reaches 50 years
  let tree = snap.render();
  for (let i = 0; i < 60; i++) clickOn(tree, "sara-gantt-in");
  assert.ok(spanOf(snap.render()).endsWith("14.0 days"), spanOf(snap.render()));
  for (let i = 0; i < 60; i++) clickOn(tree, "sara-gantt-out");
  assert.ok(/ years$/.test(spanOf(snap.render())), spanOf(snap.render()));
  const years = Number(spanOf(snap.render()).match(/([\d.]+) years$/)[1]);
  assert.ok(years > 49 && years <= 50.01, `${years} years (bound 50)`);
  snap.view.s.scale = "sprint";
  snap.view.s.range = null;
  tree = snap.render();
  for (let i = 0; i < 60; i++) clickOn(tree, "sara-gantt-in");
  assert.ok(spanOf(snap.render()).endsWith("1.0 hours"), spanOf(snap.render()));
});

test("gantt view: the set and scale reach the rows the list draws", () => {
  const dub = (d, h) => Date.UTC(2026, 11, d, h - 4);
  const t = (id, over) => ({ key: `bare:${id}`, id, title: `${id} title`, status: "done", delivery: "complete", group: "UI", started: null, finished: null, earliestStart: null, risk: null, deps: [], gates: [], source: {}, conflicts: [], ...over });
  const project = bare({
    groups: [{ id: "UI", code: "UI", name: "Interface", taskIds: ["UI-1", "UI-2"] }],
    tasks: [
      t("UI-1", { started: dub(1, 9), finished: dub(1, 11), planned: { start: dub(2, 9), finish: dub(4, 9) } }),
      t("UI-2", { delivery: "planned", status: "todo", planned: null }),
    ],
  });
  const { view, render } = setup({ sel: { projectId: "bare" }, project });
  const c = tokens(true);
  const outlines = () => {
    const { count, renderRows } = listOf(render());
    return findNodes(renderRows({ start: 0, end: count }), (n) => called(n, "border", 2) && called(n, "border_color", deliveryColor(c, "complete"))).length;
  };
  assert.equal(outlines(), 0, "Actual draws solid bars");
  view.s.drawn = "planned";
  assert.equal(outlines(), 1, "Planned draws UI-1's planned bar as an outline, and UI-2 has none");
  const text = texts(render()).join("\n");
  assert.ok(text.includes("1 of 2 tasks planned") && text.includes("No planned dates"), text);
  // Roadmap: the group's rollup follows the set: under Planned a 10 px outline over a wash, under Actual the solid bar
  view.s.scale = "roadmap";
  const { count, renderRows } = listOf(render());
  assert.equal(count, 1);
  const spans = () => findNodes(renderRows({ start: 0, end: 1 }), (n) => called(n, "h", 10));
  assert.equal(spans().filter((n) => called(n, "border", 2) && called(n, "border_color", c.quiet) && called(n, "bg", `${c.quiet}33`)).length, 1, "a 10 px outlined span");
  view.s.drawn = "actual";
  const solid = listOf(render());
  assert.equal(findNodes(solid.renderRows({ start: 0, end: 1 }), (n) => called(n, "bg", c.quiet) && called(n, "h", 10) && !called(n, "border")).length, 1, "a 10 px solid span");
});

// A child process renders hostile projects on both scales and both sets, so that a loop that never ends is caught by the
// parent's cap and not by a frozen test run. The same file is the child: its stand-ins load, and it stops before its tests.
if (process.env.SARA_GANTT_VIEW_CHILD) {
  const odd = [NaN, Infinity, -Infinity, "x", null, undefined, {}, 1e308, -1e308, 8.64e15 + 1, 8.64e15, -8.64e15, Date.UTC(1900, 0, 1), Date.UTC(2300, 0, 1)];
  const tasks = [];
  const groups = [];
  for (let i = 0; i < 10000; i++) {
    const ids = [];
    for (let k = 0; k < 2; k++) {
      const id = `T-${i}-${k}`;
      ids.push(id);
      tasks.push({
        key: `big:${id}`, id, title: id, status: "todo", delivery: ["planned", "in_progress", "complete", "blocked"][(i + k) % 4], group: "G",
        started: (i + k) % 5 === 0 ? odd[i % odd.length] : 1.7e12 + i * 6e4, finished: (i + k) % 3 === 0 ? odd[(i + 3) % odd.length] : null,
        earliestStart: null, risk: null, deps: [], gates: [], source: {}, conflicts: [],
        planned: [null, undefined, "x", { start: odd[i % odd.length], finish: odd[(i + 5) % odd.length] }, { start: 1.7e12 + i * 6e4, finish: 1.7e12 - i * 6e4 }, { start: 1.7e12, finish: 1.7e12 + DAY * (i % 400) }][(i + k) % 6],
      });
    }
    groups.push({ id: `G${i}`, code: null, name: `Group ${i}`, taskIds: i % 7 === 0 ? [] : ids });
  }
  const out = { runs: [] };
  const t0 = performance.now();
  for (const [scale, drawn, now] of [["roadmap", "planned", NOW], ["roadmap", "actual", 8.64e15], ["sprint", "planned", NOW], ["sprint", "actual", Date.UTC(1960, 0, 1)]]) {
    const { view, render } = setup({ project: bare({ id: "big", groups, tasks }), now });
    view.s.scale = scale;
    view.s.drawn = drawn;
    const tree = render();
    const { count, renderRows } = listOf(tree);
    const first = renderRows({ start: 0, end: Math.min(count, 60) });
    const last = renderRows({ start: Math.max(0, count - 60), end: count });
    clickOn(tree, "sara-gantt-out");
    clickOn(tree, "sara-gantt-fit");
    view.s.range = null;
    const again = render();
    out.runs.push({ scale, drawn, count, nan: texts([tree, again, first, last]).some((t) => t.includes("NaN")), span: spanOf(again) });
  }
  out.took = performance.now() - t0;
  console.log(JSON.stringify(out));
  process.exit(0);
}

test("gantt view: hostile projects render on both scales and both sets within a time cap", async () => {
  const { spawnSync } = await import("node:child_process");
  const env = { ...process.env, SARA_GANTT_VIEW_CHILD: "1" };
  delete env.NODE_TEST_CONTEXT;
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { encoding: "utf8", timeout: 20000, env });
  const ms = performance.now() - t0;
  assert.notEqual(r.error?.code, "ETIMEDOUT", "no result in 20 s");
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").pop());
  assert.equal(out.runs.length, 4);
  for (const run of out.runs) {
    assert.ok(run.count > 0, `${run.scale}/${run.drawn}: rows`);
    assert.equal(run.nan, false, `${run.scale}/${run.drawn}: no NaN is drawn (${run.span})`);
    assert.ok(/ → .* · /.test(run.span), `${run.scale}/${run.drawn}: a span is shown`);
  }
  assert.ok(out.runs[0].count > 9000 && out.runs[0].count < 10100, "Roadmap draws one row per group");
  assert.ok(out.took < 10000, `rendered in ${out.took.toFixed(0)} ms (bound 10000; child process ${ms.toFixed(0)} ms, cap 20000)`);
});
