// Plan files (design §6.2): the owner's `docs/superpowers/plans/*.md` carry each task's Risk and Depends on. This reads
// the text only; finding the file is adapters/sources.js `findPlanFor`. Pure: nothing here reads a file or the clock.
import { TASK_ID_SOURCE, expandRange, extractTaskIds, parseTaskId } from "./ids.js";

const CODE_LINE = /^\*\*Code:\*\*\s*`?([A-Z][A-Z0-9]{0,5})`?\s*$/;
const CODE_SCAN_LINES = 60; // the Code line sits under the title; no need to read a whole plan to find it
const PAREN_PASSES = 8; // nested parentheses are peeled this deep; more is hostile input

const has = (known, id) => (known instanceof Set ? known.has(id) : known.includes(id));
const plain = (s) => String(s ?? "").replace(/[*~`]/g, "").trim();

// The `**Code:** XX` of a plan, from its first lines; null when it has none.
export function planCode(text) {
  if (typeof text !== "string") return null;
  const lines = text.split(/\r?\n/, CODE_SCAN_LINES);
  for (const line of lines) {
    const m = CODE_LINE.exec(line.trim());
    if (m) return m[1];
  }
  return null;
}

// Same cell rules as core/handoff.js: an escaped pipe stays in its cell.
function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells = [];
  let cell = "";
  for (let k = 0; k < s.length; k++) {
    if (s[k] === "\\" && s[k + 1] === "|") {
      cell += "|";
      k++;
    } else if (s[k] === "|") {
      cells.push(cell.trim());
      cell = "";
    } else cell += s[k];
  }
  cells.push(cell.trim());
  return cells;
}

const isRule = (line) => line.includes("|") && line.includes("-") && /^[\s|:-]+$/.test(line);
const column = (header, re) => header.findIndex((h) => re.test(plain(h)));

// "M3" from a Milestone cell ("M3", "**M5a**"); null for a dash or anything else.
function milestoneOf(cell) {
  const m = /^M(\d+)([a-z]?)\b/i.exec(plain(cell));
  return m ? `M${m[1]}${m[2].toLowerCase()}` : null;
}

// → {code, title, tables: [{rows: [{id, risk, dependsRaw, milestone, superseded, line}]}]}.
// A table counts when it has an `ID` column and a `Risk` or `Depends( on)?` column; the MD plan puts Risk and Depends in
// other positions than the RD plan, so columns are found by header. risk: "security" when the cell says so, else
// "standard" (design §6.2), null when the cell is missing; dependsRaw: the cell as written, null when missing;
// superseded: a struck-through (`~~`) cell. Rows whose first cell is not a task id are skipped; never throws.
export function parsePlan(text) {
  const out = { code: null, title: null, tables: [] };
  if (typeof text !== "string") return out;
  out.code = planCode(text);
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const m = /^#\s+(.+?)\s*$/.exec(line);
    if (m) {
      out.title = m[1];
      break;
    }
  }
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].trim().startsWith("|") || !isRule(lines[i + 1])) continue;
    const header = splitRow(lines[i]);
    let j = i + 2;
    while (j < lines.length && lines[j].trim().startsWith("|")) j++;
    const idCol = column(header, /^id$/i);
    const riskCol = column(header, /^risk$/i);
    const depCol = column(header, /^depends( on)?$/i);
    const mileCol = column(header, /^milestone$/i);
    if (idCol >= 0 && (riskCol >= 0 || depCol >= 0)) {
      const rows = [];
      for (let k = i + 2; k < j; k++) {
        const cells = splitRow(lines[k]);
        const id = plain(cells[idCol]);
        if (!parseTaskId(id)) continue;
        const at = (c) => (c >= 0 && c < cells.length ? cells[c] : null);
        const risk = at(riskCol);
        rows.push({
          id,
          risk: risk === null ? null : /security/i.test(risk) ? "security" : "standard",
          dependsRaw: at(depCol),
          milestone: at(mileCol) === null ? null : milestoneOf(at(mileCol)),
          superseded: cells.some((c) => c.startsWith("~~")),
          line: k + 1,
        });
      }
      out.tables.push({ rows });
    }
    i = j - 1;
  }
  return out;
}

const ID = "[A-Z][A-Z0-9]{0,5}-[A-Z]?\\d+[a-z]{0,2}";
const ID_AND_RANGE = `${TASK_ID_SOURCE}(?:\\.\\.(?:([A-Z][A-Z0-9]{0,5})-)?(\\d+))?`;
// A range written some other way than `RD-3..RD-7` / `RD-3..7`: "RD-3–RD-7", "RD-3 to 7", "RD-3 through RD-7",
// "RD-3-RD-7", and a `..` with a letter tail ("S10-T1..T3"). Read as its two endpoints it would hide the ids between.
const OTHER_RANGE = new RegExp(
  `\\b${ID}\\s*(?:[–—-]|\\b(?:[Tt]o|[Tt]hrough)\\b)\\s*(?:${ID}|\\d+\\b)|\\b${ID}\\.\\.(?!(?:[A-Z][A-Z0-9]{0,5}-)?\\d)`,
);
const ANY_ID = new RegExp(TASK_ID_SOURCE);
const PLUS_DAYS = /\+\s*\d+\s*days?\b/i; // "RD-30 + 7 days": a delay the model cannot place
const NOTHING = /^(?:[—–-]|none|n\/a)?$/i;
const CELL_RANGE_IDS = 1000; // ids one cell may expand its ranges to, in total; past it the cell is unresolved

// One cell, read once: the ids it names (known ones only when `known` is given), its gates, and whether something in it
// could not be placed. Parentheses and code spans are remarks ("RD-14 (was RD-13: …)", "(… before RD-9's Step 6)"),
// so ids inside them are not links. Work is bounded: ids and gates are deduped through Sets, and a cell that expands
// to more than CELL_RANGE_IDS range members stops expanding (a plan cell must never hold Herdr's JS thread). `meter`,
// when given, gains the ids the cell produced in `meter.cost` (a lone id 1, a range its members), so a caller reading
// many cells can bound them all.
// → {ids, gates, unresolved}
export function readDepends(cell, knownIds, meter) {
  const out = { ids: [], gates: [], unresolved: false };
  if (typeof cell !== "string") return out;
  const known = knownIds && !(knownIds instanceof Set) ? new Set(knownIds) : knownIds;
  let s = cell.replace(/`[^`]*`/g, " ");
  for (let pass = 0, prev = null; prev !== s && pass < PAREN_PASSES; pass++) {
    prev = s;
    s = s.replace(/\([^()]*\)/g, " ");
  }
  // "None.", "— (none)": a none word outside the parentheses, and no id anywhere in the cell, is "none"
  const blank = NOTHING.test(plain(s).replace(/[.,;:!\s]+$/, "")) && !ANY_ID.test(cell);
  const gates = new Set();
  for (const m of s.matchAll(/\bM(\d+[a-z]?)\s+gate\b/gi)) gates.add(`M${m[1].toLowerCase()} gate`);
  out.gates = [...gates];
  const placed = s.replace(new RegExp(OTHER_RANGE, "g"), " "); // never read as its endpoints
  if (placed !== s) out.unresolved = true;
  s = placed;
  if (PLUS_DAYS.test(s)) out.unresolved = true;
  const seen = new Set();
  let tokens = 0;
  let expanded = 0;
  for (const m of s.matchAll(new RegExp(ID_AND_RANGE, "g"))) {
    tokens++;
    let ids;
    if (m[4] === undefined) ids = [`${m[1]}-${m[2]}`];
    else {
      ids = expandRange(m[0]);
      if (!ids.length) {
        out.unresolved = true; // a backwards or oversized range
        continue;
      }
      expanded += ids.length;
      if (expanded > CELL_RANGE_IDS) {
        out.unresolved = true;
        break;
      }
    }
    for (const id of ids) {
      if (known && !has(known, id)) out.unresolved = true;
      else if (!seen.has(id)) {
        seen.add(id);
        out.ids.push(id);
      }
    }
  }
  // words and no id or gate ("all above") cannot be read as "none"
  if (!blank && !tokens && !out.gates.length) out.unresolved = true;
  if (meter) meter.cost += tokens + expanded;
  return out;
}

// → {ids, gates}: the task ids a Depends cell names (ranges `RD-12..18` expanded; with `knownIds` only ids that are task
// rows), and its `M\d+ gate` milestones as "M3 gate". Everything else in the cell is prose and is ignored.
export function dependsFromCell(cell, knownIds) {
  const { ids, gates } = readDepends(cell, knownIds);
  return { ids, gates };
}

// True when the cell says something `dependsFromCell` cannot place: an id that is not a task row (it may be open), a
// range that does not expand or is not written `..`, a delay ("+ 7 days"), or words with no id or gate. Then the task's
// dependency set is not known to be complete.
export function dependsUnresolved(cell, knownIds) {
  return readDepends(cell, knownIds).unresolved;
}

// "needs RD-20", "needs RD-3 and RD-4": the one inference taken from a title (design §6.2). Only ids that are task rows
// count.
const NEEDS_LIST = new RegExp(`^(?:${ID})(?:\\.\\.\\d+)?(?:\\s*(?:,|and|&)\\s*(?:${ID})(?:\\.\\.\\d+)?)*`);

// → [{id, raw}] with raw = "needs RD-3 and RD-4"; `selfId` is never its own dependency.
export function titleNeeds(title, known, selfId = null) {
  const out = [];
  const text = String(title ?? "");
  for (const m of text.matchAll(/\b[Nn]eeds?\s+(?=[A-Z])/g)) {
    const list = NEEDS_LIST.exec(text.slice(m.index + m[0].length));
    if (!list) continue;
    const raw = `${m[0].trim()} ${list[0]}`;
    for (const id of extractTaskIds(list[0], known)) {
      if (id !== selfId && !out.some((d) => d.id === id)) out.push({ id, raw });
    }
  }
  return out;
}

// → [{id, source: "title"}]: titleNeeds without the raw text.
export function titleDeps(title, knownIds) {
  return titleNeeds(title, knownIds).map(({ id }) => ({ id, source: "title" }));
}
