// The Inspector (roles/inspector.js and its sections) and the schedule form (roles/schedule.js) laid out against GPUI
// stand-ins, as test/overview-view.test.mjs does: every builder call is recorded and `when` runs its body, so a render
// that throws, leaves a section out or reaches the host fails here. The save path runs against the real store over a
// temp app home (a Node host); the only fakes are GPUI, Herdr's own functions and the workspace's refresh.
// The 20,000-row render runs in a child (this file again, with SARA_VIEW_CHILD set) under a 10 s cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STUBS = { herdr: new Set(), "gpui-kit": new Set(), "gpui-base": new Set() };
const HERE = dirname(fileURLToPath(import.meta.url));
const MOD = join(HERE, "../mods/sara");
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
          : n === "InputState"
            ? "export const InputState = globalThis.__InputState;"
            : `export const ${n} = globalThis.__mk(${JSON.stringify(n)});`,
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
// `div()` and `Input.new(state)` both make a node.
globalThis.__mk = () => new Proxy(() => {}, { apply: (_t, _this, a) => node(a), get: (_t, k) => (k === "new" ? (...a) => node(a) : undefined) });
// An input with the three calls the form uses; `type` is what the owner's typing does: a new value and a change event.
globalThis.__InputState = {
  new: ({ value = "", placeholder = "" } = {}) => {
    const handlers = [];
    const st = {
      v: value,
      placeholder,
      value: () => st.v,
      set_value: (x) => void (st.v = x),
      on: (evt, fn) => void (evt === "change" && handlers.push(fn)),
      type(x) {
        st.v = x;
        for (const fn of handlers) fn(null, { notify() {} });
      },
    };
    return st;
  },
};

const texts = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (typeof v === "function" && v.__args) texts(v.__args, out);
  return out;
};
function findNodes(v, pred, out = []) {
  if (typeof v === "function" && v.__args) {
    if (pred(v.__args)) out.push(v);
    findNodes(v.__args, pred, out);
  } else if (Array.isArray(v)) v.forEach((x) => findNodes(x, pred, out));
  return out;
}
const hexes = (n) => n.__args.filter((a) => typeof a === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(a));
// The element with this id calls its click handler (a button's `onClick`).
function press(tree, id) {
  const [el] = findNodes(tree, (a) => a.includes(id));
  assert.ok(el, `no element ${id}`);
  const fn = el.__args.findLast((a) => typeof a === "function" && !a.__args); // the click is the last handler a button gets
  assert.ok(fn, `${id} has no click handler`);
  return fn({}, { spawn: (f) => f({ notify() {} }), notify() {} });
}

// WCAG contrast, and a colour `alpha` of the way over a background.
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = ([r, g, b]) => [r, g, b].reduce((sum, v, i) => sum + [0.2126, 0.7152, 0.0722][i] * ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4), 0);
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const over = (fg, bg, alpha) => fg.map((v, i) => Math.round(v * alpha + bg[i] * (1 - alpha)));

const { default: inspector } = await import("../mods/sara/roles/inspector.js");
const schedule = await import("../mods/sara/roles/schedule.js");
const { tokens } = await import("../mods/sara/ui/tokens.js");
const { getWorkspace, resetWorkspace } = await import("../mods/sara/adapters/workspace.js");
const { createStore } = await import("../mods/sara/adapters/store.js");
const { makeNodeHost } = await import("./helpers/host.mjs");
const { formatTime } = await import("../mods/sara/core/time.js");
const { CHECK_MODEL } = await import("../mods/sara/data/check-model.js");

const HARBOR = CHECK_MODEL.projects[0];
const HERON = 240;
const heron = (d, h = 0, m = 0) => Date.UTC(2026, 11, d, h - 4, m); // December 2026, UTC+04:00
const shown = (ms) => formatTime(ms, HERON, "D MMM YYYY HH:mm");
const cx = { notify() {}, spawned: 0, spawn(fn) { this.spawned++; return fn(this); } };

