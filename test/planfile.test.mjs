import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dependsFromCell, dependsUnresolved, parsePlan, readDepends, titleDeps } from "../mods/sara/core/planfile.js";
import { findPlanFor, loadProjectSources } from "../mods/sara/adapters/sources.js";
import { makeNodeHost } from "./helpers/host.mjs";
import { makeRepo, tempDir } from "./helpers/git-fixture.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(ROOT, "test/fixtures/plans");
const RD_FILE = "2026-11-28-redesign.md";
const MD_FILE = "2026-11-30-migration-dashboard.md";
const rdText = readFileSync(join(FIX, RD_FILE), "utf8");
const mdText = readFileSync(join(FIX, MD_FILE), "utf8");

const rows = (text) => parsePlan(text).tables.flatMap((t) => t.rows);
const row = (text, id) => rows(text).find((r) => r.id === id);
// Every RD and MD id of the two fixtures: what a HANDOFF with all their rows would make known.
const allIds = new Set([...rows(rdText), ...rows(mdText)].map((r) => r.id));
const depsOf = (text, id, known = allIds) => dependsFromCell(row(text, id).dependsRaw, known);

test("plan: depends free text", () => {
  // the owner's cells are prose around the ids (captured: RD plan lines 88-132)
  assert.deepEqual(depsOf(rdText, "RD-1"), { ids: [], gates: [] }, "— means none");
  assert.deepEqual(depsOf(rdText, "RD-2").ids, ["RD-1"]);
  assert.deepEqual(depsOf(rdText, "RD-32").ids, ["RD-8"], "words after the id are dropped");
  assert.deepEqual(depsOf(rdText, "RD-9").ids, ["RD-33"], "a parenthesis is a remark: RD-9 in it is the row's own id, not a link");
  assert.deepEqual(depsOf(rdText, "RD-15").ids, ["RD-14"], "(was RD-13: …) names the old dependency, not a current one");
  assert.deepEqual(depsOf(rdText, "RD-10").ids, ["RD-7", "RD-33", "RD-9"], '"RD-7, RD-33 + RD-9 both applied to herondb"');
  assert.deepEqual(depsOf(rdText, "RD-20").ids, ["RD-8", "RD-32"], "a condition with no id (owner OK …) adds nothing");
  assert.deepEqual(depsOf(rdText, "RD-31").ids, ["RD-30"], '"RD-30 + 7 days"');
  assert.deepEqual(depsOf(mdText, "MD-5").ids, ["MD-1", "MD-3", "MD-4", "RD-54"], "bold and trailing words are stripped");
  assert.deepEqual(depsOf(mdText, "MD-14").ids, ["MD-13"]);

  // an id that is not a task row is not a dependency, and is reported
  assert.deepEqual(dependsFromCell("RD-8, RD-99", new Set(["RD-8"])).ids, ["RD-8"]);
  assert.equal(dependsUnresolved("RD-8, RD-99", new Set(["RD-8"])), true, "RD-99 may be open: not Ready");
  // words with no id at all cannot be read as "none"
  assert.deepEqual(depsOf(mdText, "MD-11"), { ids: [], gates: [] }, "all above");
  assert.equal(dependsUnresolved(row(mdText, "MD-11").dependsRaw, allIds), true);
  assert.equal(dependsUnresolved(row(mdText, "MD-12").dependsRaw, allIds), true, "flip + 7 days");
  // cells that are understood
  for (const id of ["RD-1", "RD-2", "RD-9", "RD-20", "RD-19"]) assert.equal(dependsUnresolved(row(rdText, id).dependsRaw, allIds), false, id);
  for (const empty of ["", "—", "–", "-", "none", " "]) assert.equal(dependsUnresolved(empty, allIds), false, JSON.stringify(empty));
  // a delay the model cannot place keeps the task Planned, written any way (review M5)
  for (const cell of ["RD-30 + 7 days", "RD-30 +7 days", "RD-30 + 1 day", "RD-30 + 14 DAYS"]) {
    assert.deepEqual(dependsFromCell(cell, allIds).ids, ["RD-30"], cell);
    assert.equal(dependsUnresolved(cell, allIds), true, cell);
  }
  assert.equal(dependsUnresolved("RD-30 plus a day", allIds), false, "only a number of days is a delay");
  // "none" with a full stop or a remark is none (review M6) …
  for (const none of ["None.", "none,", "N/A.", "— (none)", "- (nothing to wait for)", "*none* (checked)", "(none)"]) {
    assert.deepEqual(readDepends(none, allIds), { ids: [], gates: [], unresolved: false }, JSON.stringify(none));
  }
  // … but a remark that names an id is not, and neither is a word that is not "none"
  assert.equal(dependsUnresolved("— (RD-3)", allIds), true, "an id only in parentheses is a remark, so the cell names nothing");
  assert.equal(dependsUnresolved("None. See RD-3", allIds), false, "words beside a known id are prose");
  assert.equal(dependsUnresolved("nothing", allIds), true);
  assert.equal(dependsUnresolved("TBD", allIds), true);
  // not a string
  assert.deepEqual(dependsFromCell(null, allIds), { ids: [], gates: [] });
  assert.deepEqual(readDepends(null, allIds), { ids: [], gates: [], unresolved: false });
  assert.deepEqual(dependsFromCell(undefined), { ids: [], gates: [] });
});

