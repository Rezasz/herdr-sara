// Fixed-offset time helpers. The mod runtime has no Intl and no IANA zone database, so a project's zone is a fixed
// offset in minutes (no DST). Data is stored as UTC ms; callers pass `offsetMin` and never read a clock here.

const MIN = 60000;
const DAY = 86400000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const ZONES = { UTC: 0, "Etc/UTC": 0, GMT: 0 };

const pad = (n, w = 2) => String(n).padStart(w, "0");

export function zoneOffset(name) {
  if (typeof name !== "string") return null;
  const key = name.trim();
  if (Object.hasOwn(ZONES, key)) return ZONES[key];
  const m = /^(?:UTC|GMT)?([+-])(\d\d):?(\d\d)?$/.exec(key);
  return m ? offsetFromParts(m[1], m[2], m[3]) : null;
}

function offsetFromParts(sign, hh, mm) {
  const h = Number(hh);
  const mi = mm ? Number(mm) : 0;
  if (h > 14 || mi > 59) return null;
  return (sign === "-" ? -1 : 1) * (h * 60 + mi);
}

export function offsetLabel(offsetMin) {
  const abs = Math.abs(offsetMin);
  return `UTC${offsetMin < 0 ? "-" : "+"}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// Wall-clock fields → UTC ms at `offsetMin`; null when a field is out of range (30 Feb, month 13, 25:00).
function fromFields(y, mo, d, h, mi, s, offsetMin) {
  if (mo < 1 || mo > 12 || d < 1 || h > 23 || mi > 59 || s > 59) return null;
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  if (new Date(wall).getUTCDate() !== d) return null;
  return wall - offsetMin * MIN;
}

const clean = (s) => String(s).replace(/[*`]/g, "").trim();

// "2026-11-28 06:32" in the project's offset → ms. Blank cells ("", "-", "—") are null, as is anything unreadable.
export function parseLocalTime(text, offsetMin) {
  if (typeof text !== "string") return null;
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[ T](\d\d):(\d\d)(?::(\d\d))?)?$/.exec(clean(text));
  if (!m) return null;
  return fromFields(+m[1], +m[2], +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0), offsetMin);
}

// A stamp that carries its own offset ("2026-12-01 04:59 +04", "+0400", "+04:00", ISO, Z) → {ms, offsetMin}.
// Without an offset there is nothing to anchor it to: null unless the caller gives `defaultOffsetMin`.
export function parseStamp(text, defaultOffsetMin) {
  if (typeof text !== "string") return null;
  const m = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d)(?:\.\d+)?)?\s*(?:(Z)|([+-])(\d\d)(?::?(\d\d))?)?$/.exec(clean(text));
  if (!m) return null;
  let offsetMin = defaultOffsetMin;
  if (m[7]) offsetMin = 0;
  else if (m[8]) offsetMin = offsetFromParts(m[8], m[9], m[10]);
  if (typeof offsetMin !== "number") return null;
  const ms = fromFields(+m[1], +m[2], +m[3], +m[4], +m[5], +(m[6] ?? 0), offsetMin);
  return ms === null ? null : { ms, offsetMin };
}

// Tokens: YYYY MM DD D HH mm ss MMM ddd. Anything else is copied as is.
export function formatTime(ms, offsetMin, pattern) {
  const d = new Date(ms + offsetMin * MIN);
  const parts = {
    YYYY: pad(d.getUTCFullYear(), 4),
    MMM: MONTHS[d.getUTCMonth()],
    MM: pad(d.getUTCMonth() + 1),
    ddd: DAYS[d.getUTCDay()],
    DD: pad(d.getUTCDate()),
    D: String(d.getUTCDate()),
    HH: pad(d.getUTCHours()),
    mm: pad(d.getUTCMinutes()),
    ss: pad(d.getUTCSeconds()),
  };
  return pattern.replace(/YYYY|MMM|MM|ddd|DD|D|HH|mm|ss/g, (t) => parts[t]);
}

export function startOfDay(ms, offsetMin) {
  const wall = ms + offsetMin * MIN;
  return wall - (((wall % DAY) + DAY) % DAY) - offsetMin * MIN;
}

export function elapsedLabel(ms) {
  const total = Math.floor(Math.max(0, ms) / MIN);
  if (total < 60) return `${total}m`;
  const hours = Math.floor(total / 60);
  if (hours < 24) return `${hours}h ${pad(total % 60)}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
