// core/overview.js is pure: everything the Overview sections show, computed from the model, the queue and the
// snapshot on in-memory data (the check model, a trimmed Heron snapshot, and invented rows).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NOT_IN_SNAPSHOT, bannerFor, capList, decisionRows, derivedRisks, eventRows, goalGroups, pickSource,
  qualityRows, releaseRows, remainingTasks, rowActions, shortPath, snapshotSummary, statusTone, summaryOf, tableFigure, thousands,
} from "../mods/sara/core/overview.js";
import { parseTestsLine } from "../mods/sara/core/quality.js";
import { buildQueue } from "../mods/sara/core/needs.js";
import { snapshotSource } from "../mods/sara/core/snapshot.js";
import { CHECK_MODEL, CHECK_SESSIONS } from "../mods/sara/data/check-model.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const HARBOR = CHECK_MODEL.projects[0];
const NOW = CHECK_MODEL.builtAt;
const queue = () => buildQueue({ projects: CHECK_MODEL.projects, sessions: CHECK_SESSIONS, overlays: {}, now: NOW });
const withTests = (tests) => ({ ...HARBOR, frontMatter: { ...HARBOR.frontMatter, tests } });
const snap = () => JSON.parse(readFileSync(join(ROOT, "test/fixtures/snapshots/heron-count-2026-12-01T0459.json"), "utf8"));

test("overview: source follows the choice only when a snapshot exists", () => {
  assert.equal(pickSource({ hasSnapshot: true }, { source: "snapshot" }), "snapshot");
  assert.equal(pickSource({ hasSnapshot: false }, { source: "snapshot" }), "live");
  assert.equal(pickSource({ hasSnapshot: true }, { source: "live" }), "live");
  assert.equal(pickSource({ hasSnapshot: true }, undefined), "live");
  assert.equal(pickSource(undefined, { source: "snapshot" }), "live");
});

test("overview: banner names the checkout, the snapshot and the missing goals source", () => {
  const live = bannerFor("summary", HARBOR, "live", { home: "/Users/owner" });
  assert.deepEqual(live, { state: "live", asOfMs: HARBOR.source.asOfMs, detail: "HANDOFF from ~/Projects/harbor" });
  const snapped = bannerFor("summary", { ...HARBOR, hasSnapshot: true }, "snapshot", { snapshotMs: 123, snapshotFile: "r.html" });
  assert.deepEqual(snapped, { state: "snapshot", asOfMs: 123, detail: "report r.html" });
  // goals have no live source at all
  assert.deepEqual(bannerFor("goals", HARBOR, "live", {}), { state: "none", asOfMs: null, detail: "" });
  // a failed or offline source keeps its state, and a failed one names its error
  assert.equal(bannerFor("summary", { ...HARBOR, source: { state: "offline", asOfMs: 5, error: null } }, "live", {}).state, "offline");
  const failed = bannerFor("summary", { ...HARBOR, repos: [], source: { state: "failed", asOfMs: null, error: "HandoffTooLarge" } }, "live", {});
  assert.deepEqual([failed.state, failed.detail], ["failed", "HandoffTooLarge"]);
  // risks are derived: the banner says so
  assert.match(bannerFor("risks", HARBOR, "live", { home: "/Users/owner" }).detail, /derived/);
  assert.equal(shortPath("/Users/owner/x/y", "/Users/owner"), "~/x/y");
  assert.equal(shortPath("/Users/ownership/x", "/Users/owner"), "/Users/ownership/x");
  assert.equal(shortPath("/srv/x", "/Users/owner"), "/srv/x");
});

test("overview: summary counts tasks and open decisions", () => {
  const s = summaryOf(withTests("unit 10/12 · e2e 3 passed, 1 flaky (2026-12-01)"));
  assert.deepEqual([s.done, s.total, s.open], [2, 8, 2]);
  assert.deepEqual([s.status, s.phase, s.next], ["active", "M2 · Sync", "UI-3 search palette"]);
  assert.equal(s.tests.length, 2);
  assert.equal(s.testsDate, "2026-12-01");
  // a project with no front matter does not crash
  const bare = summaryOf({ name: "Bare", tasks: [], needs: [], frontMatter: {} });
  assert.deepEqual([bare.done, bare.total, bare.open, bare.phase, bare.tests], [0, 0, 0, null, []]);
  assert.deepEqual(summaryOf({ name: "Nothing" }).tests, []);
});

