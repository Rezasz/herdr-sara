// The Gantt's data (design §7): a project's tasks, live or from the report snapshot, as rows with bars, markers and
// diamonds, plus the pure geometry the chart draws from (zoom limits, clipped bars, connector paths). No IO, no clock
// (`now` is an argument), nothing imported from "herdr" or "gpui-kit". Every loop here is bounded by its input: a hostile
// project (non-finite times, a task that needs itself, ten thousand rows) must not hold the host.
import { buildGraph, neighbours } from "./deps.js";
import { titleDeps } from "./planfile.js";
import { snapshotSource } from "./snapshot.js";
import { formatTime } from "./time.js";
import { clipBar, fitRange, rollup, zoomRange } from "./timeline.js";

const HOUR = 3600000;
const DAY = 24 * HOUR;

export const ROW_H = 28;
// The view shows at most about fifty years: past that ticks thin out and `Date` runs out (timeline.js).
export const MAX_SPAN_MS = 50 * 365.25 * DAY;
// The dates the view may show: the ticks can name every one of them (`Date.UTC` reads years 0-99 as 19xx).
export const VIEW_MIN_MS = Date.UTC(1971, 0, 1);
export const VIEW_MAX_MS = Date.UTC(2200, 0, 1);
// Immediate neighbours drawn for one selection, each side: a task that thousands depend on would paint thousands.
export const MAX_NEIGHBOURS = 50;

// The two scales (design §7). Sprint reads in hours and days: it zooms down to an hour and, with nothing to fit, opens on a
// week. Roadmap reads in weeks and months: two weeks is its finest view and it opens on half a year. Both stop at
// MAX_SPAN_MS, and both stay inside VIEW_MIN_MS..VIEW_MAX_MS.
export const SCALES = {
  sprint: { minMs: HOUR, idleMs: 7 * DAY },
  roadmap: { minMs: 14 * DAY, idleMs: 26 * 7 * DAY },
};
const scaleOf = (scale) => (scale === "roadmap" ? "roadmap" : "sprint");
// The two sets of dates a bar can be drawn from.
const drawnOf = (drawn) => (drawn === "planned" ? "planned" : "actual");

const DATE_LIMIT = 8.64e15;
// A time a Date can hold; anything else (NaN, Infinity, a string, 1e308) is no time.
const time = (x) => (typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= DATE_LIMIT ? x : null);
const str = (x) => (typeof x === "string" ? x : x == null ? "" : String(x));
const clean = (s) => str(s).replace(/\s+/g, " ").trim();

const SOURCE_TEXT = { title: "from title", plan: "from plan", store: "set in Sara" };
const UNGROUPED = "~ungrouped";
const MILESTONES = "~milestones";

const isOpen = (expanded, key) => (expanded == null ? true : expanded instanceof Set ? expanded.has(key) : Array.isArray(expanded) && expanded.includes(key));

// "8 Dec" or, when the time is not midnight, "8 Dec 14:30".
function dayLabel(ms, offsetMin) {
  const hhmm = formatTime(ms, offsetMin, "HH:mm");
  return formatTime(ms, offsetMin, "D MMM") + (hhmm === "00:00" ? "" : ` ${hhmm}`);
}

// ---- sources ------------------------------------------------------------------------------------------------------

function depsOf(task) {
  const out = [];
  const seen = new Set();
  for (const d of Array.isArray(task.deps) ? task.deps : []) {
    const id = typeof d?.id === "string" ? d.id : null;
    // a task never waits for itself
    if (id === null || id === task.id || seen.has(id)) continue;
    seen.add(id);
    const source = Object.hasOwn(SOURCE_TEXT, d.source) ? d.source : "store";
    out.push({ id, source, raw: typeof d.raw === "string" ? d.raw : null, text: `${id} · ${SOURCE_TEXT[source]}` });
  }
  return out;
}

// A task's planned dates, {start, finish} in UTC ms or null each. No `planned` (the model sets none, or it is null) and any
// value a Date cannot hold are no dates.
function plannedOf(p) {
  return { start: time(p?.start), finish: time(p?.finish) };
}

