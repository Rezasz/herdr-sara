// core/tree.js is pure: the WBS rows, their keyboard moves and the header and status bar's text rules, on in-memory
// models (the check model, and the trimmed Heron HANDOFF through SA-3's parser and SA-6's buildModel).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  applySelection, badgeChange, clickActions, fromCheckout, handoffSize, initials, isSelected, keyAction, machineLabel, needsText,
  nextKey, primaryLive, snapshotAsOfMs, sourceLabel, tabSelection, toggleKey, visibleCursor, wbsRows,
} from "../mods/sara/core/tree.js";
import { buildModel, byFresh } from "../mods/sara/core/model.js";
import { buildQueue } from "../mods/sara/core/needs.js";
import { CHECK_MODEL, CHECK_SESSIONS } from "../mods/sara/data/check-model.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const heronText = readFileSync(join(ROOT, "test/fixtures/handoff/heron-trimmed.md"), "utf8");
const NOW = Date.UTC(2026, 11, 1, 6, 0, 0);

// The Heron fixture as a one-project model: one repo, one live HANDOFF, the way the workspace builds it.
function heronModel() {
  const registry = {
    schema: 1,
    projects: [{
      id: "heron",
      name: "Heron Count",
      tz: { name: "UTC+04:00", offsetMin: 240 },
      workspaceFolder: null,
      repos: [{ id: "frontend", root: "/r/frontend", machine: null, label: "frontend" }],
      sources: { handoff: true, snapshot: null },
      sensitive: [],
    }],
  };
  const live = { checkout: "/r/frontend", path: "/r/frontend/HANDOFF.md", text: heronText, updatedMs: NOW, mtimeMs: NOW, sizeBytes: heronText.length, pinned: false };
  return buildModel({ registry, sources: { heron: { repos: [{ id: "frontend", state: "live", error: null, live }], plans: [], snapshotJson: null } }, overlays: {}, now: NOW, home: "/Users/owner" });
}

const HARBOR = CHECK_MODEL.projects[0];
const checkQueue = () => buildQueue({ projects: CHECK_MODEL.projects, sessions: CHECK_SESSIONS, overlays: {}, now: CHECK_MODEL.builtAt });
const rowOf = (rows, key) => rows.find((r) => r.key === key);

test("tree: projects→groups→tasks order", () => {
  const heron = heronModel();
  const model = { builtAt: NOW, projects: [HARBOR, heron.projects[0]] };
  const rows = wbsRows(model, {});
  // Registry order of projects, each project's groups in model order, each group's tasks in its taskIds order.
  const shape = rows.map((r) => `${r.depth}${r.kind[0]}:${r.kind === "task" ? r.id : r.label}`);
  const harbor = ["0p:Harbor Notes", "1g:Interface", "2t:UI-1", "2t:UI-2", "2t:UI-3", "1g:Sync API", "2t:API-1", "2t:API-2", "2t:API-3", "1g:Release checks", "2t:QA-1", "2t:QA-2"];
  assert.deepEqual(shape.slice(0, harbor.length), harbor);
  const rest = shape.slice(harbor.length);
  assert.equal(rest[0], "0p:Heron Count");
  assert.equal(rest[1], "1g:Redesign");
  assert.deepEqual(rest.filter((s) => s.startsWith("1g")), ["1g:Redesign", "1g:MD"]);
  assert.deepEqual(rest.slice(2, 4), ["2t:RD-1", "2t:RD-2"]);
  assert.equal(rest.filter((s) => s.startsWith("2t")).length, 11, "every Heron task appears once");
  assert.deepEqual(rows.slice(0, 3).map((r) => r.key), ["harbor", "harbor#UI", "harbor:UI-1"]);
  assert.equal(rows[2].parent, "harbor#UI");
  assert.equal(rows[1].parent, "harbor");
  assert.equal(rows[0].parent, null);
});