// The Inspector on the check workspace holding `projects`, with the selection `sel` (project id and task key).
function renderInspector({ projects, sel, dark = true, host = makeNodeHost({ checking: true }), store = null }) {
  resetWorkspace();
  const ws = getWorkspace(makeNodeHost({ checking: true }));
  ws.model = { ...CHECK_MODEL, projects };
  if (store) ws.store = store;
  globalThis.__herdr = { shared: (k) => (k === "sara.sel" ? sel : undefined), settings: () => ({ dark }) };
  const view = { host, s: {} };
  const tree = inspector.render(view, cx);
  return { view, ws, tree, text: texts(tree).join("\n") };
}

// The same project as another one: its id and its tasks' keys.
const asProject = (project, id, name) => ({ ...project, id, name, tasks: project.tasks.map((t) => ({ ...t, key: `${id}:${t.id}` })) });
const withTask = (project, id, over) => ({ ...project, tasks: project.tasks.map((t) => (t.id === id ? { ...t, ...over } : t)) });

if (process.env.SARA_VIEW_CHILD === "deps") {
  // 10,000 predecessors and 10,000 successors of C-1, A-1 being both: render time and what was drawn
  const mk = (id, deps = []) => ({ ...HARBOR.tasks[0], key: `harbor:${id}`, id, title: `Task ${id}`, delivery: "planned", group: null, deps: deps.map((d) => ({ id: d, source: "plan", raw: d })) });
  const N = 10_000;
  const tasks = [mk("C-1", Array.from({ length: N }, (_, i) => `A-${i + 1}`))];
  for (let i = 1; i <= N; i++) tasks.push(mk(`A-${i}`, i === 1 ? ["C-1"] : []), mk(`B-${i}`, ["C-1"]));
  const project = { ...HARBOR, tasks, needs: [] };
  const t0 = Date.now();
  const { text } = renderInspector({ projects: [project], sel: { projectId: "harbor", taskKey: "harbor:C-1" } });
  const ms = Date.now() - t0;
  const count = (needle) => text.split(needle).length - 1;
  console.log(JSON.stringify({ ms, pred: count("sara-inspector-dep-pred-"), succ: count("sara-inspector-dep-succ-"), plain: count("sara-inspector-dep-harbor"), more: [...text.matchAll(/\+(\d+) more/g)].map((m) => Number(m[1])), a1: text.includes("sara-inspector-dep-pred-harbor:A-1") && text.includes("sara-inspector-dep-succ-harbor:A-1") }));
  process.exit(0);
}

test("inspector view: a task shows its own project's planned dates, never another's", () => {
  const a = withTask(HARBOR, "UI-3", { planned: { start: heron(3, 10), finish: heron(5, 18) } });
  const b = asProject(withTask(HARBOR, "UI-3", { planned: { start: heron(9, 8), finish: null } }), "other", "Other");
  const lines = (r) => r.text.split("\n");
  const first = renderInspector({ projects: [a, b], sel: { projectId: "harbor", taskKey: "harbor:UI-3" } });
  assert.ok(first.text.includes(`${shown(heron(3, 10))} → ${shown(heron(5, 18))}`), "A's own dates");
  // the review's race: A was shown, then B's task with the same id is selected; nothing of A may remain
  const second = renderInspector({ projects: [a, b], sel: { projectId: "other", taskKey: "other:UI-3" } });
  assert.ok(second.text.includes(`${shown(heron(9, 8))} → —`), "B's own dates");
  assert.ok(!second.text.includes(shown(heron(3, 10))) && !second.text.includes(shown(heron(5, 18))), "none of A's dates");
  // a task with no planned dates says so, whatever the other project has
  const none = renderInspector({ projects: [a, asProject(HARBOR, "other", "Other")], sel: { projectId: "other", taskKey: "other:UI-3" } });
  assert.ok(!none.text.includes(shown(heron(3, 10))));
  assert.ok(lines(none).includes("Planned") && lines(none).includes("—"), "the Planned fact is there and empty");
  // an out-of-range value from a hand-edited file reads as no date (the model already nulls it; the view does not trust it)
  const wild = renderInspector({ projects: [withTask(HARBOR, "UI-3", { planned: { start: 1e20, finish: Number.NaN }, earliestStart: 1e20 })], sel: { projectId: "harbor", taskKey: "harbor:UI-3" } });
  assert.ok(!/NaN|\de\+\d/.test(wild.text), "no NaN or exponent in the text");
});