// One shape for both sources: {tasks, groups: [{id, code, name, ids}], milestones, asOfMs}.
function fromLive(project) {
  const tasks = (Array.isArray(project?.tasks) ? project.tasks : []).map((t) => ({
    key: str(t?.key),
    id: str(t?.id),
    title: str(t?.title),
    delivery: str(t?.delivery),
    started: time(t?.started),
    finished: time(t?.finished),
    earliestStart: time(t?.earliestStart),
    planned: plannedOf(t?.planned),
    deps: depsOf({ id: t?.id, deps: t?.deps }),
  }));
  const groups = (Array.isArray(project?.groups) ? project.groups : []).map((g) => ({
    id: str(g?.id),
    code: typeof g?.code === "string" ? g.code : null,
    name: str(g?.name) || str(g?.id),
    ids: (Array.isArray(g?.taskIds) ? g.taskIds : []).map(str),
  }));
  // Answered Needs-you items are the owner's gates; the store's milestones are Sara's own.
  const milestones = [];
  for (const n of Array.isArray(project?.needs) ? project.needs : []) {
    const ms = n?.done ? time(n.answeredAt) : null;
    if (ms === null) continue;
    const text = clean(n.text);
    // the question only: an answer's text never leaves the Needs-you list
    milestones.push({ ms, label: `ANSWERED · ${text.length > 70 ? `${text.slice(0, 69)}…` : text}`, kind: "gate" });
  }
  for (const m of Array.isArray(project?.milestones) ? project.milestones : []) {
    const ms = time(m?.ms);
    if (ms !== null && typeof m.label === "string") milestones.push({ ms, label: clean(m.label), kind: typeof m.kind === "string" ? m.kind : "milestone" });
  }
  return { tasks, groups, milestones, prefix: str(project?.id), asOfMs: null };
}

// A snapshot task has no key and no dependencies: the key is <snapshot.project>:<ID>, and a title that says "needs RD-20"
// is a dependency, labelled "from title".
function fromSnapshot(snapshot, offsetMin, fallbackPrefix) {
  const src = snapshotSource(snapshot, offsetMin);
  if (!src) return null;
  const prefix = typeof snapshot.project === "string" && snapshot.project ? snapshot.project : fallbackPrefix;
  const known = new Set(src.tasks.map((t) => t.id));
  const earliest = new Map(src.constraints.map((c) => [c.taskId, time(c.earliestStart)]));
  const tasks = src.tasks.map((t) => ({
    key: `${prefix}:${t.id}`,
    id: t.id,
    title: str(t.title),
    delivery: t.delivery,
    started: time(t.started),
    finished: time(t.finished),
    earliestStart: earliest.get(t.id) ?? null,
    planned: { start: null, finish: null }, // a report snapshot records what happened, not what was planned
    deps: depsOf({ id: t.id, deps: titleDeps(str(t.title), known).map((d) => ({ ...d, raw: null })) }),
  }));
  const groups = src.groups.map((g) => ({ id: g.name, code: null, name: g.name, ids: g.ids }));
  const milestones = src.events.filter((e) => time(e.ms) !== null).map((e) => ({ ms: e.ms, label: clean(e.label), kind: "event" }));
  return { tasks, groups, milestones, prefix, asOfMs: time(src.asOfMs) };
}

// ---- rows ---------------------------------------------------------------------------------------------------------

// The bar of a task: both times, or an open bar to `now` (the clock, or a snapshot's as-of time) for work in progress or in review that has only a start.
function barOf(t, now) {
  const { started: s, finished: f } = t;
  if (s !== null && f !== null) return { startMs: s, endMs: Math.max(s, f), open: false, reversed: f < s };
  if (s !== null && (t.delivery === "in_progress" || t.delivery === "in_review")) {
    return { startMs: s, endMs: time(now) === null ? s : Math.max(s, now), open: true, reversed: false };
  }
  return null;
}

// The planned bar of a task: both planned dates, else none. It is never open (a plan has no "now"); a finish before the
// start is a mark at the start, flagged as with an actual bar.
function plannedBar(t) {
  const { start: s, finish: f } = t.planned;
  return s !== null && f !== null ? { startMs: s, endMs: Math.max(s, f), open: false, reversed: f < s } : null;
}