test("overview: snapshot summary", () => {
  const src = snapshotSource(snap(), 240);
  const s = snapshotSummary(src);
  assert.equal(s.total, 73);
  assert.equal(s.done, src.tasks.filter((t) => t.delivery === "complete").length);
  assert.ok(s.done > 0 && s.done <= 73);
  assert.equal(s.kpis.length, 8);
  assert.equal(s.log.length, 10);
  assert.deepEqual(snapshotSummary(null), { done: 0, total: 0, kpis: [], log: [] });
  assert.deepEqual(snapshotSummary({ tasks: [], figures: {} }), { done: 0, total: 0, kpis: [], log: [] });
});

test("overview: decision rows keep the queue order and show age, task and recommendation", () => {
  const rows = decisionRows({ queue: queue(), projects: CHECK_MODEL.projects });
  assert.deepEqual(rows.map((r) => r.key), ["harbor:UI-3", "harbor:QA-2"]);
  const [a, b] = rows;
  assert.deepEqual([a.kind, a.projectName, a.ageText], ["session", "Harbor Notes", "4m"]);
  assert.deepEqual(a.reasons.map((r) => r.id), ["permission", "decision"]);
  assert.deepEqual(a.tasks, [{ id: "UI-3", key: "harbor:UI-3", title: "Search palette (needs UI-2)", delivery: "in_progress" }]);
  assert.deepEqual(a.sessions, [{ id: "t3", label: "t3 · Claude Code", waiting: "permission", waitingText: "Permission prompt", ageText: "4m", account: "main", readOnly: false }]);
  assert.equal(a.items.length, 1);
  assert.deepEqual([a.items[0].hasRecommendation, a.items[0].recommendation], [true, "fuzzy, prefix matches first"]);
  // The owner item's date is 2026-11-30 (00:00 +04): 33 h 30 m before the check model's build time.
  assert.equal(a.items[0].ageText, "1d 9h");
  // the second row is an owner row: no session, no recommendation → the mark, and it blocks QA-2
  assert.deepEqual([b.kind, b.sessions.length, b.ageText], ["owner", 0, "9h 30m"]);
  assert.deepEqual([b.items[0].hasRecommendation, b.items[0].recommendation], [false, null]);
  assert.deepEqual(b.items[0].blocks, ["QA-2"]);
  assert.equal(b.tasks[0].title, "Release rehearsal");
  assert.equal(decisionRows({ queue: { rows: [] }, projects: [] }).length, 0);
  assert.equal(decisionRows({ queue: null, projects: [] }).length, 0);
});

test("overview: an owner row without a date says so, an unknown task id stays as plain text", () => {
  const project = { ...HARBOR, needs: [{ ...HARBOR.needs[0], key: "x1", date: "", taskIds: ["ZZ-9"], blocks: [], recommendation: "" }] };
  const q = buildQueue({ projects: [project], sessions: [], overlays: {}, now: NOW });
  const rows = decisionRows({ queue: q, projects: [project] });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].ageText, "no date");
  assert.deepEqual(rows[0].tasks, [{ id: "ZZ-9", key: "harbor:ZZ-9", title: null, delivery: null }]);
  assert.equal(rows[0].items[0].hasRecommendation, false, "an empty recommendation is none");
});

test("overview: decision rows never carry a WFC message or action", () => {
  const sess = { ...CHECK_SESSIONS[0], message: "TOPSECRET-top", action: "TOPSECRET-action", wfc: { ...CHECK_SESSIONS[0].wfc, message: "TOPSECRET-wfc?", action: "TOPSECRET-act" } };
  const q = buildQueue({ projects: CHECK_MODEL.projects, sessions: [sess], overlays: {}, now: NOW });
  const rows = decisionRows({ queue: q, projects: CHECK_MODEL.projects });
  assert.ok(rows.length >= 1);
  assert.ok(rows[0].sessions.length >= 1);
  assert.doesNotMatch(JSON.stringify(rows), /TOPSECRET/);
});

test("overview: an unjoined WFC record is a read-only row", () => {
  const rec = { ...CHECK_SESSIONS[0], address: null, app: "Terminal.app", programName: null, taskKey: null, projectId: "harbor", waiting: "asked", wfc: { ...CHECK_SESSIONS[0].wfc, state: "finished", kind: null } };
  const q = buildQueue({ projects: [{ ...HARBOR, needs: [] }], sessions: [rec], overlays: {}, now: NOW });
  const rows = decisionRows({ queue: q, projects: CHECK_MODEL.projects });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].sessions[0].readOnly, true);
  assert.equal(rows[0].sessions[0].label, "Terminal.app");
  assert.equal(rows[0].sessions[0].waitingText, "Reply ends in ?");
  assert.deepEqual(rows[0].tasks, []);
});