test("tree: collapsed group hides tasks", () => {
  const all = wbsRows(CHECK_MODEL, {});
  const keys = (rows) => rows.map((r) => r.key);
  // `expanded` lists the open rows: the group left out keeps its row and loses its tasks.
  const open = new Set(all.filter((r) => r.kind !== "task" && r.key !== "harbor#API").map((r) => r.key));
  const rows = wbsRows(CHECK_MODEL, { expanded: open });
  assert.ok(keys(rows).includes("harbor#API"), "the collapsed group row stays");
  assert.deepEqual(keys(rows).filter((k) => k.startsWith("harbor:API-")), []);
  assert.equal(keys(rows).filter((k) => k.startsWith("harbor:UI-")).length, 3, "its sibling is untouched");
  assert.equal(rowOf(rows, "harbor#API").expanded, false);
  assert.equal(rowOf(rows, "harbor#UI").expanded, true);
  // A collapsed project hides its groups too; no `expanded` at all means everything open.
  assert.deepEqual(keys(wbsRows(CHECK_MODEL, { expanded: new Set() })), ["harbor"]);
  assert.equal(all.length, 12);
  // The collapsed group still carries its tasks' progress, so closing it loses no information.
  assert.deepEqual(rowOf(rows, "harbor#API").progress, { done: 1, total: 3 });
});

test("tree: indicators", () => {
  const rows = wbsRows(CHECK_MODEL, { queue: checkQueue() });
  const ui3 = rowOf(rows, "harbor:UI-3");
  assert.equal(ui3.openNeeds, 1, "UI-3 is named by an open decision");
  assert.equal(ui3.waiting, true, "and a session on it waits for a permission");
  const qa2 = rowOf(rows, "harbor:QA-2");
  assert.deepEqual([qa2.openNeeds, qa2.waiting], [1, false], "an open need names QA-2; no session waits there");
  const api2 = rowOf(rows, "harbor:API-2");
  assert.deepEqual([api2.openNeeds, api2.waiting], [0, false], "a working session is not a waiting one");
  assert.deepEqual([rowOf(rows, "harbor:UI-1").openNeeds, rowOf(rows, "harbor:UI-1").waiting], [0, false]);
  // Collapsed rows keep the signal: a group and the project show what is inside them.
  assert.deepEqual([rowOf(rows, "harbor#UI").openNeeds, rowOf(rows, "harbor#UI").waiting], [1, true]);
  assert.deepEqual([rowOf(rows, "harbor#API").openNeeds, rowOf(rows, "harbor#API").waiting], [0, false]);
  assert.deepEqual([rowOf(rows, "harbor").openNeeds, rowOf(rows, "harbor").waiting], [2, true]);
  // Without a queue nothing waits, and a need is still counted from the model.
  assert.equal(rowOf(wbsRows(CHECK_MODEL, {}), "harbor:UI-3").waiting, false);
  assert.equal(rowOf(wbsRows(CHECK_MODEL, {}), "harbor:UI-3").openNeeds, 1);
  // An answered item stops counting.
  const answered = { ...CHECK_MODEL, projects: [{ ...HARBOR, needs: HARBOR.needs.map((n) => ({ ...n, done: true })) }] };
  assert.equal(rowOf(wbsRows(answered, {}), "harbor:UI-3").openNeeds, 0);
});

test("tree: keyboard next/prev", () => {
  const rows = wbsRows(CHECK_MODEL, {});
  assert.equal(nextKey(rows, "harbor:UI-1", "next"), "harbor:UI-2");
  assert.equal(nextKey(rows, "harbor:UI-3", "next"), "harbor#API", "next walks into the following group row");
  assert.equal(nextKey(rows, "harbor:UI-2", "prev"), "harbor:UI-1");
  assert.equal(nextKey(rows, "harbor#API", "prev"), "harbor:UI-3");
  assert.equal(nextKey(rows, "harbor:UI-1", 1), "harbor:UI-2", "dir may be a sign");
  assert.equal(nextKey(rows, "harbor:UI-2", -1), "harbor:UI-1");
  // The ends hold: no wrap-around.
  assert.equal(nextKey(rows, rows.at(-1).key, "next"), rows.at(-1).key);
  assert.equal(nextKey(rows, rows[0].key, "prev"), rows[0].key);
  // No cursor yet: next starts at the top, prev at the bottom; an unknown key is no cursor either.
  assert.equal(nextKey(rows, null, "next"), rows[0].key);
  assert.equal(nextKey(rows, "gone", "prev"), rows.at(-1).key);
  assert.equal(nextKey([], null, "next"), null);
});