test("plan: range and gate", () => {
  const known = new Set(["RD-12", "RD-13", "RD-14", "RD-15", "RD-16", "RD-17", "RD-18", "RD-37", "RD-38", "RD-39", "RD-40"]);
  const d = dependsFromCell(row(rdText, "RD-19").dependsRaw, known);
  assert.deepEqual(d.ids, ["RD-12", "RD-13", "RD-14", "RD-15", "RD-16", "RD-17", "RD-18", "RD-37", "RD-38", "RD-39", "RD-40"], "RD-12..18 and RD-37..40 expand");
  assert.deepEqual(d.gates, ["M4 gate"], "kept as a gate, not as an id");
  assert.deepEqual(depsOf(rdText, "RD-18"), { ids: ["RD-17"], gates: ["M3 gate"] });
  assert.deepEqual(dependsFromCell("RD-25..RD-27", new Set(["RD-25", "RD-26", "RD-27"])).ids, ["RD-25", "RD-26", "RD-27"], "RD-25..RD-27 form");
  // a range member that is not a task row is dropped but flagged
  const holes = new Set(["RD-12", "RD-14"]);
  assert.deepEqual(dependsFromCell("RD-12..14", holes).ids, ["RD-12", "RD-14"]);
  assert.equal(dependsUnresolved("RD-12..14", holes), true);
  // hostile ranges allocate nothing
  assert.deepEqual(dependsFromCell("RD-1..99999999", allIds).ids, []);
  assert.equal(dependsUnresolved("RD-1..99999999", allIds), true);
  assert.deepEqual(dependsFromCell("RD-9..3", allIds).ids, [], "backwards");
  // a range written any other way is not read as its two endpoints, which would hide the ids between (review M1)
  const wide = new Set(["RD-3", "RD-4", "RD-5", "RD-6", "RD-7", "S10-T1", "S10-T2", "S10-T3", "RD-1"]);
  for (const cell of ["RD-3–RD-7", "RD-3—RD-7", "RD-3-RD-7", "RD-3 - RD-7", "RD-3 to RD-7", "RD-3 through RD-7", "RD-3 To 7", "RD-3–7", "RD-3-7", "S10-T1..T3"]) {
    for (const known of [wide, undefined]) {
      assert.deepEqual(dependsFromCell(cell, known).ids, [], `${cell}: neither endpoint is a link`);
      assert.equal(dependsUnresolved(cell, known), true, cell);
    }
  }
  assert.deepEqual(dependsFromCell("RD-1, RD-3 to RD-7", wide).ids, ["RD-1"], "the rest of the cell is still read");
  assert.equal(dependsUnresolved("RD-1, RD-3 to RD-7", wide), true);
  assert.deepEqual(dependsFromCell("RD-3 to herondb", wide), { ids: ["RD-3"], gates: [] }, "\"to\" before a word is prose");
  assert.equal(dependsUnresolved("RD-3 to herondb", wide), false);
  assert.equal(dependsUnresolved("RD-3..RD-7", wide), false, "the documented forms are still resolved");
  assert.equal(dependsUnresolved("RD-3..7", wide), false);
  assert.deepEqual(dependsFromCell("RD-3..7", wide).ids, ["RD-3", "RD-4", "RD-5", "RD-6", "RD-7"]);
  // gates: case, a milestone letter, several, dedupe
  assert.deepEqual(dependsFromCell("M5a gate, m2 Gate, M5a gate", allIds).gates, ["M5a gate", "M2 gate"]);
  assert.equal(dependsUnresolved("RD-17, M3 gate", allIds), false, "a gate alone is understood");
  assert.equal(dependsUnresolved("M3 gate", allIds), false);
});

