// SA-9: the terminal dock. Pure rules (target, height) run on in-memory Sessions built from the plan's contract;
// Expand/Restore run through the real role with stand-ins for "herdr", "gpui-kit" and "gpui-base" (the router test's
// pattern), a Node host that records every `run`, and a shared map in place of Herdr's persisted one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buttonStates, clampHeight, dockFields, dockTarget, emptyActions, heightLabel, nextHeight } from "../mods/sara/core/dock.js";
import { makeNodeHost } from "./helpers/host.mjs";
import { resetWorkspace } from "../mods/sara/adapters/workspace.js";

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

// herdr's `shared` reads the test's map and `notify` records; every other function reports plain host state.
registerHooks({
  resolve(spec, ctx, next) {
    return spec in STUBS ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    if (!url.startsWith("stub:")) return next(url, ctx);
    const body = [...STUBS[url.slice(5)]]
      .map((n) => {
        if (n === "View") return "export class View {}";
        if (url === "stub:herdr") {
          if (n === "shared") return "export const shared = (k) => globalThis.__shared.get(k);";
          if (n === "notify") return "export const notify = (x) => (globalThis.__notes.push(x), null);";
          return `export const ${n} = () => undefined;`;
        }
        return `export const ${n} = (...a) => globalThis.__stub(${JSON.stringify(n)}, a);`;
      })
      .join("\n");
    return { format: "module", source: body, shortCircuit: true };
  },
});

function node(args = []) {
  const target = () => {};
  return new Proxy(target, {
    get: (_t, k) => (k === "__args" ? args : typeof k === "symbol" ? undefined : (...a) => (args.push(...a), node(args))),
    apply: (_t, _this, a) => node(a),
  });
}
globalThis.__stub = (_name, a) => node(a);
globalThis.__shared = new Map();
globalThis.__notes = [];

const texts = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (typeof v === "function" && v.__args) texts(v.__args, out);
  return out;
};

const dockRole = (await import("../mods/sara/roles/dock.js")).default;

// A Session as the Shared contracts define it; only the fields a case needs differ.
const NOW = Date.UTC(2026, 11, 1, 4, 0, 0);
const MIN = 60_000;
const session = (over = {}) => ({
  address: "t3", machine: null, spaceId: "sp1", tabId: "tb1", paneId: "pn3", cwd: "/Users/owner/Projects/harbor",
  branch: null, app: "claude", programName: "Claude Code", herdrStatus: "idle", labels: {}, parent: null, wfc: null,
  projectId: "harbor", taskKey: null, link: null, role: null, column: "idle", waiting: null, waitSinceMs: null,
  account: null, ...over,
});
const forTask = (address, id, link = "label", over = {}) =>
  session({ address, taskKey: `harbor:${id}`, link, role: link === "label" ? "task" : null, ...over });
const projectSession = (address, over = {}) => session({ address, link: "binding", role: "project", ...over });
const unjoined = (over = {}) =>
  session({ address: null, spaceId: null, tabId: null, paneId: null, app: "Terminal.app", wfc: { sessionId: "w-1", state: "working" }, ...over });

const sel = (taskKey = null, projectId = "harbor") => ({ projectId, taskKey, view: "live", section: null, source: "live" });

test("dock: task session first", () => {
  const all = [
    projectSession("t1"),
    forTask("t2", "UI-2"),
    forTask("t4", "UI-3", "branch"), // inferred from the branch name
    forTask("t5", "UI-3", "label"),
    forTask("t6", "UI-3", "name"),
  ];
  const got = dockTarget(sel("harbor:UI-3"), all, []);
  assert.equal(got.session?.address, "t5", "the label-linked session wins over inferred ones and the project session");
  assert.equal(got.label, "UI-3");
  // without the label link the branch link outranks the name link
  const inferred = dockTarget(sel("harbor:UI-3"), all.filter((s) => s.address !== "t5"), []);
  assert.equal(inferred.session?.address, "t4");
  assert.equal(inferred.label, "UI-3");
  // two label-linked sessions: the binding seen last wins
  const twins = [forTask("t7", "UI-3"), forTask("t8", "UI-3")];
  const bindings = [
    { id: "b1", projectId: "harbor", taskId: "UI-3", address: "t7", machine: null, status: "active", lastSeenMs: 100 },
    { id: "b2", projectId: "harbor", taskId: "UI-3", address: "t8", machine: null, status: "active", lastSeenMs: 200 },
  ];
  assert.equal(dockTarget(sel("harbor:UI-3"), twins, bindings).session?.address, "t8");
});

