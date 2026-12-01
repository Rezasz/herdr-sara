// The report snapshot (design §6.3): a progress report (an HTML file whose scripts declare TASKS, GROUPS, EVENTS and
// the year's `rows`, with .kpi, goals, asks, log and table blocks in its markup) → a validated `sara.snapshot/1` object,
// and a snapshot → the data the Gantt and Overview read.
//
// The report is untrusted text. Nothing here evaluates it: the data arrays are read by a small literal scanner (arrays,
// double-quoted strings, numbers, null/true/false), and each GROUPS predicate must match one of three exact forms.
// Every loop below moves an index forward over the text or counts against a cap, so any input ends in a result or a
// ReportFormatError (a pure function that never returned would freeze Herdr); the caps are named constants.
import { deliveryOf } from "./model.js";
import { parseLocalTime, parseStamp } from "./time.js";

export const SCHEMA = "sara.snapshot/1";

const MAX_REPORT = 4 * 1024 * 1024; // chars; the report is ~52 KB
const MAX_DEPTH = 6; // array nesting in a data literal (rows are depth 2)
const MAX_VALUES = 20000; // values in one data literal
const MAX_GROUPS = 64;
const MAX_GROUP_IDS = 2000;
const MAX_BLOCKS = 500; // kpi / table rows / asks / log items taken from the HTML
const MAX_SCRIPTS = 64;
const MAX_ERRORS = 50;
const MAX_ROWS = 5000; // tasks and events in a snapshot
const EXCERPT = 80;
const DAY_MS = 86_400_000;

const ID_RE = /^[A-Za-z][A-Za-z0-9]{0,11}-[A-Za-z0-9][A-Za-z0-9._]{0,31}$/;
const DATE_RE = /^\d{4}-\d\d-\d\d$/;
const LOCAL_RE = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d)$/;

export class ReportFormatError extends Error {
  constructor(message) {
    super(message);
    this.name = "ReportFormatError";
  }
}

const fail = (message) => {
  throw new ReportFormatError(message);
};
const excerpt = (src, i) => JSON.stringify(src.slice(i, i + EXCERPT).split("\n")[0]);

// ---------------------------------------------------------------------------------------------------------------------
// Data literals

const isWs = (c) => c === " " || c === "\n" || c === "\t" || c === "\r";
function skipWs(src, i) {
  while (i < src.length && isWs(src[i])) i++;
  return i;
}

// A double-quoted string starting at src[i] → {value, end} (end = index after the closing quote).
function readString(src, i, what) {
  if (src[i] !== '"') fail(`${what}: expected a double-quoted string at ${excerpt(src, i)}`);
  let j = i + 1;
  while (j < src.length) {
    const c = src[j];
    if (c === "\\") j += 2;
    else if (c === '"') break;
    else if (c === "\n") fail(`${what}: a string runs past the end of its line`);
    else j++;
  }
  if (j >= src.length) fail(`${what}: unterminated string`);
  let value;
  try {
    value = JSON.parse(src.slice(i, j + 1));
  } catch {
    fail(`${what}: unsupported string escape in ${excerpt(src, i)}`);
  }
  return { value, end: j + 1 };
}

// `src[at]` is the `[` of a data literal. Returns {value, end}. Anything but nested arrays of strings, numbers, null,
// true and false is a ReportFormatError.
function readArray(src, at, what) {
  const budget = { left: MAX_VALUES };
  const read = (i, depth) => {
    i = skipWs(src, i);
    if (--budget.left < 0) fail(`${what}: more than ${MAX_VALUES} values`);
    const c = src[i];
    if (c === '"') return readString(src, i, what);
    if (c === "[") {
      if (depth >= MAX_DEPTH) fail(`${what}: nested deeper than ${MAX_DEPTH}`);
      const items = [];
      i++;
      for (;;) {
        i = skipWs(src, i);
        if (i >= src.length) fail(`${what}: unterminated array`);
        if (src[i] === "]") return { value: items, end: i + 1 };
        const item = read(i, depth + 1);
        items.push(item.value);
        i = skipWs(src, item.end);
        if (src[i] === ",") i++;
        else if (src[i] !== "]") fail(`${what}: expected "," or "]" at ${i < src.length ? excerpt(src, i) : "the end"}`);
      }
    }
    // No leading zeros (`01` is not JSON); whatever JSON.parse still refuses is a ReportFormatError too.
    const lit = /^(?:-?(?:0|[1-9]\d{0,14})(?:\.\d{1,15})?|null|true|false)/.exec(src.slice(i, i + 24));
    if (!lit) fail(`${what}: unsupported value ${i < src.length ? excerpt(src, i) : "at the end"}`);
    let value;
    try {
      value = JSON.parse(lit[0]);
    } catch {
      fail(`${what}: unsupported value ${excerpt(src, i)}`);
    }
    return { value, end: i + lit[0].length };
  };
  return read(at, 0);
}

