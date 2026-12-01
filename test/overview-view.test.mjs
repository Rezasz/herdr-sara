// roles/overview.js and roles/overview/* laid out against GPUI stand-ins: every builder call is recorded and `when`
// runs its body, so a render that throws, or leaves a section out, fails here. The strings the render passes are read
// back. (Real pixels need the live window; see the SA-17 report.)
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
    const body = names
      .map((n) =>
        url === "stub:herdr"
          ? `export const ${n} = (...a) => (globalThis.__herdr?.[${JSON.stringify(n)}] ?? (() => undefined))(...a);`
          : `export const ${n} = (...a) => globalThis.__node(${JSON.stringify(n)}, a);`,
      )
      .join("\n");
    return { format: "module", source: body, shortCircuit: true };
  },
});

// A chainable node that remembers every argument; `when(cond, fn)` runs `fn` on the node when `cond` holds.
function node(args = []) {
  const self = new Proxy(() => {}, {
    get: (_t, k) => {
      if (k === "__args") return args;
      if (typeof k === "symbol") return undefined;
      if (k === "when") return (cond, fn) => (cond && fn(self), self);
      return (...a) => (args.push(...a), self);
    },
    apply: (_t, _this, a) => node(a),
  });
  return self;
}
globalThis.__node = (_name, a) => node(a);

const texts = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (typeof v === "function" && v.__args) texts(v.__args, out);
  return out;
};

const { default: overview } = await import("../mods/sara/roles/overview.js");
const { answerAction, rowButtons } = await import("../mods/sara/roles/overview/decisions.js");
const { chip } = await import("../mods/sara/ui/kit.js");
const { tokens } = await import("../mods/sara/ui/tokens.js");
const { getWorkspace, resetWorkspace } = await import("../mods/sara/adapters/workspace.js");
const { makeNodeHost } = await import("./helpers/host.mjs");
const { buildQueue } = await import("../mods/sara/core/needs.js");
const { decisionRows, rowActions } = await import("../mods/sara/core/overview.js");
const { CHECK_MODEL, CHECK_SESSIONS } = await import("../mods/sara/data/check-model.js");

const HARBOR = CHECK_MODEL.projects[0];
const HERON = JSON.parse(readFileSync(join(MOD, "../../test/fixtures/snapshots/heron-count-2026-12-01T0459.json"), "utf8"));
const cx = { notify() {} };

// Renders the Overview on the check workspace, with the model, snapshot, selection and queue the test names.
function render({ sel, project = HARBOR, snapshot = null, queue = null, dark = true } = {}) {
  resetWorkspace();
  const host = makeNodeHost({ checking: true, home: "/Users/owner" });
  const ws = getWorkspace(host);
  ws.model = { ...CHECK_MODEL, projects: [project] };
  ws.snapshot = () => snapshot;
  if (queue) ws.queue = () => queue;
  globalThis.__herdr = { shared: (k) => (k === "sara.sel" ? sel : undefined), settings: () => ({ dark }) };
  const view = { host, s: {} };
  overview.init(view, {}, cx);
  const tree = overview.render(view, cx);
  return { view, ws, tree, text: texts(tree).join("\n") };
}

// Every recorded node, however deep, for which `pred(args)` holds.
function findNodes(v, pred, out = []) {
  if (typeof v === "function" && v.__args) {
    if (pred(v.__args)) out.push(v);
    findNodes(v.__args, pred, out);
  } else if (Array.isArray(v)) v.forEach((x) => findNodes(x, pred, out));
  return out;
}
const hexes = (node) => node.__args.filter((a) => typeof a === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(a));

// WCAG contrast, and a colour `alpha` of the way over a background.
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = ([r, g, b]) => [r, g, b].reduce((sum, v, i) => sum + [0.2126, 0.7152, 0.0722][i] * ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4), 0);
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const over = (fg, bg, alpha) => fg.map((v, i) => Math.round(v * alpha + bg[i] * (1 - alpha)));

const count = (text, needle) => text.split(needle).length - 1;