// Why a task has no bar in the set drawn (or is listed although it has one: blocked).
function reasonOf(t, bar, marker, offsetMin, drawn) {
  if (bar) return t.delivery === "blocked" ? { kind: "blocked", text: "Blocked" } : null;
  const plan = drawn === "planned";
  const s = plan ? t.planned.start : t.started;
  const f = plan ? t.planned.finish : t.finished;
  const noun = plan ? "planned " : "";
  const finishOnly = s === null && f !== null;
  const startOnly = s !== null && f === null;
  if (t.delivery === "blocked") {
    return { kind: "blocked", text: `Blocked · ${finishOnly ? `no ${noun}start time` : startOnly ? `no ${noun}finish time` : `no ${noun}dates`}` };
  }
  if (marker) return { kind: "marker", text: marker.label };
  if (finishOnly) return { kind: "finish-only", text: `${plan ? "Planned finish" : "Finished"} ${dayLabel(f, offsetMin)} · no ${noun}start time` };
  if (startOnly) return { kind: "start-only", text: `${plan ? "Planned start" : "Started"} ${dayLabel(s, offsetMin)} · no ${noun}finish time` };
  return { kind: "no-dates", text: `No ${noun}dates` };
}

// The report draws a group's rows by start time, and so does the Gantt: a stable sort (ties keep the listed order), rows with
// no start last. The index is carried so the order holds on any engine. The planned set sorts by planned start.
function byStart(tasks, drawn) {
  const at = (t) => (drawn === "planned" ? t.planned.start : t.started);
  return tasks
    .map((t, i) => [t, i])
    .sort(([a, i], [b, j]) => {
      const x = at(a) ?? Infinity;
      const y = at(b) ?? Infinity;
      return x === y ? i - j : x < y ? -1 : 1;
    })
    .map(([t]) => t);
}

// Groups with their tasks: each task sits in the first group that lists it, unlisted ones go to "Ungrouped" (a plain row,
// not a group of the source). Group ids are unique; an id the source repeats gets a suffix.
function arrange(data, drawn) {
  const byId = new Map();
  for (const t of data.tasks) if (t.id !== "" && !byId.has(t.id)) byId.set(t.id, t);
  const claimed = new Set();
  const used = new Set([UNGROUPED, MILESTONES]);
  const nextSuffix = new Map(); // repeated id → the suffix to try next, so each repeat costs O(1), not a walk from 2
  const groups = [];
  for (const g of data.groups) {
    const base = g.id || g.name;
    let id = base;
    if (used.has(id)) {
      let n = nextSuffix.get(base) ?? 2;
      while (used.has(`${base}~${n}`)) n++;
      id = `${base}~${n}`;
      nextSuffix.set(base, n + 1);
    }
    used.add(id);
    const tasks = [];
    for (const taskId of g.ids) {
      const t = byId.get(taskId);
      if (t && !claimed.has(taskId)) {
        claimed.add(taskId);
        tasks.push(t);
      }
    }
    groups.push({ id, code: g.code, name: g.name, tasks: byStart(tasks, drawn) });
  }
  const rest = [...byId.values()].filter((t) => !claimed.has(t.id));
  if (rest.length) groups.push({ id: UNGROUPED, code: null, name: "Ungrouped", tasks: byStart(rest, drawn) });
  return groups;
}

