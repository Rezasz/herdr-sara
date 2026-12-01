import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildModel, deliveryOf, expandHome, groupTasks } from "../mods/sara/core/model.js";
import { buildQueue } from "../mods/sara/core/needs.js";
import { parseStamp } from "../mods/sara/core/time.js";
import { CHECK_MODEL, CHECK_SESSIONS } from "../mods/sara/data/check-model.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const heron = readFileSync(join(ROOT, "test/fixtures/handoff/heron-trimmed.md"), "utf8");
const NOW = Date.UTC(2026, 11, 1, 6, 0, 0);
const at = (stamp) => parseStamp(stamp).ms;

// A registry project and the sources entry a loader would hand it, built by hand from the Shared contracts.
const project = (over = {}) => ({
  id: "p",
  name: "Proj",
  tz: { name: "UTC+04:00", offsetMin: 240 },
  workspaceFolder: { path: "~/Projects/Proj", machine: null },
  repos: [{ id: "frontend", root: "~/Projects/Proj/fe", machine: null, label: "frontend" }],
  sources: { handoff: true, snapshot: null },
  sensitive: [".env*"],
  ...over,
});
const registryOf = (...projects) => ({ schema: 1, projects });

function live(id, text, { updated = "2026-12-01 05:57 +04", mtimeMs = 0, state = "live", error = null } = {}) {
  if (state !== "live") return { id, state, error, live: null };
  return {
    id,
    state,
    error,
    live: { checkout: `/r/${id}`, path: `/r/${id}/HANDOFF.md`, text, updatedMs: updated ? at(updated) : null, mtimeMs, sizeBytes: text.length, pinned: false },
  };
}

// A HANDOFF with one Tasks table: rows are [id, title, status, started, finished].
function handoff(rows, { name = "Plan", code = "X", updated = "2026-12-01 05:57 +04", needs = [] } = {}) {
  return [
    "---",
    `updated: ${updated}`,
    "---",
    "",
    "## Needs you",
    "",
    ...needs,
    "",
    "## Tasks",
    "",
    `${name} (code ${code}) — plan \`docs/plans/${code}.md\`.`,
    "",
    "| ID | Task | Status | Started | Finished |",
    "|---|---|---|---|---|",
    ...rows.map((r) => `| ${r[0]} | ${r[1]} | ${r[2]} | ${r[3] ?? ""} | ${r[4] ?? ""} |`),
    "",
  ].join("\n");
}

const build = (reg, entries, overlays = {}, plans = []) =>
  buildModel({ registry: reg, sources: { [reg.projects[0].id]: { repos: entries, plans, snapshotJson: null } }, overlays, now: NOW, home: "/Users/owner" });

// A plan file as the loader returns it. rows: [id, depends cell, {risk, milestone, title}].
function plan(rows, { code = "X", title = "Proj Implementation Plan", path = `/r/frontend/docs/superpowers/plans/${code}.md` } = {}) {
  const text = [
    `# ${title}`,
    "",
    `**Code:** ${code}`,
    "",
    "| ID | Task | Milestone | Risk | Depends on |",
    "|---|---|---|---|---|",
    ...rows.map(([id, depends, o = {}]) => `| ${id} | ${o.title ?? "Task"} | ${o.milestone ?? "M1"} | ${o.risk ?? "standard"} | ${depends} |`),
  ].join("\n");
  return { code, path, checkout: "/r/frontend", text };
}

test("check model: nothing started or finished after the model was built", () => {
  // SA-6 review m1: the date helper always meant December, so 28-30 Nov landed four weeks ahead of builtAt.
  const late = [];
  for (const p of CHECK_MODEL.projects) {
    for (const t of p.tasks) for (const k of ["started", "finished"]) if (t[k] != null && t[k] > CHECK_MODEL.builtAt) late.push(`${t.id}.${k}`);
  }
  assert.deepEqual(late, [], "the check model's history is in the past");
});

test("model: delivery mapping", () => {
  const statuses = ["todo", "active", "fix", "review", "blocked", "done", "paused"];
  const rows = statuses.map((s, i) => [`X-${i + 1}`, `Task ${s}`, s]);
  const m = build(registryOf(project()), [live("frontend", handoff(rows))]);
  const t = Object.fromEntries(m.projects[0].tasks.map((x) => [x.status, x]));
  assert.deepEqual(
    statuses.map((s) => [s, t[s].delivery]),
    [["todo", "planned"], ["active", "in_progress"], ["fix", "in_progress"], ["review", "in_review"], ["blocked", "blocked"], ["done", "complete"], ["paused", "planned"]],
  );
  assert.equal(t.paused.status, "paused", "an unknown status is kept verbatim");
  assert.equal(deliveryOf("constructor"), "planned", "a status that is an Object property name is just unknown");
  const task = m.projects[0].tasks[0];
  assert.equal(task.key, "p:X-1");
  assert.equal(task.id, "X-1");
  assert.deepEqual(Object.keys(task).sort(), ["conflicts", "delivery", "deps", "earliestStart", "finished", "gates", "group", "id", "key", "planned", "risk", "source", "started", "status", "title"]);
  assert.deepEqual(task.source, { repoId: "frontend", checkout: "/r/frontend", file: "/r/frontend/HANDOFF.md", line: 14 });
});

test("model: groups by prefix", () => {
  const m = build(registryOf(project()), [live("frontend", heron)]);
  const p = m.projects[0];
  const rd = p.groups.find((g) => g.code === "RD");
  const md = p.groups.find((g) => g.code === "MD");
  assert.equal(rd.name, "Redesign");
  assert.equal(rd.taskIds.length, 10);
  assert.equal(rd.planPath, "docs/superpowers/plans/2026-11-28-redesign.md");
  assert.equal(md.name, "MD", "a code with no preamble is its own group named by the code");
  assert.deepEqual(md.taskIds, ["MD-1"]);
  assert.equal(md.planPath, null);
  assert.deepEqual(p.groups.map((g) => g.code), ["RD", "MD"], "groups in first-seen order");
  assert.equal(p.tasks.length, 11);
  assert.equal(p.tasks.find((t) => t.id === "MD-1").group, md.id);
  assert.equal(p.tasks.find((t) => t.id === "RD-1").group, rd.id);
});

