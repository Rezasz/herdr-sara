import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseHandoff } from "../mods/sara/core/handoff.js";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "handoff");
const load = (name) => readFileSync(join(DIR, name), "utf8");
const D = 240;

test("handoff: heron trimmed", () => {
  const text = load("heron-trimmed.md");
  const h = parseHandoff(text, { offsetMin: D });
  assert.equal(h.unparsed, 0);
  assert.equal(h.sizeBytes, Buffer.byteLength(text, "utf8"));
  assert.equal(h.frontMatter.status, "active");
  assert.equal(h.frontMatter.updated, "2026-12-01 05:57 +04");
  assert.equal(h.frontMatter.live, "https://heron-count.example");
  assert.equal(h.frontMatter.hosting, "dokploy:heron/web");

  assert.equal(h.tables.length, 1);
  const t = h.tables[0];
  assert.deepEqual(t.preamble, {
    name: "Redesign",
    code: "RD",
    specPath: "docs/superpowers/specs/2026-11-28-redesign-design.md",
    planPath: "docs/superpowers/plans/2026-11-28-redesign.md",
    branch: "redesign",
    worktree: "~/code/heron-redesign",
  });
  assert.deepEqual(
    t.rows.map((r) => r.id),
    ["RD-1", "RD-2", "RD-3", "RD-4", "RD-5", "RD-6", "RD-7", "RD-8", "RD-18", "RD-20", "MD-1"],
  );
  const byId = Object.fromEntries(t.rows.map((r) => [r.id, r]));
  assert.equal(byId["RD-1"].started, Date.UTC(2026, 10, 28, 2, 32));
  assert.equal(byId["RD-1"].finished, Date.UTC(2026, 10, 28, 2, 48));
  assert.equal(byId["RD-1"].title, "Route groups, v2 rewrites, preview cookie, browser test harness");
  assert.equal(byId["RD-1"].status, "done");
  assert.equal(byId["RD-1"].range, false);
  assert.equal(byId["MD-1"].finished, Date.UTC(2026, 10, 30, 20, 8));
  assert.equal(byId["MD-1"].started, Date.UTC(2026, 10, 30, 19, 5));
  assert.equal(byId["RD-18"].status, "todo");
  assert.equal(byId["RD-18"].started, null);
  assert.equal(byId["RD-18"].finished, null);
  assert.equal(byId["RD-20"].status, "blocked");
  assert.equal(byId["RD-20"].started, null);
  assert.equal(byId["RD-20"].finished, null);
  const lines = text.split("\n");
  for (const r of t.rows) assert.ok(lines[r.line - 1].includes(`| ${r.id} |`), `line of ${r.id}`);

  assert.equal(h.needs.length, 4);
  assert.ok(h.needs.every((n) => n.done === false && n.answeredAt === null && n.answer === null));
  assert.equal(h.needs[0].date, "2026-12-01");
  assert.equal(h.needs[0].recommendation, "go live after you look");
  assert.equal(h.needs[1].date, "2026-11-30");
  assert.equal(h.needs[1].recommendation, "delete; pushes go only to `redesign:main`");
  assert.equal(h.needs[2].recommendation, "today — without it no SEO change can be measured");
  assert.equal(h.needs[3].recommendation, "CC BY, so other bird projects can reuse them");
  assert.ok(h.needs[0].text.startsWith("**Population monitor (PM-1) is built dark:**"));
  assert.ok(h.needs[0].text.includes("Movers board, progress map"), "continuation lines joined with one space");
  assert.ok(!h.needs[0].text.includes("\n"));
  assert.deepEqual(h.needs[0].taskIds, ["PM-1"]);
  assert.deepEqual(h.needs[0].blocks, []);
  assert.equal(h.needs[0].source.line, lines.findIndex((l) => l.includes("Population monitor")) + 1);
  const keys = h.needs.map((n) => n.key);
  assert.equal(new Set(keys).size, 4);
  for (const k of keys) assert.match(k, /^[0-9a-f]{1,8}$/);
  // djb2 of `date|first 80 chars` (hand-computed reference implementation, 32-bit)
  const n0 = h.needs[0];
  let x = 5381;
  for (const ch of `${n0.date}|${n0.text.slice(0, 80)}`) x = (Math.imul(x, 33) + ch.charCodeAt(0)) >>> 0;
  assert.equal(n0.key, x.toString(16));

  assert.equal(h.followups.length, 3);
  assert.ok(h.followups[0].text.startsWith("**Header link swap"));
  assert.ok(h.followups[0].text.includes("a busy machine; a link a keyboard user"));
  assert.ok(h.followups[2].text.startsWith("**/lookup loading panel"));
  assert.equal(new Set(h.followups.map((f) => f.id)).size, 3);
});