test("overview: row actions follow the row's reasons", () => {
  const [a, b] = decisionRows({ queue: queue(), projects: CHECK_MODEL.projects });
  // a permission prompt only offers Open terminal; an owner item offers Answer, Defer and more evidence
  const only = (row) => rowActions(row).map((x) => x.id);
  assert.deepEqual(only({ sessions: [{ waiting: "permission" }], items: [] }), ["open"]);
  assert.deepEqual(only({ sessions: [{ waiting: "question" }], items: [] }), ["open"]);
  assert.deepEqual(only({ sessions: [{ waiting: "blocked" }], items: [] }), ["open"]);
  assert.deepEqual(only({ sessions: [{ waiting: "asked" }], items: [] }), ["answer", "defer", "open"]);
  assert.deepEqual(only({ sessions: [], items: [{}] }), ["answer", "defer", "evidence"]);
  assert.deepEqual(only(b), ["answer", "defer", "evidence"]);
  assert.deepEqual(only(a), ["answer", "defer", "evidence", "open"]);
  assert.deepEqual(rowActions({ sessions: [], items: [{}] }).map((x) => x.label), ["Answer", "Defer", "Request more evidence"]);
  // a read-only session (no terminal) cannot be opened
  assert.deepEqual(only({ sessions: [{ waiting: "permission", readOnly: true }], items: [] }), []);
});

test("overview: figure tables render when present and never crash when absent", () => {
  const ok = tableFigure({ columns: ["A", "B"], rows: [["1", "2"], ["3"], ["4", 5, "x"]] });
  assert.deepEqual(ok, { columns: ["A", "B"], rows: [["1", "2"], ["3", ""], ["4", ""]] }, "ragged rows are padded or cut to the columns; non-strings are blank");
  for (const bad of [undefined, null, 5, "x", [], {}, { columns: "A", rows: [] }, { columns: [], rows: [] }, { columns: ["A"], rows: "x" }, { columns: ["A"], rows: [] }]) {
    assert.equal(tableFigure(bad), null, `absent or empty: ${JSON.stringify(bad)}`);
  }
  // a row that is not an array is skipped
  assert.deepEqual(tableFigure({ columns: ["A"], rows: [["1"], "x", null, ["2"]] }), { columns: ["A"], rows: [["1"], ["2"]] });
});

test("overview: goals group under their table heading", () => {
  const goals = [
    { goal: "g1", status: "Met", note: "n1", set: "Design" },
    { goal: "g2", status: "Held", note: "n2", set: "Design" },
    { goal: "g3", status: "Blocked", note: "n3", set: "Data" },
    { goal: "g4", status: "Met", note: "n4", set: "Design" },
  ];
  const got = goalGroups(goals);
  assert.deepEqual(got.map((g) => [g.set, g.rows.map((r) => r.goal)]), [["Design", ["g1", "g2", "g4"]], ["Data", ["g3"]]]);
  // today's snapshot groups its 19 goals under the report's three headings, in report order (SA-12 fix round)
  const today = goalGroups(snap().figures.goals);
  assert.deepEqual(today.map((g) => [g.set, g.rows.length]), [["Redesign goals", 7], ["Migration Dashboard goals", 5], ["Rules that must never break", 7]]);
  // goals without a set form one group with no heading
  const flat = goalGroups(snap().figures.goals.map(({ set: _set, ...g }) => g));
  assert.equal(flat.length, 1);
  assert.equal(flat[0].set, null);
  assert.equal(flat[0].rows.length, 19);
  assert.deepEqual(goalGroups(undefined), []);
  assert.deepEqual(goalGroups([null, 3, { goal: "only" }]), [{ set: null, rows: [{ goal: "only", status: "", note: "", set: null }] }]);
  assert.equal(NOT_IN_SNAPSHOT, "Not in this snapshot");
});

test("overview: goal status tones", () => {
  assert.equal(statusTone("Met"), "mint");
  assert.equal(statusTone("Held"), "amber");
  assert.equal(statusTone("Blocked"), "red");
  assert.equal(statusTone("Not started"), "neutral");
  assert.equal(statusTone(undefined), "neutral");
});