test("inspector view: render makes no host call and starts no task", () => {
  const host = makeNodeHost(); // not checking: the old render read the overlay here
  let reads = 0;
  const store = { loadOverlay: async () => (reads++, { planned: { "UI-3": { start: 1, finish: 2 } } }) };
  const spawned = cx.spawned;
  for (let i = 0; i < 3; i++) {
    renderInspector({ projects: [withTask(HARBOR, "UI-3", { planned: { start: heron(3), finish: heron(4) } })], sel: { projectId: "harbor", taskKey: "harbor:UI-3" }, host, store });
  }
  assert.equal(reads, 0, "no overlay read from render");
  assert.equal(cx.spawned, spawned, "no task spawned from render");
  assert.deepEqual(host.calls, { exec: [], hc: [], run: [], read: [], write: [], setShared: [] }, "no host call at all");
});

test("inspector view: dependency rows are bounded and their ids cannot collide", () => {
  const env = { ...process.env, SARA_VIEW_CHILD: "deps" };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { encoding: "utf8", timeout: 10_000, env });
  assert.notEqual(r.error?.code, "ETIMEDOUT", "no result in 10 s");
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1));
  assert.ok(out.ms < 200, `20,000 links rendered in ${out.ms} ms (limit 200 ms)`);
  assert.ok(out.pred > 0 && out.pred <= 51, `${out.pred} predecessor rows (limit 51)`);
  assert.ok(out.succ > 0 && out.succ <= 51, `${out.succ} successor rows (limit 51)`);
  assert.equal(out.plain, 0, "every row id says which list it is in");
  assert.equal(out.a1, true, "a task that is both gets two distinct ids");
  // 10,000 predecessors; 10,001 successors (B-1..B-10000 and A-1); 50 rows shown in each
  assert.deepEqual(out.more.sort((x, y) => x - y), [9950, 9951], "'+N more' on both lists");
});

test("inspector view: a 1 MiB title is clipped in both headings", () => {
  const long = "T".repeat(1 << 20);
  const project = withTask(HARBOR, "UI-3", { title: long });
  const longest = (text) => Math.max(...text.split("\n").map((l) => l.length));
  const insp = renderInspector({ projects: [project], sel: { projectId: "harbor", taskKey: "harbor:UI-3" } });
  assert.ok(longest(insp.text) < 1000, `Inspector's longest line: ${longest(insp.text)} characters (limit 999)`);
  assert.ok(insp.text.includes("UI-3 · TTT") && insp.text.includes("…"), "clipped with an ellipsis");
  resetWorkspace();
  const ws = getWorkspace(makeNodeHost({ checking: true }));
  ws.model = { ...CHECK_MODEL, projects: [project] };
  globalThis.__herdr = { settings: () => ({ dark: true }) };
  const view = { host: makeNodeHost({ checking: true }), s: {} };
  schedule.default.init(view, { projectId: "harbor", taskKey: "harbor:UI-3" }, cx);
  const text = texts(schedule.default.render(view, cx)).join("\n");
  assert.ok(longest(text) < 1000, `form's longest line: ${longest(text)} characters (limit 999)`);
  assert.ok(text.includes("Edit schedule · UI-3 · TTT") && text.includes("…"));
});

