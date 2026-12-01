// SA-27: the WBS lane marker and the Board's Deferred mark, laid out against GPUI stand-ins (every builder call is
// recorded, `when` runs its body). SA-30: the Board's rows of chips wrap on a narrow card. SA-31: each Board column has its colour. The lanes and sessions are what the workspace already holds; real pixels need the live
// window (see the SA-27 report).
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

// Used as `ScrollHandle.new()` and `Popover.new(...)`: the stand-in is the node itself.
const AS_OBJECT = new Set(["ScrollHandle", "Popover", "VirtualListScrollHandle", "InputState", "Input"]);
registerHooks({
  resolve(spec, ctx, next) {
    return spec in STUBS ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    if (!url.startsWith("stub:")) return next(url, ctx);
    const body = [...STUBS[url.slice(5)]]
      .map((n) =>
        url === "stub:herdr"
          ? `export const ${n} = (...a) => (globalThis.__herdr?.[${JSON.stringify(n)}] ?? (() => undefined))(...a);`
          : AS_OBJECT.has(n)
            ? `export const ${n} = globalThis.__node();`
            : `export const ${n} = (...a) => globalThis.__node(a);`,
      )
      .join("\n");
    return { format: "module", source: body, shortCircuit: true };
  },
});

// A chainable node that records every call as [method, args]; `when(cond, fn)` runs `fn` on the node when `cond` holds.
function node(calls = []) {
  const self = new Proxy(() => {}, {
    get: (_t, k) => {
      if (k === "__calls") return calls;
      if (typeof k === "symbol" || k === "then") return undefined;
      if (k === "when") return (cond, fn) => (cond && fn(self), self);
      return (...a) => (calls.push([k, a]), self);
    },
    apply: (_t, _this, a) => node([["$call", a]]),
  });
  return self;
}
globalThis.__node = () => node();

const isNode = (v) => typeof v === "function" && Array.isArray(v.__calls);
function textsOf(v, out = []) {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => textsOf(x, out));
  else if (isNode(v)) for (const [k, a] of v.__calls) if (k === "child" || k === "children") textsOf(a, out);
  return out;
}
function walk(v, fn) {
  if (isNode(v)) {
    fn(v);
    for (const [k, a] of v.__calls) if (k === "child" || k === "children") walk(a, fn);
  } else if (Array.isArray(v)) v.forEach((x) => walk(x, fn));
}
const hasId = (n, id) => n.__calls.some(([k, a]) => k === "id" && a[0] === id);
// The text and nodes under the element with this id; null when there is none.
function byId(tree, id) {
  let found = null;
  walk(tree, (n) => {
    if (found === null && hasId(n, id)) found = n;
  });
  return found;
}
const textOf = (n) => (n === null ? null : textsOf(n).join(" "));
// The node whose own direct text child is exactly `text` (a text line, a chip).
function lineNode(tree, text) {
  let found = null;
  walk(tree, (n) => {
    if (found === null && n.__calls.some(([k, a]) => k === "child" && a[0] === text)) found = n;
  });
  return found;
}
const callArgs = (n, name) => n.__calls.filter(([k]) => k === name).map(([, a]) => a);

const { default: wbs } = await import("../mods/sara/roles/wbs.js");
const { default: board } = await import("../mods/sara/roles/live/board.js");
const { getWorkspace, resetWorkspace } = await import("../mods/sara/adapters/workspace.js");
const { CHECK_MODEL } = await import("../mods/sara/data/check-model.js");
const { buildQueue } = await import("../mods/sara/core/needs.js");
const { addDefer } = await import("../mods/sara/core/store-schema.js");
const { tokens } = await import("../mods/sara/ui/tokens.js");
const { makeNodeHost } = await import("./helpers/host.mjs");

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 1, 5, 0, 0); // 09:00 at +04:00

// ---- the WBS lane marker ---------------------------------------------------------------------------------------------

const lane = (taskId, state, agentId) => ({
  agentId, sessionId: "s1", taskId, agentType: "implementer", model: null, effort: null, description: `${taskId} work`, state,
  lastProgress: "a line that is never drawn here", progressAgeMs: null, ageMs: 60_000,
});