test("overview: remaining lists open tasks by state, then follow-ups", () => {
  const got = remainingTasks(HARBOR);
  // in progress (project order), in review, blocked, ready, planned; the two done tasks are not listed
  assert.deepEqual(got.tasks.map((t) => t.id), ["UI-3", "API-2", "UI-2", "QA-2", "QA-1", "API-3"]);
  assert.equal(got.tasks[0].text, "In progress");
  assert.deepEqual(got.followups, [{ id: "fcheck01", text: "Replace the placeholder sync interval with a measured one." }]);
  assert.deepEqual(remainingTasks({}), { tasks: [], followups: [] });
});

test("overview: quality rows put each number beside its bound", () => {
  const rows = qualityRows(parseTestsLine("unit+DB 1,396/1,397 · e2e 844 passed, 2 flaky · lint 12/12 · budgets pass"));
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0], { label: "unit+DB", figure: "1,396 / 1,397", bound: "1,397", flaky: "", note: "", tone: "amber" });
  assert.deepEqual(rows[1], { label: "e2e", figure: "844 passed", bound: "no bound stated", flaky: "2 flaky", note: "", tone: "amber" });
  assert.equal(rows[2].tone, "mint");
  assert.deepEqual([rows[3].figure, rows[3].note, rows[3].tone], ["", "budgets pass", "neutral"]);
  assert.deepEqual(qualityRows([]), []);
  assert.equal(thousands(1396), "1,396");
  assert.equal(thousands(7), "7");
  assert.equal(thousands(1234567), "1,234,567");
});

test("overview: derived risks list blocked tasks, old decisions and flaky counts", () => {
  const q = queue();
  const got = derivedRisks(withTests("unit 3/3 · e2e 9 passed, 2 flaky"), { queueRows: q.rows });
  assert.deepEqual(got.map((r) => r.kind), ["blocked", "decision", "flaky"]);
  assert.match(got[0].text, /QA-2 blocked by M2 gate/);
  // only the UI-3 decision is older than 24 h (33.5 h); QA-2's is 9.5 h
  assert.match(got[1].text, /1d 9h/);
  assert.match(got[1].text, /UI-3/);
  assert.equal(got[2].text, "e2e: 2 flaky");
  assert.deepEqual(derivedRisks({}, { queueRows: [] }), []);
  assert.deepEqual(derivedRisks(HARBOR, {}).map((r) => r.kind), ["blocked"]);
  // another project's decisions are not this project's risks
  assert.deepEqual(derivedRisks({ ...HARBOR, id: "other" }, { queueRows: q.rows }).map((r) => r.kind), ["blocked"]);
});

test("overview: releases show the front matter labels, then the store's milestones", () => {
  const fm = { ...HARBOR, frontMatter: { ...HARBOR.frontMatter, live: "https://example.com", hosting: "vercel:harbor" } };
  const rows = releaseRows(fm);
  assert.deepEqual(rows, [
    { label: "Live", text: "https://example.com" },
    { label: "Hosting", text: "vercel:harbor" },
    { label: "Release window opens", text: "8 Dec 2026 00:00" },
  ]);
  assert.deepEqual(releaseRows(HARBOR).map((r) => r.label), ["Release window opens"]);
  assert.deepEqual(releaseRows({}), []);
});

test("overview: snapshot events, newest first", () => {
  const src = snapshotSource(snap(), 240);
  const rows = eventRows(src.events, 240);
  assert.equal(rows.length, 5);
  assert.match(rows[0].atText, /^\d{1,2} [A-Z][a-z]{2} \d{4} \d\d:\d\d$/);
  const ms = src.events.map((e) => e.ms);
  assert.equal(rows[0].label, src.events[ms.indexOf(Math.max(...ms))].label);
  assert.deepEqual(eventRows(undefined, 0), []);
});

test("overview: capList keeps the first n and counts the rest", () => {
  assert.deepEqual(capList([1, 2, 3, 4, 5], 3), { shown: [1, 2, 3], hidden: 2 });
  assert.deepEqual(capList([1], 3), { shown: [1], hidden: 0 });
  assert.deepEqual(capList(undefined, 3), { shown: [], hidden: 0 });
});

// B1: the tests line is read once per render. summaryOf reads it once, and derivedRisks takes the entries it was given.
test("overview: the tests line is parsed once and its entries are passed on", () => {
  let reads = 0;
  const fm = { get tests() { reads++; return "unit 5/5 · e2e 9 passed, 2 flaky (2026-10-12)"; } };
  const project = { ...HARBOR, tasks: [], frontMatter: fm };
  const s = summaryOf(project);
  assert.equal(reads, 1, "summaryOf reads fm.tests once");
  assert.equal(s.testsDate, "2026-10-12");
  assert.deepEqual(derivedRisks(project, { tests: s.tests }).map((r) => r.text), ["e2e: 2 flaky"]);
  assert.equal(reads, 1, "derivedRisks parses nothing when it is given the entries");
});