test("plan: risk security", () => {
  assert.equal(parsePlan(rdText).code, "RD");
  assert.equal(rows(rdText).length, 43, "43 rows (fixtures/README)");
  assert.equal(row(rdText, "RD-8").risk, "security", "**security** (migration)");
  assert.equal(row(rdText, "RD-9").risk, "security");
  assert.equal(row(rdText, "RD-1").risk, "standard");
  assert.equal(row(rdText, "RD-22").risk, "standard", "— is standard (design §6.2: else standard)");
  assert.equal(row(mdText, "MD-1").risk, "security", "the MD table puts Risk in another column");
  assert.equal(row(mdText, "MD-4").risk, "standard");
  assert.equal(row(mdText, "MD-11").risk, "standard");
  assert.equal(rows(rdText).filter((r) => r.risk === "security").length, 17, "security rows in the RD fixture");
  assert.equal(row(rdText, "RD-8").milestone, "M2");
  assert.equal(row(mdText, "MD-1").milestone, null, "the MD table has no milestone column");
  assert.equal(row(rdText, "RD-22").superseded, true, "~~Region panel~~ superseded");
  assert.equal(row(rdText, "RD-21").superseded, false);
});

test("plan: preamble path only a hint", async () => {
  // the MD rows are found through the MD plan's own **Code:** line, whatever the HANDOFF preamble names
  const md = parsePlan(mdText);
  assert.equal(md.code, "MD");
  assert.equal(md.tables.length, 1);
  assert.equal(md.tables[0].rows.length, 16, "16 rows (fixtures/README)");
  assert.deepEqual(md.tables[0].rows.slice(0, 2).map((r) => r.id), ["MD-1", "MD-4"]);
  assert.equal(md.title, "Migration Dashboard Implementation Plan");

  // main holds both plans; a worktree holds a newer MD plan
  const base = tempDir("sara-plans-");
  const dir = join(base, "app");
  const wt = join(base, "app wt");
  const plansDir = (root) => join(root, "docs", "superpowers", "plans");
  const repo = makeRepo(dir, {
    files: { "README.md": "x\n", [`docs/superpowers/plans/${RD_FILE}`]: rdText, [`docs/superpowers/plans/${MD_FILE}`]: mdText, "docs/superpowers/plans/notes.md": "# Notes\n\nno code here\n" },
    worktrees: [{ path: wt, branch: "feature", files: { "docs/superpowers/plans/2026-12-02-md-two.md": mdText.replace("Migration Dashboard", "Migration Dashboard Two") } }],
  });
  assert.ok(repo);
  const host = makeNodeHost({ home: tempDir("sara-home-") });

  assert.equal(await findPlanFor(host, "MD", [wt, dir]), join(plansDir(wt), "2026-12-02-md-two.md"), "the live checkout first");
  assert.equal(await findPlanFor(host, "MD", [dir, wt]), join(plansDir(dir), MD_FILE), "order is the caller's");
  assert.equal(await findPlanFor(host, "RD", [wt, dir]), join(plansDir(wt), RD_FILE), "the worktree is a checkout of the same files: found there first");
  assert.equal(await findPlanFor(host, "MD", [{ path: dir }]), join(plansDir(dir), MD_FILE), "checkout objects work too");
  assert.equal(await findPlanFor(host, "ZZ", [wt, dir]), null, "no plan has that code");
  assert.equal(await findPlanFor(host, "M", [wt, dir]), null, "a code is matched whole");
  assert.equal(await findPlanFor(host, "MD", [join(base, "nowhere")]), null, "a checkout without plans");
  assert.equal(await findPlanFor(host, "MD", []), null);
  assert.deepEqual(host.calls.write, [], "plans are never written");

  // a worktree without its own copy falls through to main
  const wt2 = join(base, "wt two");
  repo.git(["worktree", "add", "-q", "-b", "other", wt2]);
  rmSync(join(wt2, "docs"), { recursive: true, force: true });
  assert.equal(await findPlanFor(host, "RD", [wt2, dir]), join(plansDir(dir), RD_FILE), "then main");
});

