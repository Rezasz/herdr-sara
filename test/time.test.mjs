import { test } from "node:test";
import assert from "node:assert/strict";
import {
  zoneOffset,
  offsetLabel,
  parseLocalTime,
  parseStamp,
  formatTime,
  startOfDay,
  elapsedLabel,
} from "../mods/sara/core/time.js";

test("time: day boundary at +04:00", () => {
  assert.equal(parseLocalTime("2026-12-01 00:00", 240), Date.UTC(2026, 10, 30, 20, 0));
  assert.equal(parseLocalTime("2026-11-28 06:32", 240), Date.UTC(2026, 10, 28, 2, 32));
  const ms = Date.UTC(2026, 10, 30, 20, 8);
  assert.equal(formatTime(ms, 240, "YYYY-MM-DD HH:mm"), "2026-12-01 00:08");
  assert.equal(formatTime(ms, 240, "HH:mm"), "00:08");
  assert.equal(formatTime(ms, 240, "D MMM"), "1 Dec");
  assert.equal(formatTime(ms, 240, "ddd D MMM"), "Tue 1 Dec");
  // the same instant is still 30 Nov in UTC
  assert.equal(formatTime(ms, 0, "D MMM"), "30 Nov");
  assert.equal(startOfDay(ms, 240), Date.UTC(2026, 10, 30, 20, 0));
  assert.equal(startOfDay(Date.UTC(2026, 10, 30, 19, 59), 240), Date.UTC(2026, 10, 29, 20, 0));
  assert.equal(zoneOffset("UTC+04:00"), 240);
  assert.equal(zoneOffset("-0530"), -330);
  assert.equal(zoneOffset("UTC"), 0);
  assert.equal(zoneOffset("Mars/Olympus"), null);
  assert.equal(offsetLabel(240), "UTC+04:00");
  for (const blank of ["", "-", "—", "  ", null, undefined]) assert.equal(parseLocalTime(blank, 240), null);
  assert.equal(parseLocalTime("2026-13-01 00:00", 240), null);
  assert.equal(parseLocalTime("2026-02-30 00:00", 240), null);
  assert.equal(parseLocalTime("soon", 240), null);
});

test("time: parseStamp accepts +04, +0400, +04:00 and ISO", () => {
  const want = { ms: Date.UTC(2026, 11, 1, 0, 59), offsetMin: 240 };
  assert.deepEqual(parseStamp("2026-12-01 04:59 +04"), want);
  assert.deepEqual(parseStamp("2026-12-01 04:59 +0400"), want);
  assert.deepEqual(parseStamp("2026-12-01 04:59 +04:00"), want);
  assert.deepEqual(parseStamp("2026-12-01T04:59+04:00"), want);
  assert.deepEqual(parseStamp("2026-12-01T02:01:05+04:00"), { ms: Date.UTC(2026, 10, 30, 22, 1, 5), offsetMin: 240 });
  assert.deepEqual(parseStamp("2026-12-01T00:59:00Z"), { ms: Date.UTC(2026, 11, 1, 0, 59), offsetMin: 0 });
  assert.deepEqual(parseStamp("2026-12-01 04:59 -0530"), { ms: Date.UTC(2026, 11, 1, 10, 29), offsetMin: -330 });
  assert.equal(parseStamp("2026-12-01 04:59"), null);
  assert.equal(parseStamp(""), null);
  assert.equal(parseStamp("nonsense +04"), null);
});

test("time: negative offset", () => {
  assert.equal(offsetLabel(-300), "UTC-05:00");
  assert.equal(offsetLabel(0), "UTC+00:00");
  assert.equal(offsetLabel(330), "UTC+05:30");
  assert.equal(parseLocalTime("2026-12-01 00:00", -300), Date.UTC(2026, 11, 1, 5, 0));
  const ms = Date.UTC(2026, 11, 1, 3, 0); // 30 Nov 22:00 at -05:00
  assert.equal(formatTime(ms, -300, "YYYY-MM-DD HH:mm"), "2026-11-30 22:00");
  assert.equal(startOfDay(ms, -300), Date.UTC(2026, 10, 30, 5, 0));
  assert.deepEqual(parseStamp("2026-12-01 00:00 -05"), { ms: Date.UTC(2026, 11, 1, 5, 0), offsetMin: -300 });
});

test("time: zero-duration", () => {
  assert.equal(elapsedLabel(0), "0m");
  assert.equal(elapsedLabel(59_999), "0m");
  assert.equal(elapsedLabel(-5_000), "0m");
  assert.equal(parseLocalTime("1970-01-01 00:00", 0), 0);
  assert.equal(startOfDay(0, 0), 0);
  assert.equal(formatTime(0, 0, "YYYY-MM-DD HH:mm"), "1970-01-01 00:00");
});

test("time: elapsed labels", () => {
  const min = 60_000;
  assert.equal(elapsedLabel(32 * min), "32m");
  assert.equal(elapsedLabel(60 * min), "1h 00m");
  assert.equal(elapsedLabel(65 * min), "1h 05m");
  assert.equal(elapsedLabel(23 * 60 * min + 59 * min), "23h 59m");
  assert.equal(elapsedLabel((2 * 24 * 60 + 3 * 60 + 40) * min), "2d 3h");
});