// The WBS role over the check model's project, with the workspace's lanes replaced: nothing here reads a file.
function wbsSetup({ feeds = {}, checking = false, twoProjects = false } = {}) {
  resetWorkspace();
  const ws = getWorkspace(makeNodeHost({ checking: true, home: "/Users/owner" }));
  if (!checking) {
    const harbor = CHECK_MODEL.projects[0];
    // a second project with the same task ids, so a row that read the wrong project's lanes would show it
    ws.model = { ...CHECK_MODEL, projects: twoProjects ? [harbor, { ...harbor, id: "lighthouse", name: "Lighthouse", tasks: harbor.tasks.map((x) => ({ ...x, key: `lighthouse:${x.id}` })) }] : [harbor] };
    ws.queue = () => ({ rows: [], counts: {} });
    ws.lanes = (id) => feeds[id] ?? { lanes: [], asOfMs: null, error: null, waiting: false, loaded: false };
  }
  globalThis.__herdr = { shared: () => undefined, settings: () => ({ dark: true }), setShared() {} };
  const host = makeNodeHost({ checking, home: "/Users/owner", now: () => NOW });
  const cx = { focus_handle: () => ({ is_focused: () => false, focus() {} }), notify() {} };
  const view = { host, s: {}, role: "wbs" };
  wbs.init(view, {}, cx);
  const rowText = (id, project = "harbor") => textOf(byId(wbs.render(view, cx), `sara-wbs-${project}:${id}`));
  return { host, view, cx, ws, rowText, render: () => wbs.render(view, cx) };
}

test("wbs: lane marker counts running and silent lanes", () => {
  const harbor = { lanes: [lane("UI-3", "running", "a1"), lane("UI-3", "silent", "a2"), lane("UI-3", "handed back", "a3"), lane("UI-2", "running", "a4"), lane("API-2", "handed back", "a5")], loaded: true, waiting: false, error: null, asOfMs: NOW };
  // a second project has the same task ids and lanes of its own: each row counts only its own project's
  const lighthouse = { lanes: [lane("UI-3", "running", "b1"), lane("UI-2", "running", "b2"), lane("UI-2", "running", "b3"), lane("UI-2", "running", "b4")], loaded: true, waiting: false, error: null, asOfMs: NOW };
  const t = wbsSetup({ feeds: { harbor, lighthouse }, twoProjects: true });
  assert.match(t.rowText("UI-3"), /\b2 agents\b/, "a running and a silent lane count; the handed-back one does not");
  assert.match(t.rowText("UI-2"), /\b1 agent\b/);
  assert.ok(!/1 agents/.test(t.rowText("UI-2")), "one agent is singular");
  // another task's lane never lands on this row, and a handed-back lane alone is no marker
  assert.ok(!/agent/.test(t.rowText("API-2")), `no marker on a task whose only lane handed back: ${t.rowText("API-2")}`);
  assert.match(t.rowText("UI-3", "lighthouse"), /\b1 agent\b/, "lighthouse's UI-3 counts its own one lane, not harbor's two");
  assert.match(t.rowText("UI-2", "lighthouse"), /\b3 agents\b/);
  assert.match(t.rowText("UI-2"), /\b1 agent\b/, "harbor's UI-2 does not take lighthouse's three");
  assert.ok(!/agent/.test(t.rowText("API-2", "lighthouse")), `lighthouse's API-2 has no lane of its own: ${t.rowText("API-2", "lighthouse")}`);
  assert.equal(t.host.calls.exec.length + t.host.calls.hc.length + t.host.calls.read.length, 0, "the marker draws from what the workspace holds: no host call in render");
});

test("wbs: an orphaned lane is marked", () => {
  const harbor = {
    lanes: [lane("API-2", "orphaned", "o1"), lane("API-2", "handed back", "o2"), lane("UI-3", "orphaned", "o3"), lane("UI-3", "running", "o4")],
    loaded: true, waiting: false, error: null, asOfMs: NOW,
  };
  const t = wbsSetup({ feeds: { harbor } });
  const text = t.rowText("API-2");
  assert.ok(text.includes("agent orphaned"), `an orphaned lane with nothing running is marked: ${text}`);
  assert.deepEqual(textsOf(byId(t.render(), "sara-wbs-harbor:API-2")).filter((x) => /agent/.test(x)), ["agent orphaned"], "and says no count");
  // amber, so it reads apart from the plain count
  const marker = lineNode(t.render(), "agent orphaned");
  assert.ok(marker, "the marker is its own element");
  assert.ok(callArgs(marker, "text_color").some((a) => a[0] === tokens(true).amber), "drawn in the amber token");
  // an agent still at work on the task is the news: the count shows, not the orphan
  const busy = t.rowText("UI-3");
  assert.match(busy, /\b1 agent\b/);
  assert.ok(!busy.includes("orphaned"), `a running lane beside an orphan: ${busy}`);
});

