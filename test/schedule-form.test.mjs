import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildGraph } from "../mods/sara/core/deps.js";
import { emptyOverlay } from "../mods/sara/core/store-schema.js";
import { MAX_DEPS, applySchedule, parseDeps, scheduleDefaults, validateSchedule } from "../mods/sara/core/schedule-form.js";

const HERON = 240;
const heron = (d, h = 0, m = 0) => Date.UTC(2026, 11, d, h - 4, m); // December 2026, UTC+04:00
const opts = { offsetMin: HERON };
// A-1 → A-2 → A-3 (an edge is [from, to]: from finishes before to starts); B-1 stands alone.
const graph = buildGraph([["A-1", "A-2"], ["A-2", "A-3"]]);
const known = new Set(["A-1", "A-2", "A-3", "A-4", "B-1"]);

test("schedule: finish before start", () => {
  const bad = validateSchedule({ plannedStart: "2026-12-05 10:00", plannedFinish: "2026-12-05 09:00" }, graph, "A-4", opts);
  assert.equal(bad.ok, false);
  assert.match(bad.errors.join("|"), /finish is before/i);

  // equal is fine; one date alone is fine; blank is fine
  assert.equal(validateSchedule({ plannedStart: "2026-12-05 10:00", plannedFinish: "2026-12-05 10:00" }, graph, "A-4", opts).ok, true);
  assert.equal(validateSchedule({ plannedFinish: "2026-12-05" }, graph, "A-4", opts).ok, true);
  assert.equal(validateSchedule({ plannedStart: "  ", plannedFinish: "" }, graph, "A-4", opts).ok, true);

  // dates parse in the project's offset: 10:00 at +04:00 is 06:00Z, so an explicit 08:00 +00:00 finish is later even though
  // its wall clock reads earlier; an explicit offset wins over the project's
  assert.equal(validateSchedule({ plannedStart: "2026-12-05 10:00", plannedFinish: "2026-12-05 08:00 +00:00" }, graph, "A-4", opts).ok, true);
  assert.equal(validateSchedule({ plannedStart: "2026-12-05 10:00", plannedFinish: "2026-12-05 05:00 +00:00" }, graph, "A-4", opts).ok, false);

  // unreadable dates name their field; 30 Feb, month 13 and years that Date.UTC would fold into the 1900s are refused
  for (const text of ["next week", "2026-02-30", "2026-13-01", "0026-12-01", "05/12/2026", "2026-12-05 25:00"]) {
    const r = validateSchedule({ earliestStart: text }, graph, "A-4", opts);
    assert.equal(r.ok, false, text);
    assert.match(r.errors[0], /earliest start/i, text);
  }
  assert.equal(validateSchedule({ plannedStart: {} }, graph, "A-4", opts).ok, false, "an object is not a date");
  assert.equal(validateSchedule({ plannedStart: heron(5, 10), plannedFinish: heron(5, 9) }, graph, "A-4", opts).ok, false, "UTC ms are accepted and ordered too");
});

test("schedule: cycle rejected", () => {
  // A-3 already comes after A-1 and A-2, so naming A-3 as a dependency of A-1 closes a loop
  const loop = validateSchedule({ deps: ["A-3"] }, graph, "A-1", { ...opts, known });
  assert.equal(loop.ok, false);
  assert.match(loop.errors.join("|"), /loop|cycle/i);
  assert.equal(validateSchedule({ deps: ["A-2"] }, graph, "A-1", { ...opts, known }).ok, false, "a direct back edge");

  const self = validateSchedule({ deps: ["A-4"] }, graph, "A-4", { ...opts, known });
  assert.equal(self.ok, false);
  assert.match(self.errors.join("|"), /itself/i);

  // the task's present dependencies do not count against it: A-3 may keep A-2, and take A-1 or B-1 besides
  assert.equal(validateSchedule({ deps: ["A-2", "A-1", "B-1"] }, graph, "A-3", { ...opts, known }).ok, true);
  // a text field is read like a list: commas and blanks separate, repeats count once
  assert.equal(validateSchedule({ deps: "A-1, B-1  A-1" }, graph, "A-4", { ...opts, known }).ok, true);
  assert.equal(validateSchedule({ deps: "B-1, A-3" }, graph, "A-1", { ...opts, known }).ok, false);
  // an empty list is a valid way to say "none"
  assert.equal(validateSchedule({ deps: [] }, graph, "A-3", { ...opts, known }).ok, true);

  // an id that is no task of this project is named
  const unknown = validateSchedule({ deps: ["Z-9"] }, graph, "A-4", { ...opts, known });
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors[0], /Z-9/);

  // the list is bounded: one past the cap is refused without checking each id
  const many = Array.from({ length: MAX_DEPS + 1 }, (_, i) => `X-${i + 1}`);
  const over = validateSchedule({ deps: many }, graph, "A-4", opts);
  assert.equal(over.ok, false);
  assert.match(over.errors[0], new RegExp(`${MAX_DEPS}`));
  assert.deepEqual(parseDeps("A-1,A-2;A-3\nA-1").ids, ["A-1", "A-2", "A-3"]);
});