// ganttRows(project, {scale: "sprint"|"roadmap", drawn: "actual"|"planned", source: "live"|"snapshot", snapshot, filter,
//   expanded, now}) → {state: "ok"|"no-snapshot", source, scale, drawn, rows, unscheduled, range, groups, asOfMs, groupOf,
//   counts, groupKeys}
// rows: [{key, kind: "group"|"task"|"milestone", depth, parent, label, id, delivery, bar, planned, marker, milestone, deps,
//   expanded}] in drawing order. A bar is {startMs, endMs, open, reversed}; a group's bar is its children's rollup.
// `drawn` picks the dates a bar is drawn from: "actual" (the default) or "planned" (`task.planned`, set in Sara's schedule
// form; a task with no planned start and finish has no bar). A row's `bar` is the one drawn, its `planned` the task's
// planned bar whatever is drawn. A group's bar is the rollup of its children's bars in the set drawn. `marker` is {ms,
// label} ("8 Dec or later"); a milestone row carries {ms, label, kind}. `expanded` is a Set (or array) of group keys
// `<projectId>#<groupId>`, null = every group open; `filter` is one group id, an unknown one filters nothing.
// "roadmap" gives group rows and the milestones, no task rows: a group row has `expanded: null` (nothing to fold), and the
// catch-all "Ungrouped" has a row only when one of its tasks has a bar. Counts, the list and the fit cover every task shown.
// unscheduled: the rows with no bar in the set drawn, and the blocked ones, each {key, id, label, delivery, reason,
// reasonKind, marker, deps, group}. range: the fit over every bar and diamond, or null. Any other scale is "sprint".
export function ganttRows(project, opts = {}) {
  const { source = "live", snapshot = null, filter = null, expanded = null, now = null } = opts ?? {};
  const scale = scaleOf(opts?.scale);
  const drawn = drawnOf(opts?.drawn);
  const road = scale === "roadmap";
  const offsetMin = typeof project?.tz?.offsetMin === "number" && Number.isFinite(project.tz.offsetMin) ? project.tz.offsetMin : 0;
  const pid = str(project?.id);
  const data = source === "snapshot" ? fromSnapshot(snapshot, offsetMin, pid) : fromLive(project);
  if (!data) return { state: "no-snapshot", source, scale, drawn, rows: [], unscheduled: [], range: null, groups: [], asOfMs: null };

  // A snapshot is a photograph: its running rows end at the time it was taken, not at the clock of whoever opens it.
  const clock = source === "snapshot" ? data.asOfMs : now;
  const all = arrange(data, drawn);
  const menu = all.map((g) => ({ id: g.id, name: g.name }));
  const shown = typeof filter === "string" && all.some((g) => g.id === filter) ? all.filter((g) => g.id === filter) : all;

  const rows = [];
  const unscheduled = [];
  const fit = [];
  const counts = { tasks: 0, bars: 0 }; // over the shown groups, folded or not
  const groupOf = new Map(); // task key → its group row's key, for a task whose group is folded
  for (const g of shown) {
    const key = `${pid}#${g.id}`;
    const open = isOpen(expanded, key);
    const children = [];
    for (const t of g.tasks) {
      groupOf.set(t.key, key);
      const bar = drawn === "planned" ? plannedBar(t) : barOf(t, clock);
      counts.tasks++;
      if (bar) counts.bars++;
      const marker = t.earliestStart === null ? null : { ms: t.earliestStart, label: `${dayLabel(t.earliestStart, offsetMin)} or later` };
      children.push({
        key: t.key,
        kind: "task",
        depth: 2,
        parent: key,
        label: t.title,
        id: t.id,
        delivery: t.delivery,
        bar,
        planned: plannedBar(t),
        marker,
        milestone: null,
        deps: t.deps,
        expanded: null,
      });
      if (bar) fit.push({ start: bar.startMs, end: bar.endMs });
      const why = reasonOf(t, bar, marker, offsetMin, drawn);
      if (why) {
        unscheduled.push({ key: t.key, id: t.id, label: t.title, delivery: t.delivery, reason: why.text, reasonKind: why.kind, marker, deps: t.deps, group: g.name });
      }
    }
    const span = rollup(children.filter((c) => c.bar).map((c) => ({ start: c.bar.startMs, end: c.bar.endMs })));
    // the roadmap has no row for the catch-all when it has nothing to draw: its tasks stay in the list under the chart, unless the owner picked it
    if (road && g.id === UNGROUPED && !span && filter !== UNGROUPED) continue;
    rows.push({
      key,
      kind: "group",
      depth: 1,
      parent: null,
      label: g.name,
      id: g.code,
      delivery: null,
      bar: span ? { startMs: span.start, endMs: span.end, open: false, reversed: false } : null,
      planned: null,
      marker: null,
      milestone: null,
      deps: [],
      expanded: road ? null : open,
      progress: { done: children.filter((c) => c.delivery === "complete").length, total: children.length },
      count: children.length,
    });
    if (open && !road) for (const c of children) rows.push(c);
  }

  // Diamonds sit in one group at the top, oldest first; the sort is stable, so equal times keep source order.
  let lead = [];
  const diamonds = data.milestones.slice().sort((a, b) => a.ms - b.ms);
  if (diamonds.length) {
    const key = `${pid}#${MILESTONES}`;
    const open = isOpen(expanded, key);
    const head = {
      key, kind: "group", depth: 1, parent: null, label: "Milestones", id: null, delivery: null, bar: null, planned: null,
      marker: null, milestone: null, deps: [], expanded: open, progress: null, count: diamonds.length,
    };
    const lane = diamonds.map((m, i) => ({
      key: `${key}:${i}`, kind: "milestone", depth: 2, parent: key, label: m.label, id: null, delivery: null, bar: null,
      planned: null, marker: null, milestone: { ms: m.ms, label: m.label, kind: m.kind }, deps: [], expanded: null,
    }));
    for (const m of diamonds) fit.push({ start: m.ms, end: m.ms });
    lead = open ? [head, ...lane] : [head];
  }

  return {
    state: "ok",
    source,
    scale,
    drawn,
    rows: lead.length ? lead.concat(rows) : rows,
    unscheduled,
    range: fitRange(fit),
    groups: menu,
    asOfMs: source === "snapshot" ? data.asOfMs : time(now),
    groupOf,
    counts,
    // every group row's key, shown or not: what "everything open" means to a view that folds one group
    groupKeys: all.map((g) => `${pid}#${g.id}`).concat(data.milestones.length ? [`${pid}#${MILESTONES}`] : []),
  };
}

