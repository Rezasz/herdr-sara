// Gantt geometry: pure maths over UTC ms and pixels. No IO, no clock; the project's fixed offset arrives as an
// argument (see time.js) so tick boundaries fall on the project's wall clock.
import { formatTime } from "./time.js";

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// A range this short cannot be zoomed into any further; it also keeps a one-instant fit drawable.
const MIN_SPAN = HOUR;
const MIN_TICK_PX = 64;
const MAX_TICKS = 2000;


// Month ticks are 1st-of-month boundaries; the nominal gap is the shortest month, so a density check that passes
// for 28 days passes for every month.
const UNITS = [
  { unit: "hour", ms: HOUR },
  { unit: "3h", ms: 3 * HOUR },
  { unit: "6h", ms: 6 * HOUR },
  { unit: "day", ms: DAY },
  { unit: "week", ms: 7 * DAY },
  { unit: "month", ms: 28 * DAY },
];

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

// widthPx maps startMs..endMs; x(ms) is unbounded (negative or past widthPx outside the range). The extra fields
// let clipBar and ticks read the range back from the scale.
export function makeScale({ startMs, endMs, widthPx }) {
  const span = Math.max(1, endMs - startMs);
  return {
    startMs,
    endMs: startMs + span,
    widthPx,
    pxPerMs: widthPx / span,
    x: (ms) => ((ms - startMs) * widthPx) / span,
    t: (px) => startMs + (px * span) / Math.max(1, widthPx),
  };
}

// A bar for [startMs, endMs] clipped to the scale's width. A finish before the start (a date-only Finished cell
// reads as 00:00 and can precede a timed Started of the same day) is a zero-length bar at the start. A bar that
// would be narrower than minPx is drawn minPx wide from its exact start; the data is not stretched. Null when the
// bar lies wholly outside the range.
export function clipBar(startMs, endMs, scale, minPx = 4) {
  if (!(scale.widthPx > 0)) return null;
  const end = Math.max(startMs, endMs);
  const x0 = scale.x(startMs);
  const x1 = scale.x(end);
  if (x1 < 0 || x0 > scale.widthPx) return null;
  const x = Math.max(0, x0);
  const w = Math.max(minPx, Math.min(scale.widthPx, x1) - x);
  return { x, w, clippedLeft: x0 < 0, clippedRight: x1 > scale.widthPx };
}

// Children are {start, end} in ms, either possibly missing. The summary covers every dated child: start is the
// earliest of all starts and finishes, end the latest of all finishes and starts, so it is never reversed and a task
// that started after the last finish still sits inside it. Null when no child has any date.
export function rollup(children) {
  let start = null;
  let end = null;
  for (const c of children) {
    for (const v of [c?.start, c?.end]) {
      if (!isNum(v)) continue;
      if (start === null || v < start) start = v;
      if (end === null || v > end) end = v;
    }
  }
  return start === null ? null : { start, end };
}

// The range holding every item's {start, end}, padded by padRatio of the span on each side. Null when nothing has a
// date. A single instant gets a MIN_SPAN window centred on it.
export function fitRange(items, padRatio = 0.04) {
  const r = rollup(items);
  if (!r) return null;
  const lo = r.start;
  const hi = r.end;
  if (hi - lo < MIN_SPAN && padRatio > 0) {
    const mid = (lo + hi) / 2;
    return { startMs: mid - MIN_SPAN / 2, endMs: mid + MIN_SPAN / 2 };
  }
  const pad = Math.round((hi - lo) * padRatio);
  return { startMs: lo - pad, endMs: hi + pad };
}

// factor < 1 zooms in, > 1 out; the anchor keeps its fractional position in the range.
export function zoomRange(range, factor, anchorMs) {
  const span = range.endMs - range.startMs;
  const next = Math.max(MIN_SPAN, span * factor);
  const frac = span > 0 ? (anchorMs - range.startMs) / span : 0.5;
  const startMs = anchorMs - frac * next;
  return { startMs, endMs: startMs + next };
}

