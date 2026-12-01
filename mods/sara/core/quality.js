// The HANDOFF front matter's `tests:` line → one entry per " · " segment. Pure: no IO, no clock.
//   "unit+DB 1,396/1,397 · e2e 844 passed, 2 flaky"    →  unit+DB 1396/1397; e2e passed 844, total unknown, flaky 2
//   "unit 102/102 · e2e 72/72 (2026-10-12)"            →  the trailing date is the line's, see testsLineDate
// Entry = { label, passed, total, flaky, note }. A segment with no figure keeps its words in `note` (label "",
// numbers null): the owner's lines are free text, so nothing is dropped and nothing becomes a number by guesswork.
//
// The line is parsed on the UI thread at every render, so it is bounded: only its first MAX_LINE characters are read
// (the cut is the bound), and what runs on them is linear. The regexes start a number only where a run of digits and
// commas begins (`(?<!\d,*)`), and the date, the separators and the trims are plain string work, not `\s*…$` patterns.

const MAX_LINE = 2000;
const CUT_NOTE = "line cut at 2,000 characters";
const DATE_AT_END = /\((\d{4}-\d{2}-\d{2})\)$/; // 12 characters, matched on the line's tail only
const DATE_LEN = 12;
const FIGURE = /(?<!\d,*)(\d[\d,]*)\s*\/\s*(\d[\d,]*)|(?<!\d,*)(\d[\d,]*)\s+passed\b/;
const FLAKY = /(?<!\d,*)(\d[\d,]*)\s+flaky\b/i;
const MAX_LABEL = 40;
const WS = /\s/;

const num = (s) => Number(String(s).replace(/,/g, ""));

// `s` without the leading and trailing characters `drop(char)` accepts.
function trimBy(s, drop) {
  let a = 0;
  let b = s.length;
  while (a < b && drop(s[a])) a++;
  while (b > a && drop(s[b - 1])) b--;
  return s.slice(a, b);
}
function trimEndBy(s, drop) {
  let b = s.length;
  while (b > 0 && drop(s[b - 1])) b--;
  return s.slice(0, b);
}

// The line without its quotes (a quoted front matter value), cut to MAX_LINE, and without the trailing date.
function prepare(line) {
  let t = typeof line === "string" ? line.trim() : "";
  if (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t[t.length - 1] === t[0]) t = t.slice(1, -1).trim();
  const cut = t.length > MAX_LINE;
  if (cut) t = t.slice(0, MAX_LINE);
  const date = DATE_AT_END.exec(t.slice(-DATE_LEN))?.[1] ?? null;
  if (date) t = trimEndBy(t.slice(0, -DATE_LEN), (ch) => WS.test(ch));
  return { text: t, cut, date };
}

// "2026-10-12" from a trailing "(2026-10-12)", else null.
export function testsLineDate(line) {
  return prepare(line).date;
}

const LABEL_END = /[:\s—–-]/;
const REST_EDGE = /[\s,;+]/;

function segment(text) {
  const m = FIGURE.exec(text);
  const label = m ? trimEndBy(text.slice(0, m.index).trim(), (ch) => LABEL_END.test(ch)) : "";
  if (!m || label.length > MAX_LABEL) return { label: "", passed: null, total: null, flaky: null, note: text };
  const flaky = FLAKY.exec(text);
  const rest = trimBy(text.slice(m.index + m[0].length).replace(FLAKY, ""), (ch) => REST_EDGE.test(ch));
  return {
    label,
    passed: num(m[1] ?? m[3]),
    total: m[2] === undefined ? null : num(m[2]),
    flaky: flaky ? num(flaky[1]) : 0,
    note: rest,
  };
}

export function parseTestsLine(line) {
  const { text, cut } = prepare(line);
  const out = text.split("·").map((s) => s.trim()).filter((s) => s !== "").map(segment);
  if (cut) out.push({ label: "", passed: null, total: null, flaky: null, note: CUT_NOTE });
  return out;
}