test("dock: project session fallback", () => {
  const sessions = [forTask("t2", "UI-2"), projectSession("t1"), projectSession("t9", { projectId: "other" })];
  // a task with no session of its own docks the project session
  const task = dockTarget(sel("harbor:UI-3"), sessions, []);
  assert.equal(task.session?.address, "t1");
  assert.equal(task.label, "Project session");
  // a project selected with no task docks it too
  const project = dockTarget(sel(null), sessions, []);
  assert.equal(project.session?.address, "t1");
  assert.equal(project.label, "Project session");
  // another project's project session is never borrowed
  const none = dockTarget(sel("harbor:UI-3"), [forTask("t2", "UI-2"), projectSession("t9", { projectId: "other" })], []);
  assert.deepEqual(none, { session: null, label: null });
  assert.deepEqual(dockTarget(null, sessions, []), { session: null, label: null });
});

// design §5.2: the project session is a bound one, else a live terminal whose cwd is the workspace folder or the first
// repo's main checkout (the folder Resume starts in). The caller passes those folders; nothing else is matched.
test("dock: project session cwd fallback", () => {
  const WS = "/Users/owner/Projects/harbor";
  const MAIN = "/Users/owner/Projects/harbor/app";
  const folders = { harbor: [WS, MAIN] };
  const at = (address, cwd, over = {}) => session({ address, cwd, ...over });

  const ws = dockTarget(sel(null), [at("t3", WS)], [], folders);
  assert.equal(ws.session?.address, "t3");
  assert.equal(ws.label, "Project session");
  assert.equal(ws.via, "cwd", "marked as inferred from the folder");
  // the task selected has no session of its own: the same fallback
  assert.equal(dockTarget(sel("harbor:UI-3"), [at("t3", WS)], [], folders).session?.address, "t3");
  // the first repo's main checkout, and a path that only normalises to a folder
  assert.equal(dockTarget(sel(null), [at("t4", MAIN)], [], folders).session?.address, "t4");
  assert.equal(dockTarget(sel(null), [at("t5", `${WS}/./`)], [], folders).session?.address, "t5");
  // a bound project session beats a cwd match, and carries no `via`
  const bound = dockTarget(sel(null), [at("t3", WS), projectSession("t1", { cwd: "/elsewhere" })], [], folders);
  assert.equal(bound.session?.address, "t1");
  assert.equal(bound.via, undefined);
  // the task's own session beats both
  assert.equal(dockTarget(sel("harbor:UI-3"), [at("t3", WS), forTask("t2", "UI-3", "name")], [], folders).session?.address, "t2");
  // never: a subfolder, another repo, another task's session, another machine, a read-only record, another project
  const none = dockTarget(sel(null), [
    at("t6", `${WS}/app/src`), at("t7", "/Users/owner/Projects/harbor/api"),
    at("t8", WS, { taskKey: "harbor:UI-2", link: "name" }), at("dev/t9", WS, { machine: "dev" }),
    unjoined({ cwd: WS }), at("t10", WS, { projectId: "other" }),
  ], [], { ...folders });
  assert.deepEqual(none, { session: null, label: null });
  // without folders nothing is inferred (the bound-only behaviour)
  assert.deepEqual(dockTarget(sel(null), [at("t3", WS)], []), { session: null, label: null });
  assert.deepEqual(dockTarget(sel(null), [at("t3", WS)], [], {}), { session: null, label: null });
  // two matches: the binding seen last wins
  const twins = [at("t11", WS), at("t12", WS)];
  const bs = [{ id: "b1", projectId: "harbor", taskId: null, address: "t12", machine: null, status: "active", lastSeenMs: 9 }];
  assert.equal(dockTarget(sel(null), twins, bs, folders).session?.address, "t12");
});