test("overview view: the live check model shows every section", () => {
  const { text } = render({ sel: { projectId: "harbor" } });
  for (const want of ["Harbor Notes", "Decisions", "Goals", "Remaining", "Quality", "Releases", "Risks", "2 / 8", "Permission prompt", "t3 · Claude Code", "no recommendation", "Recommendation: fuzzy, prefix matches first", "blocks QA-2", "Live source"]) {
    assert.ok(text.includes(want), `missing "${want}"`);
  }
  assert.ok(text.includes("No goals source is configured"), "goals have no live source");
  assert.ok(text.includes("QA-2 blocked by M2 gate"), "derived risk");
  assert.ok(text.includes("derived"));
  assert.ok(text.includes("Release window opens"));
  assert.ok(text.includes("Replace the placeholder sync interval"), "follow-up");
});

test("overview view: the snapshot source shows the report's figures and plain not-in-snapshot lines", () => {
  const project = { ...HARBOR, hasSnapshot: true };
  const { text } = render({ sel: { projectId: "harbor", source: "snapshot" }, project, snapshot: HERON });
  for (const want of ["Report snapshot", "report heron-count-progress-report.html", "Planned tasks done", "66 of 78", "BUILD LOG", "1. Home is a live board", "Count database live"]) {
    assert.ok(text.includes(want), `missing "${want}"`);
  }
  // today's snapshot carries the quality, remaining and risks tables (SA-12 fix round) and three goal sets: each table
  // draws with its header, and nothing says "Not in this snapshot"
  for (const want of ["Blocking script / Result", "Waiting on", "Next step", "Redesign goals", "Migration Dashboard goals", "Rules that must never break"]) {
    assert.ok(text.includes(want), `missing "${want}"`);
  }
  assert.equal(count(text, "Not in this snapshot"), 0);
  // a snapshot whose three tables are empty says so in three plain lines, no crash
  const empty = { columns: [], rows: [] };
  const bare = { ...HERON, figures: { ...HERON.figures, quality: empty, remaining: empty, risks: empty } };
  assert.equal(count(render({ sel: { projectId: "harbor", source: "snapshot" }, project, snapshot: bare }).text, "Not in this snapshot"), 3);
  assert.ok(!text.includes("No goals source is configured"));
  // the live queue is still on screen: the need-you button lands here whichever source is chosen
  assert.ok(text.includes("Permission prompt"));
  // …and its card says so: the queue's banner is Live source, not the snapshot's
  assert.ok(text.includes("Live source"));
});

test("overview view: quality, remaining and risks tables and goal sets render when the snapshot has them", () => {
  const snapshot = {
    ...HERON,
    figures: {
      ...HERON.figures,
      quality: { columns: ["Check", "Result"], rows: [["Unit tests", "1,396 / 1,397"]] },
      remaining: { columns: ["Task", "State"], rows: [["RD-20", "Blocked on the owner"]] },
      risks: { columns: ["Risk", "Owner"], rows: [["Flaky upload on slow networks", "owner"]] },
      goals: HERON.figures.goals.map((g, i) => ({ ...g, set: i < 10 ? "Redesign goals" : "Migration Dashboard goals" })),
    },
  };
  const { text } = render({ sel: { source: "snapshot" }, project: { ...HARBOR, hasSnapshot: true }, snapshot });
  for (const want of ["Unit tests", "1,396 / 1,397", "RD-20", "Blocked on the owner", "Flaky upload on slow networks", "Redesign goals", "Migration Dashboard goals"]) {
    assert.ok(text.includes(want), `missing "${want}"`);
  }
  assert.equal(count(text, "Not in this snapshot"), 0);
});

test("overview view: an unreadable snapshot says so and the queue still renders", () => {
  const { text } = render({ sel: { source: "snapshot" }, project: { ...HARBOR, hasSnapshot: true }, snapshot: { schema: "nope" } });
  assert.ok(text.includes("The snapshot could not be read."));
  assert.ok(text.includes("Permission prompt"));
  // a snapshot the project has, but the workspace has no JSON for
  assert.ok(render({ sel: { source: "snapshot" }, project: { ...HARBOR, hasSnapshot: true }, snapshot: null }).text.includes("The snapshot could not be read."));
});

test("overview view: a project with nothing in it renders", () => {
  const bare = { id: "bare", name: "Bare", tz: { name: "UTC", offsetMin: 0 }, repos: [], source: { state: "none", asOfMs: null, error: null }, hasSnapshot: false, frontMatter: {}, groups: [], tasks: [], needs: [], followups: [], milestones: [], unparsed: 0 };
  const { text } = render({ sel: { projectId: "bare" }, project: bare, queue: { rows: [], counts: { total: 0, decisions: 0, sessions: 0 } } });
  assert.ok(text.includes("Nothing needs you."));
  assert.ok(text.includes("No tests line in the HANDOFF front matter."));
  assert.ok(text.includes("No source configured"));
});