// The `[` that opens `const NAME = [` in the script text, or fail. A name declared twice (a commented-out copy, a
// decoy) fails too: the scanner would otherwise take the first one and say nothing about the other.
function declaration(js, name, { nested = false } = {}) {
  const re = new RegExp(`\\bconst\\s+${name}\\s*=\\s*\\[${nested ? "\\s*\\[" : ""}`, "g");
  const m = re.exec(js);
  if (!m) fail(`no "const ${name} = [...]" in the report`);
  if (re.exec(js)) fail(`"const ${name} = [...]" is declared more than once in the report`);
  return m.index + m[0].indexOf("[");
}

// The bodies of the report's inline <script> blocks, joined. Text, never run.
function scriptText(html) {
  const out = [];
  let pos = 0;
  while (out.length < MAX_SCRIPTS) {
    const open = html.indexOf("<script", pos);
    if (open < 0) break;
    const gt = html.indexOf(">", open);
    if (gt < 0) break;
    const close = html.indexOf("</script>", gt);
    out.push(html.slice(gt + 1, close < 0 ? html.length : close));
    if (close < 0) break;
    pos = close + 9;
  }
  return out.join("\n");
}

// ---------------------------------------------------------------------------------------------------------------------
// GROUPS: three exact predicate forms, parsed as data and applied here (the snapshot carries id lists, not code).

const ARROW = String.raw`(?:\(\s*id\s*\)|id)\s*=>\s*`;
const STARTS_WITH = new RegExp(String.raw`${ARROW}id\.startsWith\(\s*"([A-Za-z0-9_.-]{1,40})"\s*\)`, "y");
const REGEX_TEST = new RegExp(String.raw`${ARROW}/(\^[A-Za-z0-9_\[\]\\+*?-]{0,80}\$)/\.test\(\s*id\s*\)`, "y");
const INCLUDES_HEAD = new RegExp(String.raw`${ARROW}\[`, "y");
const INCLUDES_TAIL = /\s*\.includes\(\s*id\s*\)/y;
const MAX_QUANTIFIERS = 2; // with ids of at most 44 characters this keeps a hand-made pattern from backtracking badly

function sticky(re, src, i) {
  re.lastIndex = i;
  return re.exec(src);
}

// → {test(id), end}
function readPredicate(src, i) {
  const unsupported = () => fail(`unsupported GROUPS form: ${excerpt(src, i)}`);
  let m = sticky(STARTS_WITH, src, i);
  if (m) {
    const prefix = m[1];
    return { test: (id) => id.startsWith(prefix), end: i + m[0].length };
  }
  m = sticky(REGEX_TEST, src, i);
  if (m) {
    if ((m[1].match(/[+*?]/g) ?? []).length > MAX_QUANTIFIERS) unsupported();
    let re;
    try {
      re = new RegExp(m[1]);
    } catch {
      unsupported();
    }
    return { test: (id) => re.test(id), end: i + m[0].length };
  }
  m = sticky(INCLUDES_HEAD, src, i);
  if (m) {
    const ids = new Set();
    let j = i + m[0].length;
    for (;;) {
      j = skipWs(src, j);
      if (src[j] === "]") break;
      if (src[j] !== '"' || ids.size >= MAX_GROUP_IDS) unsupported();
      const s = readString(src, j, "GROUPS");
      if (!ID_RE.test(s.value)) unsupported();
      ids.add(s.value);
      j = skipWs(src, s.end);
      if (src[j] === ",") j++;
      else if (src[j] !== "]") unsupported();
    }
    const tail = sticky(INCLUDES_TAIL, src, j + 1);
    if (!tail) unsupported();
    return { test: (id) => ids.has(id), end: j + 1 + tail[0].length };
  }
  return unsupported();
}