test("dock: read-only session never docked", () => {
  // an unjoined WFC record has address null; even one that claims the task and the project role is skipped
  const ghostTask = unjoined({ taskKey: "harbor:UI-3", link: "label", role: "task" });
  const ghostProject = unjoined({ link: "binding", role: "project" });
  assert.deepEqual(dockTarget(sel("harbor:UI-3"), [ghostTask, ghostProject], []), { session: null, label: null });
  // a docked session behind it still wins, and an empty address counts as none
  const got = dockTarget(sel("harbor:UI-3"), [ghostTask, forTask("t2", "UI-3", "name")], []);
  assert.equal(got.session?.address, "t2");
  assert.deepEqual(dockTarget(sel("harbor:UI-3"), [forTask("", "UI-3")], []), { session: null, label: null });
});

test("dock: clamp", () => {
  assert.equal(clampHeight(240, 900), 240);
  assert.equal(clampHeight(50, 900), 120, "min 120");
  assert.equal(clampHeight(120, 900), 120);
  assert.equal(clampHeight(700, 900), 700, "max is the window height minus 200");
  assert.equal(clampHeight(701, 900), 700);
  assert.equal(clampHeight(5000, 900), 700);
  assert.equal(clampHeight(400, 500), 300);
  assert.equal(clampHeight(400, 200), 120, "a window too short for the range keeps the minimum");
  assert.equal(clampHeight(NaN, 900), 120);
  assert.equal(clampHeight(300.6, 900), 301, "whole pixels");
  assert.equal(clampHeight(5000, null), 5000, "no known window height: only the minimum applies");
});

test("dock: height label shows its bounds", () => {
  assert.equal(heightLabel(312, 900), "312 px · 120–700", "max = window height − 200");
  assert.equal(heightLabel(240, 500), "240 px · 120–300");
  assert.equal(heightLabel(312, null), "312 px · min 120", "no window height: the minimum alone");
  assert.equal(heightLabel(312, undefined), "312 px · min 120");
  assert.equal(heightLabel(312, 250), "312 px · 120–120", "a window too short for the range keeps the minimum");
});

test("dock: restore stays enabled", () => {
  assert.deepEqual(buttonStates({ session: { address: "t3" }, mode: "docked" }), { show: true, peek: true, expand: true, restore: true });
  assert.deepEqual(buttonStates({ session: { address: "t3" }, mode: "expanded" }), { show: true, peek: true, expand: false, restore: true });
  assert.deepEqual(buttonStates({ session: null, mode: "docked" }), { show: false, peek: false, expand: true, restore: true });
});

test("dock: empty-state actions", () => {
  assert.deepEqual(emptyActions({ projectId: "harbor", taskKey: "harbor:UI-3" }), [
    { id: "start", label: "Start" },
    { id: "link", label: "Link" },
  ]);
  assert.deepEqual(emptyActions({ projectId: "harbor", taskKey: null }), [
    { id: "resume", label: "Resume" },
    { id: "link", label: "Link" },
  ]);
  assert.deepEqual(emptyActions({ projectId: null, taskKey: null }), [], "no project selected, nothing to start");
  assert.deepEqual(emptyActions(null), []);
  // a task key alone names its project
  assert.deepEqual(emptyActions({ taskKey: "harbor:UI-3" }).map((a) => a.id), ["start", "link"]);
});