// SA-16's own colour pairs: text 4.5:1, a mark that carries meaning 3:1 (the kit's chip borders are the kit's)
test("inspector view: the colour pairs SA-16 chose meet their bounds in both themes", () => {
  const rows = [];
  for (const dark of [true, false]) {
    const c = tokens(dark);
    const r = renderInspector({ projects: [HARBOR], sel: { projectId: "harbor", taskKey: "harbor:QA-2" }, dark });
    const used = new Set(findNodes(r.tree, () => true).flatMap(hexes));
    assert.ok(!used.has(c.lineSoft), `${dark ? "dark" : "light"}: no hairline row outline (lineSoft is 1.2:1)`);
    assert.ok(!used.has(c.gold), `${dark ? "dark" : "light"}: the open decision is marked amber, not gold`);
    // the open decision's border is the amber token on the panel it sits on and the side it sits in
    const [open] = findNodes(r.tree, (a) => texts(a).join("\n").includes("no recommendation") && hexes({ __args: a }).includes(c.amber) && a.includes(1));
    assert.ok(open, "the open decision row has an amber border");
    for (const [name, on] of [["panel", c.panel], ["side", c.side]]) {
      const x = ratio(rgb(c.amber), rgb(on));
      rows.push([dark ? "dark" : "light", `decision border on ${name}`, x.toFixed(2), 3]);
      assert.ok(x >= 3, `${dark ? "dark" : "light"} decision border on ${name}: ${x.toFixed(2)} (bound 3)`);
    }
  }
  assert.ok(rows.length === 4);
});

// ---- the schedule form -------------------------------------------------------------------------------------------

// A form for harbor:UI-3 on the check workspace, with a real store over a temp app home and Herdr's calls recorded.
async function formOn({ overlay = {}, model = HARBOR, wrapHost = (h) => h } = {}) {
  resetWorkspace();
  const host = makeNodeHost({ checking: true });
  const ws = getWorkspace(host);
  ws.model = { ...CHECK_MODEL, projects: [model] };
  const storeHost = makeNodeHost();
  await createStore(storeHost).update("harbor", (ov) => Object.assign(ov, overlay)); // seeded before any wrapper
  const store = createStore(wrapHost(storeHost));
  const refreshes = [];
  ws.store = store;
  ws.refresh = async (id) => void refreshes.push(id);
  const notes = [];
  const closed = [];
  globalThis.__herdr = { notify: (n) => notes.push(n), closeOverlay: (o) => closed.push(o), settings: () => ({ dark: true }), shared: () => undefined };
  const view = { host, s: {} };
  const spawned = cx.spawned;
  schedule.default.init(view, { projectId: "harbor", taskKey: "harbor:UI-3", overlay: "ov-1" }, cx);
  const disk = async () => JSON.parse(await storeHost.readTextFile(`${storeHost.appHome()}/sara/projects/harbor.json`));
  return { view, ws, store, storeHost, refreshes, notes, closed, disk, spawned: () => cx.spawned - spawned, render: () => schedule.default.render(view, cx) };
}

test("schedule form: the planned dates are in the form at init, from the model", async () => {
  const model = withTask(HARBOR, "UI-3", { planned: { start: heron(3, 10), finish: heron(5, 18, 30) }, earliestStart: heron(2) });
  const f = await formOn({ model });
  const v = (k) => f.view.s.inputs[k].value();
  assert.deepEqual([v("plannedStart"), v("plannedFinish"), v("earliestStart")], ["2026-12-03 10:00", "2026-12-05 18:30", "2026-12-02 00:00"], "filled synchronously, before any task runs");
  assert.equal(f.spawned(), 0, "init spawns no overlay read");
  // a save of only the earliest start keeps the planned dates it showed (and the ones the form never could show)
  f.view.s.inputs.earliestStart.type("2026-12-08");
  await schedule.save(f.view, cx);
  const saved = (await f.disk()).planned["UI-3"];
  assert.deepEqual(saved, { start: heron(3, 10), finish: heron(5, 18, 30) });
  // a model task with no planned dates starts empty and a save writes none
  const empty = await formOn();
  assert.equal(empty.view.s.inputs.plannedStart.value(), "");
  await schedule.save(empty.view, cx);
  assert.deepEqual((await empty.disk()).planned, {});
});