test("wbs: no marker without lanes", () => {
  const t = wbsSetup({ feeds: {} }); // lanes not read yet
  for (const id of ["UI-1", "UI-2", "UI-3", "API-1", "API-2", "API-3", "QA-1", "QA-2"]) {
    assert.ok(!/agent/.test(t.rowText(id)), `${id}: ${t.rowText(id)}`);
  }
  assert.ok(t.rowText("UI-3").includes("UI-3"), "the row itself is drawn");
  // a read that found none, and a feed that failed, say nothing either
  const none = wbsSetup({ feeds: { harbor: { lanes: [], loaded: true, waiting: false, error: "x", asOfMs: NOW } } });
  assert.ok(!/agent/.test(none.rowText("UI-3")));
});

test("wbs: the check render shows the sample lanes", () => {
  const t = wbsSetup({ checking: true });
  assert.match(t.rowText("UI-3"), /\b1 agent\b/, "the sample's running lane");
  assert.match(t.rowText("UI-2"), /\b1 agent\b/, "the sample's silent lane still counts");
  assert.ok(t.rowText("API-2").includes("agent orphaned"), "the sample's orphaned lane");
  assert.ok(!/agent/.test(t.rowText("API-1")), "the sample's handed-back lane is not a marker");
  assert.equal(t.host.calls.exec.length, 0);
});

// ---- the Board's Deferred mark ---------------------------------------------------------------------------------------

const wfc = (sessionId, since) => ({ sessionId, state: "finished", kind: null, since, account: "main", asksQuestion: true, tty: "ttys004", pid: 41_000 });
function sess(address, over = {}) {
  return {
    address, machine: null, spaceId: "sp1", tabId: `tb-${address}`, paneId: `pn-${address}`, cwd: "/Users/owner/Projects/harbor", branch: null,
    app: "claude", programName: "Claude Code", herdrStatus: "done", labels: {}, parent: null, wfc: null, projectId: "harbor", taskKey: null,
    link: null, role: null, column: "finished", waiting: null, waitSinceMs: null, account: "main", ...over,
  };
}
const asked = (address, sessionId, sinceMin) =>
  sess(address, { column: "needs", waiting: "asked", waitSinceMs: NOW - sinceMin * MIN, wfc: wfc(sessionId, NOW - sinceMin * MIN) });

const DEFER_MS = Date.UTC(2026, 11, 1, 3, 42, 0); // 07:42 at +04:00
const REASON = "SECRET-REASON-WORDS";

function boardSetup({ dark = true, extra = [] } = {}) {
  resetWorkspace();
  const ws = getWorkspace(makeNodeHost({ checking: true, home: "/Users/owner" }));
  const projects = [CHECK_MODEL.projects[0]];
  const sessions = [
    asked("t1", "sid-deferred", 30), // the owner deferred this one
    asked("t2", "sid-open", 20), // asked, never deferred
    asked("t3", "sid-changed", 5), // deferred once, since then it asked again
    sess("t4", { wfc: { ...wfc("sid-moved", NOW - 3 * MIN), asksQuestion: false } }), // deferred once, now plainly finished
    sess("t5", { wfc: { ...wfc("sid-plain", NOW - 8 * MIN), asksQuestion: false } }), // finished, never asked
    ...extra,
  ];
  let overlay = { defers: [] };
  overlay = addDefer(overlay, { sessionId: "sid-deferred", since: NOW - 30 * MIN, reason: REASON, ms: DEFER_MS });
  overlay = addDefer(overlay, { sessionId: "sid-changed", since: NOW - 60 * MIN, reason: null, ms: DEFER_MS });
  overlay = addDefer(overlay, { sessionId: "sid-moved", since: NOW - 90 * MIN, reason: null, ms: DEFER_MS });
  ws.model = { ...CHECK_MODEL, projects };
  ws.sessions = () => sessions;
  ws.queue = () => buildQueue({ projects, sessions, overlays: { harbor: overlay }, now: NOW });
  ws.activityData = (id) => ({ activity: [], decisions: [], defers: id === "harbor" ? overlay.defers : [], handoffs: [], dropped: 0 });
  ws.lanes = () => ({ lanes: [], asOfMs: null, error: null, waiting: false, loaded: true });
  globalThis.__herdr = { shared: () => undefined, settings: () => ({ dark }), setShared() {}, setAgentOrder() {} };
  const host = makeNodeHost({ home: "/Users/owner", now: () => NOW });
  const cx = { notify() {} };
  const view = { host, s: {}, role: "live" };
  board.init(view, {}, cx);
  const tree = board.render(view, cx);
  return { host, tree, row: (address) => textOf(byId(tree, `sara-board-row-${address}`)), all: () => textsOf(tree).join("\n") };
}

