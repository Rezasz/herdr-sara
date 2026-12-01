// SA-18: the HANDOFF write-back. tickItem (core/writeback.js) is pure and runs on the trimmed Heron fixture; the guarded
// write runs through deliverAnswer (adapters/answer.js) on temp copies with a real store, and once end to end through
// the workspace on a real git repo. Nothing here reads the owner's files: every HANDOFF.md is a temp copy of a fixture.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeNodeHost } from "./helpers/host.mjs";
import { makeRepo, tempDir } from "./helpers/git-fixture.mjs";
import { parseHandoff } from "../mods/sara/core/handoff.js";
import { buildQueue } from "../mods/sara/core/needs.js";
import { ItemChanged, tickItem } from "../mods/sara/core/writeback.js";
import { answerTarget, deliverAnswer } from "../mods/sara/adapters/answer.js";
import { createStore } from "../mods/sara/adapters/store.js";
import { recordDecision } from "../mods/sara/core/store-schema.js";
import { getWorkspace, resetWorkspace } from "../mods/sara/adapters/workspace.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURE = readFileSync(join(HERE, "fixtures/handoff/heron-trimmed.md"), "utf8");
const OFF = 240; // +04:00
const T = Date.UTC(2026, 11, 1, 6, 15, 30); // 2026-12-01 10:15:30 at +04:00
const LABEL = "/demo/HANDOFF.md";

const needAt = (text, line, file = LABEL) => parseHandoff(text, { offsetMin: OFF, file }).needs.find((n) => n.source.line === line);

// The 1-based numbers of the lines that differ; the two texts must have the same number of lines.
function changedLines(a, b, sep = "\n") {
  const x = a.split(sep);
  const y = b.split(sep);
  assert.equal(y.length, x.length, "no line was added or removed");
  return x.map((l, i) => (l === y[i] ? null : i + 1)).filter((n) => n !== null);
}

const overlayOf = (host, id = "demo") => {
  const p = join(host.appHome(), `sara/projects/${id}.json`);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
};

// A temp HANDOFF.md, the project the model would build for it, its queue, and the live view deliverAnswer consults.
function handoffCase(text = FIXTURE) {
  const dir = tempDir("sara-wb-");
  const file = join(dir, "HANDOFF.md");
  writeFileSync(file, text);
  const host = makeNodeHost({ now: () => T, home: tempDir("sara-home-") });
  const needs = parseHandoff(text, { offsetMin: OFF, file }).needs;
  const project = {
    id: "demo", name: "Demo", tz: { name: "UTC+04:00", offsetMin: OFF },
    repos: [{ id: "app", root: dir, machine: null, label: "app", live: { checkout: dir, path: file } }], tasks: [], needs,
  };
  const queue = buildQueue({ projects: [project], sessions: [], overlays: {}, now: T });
  const item = needs.find((n) => n.source.line === 19);
  const row = queue.rows.find((r) => r.items.some((x) => x.item.key === item?.key));
  const live = { store: createStore(host), sessions: () => [], bindings: () => [], projects: () => [project], queue: () => queue, refresh: () => Promise.resolve() };
  return { dir, file, host, project, item, row, live };
}

test("writeback: only that item changes", () => {
  const item = needAt(FIXTURE, 19);
  assert.ok(item && !item.done, "the fixture's four-line item opens on line 19");
  let out;
  assert.doesNotThrow(() => (out = tickItem(FIXTURE, item, "delete it", T, OFF)));
  assert.deepEqual(changedLines(FIXTURE, out.text), [19], "exactly one line differs: the item's checkbox line");
  const before = FIXTURE.split("\n")[18];
  const after = `${before.replace(/^- \[ \]/, "- [x]").trimEnd()} → ANSWERED 2026-12-01 10:15: delete it`;
  assert.deepEqual(out.diff, { line: 19, before, after });
  assert.equal(out.text.split("\n")[18], after);

  // Read again, the item is answered and keeps its key and text; every other item is as it was.
  const was = parseHandoff(FIXTURE, { offsetMin: OFF, file: LABEL }).needs;
  const now = parseHandoff(out.text, { offsetMin: OFF, file: LABEL }).needs;
  const ticked = now.find((n) => n.source.line === 19);
  assert.equal(ticked.done, true);
  assert.equal(ticked.key, item.key);
  assert.equal(ticked.text, item.text);
  assert.equal(ticked.answer, "delete it");
  assert.equal(ticked.answeredAt, Date.UTC(2026, 11, 1, 6, 15));
  const others = (list) => list.filter((n) => n.source.line !== 19).map((n) => [n.key, n.done, n.source.line, n.text]);
  assert.deepEqual(others(now), others(was));

  // The first item (four lines) and the last (two lines) behave the same.
  for (const line of [15, 26]) {
    let r;
    assert.doesNotThrow(() => (r = tickItem(FIXTURE, needAt(FIXTURE, line), "ok", T, OFF)));
    assert.deepEqual(changedLines(FIXTURE, r.text), [line], `item on line ${line}`);
  }

  // A two-line answer is written on the item's own line, and a CRLF file keeps its CRLF line ends.
  const crlf = FIXTURE.replace(/\n/g, "\r\n");
  let r;
  assert.doesNotThrow(() => (r = tickItem(crlf, needAt(crlf, 19), "delete it\nand prune the worktree", T, OFF)));
  assert.deepEqual(changedLines(crlf, r.text, "\r\n"), [19]);
  assert.ok(r.text.split("\r\n")[18].endsWith("→ ANSWERED 2026-12-01 10:15: delete it and prune the worktree"));
  assert.doesNotMatch(r.text, /[^\r]\n/, "no bare LF was introduced");
});