// `src[at]` is the `[` of GROUPS → [{name, test}]
function readGroups(src, at) {
  const groups = [];
  let i = at + 1;
  for (;;) {
    i = skipWs(src, i);
    if (i >= src.length) fail("GROUPS: unterminated array");
    if (src[i] === "]") return groups;
    if (src[i] !== "[") fail(`GROUPS: expected an entry [name, predicate] at ${excerpt(src, i)}`);
    if (groups.length >= MAX_GROUPS) fail(`GROUPS: more than ${MAX_GROUPS} groups`);
    const name = readString(src, skipWs(src, i + 1), "GROUPS");
    i = skipWs(src, name.end);
    if (src[i] !== ",") fail(`GROUPS: expected "," after the name ${JSON.stringify(name.value)}`);
    i = skipWs(src, i + 1);
    const pred = readPredicate(src, i);
    i = skipWs(src, pred.end);
    if (src[i] !== "]") fail(`GROUPS: expected "]" after the predicate for ${JSON.stringify(name.value)}`);
    groups.push({ name: name.value, test: pred.test });
    i = skipWs(src, i + 1);
    if (src[i] === ",") i++;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// HTML blocks (.kpi, .tbl, .asks, .log): indexOf scans, no regex over report text longer than a tag.

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,6});/gi, (all, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : Number(e.slice(1));
      return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
    }
    return Object.hasOwn(ENTITIES, e.toLowerCase()) ? ENTITIES[e.toLowerCase()] : all;
  });

// Tags removed, entities decoded, whitespace collapsed. A "<" with no ">" after it is text.
function text(html) {
  let out = "";
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) break;
    out += html.slice(i, lt);
    const gt = html.indexOf(">", lt);
    if (gt < 0) {
      i = lt;
      break;
    }
    if (html.startsWith("<br", lt) && gt - lt <= 5 && " />".includes(html[lt + 3])) out += " "; // a line break separates words
    i = gt + 1;
  }
  return decode(out + html.slice(i)).replace(/\s+/g, " ").trim();
}

// The elements `<tag …>…</tag>` found from `from`, one at a time: {attrs, inner, end} or null. `tag` must be followed by
// a space or ">" so `<li` never matches `<link`. No nesting of the same tag is expected inside the blocks read here.
function element(src, tag, from) {
  let at = from;
  for (;;) {
    at = src.indexOf(`<${tag}`, at);
    if (at < 0) return null;
    const next = src[at + tag.length + 1];
    if (next === ">" || next === " " || next === "\n") break;
    at += tag.length + 1;
  }
  const gt = src.indexOf(">", at);
  if (gt < 0) return null;
  const close = src.indexOf(`</${tag}>`, gt);
  if (close < 0) return null;
  return { attrs: src.slice(at + tag.length + 1, gt), inner: src.slice(gt + 1, close), end: close + tag.length + 3 };
}

function elements(src, tag) {
  const out = [];
  let pos = 0;
  while (out.length < MAX_BLOCKS) {
    const el = element(src, tag, pos);
    if (!el) break;
    out.push(el);
    pos = el.end;
  }
  return out;
}

// The markup from `marker` to the next `closer`, or "" when the marker is absent.
function region(html, marker, closer, from = 0) {
  const at = html.indexOf(marker, from);
  if (at < 0) return "";
  const end = html.indexOf(closer, at);
  return html.slice(at, end < 0 ? html.length : end);
}

function kpis(html) {
  const out = [];
  let pos = 0;
  while (out.length < MAX_BLOCKS) {
    const at = html.indexOf('<div class="kpi">', pos);
    if (at < 0) break;
    const end = html.indexOf("</div>", at);
    const chunk = html.slice(at, end < 0 ? html.length : end);
    const label = element(chunk, "span", 0);
    const value = element(chunk, "b", 0);
    const note = element(chunk, "small", 0);
    if (!label || !value || !note) fail(`KPI block ${out.length + 1} lacks its span, b or small`);
    out.push({ label: text(label.inner), value: text(value.inner), note: text(note.inner) });
    pos = at + 17;
  }
  return out;
}