test("tree: times", () => {
  const p = heronModel().projects[0];
  const rows = wbsRows({ builtAt: NOW, projects: [p] }, {});
  assert.equal(rowOf(rows, "heron:RD-1").time, "28 Nov 06:48", "done shows its finish, in the project's offset");
  assert.equal(rowOf(rows, "heron:RD-18").time, null, "a todo row has no time");
  assert.equal(rowOf(rows, "heron#RD").time, null);
  assert.equal(rowOf(rows, "heron").time, null);
  // Active, review and fix show when they started; blocked and planned show nothing.
  const harbor = wbsRows(CHECK_MODEL, {});
  assert.equal(rowOf(harbor, "harbor:UI-3").time, "1 Dec 08:05", "active → start");
  assert.equal(rowOf(harbor, "harbor:UI-2").time, "29 Nov 09:15", "review → start");
  assert.equal(rowOf(harbor, "harbor:API-2").time, "30 Nov 10:00", "fix → start");
  assert.equal(rowOf(harbor, "harbor:API-1").time, "29 Nov 12:10", "done → finish, not start");
  assert.equal(rowOf(harbor, "harbor:QA-2").time, null);
  assert.equal(rowOf(harbor, "harbor:API-3").time, null);
});

// ---- the rest of core/tree.js -------------------------------------------------------------------------------------

test("tree: keyAction maps Up/Down/Left/Right/Enter on the rows", () => {
  const rows = wbsRows(CHECK_MODEL, {});
  assert.deepEqual(keyAction(rows, "harbor:UI-1", "down"), { move: "harbor:UI-2" });
  assert.deepEqual(keyAction(rows, "harbor:UI-2", "up"), { move: "harbor:UI-1" });
  assert.deepEqual(keyAction(rows, "harbor:UI-2", "enter"), { activate: "harbor:UI-2" });
  assert.deepEqual(keyAction(rows, "harbor#UI", "left"), { toggle: "harbor#UI", open: false }, "Left closes an open group");
  assert.deepEqual(keyAction(rows, "harbor:UI-2", "left"), { move: "harbor#UI" }, "Left on a task goes to its group");
  assert.deepEqual(keyAction(rows, "harbor", "left"), { toggle: "harbor", open: false });
  assert.deepEqual(keyAction(rows, "harbor#UI", "right"), { move: "harbor:UI-1" }, "Right on an open group goes in");
  assert.equal(keyAction(rows, "harbor:UI-2", "right"), null, "a task has nothing to open");
  const closed = wbsRows(CHECK_MODEL, { expanded: new Set(["harbor"]) });
  assert.deepEqual(keyAction(closed, "harbor#UI", "right"), { toggle: "harbor#UI", open: true });
  assert.deepEqual(keyAction(rows, "harbor", "home"), { move: "harbor" });
  assert.deepEqual(keyAction(rows, "harbor", "end"), { move: "harbor:QA-2" });
  assert.deepEqual(keyAction(rows, null, "down"), { move: "harbor" }, "no cursor yet: start at the top");
  assert.equal(keyAction(rows, "harbor", "a"), null);
  assert.equal(keyAction(rows, "harbor", "shift-down"), null, "a chord with a modifier is not ours");
  assert.equal(keyAction([], null, "down"), null);
});

test("tree: toggleKey closes and reopens rows, from 'everything open'", () => {
  const closed = toggleKey(CHECK_MODEL, null, "harbor#API");
  assert.ok(closed instanceof Set);
  assert.equal(closed.has("harbor#API"), false);
  assert.equal(closed.has("harbor#UI") && closed.has("harbor"), true, "the other containers stay open");
  assert.equal(wbsRows(CHECK_MODEL, { expanded: closed }).length, 12 - 3);
  const reopened = toggleKey(CHECK_MODEL, closed, "harbor#API");
  assert.equal(wbsRows(CHECK_MODEL, { expanded: reopened }).length, 12);
});