test("handoff: answered items", () => {
  const h = parseHandoff(load("answered.md"), { offsetMin: D });
  assert.equal(h.unparsed, 0);
  assert.equal(h.needs.length, 4);
  assert.ok(h.needs.every((n) => n.done === true));
  const [a, b, c, d] = h.needs;
  assert.equal(a.answeredAt, null);
  assert.equal(b.answeredAt, null);
  assert.equal(c.answeredAt, Date.UTC(2026, 10, 30, 16, 15));
  assert.equal(d.answeredAt, Date.UTC(2026, 10, 30, 18, 22));
  assert.ok(c.answer.startsWith("Night-sky pattern on the WHOLE site"));
  assert.ok(d.answer.startsWith("renew on new data"));
  assert.equal(c.recommendation, "the night-sky pattern");
  assert.equal(d.recommendation, "keep"); // the last "(recommend …)" clause
  // "Recommendation: …" without parentheses stops at the resolution arrow
  assert.equal(a.recommendation, "right after the DNS record and env.");
  assert.equal(b.recommendation, "`www` everywhere through one `SITE_URL` constant, and make the apex redirect permanent (308) in the host's domain settings");
  // the answer is not part of the item text, so the key survives answering
  assert.ok(!c.text.includes("ANSWERED"));
  assert.ok(c.text.endsWith("(recommend the night-sky pattern)"));
  assert.ok(!d.text.includes("renew on new data;"));
  assert.ok(a.answer.startsWith("done 2026-11-28 22:32"));
  assert.deepEqual(d.taskIds, []);
});

test("handoff: sara", () => {
  const text = load("sara.md");
  const h = parseHandoff(text, { offsetMin: D });
  assert.equal(h.unparsed, 0);
  assert.equal(h.needs.length, 0);
  assert.equal(h.followups.length, 0);
  assert.equal(h.frontMatter.status, "active");
  assert.equal(h.frontMatter.phase, "M1 · Shell + live");
  assert.equal(h.tables.length, 1);
  const t = h.tables[0];
  assert.deepEqual(t.preamble, {
    name: "Sara",
    code: "SA",
    specPath: "docs/superpowers/specs/2026-12-01-sara-design.md",
    planPath: "docs/superpowers/plans/2026-12-01-sara.md",
    branch: "main",
    worktree: "~/Developer/sara-sa-<n>",
  });
  assert.equal(t.rows.length, 28);
  assert.equal(t.rows[0].id, "SA-0");
  assert.equal(t.rows.at(-1).id, "SA-26");
  assert.ok(t.rows.some((r) => r.id === "SA-8b"));
  const sa0 = t.rows[0];
  assert.equal(sa0.started, Date.UTC(2026, 11, 1, 2, 56));
  assert.equal(sa0.finished, Date.UTC(2026, 11, 1, 3, 4));
  const sa3 = t.rows.find((r) => r.id === "SA-3");
  assert.equal(sa3.status, "active");
  assert.equal(sa3.finished, null);
  assert.equal(h.sizeBytes, Buffer.byteLength(text, "utf8"));
});

