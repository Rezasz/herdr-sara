// The schedule form's rules (design §7, Inspector → Edit schedule): what a form may say and how a valid one lands in the
// store overlay. Pure: no IO, no clock, no Intl. Input is whatever the owner typed, so every scan here is bounded by a cap
// checked first (a date by its length, a dependency list by MAX_DEPS) and no regex runs over text longer than a date.
import { wouldCycle, buildGraph } from "./deps.js";
import { parseLocalTime, parseStamp, formatTime } from "./time.js";

export const MAX_DEPS = 100; // dependencies one task may name through the form
export const MAX_DATE_CHARS = 40; // "2026-12-05 10:00:00 +04:00" is 26
const MAX_ID_CHARS = 40;
const MAX_MS = 8.64e15; // Date's range
const MIN_YEAR = 1971; // the Gantt's range; Date.UTC also folds years 0-99 into the 1900s, so a mistyped "0099" must not get through
const MAX_YEAR = 2200;

const copy = (x) => JSON.parse(JSON.stringify(x));
const isBlank = (v) => v === undefined || v === null || (typeof v === "string" && v.trim() === "");
// A stored time that is a date: a finite number inside Date's range. Anything else (a hand-edited 1e20, NaN) is no date.
export const isDateMs = (x) => typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= MAX_MS;
const FIELDS = { plannedStart: "Planned start", plannedFinish: "Planned finish", earliestStart: "Earliest start" };