// ---- links --------------------------------------------------------------------------------------------------------

// The links of the selected task: [{from, to, source, tentative}] between row keys, from its predecessors to it and from it
// to its successors (`buildGraph` and `neighbours`, immediate ones only, at most MAX_NEIGHBOURS each way). A link read from
// a title is tentative: it draws dashed. A neighbour with no row (a closed group, another filter) has no link here.
export function connectors(rows, selectedKey) {
  const sel = rows.find((r) => r.kind === "task" && r.key === selectedKey);
  if (!sel) return [];
  const byId = new Map();
  const edges = [];
  const how = new Map();
  for (const r of rows) {
    if (r.kind !== "task") continue;
    if (!byId.has(r.id)) byId.set(r.id, r);
    for (const d of r.deps) {
      edges.push([d.id, r.id]);
      how.set(`${d.id}\n${r.id}`, d.source);
    }
  }
  const { preds, succs } = neighbours(buildGraph(edges), sel.id);
  const links = [];
  const add = (from, to) => {
    const a = byId.get(from);
    const b = byId.get(to);
    if (!a || !b) return;
    const source = how.get(`${from}\n${to}`);
    links.push({ from: a.key, to: b.key, source, tentative: source === "title" });
  };
  for (const p of preds.slice(0, MAX_NEIGHBOURS)) add(p, sel.id);
  for (const s of succs.slice(0, MAX_NEIGHBOURS)) add(sel.id, s);
  return links;
}

// A bar's pixels on a scale: clipBar, then moved inside the chart (a minimum-width mark on the right edge would pass it).
// Null when the bar is outside the range or the chart has no width.
export function barGeometry(bar, scale, minPx = 4) {
  const g = clipBar(bar.startMs, bar.endMs, scale, minPx);
  if (!g) return null;
  const over = g.x + g.w - scale.widthPx;
  return over > 0 ? { ...g, x: Math.max(0, g.x - over), w: Math.min(g.w, scale.widthPx) } : g;
}

const ARROW = 5;

// One elbow per link: out of the predecessor's bar end, down (or up) the rail, into the successor's start. Row-local
// coordinates (a row is `rowH` high), so each visible row draws its own piece and scrolls with it. Links whose bars are
// off the chart or missing are left out. → [{a, b, x1, xm, x2}] with a, b row indexes.
export function connectorPlan(links, rows, scale) {
  const index = new Map();
  rows.forEach((r, i) => index.set(r.key, i));
  const W = scale.widthPx;
  const clamp = (x) => Math.max(0, Math.min(W, x));
  const plan = [];
  for (const l of links) {
    const a = index.get(l.from);
    const b = index.get(l.to);
    if (a === undefined || b === undefined || a === b || !rows[a].bar || !rows[b].bar) continue;
    const ga = barGeometry(rows[a].bar, scale);
    const gb = barGeometry(rows[b].bar, scale);
    if (!ga || !gb) continue;
    const x1 = clamp(ga.x + ga.w);
    plan.push({ a, b, x1, xm: clamp(x1 + 8), x2: clamp(gb.x), dashed: Boolean(l.tentative) });
  }
  return plan;
}