test("tree: a filter keeps the matching tasks and the rows above them, whatever is collapsed", () => {
  const rows = wbsRows(CHECK_MODEL, { filter: "sync", expanded: new Set() });
  assert.deepEqual(rows.map((r) => r.key), ["harbor", "harbor#API", "harbor:API-2"], "Sync endpoint, under its group and project");
  assert.deepEqual(wbsRows(CHECK_MODEL, { filter: "UI-3" }).map((r) => r.id).filter(Boolean), ["harbor", "UI", "UI-3"]);
  assert.deepEqual(wbsRows(CHECK_MODEL, { filter: "nothing like this" }), []);
  assert.equal(wbsRows(CHECK_MODEL, { filter: "  " }).length, 12, "a blank filter is no filter");
  assert.deepEqual(wbsRows(CHECK_MODEL, { filter: "blocked" }).filter((r) => r.kind === "task").map((r) => r.id), ["QA-2"], "the delivery state matches too");
});

test("tree: applySelection sets the task and keeps the view, section and source", () => {
  const sel = { projectId: "harbor", taskKey: null, view: "gantt", section: "x", source: "snapshot" };
  const rows = wbsRows(CHECK_MODEL, {});
  assert.deepEqual(applySelection(sel, rowOf(rows, "harbor:UI-3")), { ...sel, projectId: "harbor", taskKey: "harbor:UI-3" });
  assert.deepEqual(applySelection({ projectId: "other", taskKey: "other:A-1" }, rowOf(rows, "harbor")), { projectId: "harbor", taskKey: null });
  assert.equal(applySelection(sel, rowOf(rows, "harbor#UI")), null, "a group row is not a selection");
  assert.deepEqual(applySelection(undefined, rowOf(rows, "harbor:UI-1")), { projectId: "harbor", taskKey: "harbor:UI-1" });
});

test("tree: initials for the rail", () => {
  assert.equal(initials("Heron Count"), "HC");
  assert.equal(initials("Sara"), "S");
  assert.equal(initials("harbor notes app"), "HN");
  assert.equal(initials(""), "?");
  assert.equal(initials(null), "?");
});

test("bar: need-you text and its split", () => {
  assert.deepEqual(needsText({ total: 5, decisions: 4, sessions: 1 }), { headline: "5 need you", split: "4 decisions · 1 session" });
  assert.deepEqual(needsText({ total: 1, decisions: 1, sessions: 0 }), { headline: "1 needs you", split: "1 decision" });
  assert.deepEqual(needsText({ total: 2, decisions: 0, sessions: 2 }), { headline: "2 need you", split: "2 sessions" });
  assert.deepEqual(needsText({ total: 0, decisions: 0, sessions: 0 }), { headline: "Nothing needs you", split: "" });
  assert.deepEqual(needsText(undefined), { headline: "Nothing needs you", split: "" });
  const q = checkQueue();
  assert.deepEqual(needsText(q.counts), { headline: "2 need you", split: "1 decision · 1 session" }, "the check queue: UI-3 holds both, QA-2 is a decision");
});

test("bar: HANDOFF size sits beside its 25 KB bound, amber only past it", () => {
  assert.deepEqual(handoffSize(37_069), { text: "36.2 KB / 25 KB", over: true });
  assert.deepEqual(handoffSize(6144), { text: "6.0 KB / 25 KB", over: false });
  assert.equal(handoffSize(25 * 1024).over, false, "exactly at the bound is not over");
  assert.equal(handoffSize(25 * 1024 + 1).over, true);
  assert.equal(handoffSize(0).text, "0.0 KB / 25 KB");
  assert.equal(handoffSize(null), null, "no live HANDOFF, no size");
  assert.equal(handoffSize(NaN), null);
});