test("schedule form: a save writes once, refreshes the workspace, posts a toast and closes", async () => {
  const f = await formOn();
  f.view.s.inputs.plannedStart.type("2026-12-04 09:00");
  f.view.s.inputs.earliestStart.type("2026-12-04");
  const before = f.storeHost.calls.write.length;
  await schedule.save(f.view, cx);
  assert.equal(f.storeHost.calls.write.length - before, 1, "one write");
  const ov = await f.disk();
  assert.deepEqual(ov.constraints, [{ taskId: "UI-3", earliestStart: heron(4) }]);
  assert.deepEqual(ov.planned, { "UI-3": { start: heron(4, 9), finish: null } });
  assert.deepEqual(f.refreshes, ["harbor"], "the workspace was refreshed for this project");
  assert.equal(f.notes.length, 1);
  assert.equal(f.notes[0].title, "Schedule saved");
  assert.deepEqual(f.closed, ["ov-1"]);
  assert.equal(f.view.s.error, null);
  await schedule.save(f.view, cx);
  assert.equal(f.storeHost.calls.write.length - before, 1, "a second Save after saving writes nothing");
});

test("schedule form: a conflict shows what happened, writes nothing and stays open", async () => {
  let rival = 0;
  const f = await formOn({
    wrapHost: (h) => ({
      ...h,
      // another writer lands a different file just before each of the form's two attempts
      writeTextFile: async (path, text, expected) => {
        if (rival < 2) {
          rival++;
          await h.writeTextFile(path, JSON.stringify({ ...JSON.parse(expected), rivalNote: rival }) + "\n", expected);
        }
        return h.writeTextFile(path, text, expected);
      },
    }),
  });
  f.view.s.inputs.earliestStart.type("2026-12-04");
  await schedule.save(f.view, cx);
  const ov = await f.disk();
  assert.equal(ov.rivalNote, 2, "the rival's file stands");
  assert.deepEqual(ov.constraints, [], "nothing of the form was written");
  assert.ok(f.view.s.conflict, "the conflict is held");
  assert.deepEqual(f.refreshes, [], "no refresh");
  assert.deepEqual(f.closed, [], "stays open");
  assert.equal(f.notes.length, 0);
  assert.equal(f.view.s.saved, false);
  const text = texts(f.render()).join("\n");
  assert.ok(text.includes("Nothing was overwritten"), "the notice");
  // Save again reads the file as it is now and lands
  await schedule.save(f.view, cx);
  const after = await f.disk();
  assert.equal(after.rivalNote, 2, "the rival's field is kept");
  assert.deepEqual(after.constraints, [{ taskId: "UI-3", earliestStart: heron(4) }]);
  assert.deepEqual(f.refreshes, ["harbor"]);
  assert.deepEqual(f.closed, ["ov-1"]);
});

test("schedule form: a failed write stays open with its reason", async () => {
  const f = await formOn({ wrapHost: (h) => ({ ...h, writeTextFile: async () => { throw new Error("disk full"); } }) });
  // the seeding update above already ran through the real write; from here every write fails
  f.view.s.inputs.earliestStart.type("2026-12-04");
  await schedule.save(f.view, cx);
  assert.equal(f.view.s.error, "Not saved: disk full");
  assert.equal(f.view.s.saved, false);
  assert.deepEqual([f.refreshes, f.closed, f.notes], [[], [], []]);
  assert.ok(texts(f.render()).join("\n").includes("Not saved: disk full"));
  assert.equal(f.view.s.busy, false, "Save can be pressed again");
});

test("schedule form: an overlay field of the wrong type is refused in one plain line", async () => {
  for (const [field, value, line] of [
    ["planned", "oops", "The overlay's planned field is not a map; nothing was saved"],
    ["constraints", { a: 1 }, "The overlay's constraints field is not a list; nothing was saved"],
    ["dependencies", "oops", "The overlay's dependencies field is not a list; nothing was saved"],
  ]) {
    const f = await formOn({ overlay: { [field]: value } });
    const before = await f.disk();
    f.view.s.inputs.earliestStart.type("2026-12-04");
    await schedule.save(f.view, cx);
    assert.equal(f.view.s.error, line, field);
    assert.deepEqual(await f.disk(), before, "nothing written");
    assert.deepEqual([f.refreshes, f.closed, f.notes], [[], [], []]);
    assert.ok(texts(f.render()).join("\n").includes(line));
  }
});