test("model: groups by prefix — an unparseable id goes to Other", () => {
  const task = (id) => ({ id, group: null });
  const tasks = [task("RD-1"), task("not an id"), task("RD-25..31"), task("")];
  const groups = groupTasks(tasks, new Map([["RD", { name: "Redesign", planPath: "p.md" }]]));
  assert.deepEqual(groups.map((g) => [g.id, g.code, g.name, g.taskIds]), [
    ["RD", "RD", "Redesign", ["RD-1", "RD-25..31"]],
    ["other", null, "Other", ["not an id", ""]],
  ]);
  assert.equal(tasks[1].group, "other");
  assert.equal(tasks[2].group, "RD", "a range row belongs to its code");
});

test("model: same id in two repos merges, newer wins, conflict listed", () => {
  const reg = registryOf(
    project({
      repos: [
        { id: "frontend", root: "~/Projects/Proj/fe", machine: null, label: "frontend" },
        { id: "backend", root: "~/Projects/Proj/be", machine: null, label: "backend" },
      ],
    }),
  );
  const fe = (updated) => live("frontend", handoff([["X-1", "Build it", "done", "2026-12-01 05:00", "2026-12-01 05:30"], ["X-2", "Only here", "todo"]], { updated }), { updated });
  const be = (updated) => live("backend", handoff([["X-1", "Build it", "todo"], ["X-3", "Backend only", "active"]], { updated }), { updated });

  const m1 = build(reg, [fe("2026-12-01 05:57 +04"), be("2026-12-01 04:00 +04")]);
  const p1 = m1.projects[0];
  assert.deepEqual(p1.tasks.map((t) => t.id), ["X-1", "X-2", "X-3"], "one row per id, first-seen order");
  const x1 = p1.tasks[0];
  assert.equal(x1.status, "done", "the frontend HANDOFF is newer");
  assert.equal(x1.source.repoId, "frontend");
  assert.equal(x1.finished, at("2026-12-01 05:30 +04"));
  assert.equal(x1.conflicts.length, 3, "status, started and finished disagree");
  assert.ok(x1.conflicts.some((c) => c.includes("backend") && c.includes("status") && c.includes("todo") && c.includes("done")), x1.conflicts.join("|"));
  assert.deepEqual(p1.tasks[1].conflicts, []);

  // The other way round: registry order does not decide, `updated:` does.
  const m2 = build(reg, [fe("2026-12-01 03:00 +04"), be("2026-12-01 05:00 +04")]);
  const y1 = m2.projects[0].tasks.find((t) => t.id === "X-1");
  assert.equal(y1.status, "todo");
  assert.equal(y1.source.repoId, "backend");
  assert.equal(y1.finished, null, "the newer source's blank is authoritative");
  assert.ok(y1.conflicts.some((c) => c.includes("frontend") && c.includes("done")), y1.conflicts.join("|"));

  // Same `updated:`: the newer file wins.
  const tie = "2026-12-01 05:57 +04";
  const m3 = build(reg, [{ ...fe(tie), live: { ...fe(tie).live, mtimeMs: 1000 } }, { ...be(tie), live: { ...be(tie).live, mtimeMs: 2000 } }]);
  assert.equal(m3.projects[0].tasks.find((t) => t.id === "X-1").source.repoId, "backend");

  // Identical rows do not conflict.
  const same = build(reg, [live("frontend", handoff([["X-1", "Same", "done"]])), live("backend", handoff([["X-1", "Same", "done"]]))]);
  assert.deepEqual(same.projects[0].tasks[0].conflicts, []);
});

test("model: ready when deps complete", () => {
  const rows = [
    ["X-1", "Foundation", "done"],
    ["X-2", "Next (needs X-1)", "todo"],
    ["X-3", "Later (needs X-2)", "todo"],
    ["X-4", "Two preds (needs X-1, X-3)", "todo"],
    ["X-5", "Already going (needs X-1)", "active"],
    ["X-6", "Unknown pred (needs Z-9)", "todo"],
    ["X-7", "No known deps", "todo"],
    ["X-8", "Plan says none", "todo"],
    ["X-9", "Plan says dash", "todo"],
    ["X-10", "Plan row, open pred", "todo"],
  ];
  const plans = [plan([["X-8", ""], ["X-9", "—"], ["X-10", "X-3"]])];
  const t = Object.fromEntries(build(registryOf(project()), [live("frontend", handoff(rows))], {}, plans).projects[0].tasks.map((x) => [x.id, x]));
  assert.equal(t["X-2"].delivery, "ready");
  assert.deepEqual(t["X-2"].deps, [{ id: "X-1", source: "title", raw: "needs X-1" }]);
  assert.equal(t["X-3"].delivery, "planned", "X-2 is not complete");
  assert.equal(t["X-4"].delivery, "planned", "one of two predecessors is open");
  assert.deepEqual(t["X-4"].deps.map((d) => d.id), ["X-1", "X-3"]);
  assert.equal(t["X-5"].delivery, "in_progress", "ready applies to todo only");
  assert.deepEqual(t["X-6"].deps, [], "an id that is not a task row is not a dependency");
  assert.equal(t["X-6"].delivery, "planned");
  // X-7 split (SA-14): no plan, store or title dependencies → nothing says it is ready …
  assert.equal(t["X-7"].delivery, "planned", "no plan, store or title deps: still Planned");
  // … but a plan row whose Depends cell is empty or a dash says it has none: Ready
  assert.equal(t["X-8"].delivery, "ready", "a plan row with an empty Depends cell is Ready");
  assert.equal(t["X-9"].delivery, "ready", "a plan row with — is Ready");
  assert.deepEqual([t["X-8"].deps, t["X-9"].deps], [[], []]);
  assert.equal(t["X-10"].delivery, "planned", "its predecessor X-3 is not complete");
  assert.deepEqual(t["X-10"].deps, [{ id: "X-3", source: "plan", raw: "X-3" }]);
});

