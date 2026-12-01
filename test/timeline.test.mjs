import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { makeScale, clipBar, rollup, fitRange, zoomRange, ticksFor } from "../mods/sara/core/timeline.js";

const H = 3600000;
const DAY = 86400000;
const HERON = 240;
// +04:00 wall-clock → UTC ms, written out so the tests do not lean on time.js.
const heron = (y, mo, d, h = 0, mi = 0) => Date.UTC(y, mo - 1, d, h, mi) - HERON * 60000;

test("timeline: linear projection", () => {
  const start = heron(2026, 11, 28);
  const s = makeScale({ startMs: start, endMs: start + 10 * H, widthPx: 1000 });
  assert.equal(s.pxPerMs, 1000 / (10 * H));
  assert.equal(s.x(start), 0);
  assert.equal(s.x(start + 5 * H), 500);
  assert.equal(s.x(start + 10 * H), 1000);
  assert.equal(s.x(start - H), -100);
  assert.equal(s.t(250), start + 2.5 * H);
  assert.equal(s.t(s.x(start + 3 * H + 12345)), start + 3 * H + 12345);
});

test("timeline: clip both edges", () => {
  const start = heron(2026, 11, 28);
  const s = makeScale({ startMs: start, endMs: start + 10 * H, widthPx: 1000 });
  assert.deepEqual(clipBar(start + 2 * H, start + 4 * H, s), { x: 200, w: 200, clippedLeft: false, clippedRight: false });
  assert.deepEqual(clipBar(start - 5 * H, start + 4 * H, s), { x: 0, w: 400, clippedLeft: true, clippedRight: false });
  assert.deepEqual(clipBar(start + 8 * H, start + 15 * H, s), { x: 800, w: 200, clippedLeft: false, clippedRight: true });
  assert.deepEqual(clipBar(start - H, start + 11 * H, s), { x: 0, w: 1000, clippedLeft: true, clippedRight: true });
  // wholly outside either edge → nothing to draw
  assert.equal(clipBar(start - 5 * H, start - 2 * H, s), null);
  assert.equal(clipBar(start + 12 * H, start + 15 * H, s), null);
  // a mark exactly on an edge is on the chart
  assert.deepEqual(clipBar(start, start, s), { x: 0, w: 4, clippedLeft: false, clippedRight: false });
  assert.equal(clipBar(start + 10 * H, start + 10 * H, s).x, 1000);
  // a bar that ends exactly at the right edge is not "continuing"
  assert.equal(clipBar(start + 8 * H, start + 10 * H, s).clippedRight, false);
  assert.equal(clipBar(start + 8 * H, start + 10 * H + 1, s).clippedRight, true);
  // a collapsed pane draws nothing instead of stacking every bar at x 0
  const flat = makeScale({ startMs: start, endMs: start + 10 * H, widthPx: 0 });
  assert.equal(clipBar(start + 2 * H, start + 4 * H, flat), null);
  assert.equal(clipBar(start - 5 * H, start - 2 * H, flat), null);
  assert.ok(Number.isFinite(flat.t(10)));
});

test("timeline: min width keeps exact duration", () => {
  const start = heron(2026, 11, 28);
  const s = makeScale({ startMs: start, endMs: start + 10 * H, widthPx: 1000 });
  // 6 minutes = 10 px at 100 px/h: above the 4 px floor, so the width is the duration, unrounded
  const six = clipBar(start + 2 * H, start + 2 * H + 6 * 60000, s);
  assert.equal(six.w, 10);
  // 1 minute = 1.67 px: floored to 4 px, still starting exactly at its start time
  const one = clipBar(start + 2 * H, start + 2 * H + 60000, s);
  assert.equal(one.w, 4);
  assert.equal(one.x, 200);
  // a zero-length bar (start = end) is a min-width mark, and the minimum is a parameter
  assert.equal(clipBar(start + 2 * H, start + 2 * H, s).w, 4);
  assert.equal(clipBar(start + 2 * H, start + 2 * H, s, 9).w, 9);
  // the floor never widens a bar that already exceeds it
  assert.equal(clipBar(start + 2 * H, start + 4 * H, s, 9).w, 200);
  // the scale is untouched by the floor
  assert.ok(Math.abs(s.x(start + 2 * H + 60000) - (200 + 1000 / 600)) < 1e-9);
});