test("plan: title needs RD-20", () => {
  const ids = new Set(["RD-20", "RD-21", "RD-3", "RD-4"]);
  assert.deepEqual(titleDeps("Search Console verification (needs RD-20)", ids), [{ id: "RD-20", source: "title" }]);
  assert.deepEqual(titleDeps("Both (needs RD-3 and RD-4)", ids), [{ id: "RD-3", source: "title" }, { id: "RD-4", source: "title" }]);
  assert.deepEqual(titleDeps("Needs RD-99 first", ids), [], "an id that is not a task row");
  assert.deepEqual(titleDeps("Uses RD-20 for the map", ids), [], "only \"needs\"");
  assert.deepEqual(titleDeps("Choropleth, needs RD-20..21", ["RD-20", "RD-21"]), [{ id: "RD-20", source: "title" }, { id: "RD-21", source: "title" }], "ranges, known as an array");
  assert.deepEqual(titleDeps(null, ids), []);
});

test("plan: parse is defensive", () => {
  assert.deepEqual(parsePlan(""), { code: null, title: null, tables: [] });
  assert.deepEqual(parsePlan(null), { code: null, title: null, tables: [] });
  assert.deepEqual(parsePlan(12), { code: null, title: null, tables: [] });
  // tables with no ID column, or neither Risk nor Depends, are not task tables
  const text = [
    "# P Plan",
    "**Code:** `Q`",
    "",
    "| Name | Risk |",
    "|---|---|",
    "| Q-1 | standard |",
    "",
    "| ID | Notes |",
    "|---|---|",
    "| Q-2 | x |",
    "",
    "| ID | Task | Risk | Depends |",
    "|:--|:--|--:|---|",
    "| Q-3 | has a \\| pipe | **security** | Q-4 \\| Q-5 |",
    "| not an id | x | standard | — |",
    "| Q-4 | short |",
    "| ~~Q-6~~ | gone | — | — |",
    "",
    "| ID | Risk |",
    "|---|---|",
    "| Q-7 | standard |",
  ].join("\r\n");
  const p = parsePlan(text);
  assert.equal(p.code, "Q");
  assert.equal(p.tables.length, 2);
  assert.deepEqual(p.tables[0].rows.map((r) => r.id), ["Q-3", "Q-4", "Q-6"], "a row with no id is skipped, never throws");
  assert.deepEqual([p.tables[0].rows[1].risk, p.tables[0].rows[1].dependsRaw], [null, null], "a short row keeps its id; the cells it lacks are unknown, not empty");
  assert.equal(p.tables[0].rows[2].superseded, true, "a struck-through id");
  assert.equal(p.tables[0].rows[0].dependsRaw, "Q-4 | Q-5", "an escaped pipe stays in its cell");
  assert.equal(p.tables[0].rows[0].risk, "security");
  assert.deepEqual(p.tables[1].rows, [{ id: "Q-7", risk: "standard", dependsRaw: null, milestone: null, superseded: false, line: 21 }]);
  // a huge cell of parentheses finishes at once
  const t0 = Date.now();
  dependsFromCell("(".repeat(200000) + "RD-1" + ")".repeat(200000), allIds);
  assert.ok(Date.now() - t0 < 1000, "bounded work on nested parentheses (limit 1000 ms)");
});