test("model: store beats plan beats title", () => {
  const rows = [
    ["X-1", "One", "done"],
    ["X-2", "Two", "done"],
    ["X-3", "Three", "active"],
    ["X-4", "All three say something (needs X-1)", "todo"],
    ["X-5", "Plan and title (needs X-1)", "todo"],
    ["X-6", "Title only (needs X-1)", "todo"],
    ["X-7", "Plan row says none (needs X-3)", "todo"],
    ["X-8", "Store says none, plan says X-3", "todo"],
    ["X-9", "Store is for someone else", "todo"],
    ["X-10", "Store names an id that is not a task row", "todo"],
    ["X-11", "Store names itself and repeats", "todo"],
  ];
  const plans = [plan([["X-4", "X-2"], ["X-5", "X-2"], ["X-7", "—"], ["X-8", "X-3"], ["X-9", "X-3"]])];
  const overlay = {
    dependencies: [
      { taskId: "X-4", deps: ["X-3", "X-3", "X-4", "X-99"] },
      { task: "X-8", deps: [] },
      { taskId: "Y-1", deps: ["X-1"] },
      null,
      { taskId: "X-6" },
      { taskId: "X-10", deps: ["X-1", "Z-9"] },
      { taskId: "X-11", deps: ["X-11", "X-1", "X-1"] },
    ],
  };
  const t = Object.fromEntries(build(registryOf(project()), [live("frontend", handoff(rows))], { p: overlay }, plans).projects[0].tasks.map((x) => [x.id, x]));
  const src = (id) => t[id].deps.map((d) => `${d.id}:${d.source}`);
  assert.deepEqual(src("X-4"), ["X-3:store"], "the store wins over the plan's X-2 and the title's X-1; a self-link, an unknown id and a repeat are dropped");
  assert.equal(t["X-4"].delivery, "planned", "X-3 is still active");
  assert.deepEqual(src("X-5"), ["X-2:plan"], "the plan wins over the title");
  assert.equal(t["X-5"].delivery, "ready");
  assert.deepEqual(src("X-6"), ["X-1:title"], "the title is used when nothing else says");
  assert.deepEqual(src("X-7"), [], "a plan row saying none also beats the title");
  assert.equal(t["X-7"].delivery, "ready");
  assert.deepEqual(src("X-8"), [], "a store entry with no deps is an owner decision: none");
  assert.equal(t["X-8"].delivery, "ready");
  assert.deepEqual(src("X-9"), ["X-3:plan"], "an entry for another task, a task-less entry and an entry with no deps list change nothing");
  // an id that is not a task row may be open (as in a plan cell): the store's set is not known to be complete (review M2)
  assert.deepEqual(src("X-10"), ["X-1:store"]);
  assert.equal(t["X-10"].delivery, "planned", "Z-9 is not a task row, so X-10 is not Ready");
  // but a self-link or a repeat is just dropped
  assert.deepEqual(src("X-11"), ["X-1:store"]);
  assert.equal(t["X-11"].delivery, "ready");
});

test("model: plan risk and gates", () => {
  const rows = [
    ["X-1", "One", "done", "", ""],
    ["X-2", "Two", "done"],
    ["X-3", "Three", "todo"],
    ["X-4", "Four", "todo"],
    ["X-5", "Five", "todo"],
    ["X-6", "Six", "todo"],
    ["X-7", "Seven", "todo"],
    ["X-8", "Eight (no plan row)", "todo"],
    ["X-9", "Nine", "todo"],
    ["X-10", "Ten, in M8 with a done row", "todo"],
    ["X-11", "Eleven", "done"],
  ];
  const plans = [
    plan([
      ["X-1", "—", { risk: "**security** (migration)", milestone: "M1" }],
      ["X-2", "—", { milestone: "M1" }],
      ["X-3", "X-1, M1 gate", { milestone: "M2" }],
      ["X-4", "X-1, M2 gate", { milestone: "M3" }],
      ["X-5", "M7 gate", { milestone: "M4" }],
      ["X-6", "X-1, M4 gate", { milestone: "M5" }],
      ["X-7", "X-1, X-9", { risk: "security", milestone: "M6" }],
      ["X-9", "—", { title: "~~Nine~~ superseded", milestone: "M9" }],
      ["X-10", "M8 gate", { milestone: "M8" }],
      ["X-11", "—", { milestone: "M8" }],
    ]),
  ];
  const p = build(registryOf(project()), [live("frontend", handoff(rows))], {}, plans).projects[0];
  const t = Object.fromEntries(p.tasks.map((x) => [x.id, x]));
  assert.deepEqual(p.tasks.map((x) => x.risk), ["security", "standard", "standard", "standard", "standard", "standard", "security", null, "standard", "standard", "standard"]);
  assert.deepEqual(t["X-3"].gates, ["M1 gate"]);
  assert.equal(t["X-3"].delivery, "ready", "M1 gate: every other M1 row of the plan (X-1, X-2) is complete");
  assert.equal(t["X-4"].delivery, "planned", "M2 gate: X-3 (M2) is not complete");
  assert.deepEqual(t["X-4"].gates, ["M2 gate"], "the gate stays on the task while unmet");
  assert.equal(t["X-5"].delivery, "planned", "M7 gate: the plan has no M7 rows, so nothing shows it met");
  assert.equal(t["X-6"].delivery, "planned", "M4 gate: X-5 is open");
  assert.equal(t["X-7"].delivery, "planned", "its dependency X-9 is not complete");
  assert.equal(t["X-9"].delivery, "planned", "a struck-through plan row is never Ready");
  assert.equal(t["X-10"].delivery, "ready", "a task may depend on the gate of its own milestone: it does not wait for itself (review M7)");
  assert.deepEqual(t["X-8"].gates, [], "no plan row: no gates");
  // a store entry replaces the plan's dependencies and gates
  const over = build(registryOf(project()), [live("frontend", handoff(rows))], { p: { dependencies: [{ taskId: "X-4", deps: ["X-2"] }] } }, plans).projects[0];
  assert.deepEqual(over.tasks.find((x) => x.id === "X-4").gates, []);
  assert.equal(over.tasks.find((x) => x.id === "X-4").delivery, "ready");
});