test("writeback: item changed refuses", () => {
  const item = needAt(FIXTURE, 19);
  assert.ok(item);
  const refuses = (text, why) =>
    assert.throws(() => tickItem(text, item, "delete it", T, OFF), (e) => e instanceof ItemChanged && e.name === "ItemChanged", why);
  refuses(FIXTURE.replace("**Stray remote branch", "**Stray branch"), "its first line was reworded");
  refuses(FIXTURE.replace("blocked by the permission check", "blocked by the permission hook"), "a later line changed, past the 80 characters its key covers");
  refuses(FIXTURE.replace("- [ ] 2026-11-30 · **Stray", "- [x] 2026-11-30 · **Stray"), "it was ticked by hand");
  refuses(FIXTURE.split("\n").filter((_, i) => i < 18 || i > 21).join("\n"), "it was removed");
  const lines = FIXTURE.split("\n");
  refuses([...lines.slice(0, 22), ...lines.slice(18, 22), ...lines.slice(22)].join("\n"), "it appears twice: Sara cannot tell which one");
  let answered = null;
  assert.doesNotThrow(() => (answered = tickItem(FIXTURE, item, "keep it", T, OFF).text));
  refuses(answered, "someone answered it first");

  // The error says where, never what: no HANDOFF text in its message.
  let err = null;
  try {
    tickItem(FIXTURE.replace("**Stray remote branch", "**Stray branch"), item, "x", T, OFF);
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof ItemChanged);
  assert.doesNotMatch(err.message, /Stray|redesign|origin|permission/);

  // An item that only moved (a line inserted above it) is the same item: its own line, and only that one, changes.
  const moved = FIXTURE.replace("## Needs you\n", "## Needs you\n\n");
  let r;
  assert.doesNotThrow(() => (r = tickItem(moved, item, "delete it", T, OFF)));
  assert.equal(r.diff.line, 20);
  assert.deepEqual(changedLines(moved, r.text), [20]);

  // An empty answer is never written.
  assert.throws(() => tickItem(FIXTURE, item, " \n\t ", T, OFF), /empty/);
});

test("writeback: guarded write stale refuses", async () => {
  const c = handoffCase();
  assert.ok(c.row, "the queue holds the item");
  const target = answerTarget(c.row, { sessions: [], bindings: [], itemKey: c.item.key });
  assert.equal(target?.kind, "handoff", "no session: the answer goes to the HANDOFF the item came from");
  assert.equal(target.file, c.file);

  // The dialog read the file and showed its one-line preview, then Claude edited another line before Write.
  const read = readFileSync(c.file, "utf8");
  const edited = read.replace("## Follow-ups", "## Follow-ups (edited)");
  writeFileSync(c.file, edited);
  const r = await deliverAnswer(c.host, { row: c.row, target: { ...target, read, ms: T }, answer: "delete it", live: c.live });
  assert.equal(r.via, "handoff");
  assert.equal(r.ok, false);
  assert.match(r.reason, /changed/);
  assert.equal(readFileSync(c.file, "utf8"), edited, "Claude's edit stands: nothing was written over it");
  let ov = overlayOf(c.host);
  assert.equal(ov?.decisions?.length, 1, "the decision was recorded first");
  assert.equal(ov.decisions[0].delivery, "refused");

  // A change between Sara's re-read and its write: the compare-and-swap refuses too.
  const racing = edited.replace("## Tasks", "## Tasks (racing)");
  writeFileSync(c.file, racing);
  const racer = { ...c.host, readTextFile: async (p, o) => (p === c.file ? edited : c.host.readTextFile(p, o)) };
  const r2 = await deliverAnswer(racer, { row: c.row, target: { ...target, read: edited, ms: T }, answer: "delete it", live: c.live });
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /not written/);
  assert.equal(readFileSync(c.file, "utf8"), racing, "the racing edit stands");

  // With nothing changed since the preview, the same call writes exactly that item.
  const r3 = await deliverAnswer(c.host, { row: c.row, target: { ...target, read: racing, ms: T }, answer: "delete it", live: c.live });
  assert.equal(r3.ok, true, r3.reason);
  assert.deepEqual(changedLines(racing, readFileSync(c.file, "utf8")), [19]);
  ov = overlayOf(c.host);
  assert.deepEqual(ov.decisions.map((d) => d.delivery), ["refused", "refused", "written"]);
  // the store names the item by key and place, never by its text
  assert.deepEqual(ov.decisions[2].items, [{ key: c.item.key, file: c.file, line: 19 }]);
  assert.doesNotMatch(readFileSync(join(c.host.appHome(), "sara/projects/demo.json"), "utf8"), /Stray|redesign/);
});