test("plan: loadProjectSources loads the plan of each code, live checkout first", async () => {
  const home = tempDir("sara-home-");
  const repoDir = join(home, "Projects", "App");
  const handoff = [
    "---",
    "updated: 2026-12-01 05:00 +04",
    "---",
    "",
    "## Tasks",
    "",
    "Redesign (code RD) — plan `docs/superpowers/plans/does-not-exist.md`.",
    "",
    "| ID | Task | Status | Started | Finished |",
    "|---|---|---|---|---|",
    "| RD-1 | One | done | | |",
    "| MD-1 | Other plan | todo | | |",
    "| ZZ-1 | No plan anywhere | todo | | |",
    "",
  ].join("\n");
  makeRepo(repoDir, { files: { "HANDOFF.md": handoff, [`docs/superpowers/plans/${RD_FILE}`]: rdText, [`docs/superpowers/plans/${MD_FILE}`]: mdText } });
  const host = makeNodeHost({ home, appHome: tempDir("sara-apphome-") });
  const project = { id: "app", name: "App", tz: { offsetMin: 240 }, repos: [{ id: "app", root: "~/Projects/App", machine: null, label: "app" }], sources: { handoff: true, snapshot: null } };
  const s = await loadProjectSources(host, project, {});
  assert.deepEqual(s.plans.map((p) => [p.code, p.path.replace(repoDir, "<repo>"), p.checkout === repoDir, p.text.length > 100]), [
    ["RD", `<repo>/docs/superpowers/plans/${RD_FILE}`, true, true],
    ["MD", `<repo>/docs/superpowers/plans/${MD_FILE}`, true, true],
  ], "one entry per code that has a plan; the preamble's path is not used");
  assert.equal(s.plans[0].text, rdText);

  // a repo that is offline or has no HANDOFF has no plans, and the signature is unchanged by them
  const none = await loadProjectSources(host, { ...project, repos: [{ id: "gone", root: join(home, "nowhere"), machine: null, label: "gone" }] }, {});
  assert.deepEqual(none.plans, []);
  const before = s.signature;
  writeFileSync(join(repoDir, "docs/superpowers/plans", RD_FILE), rdText + "\n");
  assert.equal((await loadProjectSources(host, project, {})).signature, before, "the signature still follows the HANDOFF only");
});

// A cell that makes a plan row expand to thousands of ids must not hold the thread (in a view it would freeze all of
// Herdr). A synchronous loop that never ends cannot be timed out in-process, so each case runs in a child capped at
// 10 s and times itself (as test/timeline.test.mjs does).
function readDependsInChild(cellSrc, knownSrc) {
  const url = new URL("../mods/sara/core/planfile.js", import.meta.url).href;
  const src = `const { dependsFromCell, readDepends } = await import(${JSON.stringify(url)});
const cell = ${cellSrc};
const known = ${knownSrc};
const t0 = Date.now();
const r = readDepends(cell, known);
const d = dependsFromCell(cell, known);
console.log(JSON.stringify({ ms: Date.now() - t0, ids: r.ids.length, same: JSON.stringify(d.ids) === JSON.stringify(r.ids), unresolved: r.unresolved }));`;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], { encoding: "utf8", timeout: 10_000, env });
  assert.notEqual(r.error?.code, "ETIMEDOUT", `${cellSrc} gave no result in 10 s`);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("plan: a huge depends cell stays fast", () => {
  const known = "new Set(Array.from({ length: 1000 }, (_, i) => `RD-${i + 1}`))";
  const same = readDependsInChild('"RD-1..999 ".repeat(1000)', known);
  assert.ok(same.ms < 1000, `1,000 × RD-1..999 with known ids took ${same.ms} ms (limit 1000 ms)`);
  assert.equal(same.unresolved, true, "past the cap the cell is unresolved");
  assert.ok(same.ids <= 1000 && same.same, "at most 1,000 ids, and dependsFromCell agrees");
  const bare = readDependsInChild('"RD-1..999 ".repeat(1000)', "undefined");
  assert.ok(bare.ms < 1000, `the same without known ids took ${bare.ms} ms (limit 1000 ms)`);
  assert.equal(bare.unresolved, true);
  assert.equal(bare.ids, 999, "the first range is kept, expansion stops at the second");
  const distinct = readDependsInChild("Array.from({ length: 2000 }, (_, i) => `RD-${i + 1}..${i + 999}`).join(\" \")", "undefined");
  assert.ok(distinct.ms < 1000, `2,000 distinct 999-wide ranges took ${distinct.ms} ms (limit 1000 ms)`);
  assert.ok(distinct.unresolved && distinct.ids <= 1000);
  // the range cap does not touch a long list of lone ids, nor a long run of other-range text
  const lone = readDependsInChild('Array.from({ length: 50000 }, (_, i) => `RD-${i + 1}`).join(", ")', "undefined");
  assert.ok(lone.ms < 1000 && lone.ids === 50000 && !lone.unresolved, `50,000 lone ids took ${lone.ms} ms (limit 1000 ms)`);
  const prose = readDependsInChild('"RD-1 to RD-2 and ".repeat(50000)', "undefined");
  assert.ok(prose.ms < 1000 && prose.unresolved, `50,000 written-out ranges took ${prose.ms} ms (limit 1000 ms)`);
});