// M4: a row's linked tasks are looked up through one id → task Map per project, not tasks.find per row.
test("overview: decisionRows looks tasks up in a map", () => {
  const url = new URL("../mods/sara/core/overview.js", import.meta.url).href;
  const src = `const { decisionRows } = await import(${JSON.stringify(url)});
const tasks = Array.from({ length: 10000 }, (_, i) => ({ id: "T" + i, title: "task " + i, delivery: "planned" }));
const rows = Array.from({ length: 5000 }, (_, i) => ({ key: "r" + i, kind: "owner", projectId: "p", taskKey: "p:T" + (9999 - (i % 100)), ageMs: 0, reasons: [], sessions: [], items: [] }));
const t0 = performance.now();
const out = decisionRows({ queue: { rows }, projects: [{ id: "p", name: "P", tasks }] });
console.log(JSON.stringify({ ms: performance.now() - t0, n: out.length, first: out[0].tasks, last: out[4999].tasks }));`;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], { encoding: "utf8", timeout: 10_000, env });
  assert.notEqual(r.error?.code, "ETIMEDOUT", "no result in 10 s");
  assert.equal(r.status, 0, r.stderr);
  const got = JSON.parse(r.stdout);
  assert.equal(got.n, 5000);
  assert.deepEqual(got.first, [{ id: "T9999", key: "p:T9999", title: "task 9999", delivery: "planned" }]);
  assert.equal(got.last[0].title, "task 9900");
  assert.ok(got.ms < 200, `5,000 rows × 10,000 tasks took ${got.ms.toFixed(1)} ms, bound 200 ms`);
});

// M7: data of the wrong type (a broken store, a model from a later version) never throws out of a render.
test("overview: wrong-typed data never throws", () => {
  const bad = { id: "p", name: "P", tasks: "nope", needs: [null, 3, { done: true, key: "k", text: "kept" }], followups: null, frontMatter: { tests: 5 } };
  // core/overview.js: tasks not an array, a non-string taskKey, a null queue row, a null entry in items or sessions
  const queue = {
    rows: [
      null,
      "row",
      { key: "a", kind: "owner", projectId: "p", taskKey: 42, reasons: "x", sessions: [null, 7], items: [null, { item: null, projectId: "p" }, { item: { taskIds: "T1", key: "i", text: 5 }, projectId: "p" }] },
      { key: "b", kind: "owner", projectId: "p", taskKey: "p:T1", items: [{ item: { taskIds: ["T1", null] }, projectId: "missing" }] },
    ],
  };
  const safe = (fn) => {
    try {
      return fn();
    } catch (e) {
      return assert.fail(`threw ${e.message}`);
    }
  };
  const rows = safe(() => decisionRows({ queue, projects: [bad, null, { id: "q", tasks: [null, { id: "T1", title: "one" }] }] }));
  assert.deepEqual(rows.map((r) => r.key), ["a", "b"]);
  assert.deepEqual(rows[0].tasks, []);
  assert.equal(rows[0].items.length, 2, "a null item entry is dropped");
  assert.deepEqual(rows[1].tasks.map((t) => [t.key, t.title]), [["p:T1", null], ["missing:T1", null]], "tasks of a non-array, or of a missing project, stay unknown; a null id is dropped");
  assert.deepEqual(rowActions(rows[0]).map((a) => a.id), ["answer", "defer", "evidence"]);
  // summaryOf, derivedRisks and the other sections on a null task, a null need, a non-string tests
  assert.deepEqual(safe(() => summaryOf(bad)).tests, []);
  assert.equal(safe(() => summaryOf({ ...bad, tasks: [null, { delivery: "complete" }] })).done, 1);
  assert.equal(safe(() => summaryOf(bad)).open, 0, "a needs entry that is not an object is not an open item");
  assert.deepEqual(safe(() => derivedRisks({ ...bad, tasks: [null, { id: "T9", delivery: "blocked", gates: "g" }] }, { queueRows: [null, { items: [null, { projectId: "p", ageMs: 9e9, item: null }] }] })).map((r) => r.kind), ["blocked", "decision"]);
  assert.deepEqual(safe(() => remainingTasks({ ...bad, tasks: [null, { id: "T9", delivery: "ready" }] })).tasks.map((t) => t.id), ["T9"]);
});