test("writeback: an answer from the live queue reaches the HANDOFF.md it came from", async () => {
  resetWorkspace();
  const home = tempDir("sara-home-");
  const appHome = tempDir("sara-apphome-");
  const dir = join(home, "Projects", "Demo");
  makeRepo(dir, { files: { "HANDOFF.md": FIXTURE } });
  const file = join(dir, "HANDOFF.md");
  const host = makeNodeHost({ home, appHome, now: () => T });
  await createStore(host).updateRegistry(() => ({
    schema: 1,
    projects: [{ id: "demo", name: "Demo", tz: { name: "UTC+04:00", offsetMin: OFF }, workspaceFolder: null, repos: [{ id: "app", root: "~/Projects/Demo", machine: null, label: "app" }], sources: { handoff: true, snapshot: null }, sensitive: [] }],
  }));
  try {
    const ws = getWorkspace(host);
    await ws.refresh();
    const row = ws.queue().rows.find((r) => r.items.some((x) => x.item.source?.line === 19));
    assert.ok(row, "the queue holds the item");
    const item = row.items.find((x) => x.item.source.line === 19).item;
    assert.equal(item.source.file, file);
    const target = answerTarget(row, { sessions: ws.sessions(), bindings: ws.bindings(), itemKey: item.key });
    assert.equal(target?.kind, "handoff");
    const read = await host.readTextFile(file);
    const r = await deliverAnswer(host, { row, target: { ...target, read, ms: T }, answer: "delete it" });
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(changedLines(FIXTURE, readFileSync(file, "utf8")), [19]);
    await ws.refresh("demo");
    assert.ok(!ws.queue().rows.some((x) => x.items.some((y) => y.item.key === item.key)), "the answered item left the queue");
    assert.equal(overlayOf(host).decisions.at(-1).delivery, "written");
  } finally {
    resetWorkspace();
  }
});

// The session path leaves the file alone: its agent ticks the line later, or never. Sara's own record takes the item off
// the queue at the rebuild the answer starts. answer.test.mjs covers the send gate; this records what deliverAnswer
// records around it, through the workspace's store, and rebuilds the way refreshSoon does.
test("writeback: an answer typed into a session takes its item off the queue and leaves the line as it was (SA-29)", async () => {
  resetWorkspace();
  const home = tempDir("sara-home-");
  const appHome = tempDir("sara-apphome-");
  const dir = join(home, "Projects", "Demo");
  makeRepo(dir, { files: { "HANDOFF.md": FIXTURE } });
  const file = join(dir, "HANDOFF.md");
  const host = makeNodeHost({ home, appHome, now: () => T });
  await createStore(host).updateRegistry(() => ({
    schema: 1,
    projects: [{ id: "demo", name: "Demo", tz: { name: "UTC+04:00", offsetMin: OFF }, workspaceFolder: null, repos: [{ id: "app", root: "~/Projects/Demo", machine: null, label: "app" }], sources: { handoff: true, snapshot: null }, sensitive: [] }],
  }));
  try {
    const ws = getWorkspace(host);
    await ws.refresh();
    const before = ws.queue();
    const row = before.rows.find((r) => r.items.some((x) => x.item.source?.line === 19));
    assert.ok(row, "the queue holds the item");
    const item = row.items.find((x) => x.item.source.line === 19).item;
    const has = () => ws.queue().rows.some((r) => r.items.some((x) => x.item.key === item.key));
    const decision = {
      id: "d-1", ms: T, author: "owner", outcome: "answered", rowKey: row.key, projectId: "demo", taskKey: row.taskKey ?? null,
      items: [{ key: item.key, file, line: 19 }], sessions: [{ address: "t9", sessionId: "s-1", since: T - 60_000 }],
      answer: "delete it", quick: false, via: "session", target: { address: "t9", bindingId: "b-1" }, delivery: "pending",
    };
    await ws.store.update("demo", (ov) => recordDecision(ov, decision));
    await ws.refresh("demo");
    assert.ok(has(), "a pending delivery may never have left Sara: the item stays open");
    await ws.store.update("demo", (ov) => recordDecision(ov, { ...decision, delivery: "sent", reason: null, deliveredMs: T + 1_000 }));
    await ws.refresh("demo");
    assert.ok(!has(), "the answered item left the queue");
    const alone = row.items.length === 1 && row.sessions.length === 0;
    assert.equal(ws.queue().counts.total, before.counts.total - (alone ? 1 : 0), "the Needs-you count follows");
    assert.equal(readFileSync(file, "utf8"), FIXTURE, "nothing was written to the HANDOFF");
    const need = ws.model.projects[0].needs.find((n) => n.key === item.key);
    assert.deepEqual([need.done, need.answeredAt, need.answer], [true, T + 1_000, "delete it"]);
  } finally {
    resetWorkspace();
  }
});
