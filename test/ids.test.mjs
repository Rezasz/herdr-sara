import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TASK_ID_SOURCE,
  parseTaskId,
  compareTaskIds,
  expandRange,
  extractTaskIds,
  branchToTaskId,
} from "../mods/sara/core/ids.js";

test("ids: parse", () => {
  assert.equal(TASK_ID_SOURCE, String.raw`\b([A-Z][A-Z0-9]{0,5})-([A-Z]?\d+[a-z]{0,2})\b`);
  assert.deepEqual(parseTaskId("RD-12"), { code: "RD", num: 12, suffix: "" });
  assert.deepEqual(parseTaskId("MD-8a"), { code: "MD", num: 8, suffix: "a" });
  assert.deepEqual(parseTaskId("S10-T1h"), { code: "S10", num: 1, suffix: "h", pre: "T" });
  for (const bad of ["", "rd-1", "RD-", "RD-12 ", "no id", null, undefined, "TOOLONGCODE-1"]) {
    assert.equal(parseTaskId(bad), null, String(bad));
  }
});

test("ids: natural order", () => {
  const ids = ["RD-10", "MD-9", "RD-2", "MD-8a", "RD-1", "MD-8", "S10-T1h", "S10-T1", "RD-2b", "RD-2a"];
  assert.deepEqual(ids.toSorted(compareTaskIds), [
    "MD-8", "MD-8a", "MD-9", "RD-1", "RD-2", "RD-2a", "RD-2b", "RD-10", "S10-T1", "S10-T1h",
  ]);
  assert.ok(compareTaskIds("RD-2", "RD-10") < 0);
  assert.ok(compareTaskIds("MD-8", "MD-8a") < 0);
  assert.ok(compareTaskIds("MD-8a", "MD-9") < 0);
  assert.equal(compareTaskIds("RD-2", "RD-2"), 0);
  // an id that does not parse sorts after every id that does, never throws
  assert.ok(compareTaskIds("zzz", "RD-1") > 0);
  assert.ok(compareTaskIds("RD-1", "zzz") < 0);
});

test("ids: range", () => {
  const ids = expandRange("RD-25..31");
  assert.equal(ids.length, 7);
  assert.deepEqual(ids, ["RD-25", "RD-26", "RD-27", "RD-28", "RD-29", "RD-30", "RD-31"]);
  assert.deepEqual(expandRange("RD-25..RD-27"), ["RD-25", "RD-26", "RD-27"]);
  assert.deepEqual(expandRange("RD-5..5"), ["RD-5"]);
  assert.deepEqual(expandRange("RD-9..3"), []);
  assert.deepEqual(expandRange("RD-1..99999999"), []);
  assert.deepEqual(expandRange("nonsense"), []);
  assert.deepEqual(expandRange("RD-7"), ["RD-7"]);
});

test("ids: extract from text", () => {
  const text = "Wave RD-3 and MD-8a, then RD-25..27 (see PM-1); RD-3 again, UTF-8 too";
  assert.deepEqual(extractTaskIds(text), ["RD-3", "MD-8a", "RD-25", "RD-26", "RD-27", "PM-1", "UTF-8"]);
  assert.deepEqual(extractTaskIds(text, new Set(["RD-3", "RD-26", "PM-1"])), ["RD-3", "RD-26", "PM-1"]);
  assert.deepEqual(extractTaskIds(text, ["MD-8a"]), ["MD-8a"]);
  assert.deepEqual(extractTaskIds("no ids here, rd-1 is lower case"), []);
  assert.deepEqual(extractTaskIds(""), []);
  assert.deepEqual(extractTaskIds(undefined), []);
});

test("ids: branch rd-15", () => {
  const known = new Set(["RD-15", "MD-1", "CV-1", "PB-14", "S10-T1h"]);
  assert.equal(branchToTaskId("rd-15", known), "RD-15");
  assert.equal(branchToTaskId("RD-15", known), "RD-15");
  assert.equal(branchToTaskId("md1", known), "MD-1");
  assert.equal(branchToTaskId("feat/rd-15", known), "RD-15");
  assert.equal(branchToTaskId("rt4/CV-1", known), "CV-1");
  assert.equal(branchToTaskId("pb/PB-14", known), "PB-14");
  assert.equal(branchToTaskId("wt-s10-t1h", known), "S10-T1h");
  // only ids that appear in a Tasks table
  assert.equal(branchToTaskId("wt-s10-t1h", new Set(["RD-15"])), null);
  assert.equal(branchToTaskId("rd-16", known), null);
  assert.equal(branchToTaskId("rd-15", ["RD-15"]), "RD-15");
  for (const none of ["main", "redesign", "feat/new-db", "", null, undefined]) {
    assert.equal(branchToTaskId(none, known), null, String(none));
  }
});