test("dock: keys", () => {
  assert.equal(nextHeight(240, "up", 900), 264, "Up grows the dock by 24");
  assert.equal(nextHeight(240, "down", 900), 216, "Down shrinks it by 24");
  assert.equal(nextHeight(130, "down", 900), 120, "Down stops at the minimum");
  assert.equal(nextHeight(690, "up", 900), 700, "Up stops at the window height minus 200");
  assert.equal(nextHeight(240, "home", 900), 120, "Home goes to the minimum");
  assert.equal(nextHeight(240, "end", 900), 700, "End goes to the maximum");
  assert.equal(nextHeight(240, "left", 900), null, "other keys are not height keys");
  assert.equal(nextHeight(240, "shift-up", 900), null, "a chord is not a height key");
});

// A role view on a Node host: every `run` is recorded, `setShared` writes the map that herdr's `shared` reads.
function makeView({ checking = false } = {}) {
  globalThis.__shared = new Map();
  globalThis.__notes = [];
  resetWorkspace();
  const host = makeNodeHost({ checking, setShared: (k, v) => (globalThis.__shared.set(k, v), null) });
  const view = { host, role: "dock", s: {} };
  const cx = { notify() {}, focus_handle: () => ({ focus() {}, is_focused: () => false }) };
  dockRole.init(view, {}, cx);
  return { view, host, cx, runs: () => host.calls.run.map((r) => [r.name, r.args]) };
}
const windowOf = (width, height) => {
  globalThis.window = { viewport_size: () => ({ width, height }) };
};
const layoutCalls = (runs) => runs.filter(([n]) => n.startsWith("layout."));

test("dock: restore height", () => {
  windowOf(1600, 900);
  const { view, host, cx, runs } = makeView();
  // Height keys store px and run layout.resize; the bar shows it.
  for (let i = 0; i < 3; i++) assert.equal(dockRole.key(view, "up", cx), true);
  assert.deepEqual(globalThis.__shared.get("sara.dock")?.px, 312);
  assert.deepEqual(layoutCalls(runs()).at(-1), ["layout.resize", { id: "sara-dock", px: 312 }]);
  assert.ok(texts(dockRole.render(view, cx)).includes("312 px · 120–700"), "the bar shows the height beside its bounds");
  windowOf(1600, undefined);
  assert.ok(texts(dockRole.render(view, cx)).includes("312 px · min 120"), "no window height: the minimum alone");
  windowOf(1600, 900);

  // Expand stores the height, hides the views and gives the dock the work column. Hiding alone left the dock at its
  // fixed px with an empty band below (O-3 live gate): a weight takes what fixed siblings leave (AGENTS.md).
  const before = runs().length;
  dockRole.command(view, "expand", cx);
  const expandRuns = runs().slice(before);
  assert.deepEqual(layoutCalls(expandRuns), [
    ["layout.hide", { id: "sara-views" }],
    ["layout.resize", { id: "sara-dock", weight: 1 }],
  ]);
  const expanded = globalThis.__shared.get("sara.dock");
  assert.equal(expanded.mode, "expanded");
  assert.equal(expanded.px, 312);

  // A view switch (the header's tab: layout.select plus a new sara.sel) leaves the dock alone, and so does a render.
  host.run("layout.select", { stack: "sara-views", child: "sara-git" });
  host.setShared("sara.sel", sel("harbor:UI-3"));
  dockRole.render(view, cx);
  assert.deepEqual(globalThis.__shared.get("sara.dock"), expanded, "switching views keeps sara.dock");
  assert.equal(dockRole.key(view, "up", cx), false, "height keys do nothing while expanded");
  assert.equal(globalThis.__shared.get("sara.dock").px, 312);

  // Restore shows what Expand hid, then returns the dock to the stored height.
  const mark = runs().length;
  dockRole.command(view, "restore", cx);
  assert.deepEqual(layoutCalls(runs().slice(mark)), [
    ["layout.show", { id: "sara-views" }],
    ["layout.resize", { id: "sara-dock", px: 312 }],
  ]);
  assert.equal(globalThis.__shared.get("sara.dock").mode, "docked");
  assert.equal(globalThis.__shared.get("sara.dock").px, 312);

  // Never the terminal block, and nothing but layout moves (Show/Peek are separate buttons).
  for (const [name, args] of runs()) {
    assert.notEqual(args?.id, "sara-terminal", `${name} must not touch sara-terminal`);
    assert.ok(name.startsWith("layout."), name);
  }
});