test("bar: source label per state, as-of in the project's offset", () => {
  const asOf = Date.UTC(2026, 11, 1, 5, 12);
  const live = { source: { state: "live", asOfMs: asOf, error: null }, hasSnapshot: false, tz: { offsetMin: 240 } };
  assert.deepEqual(sourceLabel(live, "live"), { text: "Live source", tone: "mint", asOf: "1 Dec 09:12" });
  assert.deepEqual(sourceLabel({ ...live, source: { state: "offline", asOfMs: asOf, error: null } }, "live"), { text: "Offline with last known data", tone: "amber", asOf: "1 Dec 09:12" });
  assert.deepEqual(sourceLabel({ ...live, source: { state: "failed", asOfMs: null, error: "HandoffTooLarge" } }, "live"), { text: "Refresh failed", tone: "red", asOf: "" });
  assert.deepEqual(sourceLabel({ ...live, source: { state: "none", asOfMs: null, error: null } }, "live"), { text: "No source configured", tone: "neutral", asOf: "" });
  // The snapshot source shows only when the project has one; its time comes from the snapshot, not from the HANDOFF.
  const snap = Date.UTC(2026, 11, 1, 0, 59);
  assert.deepEqual(sourceLabel({ ...live, hasSnapshot: true }, "snapshot", snap), { text: "Report snapshot", tone: "cobalt", asOf: "1 Dec 04:59" });
  assert.equal(sourceLabel(live, "snapshot", snap).text, "Live source", "no snapshot: the live source stays");
  assert.equal(sourceLabel({ ...live, hasSnapshot: true }, "live", snap).text, "Live source");
  assert.equal(sourceLabel(null, "live").text, "No source configured");
});

test("bar: snapshotAsOfMs reads the snapshot's own offset", () => {
  assert.equal(snapshotAsOfMs({ asOf: "2026-12-01T04:59+04:00" }, 240), Date.UTC(2026, 11, 1, 0, 59));
  assert.equal(snapshotAsOfMs({ asOf: "2026-12-01 04:59" }, 240), Date.UTC(2026, 11, 1, 0, 59), "a bare time takes the project's offset");
  assert.equal(snapshotAsOfMs({}, 240), null);
  assert.equal(snapshotAsOfMs(null, 240), null);
  assert.equal(snapshotAsOfMs({ asOf: "yesterday" }, 240), null);
});

test("bar: 'from <checkout>' only when the live HANDOFF is in a worktree", () => {
  const repo = (root, checkout) => ({ id: "r", root, live: checkout ? { checkout, updatedMs: 1, mtimeMs: 1, sizeBytes: 10, pinned: false } : null });
  assert.equal(fromCheckout({ repos: [repo("/r/app", "/r/app")] }), null, "the main checkout says nothing");
  assert.equal(fromCheckout({ repos: [repo("/r/app", "/r/app/")] }), null, "a trailing slash is not a worktree");
  assert.equal(fromCheckout({ repos: [repo("/r/app", "/d/app-redesign")] }), "from app-redesign");
  assert.equal(fromCheckout({ repos: [repo("/r/app", null)] }), null, "an offline repo has no live HANDOFF");
  assert.equal(fromCheckout({ repos: [] }), null);
  assert.equal(fromCheckout(HARBOR), null, "the check model reads its main checkout");
  // The freshest live HANDOFF is the one named, as in the model's own pick.
  const older = { ...repo("/r/a", "/r/a"), live: { checkout: "/r/a", updatedMs: 5, mtimeMs: 5, sizeBytes: 1, pinned: false } };
  const newer = { ...repo("/r/b", "/d/b-wt"), live: { checkout: "/d/b-wt", updatedMs: 9, mtimeMs: 9, sizeBytes: 2, pinned: false } };
  assert.equal(primaryLive({ repos: [older, newer] }).live.checkout, "/d/b-wt");
  assert.equal(fromCheckout({ repos: [older, newer] }), "from b-wt");
  assert.equal(primaryLive({ repos: [] }), null);
});

test("bar: machine state text", () => {
  assert.deepEqual(machineLabel([{ name: null, layout: "ready" }]), { text: "This Mac ready", tone: "mint" });
  assert.deepEqual(machineLabel([{ name: null, layout: "ready" }, { name: "studio", layout: "unavailable" }]), { text: "This Mac ready · studio unavailable", tone: "amber" });
  assert.deepEqual(machineLabel([{ name: "studio", layout: "loading" }]), { text: "studio loading", tone: "neutral" });
  assert.deepEqual(machineLabel([]), { text: "No machines", tone: "neutral" });
  assert.deepEqual(machineLabel(undefined), { text: "No machines", tone: "neutral" });
});