test("timeline: rollup ignores missing", () => {
  const a = Date.UTC(2026, 10, 28, 2);
  const b = Date.UTC(2026, 10, 29, 2);
  const c = Date.UTC(2026, 10, 30, 2);
  const d = Date.UTC(2026, 11, 1, 2);
  assert.deepEqual(
    rollup([{ start: b, end: c }, { start: null, end: null }, { start: a, end: undefined }, { start: undefined, end: d }, {}]),
    { start: a, end: d },
  );
  // a lone started, unfinished child ends where it starts
  assert.deepEqual(rollup([{ start: a, end: null }]), { start: a, end: a });
  // a child with only a finish still counts for the end, and for the start when nothing else gives one
  assert.deepEqual(rollup([{ start: null, end: c }]), { start: c, end: c });
  // the summary covers every dated child: a child that started after the last finish extends it
  assert.deepEqual(rollup([{ start: a, end: b }, { start: d }]), { start: a, end: d });
  // and it is never reversed: a finish before every start becomes the start
  assert.deepEqual(rollup([{ start: c }, { end: a }]), { start: a, end: c });
  assert.equal(rollup([]), null);
  assert.equal(rollup([{ start: null, end: null }, {}]), null);
});

test("timeline: day ticks at +04:00 midnight", () => {
  const first = Date.UTC(2026, 10, 27, 20, 0);
  assert.equal(first, heron(2026, 11, 28));
  // a range that begins exactly at +04:00 midnight 28 Nov starts its day ticks there
  const r = { startMs: first, endMs: first + 5 * DAY };
  const { unit, ticks } = ticksFor(r, 1000, HERON);
  assert.equal(unit, "day");
  assert.equal(ticks[0].ms, Date.UTC(2026, 10, 27, 20, 0));
  assert.equal(ticks[0].label, "28 Nov");
  assert.equal(ticks[1].ms, Date.UTC(2026, 10, 28, 20, 0));
  assert.equal(ticks.length, 6);
  // a range that begins mid-morning there starts at the next midnight, not at its own start
  const mid = ticksFor({ startMs: heron(2026, 11, 28, 6, 32), endMs: first + 5 * DAY }, 1000, HERON);
  assert.equal(mid.unit, "day");
  assert.equal(mid.ticks[0].ms, Date.UTC(2026, 10, 28, 20, 0));
  assert.equal(mid.ticks[0].label, "29 Nov");
  // the same range read in UTC puts its ticks at UTC midnight
  assert.equal(ticksFor({ startMs: first, endMs: first + 5 * DAY }, 1000, 0).ticks[0].ms, Date.UTC(2026, 10, 28, 0, 0));
});