test("schedule: earliest start only", () => {
  const form = { earliestStart: "2026-12-08", plannedStart: "", plannedFinish: "" };
  assert.deepEqual(validateSchedule(form, graph, "A-4", opts), { ok: true, errors: [] });
  const ov = applySchedule(emptyOverlay("p"), "A-4", form, opts);
  assert.deepEqual(ov.constraints, [{ taskId: "A-4", earliestStart: heron(8) }], "8 Dec 00:00 at +04:00, as UTC ms");
  assert.deepEqual(ov.planned, {}, "no planned entry is made for blank dates");
  assert.deepEqual(ov.dependencies, [], "deps left out of the form leave the store's dependencies alone");
  // the form's own prefill reads back the same text
  assert.equal(scheduleDefaults({ earliestStart: heron(8) }, HERON).earliestStart, "2026-12-08 00:00");
  assert.equal(validateSchedule({ earliestStart: "2026-12-08 00:00" }, graph, "A-4", opts).ok, true);
});

test("schedule: applies to overlay", () => {
  const before = emptyOverlay("p");
  before.constraints = [
    { taskId: "A-4", earliestStart: 1 },
    { taskId: "B-1", earliestStart: heron(3) },
    { task: "A-4", earliestStart: "2026-12-02" }, // the other spelling of the key: also this task's
  ];
  before.dependencies = [{ taskId: "A-4", deps: ["A-1"] }, { taskId: "B-1", deps: ["A-2"] }];
  before.planned = { "A-4": { start: 5, finish: 6 }, "B-1": { start: heron(2), finish: heron(3) } };
  before.milestones = [{ ms: heron(9), label: "Release", kind: "milestone" }];
  before.vendorNote = { keep: true }; // an unknown field is preserved
  const frozen = JSON.stringify(before);

  const form = { plannedStart: "2026-12-04 09:00", plannedFinish: "2026-12-06 18:30", earliestStart: "2026-12-04", deps: ["A-2", "B-1"] };
  const after = applySchedule(before, "A-4", form, opts);
  assert.equal(JSON.stringify(before), frozen, "the input overlay is not touched");
  assert.deepEqual(after.constraints, [{ taskId: "B-1", earliestStart: heron(3) }, { taskId: "A-4", earliestStart: heron(4) }], "one entry for the task, the others kept");
  assert.deepEqual(after.dependencies, [{ taskId: "B-1", deps: ["A-2"] }, { taskId: "A-4", deps: ["A-2", "B-1"] }]);
  assert.deepEqual(after.planned, { "A-4": { start: heron(4, 9), finish: heron(6, 18, 30) }, "B-1": { start: heron(2), finish: heron(3) } });
  assert.deepEqual(after.milestones, before.milestones);
  assert.deepEqual(after.vendorNote, { keep: true });

  // clearing: blank dates delete the entries, an empty deps list is kept as an empty set (the owner says "none")
  const cleared = applySchedule(after, "A-4", { plannedStart: "", plannedFinish: "", earliestStart: "", deps: [] }, opts);
  assert.deepEqual(cleared.constraints, [{ taskId: "B-1", earliestStart: heron(3) }]);
  assert.deepEqual(Object.keys(cleared.planned), ["B-1"], "both planned dates cleared deletes the entry");
  assert.deepEqual(cleared.dependencies, [{ taskId: "B-1", deps: ["A-2"] }, { taskId: "A-4", deps: [] }]);

  // one planned date alone keeps the other as null
  const half = applySchedule(emptyOverlay("p"), "A-4", { plannedFinish: "2026-12-06" }, opts);
  assert.deepEqual(half.planned, { "A-4": { start: null, finish: heron(6) } });

  // a task id is only ever a key: it cannot reach the object's prototype
  const odd = applySchedule(emptyOverlay("p"), "__proto__", { plannedStart: "2026-12-04" }, opts);
  assert.equal(Object.getPrototypeOf(odd.planned), Object.prototype);
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(odd)).planned, "__proto__"), true);

  // an invalid form is not applied
  assert.throws(() => applySchedule(emptyOverlay("p"), "A-4", { plannedStart: "later" }, opts), /planned start/i);
  assert.throws(() => applySchedule(emptyOverlay("p"), "A-4", { deps: ["A-4"] }, opts), /itself/i);
});