test("handoff: odd shapes", () => {
  const h = parseHandoff(load("odd-shapes.md"), { offsetMin: D });
  assert.equal(h.frontMatter.phase, "M2 · Odd shapes");
  assert.equal(h.frontMatter.tests, "unit 10/10 · e2e #12");
  assert.equal(h.frontMatter.updated, "2026-11-30 23:10 +0400");

  // needs: bold date, blocks, explicit offset, a non-checkbox bullet (unparsed), multi-line item
  assert.equal(h.needs.length, 3);
  const [n1, n2, n3] = h.needs;
  assert.equal(n1.date, "2026-11-30");
  assert.equal(n1.done, false);
  assert.deepEqual(n1.blocks, ["MD-9", "RD-25", "RD-26", "RD-27"]);
  assert.equal(n1.recommendation, "the dark one");
  assert.deepEqual(n1.taskIds, ["MD-9", "RD-25", "RD-26", "RD-27"]);
  assert.equal(n2.done, true);
  assert.equal(n2.answeredAt, Date.UTC(2026, 10, 29, 17, 5)); // +0400 in the data wins over the project offset
  assert.equal(n2.answer, "approved");
  assert.equal(n3.text, "An item with indented continuation lines (recommendation: keep them joined)");
  assert.equal(n3.recommendation, "keep them joined");

  // tables: extra column, bold cells, escaped pipe, short row, range row, 3-column table
  assert.equal(h.tables.length, 2);
  const [md, op] = h.tables;
  assert.deepEqual(md.preamble, {
    name: "Migration Dashboard",
    code: "MD",
    specPath: null,
    planPath: "docs/superpowers/plans/2026-11-30-migration-dashboard.md",
    branch: "md",
    worktree: "~/code/heron-md",
  });
  assert.deepEqual(md.rows.map((r) => r.id), ["MD-9", "MD-10", "MD-11", "MD-12a", "MD-13", "RD-25..31"]);
  const r = Object.fromEntries(md.rows.map((x) => [x.id, x]));
  assert.equal(r["MD-9"].status, "active");
  assert.equal(r["MD-9"].started, Date.UTC(2026, 10, 30, 18, 0));
  assert.equal(r["MD-9"].finished, null); // "—"
  assert.equal(r["MD-10"].title, "Escaped | pipe in title");
  assert.equal(r["MD-10"].status, "in-review"); // unknown status kept
  assert.equal(r["MD-10"].started, Date.UTC(2026, 10, 30, 18, 30));
  assert.equal(r["MD-10"].finished, Date.UTC(2026, 10, 30, 20, 10));
  assert.equal(r["MD-11"].status, "todo");
  assert.equal(r["MD-11"].started, null);
  assert.equal(r["MD-12a"].status, "blocked");
  assert.equal(r["MD-12a"].started, null);
  assert.equal(r["MD-13"].started, null); // unreadable cell
  assert.equal(r["MD-13"].finished, Date.UTC(2026, 10, 30, 21, 0));
  assert.equal(r["RD-25..31"].range, true);
  assert.equal(r["MD-9"].range, false);
  assert.deepEqual(op.preamble, {
    name: "Ops",
    code: "OP",
    specPath: "docs/specs/ops.md",
    planPath: null,
    branch: null,
    worktree: null,
  });
  assert.deepEqual(op.rows.map((x) => [x.id, x.title, x.status]), [
    ["OP-1", "Only three columns", "done"],
    ["OP-2", "", "review"],
  ]);

  // followups: continuation joined
  assert.deepEqual(h.followups.map((f) => f.text), ["First follow-up continued here", "Second follow-up"]);

  // nothing silently dropped: 10 body rows in the file = 8 parsed + the "TBD" row + the foreign table's row;
  // plus the foreign table's header, the unreadable MD-13 time cell, the bullet and the stray follow-up line
  const bodyRows = load("odd-shapes.md").split("\n").filter((l) => /^\| (?!ID |Name |:?-)/.test(l)).length;
  assert.equal(bodyRows, 10);
  assert.equal(md.rows.length + op.rows.length, 8);
  assert.equal(h.unparsed, 6);
});