// A repo with a HANDOFF naming the codes RD, MD and NP (NP has no plan anywhere), and the two plan fixtures.
function planRepo(base, { extraFiles = {} } = {}) {
  const dir = join(base, "app");
  const handoff = [
    "---",
    "updated: 2026-12-01 05:00 +04",
    "---",
    "",
    "## Tasks",
    "",
    "| ID | Task | Status | Started | Finished |",
    "|---|---|---|---|---|",
    "| RD-1 | One | done | | |",
    "| MD-1 | Other plan | todo | | |",
    "| NP-1 | No plan anywhere | todo | | |",
    "",
  ].join("\n");
  const repo = makeRepo(dir, { files: { "HANDOFF.md": handoff, [`docs/superpowers/plans/${RD_FILE}`]: rdText, [`docs/superpowers/plans/${MD_FILE}`]: mdText, ...extraFiles } });
  return { dir, repo, handoff, project: { id: "app", name: "App", tz: { offsetMin: 240 }, repos: [{ id: "app", root: dir, machine: null, label: "app" }], sources: { handoff: true, snapshot: null } } };
}

test("plan: each folder is read once, a code with no plan costs nothing, a plan past 1 MiB is named", async () => {
  const base = tempDir("sara-plans-");
  const bigName = "2026-12-09-big.md";
  const big = "# Big plan\n\n**Code:** RD\n\n" + "x".repeat(1024 * 1024);
  const { dir, project } = planRepo(base, { extraFiles: { [`docs/superpowers/plans/${bigName}`]: big } });
  const host = makeNodeHost({ home: tempDir("sara-home-") });
  const s = await loadProjectSources(host, project, {});
  const plansDir = join(dir, "docs", "superpowers", "plans");
  assert.deepEqual(s.plans.map((p) => [p.code, p.path]), [["RD", join(plansDir, RD_FILE)], ["MD", join(plansDir, MD_FILE)]], "the older RD plan is used; NP has none");
  assert.deepEqual(s.planErrors, [{ path: join(plansDir, bigName), error: "PlanTooLarge" }], "the oversized plan is named, not skipped silently");
  assert.ok(!host.calls.read.includes(join(plansDir, bigName)), "and it is not read");
  const planReads = host.calls.read.filter((p) => p.startsWith(plansDir));
  assert.equal(new Set(planReads).size, planReads.length, "no plan is read twice in one load");
  assert.equal(host.calls.exec.filter((c) => c.cmd === "ls").length, 1, "the plans folder is listed once for all codes, one checkout");
  assert.equal(host.calls.exec.filter((c) => c.cmd === "git" && c.args[0] === "worktree").length, 1, "the checkouts inspectRepo listed are reused");

  // a read that fails for another reason is named by the error's name, never its message (which holds a path)
  const h = makeNodeHost({ home: tempDir("sara-home-") });
  const realRead = h.readTextFile;
  h.readTextFile = (p, o) => (p.endsWith(MD_FILE) ? Promise.reject(Object.assign(new Error(`secret ${p}`), { name: "PermissionDenied" })) : realRead(p, o));
  const t = await loadProjectSources(h, project, {});
  assert.deepEqual(t.plans.map((p) => p.code), ["RD"]);
  assert.ok(t.planErrors.some((e) => e.path.endsWith(MD_FILE) && e.error === "PermissionDenied"));
  assert.ok(!JSON.stringify(t.planErrors).includes("secret"));
});

test("plan: a worktree HANDOFF with no plans folder falls back to the main checkout's plans", async () => {
  const base = tempDir("sara-plans-");
  const wt = join(base, "app wt");
  const { dir, repo, project, handoff } = planRepo(base);
  repo.git(["worktree", "add", "-q", "-b", "feature", wt]);
  rmSync(join(wt, "docs"), { recursive: true, force: true });
  writeFileSync(join(wt, "HANDOFF.md"), handoff.replace("2026-12-01 05:00 +04", "2026-12-01 06:00 +04"));
  const host = makeNodeHost({ home: tempDir("sara-home-") });
  const s = await loadProjectSources(host, project, {});
  assert.equal(s.repos[0].live.checkout, wt, "the freshest HANDOFF is the worktree's");
  assert.deepEqual(s.plans.map((p) => [p.code, p.checkout]), [["RD", dir], ["MD", dir]], "its plans come from main");
  assert.equal(s.plans[0].path, join(dir, "docs", "superpowers", "plans", RD_FILE));
});