test("timeline: tick density", () => {
  const start = heron(2026, 11, 28);
  const cases = [
    [2 * H, 1000, "hour"],
    [24 * H, 800, "3h"],
    [3 * DAY, 800, "6h"],
    [10 * DAY, 800, "day"],
    [60 * DAY, 800, "week"],
    [400 * DAY, 1600, "month"],
    [365 * DAY, 400, "month"],
    [3650 * DAY, 800, "month"],
  ];
  for (const [span, widthPx, want] of cases) {
    const { unit, ticks } = ticksFor({ startMs: start, endMs: start + span }, widthPx, HERON);
    assert.equal(unit, want, `${span / H} h over ${widthPx} px`);
    assert.ok(ticks.length >= 2, `${unit} ticks exist`);
    for (let i = 1; i < ticks.length; i++) {
      const gap = ((ticks[i].ms - ticks[i - 1].ms) * widthPx) / span;
      assert.ok(gap >= 64, `${unit} gap ${gap} px at tick ${i}`);
    }
    for (const t of ticks) assert.ok(t.ms >= start && t.ms <= start + span);
  }
  // month ticks step by quarters or years once single months would crowd, still on month starts in the offset
  for (const [span, widthPx, every] of [[365 * DAY, 400, 3], [3650 * DAY, 800, 12]]) {
    const { ticks } = ticksFor({ startMs: start, endMs: start + span }, widthPx, HERON);
    for (const t of ticks) {
      const w = new Date(t.ms + HERON * 60000);
      assert.equal(w.getUTCDate(), 1);
      assert.equal(w.getUTCHours() + w.getUTCMinutes(), 0);
      assert.equal(w.getUTCMonth() % every, 0, `${every}-month stride`);
    }
  }
  assert.equal(ticksFor({ startMs: start, endMs: start + 3650 * DAY }, 800, HERON).ticks[0].ms, heron(2027, 1, 1));
  // a 3h strip across +04:00 midnight names the new day at the midnight tick
  const strip = ticksFor({ startMs: heron(2026, 11, 28, 12), endMs: heron(2026, 11, 29, 12) }, 800, HERON);
  assert.equal(strip.unit, "3h");
  assert.equal(strip.ticks.find((t) => t.ms === heron(2026, 11, 29)).label, "29 Nov");
  assert.equal(strip.ticks.find((t) => t.ms === heron(2026, 11, 28, 15)).label, "15:00");
  // squeezing the same range narrower never gives a denser unit
  const order = ["hour", "3h", "6h", "day", "week", "month"];
  let last = 0;
  for (const w of [1600, 800, 400, 200, 100, 50]) {
    const at = order.indexOf(ticksFor({ startMs: start, endMs: start + 20 * DAY }, w, HERON).unit);
    assert.ok(at >= last, `width ${w}`);
    last = at;
  }
  // weeks begin on Monday and months on the 1st, in the project offset
  const wk = ticksFor({ startMs: start, endMs: start + 60 * DAY }, 800, HERON).ticks;
  assert.equal(wk[0].ms, heron(2026, 11, 30)); // Mon 30 Nov 2026
  assert.equal(wk[1].ms, heron(2026, 12, 7));
  const mo = ticksFor({ startMs: start, endMs: start + 400 * DAY }, 1600, HERON).ticks;
  assert.equal(mo[0].ms, heron(2026, 12, 1));
  assert.equal(mo[1].ms, heron(2027, 1, 1));
  assert.equal(mo[0].label, "Dec 2026");
  // hour and 3h ticks sit on the project's wall clock, not on UTC hours
  const odd = ticksFor({ startMs: Date.UTC(2026, 10, 28, 0), endMs: Date.UTC(2026, 10, 28, 12) }, 800, 330).ticks;
  assert.equal(odd[0].ms, Date.UTC(2026, 10, 28, 0, 30)); // 06:00 wall at +05:30
  assert.equal(odd[0].label, "06:00");
});

test("timeline: finish before start", () => {
  const start = heron(2026, 11, 28);
  const s = makeScale({ startMs: start - DAY, endMs: start + 2 * DAY, widthPx: 900 });
  // Started 28 Nov 06:32, Finished "2026-11-28" parsed as that day's 00:00
  const bar = clipBar(heron(2026, 11, 28, 6, 32), heron(2026, 11, 28), s);
  assert.ok(bar.w >= 4);
  assert.equal(bar.w, 4);
  assert.equal(bar.x, s.x(heron(2026, 11, 28, 6, 32)));
  assert.equal(bar.clippedLeft, false);
  assert.equal(bar.clippedRight, false);
  // a reversed bar whose finish lies left of the range still shows at its start, never as null or negative
  const early = clipBar(heron(2026, 11, 28, 6, 32), start - 2 * DAY, s);
  assert.deepEqual(early, { x: s.x(heron(2026, 11, 28, 6, 32)), w: 4, clippedLeft: false, clippedRight: false });
});