test("overview view: a WFC message or action never reaches the render", () => {
  const sess = { ...CHECK_SESSIONS[0], message: "TOPSECRET-top", action: "TOPSECRET-action", wfc: { ...CHECK_SESSIONS[0].wfc, message: "TOPSECRET-wfc?", action: "TOPSECRET-act" } };
  const queue = buildQueue({ projects: CHECK_MODEL.projects, sessions: [sess], overlays: {}, now: CHECK_MODEL.builtAt });
  const { text } = render({ sel: { section: "decisions" }, queue });
  assert.ok(text.includes("Permission prompt"));
  assert.doesNotMatch(text, /TOPSECRET/);
});

test("overview view: a button is enabled exactly where answerAction gives a handler", () => {
  // The check queue plus an Asked session no store binding holds: it can be opened and deferred, never answered.
  const asked = {
    ...CHECK_SESSIONS[1], address: "t5", taskKey: null, link: null, role: null, waiting: "asked", herdrStatus: "idle", column: "needs",
    wfc: { ...CHECK_SESSIONS[1].wfc, sessionId: "check-0005", state: "finished", asksQuestion: true },
  };
  const queue = buildQueue({ projects: [HARBOR], sessions: [...CHECK_SESSIONS, asked], overlays: {}, now: CHECK_MODEL.builtAt });
  const { view, ws } = render({ sel: {}, queue });
  const rows = decisionRows({ queue: ws.queue(), projects: ws.model.projects });
  const actions = rows.flatMap((r) => rowActions(r).map((a) => [r, a]));
  assert.ok(actions.length >= 6, "the queue offers several actions");
  const handlers = actions.map(([row, action]) => answerAction(view, row, action));
  assert.ok(handlers.some((h) => typeof h === "function"), "some actions work");
  assert.ok(handlers.some((h) => h === null), "and some do not");
  // the check model's merged UI-3 row answers into its HANDOFF; the unbound Asked session cannot be answered
  const ui3 = rows.find((r) => r.key === "harbor:UI-3");
  assert.equal(typeof answerAction(view, ui3, { id: "answer", label: "Answer" }), "function");
  const lone = rows.find((r) => r.sessions.some((s) => s.id === "t5"));
  assert.equal(answerAction(view, lone, { id: "answer", label: "Answer" }), null);
  assert.equal(typeof answerAction(view, lone, { id: "open", label: "Open terminal" }), "function");
  // …and each button the row draws is disabled exactly when its action has no handler
  assert.equal(typeof rowButtons, "function", "decisions.js exports rowButtons");
  let drawn = 0;
  for (const row of rows) {
    const buttons = rowButtons(view, row);
    assert.deepEqual(buttons.map((b) => b.label), rowActions(row).map((a) => a.label));
    for (const [i, b] of buttons.entries()) {
      const works = answerAction(view, row, rowActions(row)[i]) !== null;
      assert.equal(b.disabled, !works, `${row.key} ${b.id} is ${works ? "enabled" : "disabled"}`);
      assert.equal(typeof b.onClick === "function", works, `${row.key} ${b.id} has a click handler exactly when it works`);
      drawn++;
    }
  }
  assert.equal(drawn, actions.length);
});

test("overview view: the not-understood chip shows the count", () => {
  const withUnparsed = (n) => render({ sel: {}, project: { ...HARBOR, unparsed: n } }).text;
  assert.ok(withUnparsed(3).includes("3 lines not understood"));
  assert.ok(withUnparsed(1).includes("1 line not understood"));
  assert.doesNotMatch(withUnparsed(0), /not understood/);
});

test("overview view: the tests line is read once per render", () => {
  let reads = 0;
  const frontMatter = { ...HARBOR.frontMatter, get tests() { reads++; return "unit 5/5 · e2e 9 passed, 2 flaky (2026-10-12)"; } };
  const { text } = render({ sel: {}, project: { ...HARBOR, frontMatter } });
  assert.equal(reads, 1, "one parse feeds Summary, Quality and Risks");
  assert.ok(text.includes("e2e: 2 flaky"), "the risks still see the flaky count");
  assert.ok(text.includes("Tests line dated 2026-10-12"));
});