test("handoff: unknown status kept", () => {
  const text = [
    "## Tasks",
    "",
    "Thing (code TH)",
    "",
    "| ID | Task | Status | Started | Finished |",
    "|---|---|---|---|---|",
    "| TH-1 | One | Done | 2026-12-01 10:00 | 2026-12-01 11:00 |",
    "| TH-2 | Two | waiting on owner | | |",
    "| TH-3 | Three | 🚧 wip | - | - |",
    "",
  ].join("\n");
  const h = parseHandoff(text, { offsetMin: D });
  assert.equal(h.unparsed, 0);
  assert.deepEqual(h.tables[0].rows.map((r) => r.status), ["done", "waiting on owner", "🚧 wip"]);
  assert.equal(h.tables[0].rows[0].started, Date.UTC(2026, 11, 1, 6, 0));
});

test("handoff: empty and malformed input never throws", () => {
  for (const t of ["", "\n\n", "no headings at all", "---\nnever closed", "## Needs you\n- [ ] \n- [x]"]) {
    const h = parseHandoff(t, { offsetMin: D });
    assert.ok(Array.isArray(h.needs) && Array.isArray(h.tables) && Array.isArray(h.followups), JSON.stringify(t));
    assert.equal(typeof h.unparsed, "number");
  }
  assert.deepEqual(parseHandoff("", { offsetMin: 0 }).frontMatter, {});
});

test("handoff: fenced code is ignored and CRLF is read", () => {
  const text = [
    "## Tasks",
    "```",
    "| ID | Task | Status |",
    "| XX-1 | Fenced | done |",
    "```",
    "",
    "| ID | Task | Status |",
    "|---|---|---|",
    "| YY-1 | Real | done |",
  ].join("\r\n");
  const h = parseHandoff(text, { offsetMin: D });
  assert.deepEqual(h.tables.map((t) => t.rows.map((r) => r.id)), [["YY-1"]]);
  assert.equal(h.unparsed, 0);
});

// SA-18 answers an open item by editing only its checkbox line: [ ] -> [x] and an ANSWERED clause appended.
function answerInline(text, line) {
  const lines = text.split("\n");
  lines[line - 1] = lines[line - 1].replace("[ ]", "[x]") + " → ANSWERED 2026-12-01 09:00: yes";
  return lines.join("\n");
}

test("handoff: inline answer keeps a multi-line item's text", () => {
  const cases = [
    ["odd-shapes.md", 19],
    ["heron-trimmed.md", 15],
    ["heron-trimmed.md", 26],
  ];
  for (const [name, line] of cases) {
    const src = load(name);
    const before = parseHandoff(src, { offsetMin: D }).needs.find((n) => n.source.line === line);
    assert.ok(before && !before.done, `${name}:${line} is an open item`);
    const after = parseHandoff(answerInline(src, line), { offsetMin: D }).needs.find((n) => n.source.line === line);
    const label = `${name}:${line}`;
    assert.equal(after.key, before.key, label);
    assert.equal(after.text, before.text, label);
    assert.equal(after.recommendation, before.recommendation, label);
    assert.equal(after.done, true, label);
    assert.equal(after.answer, "yes", label);
    assert.equal(after.answeredAt, Date.UTC(2026, 11, 1, 5, 0), label);
  }
  const fw = parseHandoff(answerInline(load("heron-trimmed.md"), 26), { offsetMin: D }).needs.find((n) => n.source.line === 26);
  assert.equal(fw.recommendation, "CC BY, so other bird projects can reuse them");
});