test("timeline: fit and zoom", () => {
  const a = heron(2026, 11, 28);
  const b = a + 10 * DAY;
  const fit = fitRange([{ start: a, end: a + DAY }, { start: null, end: b }, { start: a + 2 * DAY, end: null }, {}]);
  assert.deepEqual(fit, { startMs: a - 34560000, endMs: b + 34560000 });
  assert.deepEqual(fitRange([{ start: a, end: b }], 0), { startMs: a, endMs: b });
  // a running task that started after the last finish stays on the chart
  assert.deepEqual(fitRange([{ start: a, end: a + DAY }, { start: a + 5 * DAY, end: null }], 0), { startMs: a, endMs: a + 5 * DAY });
  // and so does a finish that precedes every start
  assert.deepEqual(fitRange([{ start: a + 3 * DAY, end: a + 4 * DAY }, { start: null, end: a }], 0), { startMs: a, endMs: a + 4 * DAY });
  assert.equal(fitRange([]), null);
  assert.equal(fitRange([{}, { start: null, end: null }]), null);
  // a single instant still gets a span to draw in
  const one = fitRange([{ start: a, end: a }]);
  assert.ok(one.endMs - one.startMs >= H && one.startMs < a && one.endMs > a);
  // zooming in by 2 around the anchor keeps the anchor at the same fraction of the range
  const r = { startMs: 0, endMs: 1000 * H };
  const z = zoomRange(r, 0.5, 250 * H);
  assert.deepEqual(z, { startMs: 125 * H, endMs: 625 * H });
  assert.deepEqual(zoomRange(r, 2, 500 * H), { startMs: -500 * H, endMs: 1500 * H });
  assert.deepEqual(zoomRange(r, 1, 0), r);
  // zooming in stops at one hour, keeping the anchor's place
  const floor = zoomRange({ startMs: 0, endMs: 2 * H }, 0.01, H);
  assert.equal(floor.endMs - floor.startMs, H);
  assert.deepEqual(floor, { startMs: H / 2, endMs: H * 1.5 });
});

// A synchronous loop that never ends cannot be timed out in-process (it blocks the timer too), and in a view it would
// freeze all of Herdr; so each case runs in a child capped at 5 s.
function ticksInChild(rangeSrc) {
  const url = new URL("../mods/sara/core/timeline.js", import.meta.url).href;
  const src = `const { ticksFor, zoomRange } = await import(${JSON.stringify(url)});
const r = ticksFor(${rangeSrc}, 800, ${HERON});
console.log(JSON.stringify(r.ticks.map((t) => t.ms)));`;
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", src], { encoding: "utf8", timeout: 5000, env });
  assert.notEqual(r.error?.code, "ETIMEDOUT", `ticksFor(${rangeSrc}) gave no result in 5 s`);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test("timeline: ranges that cannot be drawn return at once", () => {
  const now = heron(2026, 12, 1);
  assert.deepEqual(ticksInChild("{ startMs: NaN, endMs: NaN }"), [], "a NaN range has no ticks");
  assert.deepEqual(ticksInChild(`{ startMs: ${now}, endMs: NaN }`), [], "nor has a NaN end");
  // the last JS Date is 8.64e15 ms; past it Date.UTC gives NaN
  const end = 8.64e15 + DAY;
  const far = ticksInChild(`{ startMs: ${now}, endMs: ${end} }`);
  assert.ok(far.length > 0, "a range past the last Date still draws the ticks it can");
  for (let i = 0; i < far.length; i++) {
    assert.ok(Number.isFinite(far[i]) && far[i] >= now && far[i] <= end, `tick ${i} in range`);
    if (i > 0) assert.ok(((far[i] - far[i - 1]) * 800) / (end - now) >= 64, `gap at tick ${i}`);
  }
  // thirty presses of zoom-out x2 from a 30-day view
  const zoomed = ticksInChild(
    `(() => { let r = { startMs: ${now - 30 * DAY}, endMs: ${now} }; ` +
      "for (let i = 0; i < 30; i++) r = zoomRange(r, 2, (r.startMs + r.endMs) / 2); return r; })()",
  );
  assert.ok(zoomed.every(Number.isFinite), "thirty zoom-outs give finite ticks or none");
});