// Each goals row carries the <h3> it sits under (`set`), e.g. "Redesign goals" or "Rules that must never break". Rows
// before the first <h3> get an empty set.
function goals(html) {
  const sec = region(html, 'id="goals"', "</section>");
  const out = [];
  let from = 0;
  let set = "";
  while (out.length < MAX_BLOCKS) {
    const heading = sec.indexOf("<h3", from);
    const body = sec.slice(from, heading < 0 ? sec.length : heading);
    for (const tr of elements(body, "tr")) {
      const cells = elements(tr.inner, "td");
      if (cells.length < 3 || out.length >= MAX_BLOCKS) continue;
      out.push({ goal: text(cells[0].inner), set, status: text(cells[1].inner), note: text(cells[2].inner) });
    }
    if (heading < 0) break;
    const h = element(sec, "h3", heading);
    if (!h) break;
    set = text(h.inner);
    from = h.end;
  }
  return out;
}

// The tables in one section as {columns: [header text], rows: [[cell text]]}. Several tables (Quality has two) are
// merged by column position: headers that differ are joined with " / ", and short rows are padded with "" so every row
// has one cell per column. A section with no table gives {columns: [], rows: []}.
function tables(html, marker) {
  const sec = region(html, marker, "</section>");
  const headers = [];
  const rows = [];
  for (const table of elements(sec, "table")) {
    const head = element(table.inner, "thead", 0);
    const names = head ? elements(head.inner, "th").map((th) => text(th.inner)) : [];
    names.forEach((name, n) => {
      if (n >= MAX_BLOCKS) return;
      headers[n] = headers[n] === undefined || headers[n] === name ? name : `${headers[n]} / ${name}`;
    });
    const body = element(table.inner, "tbody", 0);
    for (const tr of elements(body ? body.inner : table.inner.slice(head ? head.end : 0), "tr")) {
      const cells = elements(tr.inner, "td");
      if (cells.length === 0) continue;
      if (rows.length >= MAX_BLOCKS) fail(`${marker}: more than ${MAX_BLOCKS} table rows`);
      rows.push(cells.map((td) => text(td.inner)));
    }
  }
  const width = Math.max(headers.length, ...rows.map((r) => r.length));
  const columns = Array.from({ length: headers.length ? width : 0 }, (_, n) => headers[n] ?? "");
  if (columns.length === 0 && rows.length > 0) fail(`${marker}: a table with no header`);
  return { columns, rows: rows.map((r) => Array.from({ length: columns.length }, (_, n) => r[n] ?? "")) };
}

function asks(html) {
  const out = [];
  for (const li of elements(region(html, '<ul class="asks"', "</ul>"), "li")) {
    const spans = elements(li.inner, "span");
    if (spans.length < 3) fail(`ask ${out.length + 1} lacks its date, text or recommendation`);
    const body = spans[1].inner;
    const b = element(body, "b", 0);
    out.push({
      date: text(spans[0].inner),
      title: b ? text(b.inner) : "",
      text: text(b ? body.slice(b.end) : body),
      rec: text(spans[2].inner),
    });
  }
  return out;
}

function log(html) {
  const out = [];
  for (const li of elements(region(html, '<ol class="log"', "</ol>"), "li")) {
    const t = element(li.inner, "time", 0);
    if (!t) fail(`log item ${out.length + 1} lacks its <time>`);
    out.push({ time: text(t.inner), text: text(li.inner.slice(t.end)) });
  }
  return out;
}

// "Written <b>2026-12-01 04:59 +04</b>" → "2026-12-01T04:59+04:00"
function writtenAt(html) {
  let pos = 0;
  for (let n = 0; n < 1000; n++) {
    const at = html.indexOf("Written", pos);
    if (at < 0) break;
    const m = /^\s*<b[^>]{0,80}>\s*(\d{4}-\d\d-\d\d) (\d\d:\d\d) ([+-])(\d\d)(?::?(\d\d))?\s*<\/b>/.exec(html.slice(at + 7, at + 160));
    if (m) return `${m[1]}T${m[2]}${m[3]}${m[4]}:${m[5] ?? "00"}`;
    pos = at + 7;
  }
  return fail('no "Written <b>YYYY-MM-DD HH:MM +HH</b>" time in the report');
}