test("model: a gate belongs to its own plan and ignores superseded rows", () => {
  const rows = [
    ["X-1", "X done in M3", "done"],
    ["X-2", "X waits for M3", "todo"],
    ["Y-1", "Y open in M3", "todo"],
    ["Y-2", "Y waits for M3", "todo"],
    ["X-3", "X struck through in M5", "todo"],
    ["X-4", "X done in M5", "done"],
    ["X-5", "X waits for M5", "todo"],
  ];
  const plans = [
    plan([["X-1", "—", { milestone: "M3" }], ["X-2", "M3 gate", { milestone: "M4" }], ["X-3", "—", { title: "~~Three~~", milestone: "M5" }], ["X-4", "—", { milestone: "M5" }], ["X-5", "M5 gate", { milestone: "M6" }]]),
    plan([["Y-1", "—", { milestone: "M3" }], ["Y-2", "M3 gate", { milestone: "M4" }]], { code: "Y", title: "Why Implementation Plan", path: "/r/frontend/docs/superpowers/plans/y.md" }),
  ];
  const t = Object.fromEntries(build(registryOf(project()), [live("frontend", handoff(rows))], {}, plans).projects[0].tasks.map((x) => [x.id, x]));
  assert.equal(t["X-2"].delivery, "ready", "plan Y's open M3 row does not hold plan X's M3 gate (review M3)");
  assert.equal(t["Y-2"].delivery, "planned", "plan Y's own M3 row is open");
  assert.equal(t["X-5"].delivery, "ready", "a superseded row is not a member of its milestone's gate");
  // and the same plan with Y's M3 row done
  const done = build(registryOf(project()), [live("frontend", handoff(rows.map((r) => (r[0] === "Y-1" ? [r[0], r[1], "done"] : r))))], {}, plans).projects[0];
  assert.equal(done.tasks.find((x) => x.id === "Y-2").delivery, "ready");
});

test("model: plan cells that cannot be read leave the task planned", () => {
  const rows = [["X-1", "One", "done"], ["X-2", "Two", "todo"], ["X-3", "Three (needs X-1)", "todo"], ["X-4", "Four", "todo"], ["X-5", "Five", "todo"], ["X-6", "Six", "todo"], ["X-7", "Seven", "todo"], ["X-8", "Eight", "todo"], ["X-9", "Nine", "todo"]];
  const plans = [plan([["X-2", "all above"], ["X-3", "see the design"], ["X-4", "X-1, X-99"], ["X-5", "X-1, owner OK for the data"], ["X-6", "X-1 + 7 days"], ["X-7", "None."], ["X-8", "— (none)"], ["X-9", "X-1 to X-5"]])];
  const t = Object.fromEntries(build(registryOf(project()), [live("frontend", handoff(rows))], {}, plans).projects[0].tasks.map((x) => [x.id, x]));
  assert.equal(t["X-2"].delivery, "planned", "free text with no id: it is not \"none\"");
  assert.deepEqual(t["X-2"].deps, []);
  assert.deepEqual(t["X-3"].deps, [{ id: "X-1", source: "title", raw: "needs X-1" }], "an unreadable plan cell does not hide the title's link");
  assert.equal(t["X-3"].delivery, "ready");
  assert.deepEqual(t["X-4"].deps.map((d) => d.id), ["X-1"], "X-99 is not a task row");
  assert.equal(t["X-4"].delivery, "planned", "but it may be open: not Ready");
  assert.equal(t["X-5"].delivery, "ready", "words beside known ids do not block");
  assert.deepEqual(t["X-6"].deps.map((d) => d.id), ["X-1"], "\"X-1 + 7 days\" (RD-31 in the Heron plan) still shows its link");
  assert.equal(t["X-6"].delivery, "planned", "but a delay cannot be placed, so it is not Ready as soon as X-1 is done (review M5)");
  assert.equal(t["X-7"].delivery, "ready", "\"None.\" is none (review M6)");
  assert.equal(t["X-8"].delivery, "ready", "\"— (none)\" is none");
  assert.deepEqual(t["X-9"].deps, [], "a range written \"X-1 to X-5\" is not read as its endpoints (review M1)");
  assert.equal(t["X-9"].delivery, "planned");
});