test("dock: expand hides the side columns under 1,100 px, Restore shows only what it hid", () => {
  windowOf(1000, 800);
  const { view, cx, runs } = makeView();
  globalThis.__shared.set("sara.ui", { wbsRail: false, inspector: false }); // the owner already closed the inspector
  dockRole.command(view, "expand", cx);
  assert.deepEqual(layoutCalls(runs()), [
    ["layout.hide", { id: "sara-views" }],
    ["layout.hide", { id: "sara-wbs" }],
    ["layout.resize", { id: "sara-dock", weight: 1 }],
  ]);
  // A second Expand while expanded (the palette's sara.expand, after the window grew past 1,100 px) changes nothing:
  // it must not overwrite `hidden`, or Restore forgets the side column.
  windowOf(1200, 800);
  const hiddenBefore = [...globalThis.__shared.get("sara.dock").hidden];
  const runsBefore = runs().length;
  dockRole.command(view, "expand", cx);
  assert.equal(runs().length, runsBefore, "a second Expand runs nothing");
  assert.deepEqual(globalThis.__shared.get("sara.dock").hidden, hiddenBefore, "sara.dock is unchanged");
  assert.deepEqual(hiddenBefore, ["sara-views", "sara-wbs"]);
  windowOf(1000, 800);
  dockRole.command(view, "restore", cx);
  assert.deepEqual(layoutCalls(runs()).slice(3), [
    ["layout.show", { id: "sara-views" }],
    ["layout.show", { id: "sara-wbs" }],
    ["layout.resize", { id: "sara-dock", px: 240 }],
  ]);
  // Escape restores an expanded dock and is ignored on a docked one.
  dockRole.command(view, "expand", cx);
  assert.equal(dockRole.key(view, "escape", cx), true);
  assert.equal(globalThis.__shared.get("sara.dock").mode, "docked");
  const n = runs().length;
  assert.equal(dockRole.key(view, "escape", cx), false);
  assert.equal(runs().length, n, "Escape on a docked bar runs nothing");
  // Restore on a docked dock still re-shows the views and resizes to the stored height, so one Restore always gets the
  // owner back to the docked layout (the views may have been hidden by hand, or by an Expand that failed half way).
  dockRole.command(view, "restore", cx);
  assert.deepEqual(layoutCalls(runs()).slice(n), [
    ["layout.show", { id: "sara-views" }],
    ["layout.resize", { id: "sara-dock", px: 240 }],
  ]);
  assert.equal(globalThis.__shared.get("sara.dock").mode, "docked");
  assert.deepEqual(globalThis.__shared.get("sara.dock").hidden, []);

  // A window exactly 1,100 px wide is not narrow: only the views hide.
  windowOf(1100, 800);
  const wide = makeView();
  dockRole.command(wide.view, "expand", cx);
  assert.deepEqual(layoutCalls(wide.runs()), [
    ["layout.hide", { id: "sara-views" }],
    ["layout.resize", { id: "sara-dock", weight: 1 }],
  ]);
  assert.deepEqual(globalThis.__shared.get("sara.dock").hidden, ["sara-views"]);
  windowOf(1099, 800);
  const narrow = makeView();
  dockRole.command(narrow.view, "expand", cx);
  assert.deepEqual(layoutCalls(narrow.runs()).map(([n, a]) => `${n} ${a.id}`), ["layout.hide sara-views", "layout.hide sara-wbs", "layout.hide sara-inspector", "layout.resize sara-dock"], "one pixel under is narrow");
});

