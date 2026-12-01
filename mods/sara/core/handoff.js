// HANDOFF.md parser (design §6.2). Pure: text and a project offset in, plain data out. Anything inside the sections
// Sara reads that it cannot place is counted in `unparsed`, never dropped silently.
import { parseLocalTime, parseStamp } from "./time.js";
import { extractTaskIds } from "./ids.js";

const STATUSES = new Set(["todo", "active", "review", "fix", "blocked", "done"]);
const BLANK_CELL = /^(?:|-|—|–|n\/a|none|tbd|\?)$/i;
// Italic placeholders ("_(Nothing …)_", "*(Nothing …)*"), HTML comments and rules are not content. Any other
// bullet, "* Approve *now*" included, is counted in `unparsed`.
const IGNORABLE = /^(?:<!--.*-->|_\(.*\)_|\*\(.*\)\*|---+|\*\*\*+)$/;
const ROW_ID = /^([A-Z][A-Z0-9]{0,5}-[A-Z]?\d+[a-z]{0,2})(\.\.(?:[A-Z][A-Z0-9]{0,5}-)?\d+)?(?=$|[\s(:,;—–-])/;

// djb2 over UTF-16 code units, 32-bit, as hex.
export function djb2(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (Math.imul(h, 33) + s.charCodeAt(i)) >>> 0;
  return h.toString(16);
}

function utf8Length(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c < 0xdc00 && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

const strip = (s) => String(s).replace(/[*`]/g, "").trim();

function parseFrontMatter(lines) {
  const fm = {};
  if (lines[0]?.trim() !== "---") return { fm, next: 0 };
  const end = lines.findIndex((l, i) => i > 0 && l.trim() === "---");
  if (end < 0) return { fm, next: 0 };
  for (let i = 1; i < end; i++) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    let v = m[2].trim();
    const q = /^(["'])(.*?)\1/.exec(v);
    v = q ? q[2] : v.replace(/\s+#(?:\s.*)?$/, "").trim();
    fm[m[1]] = v;
  }
  return { fm, next: end + 1 };
}

function sectionKind(heading) {
  const h = heading.toLowerCase();
  if (/needs you/.test(h)) return "needs";
  if (/follow-?\s?ups?/.test(h)) return "followups";
  if (/\btasks?\b/.test(h)) return "tasks";
  return "other";
}

// The last "(recommend… )" clause (balanced parentheses), else the last "recommendation:" text.
function recommendationOf(text) {
  let at = -1;
  for (const m of text.matchAll(/\(\s*recommend/gi)) at = m.index;
  let end = -1;
  if (at >= 0) {
    let depth = 0;
    end = text.length;
    for (let k = at; k < text.length; k++) {
      if (text[k] === "(") depth++;
      else if (text[k] === ")" && --depth === 0) {
        end = k;
        break;
      }
    }
    const inner = text
      .slice(at + 1, end)
      .replace(/^\s*recommend(?:ations?|ed|s)?\s*:?\s*/i, "")
      .trim();
    if (inner) return inner;
  }
  let colon = null;
  for (const m of text.matchAll(/\brecommendations?\s*:\s*/gi)) if (m.index > end) colon = m;
  if (colon) return text.slice(colon.index + colon[0].length).trim() || null;
  return null;
}

function blocksOf(text) {
  const out = [];
  for (const m of text.matchAll(/·\s*blocks?\s*:?\s+([^·(]*)/gi)) {
    for (const id of extractTaskIds(m[1])) if (!out.includes(id)) out.push(id);
  }
  return out;
}

function parseAnswer(raw, offsetMin) {
  const a = raw.replace(/^\s*→\s*/, "").trim();
  if (!a) return { answeredAt: null, answer: null };
  const m = /^ANSWERED\s+(\d{4}-\d\d-\d\d)(?:\s+(\d\d:\d\d))?\s*([+-]\d\d(?::?\d\d)?)?\s*:\s*(.*)$/i.exec(a);
  if (!m) return { answeredAt: null, answer: a };
  const wall = `${m[1]} ${m[2] ?? "00:00"}`;
  const answeredAt = m[3] ? (parseStamp(`${wall} ${m[3]}`)?.ms ?? null) : parseLocalTime(wall, offsetMin);
  return { answeredAt, answer: m[4].trim() };
}

function buildNeed(cur, offsetMin, file) {
  const dm =
    /^\**\s*(\d{4}-\d\d-\d\d)(?:\s+\d\d:\d\d)?\s*\**\s*(?:[·•|]|[-–—:](?=\s))\s*(.*)$/.exec(cur.head) ??
    /^\**\s*(\d{4}-\d\d-\d\d)\s*\**\s+(.*)$/.exec(cur.head);
  const date = dm ? dm[1] : null;
  const segs = [dm ? dm[2] : cur.head, ...cur.segs];
  const textParts = [];
  const answerParts = [];
  // A line that starts with "→" opens the answer only on a closed item (on an open one it is wrapped text) and takes
  // every later line. An inline " → ANSWERED …" clause, which SA-18 appends to the checkbox line, takes only the rest
  // of its own line: the item's later lines are still its text.
  let answerMode = false;
  for (const seg of segs) {
    if (answerMode) answerParts.push(seg);
    else if (cur.done && seg.startsWith("→")) {
      answerMode = true;
      answerParts.push(seg);
    } else {
      const at = seg.search(/\s→\s*ANSWERED\b/i);
      if (at < 0) textParts.push(seg);
      else {
        textParts.push(seg.slice(0, at));
        answerParts.push(seg.slice(at));
      }
    }
  }
  const text = textParts.join(" ").trim();
  const { answeredAt, answer } = parseAnswer(answerParts.join(" "), offsetMin);
  return {
    key: djb2(`${date ?? ""}|${text.slice(0, 80)}`),
    // a line left unticked that already carries its ANSWERED clause is answered: the answer is on record (SA-29)
    done: cur.done || answerParts.length > 0,
    date,
    text,
    recommendation: recommendationOf(text),
    answeredAt,
    answer,
    taskIds: extractTaskIds(text),
    blocks: blocksOf(text),
    source: { file, line: cur.line },
  };
}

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

const isSeparator = (line) => /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/.test(line.trim()) && line.includes("-");

// The paragraph above a table names its plan "<Name> (code XX)". Walk up to the previous table or `#`/`##`
// heading, take the nearest paragraph that carries "(code XX)", else the nearest paragraph.
function preambleFor(lines, tableStart) {
  const paragraphs = [];
  let para = [];
  const flush = () => {
    if (para.length) paragraphs.push(para.reverse());
    para = [];
  };
  for (let j = tableStart - 1; j >= 0 && j >= tableStart - 40; j--) {
    const t = lines[j].trim();
    if (t.startsWith("|") || /^#{1,2}\s/.test(t)) break;
    if (!t) flush();
    else if (/^#{3,}\s/.test(t)) {
      para.push(t.replace(/^#+\s*/, ""));
      flush();
    } else para.push(t);
  }
  flush();
  const joined = paragraphs.map((p) => p.join(" ").replace(/\s+/g, " "));
  const chosen = joined.find((p) => /\(code\s+[A-Z]/.test(strip(p))) ?? joined[0] ?? "";
  const plain = chosen.replace(/^[-*+]\s+/, "").replace(/\*\*/g, "");
  const head = /^(.*?)\s*\(code\s+([A-Z][A-Z0-9]*)\)/.exec(plain);
  const pick = (kw) => new RegExp(`\\b${kw}\\s*[:=]?\\s*\`([^\`]+)\``, "i").exec(plain)?.[1] ?? null;
  const paths = [...plain.matchAll(/`([^`]+)`/g)].map((m) => m[1]);
  return {
    name: head && head[1].trim() ? head[1].trim() : null,
    code: head ? head[2] : null,
    specPath: pick("spec(?:ification)?") ?? paths.find((p) => p.includes("/specs/")) ?? null,
    planPath: pick("plan") ?? paths.find((p) => p.includes("/plans/")) ?? null,
    branch: pick("branch"),
    worktree: pick("worktrees?"),
  };
}

function columnIndex(header, re) {
  return header.findIndex((h) => re.test(strip(h)));
}

export function parseHandoff(text, { offsetMin = 0, file = null } = {}) {
  const src = typeof text === "string" ? text : "";
  const lines = src.split(/\r?\n/);
  const { fm: frontMatter, next } = parseFrontMatter(lines);
  let unparsed = 0;

  // Pass 1: fences and sections. Fenced lines belong to nothing.
  const fenced = new Array(lines.length).fill(false);
  const sectionAt = new Array(lines.length).fill(null);
  const isHeading = new Array(lines.length).fill(false);
  let fence = false;
  let section = null;
  for (let i = next; i < lines.length; i++) {
    const t = lines[i];
    if (/^\s*(?:```|~~~)/.test(t)) {
      fence = !fence;
      fenced[i] = true;
    } else if (fence) fenced[i] = true;
    else {
      const h = /^(#{1,6})\s+(.*)$/.exec(t);
      if (h) {
        isHeading[i] = true;
        if (h[1].length === 1) section = null;
        else if (h[1].length === 2) section = sectionKind(h[2]);
      }
    }
    sectionAt[i] = section;
  }
  const live = (i) => !fenced[i] && !isHeading[i];

  // Pass 2: Needs you and Follow-ups, line by line.
  const needs = [];
  const followups = [];
  let needCur = null;
  let fuCur = null;
  const endNeed = () => {
    if (needCur) needs.push(buildNeed(needCur, offsetMin, file));
    needCur = null;
  };
  const endFollowup = () => {
    if (!fuCur) return;
    const t = fuCur.segs.join(" ").trim();
    followups.push({ id: `f${djb2(t.slice(0, 80))}`, text: t });
    fuCur = null;
  };
  for (let i = next; i < lines.length; i++) {
    const line = lines[i];
    if (fenced[i] || isHeading[i]) {
      endNeed();
      endFollowup();
      continue;
    }
    const kind = sectionAt[i];
    if (kind !== "needs" && kind !== "followups") {
      endNeed();
      endFollowup();
      continue;
    }
    const t = line.trim();
    if (!t || t.startsWith("|")) continue; // table rows are counted by pass 3
    const indented = /^\s/.test(line);
    if (kind === "needs") {
      const start = /^[-*]\s+\[([ xX])\]\s*(.*)$/.exec(line);
      if (start) {
        endNeed();
        needCur = { done: start[1] !== " ", head: start[2].trim(), segs: [], line: i + 1 };
      } else if ((indented || t.startsWith("→")) && needCur) needCur.segs.push(t);
      else if (IGNORABLE.test(t)) continue;
      else {
        endNeed();
        unparsed++;
      }
    } else {
      const bullet = /^(?:[-*+]|\d+[.)])\s+(.*)$/.exec(line);
      if (bullet) {
        endFollowup();
        fuCur = { segs: [bullet[1].trim()] };
      } else if (indented && fuCur) fuCur.segs.push(t);
      else if (IGNORABLE.test(t)) continue;
      else {
        endFollowup();
        unparsed++;
      }
    }
  }
  endNeed();
  endFollowup();

  // Pass 3: tables.
  const tables = [];
  for (let i = next; i < lines.length; i++) {
    if (fenced[i] || !lines[i].trim().startsWith("|")) continue;
    let end = i;
    while (end + 1 < lines.length && !fenced[end + 1] && lines[end + 1].trim().startsWith("|")) end++;
    const block = lines.slice(i, end + 1);
    const kind = sectionAt[i];
    const header = splitRow(block[0]);
    const idCol = columnIndex(header, /^(?:task\s+)?id$/i);
    const statusCol = columnIndex(header, /^status$/i);
    if (kind === "tasks" && block.length >= 2 && isSeparator(block[1]) && idCol >= 0 && statusCol >= 0) {
      const titleCol = columnIndex(header, /^(?:task|title|name|description)$/i);
      const startedCol = columnIndex(header, /^(?:started|start)$/i);
      const finishedCol = columnIndex(header, /^(?:finished|finish|ended|end)$/i);
      const time = (cells, col) => {
        if (col < 0 || col >= cells.length) return null;
        const c = strip(cells[col]);
        if (BLANK_CELL.test(c)) return null;
        const ms = parseStamp(c)?.ms ?? parseLocalTime(c, offsetMin);
        if (ms === null) unparsed++; // the row stays, the unreadable cell is counted
        return ms;
      };
      const rows = [];
      for (let j = 2; j < block.length; j++) {
        const cells = splitRow(block[j]);
        const id = cells.length > Math.max(idCol, statusCol) ? ROW_ID.exec(strip(cells[idCol])) : null;
        if (!id) {
          unparsed++;
          continue;
        }
        const status = strip(cells[statusCol]);
        rows.push({
          id: id[0],
          title: titleCol >= 0 && titleCol < cells.length ? cells[titleCol] : "",
          status: STATUSES.has(status.toLowerCase()) ? status.toLowerCase() : status,
          started: time(cells, startedCol),
          finished: time(cells, finishedCol),
          range: id[2] !== undefined,
          line: i + 1 + j,
        });
      }
      tables.push({ preamble: preambleFor(lines, i), rows });
    } else if (kind === "tasks" || kind === "needs" || kind === "followups") {
      unparsed += block.filter((l) => !isSeparator(l)).length;
    }
    i = end;
  }

  return { frontMatter, needs, tables, followups, sizeBytes: utf8Length(src), unparsed };
}