test("model: cycle and self-link", () => {
  const rows = [["X-1", "One", "done"], ["X-2", "Two", "todo"], ["X-3", "Three", "todo"], ["X-4", "Four", "todo"], ["X-5", "Five", "todo"], ["X-6", "Six", "todo"]];
  const plans = [plan([["X-2", "X-3"], ["X-3", "X-2, X-1"], ["X-4", "X-3"], ["X-5", "X-5, X-1"], ["X-6", "X-6 (needs X-6)"]])];
  const p = build(registryOf(project()), [live("frontend", handoff(rows))], {}, plans).projects[0];
  const t = Object.fromEntries(p.tasks.map((x) => [x.id, x]));
  assert.deepEqual(t["X-2"].deps.map((d) => d.id), ["X-3"], "the cycle's edges are kept");
  assert.deepEqual(t["X-3"].deps.map((d) => d.id), ["X-2", "X-1"]);
  assert.deepEqual(t["X-2"].conflicts, ["dependency cycle: X-2, X-3"], "shown as a conflict");
  assert.deepEqual(t["X-3"].conflicts, ["dependency cycle: X-2, X-3"]);
  assert.deepEqual(t["X-4"].conflicts, [], "X-4 is behind the cycle, not in it");
  assert.equal(t["X-2"].delivery, "planned");
  assert.equal(t["X-3"].delivery, "planned", "X-1 is done but X-2 is not");
  assert.equal(t["X-4"].delivery, "planned");
  assert.deepEqual(t["X-5"].deps.map((d) => d.id), ["X-1"], "a plan row naming itself: the self-link is dropped");
  assert.equal(t["X-5"].delivery, "ready");
  assert.deepEqual(t["X-6"].deps, [], "title and plan self-links are dropped");
  assert.deepEqual(Object.keys(p).sort(), Object.keys(build(registryOf(project()), [live("frontend", handoff(rows))]).projects[0]).sort());
  // a cycle made of store links is a cycle too, and stops Ready even with every pred complete
  const store = { dependencies: [{ taskId: "X-2", deps: ["X-1", "X-3"] }, { taskId: "X-3", deps: ["X-2"] }] };
  const q = build(registryOf(project()), [live("frontend", handoff(rows))], { p: store }, []).projects[0];
  assert.equal(q.tasks.find((x) => x.id === "X-2").delivery, "planned");
  assert.deepEqual(q.tasks.find((x) => x.id === "X-3").conflicts, ["dependency cycle: X-2, X-3"]);
});

test("model: a plan names a group that has no HANDOFF preamble", () => {
  const rows = [["X-1", "One", "done"], ["Y-1", "Other plan task", "todo"], ["Y-2", "Another", "todo"]];
  const plans = [plan([["X-1", "—"]]), plan([["Y-1", "—"], ["Y-2", "Y-1"]], { code: "Y", title: "Zed Thing Implementation Plan", path: "/r/frontend/docs/superpowers/plans/y.md" })];
  const p = build(registryOf(project()), [live("frontend", handoff(rows))], {}, plans).projects[0];
  const g = Object.fromEntries(p.groups.map((x) => [x.code, x]));
  assert.equal(g.X.name, "Plan", "the preamble's name stays");
  assert.equal(g.Y.name, "Zed Thing", "a code with no preamble takes its plan's title, without \"Implementation Plan\"");
  assert.equal(g.Y.planPath, "/r/frontend/docs/superpowers/plans/y.md", "and the plan that was found");
  assert.equal(g.X.planPath, "/r/frontend/docs/superpowers/plans/X.md", "the plan found beats the preamble's hint");
  assert.equal(p.tasks.find((x) => x.id === "Y-1").delivery, "ready");
  // plans of a project with no plan: groups as before
  const none = build(registryOf(project()), [live("frontend", handoff(rows))]).projects[0];
  assert.deepEqual(none.groups.map((x) => [x.code, x.name, x.planPath]), [["X", "Plan", "docs/plans/X.md"], ["Y", "Y", null]]);
  // a plan that is not text, or has no table, changes nothing
  const junk = build(registryOf(project()), [live("frontend", handoff(rows))], {}, [{ code: "X", path: "/p", text: null }, null, { code: "X", path: "/q", text: "# nothing here" }]).projects[0];
  assert.deepEqual(junk.tasks.map((x) => x.delivery), none.tasks.map((x) => x.delivery));
});

test("model: need task ids filtered", () => {
  const needs = [
    "- [ ] 2026-12-01 · Check UTF-8 handling of X-1 before X-9 (recommend: yes) · blocks X-2, PM-1",
    "- [ ] 2026-11-30 · No ids here at all (recommend: skip)",
  ];
  const text = handoff([["X-1", "One", "done"], ["X-2", "Two", "todo"]], { needs });
  const p = build(registryOf(project()), [live("frontend", text)]).projects[0];
  assert.equal(p.needs.length, 2);
  assert.deepEqual(p.needs[0].taskIds, ["X-1", "X-2"], "UTF-8, X-9 and PM-1 are not task rows; X-2 is named in the blocks clause");
  assert.deepEqual(p.needs[0].blocks, ["X-2"], "PM-1 is not a task row");
  assert.deepEqual(p.needs[1].taskIds, []);
  assert.equal(p.needs[0].source.file, "/r/frontend/HANDOFF.md");

  // The real fixture: PM-1 is named in a need but is not in the Tasks table.
  const d = build(registryOf(project()), [live("frontend", heron)]).projects[0];
  assert.equal(d.needs.filter((n) => !n.done).length, 4);
  for (const n of d.needs) assert.ok(n.taskIds.every((id) => d.tasks.some((t) => t.id === id)), `${n.key} ${n.taskIds}`);
  assert.ok(d.needs.every((n) => !n.taskIds.includes("PM-1")));
});

