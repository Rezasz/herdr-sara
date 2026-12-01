// Widget For Claude (WFC) records, read-only. Pure: no IO, no clock (the caller passes ps rows and `now`).
// A record's `message` and `action` hold transcript text and the live tool command: `message` is read once to compute
// `asksQuestion` and dropped, `action` is never read, and neither name appears in anything returned from here.

const SLACK_MS = 2000; // ps etime has 1 s resolution and the caller derives startMs from `now`

const baseName = (p) => {
  const s = String(p).replace(/\/+$/, "");
  return s.slice(s.lastIndexOf("/") + 1);
};

const text = (v) => (typeof v === "string" && v !== "" ? v : null);

// "…?" after trailing whitespace and the closers *_)"'` are stripped. Checked in memory; only the boolean survives.
function endsWithQuestion(message) {
  if (typeof message !== "string") return false;
  return message.replace(/[\s*_)"'`]+$/u, "").endsWith("?");
}

// `home` is the owner's home folder. Without it the config folder's parent stands in for it, which gives the same
// labels for the standard layout (`<home>/.claude`). `names` ({"~/.claude-work": "work"}, from parseAccountNames) names
// other config folders; a folder with no name shows as itself.
export function accountOf(configDir, home, names = null) {
  const dir = text(configDir);
  if (!dir) return null;
  const d = dir.replace(/\/+$/, "");
  const h = (text(home) ?? d.slice(0, Math.max(d.lastIndexOf("/"), 0))).replace(/\/+$/, "");
  for (const [folder, name] of Object.entries(names ?? {})) {
    if (folder.replace(/^~(?=\/)/, h).replace(/\/+$/, "") === d) return name;
  }
  if (d === `${h}/.claude`) return "main";
  return baseName(d);
}

const ACCOUNT_NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/;

// The optional data/accounts.json, {"<config folder, ~/ allowed>": "<name>"} → a clean map. Never throws: a missing or
// malformed file names nothing, and an entry whose folder or name doesn't fit is dropped on its own.
export function parseAccountNames(raw) {
  let obj;
  try {
    obj = typeof raw === "string" ? JSON.parse(raw) : null;
  } catch {
    return {};
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out = {};
  for (const [folder, name] of Object.entries(obj)) {
    if (/^~?\/[^\0]{1,400}$/.test(folder) && typeof name === "string" && ACCOUNT_NAME.test(name)) out[folder] = name;
  }
  return out;
}

// → {session} or {error: <e.name>}. A bad record is described by an error name only: V8's JSON errors quote the
// input, which here may hold a transcript line.
export function tryParseWfcRecord(raw, fileName, home = null, names = null) {
  const name = String(fileName ?? "");
  if (!name.endsWith(".json")) return { error: "NotJson" };
  let r;
  try {
    r = JSON.parse(raw);
  } catch (e) {
    return { error: e && typeof e.name === "string" ? e.name : "Error" };
  }
  if (!r || typeof r !== "object" || Array.isArray(r)) return { error: "NotObject" };
  if (typeof r.state !== "string" || r.state === "") return { error: "NoState" };
  const since = typeof r.since === "string" ? Date.parse(r.since) : typeof r.since === "number" ? r.since : NaN;
  const updated = typeof r.updated === "string" ? Date.parse(r.updated) : typeof r.updated === "number" ? r.updated : NaN;
  const configDir = text(r.config_dir);
  const session = {
    sessionId: text(r.session_id) ?? name.replace(/\.json$/, ""),
    state: r.state,
    kind: text(r.kind),
    since: Number.isFinite(since) ? since : null,
    updated: Number.isFinite(updated) ? updated : null,
    cwd: text(r.cwd),
    account: accountOf(configDir, home, names),
    configDir,
    tty: text(r.tty),
    pid: Number.isInteger(r.claude_pid) ? r.claude_pid : null,
    app: text(r.terminal_app) ? baseName(r.terminal_app) : null,
    transcriptPath: text(r.transcript_path),
    asksQuestion: endsWithQuestion(r.message),
    counted: r.counted !== false,
  };
  return { session };
}

export function parseWfcRecord(raw, fileName, home = null, names = null) {
  return tryParseWfcRecord(raw, fileName, home, names).session ?? null;
}

// What the owner is waited on for: permission and question come from WFC's own state; "asked" is inferred from a
// finished record whose last words end in "?". A record WFC does not count never waits.
export function waitingKind(s) {
  if (!s || s.counted === false) return null;
  if (s.state === "waiting") return s.kind === "permission" ? "permission" : s.kind === "asks" ? "question" : null;
  if (s.state === "finished" && s.asksQuestion === true) return "asked";
  return null;
}

// `ps` row {pid, comm, startMs}. Claude Code's comm is exactly `claude`; other processes only carry "Claude" in a path
// (Claude.app, WidgetForClaude.app), so the basename is compared whole. A process that started after the record's
// `since` is a reused pid.
export function isLive(s, ps) {
  if (!s || !ps || typeof ps.comm !== "string") return false;
  if (s.pid != null && ps.pid != null && s.pid !== ps.pid) return false;
  if (baseName(ps.comm) !== "claude") return false;
  if (!Number.isFinite(s.since) || !Number.isFinite(ps.startMs)) return false;
  return ps.startMs <= s.since + SLACK_MS;
}

// `ps -o pid=,etime=,comm=` output → [{pid, comm, startMs}], startMs = now − elapsed. etime is [[dd-]hh:]mm:ss.
// (`lstart` would need a local-time parse, which the mod runtime may lack.)
export function parsePsRows(stdout, now) {
  const rows = [];
  for (const line of String(stdout ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const [, pid, d, h, mi, sec, comm] = m;
    const elapsed = ((Number(d || 0) * 24 + Number(h || 0)) * 60 + Number(mi)) * 60 + Number(sec);
    rows.push({ pid: Number(pid), comm, startMs: now - elapsed * 1000 });
  }
  return rows;
}
