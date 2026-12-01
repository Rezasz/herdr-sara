// core/quality.js is pure: the HANDOFF front matter's `tests:` line → one entry per " · " segment.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTestsLine, testsLineDate } from "../mods/sara/core/quality.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
// Captured from the trimmed Heron HANDOFF, not typed here.
const fixtureLine = (file) => /^tests: (.*)$/m.exec(readFileSync(join(ROOT, "test/fixtures/handoff", file), "utf8"))[1];

test("quality: heron tests line", () => {
  const got = parseTestsLine("unit+DB 1,396/1,397 · e2e 844 passed, 2 flaky");
  assert.equal(got.length, 2);
  assert.deepEqual(got[0], { label: "unit+DB", passed: 1396, total: 1397, flaky: 0, note: "" });
  // No total is stated for e2e: null, never a guess.
  assert.deepEqual(got[1], { label: "e2e", passed: 844, total: null, flaky: 2, note: "" });
});

test("quality: unparseable kept as text", () => {
  // A segment with no figure keeps its words in `note`; it never vanishes and never becomes a number.
  assert.deepEqual(parseTestsLine("budgets pass incl. /trends"), [
    { label: "", passed: null, total: null, flaky: null, note: "budgets pass incl. /trends" },
  ]);
  const odd = parseTestsLine("unit 10/10 · e2e #12");
  assert.equal(odd.length, 2);
  assert.equal(odd[0].total, 10);
  assert.deepEqual(odd[1], { label: "", passed: null, total: null, flaky: null, note: "e2e #12" });
  assert.deepEqual(parseTestsLine(""), []);
  assert.deepEqual(parseTestsLine(undefined), []);
  assert.deepEqual(parseTestsLine(null), []);
  assert.deepEqual(parseTestsLine(42), []);
});

test("quality: owner front matter line", () => {
  const got = parseTestsLine("unit 102/102 · e2e 72/72 (2026-10-12)");
  assert.deepEqual(
    got.map((e) => [e.label, e.passed, e.total, e.note]),
    [["unit", 102, 102, ""], ["e2e", 72, 72, ""]],
  );
  // The trailing date belongs to the line, not to the last segment.
  assert.equal(testsLineDate("unit 102/102 · e2e 72/72 (2026-10-12)"), "2026-10-12");
  assert.equal(testsLineDate("unit 1/1"), null);
  assert.equal(testsLineDate(undefined), null);
});

test("quality: fixture line keeps every segment", () => {
  const line = fixtureLine("heron-trimmed.md");
  const got = parseTestsLine(line);
  assert.deepEqual(got.map((e) => e.label), ["unit+DB", "e2e gate", "review fixes", ""]);
  assert.deepEqual([got[0].passed, got[0].total, got[0].note], [1412, 1413, "(1 skipped)"]);
  // "860 passed" is the first figure; "64/64" and the flaky detail stay readable in the note.
  assert.deepEqual([got[1].passed, got[1].total, got[1].flaky], [860, null, 1]);
  assert.match(got[1].note, /64\/64/);
  assert.match(got[1].note, /chart-stage:212/);
  assert.deepEqual([got[2].passed, got[2].total, got[2].note], [88, 88, "on the 4 touched specs"]);
  assert.equal(got[3].passed, null);
  assert.match(got[3].note, /^budgets pass incl\. \/trends$/, "the trailing date is not part of the last segment");
  assert.equal(testsLineDate(line), "2026-12-01");
});

test("quality: quoted line and stray separators", () => {
  assert.equal(parseTestsLine('"unit 3/4"').length, 1);
  assert.equal(parseTestsLine('"unit 3/4"')[0].total, 4);
  // empty segments (a doubled or trailing separator) are dropped, not shown as blanks
  assert.deepEqual(parseTestsLine("unit 3/4 · · ").map((e) => e.label), ["unit"]);
});

// B1: a front matter line is the owner's free text, and it is parsed on the UI thread at every render. Each shape that
// made one regex backtrack (a run of digits, a run of spaces, "1,2 / 3 " repeated) runs 1 MiB in a child process so a
// stall is a timeout here, not a hung suite; the parse itself must stay under 50 ms.
function parseInChild(lineSrc) {
  const url = new URL("../mods/sara/core/quality.js", import.meta.url).href;
  const src = `const { parseTestsLine, testsLineDate } = await import(${JSON.stringify(url)});
const line = ${lineSrc};
const t0 = performance.now();
const entries = parseTestsLine(line);
const date = testsLineDate(line);
console.log(JSON.stringify({ ms: performance.now() - t0, length: line.length, entries, date }));`;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], { encoding: "utf8", timeout: 10_000, env });
  assert.notEqual(r.error?.code, "ETIMEDOUT", `${lineSrc} gave no result in 10 s`);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

const CUT = "line cut at 2,000 characters";

test("quality: a 1 MiB line parses fast", () => {
  for (const src of [
    '"1".repeat(1 << 20)',
    '" ".repeat(1 << 20)',
    '"unit " + " ".repeat(1 << 20) + "1/2"',
    '"1,2 / 3 ".repeat((1 << 20) / 8)',
    '"1,".repeat(1 << 19)',
    '"x · ".repeat(1 << 18)',
  ]) {
    const got = parseInChild(src);
    assert.ok(got.length >= 1 << 20, `${src}: the line is 1 MiB`);
    assert.ok(got.ms < 50, `${src}: parsed in ${got.ms.toFixed(1)} ms, bound 50 ms`);
    // a line of nothing but spaces has nothing to cut: it trims to no entries
    if (!/^" "\.repeat/.test(src)) assert.equal(got.entries.at(-1).note, CUT, `${src}: the cut is shown`);
    else assert.deepEqual(got.entries, [], `${src}: nothing to show`);
  }
});

test("quality: a line is cut at 2,000 characters and says so", () => {
  const line = (n) => `unit 5/5 · ${"x".repeat(n - "unit 5/5 · ".length)}`;
  const exact = parseTestsLine(line(2000));
  assert.equal(exact.length, 2);
  assert.notEqual(exact.at(-1).note, CUT, "2,000 characters is not cut");
  const over = parseTestsLine(line(2001));
  assert.equal(over.length, 3);
  assert.deepEqual(over.at(-1), { label: "", passed: null, total: null, flaky: null, note: CUT });
  assert.equal(over[0].passed, 5, "what comes before the cut still parses");
  // a quoted long line is cut after its quotes come off; a short line is never marked
  assert.equal(parseTestsLine(`"${line(2001)}"`).at(-1).note, CUT);
  assert.equal(parseTestsLine("unit 5/5").some((e) => e.note === CUT), false);
  // the date sits at the end, which a cut line has lost
  assert.equal(testsLineDate(`${line(2001)} (2026-10-12)`), null);
  assert.equal(testsLineDate("unit 5/5 (2026-10-12)"), "2026-10-12");
});