// M3: each long list stops at its cap and says how many it left out.
const ownerProject = (n) => ({
  ...HARBOR,
  needs: Array.from({ length: n }, (_, i) => ({ key: `k${String(i).padStart(3, "0")}`, done: false, date: "2026-11-30", text: `ask-k${String(i).padStart(3, "0")}`, recommendation: "yes", answeredAt: null, answer: null, taskIds: [], blocks: [], source: { file: "/x", line: 1 } })),
});
const queueOf = (project) => buildQueue({ projects: [project], sessions: [], overlays: {}, now: CHECK_MODEL.builtAt });

test("overview view: the decisions queue shows 50 rows and counts the rest", () => {
  const project = ownerProject(60);
  const { tree, text } = render({ sel: {}, project, queue: queueOf(project) });
  // the card only: the Risks section lists decisions open over a day as well
  const card = texts(findNodes(tree, (a) => a.includes("sara-ov-decisions"))[0]).join("\n");
  assert.equal((card.match(/ask-k\d{3}/g) ?? []).length, 50);
  assert.ok(card.includes("ask-k049") && !card.includes("ask-k050"));
  assert.ok(text.includes("+10 more in the queue"));
  assert.ok(text.includes("60 need you"), "the header still counts every row");
  const fifty = ownerProject(50);
  assert.doesNotMatch(render({ sel: {}, project: fifty, queue: queueOf(fifty) }).text, /more in the queue/);
});

test("overview view: follow-ups, derived risks and figure tables are capped", () => {
  const followups = Array.from({ length: 25 }, (_, i) => ({ id: `f${i}`, text: `follow-${String(i).padStart(2, "0")}` }));
  const tasks = Array.from({ length: 25 }, (_, i) => ({ ...HARBOR.tasks[7], id: `B-${i}`, key: `harbor:B-${i}`, title: `blocked ${i}`, gates: [`G${i}`] }));
  const bare = { ...HARBOR, followups, tasks, needs: [] };
  const live = render({ sel: {}, project: bare, queue: queueOf(bare) }).text;
  assert.equal((live.match(/follow-\d\d/g) ?? []).length, 20);
  assert.ok(live.includes("+5 more follow-ups"));
  assert.equal((live.match(/B-\d+ blocked by G\d+/g) ?? []).length, 20);
  assert.ok(live.includes("+5 more risks"));
  const rows = (n) => Array.from({ length: n }, (_, i) => [`row-${String(i).padStart(3, "0")}`, "x"]);
  const snapshot = { ...HERON, figures: { ...HERON.figures, quality: { columns: ["A", "B"], rows: rows(250) }, remaining: { columns: ["A", "B"], rows: rows(200) }, risks: { columns: ["A", "B"], rows: rows(201) } } };
  const snap = render({ sel: { source: "snapshot" }, project: { ...HARBOR, hasSnapshot: true }, snapshot }).text;
  assert.equal((snap.match(/row-\d{3}/g) ?? []).length, 200 * 3);
  assert.equal(count(snap, "+50 more rows"), 1);
  assert.equal(count(snap, "+1 more row"), 1);
  assert.ok(snap.includes("row-199") && !snap.includes("row-200"));
});

test("overview view: the Decisions card lists only open questions, in either source (SA-29)", () => {
  const need = (key, done, text) => ({ key, done, date: "2026-11-30", text, recommendation: "yes", answeredAt: done ? 1_000 : null, answer: done ? "ok" : null, taskIds: [], blocks: [], source: { file: "/x", line: 1 } });
  const needs = [...Array.from({ length: 120 }, (_, i) => need(`d${i}`, true, `old-${i}`)), need("o1", false, "still-open")];
  for (const [source, extra] of [["live", {}], ["snapshot", { hasSnapshot: true }]]) {
    const project = { ...HARBOR, needs, ...extra };
    const queue = buildQueue({ projects: [project], sessions: [], overlays: {}, now: CHECK_MODEL.builtAt });
    const { text } = render({ sel: { projectId: "harbor", source }, project, queue, snapshot: HERON });
    assert.ok(text.includes("still-open"), source);
    assert.ok(text.includes("1 needs you"), source);
    for (const gone of ["old-", "ANSWERED", "ASKS IN THE REPORT", "Search engine accounts."]) assert.ok(!text.includes(gone), `${source}: "${gone}" is listed`);
    assert.ok(!/\+\d+ older/.test(text), `${source}: the answered list's "+N older" line is drawn`);
  }
});