// ---------------------------------------------------------------------------------------------------------------------
// extractReport

const asArray = (v, what) => (Array.isArray(v) ? v : fail(`${what} is not an array`));
const str = (v, what) => (typeof v === "string" ? v : fail(`${what} is not a string`));

// "2026-11-28 06:32" in the report's offset (the Written stamp's) → "2026-11-28T06:32+04:00"; "" → null.
function stampOf(cell, zone, what) {
  const s = str(cell, what);
  if (s === "") return null;
  const m = LOCAL_RE.exec(s);
  const iso = m ? `${m[1]}T${m[2]}${zone}` : null;
  if (!iso || !parseStamp(iso)) fail(`${what}: not a YYYY-MM-DD HH:MM time: ${JSON.stringify(s.slice(0, 30))}`);
  return iso;
}

const dateOf = (cell, what) => {
  const s = str(cell, what);
  if (!DATE_RE.test(s) || parseLocalTime(s, 0) === null) fail(`${what}: not a YYYY-MM-DD date: ${JSON.stringify(s.slice(0, 30))}`);
  return s;
};

export function extractReport(html, { project = "project", file = "report.html", sha256 } = {}) {
  if (typeof html !== "string") fail("the report is not text");
  if (html.length > MAX_REPORT) fail(`the report is over ${MAX_REPORT} characters`);
  const js = scriptText(html);
  const asOf = writtenAt(html);
  const zone = asOf.slice(-6);

  const taskRows = asArray(readArray(js, declaration(js, "TASKS"), "TASKS").value, "TASKS");
  const tasks = taskRows.map((row, n) => {
    const at = `TASKS row ${n + 1}`;
    if (!Array.isArray(row) || row.length !== 6) fail(`${at} is not [id, title, status, started, finished, workstream]`);
    const [id, title, status, started, finished, workstream] = row;
    if (!ID_RE.test(str(id, at))) fail(`${at}: not a task id: ${JSON.stringify(id.slice(0, 30))}`);
    return {
      id,
      title: str(title, at),
      status: str(status, at),
      started: stampOf(started, zone, `${at} started`),
      finished: stampOf(finished, zone, `${at} finished`),
      workstream: str(workstream, at) || null,
      group: null,
    };
  });
  if (new Set(tasks.map((t) => t.id)).size !== tasks.length) fail("TASKS lists an id twice");

  // First matching group wins; a task no predicate matches has no group.
  const groups = readGroups(js, declaration(js, "GROUPS")).map((g) => ({ name: g.name, test: g.test, ids: [] }));
  for (const t of tasks) {
    const g = groups.find((x) => x.test(t.id));
    if (g) {
      g.ids.push(t.id);
      t.group = g.name;
    }
  }

  const events = asArray(readArray(js, declaration(js, "EVENTS"), "EVENTS").value, "EVENTS").map((row, n) => {
    if (!Array.isArray(row) || row.length !== 2) fail(`EVENTS row ${n + 1} is not [time, label]`);
    return { at: stampOf(row[0], zone, `EVENTS row ${n + 1}`) ?? fail(`EVENTS row ${n + 1} has no time`), label: str(row[1], `EVENTS row ${n + 1}`) };
  });

  // The year's rows. A "plan" row that names a task ("MD-12 cleanup (from 8 Dec)") only says when that task may start:
  // it becomes a constraint, and its span is not kept as dates.
  const ids = new Set(tasks.map((t) => t.id));
  const roadmap = [];
  const constraints = [];
  asArray(readArray(js, declaration(js, "rows", { nested: true }), "year rows").value, "year rows").forEach((row, n) => {
    const at = `year row ${n + 1}`;
    if (!Array.isArray(row) || row.length !== 4) fail(`${at} is not [kind, label, start, end]`);
    const [kind, label, start, end] = row.map((v) => str(v, at));
    const named = /^([A-Za-z][A-Za-z0-9]{0,11}-[A-Za-z0-9]{1,8})\b/.exec(label);
    if (kind === "plan" && named && ids.has(named[1])) {
      constraints.push({ task: named[1], earliestStart: dateOf(start, at) });
      return;
    }
    roadmap.push({ kind, label, start: dateOf(start, at), end: dateOf(end, at) });
  });

  return {
    schema: SCHEMA,
    project,
    asOf,
    source: sha256 ? { file, sha256 } : { file },
    tasks,
    groups: groups.map(({ name, ids: members }) => ({ name, ids: members })),
    events,
    roadmap,
    constraints,
    figures: {
      kpis: kpis(html),
      goals: goals(html),
      asks: asks(html),
      log: log(html),
      quality: tables(html, 'id="quality"'),
      remaining: tables(html, 'id="remaining"'),
      risks: tables(html, 'id="risks"'),
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// validateSnapshot

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string";
const validStamp = (v) => isStr(v) && parseStamp(v) !== null; // an explicit offset is required
const validDate = (v) => isStr(v) && DATE_RE.test(v) && parseLocalTime(v, 0) !== null;

export function validateSnapshot(obj) {
  const errors = [];
  const bad = (msg) => {
    if (errors.length < MAX_ERRORS) errors.push(msg);
  };
  if (!isObj(obj)) return { ok: false, errors: ["snapshot is not an object"] };
  if (obj.schema !== SCHEMA) bad(`schema must be "${SCHEMA}"`);
  if (!isStr(obj.project) || obj.project === "") bad("project must be a non-empty string");
  if (!validStamp(obj.asOf)) bad("asOf must be a time with an offset, like 2026-12-01T04:59+04:00");
  if (!isObj(obj.source) || !isStr(obj.source.file)) bad("source.file must be a string");
  else if (obj.source.sha256 !== undefined && !(isStr(obj.source.sha256) && /^[0-9a-f]{64}$/.test(obj.source.sha256))) bad("source.sha256 must be 64 hex digits");

  const list = (name, max = MAX_ROWS) => {
    if (!Array.isArray(obj[name])) {
      bad(`${name} must be an array`);
      return [];
    }
    if (obj[name].length > max) {
      bad(`${name} has more than ${max} entries`);
      return [];
    }
    return obj[name];
  };

  const tasks = list("tasks");
  const ids = new Set();
  const groupOf = new Map();
  tasks.forEach((t, n) => {
    const at = `tasks[${n}]`;
    if (!isObj(t)) return bad(`${at} must be an object`);
    if (!isStr(t.id) || !ID_RE.test(t.id)) bad(`${at}.id is not a task id`);
    else if (ids.has(t.id)) bad(`${at}.id ${t.id} appears twice`);
    else ids.add(t.id);
    if (!isStr(t.title)) bad(`${at}.title must be a string`);
    if (!isStr(t.status)) bad(`${at}.status must be a string`);
    for (const k of ["started", "finished"]) if (t[k] !== null && !validStamp(t[k])) bad(`${at}.${k} must be null or a time with an offset`);
    if (t.workstream !== null && !isStr(t.workstream)) bad(`${at}.workstream must be a string or null`);
    if (t.group !== null && !isStr(t.group)) bad(`${at}.group must be a group name or null`);
    groupOf.set(t.id, t.group);
  });

  const groups = list("groups", MAX_GROUPS);
  const names = new Set();
  const listedIn = new Map(); // task id → the group that lists it first
  groups.forEach((g, n) => {
    const at = `groups[${n}]`;
    if (!isObj(g) || !isStr(g.name) || !Array.isArray(g.ids) || g.ids.length > MAX_ROWS) return bad(`${at} must be {name, ids}`);
    if (names.has(g.name)) bad(`${at}.name ${JSON.stringify(g.name)} appears twice`);
    names.add(g.name);
    for (const id of g.ids) {
      if (!ids.has(id)) bad(`${at} lists ${JSON.stringify(id)}, which is not a task`);
      else if (groupOf.get(id) !== g.name) bad(`${at} lists ${id}, whose group is ${JSON.stringify(groupOf.get(id))}`);
      if (!ids.has(id)) continue;
      // One group per task: an id appears once in one list, so the Gantt's grouping and the Inspector agree.
      if (listedIn.get(id) === g.name) bad(`${at}: ${id} is listed twice in ${JSON.stringify(g.name)}`);
      else if (listedIn.has(id)) bad(`${at}: ${id} is listed in two groups (${JSON.stringify(listedIn.get(id))} and ${JSON.stringify(g.name)})`);
      else listedIn.set(id, g.name);
    }
  });
  for (const [id, g] of groupOf) {
    if (g === null) continue;
    if (!names.has(g)) bad(`task ${id} names an unknown group ${JSON.stringify(g)}`);
    else if (listedIn.get(id) !== g) bad(`task ${id} names group ${JSON.stringify(g)}, which does not list it`);
  }

  list("events").forEach((e, n) => {
    if (!isObj(e) || !validStamp(e.at) || !isStr(e.label)) bad(`events[${n}] must be {at: a time with an offset, label}`);
  });
  list("roadmap").forEach((r, n) => {
    if (!isObj(r) || !isStr(r.kind) || !isStr(r.label) || !validDate(r.start) || !validDate(r.end)) bad(`roadmap[${n}] must be {kind, label, start, end} with YYYY-MM-DD dates`);
    else if (r.end < r.start) bad(`roadmap[${n}] ends before it starts (end ${r.end} is before start ${r.start})`); // YYYY-MM-DD sorts as text
  });
  list("constraints").forEach((c, n) => {
    if (!isObj(c) || !isStr(c.task) || !ids.has(c.task)) bad(`constraints[${n}].task must be a task id in this snapshot`);
    else if (!validDate(c.earliestStart)) bad(`constraints[${n}].earliestStart must be a YYYY-MM-DD date`);
  });

  const f = obj.figures;
  if (!isObj(f)) bad("figures must be an object");
  else {
    const shape = { kpis: ["label", "value", "note"], goals: ["goal", "set", "status", "note"], asks: ["date", "title", "text", "rec"], log: ["time", "text"] };
    for (const [name, keys] of Object.entries(shape)) {
      if (!Array.isArray(f[name]) || f[name].length > MAX_BLOCKS) bad(`figures.${name} must be an array of at most ${MAX_BLOCKS}`);
      else f[name].forEach((row, n) => {
        if (!isObj(row) || !keys.every((k) => isStr(row[k]))) bad(`figures.${name}[${n}] must be {${keys.join(", ")}} strings`);
      });
    }
    // {columns: [header text], rows: [[cell text]]}: every row has one cell per column.
    for (const name of ["quality", "remaining", "risks"]) {
      const t = f[name];
      const strings = (a) => Array.isArray(a) && a.length <= MAX_BLOCKS && a.every(isStr);
      if (!isObj(t) || !strings(t.columns) || !Array.isArray(t.rows) || t.rows.length > MAX_BLOCKS) bad(`figures.${name} must be {columns: [text], rows: [[text]]}`);
      else t.rows.forEach((row, n) => {
        if (!strings(row) || row.length !== t.columns.length) bad(`figures.${name}.rows[${n}] must be one text per column (${t.columns.length})`);
      });
    }
  }
  return { ok: errors.length === 0, errors };
}

// ---------------------------------------------------------------------------------------------------------------------
// snapshotSource

// A validated snapshot → what the views read, in UTC ms. Times carry their own offset; a bare date (a constraint) is
// that day's start in the project's offset. null when the snapshot does not validate.
export function snapshotSource(snapshot, offsetMin) {
  if (!validateSnapshot(snapshot).ok) return null;
  const ms = (s) => (s === null ? null : parseStamp(s, offsetMin).ms);
  const day = (s) => parseLocalTime(s, offsetMin);
  return {
    asOfMs: ms(snapshot.asOf),
    tasks: snapshot.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      status: t.status,
      delivery: deliveryOf(t.status),
      started: ms(t.started),
      finished: ms(t.finished),
      workstream: t.workstream,
      group: t.group,
    })),
    groups: snapshot.groups.map((g) => ({ name: g.name, ids: [...g.ids] })),
    events: snapshot.events.map((e) => ({ ms: ms(e.at), label: e.label, kind: "event" })),
    // `end` is exclusive: the start of the day after the report's last day, in the project's offset, so a one-day row
    // spans 24 hours and the bar reaches the end of its last day.
    roadmap: snapshot.roadmap.map((r) => ({ kind: r.kind, label: r.label, start: day(r.start), end: day(r.end) + DAY_MS })),
    constraints: snapshot.constraints.map((c) => ({ taskId: c.task, earliestStart: day(c.earliestStart) })),
    figures: snapshot.figures,
  };
}