test("bar: the badge is set only when the count changes, and clears at zero", () => {
  assert.deepEqual(badgeChange(null, 3), { changed: true, text: "3", next: 3 });
  assert.deepEqual(badgeChange(3, 3), { changed: false, text: "3", next: 3 });
  assert.deepEqual(badgeChange(3, 0), { changed: true, text: null, next: 0 }, "zero clears the badge");
  assert.deepEqual(badgeChange(0, 0), { changed: false, text: null, next: 0 });
  assert.deepEqual(badgeChange(null, 0), { changed: false, text: null, next: 0 }, "nothing set yet, nothing to clear");
  assert.deepEqual(badgeChange(0, 12), { changed: true, text: "12", next: 12 });
});

// ---- SA-7 fix round 1 ---------------------------------------------------------------------------------------------

test("tree: a click on a project row only selects it; the chevron opens and closes", () => {
  const rows = wbsRows(CHECK_MODEL, {});
  const project = rowOf(rows, "harbor");
  assert.deepEqual(clickActions(project, false), { select: true, toggle: false }, "the row body selects");
  assert.deepEqual(clickActions(project, true), { select: false, toggle: true }, "the chevron toggles and leaves the selection");
  assert.deepEqual(clickActions(rowOf(rows, "harbor#UI"), false), { select: false, toggle: true }, "a group has nothing to select, so a click opens it");
  assert.deepEqual(clickActions(rowOf(rows, "harbor#UI"), true), { select: false, toggle: true });
  assert.deepEqual(clickActions(rowOf(rows, "harbor:UI-1"), false), { select: true, toggle: false });
  assert.deepEqual(clickActions(rowOf(rows, "harbor:UI-1"), true), { select: true, toggle: false }, "a task has no chevron");
});

test("tree: a cursor on a hidden row falls back to its nearest visible ancestor", () => {
  const closedGroup = wbsRows(CHECK_MODEL, { expanded: new Set(["harbor", "harbor#API", "harbor#QA"]) });
  assert.equal(rowOf(closedGroup, "harbor:UI-2"), undefined, "UI-2 is hidden: its group is closed");
  assert.equal(visibleCursor(closedGroup, CHECK_MODEL, "harbor:UI-2"), "harbor#UI");
  assert.deepEqual(keyAction(closedGroup, visibleCursor(closedGroup, CHECK_MODEL, "harbor:UI-2"), "down"), { move: "harbor#API" }, "Down leaves from the group, not from the top");
  assert.deepEqual(keyAction(closedGroup, visibleCursor(closedGroup, CHECK_MODEL, "harbor:UI-2"), "up"), { move: "harbor" });
  assert.deepEqual(keyAction(closedGroup, visibleCursor(closedGroup, CHECK_MODEL, "harbor:UI-2"), "right"), { toggle: "harbor#UI", open: true });
  // Group and project closed: the project is the nearest visible one.
  const onlyProject = wbsRows(CHECK_MODEL, { expanded: new Set() });
  assert.equal(visibleCursor(onlyProject, CHECK_MODEL, "harbor:UI-2"), "harbor");
  assert.equal(visibleCursor(onlyProject, CHECK_MODEL, "harbor#UI"), "harbor");
  // A visible cursor stays; a key the model no longer has (and no cursor) stay as they were.
  const all = wbsRows(CHECK_MODEL, {});
  assert.equal(visibleCursor(all, CHECK_MODEL, "harbor:UI-2"), "harbor:UI-2");
  assert.equal(visibleCursor(all, CHECK_MODEL, "harbor:GONE-1"), "harbor:GONE-1");
  assert.equal(visibleCursor(all, CHECK_MODEL, null), null);
});

test("tree: header tabs clear the section; only the need-you button names one", () => {
  const sel = { projectId: "harbor", taskKey: "harbor:UI-3", view: "overview", section: "decisions", source: "snapshot" };
  assert.deepEqual(tabSelection(sel, "gantt"), { ...sel, view: "gantt", section: null }, "a tab click drops the earlier section");
  assert.deepEqual(tabSelection(sel, "overview", "decisions"), { ...sel, view: "overview", section: "decisions" });
  assert.deepEqual(tabSelection(undefined, "git"), { view: "git", section: null });
});

