// Needs-you queue: waiting sessions ∪ open owner items (HANDOFF Needs-you). Pure: `now` is an argument.
// A row exists while its reason holds: a glance or focus changes Herdr's status, never `session.waiting`, and this
// module reads only `waiting`, `waitSinceMs` and `wfc` from a session (never Herdr's agent status).
//
// Row = { key, kind: "session"|"owner", projectId, taskKey, sinceMs, ageMs, reasons: [string],
//         sessions: [{session, waiting, sinceMs, ageMs}], items: [{item, projectId, dateMs, ageMs}] }
// kind "session" = at least one waiting session (these come first); reasons = each waiting kind, then "decision".
// counts: total = rows; sessions = session rows; decisions = owner-only rows, so the split adds up to the total.

const MIN = 60_000;

// "2026-11-30", "2026-11-30 09:30", "2026-11-30T09:30:00+0400", "…Z"; bare times use the project offset.
function dateMs(date, offsetMin) {
  if (typeof date === "number") return Number.isFinite(date) ? date : null;
  if (typeof date !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?\s*(Z|[+-]\d{2}:?\d{2})?$/.exec(date.trim());
  if (!m) return null;
  const [, y, mo, d, h = "0", mi = "0", s = "0", zone] = m;
  const utc = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s));
  let off = offsetMin ?? 0;
  if (zone === "Z") off = 0;
  else if (zone) {
    const digits = zone.replace(":", "");
    off = (digits[0] === "-" ? -1 : 1) * (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5)));
  }
  return utc - off * MIN;
}

// overlays: {<projectId>: {defers: [...]}} or [{defers: [...]}]; a defer is {sessionId, since, reason, ms}.
function deferredSet(overlays) {
  const out = new Set();
  const list = Array.isArray(overlays) ? overlays : Object.values(overlays ?? {});
  for (const ov of list) {
    for (const d of ov?.defers ?? []) {
      if (d && d.sessionId != null && d.since != null) out.add(`${d.sessionId}\0${d.since}`);
    }
  }
  return out;
}

const hasBlocks = (item) => (Array.isArray(item.blocks) ? item.blocks.length > 0 : Boolean(item.blocks));

export function buildQueue({ projects = [], sessions = [], overlays = {}, now }) {
  const deferred = deferredSet(overlays);
  const rows = new Map(); // row key → row

  const rowFor = (key, taskKey, projectId) => {
    let row = rows.get(key);
    if (!row) {
      row = { key, kind: "owner", projectId, taskKey, sinceMs: now, ageMs: 0, reasons: [], sessions: [], items: [] };
      rows.set(key, row);
    }
    return row;
  };

  // Waiting sessions. One row per task key; sessions without a task stand alone.
  for (const s of sessions) {
    if (!s || !s.waiting) continue;
    // a defer hides Asked rows only; Permission and Question leave when WFC leaves `waiting` (design §6.6)
    if (s.waiting === "asked" && s.wfc && deferred.has(`${s.wfc.sessionId}\0${s.wfc.since}`)) continue;
    const sinceMs = Number.isFinite(s.waitSinceMs) ? s.waitSinceMs : Number.isFinite(s.wfc?.since) ? s.wfc.since : now;
    // An unjoined record has no address and its session id can repeat (a resumed session in two windows): it is keyed
    // by session id and pid, under its own prefix so it never meets an address.
    // Two records can still share a session id and pid (a stale file beside a fresh one): the second is its own row, `#2`.
    let key = s.taskKey ?? (s.address ? `session:${s.address}` : s.wfc ? `session:wfc:${s.wfc.sessionId}:${s.wfc.pid}` : `session:#${rows.size}`);
    if (!s.taskKey && !s.address && s.wfc && rows.has(key)) {
      let n = 2;
      while (rows.has(`${key}#${n}`)) n++;
      key = `${key}#${n}`;
    }
    const row = rowFor(key, s.taskKey ?? null, s.projectId ?? null);
    row.kind = "session";
    row.sessions.push({ session: s, waiting: s.waiting, sinceMs, ageMs: Math.max(0, now - sinceMs) });
  }
  for (const row of rows.values()) {
    row.sessions.sort((a, b) => a.sinceMs - b.sinceMs);
    row.sinceMs = row.sessions[0].sinceMs;
  }

  // Open owner items: onto the row of their task when there is one, else a row of their own.
  for (const p of projects) {
    for (const item of p.needs ?? []) {
      if (!item || item.done) continue;
      const at = dateMs(item.date, p.tz?.offsetMin);
      const keys = (item.taskIds ?? []).map((id) => `${p.id}:${id}`);
      const key = keys.find((k) => rows.has(k)) ?? keys[0] ?? `item:${p.id}:${item.key}`;
      const row = rowFor(key, keys[0] ? key : null, p.id);
      row.items.push({ item, projectId: p.id, dateMs: at, ageMs: at == null ? null : Math.max(0, now - at) });
    }
  }

  const list = [...rows.values()];
  for (const row of list) {
    row.items.sort((a, b) => Number(hasBlocks(b.item)) - Number(hasBlocks(a.item)) || (a.dateMs ?? Infinity) - (b.dateMs ?? Infinity));
    if (row.kind === "owner") {
      const dated = row.items.map((x) => x.dateMs).filter((x) => x != null);
      row.sinceMs = dated.length ? Math.min(...dated) : null;
    }
    row.ageMs = row.sinceMs == null ? null : Math.max(0, now - row.sinceMs);
    row.reasons = [...new Set(row.sessions.map((x) => x.waiting)), ...(row.items.length ? ["decision"] : [])];
  }

  const sessionRows = list.filter((r) => r.kind === "session").sort((a, b) => a.sinceMs - b.sinceMs || (a.key < b.key ? -1 : 1));
  const ownerRows = list
    .filter((r) => r.kind === "owner")
    .sort(
      (a, b) =>
        Number(b.items.some((x) => hasBlocks(x.item))) - Number(a.items.some((x) => hasBlocks(x.item))) ||
        (a.sinceMs ?? Infinity) - (b.sinceMs ?? Infinity) ||
        (a.key < b.key ? -1 : 1),
    );
  const out = [...sessionRows, ...ownerRows];
  return { rows: out, counts: { total: out.length, decisions: ownerRows.length, sessions: sessionRows.length } };
}