test("overview view: wrong-typed model data renders", () => {
  const project = { ...HARBOR, tasks: "nope", needs: [null, 4, { done: true, key: "k", text: "kept" }], followups: null, frontMatter: { tests: 5 } };
  const queue = { rows: [null, { key: "a", kind: "owner", projectId: "harbor", taskKey: 7, ageMs: 5, reasons: ["decision"], sessions: [null], items: [null, { item: { key: "i", text: "asked", taskIds: [null] }, projectId: "harbor", ageMs: 1 }] }] };
  for (const q of [queue, { rows: queue.rows.slice(1) }, null]) {
    let text;
    try {
      text = render({ sel: {}, project, queue: q ?? { rows: [] } }).text; // a queue with no counts, rows missing
    } catch (e) {
      assert.fail(`render threw ${e.message}`);
    }
    assert.ok(text.includes("Decisions"));
  }
  assert.ok(render({ sel: {}, project, queue }).text.includes("asked"));
});

test("overview view: the Decisions banner is the live queue's, not the selected project's", () => {
  const project = { ...HARBOR, source: { state: "failed", asOfMs: null, error: "boom-error" } };
  const { tree, text } = render({ sel: {}, project });
  assert.ok(text.includes("Refresh failed"), "the other sections still show the project's own state");
  const [card] = findNodes(tree, (a) => a.includes("sara-ov-decisions"));
  const mine = texts(card).join("\n");
  assert.ok(mine.includes("Live source"));
  assert.ok(mine.includes("all projects"));
  assert.doesNotMatch(mine, /Refresh failed|boom-error|HANDOFF from/);
});

// M6: contrast in the light theme (WCAG 2.1: 4.5:1 for text, 3:1 for a non-text cue).
for (const dark of [false, true]) {
  const name = dark ? "dark" : "light";
  const t = tokens(dark);
  const ink = (hex, bg) => ratio(rgb(hex), rgb(bg));

  // SA-31's review: chips also sit on the stage and on lifted rows (a selected commit, a selected Gantt row, a hovered
  // Board card), so every one of those counts too.
  test(`overview view: every chip reads at 4.5:1 on the card, the panel, the stage and a lifted row (${name})`, () => {
    globalThis.__herdr = { settings: () => ({ dark }) };
    // SA-31 added cyan and violet; each tone draws its own colour (an unknown one falls back to the neutral gray)
    const own = { amber: t.amber, cobalt: t.blue, mint: t.mint, red: t.red, cyan: t.cyan, violet: t.violet };
    for (const tone of ["neutral", "amber", "cobalt", "mint", "red", "cyan", "violet"]) {
      const [edge, wash, fg] = hexes(chip({ text: "x", tone }));
      assert.ok(edge.length === 9 && wash.length === 9 && fg.length === 7, `${tone}: border, wash, text`);
      if (tone !== "neutral") assert.equal(fg, own[tone], `${name} ${tone}: the chip's text is its own tone`);
      for (const parent of ["card", "panel", "stage", "lift"]) {
        const bg = over(rgb(wash), rgb(t[parent]), parseInt(wash.slice(7), 16) / 255);
        const r = ratio(rgb(fg), bg);
        assert.ok(r >= 4.5, `${name} ${tone} chip on ${parent}: ${r.toFixed(2)}:1, bound 4.5:1`);
      }
    }
  });

  test(`overview view: the open-decisions number and the Decisions outline are legible (${name})`, () => {
    const { tree } = render({ sel: { section: "decisions" }, dark });
    const [tile] = findNodes(tree, (a) => a.some((x) => typeof x === "function" && x.__args?.includes("Open decisions")));
    const [value] = findNodes(tile, (a) => a.includes("2") && a.includes(18) && hexes({ __args: a }).length === 1);
    const [numberColor] = hexes(value);
    for (const parent of ["card", "panel"]) {
      const r = ink(numberColor, t[parent]);
      assert.ok(r >= 4.5, `${name} open-decisions number on ${parent}: ${r.toFixed(2)}:1, bound 4.5:1`);
    }
    const [card] = findNodes(tree, (a) => a.includes("sara-ov-decisions"));
    const outline = hexes(card)[1]; // [fill, border]
    for (const parent of ["card", "panel"]) {
      const r = ink(outline, t[parent]);
      assert.ok(r >= 3, `${name} Decisions outline on ${parent}: ${r.toFixed(2)}:1, bound 3:1`);
    }
  });
}