test("tree: the rail highlights the selected task's project", () => {
  const rows = wbsRows(CHECK_MODEL, {});
  const sel = { projectId: "harbor", taskKey: "harbor:UI-3" };
  assert.equal(isSelected(rowOf(rows, "harbor"), sel, { rail: true }), true, "rail: the project tile stays lit while a task is selected");
  assert.equal(isSelected(rowOf(rows, "harbor"), sel, { rail: false }), false, "tree: the task row is the lit one");
  assert.equal(isSelected(rowOf(rows, "harbor:UI-3"), sel, { rail: false }), true);
  assert.equal(isSelected(rowOf(rows, "harbor:UI-2"), sel, { rail: false }), false);
  assert.equal(isSelected(rowOf(rows, "harbor"), { projectId: "harbor", taskKey: null }, { rail: false }), true);
  assert.equal(isSelected(rowOf(rows, "harbor"), { projectId: "other", taskKey: null }, { rail: true }), false);
  assert.equal(isSelected(rowOf(rows, "harbor#UI"), sel, { rail: false }), false, "a group is never selected");
  assert.equal(isSelected(rowOf(rows, "harbor"), undefined, { rail: true }), false);
});

test("bar: primaryLive ranks repos as the model does (byFresh)", () => {
  const repo = (id, root, updatedMs, mtimeMs) => ({ id, root, live: { checkout: root, updatedMs, mtimeMs, sizeBytes: 1, pinned: false } });
  // Same `updated:`, different mtimes: the newer file wins, not the first repo.
  const a = repo("a", "/r/a", 5, 10);
  const b = repo("b", "/r/b", 5, 20);
  assert.equal(primaryLive({ repos: [a, b] }).repo.id, "b");
  assert.equal(primaryLive({ repos: [b, a] }).repo.id, "b");
  // No `updated:` ranks last, even with a newer mtime.
  const dated = repo("dated", "/r/d", 5, 1);
  const undated = repo("undated", "/r/u", null, 99);
  assert.equal(primaryLive({ repos: [dated, undated] }).repo.id, "dated");
  assert.equal(primaryLive({ repos: [undated, dated] }).repo.id, "dated");
  // A full tie keeps registry order, like the model's sort.
  assert.equal(primaryLive({ repos: [repo("x", "/r/x", 5, 5), repo("y", "/r/y", 5, 5)] }).repo.id, "x");
  // The same comparator the model sorts with.
  assert.equal(byFresh({ live: a.live, index: 0 }, { live: b.live, index: 1 }) > 0, true, "b sorts ahead of a");
});

test("tree: a group's openNeeds counts an item naming two of its tasks once", () => {
  const two = { ...HARBOR.needs[0], key: "twice01", done: false, taskIds: ["UI-1", "UI-2"] };
  const model = { ...CHECK_MODEL, projects: [{ ...HARBOR, needs: [two] }] };
  const rows = wbsRows(model, {});
  assert.equal(rowOf(rows, "harbor#UI").openNeeds, 1, "one item, one count on the group");
  assert.equal(rowOf(rows, "harbor:UI-1").openNeeds, 1, "and one on each task it names");
  assert.equal(rowOf(rows, "harbor:UI-2").openNeeds, 1);
  assert.equal(rowOf(rows, "harbor").openNeeds, 1);
});

test("tree: Right on an open row with no child below it does nothing", () => {
  // The open UI group with its three tasks removed from the list: the row below it is another group, not its child.
  const rows = wbsRows(CHECK_MODEL, {});
  const emptyOpen = rows.filter((r) => r.key !== "harbor:UI-1" && r.key !== "harbor:UI-2" && r.key !== "harbor:UI-3");
  assert.equal(rowOf(emptyOpen, "harbor#UI").expanded, true);
  assert.equal(keyAction(emptyOpen, "harbor#UI", "right"), null, "the next row is another group, not a child");
  // Open and last on screen: nothing below at all.
  assert.equal(keyAction(emptyOpen.slice(0, 2), "harbor#UI", "right"), null);
});

test("tree: Left on a closed row moves to its parent", () => {
  const closedGroup = wbsRows(CHECK_MODEL, { expanded: new Set(["harbor", "harbor#API", "harbor#QA"]) });
  assert.deepEqual(keyAction(closedGroup, "harbor#UI", "left"), { move: "harbor" }, "a closed group goes up to its project, it does not reopen");
  const closedProject = wbsRows(CHECK_MODEL, { expanded: new Set() });
  assert.equal(keyAction(closedProject, "harbor", "left"), null, "a closed project has no parent");
});