test("board: a deferred session says Deferred", () => {
  const b = boardSetup();
  const deferred = b.row("t1");
  assert.ok(deferred !== null, "the deferred session has a card");
  assert.ok(deferred.includes("Deferred"), `a neutral chip: ${deferred}`);
  assert.ok(deferred.includes("1 Dec 07:42"), `with the defer time at the project's offset: ${deferred}`);
  assert.ok(!b.all().includes(REASON), "the defer's reason is not drawn");
  const chip = lineNode(b.tree, "Deferred 1 Dec 07:42");
  assert.ok(chip, "the chip is its own element");
  // it is a Finished card, not a Needs-you one
  assert.ok(!callArgs(byId(b.tree, "sara-board-row-t1"), "border_color").some((a) => a[0] === tokens(true).gold), "no gold border: it left Needs you");
  // the others say nothing of it
  for (const a of ["t2", "t5"]) assert.ok(!b.row(a).includes("Deferred"), `${a}: ${b.row(a)}`);
});

test("board: a session whose since changed no longer says Deferred", () => {
  const b = boardSetup();
  assert.ok(b.row("t3") !== null && !b.row("t3").includes("Deferred"), `asked again after its defer: ${b.row("t3")}`);
  assert.ok(b.row("t3").includes("Asked"), "it is back in Needs you as Asked");
  assert.ok(b.row("t4") !== null && !b.row("t4").includes("Deferred"), `finished with a newer since: ${b.row("t4")}`);
});

// ---- SA-30: a narrow card wraps its rows instead of running past its edge ---------------------------------------------
// A chip never shrinks (ui/kit.js chip is flex_none), and neither does a time: a row of them is wider than a narrow card
// unless it wraps. The owner's screenshot had "wrote 1h 18m ago" past a lane's right edge.

const kids = (n) => n.__calls.filter(([k]) => k === "child").map(([, a]) => a[0]);
const has = (n, name) => n.__calls.some(([k]) => k === name);

test("board: a card's rows of chips wrap instead of running past its edge (SA-30)", () => {
  const b = boardSetup();
  for (const address of ["t1", "t2", "t5"]) {
    const [top, label, meta] = kids(byId(b.tree, `sara-board-row-${address}`));
    assert.ok(has(top, "flex_wrap"), `${address}: the program line with its account, wait and Deferred chips wraps`);
    assert.ok(has(label, "truncate"), `${address}: the label truncates`);
    assert.ok(has(meta, "flex_wrap"), `${address}: the age, machine and "inferred" line wraps`);
  }
});

test("lanes: a lane's first line wraps, so its time stays inside the card (SA-30)", async () => {
  const { laneRow } = await import("../mods/sara/roles/live/lanes.js");
  const { SAMPLE_LANES } = await import("../mods/sara/core/lanes.js");
  globalThis.__herdr = { shared: () => undefined, settings: () => ({ dark: true }) };
  const lane = { ...SAMPLE_LANES[2], state: "handed back", taskId: "SA-25", ageMs: 78 * MIN };
  const [first] = kids(laneRow(tokens(true), lane));
  assert.ok(lineNode(first, "wrote 1h 18m ago"), "the time is on the lane's first line");
  assert.ok(has(first, "flex_wrap"), "the state chip, what it is, the task chip and the time wrap");
});

// ---- SA-31: each Board column is a colour channel ----------------------------------------------------------------------
// The owner: "make the kandabn view more colorfull … i want more tech savvy style colors". A column with cards shows its
// colour in a bar over it, its title, its count and its cards' edges; an empty one stays quiet. Bounds are WCAG's: 4.5:1
// for text, 3:1 for an edge, both on the stage the board sits on.