// One date field → {ms, error}. Blank is null with no error. A string is read in the project's offset unless it carries
// its own ("2026-12-05 10:00 +04:00"); a number is UTC ms already.
export function parseWhen(value, offsetMin) {
  if (isBlank(value)) return { ms: null, error: null };
  const bad = { ms: null, error: "use YYYY-MM-DD or YYYY-MM-DD HH:mm (project time, or with an offset such as +04:00)" };
  let ms = null;
  // The year is the one the owner typed: converting to UTC first would move 00:00 of 1971 at +14:00 into 1970.
  let year = null;
  if (typeof value === "number") {
    if (isDateMs(value)) {
      ms = value;
      year = new Date(ms).getUTCFullYear();
    }
  } else if (typeof value === "string") {
    if (value.length > MAX_DATE_CHARS) return { ms: null, error: `more than ${MAX_DATE_CHARS} characters` };
    const text = value.trim();
    ms = parseLocalTime(text, offsetMin) ?? parseStamp(text, offsetMin)?.ms ?? null;
    year = Number(text.replace(/[*`]/g, "").trim().slice(0, 4)); // both parsers only accept a text that starts with four digits
  }
  if (ms === null || !Number.isFinite(year)) return bad;
  return year < MIN_YEAR || year > MAX_YEAR ? { ms: null, error: `year ${year} is outside ${MIN_YEAR}-${MAX_YEAR}` } : { ms, error: null };
}

const SEPARATOR = new Set([32, 9, 10, 13, 44, 59]); // space, tab, LF, CR, ",", ";"

// A dependency list as typed ("A-1, A-2") or as an array → {ids, tooMany, tooLong}: distinct, in order, at most MAX_DEPS
// (`tooMany` when more were named). One pass over at most a few hundred ids; a token past MAX_ID_CHARS stops the scan.
export function parseDeps(input) {
  const out = { ids: [], tooMany: false, tooLong: false };
  const add = (raw) => {
    const id = typeof raw === "string" ? raw.trim() : "";
    if (id === "" || out.ids.includes(id)) return true;
    if (id.length > MAX_ID_CHARS) {
      out.tooLong = true;
      return false;
    }
    if (out.ids.length >= MAX_DEPS) {
      out.tooMany = true;
      return false;
    }
    out.ids.push(id);
    return true;
  };
  if (Array.isArray(input)) {
    // at most MAX_DEPS distinct ids matter, but repeats may hide among the first entries: look at a bounded prefix
    const cap = MAX_DEPS * 4 + 1;
    for (let i = 0; i < Math.min(input.length, cap); i++) if (!add(input[i])) return out;
    if (input.length > cap) out.tooMany = true;
    return out;
  }
  if (typeof input !== "string") return out;
  let start = 0;
  for (let i = 0; i <= input.length; i++) {
    if (i < input.length && !SEPARATOR.has(input.charCodeAt(i))) {
      // every char from `start` to here is part of the token, so this one is its 41st
      if (i - start >= MAX_ID_CHARS) {
        out.tooLong = true;
        return out;
      }
      continue;
    }
    if (i > start && !add(input.slice(start, i))) return out;
    start = i + 1;
  }
  return out;
}

// The form's own problems, with no graph: dates, their order, the dependency list's size and a self-link.
function problems(form, taskId, offsetMin) {
  const errors = [];
  const f = form && typeof form === "object" ? form : {};
  const when = {};
  for (const [key, label] of Object.entries(FIELDS)) {
    const r = parseWhen(f[key], offsetMin);
    when[key] = r.ms;
    if (r.error) errors.push(`${label}: ${r.error}`);
  }
  if (when.plannedStart !== null && when.plannedFinish !== null && when.plannedFinish < when.plannedStart) {
    errors.push("Planned finish is before planned start");
  }
  let deps; // undefined: not edited; null: back to the plan's; an array: the owner's set
  if (f.deps === null) deps = null;
  else if (f.deps !== undefined) {
    const d = parseDeps(f.deps);
    if (d.tooMany) errors.push(`Dependencies: more than ${MAX_DEPS} named`);
    if (d.tooLong) errors.push(`Dependencies: an id is longer than ${MAX_ID_CHARS} characters`);
    if (d.ids.includes(taskId)) errors.push(`Dependencies: ${taskId} cannot depend on itself`);
    deps = d.ids;
  }
  return { errors, when, deps };
}

// → {ok, errors}. `graph` is `buildGraph` over every task's edges [dependency, task]; `known` (an iterable of task ids,
// when given) refuses ids that are no task. `deps` left out (or null: "use the plan's") is not checked. A new dependency d
// of the task closes a loop when the task already leads to d: the task's present dependencies are edges into it and
// cannot be part of such a path, so each d is checked on its own against the graph as it stands.
export function validateSchedule(form, graph, taskId, { offsetMin = 0, known = null } = {}) {
  const { errors, deps } = problems(form, taskId, offsetMin);
  if (deps && errors.length === 0) { // an array only: left out and null name nothing
    const g = graph ?? buildGraph([]);
    const ids = known ? new Set(known) : null;
    for (const d of deps) {
      if (ids && !ids.has(d)) errors.push(`Dependencies: ${d} is not a task of this project`);
      else if (d !== taskId && wouldCycle(g, d, taskId)) errors.push(`Dependencies: ${d} would make a loop (${taskId} already leads to ${d})`);
    }
  }
  return { ok: errors.length === 0, errors };
}

// A task id is only ever a key; defineProperty keeps "__proto__" from being the prototype setter.
function setKey(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

const entryId = (e) => e?.taskId ?? e?.task;

// A list or map field of the overlay as the file has it: null or undefined starts empty; any other wrong type is refused
// (the file is the owner's, and rebuilding it would mangle what they wrote by hand).
function field(overlay, name, isRight, what) {
  const v = overlay[name];
  if (v === null || v === undefined) return what === "list" ? [] : {};
  if (!isRight(v)) throw Object.assign(new Error(`The overlay's ${name} field is not a ${what}; nothing was saved`), { refusal: true });
  return v;
}
const isMap = (x) => typeof x === "object" && x !== null && !Array.isArray(x);

// The overlay after saving `form` for `taskId`; the input is not touched. The form is the whole schedule of the task, so
// a blank field clears it; a form without `plannedStart` and `plannedFinish` leaves the task's planned dates alone.
// `deps` left out leaves the store's dependencies alone (the task keeps what its plan says); `null` removes the task's
// store entry, so the plan speaks again; an array, even an empty one, replaces it. Throws on a form that
// `validateSchedule` would refuse for its own fields (the loop check needs the graph, which is validate's), and, with
// `refusal` set, on an overlay whose constraints, dependencies or planned field has the wrong type.
export function applySchedule(overlay, taskId, form, { offsetMin = 0 } = {}) {
  if (typeof taskId !== "string" || taskId === "") throw new Error("applySchedule: no task id");
  const { errors, when, deps } = problems(form, taskId, offsetMin);
  if (errors.length) throw new Error(errors.join("; "));
  const out = copy(overlay ?? {});
  const old = { constraints: field(out, "constraints", Array.isArray, "list"), dependencies: field(out, "dependencies", Array.isArray, "list"), planned: field(out, "planned", isMap, "map") };

  // constraints: {taskId, earliestStart: <UTC ms>}; the model reads the first entry of a task, so no second one stays
  out.constraints = old.constraints.filter((c) => entryId(c) !== taskId);
  if (when.earliestStart !== null) out.constraints.push({ taskId, earliestStart: when.earliestStart });

  // planned: {[taskId]: {start, finish}}, both UTC ms or null; no entry when both are blank
  const f = form && typeof form === "object" ? form : {};
  const keep = f.plannedStart === undefined && f.plannedFinish === undefined;
  const planned = {};
  for (const k of Object.keys(old.planned)) if (k !== taskId || keep) setKey(planned, k, old.planned[k]);
  if (!keep && (when.plannedStart !== null || when.plannedFinish !== null)) setKey(planned, taskId, { start: when.plannedStart, finish: when.plannedFinish });
  out.planned = planned;

  out.dependencies = old.dependencies;
  if (deps !== undefined) {
    out.dependencies = old.dependencies.filter((d) => entryId(d) !== taskId);
    if (deps !== null) out.dependencies.push({ taskId, deps });
  }
  return out;
}

// The form's starting text for a task, in the project's offset: its earliest start and planned dates (both from the
// model) and its dependencies as the list the model shows now. A stored time that is no date reads as blank.
export function scheduleDefaults(task, offsetMin) {
  const at = (ms) => (isDateMs(ms) ? formatTime(ms, offsetMin, "YYYY-MM-DD HH:mm") : "");
  return {
    plannedStart: at(task?.planned?.start),
    plannedFinish: at(task?.planned?.finish),
    earliestStart: at(task?.earliestStart),
    deps: (task?.deps ?? []).map((d) => d.id).join(", "),
  };
}