test("model: project fields, source state and repos", () => {
  const reg = registryOf(
    project({
      repos: [
        { id: "frontend", root: "~/Projects/Proj/fe", machine: null, label: "Front" },
        { id: "backend", root: "/abs/be", machine: null },
      ],
    }),
  );
  const m = build(reg, [live("frontend", heron, { mtimeMs: 123 }), live("backend", "", { state: "offline" })]);
  assert.equal(m.builtAt, NOW);
  const p = m.projects[0];
  assert.deepEqual([p.id, p.name, p.tz, p.sensitive], ["p", "Proj", { name: "UTC+04:00", offsetMin: 240 }, [".env*"]]);
  assert.deepEqual(p.workspaceFolder, { path: "/Users/owner/Projects/Proj", machine: null });
  assert.equal(p.repos[0].root, "/Users/owner/Projects/Proj/fe");
  assert.equal(p.repos[0].label, "Front");
  assert.equal(p.repos[1].label, "backend", "label defaults to the id");
  assert.deepEqual(p.repos[0].live, { checkout: "/r/frontend", path: "/r/frontend/HANDOFF.md", updatedMs: at("2026-12-01 05:57 +04"), mtimeMs: 123, sizeBytes: heron.length, pinned: false });
  assert.equal(p.repos[1].live, null);
  assert.equal(p.repos[1].state, "offline");
  assert.deepEqual(p.source, { state: "live", asOfMs: at("2026-12-01 05:57 +04"), error: null }, "one live repo makes the project live");
  assert.equal(p.frontMatter.status, "active");
  assert.equal(p.followups.length, 3);
  assert.equal(typeof p.unparsed, "number");
  assert.equal(p.hasSnapshot, false);

  const state = (...e) => build(registryOf(project({ repos: e.map((x) => ({ id: x.id, root: "/r", machine: null })) })), e).projects[0].source;
  assert.deepEqual(state(live("frontend", "", { state: "offline" })), { state: "offline", asOfMs: null, error: null });
  assert.deepEqual(state(live("frontend", "", { state: "none" })), { state: "none", asOfMs: null, error: null });
  assert.deepEqual(state(live("frontend", "", { state: "failed", error: "HandoffTooLarge" })), { state: "failed", asOfMs: null, error: "HandoffTooLarge" });
  const mixed = state(live("frontend", heron), live("backend", "", { state: "failed", error: "HandoffTooLarge" }));
  assert.equal(mixed.state, "failed", "a failed repo shows even when another is live");
  assert.equal(mixed.error, "HandoffTooLarge");
  assert.equal(mixed.asOfMs, at("2026-12-01 05:57 +04"));
  assert.equal(build(reg, []).projects[0].source.state, "none", "no source entries yet");
});

test("model: a project with no sources entry, snapshot and overlay fields", () => {
  const reg = registryOf(project());
  const bare = buildModel({ registry: reg, now: NOW });
  assert.equal(bare.projects[0].tasks.length, 0);
  assert.equal(bare.projects[0].source.state, "none");

  const overlay = {
    constraints: [{ taskId: "X-2", earliestStart: "2026-12-08" }, { task: "X-1", earliestStart: 1234 }, { task: "X-1", earliestStart: "garbage" }],
    milestones: [{ ms: 5000, label: "Go live", kind: "release" }, { ms: "x", label: "bad" }, { ms: 7000, label: "Plain" }],
  };
  const m = buildModel({
    registry: reg,
    sources: { p: { repos: [live("frontend", handoff([["X-1", "One", "done"], ["X-2", "Two", "todo"]]))], plans: [], snapshotJson: { schema: "sara.snapshot/1" } } },
    overlays: { p: overlay },
    now: NOW,
  });
  const p = m.projects[0];
  assert.equal(p.hasSnapshot, true);
  assert.equal(p.tasks[1].earliestStart, at("2026-12-08 00:00 +04"));
  assert.equal(p.tasks[0].earliestStart, 1234, "a later bad constraint does not wipe a good one");
  assert.deepEqual(p.milestones, [{ ms: 5000, label: "Go live", kind: "release" }, { ms: 7000, label: "Plain", kind: "milestone" }]);
  assert.equal(p.workspaceFolder.path, "~/Projects/Proj", "no home given: the path is left as written");
  assert.equal(expandHome("~/x", "/h/"), "/h/x");
  assert.equal(expandHome("/a/~/x", "/h"), "/a/~/x");
  assert.equal(expandHome("~other/x", "/h"), "~other/x");
});

test("model: state live without a live record is none", () => {
  const m = build(registryOf(project()), [{ id: "frontend", state: "live", error: null, live: null }]);
  assert.equal(m.projects[0].repos[0].state, "none");
  assert.equal(m.projects[0].source.state, "none");
});