test("schedule form: dependencies are written when the field was touched, and the plan can be taken back", async () => {
  const model = withTask(HARBOR, "UI-3", { deps: [{ id: "UI-2", source: "plan", raw: "UI-2" }] });
  // untouched: whatever else changed, no deps are sent and the store keeps nothing for the task
  const a = await formOn({ model });
  assert.equal(a.view.s.inputs.deps.value(), "UI-2");
  a.view.s.inputs.earliestStart.type("2026-12-04");
  assert.equal("deps" in schedule.formOf(a.view.s), false);
  await schedule.save(a.view, cx);
  assert.deepEqual((await a.disk()).dependencies, []);

  // touched: retyping the plan's own ids writes them, so a partly-read plan cell can be confirmed
  const b = await formOn({ model });
  b.view.s.inputs.deps.type("UI-2");
  assert.deepEqual(schedule.formOf(b.view.s).deps, "UI-2");
  await schedule.save(b.view, cx);
  assert.deepEqual((await b.disk()).dependencies, [{ taskId: "UI-3", deps: ["UI-2"] }]);

  // clearing the field after touching it says "none"
  const c = await formOn({ model });
  c.view.s.inputs.deps.type("");
  await schedule.save(c.view, cx);
  assert.deepEqual((await c.disk()).dependencies, [{ taskId: "UI-3", deps: [] }]);

  // "Use the plan's dependencies" removes the task's store entry, and typing afterwards takes it back
  const d = await formOn({ model, overlay: { dependencies: [{ taskId: "UI-3", deps: ["API-1"] }, { taskId: "QA-1", deps: ["UI-1"] }] } });
  press(d.render(), "sara-schedule-use-plan");
  assert.equal(schedule.formOf(d.view.s).deps, null);
  assert.ok(texts(d.render()).join("\n").includes("plan"), "the form says what will happen");
  await schedule.save(d.view, cx);
  assert.deepEqual((await d.disk()).dependencies, [{ taskId: "QA-1", deps: ["UI-1"] }]);

  const e = await formOn({ model });
  press(e.render(), "sara-schedule-use-plan");
  e.view.s.inputs.deps.type("UI-1");
  assert.equal(schedule.formOf(e.view.s).deps, "UI-1", "typing after the button wins");
});

test("schedule form: the conflict box and the hint meet their contrast bounds in both themes", async () => {
  for (const dark of [true, false]) {
    let rival = 0;
    const f = await formOn({
      wrapHost: (h) => ({
        ...h,
        writeTextFile: async (path, text, expected) => {
          if (rival < 2) {
            rival++;
            await h.writeTextFile(path, JSON.stringify({ ...JSON.parse(expected), rivalNote: rival }) + "\n", expected);
          }
          return h.writeTextFile(path, text, expected);
        },
      }),
    });
    globalThis.__herdr.settings = () => ({ dark });
    f.view.s.inputs.earliestStart.type("2026-12-04");
    await schedule.save(f.view, cx);
    const c = tokens(dark);
    const tree = f.render();
    const boxes = findNodes(tree, (a) => texts(a).join("\n").includes("Nothing was overwritten"));
    const box = boxes.sort((x, y) => texts(x.__args).length - texts(y.__args).length)[0];
    const wash = over(rgb(c.amber), rgb(c.card), 0x22 / 255);
    assert.ok(hexes(box).includes(c.amber), `${dark ? "dark" : "light"}: the box border is the full amber token`);
    const border = ratio(rgb(c.amber), wash);
    const outside = ratio(rgb(c.amber), rgb(c.card));
    assert.ok(border >= 3 && outside >= 3, `${dark ? "dark" : "light"} border: ${border.toFixed(2)} on the wash, ${outside.toFixed(2)} on the card (bound 3)`);
    const [hint] = findNodes(tree, (a) => a.includes("Press Save to try again; it reads the file as it is now."));
    assert.ok(hexes(hint).includes(c.body), `${dark ? "dark" : "light"}: the hint is body-coloured`);
    const text = ratio(rgb(c.body), wash);
    assert.ok(text >= 4.5, `${dark ? "dark" : "light"} hint text on the wash: ${text.toFixed(2)} (bound 4.5)`);
  }
});