test("dock: Restore from a docked bar shows the views and resizes", () => {
  windowOf(1600, 900);
  const { view, cx, runs } = makeView();
  dockRole.key(view, "up", cx); // 264
  const n = runs().length;
  dockRole.command(view, "restore", cx);
  assert.deepEqual(layoutCalls(runs().slice(n)), [
    ["layout.show", { id: "sara-views" }],
    ["layout.resize", { id: "sara-dock", px: 264 }],
  ]);
  assert.equal(globalThis.__shared.get("sara.dock").px, 264);
  assert.equal(globalThis.__shared.get("sara.dock").mode, "docked");
  for (const [, args] of runs()) assert.notEqual(args?.id, "sara-terminal");
});

test("dock: empty state offers Start or Resume, and Link", () => {
  windowOf(1600, 900);
  const bar = (selection) => {
    const { view, cx } = makeView({ checking: true }); // the check workspace: harbor, UI-3 has t3, UI-1 has nothing
    globalThis.__shared.set("sara.sel", selection);
    return texts(dockRole.render(view, cx));
  };
  const empty = bar(sel("harbor:UI-1"));
  assert.ok(empty.includes("UI-1 has no session to dock"), JSON.stringify(empty));
  assert.ok(empty.includes("Start"));
  assert.ok(empty.includes("Link"));
  assert.ok(!empty.includes("Resume"));
  const project = bar(sel(null));
  assert.ok(project.includes("No session to dock for this project"), JSON.stringify(project));
  assert.ok(project.includes("Resume") && project.includes("Link") && !project.includes("Start"));
  const docked = bar(sel("harbor:UI-3"));
  assert.ok(docked.includes("UI-3"));
  assert.ok(!docked.includes("Start") && !docked.includes("Link") && !docked.includes("Resume"), "a docked session needs neither");
  const none = bar({ projectId: null, taskKey: null });
  assert.ok(!none.includes("Start") && !none.includes("Link") && !none.includes("Resume"));
  // the buttons never include Stop or kill
  for (const t of [...empty, ...project, ...docked]) assert.doesNotMatch(String(t), /^(Stop|Kill)$/i);
});

test("dock: a throwing command is reported, not swallowed", () => {
  windowOf(1600, 900);
  const { view, cx } = makeView();
  view.host.run = () => {
    throw new Error("layout is gone");
  };
  assert.doesNotThrow(() => dockRole.command(view, "expand", cx));
  assert.equal(globalThis.__notes.length, 1, "one error toast");
  assert.equal(globalThis.__notes[0].level, "error");
  assert.match(globalThis.__notes[0].body, /layout is gone/);
  assert.notEqual(globalThis.__shared.get("sara.dock")?.mode, "expanded", "a failed Expand is not recorded as done");
});

test("dock: bar fields", () => {
  const home = "/Users/owner";
  const f = dockFields(
    session({ address: "dev/t7", machine: "dev", cwd: `${home}/Projects/harbor`, branch: "ui-3", column: "needs", waiting: "permission", waitSinceMs: NOW - 4 * MIN, account: "work", link: "branch" }),
    { now: NOW, home },
  );
  assert.deepEqual(f, { address: "dev/t7", machine: "dev", checkout: "~/Projects/harbor", branch: "ui-3", status: "Needs you", account: "work", waitAge: "4m", inferred: true });
  const idle = dockFields(session({ column: "idle", waitSinceMs: NOW - 90 * MIN }), { now: NOW, home });
  assert.equal(idle.machine, "this Mac");
  assert.equal(idle.waitAge, null, "an idle terminal shows no wait age");
  assert.equal(idle.inferred, false);
  assert.equal(dockFields(session({ column: "finished", waitSinceMs: NOW - 90 * MIN }), { now: NOW, home }).waitAge, "1h 30m");
});
