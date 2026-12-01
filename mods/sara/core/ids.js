// Task ids as HANDOFF tables and plans write them: RD-3, MD-8a, S10-T8b; ranges RD-25..31.

export const TASK_ID_SOURCE = String.raw`\b([A-Z][A-Z0-9]{0,5})-([A-Z]?\d+[a-z]{0,2})\b`;

const ID_RE = /^([A-Z][A-Z0-9]{0,5})-([A-Z]?)(\d+)([a-z]{0,2})$/;
// Branch → id, from the profile (case-insensitive). `wt-` is a worktree prefix, `rt4/CV-1` keeps only the last part.
const BRANCH_RE = /(?:^|\/)(?:wt-)?([a-z]{1,5}\d*)-?([a-z]?\d+[a-z]{0,2})$/i;
const MAX_RANGE = 1000;

// `pre` (the letter in S10-T8b) is present only when the id has one, so ordinary ids are exactly {code, num, suffix}.
export function parseTaskId(s) {
  if (typeof s !== "string") return null;
  const m = ID_RE.exec(s);
  if (!m) return null;
  const id = { code: m[1], num: Number(m[3]), suffix: m[4] };
  if (m[2]) id.pre = m[2];
  return id;
}

export function formatTaskId({ code, pre = "", num, suffix = "" }) {
  return `${code}-${pre}${num}${suffix}`;
}

// RD-2 < RD-10; MD-8 < MD-8a < MD-9. Ids that do not parse sort after every id that does.
export function compareTaskIds(a, b) {
  const x = parseTaskId(a);
  const y = parseTaskId(b);
  if (!x || !y) {
    if (x) return -1;
    if (y) return 1;
    return String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0;
  }
  const cmp = (p, q) => (p < q ? -1 : p > q ? 1 : 0);
  return cmp(x.code, y.code) || cmp(x.pre ?? "", y.pre ?? "") || cmp(x.num, y.num) || cmp(x.suffix, y.suffix);
}

// "RD-25..31" or "RD-25..RD-31" → every id; a lone id → [id]; anything else, a backwards range, or one wider than
// 1000 → [] (a hostile "RD-1..99999999" must not allocate).
export function expandRange(text) {
  if (typeof text !== "string") return [];
  const m = /^([A-Z][A-Z0-9]{0,5})-(\d+)(?:\.\.(?:([A-Z][A-Z0-9]{0,5})-)?(\d+))?$/.exec(text.trim());
  if (!m) return [];
  if (m[4] === undefined) return [`${m[1]}-${m[2]}`];
  if (m[3] !== undefined && m[3] !== m[1]) return [];
  const from = Number(m[2]);
  const to = Number(m[4]);
  if (to < from || to - from >= MAX_RANGE) return [];
  const out = [];
  for (let n = from; n <= to; n++) out.push(`${m[1]}-${n}`);
  return out;
}

const has = (known, id) => (known instanceof Set ? known.has(id) : known.includes(id));

// Every id in `text`, in first-seen order, ranges expanded, duplicates dropped; with `known`, only ids in it.
export function extractTaskIds(text, known) {
  if (typeof text !== "string" || !text) return [];
  const re = new RegExp(`${TASK_ID_SOURCE}(?:\\.\\.(?:([A-Z][A-Z0-9]{0,5})-)?(\\d+))?`, "g");
  const out = [];
  const seen = new Set();
  for (const m of text.matchAll(re)) {
    const ids = m[4] === undefined ? [`${m[1]}-${m[2]}`] : expandRange(m[0]);
    for (const id of ids) {
      if (seen.has(id) || (known && !has(known, id))) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

// `rd-15` → RD-15, `wt-s10-t1h` → S10-T1h, `rt4/CV-1` → CV-1; null when the branch holds no id or, given `known`
// (a Set or array of ids from the Tasks tables), when the id is not in it.
export function branchToTaskId(branch, known) {
  if (typeof branch !== "string") return null;
  const m = BRANCH_RE.exec(branch);
  if (!m) return null;
  const tail = /^([a-z]?)(\d+)([a-z]{0,2})$/i.exec(m[2]);
  if (!tail) return null;
  const id = `${m[1].toUpperCase()}-${tail[1].toUpperCase()}${tail[2]}${tail[3].toLowerCase()}`;
  if (!parseTaskId(id)) return null;
  if (known && !has(known, id)) return null;
  return id;
}