// The pieces of the plan inside row `i`: [{pts: [[x, y]…], head: [[x, y]…]|null, dashed}].
export function connectorSegments(plan, i, rowH = ROW_H) {
  const mid = rowH / 2;
  const out = [];
  for (const p of plan) {
    const down = p.b > p.a;
    if (i === p.a) out.push({ pts: [[p.x1, mid], [p.xm, mid], [p.xm, down ? rowH : 0]], head: null, dashed: p.dashed });
    else if (i === p.b) {
      const hx = Math.max(0, p.x2 - ARROW);
      out.push({ pts: [[p.xm, down ? 0 : rowH], [p.xm, mid], [p.x2, mid]], head: [[hx, mid - 3], [p.x2, mid], [hx, mid + 3]], dashed: p.dashed });
    } else if (i > Math.min(p.a, p.b) && i < Math.max(p.a, p.b)) {
      out.push({ pts: down ? [[p.xm, 0], [p.xm, rowH]] : [[p.xm, rowH], [p.xm, 0]], head: null, dashed: p.dashed });
    }
  }
  return out;
}

// ---- the visible range --------------------------------------------------------------------------------------------

// `ms` ± half of `spanMs`: what the chart shows when there is nothing to fit.
export function windowAround(ms, spanMs = 7 * DAY) {
  const c = time(ms) === null ? VIEW_MIN_MS + spanMs : ms;
  return { startMs: c - spanMs / 2, endMs: c + spanMs / 2 };
}

// A range the chart may draw: finite, forward, no wider than MAX_SPAN_MS (narrowed around its centre) and inside
// VIEW_MIN_MS..VIEW_MAX_MS. Anything else gives `fallback`, whatever that is.
export function clampRange(range, fallback = null) {
  const s = time(range?.startMs);
  const e = time(range?.endMs);
  if (s === null || e === null || e - s < 1) return fallback;
  const span = Math.min(e - s, MAX_SPAN_MS);
  const from = span === e - s ? s : s + (e - s) / 2 - span / 2;
  const startMs = Math.max(VIEW_MIN_MS, Math.min(from, VIEW_MAX_MS - span));
  return { startMs, endMs: startMs + span };
}

// What the view shows when it is given nothing it can use: a week from the first date the chart may show (a fresh object
// each time, so no caller can change another's).
const startWindow = () => clampRange(windowAround(VIEW_MIN_MS));

// The window a scale opens on: the fit of its bars, or when there is none (or none usable) the scale's idle span around
// `centre`. The fit is never narrower than the scale's finest view (Roadmap: two weeks, centred on the fit), and the result
// is always inside the view's dates.
export function viewFor(scale, fit, centre) {
  const p = SCALES[scaleOf(scale)];
  const idle = clampRange(windowAround(centre, p.idleMs), clampRange(windowAround(VIEW_MIN_MS, p.idleMs)));
  const ok = clampRange(fit, null);
  if (!ok) return idle;
  const span = ok.endMs - ok.startMs;
  if (span >= p.minMs) return ok;
  const mid = ok.startMs + span / 2;
  return clampRange({ startMs: mid - p.minMs / 2, endMs: mid + p.minMs / 2 }, ok);
}

// zoomRange (1 h floor) held to the view's limits and to the scale's finest view (Sprint: 1 h, Roadmap: 2 weeks, which a
// narrower window widens to). Unusable input gives `fallback`.
export function zoomView(range, factor, anchorMs, fallback = startWindow(), scale = "sprint") {
  const ok = clampRange(range, null);
  if (!ok) return fallback;
  if (typeof factor !== "number" || !Number.isFinite(factor) || factor <= 0) return ok;
  const anchor = time(anchorMs) === null ? ok.startMs + (ok.endMs - ok.startMs) / 2 : anchorMs;
  const z = clampRange(zoomRange(ok, factor, anchor), ok);
  const min = SCALES[scaleOf(scale)].minMs;
  if (z.endMs - z.startMs >= min) return z;
  const mid = (z.startMs + z.endMs) / 2;
  return clampRange({ startMs: mid - min / 2, endMs: mid + min / 2 }, z);
}

// The same span moved by `deltaMs`, held inside the view's dates.
export function panView(range, deltaMs, fallback = startWindow()) {
  const ok = clampRange(range, null);
  if (!ok) return fallback;
  if (typeof deltaMs !== "number" || !Number.isFinite(deltaMs)) return ok;
  // a huge delta pins the view to its limit instead of leaving it where it was
  const d = Math.max(-DATE_LIMIT / 4, Math.min(DATE_LIMIT / 4, deltaMs));
  return clampRange({ startMs: ok.startMs + d, endMs: ok.endMs + d }, ok);
}