test("handoff: an unticked item that already carries its ANSWERED clause is answered (SA-29)", () => {
  const text = [
    "## Needs you",
    "",
    "- [ ] 2026-11-30 · Keep fuzzy ranking? (recommendation: yes) → ANSWERED 2026-12-01 09:00: yes",
    "- [ ] 2026-11-30 · Rename the sync task? (recommendation: no)",
    "  → decided in chat",
    "",
  ].join("\n");
  const [a, b] = parseHandoff(text, { offsetMin: D }).needs;
  assert.deepEqual([a.done, a.answer, a.answeredAt], [true, "yes", Date.UTC(2026, 11, 1, 5, 0)], "the box was left unticked, but the answer is on record");
  assert.equal(a.text, "Keep fuzzy ranking? (recommendation: yes)");
  // an arrow line under an open item is its wrapped text, not an answer: the item stays open
  assert.deepEqual([b.done, b.answer], [false, null]);
});

test("handoff: an explicit offset in the data wins over the project offset", () => {
  const text = [
    "## Needs you",
    "",
    "- [x] 2026-11-30 · Item → ANSWERED 2026-11-30 10:00 +00:00: ok",
    "",
    "## Tasks",
    "",
    "| ID | Task | Status | Started | Finished |",
    "|---|---|---|---|---|",
    "| ZZ-1 | One | done | 2026-11-30 10:00 +00:00 | 2026-11-30 11:30 -05:00 |",
    "",
  ].join("\n");
  const h = parseHandoff(text, { offsetMin: D });
  assert.equal(h.unparsed, 0);
  assert.equal(h.needs[0].answeredAt, Date.UTC(2026, 10, 30, 10, 0));
  assert.equal(h.tables[0].rows[0].started, Date.UTC(2026, 10, 30, 10, 0));
  assert.equal(h.tables[0].rows[0].finished, Date.UTC(2026, 10, 30, 16, 30));
});

test("handoff: task tables are read only under a Tasks heading", () => {
  const table = ["| ID | Task | Status | Started | Finished |", "|---|---|---|---|---|", "| RD-3 | Again | done | 2026-11-28 07:02 | 2026-11-28 07:31 |"];
  const text = ["## Tasks", "", "Redesign (code RD)", "", ...table, "", "## Done", "", ...table, "", "## In flight", ...table, ""].join("\n");
  const h = parseHandoff(text, { offsetMin: D });
  assert.equal(h.tables.length, 1);
  assert.deepEqual(h.tables[0].rows.map((r) => r.id), ["RD-3"]);
  assert.equal(h.unparsed, 0); // "other" sections are not counted
  // under Needs you the same table is a foreign table: its lines are counted, as for any non-task table there
  const n = parseHandoff(["## Needs you", "", ...table, ""].join("\n"), { offsetMin: D });
  assert.equal(n.tables.length, 0);
  assert.equal(n.unparsed, 2);
});

test("handoff: an arrow line inside an open item is text", () => {
  const text = [
    "## Needs you",
    "",
    "- [ ] 2026-11-28 · Merge to main",
    "  → `main` and push (deploys) (recommend after DNS)",
    "- [x] 2026-11-28 · Closed item",
    "  → done 2026-11-28 22:32 (pushed)",
    "",
  ].join("\n");
  const [open, closed] = parseHandoff(text, { offsetMin: D }).needs;
  assert.equal(open.text, "Merge to main → `main` and push (deploys) (recommend after DNS)");
  assert.equal(open.recommendation, "after DNS");
  assert.equal(open.answer, null);
  assert.equal(open.done, false);
  assert.equal(closed.text, "Closed item");
  assert.equal(closed.answer, "done 2026-11-28 22:32 (pushed)");
});

test("handoff: a stray star bullet in Needs is counted, italic placeholders are not", () => {
  const text = ["## Needs you", "", "* Approve *now*", "_(Nothing open)_", "*(Nothing else)*", "", "## Follow-ups", "", "_(Nothing yet)_", ""].join("\n");
  const h = parseHandoff(text, { offsetMin: D });
  assert.equal(h.needs.length, 0);
  assert.equal(h.unparsed, 1);
});