test("check model: one project, 3 groups, 8 tasks, 2 needs, 2 sessions", () => {
  assert.equal(CHECK_MODEL.projects.length, 1);
  const p = CHECK_MODEL.projects[0];
  assert.equal(p.groups.length, 3);
  assert.equal(p.tasks.length, 8);
  assert.equal(p.needs.length, 2);
  // every group id and task id the model refers to exists
  for (const g of p.groups) for (const id of g.taskIds) assert.ok(p.tasks.some((t) => t.id === id && t.group === g.id), `${g.id} ${id}`);
  for (const t of p.tasks) assert.equal(t.key, `${p.id}:${t.id}`);
  for (const n of p.needs) for (const id of [...n.taskIds, ...n.blocks]) assert.ok(p.tasks.some((t) => t.id === id), id);
  assert.deepEqual([...new Set(p.tasks.map((t) => t.delivery))].sort(), ["blocked", "complete", "in_progress", "in_review", "planned", "ready"]);
  assert.equal(CHECK_SESSIONS.length, 2);
  assert.deepEqual(CHECK_SESSIONS.map((s) => [s.column, s.waiting]).sort(), [["needs", "permission"], ["working", null]]);
  for (const s of CHECK_SESSIONS) assert.ok(p.tasks.some((t) => t.key === s.taskKey), s.taskKey);
  const paths = JSON.stringify([CHECK_MODEL, CHECK_SESSIONS]).match(/\/Users\/[^/"]+/g) ?? [];
  assert.ok(paths.length > 0 && paths.every((x) => x === "/Users/owner"), `placeholder paths only: ${[...new Set(paths)]}`);
  // the queue the header would show: one waiting session row (with its need on the same task), plus the other need
  const q = buildQueue({ projects: CHECK_MODEL.projects, sessions: CHECK_SESSIONS, overlays: {}, now: CHECK_MODEL.builtAt });
  assert.equal(q.counts.sessions, 1);
  assert.equal(q.counts.total, 2);
  // the model's JSON round-trips (no functions, no undefined that would drop a field)
  assert.deepEqual(JSON.parse(JSON.stringify(CHECK_MODEL)), CHECK_MODEL);
});

test("check model: has the shape buildModel produces", () => {
  const built = build(registryOf(project()), [live("frontend", heron)]).projects[0];
  const check = CHECK_MODEL.projects[0];
  const keys = (o) => Object.keys(o).sort();
  assert.deepEqual(keys(check), keys(built));
  assert.deepEqual(keys(check.repos[0]), keys(built.repos[0]));
  assert.deepEqual(keys(check.repos[0].live), keys(built.repos[0].live));
  assert.deepEqual(keys(check.source), keys(built.source));
  assert.deepEqual(keys(check.groups[0]), keys(built.groups[0]));
  assert.deepEqual(keys(check.tasks[0]), keys(built.tasks[0]));
  assert.deepEqual(keys(check.tasks[0].source), keys(built.tasks[0].source));
  assert.deepEqual(keys(check.needs[0]), keys(built.needs[0]));
  assert.deepEqual(keys(check.tasks[2].deps[0]), keys(build(registryOf(project()), [live("frontend", handoff([["X-1", "a", "done"], ["X-2", "b (needs X-1)", "todo"]]))]).projects[0].tasks[1].deps[0]));
  assert.deepEqual(keys(CHECK_MODEL), ["builtAt", "projects"]);
});


// Each cell is capped at 1,000 range members, but a plan of thousands of such cells must not hold the thread either
// (orchestrator measure at 23bbc26: 4,000 rows of X-1..999 held buildModel for 2.4 s). Past a per-project budget the
// model stops reading plan cells, and those tasks stay planned, as an unreadable cell leaves them. A synchronous loop
// cannot be timed out in-process, so this runs in a child capped at 10 s (as test/planfile.test.mjs does).
test("model: thousands of range cells stay fast", () => {
  const n = 6000;
  const rows = Array.from({ length: n }, (_, i) => [`X-${i + 1}`, `T${i + 1}`, i < 999 ? "done" : "todo"]);
  const plans = [plan(Array.from({ length: n }, (_, i) => [`X-${i + 1}`, i < 999 ? "—" : "X-1..999"]))];
  const reg = registryOf(project());
  const input = { registry: reg, sources: { p: { repos: [live("frontend", handoff(rows))], plans, snapshotJson: null } }, overlays: {}, now: NOW, home: "/Users/owner" };
  const url = new URL("../mods/sara/core/model.js", import.meta.url).href;
  const src = `const { buildModel } = await import(${JSON.stringify(url)});
const { readFileSync } = await import("node:fs");
const input = JSON.parse(readFileSync(0, "utf8"));
const t0 = Date.now();
const tasks = buildModel(input).projects[0].tasks;
console.log(JSON.stringify({ ms: Date.now() - t0, deps: tasks.reduce((a, t) => a + t.deps.length, 0), ready: tasks.filter((t) => t.delivery === "ready").map((t) => t.id) }));`;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], { encoding: "utf8", timeout: 10_000, env, input: JSON.stringify(input) });
  assert.notEqual(r.error?.code, "ETIMEDOUT", "no result in 10 s");
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.ok(out.ms < 1000, `${n} rows of X-1..999 took ${out.ms} ms (limit 1000 ms)`);
  assert.ok(out.deps <= 51_000, `${out.deps} dependency links (limit: the budget plus one cell)`);
  assert.ok(out.ready.includes("X-1000"), "cells read before the budget ran out still make their tasks ready");
  assert.ok(!out.ready.includes(`X-${n}`), "a cell past the budget is not read: its task stays planned");
});

// The planned dates of a task come from its own project's overlay (`planned[taskId]`, written by the schedule form):
// {start, finish} in UTC ms, a bad half is null, and a task with nothing usable has `planned: null`. SA-26 reads this.
test("model: a task's planned dates come from its own project's overlay", () => {
  const reg = registryOf(project({ id: "a" }), project({ id: "b", name: "Other" }));
  const rows = handoff([["X-1", "One", "todo"], ["X-2", "Two", "todo"], ["X-3", "Three", "todo"], ["X-4", "Four", "todo"]]);
  const sources = { repos: [live("frontend", rows)], plans: [], snapshotJson: null };
  const bad = { start: 1e20, finish: Number.NaN };
  const overlays = {
    a: { planned: { "X-1": { start: 1000, finish: 2000 }, "X-2": { start: 5000 }, "X-3": bad, "X-4": "soon" } },
    b: { planned: { "X-1": { start: 7000, finish: 8000 } } },
  };
  const m = buildModel({ registry: reg, sources: { a: sources, b: sources }, overlays, now: NOW });
  const [a, b] = m.projects;
  assert.deepEqual(a.tasks[0].planned, { start: 1000, finish: 2000 });
  assert.deepEqual(b.tasks[0].planned, { start: 7000, finish: 8000 }, "the other project's own dates, never a's");
  assert.deepEqual(a.tasks[1].planned, { start: 5000, finish: null }, "a missing half is null");
  assert.equal(a.tasks[2].planned, null, "out of range and NaN read as no date: both halves gone, no entry");
  assert.equal(a.tasks[3].planned, null, "an entry that is not an object is ignored");
  assert.equal(b.tasks[1].planned, null, "no entry");
  // only own keys count: an inherited entry is no entry
  const inherited = buildModel({ registry: registryOf(project()), sources: { p: sources }, overlays: { p: { planned: Object.create({ "X-1": { start: 1, finish: 2 } }) } }, now: NOW });
  assert.equal(inherited.projects[0].tasks[0].planned, null);

  // a `planned` that is not a plain object (or an overlay without one) is ignored, without throwing
  for (const planned of [null, "x", ["X-1"], 5, undefined]) {
    const r = buildModel({ registry: registryOf(project()), sources: { p: sources }, overlays: { p: { planned } }, now: NOW });
    assert.ok(r.projects[0].tasks.every((t) => t.planned === null), `planned ${JSON.stringify(planned)}`);
  }
  assert.equal(buildModel({ registry: registryOf(project()), sources: { p: sources }, now: NOW }).projects[0].tasks[0].planned, null);
});