const rgbOf = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lumOf = (c) => c.reduce((s, v, i) => s + [0.2126, 0.7152, 0.0722][i] * ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4), 0);
const contrast = (a, b) => {
  const [hi, lo] = [lumOf(a), lumOf(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
// "#rrggbbaa" painted over a solid "#rrggbb"
const blend = (top, under) => {
  const a = top.length === 9 ? parseInt(top.slice(7), 16) / 255 : 1;
  return rgbOf(top).map((v, i) => Math.round(v * a + rgbOf(under)[i] * (1 - a)));
};
const TITLES = { needs: "Needs you", working: "Working", finished: "Finished", idle: "Idle" };
const working = () => sess("t6", { column: "working", herdrStatus: "working", wfc: { ...wfc("sid-work", NOW - 2 * MIN), state: "working", asksQuestion: false } });

for (const dark of [false, true]) {
  const name = dark ? "dark" : "light";
  test(`board: each column shows its colour in its bar, title, count and card edges (SA-31, ${name})`, () => {
    const c = tokens(dark);
    const b = boardSetup({ dark, extra: [working()] }); // needs t2 t3, working t6, finished t1 t4 t5, idle none
    const want = { needs: [c.gold, c.amber], working: [c.cyan, c.cyan], finished: [c.mint, c.mint], idle: [c.violet, c.violet] };
    for (const [col, [bar, text]] of Object.entries(want)) {
      const on = col !== "idle";
      const [barNode, title, count] = ["bar", "title", "count"].map((part) => byId(b.tree, `sara-board-${part}-${col}`));
      assert.ok(barNode && title && count, `${name} ${col}: the column has its bar, title and count`);
      assert.deepEqual(callArgs(barNode, "bg"), [[on ? bar : `${bar}${c.wash}`]], `${name} ${col}: the bar`);
      assert.equal(textOf(title), TITLES[col]);
      const [[ink]] = callArgs(title, "text_color");
      assert.equal(ink, on ? text : c.quiet, `${name} ${col}: the title's colour`);
      const r = contrast(rgbOf(ink), rgbOf(c.stage));
      assert.ok(r >= 4.5, `${name} ${col} title on the stage: ${r.toFixed(2)}:1, bound 4.5:1`);
      const [[countInk]] = callArgs(count, "text_color");
      assert.equal(countInk, on ? text : c.quiet, `${name} ${col}: the count's colour`);
      const [[fill]] = callArgs(count, "bg");
      const rc = contrast(rgbOf(countInk), blend(fill, c.stage));
      assert.ok(rc >= 4.5, `${name} ${col} count on its wash: ${rc.toFixed(2)}:1, bound 4.5:1`);
    }
    assert.equal(textOf(byId(b.tree, "sara-board-count-finished")), "3");
    // a card's edge is its column's colour, 3 px on the left; Needs you keeps its gold
    for (const [address, col] of [["t2", "needs"], ["t6", "working"], ["t5", "finished"]]) {
      const card = byId(b.tree, `sara-board-row-${address}`);
      assert.deepEqual(callArgs(card, "border_l"), [[3]], `${name} ${address}: a 3 px left edge`);
      const [[edge]] = callArgs(card, "border_color");
      if (col === "needs") {
        assert.equal(edge, c.gold, `${name} ${address}: gold, as before`);
        continue;
      }
      assert.equal(edge, `${want[col][1]}${c.edge}`, `${name} ${address}: the column's colour at the edge alpha`);
      const re = contrast(blend(edge, c.card), rgbOf(c.stage));
      assert.ok(re >= 3, `${name} ${address} edge on the stage: ${re.toFixed(2)}:1, bound 3:1`);
    }
  });
}

test("board and Gantt: a working session and an in-progress bar are the same cyan (SA-31)", async () => {
  const { deliveryColor } = await import("../mods/sara/roles/gantt/rows.js");
  for (const dark of [false, true]) {
    const b = boardSetup({ dark, extra: [working()] });
    const node = byId(b.tree, "sara-board-bar-working");
    assert.ok(node, "the Working column has its bar");
    const [[bar]] = callArgs(node, "bg");
    assert.equal(bar, deliveryColor(tokens(dark), "in_progress"), `${dark ? "dark" : "light"}: one colour for live work`);
  }
});