// Months between month ticks: the smallest stride whose nominal width (28 days a month) keeps ticks 64 px apart.
const MONTH_STRIDES = [1, 2, 3, 6, 12, 24, 60, 120, 240, 600, 1200];

function monthStride(pxPerMs) {
  const fit = MONTH_STRIDES.find((n) => n * 28 * DAY * pxPerMs >= MIN_TICK_PX);
  if (fit) return fit;
  let n = MONTH_STRIDES[MONTH_STRIDES.length - 1];
  while (n * 28 * DAY * pxPerMs < MIN_TICK_PX && n < 1e7) n *= 2;
  return n;
}

const ceilDiv = (a, b) => Math.ceil(a / b);

// Tick boundaries in the project's wall clock, as UTC ms. Hour, 3h and 6h ticks sit on multiples of that step of
// the wall clock, days at wall midnight, weeks on Monday, months on the 1st.
function boundaries(unit, startMs, endMs, offsetMin, monthStride = 1) {
  const shift = offsetMin * MIN;
  const out = [];
  if (unit === "month") {
    const w = new Date(startMs + shift);
    // From the first month on the stride, stepping by it, so the loop runs once per tick. Past the last JS Date,
    // Date.UTC gives NaN, which never passes endMs: stop there.
    const first = w.getUTCFullYear() * 12 + w.getUTCMonth();
    for (let idx = Math.ceil(first / monthStride) * monthStride; out.length < MAX_TICKS; idx += monthStride) {
      const ms = Date.UTC(Math.floor(idx / 12), idx % 12, 1) - shift;
      if (!Number.isFinite(ms) || ms > endMs) break;
      if (ms >= startMs) out.push(ms);
    }
    return out;
  }
  const step = unit === "week" ? DAY : UNITS.find((u) => u.unit === unit).ms;
  const stride = unit === "week" ? 7 : 1;
  let wall = ceilDiv(startMs + shift, step) * step;
  // 1970-01-01 was a Thursday, so (days + 3) % 7 is 0 on a Monday
  if (unit === "week") while ((wall / DAY + 3) % 7 !== 0) wall += DAY;
  for (; out.length < MAX_TICKS; wall += step * stride) {
    if (wall - shift > endMs) break;
    out.push(wall - shift);
  }
  return out;
}

function labelFor(unit, ms, offsetMin, stride = 1) {
  if (unit === "month") return formatTime(ms, offsetMin, stride >= 12 ? "YYYY" : "MMM YYYY");
  if (unit === "day" || unit === "week") return formatTime(ms, offsetMin, "D MMM");
  // sub-day ticks name the day at local midnight so a long hour strip stays readable
  const hhmm = formatTime(ms, offsetMin, "HH:mm");
  return hhmm === "00:00" ? formatTime(ms, offsetMin, "D MMM") : hhmm;
}

// The densest unit whose ticks are at least 64 px apart over widthPx. When even single months crowd, the unit stays
// "month" and ticks step by a stride of months (quarters, years, ...) anchored on (year * 12 + month) % stride = 0.
export function ticksFor(range, widthPx, offsetMin) {
  // a NaN end would keep the tick loops from ever passing it
  if (!isNum(range?.startMs) || !isNum(range?.endMs)) return { unit: UNITS[UNITS.length - 1].unit, ticks: [] };
  const span = Math.max(1, range.endMs - range.startMs);
  const pick = UNITS.find((u) => (u.ms * widthPx) / span >= MIN_TICK_PX) ?? UNITS[UNITS.length - 1];
  const stride = pick.unit === "month" ? monthStride(widthPx / span) : 1;
  const ticks = boundaries(pick.unit, range.startMs, range.endMs, offsetMin, stride).map((ms) => ({
    ms,
    label: labelFor(pick.unit, ms, offsetMin, stride),
  }));
  return { unit: pick.unit, ticks };
}