// A hand-edited overlay can hold anything. A constraints or dependencies field that is not a list must not stop the
// project from building: it reads as no entries (SA-16 fix round, Q3). A string used to iterate its characters.
test("model: an overlay list field of the wrong type reads as empty, without throwing", () => {
  const rows = handoff([["X-1", "One", "todo"], ["X-2", "Two", "todo"]]);
  const sources = { repos: [live("frontend", rows)], plans: [], snapshotJson: null };
  const good = { constraints: [{ taskId: "X-1", earliestStart: 86_400_000 }], dependencies: [{ taskId: "X-2", deps: ["X-1"] }] };
  const ok = buildModel({ registry: registryOf(project()), sources: { p: sources }, overlays: { p: good }, now: NOW });
  assert.equal(ok.projects[0].tasks[0].earliestStart, 86_400_000, "a list still works");
  assert.deepEqual(ok.projects[0].tasks[1].deps.map((d) => [d.id, d.source]), [["X-1", "store"]]);
  for (const wrong of [{}, { taskId: "X-1", earliestStart: 86_400_000 }, "X-1", 5, true]) {
    for (const field of ["constraints", "dependencies"]) {
      const overlay = { ...good, [field]: wrong };
      let m;
      assert.doesNotThrow(() => {
        m = buildModel({ registry: registryOf(project()), sources: { p: sources }, overlays: { p: overlay }, now: NOW });
      }, `${field} = ${JSON.stringify(wrong)}`);
      const [t1, t2] = m.projects[0].tasks;
      if (field === "constraints") {
        assert.equal(t1.earliestStart, null, `${field} = ${JSON.stringify(wrong)}: no constraint`);
        assert.deepEqual(t2.deps.map((d) => d.id), ["X-1"], "the other field still applies");
      } else {
        assert.deepEqual(t2.deps, [], `${field} = ${JSON.stringify(wrong)}: no owner deps`);
        assert.equal(t1.earliestStart, 86_400_000, "the other field still applies");
      }
    }
  }
});


test("model: an item the owner answered in Sara is answered at once, everywhere it is counted (SA-29)", async () => {
  const { summaryOf } = await import("../mods/sara/core/overview.js");
  const reg = registryOf(project());
  const needs = [
    "- [ ] 2026-11-30 · Ship the search palette? (recommendation: yes)",
    "- [ ] 2026-11-30 · Keep the old importer? (recommendation: no)",
    "- [ ] 2026-12-01 · Rename the sync task? (recommendation: yes)",
    "- [ ] 2026-12-01 · Move the release window? (recommendation: no)",
    "- [x] 2026-12-01 · Pick the font? (recommendation: Geist) → ANSWERED 2026-12-01 09:00: Geist",
  ];
  const entries = [live("frontend", handoff([["X-1", "One", "active"]], { needs }))];
  const before = build(reg, entries).projects[0];
  assert.deepEqual(before.needs.map((n) => n.done), [false, false, false, false, true]);
  const [a, b, c, d, e] = before.needs.map((n) => n.key);
  const decision = (key, delivery, over = {}) => ({
    id: `${key}-${delivery}`, ms: 1_000, author: "owner", outcome: "answered", projectId: "p", items: [{ key, file: "/r/frontend/HANDOFF.md", line: 6 }],
    sessions: [], answer: `said ${key}`, via: "session", delivery, deliveredMs: 2_000, ...over,
  });
  const overlay = {
    decisions: [
      decision(a, "sent"), // typed into the session: its agent ticks the line later, or never
      decision(b, "written", { via: "handoff", deliveredMs: undefined }),
      decision(c, "pending"), // may never have left Sara
      decision(d, "refused"), // reached nothing
      { id: "ev", ms: 1_500, author: "owner", outcome: "evidence", items: [{ key: d }] }, // not an answer
      decision(e, "sent", { deliveredMs: 9_000 }),
      null, { outcome: "answered", delivery: "sent", items: "x" }, { outcome: "answered", delivery: "sent", items: [null, { key: 5 }] },
    ],
  };
  const p = build(reg, entries, { p: overlay }).projects[0];
  const by = new Map(p.needs.map((n) => [n.key, n]));
  assert.deepEqual([a, b, c, d, e].map((k) => by.get(k).done), [true, true, false, false, true]);
  assert.deepEqual([by.get(a).answeredAt, by.get(a).answer], [2_000, `said ${a}`]);
  assert.equal(by.get(b).answeredAt, 1_000, "no delivery time: the decision's own");
  assert.deepEqual([by.get(e).answeredAt, by.get(e).answer], [at("2026-12-01 09:00 +04"), "Geist"], "a ticked line keeps what the file says");
  // the queue (header chip, Dock badge, Overview chip) and the Summary tile count only the open two
  const q = buildQueue({ projects: [p], sessions: [], overlays: { p: overlay }, now: NOW });
  assert.deepEqual(q.rows.flatMap((r) => r.items.map((x) => x.item.key)).sort(), [c, d].sort());
  assert.deepEqual(q.counts, { total: 2, decisions: 2, sessions: 0 });
  assert.equal(summaryOf(p).open, 2);
  assert.equal(summaryOf(before).open, 4);
});