test("schedule: hostile input is bounded", () => {
  // a 1 MiB date and 10,000 dependencies, in a child process under a time cap; the child reports what it saw
  const here = dirname(fileURLToPath(import.meta.url));
  const module = join(here, "../mods/sara/core/schedule-form.js");
  const script = `
    import { validateSchedule, applySchedule, parseDeps } from ${JSON.stringify(module)};
    const big = "2026-12-01 ".repeat(1 << 17).slice(0, 1 << 20);
    const t0 = Date.now();
    const a = validateSchedule({ plannedStart: big, earliestStart: "9".repeat(1 << 20) }, undefined, "A-1", { offsetMin: 240 });
    const ids = Array.from({ length: 10000 }, (_, i) => "X-" + i);
    const b = validateSchedule({ deps: ids }, undefined, "A-1", { offsetMin: 240 });
    const c = validateSchedule({ deps: ids.join(",") + ",".repeat(1 << 20) }, undefined, "A-1", { offsetMin: 240 });
    const d = parseDeps("Q".repeat(1 << 20));
    let threw = false;
    try { applySchedule({}, "A-1", { plannedStart: big }, { offsetMin: 240 }); } catch { threw = true; }
    console.log(JSON.stringify({ a: a.ok, b: b.ok, c: c.ok, d: d.ids.length, threw, bytes: big.length, ms: Date.now() - t0 }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { timeout: 5000, encoding: "utf8" });
  const r = JSON.parse(out);
  assert.equal(r.bytes, 1 << 20);
  assert.deepEqual([r.a, r.b, r.c, r.threw], [false, false, false, true], "each hostile form is refused");
  assert.ok(r.ms < 1000, `bounded work: ${r.ms} ms < 1000 ms`);
});

test("schedule: the typed year is checked, whatever the offset", () => {
  const year = (text, offsetMin) => validateSchedule({ plannedStart: text }, graph, "A-4", { offsetMin });
  // Date.UTC folds years 0-99 into the 1900s: a typed 0099 must not read as 1999, nor 1970 pass for 1971-2200 (Gantt's range)
  for (const text of ["0099-06-01", "0070-01-01", "0026-12-01", "1970-06-01", "1970-12-31 23:59", "2201-01-01", "2201-01-01 00:00", "9999-01-01"]) {
    for (const offsetMin of [0, HERON, 840, -720]) assert.equal(year(text, offsetMin).ok, false, `${text} at ${offsetMin}`);
  }
  assert.match(year("0099-06-01", 0).errors[0], /year 99/);
  // the edges are the typed year, not the converted UTC one: 00:00 of 1971 at +14:00 is still 1970 in UTC
  for (const offsetMin of [840, -720]) {
    for (const text of ["1971-01-01 00:00", "2200-12-31 23:59", "1971-01-01", "2200-12-31"]) assert.equal(year(text, offsetMin).ok, true, `${text} at ${offsetMin}`);
  }
  for (const text of ["1971-01-01 00:00 +14:00", "1971-01-01 00:00 -12:00", "2200-12-31 23:59 +14:00", "2200-12-31 23:59 -12:00"]) assert.equal(year(text, 0).ok, true, text);
  assert.equal(year("1970-12-31 23:59 -12:00", 0).ok, false, "1970 typed, 1971 in UTC: still refused");
  assert.equal(year("2201-01-01 00:00 +14:00", 0).ok, false, "2201 typed, 2200 in UTC: still refused");
  // UTC ms are checked by their UTC year
  assert.equal(validateSchedule({ plannedStart: Date.UTC(1970, 5, 1) }, graph, "A-4", opts).ok, false);
  assert.equal(validateSchedule({ plannedStart: Date.UTC(2201, 0, 1) }, graph, "A-4", opts).ok, false);
  assert.equal(validateSchedule({ plannedStart: Date.UTC(1971, 0, 1) }, graph, "A-4", opts).ok, true);
});

test("schedule: an out-of-range stored date reads as no date", () => {
  const form = scheduleDefaults({ planned: { start: 1e20, finish: Number.NaN }, earliestStart: -1e20 }, HERON);
  assert.deepEqual(form, { plannedStart: "", plannedFinish: "", earliestStart: "", deps: "" });
  assert.equal(scheduleDefaults({ planned: { start: Infinity, finish: 8.64e15 + 1 } }, HERON).plannedFinish, "");
  assert.equal(scheduleDefaults({ planned: { start: heron(4, 9), finish: heron(6, 18, 30) } }, HERON).plannedFinish, "2026-12-06 18:30");
  assert.equal(scheduleDefaults({ planned: null }, HERON).plannedStart, "");
  assert.equal(scheduleDefaults({ deps: [{ id: "A-1" }, { id: "A-2" }] }, HERON).deps, "A-1, A-2");
});

test("schedule: a save of only an earliest start keeps the task's planned dates", () => {
  const before = emptyOverlay("p");
  before.planned = { "A-4": { start: heron(4, 9), finish: heron(6, 18) }, "B-1": { start: 1, finish: 2 } };
  const after = applySchedule(before, "A-4", { earliestStart: "2026-12-08" }, opts);
  assert.deepEqual(after.planned, before.planned, "a form without planned fields leaves planned alone");
  assert.deepEqual(after.constraints, [{ taskId: "A-4", earliestStart: heron(8) }]);
  // a field that is there, even blank, is the owner's word
  const cleared = applySchedule(before, "A-4", { plannedStart: "", plannedFinish: "", earliestStart: "2026-12-08" }, opts);
  assert.deepEqual(Object.keys(cleared.planned), ["B-1"]);
});

test("schedule: an overlay field of the wrong type is refused, not rebuilt", () => {
  const base = () => emptyOverlay("p");
  const form = { plannedStart: "2026-12-04", deps: ["A-1"] };
  const refuse = (field, value, what) => {
    const ov = { ...base(), [field]: value };
    const frozen = JSON.stringify(ov);
    assert.throws(() => applySchedule(ov, "A-4", form, opts), (e) => e.message.includes(`overlay's ${field} field is not a ${what}`) && /nothing was saved/.test(e.message), `${field} = ${frozen.slice(0, 40)}`);
    assert.equal(JSON.stringify(ov), frozen, "the input is untouched");
  };
  for (const value of ["text", {}, { a: 1 }, 5, true]) refuse("constraints", value, "list");
  for (const value of ["text", {}, { a: 1 }, 5, true]) refuse("dependencies", value, "list");
  for (const value of ["text", [], ["A-4"], 5, true]) refuse("planned", value, "map");
  // only null and undefined start empty
  for (const empty of [null, undefined]) {
    const ov = base();
    ov.constraints = empty;
    ov.dependencies = empty;
    ov.planned = empty;
    const out = applySchedule(ov, "A-4", { ...form, earliestStart: "2026-12-05" }, opts);
    assert.deepEqual(out.constraints, [{ taskId: "A-4", earliestStart: heron(5) }]);
    assert.deepEqual(out.dependencies, [{ taskId: "A-4", deps: ["A-1"] }]);
    assert.deepEqual(out.planned, { "A-4": { start: heron(4), finish: null } });
  }
  // all three are judged on every save, even when the form leaves deps out: the file is wrong either way
  assert.throws(() => applySchedule({ ...base(), dependencies: "x" }, "A-4", { plannedStart: "2026-12-04" }, opts), /dependencies field is not a list/);
});

test("schedule: deps null returns the task to its plan", () => {
  const before = emptyOverlay("p");
  before.dependencies = [{ taskId: "A-4", deps: ["A-1"] }, { task: "A-4", deps: ["A-2"] }, { taskId: "B-1", deps: ["A-2"] }];
  const back = applySchedule(before, "A-4", { deps: null }, opts);
  assert.deepEqual(back.dependencies, [{ taskId: "B-1", deps: ["A-2"] }], "every entry of the task is removed, none is written");
  assert.deepEqual(applySchedule(before, "A-4", {}, opts).dependencies, before.dependencies, "no deps key leaves them alone");
  assert.deepEqual(applySchedule(before, "A-4", { deps: [] }, opts).dependencies.at(-1), { taskId: "A-4", deps: [] }, "an empty list still says none");
  assert.deepEqual(validateSchedule({ deps: null }, graph, "A-4", { ...opts, known }), { ok: true, errors: [] });
});
