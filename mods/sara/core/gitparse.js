// Parsers for the git evidence service (SA-20). Pure: no IO, no clock. Every record format here is
// NUL-separated with a fixed shape, so text a repo controls (subjects, names, trailer values) stays inside its
// own field. Output the host cut short loses its last, incomplete record, and a record that does not have the
// expected shape stops the parse: nothing after it is trusted.

import { parseTaskId } from "./ids.js";

// Seven fields, each ended by NUL under `log -z`. Git cuts a field at a NUL inside a commit, so a field can
// never hold the separator. Each variable-length field is bounded by git itself (`%<(N,trunc)`), so one oversized
// commit cannot fill the host's 8 MiB output and blank the log: git pads a shorter field with spaces to exactly N
// columns and cuts a longer one to N - 2 columns plus "..". Git counts display columns, not bytes: zero-width
// characters (controls, combining marks), ANSI colour codes and invalid UTF-8 are not cut (measured, SA-20 fix
// round 1). So parseLog cuts every field again at FIELD_CAPS. That bounds what reaches the caller, not the exec
// output: a field git does not cut still fills the host's output, up to its limit, and an output cut at that limit
// is reported as `truncated`.
export const LOG_FORMAT = "%H%x00%h%x00%<(1000,trunc)%P%x00%<(200,trunc)%an%x00%ct%x00%<(1000,trunc)%s%x00%<(2000,trunc)%(trailers:key=Task,valueonly,separator=%x2C)";
const LOG_FIELDS = 7;
// The second bound on each log field, in UTF-16 units: 4 × its column bound in LOG_FORMAT.
const FIELD_CAPS = { parents: 4_000, author: 800, subject: 4_000, trailers: 8_000 };
export const REF_FORMAT = [
  "%(refname)",
  "%(objectname)",
  "%(objecttype)",
  "%(upstream)",
  "%(upstream:track,nobracket)",
  "%(creatordate:unix)",
  "%(HEAD)",
  "%(symref)",
]
  .map((f) => `${f}%00`)
  .join("");
const REF_FIELDS = 8;
export const BINARY_PROBE_BYTES = 8000;
const MAX_TASK_IDS = 100;

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const SHORT = /^[0-9a-f]{4,64}$/;
const DIGITS = /^\d{1,15}$/;

// The complete NUL-ended fields of `text`, and whether anything followed the last NUL (a cut record).
function fieldsOf(text) {
  if (typeof text !== "string" || text === "") return { fields: [], cut: false };
  const fields = text.split("\u0000");
  const tail = fields.pop();
  return { fields, cut: tail !== "" && tail !== "\n" };
}

// Trailer values joined by "," (continuation lines keep their newline): only Task ids survive, once each.
export function taskIdsOf(value) {
  if (typeof value !== "string" || value === "") return [];
  const out = [];
  for (const token of value.split(/[, \t\n]+/)) {
    if (token && parseTaskId(token) && !out.includes(token)) out.push(token);
    if (out.length >= MAX_TASK_IDS) break;
  }
  return out;
}

// A bounded field without git's padding. A field that does not end in padding was cut by git (or is exactly as
// wide as its bound, which is reported as a cut too).
function unpad(raw) {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 32) end--;
  return end === raw.length ? { value: raw, cut: true } : { value: raw.slice(0, end), cut: false };
}

// A field still longer than `cap` UTF-16 units once git is done with it (git never cuts zero-width characters) is
// cut here the way git cuts, ending in "..", and never inside a surrogate pair. The ".." also keeps a cut Task value
// from ending in the first characters of an id ("SA-12345" cut to a bare "SA-12" would be read as an id).
function capped({ value, cut }, cap) {
  if (value.length <= cap) return { value, cut };
  let keep = cap - 2;
  const last = value.charCodeAt(keep - 1);
  if (last >= 0xd800 && last <= 0xdbff) keep--;
  return { value: `${value.slice(0, keep)}..`, cut: true };
}

// The parent ids in a bounded %P field. A cut list ends in ".." after a partial id, which is dropped. Every id
// kept must be whole and as long as the commit's own; null when one is not (a malformed record).
function parentsOf(raw, idLength) {
  const { value, cut } = capped(unpad(raw), FIELD_CAPS.parents);
  let list = value;
  if (cut) {
    const body = value.endsWith("..") ? value.slice(0, -2) : value;
    const end = body.lastIndexOf(" ");
    list = end < 0 ? "" : body.slice(0, end);
  }
  const ids = list === "" ? [] : list.split(" ");
  return ids.every((p) => p.length === idLength && OID.test(p)) ? { ids, cut } : null;
}

// `log -z --format=LOG_FORMAT`: { commits, truncated }. A field cut (by git or by `capped`) keeps its record and
// sets `truncated`; so do a cut output and a parse that stopped before the end (a malformed record: nothing after it
// is trusted).
export function parseLog(text, { max = Infinity } = {}) {
  const { fields, cut } = fieldsOf(text);
  const commits = [];
  let truncated = cut;
  let i = 0;
  for (; i + LOG_FIELDS <= fields.length && commits.length < max; i += LOG_FIELDS) {
    const [hash, short, parentsRaw, authorRaw, ct, subjectRaw, trailersRaw] = fields.slice(i, i + LOG_FIELDS);
    if (!OID.test(hash) || !SHORT.test(short) || !hash.startsWith(short) || !DIGITS.test(ct)) break;
    const parents = parentsOf(parentsRaw, hash.length);
    if (!parents) break;
    const author = capped(unpad(authorRaw), FIELD_CAPS.author);
    const subject = capped(unpad(subjectRaw), FIELD_CAPS.subject);
    // A cut Task value ends in ".." glued to its last, partial id ("SA-12345" → "SA-12.."), which no id matches.
    const trailers = capped(unpad(trailersRaw), FIELD_CAPS.trailers);
    if (parents.cut || author.cut || subject.cut || trailers.cut) truncated = true;
    commits.push({ hash, short, parents: parents.ids, author: author.value, ms: Number(ct) * 1000, subject: subject.value, taskIds: taskIdsOf(trailers.value) });
  }
  if (i < fields.length) truncated = true;
  return { commits, truncated };
}

const XY = /^[.MTADRCU?!]{2}$/;

// `status --porcelain=v2 -z --branch`. Counts cover every whole record; entries stop at `max`.
export function parseStatusV2Z(text, { max = Infinity } = {}) {
  const branch = { oid: null, head: null, detached: false, upstream: null, ahead: null, behind: null };
  const entries = [];
  const counts = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0 };
  const { fields, cut } = fieldsOf(text);
  let truncated = cut;
  for (let i = 0; i < fields.length; i++) {
    const rec = fields[i];
    if (rec.startsWith("# ")) {
      const sp = rec.indexOf(" ", 2);
      const key = sp < 0 ? rec.slice(2) : rec.slice(2, sp);
      const val = sp < 0 ? "" : rec.slice(sp + 1);
      if (key === "branch.oid") branch.oid = OID.test(val) ? val : null;
      else if (key === "branch.head") {
        branch.detached = val === "(detached)";
        branch.head = branch.detached ? null : val;
      } else if (key === "branch.upstream") branch.upstream = val;
      else if (key === "branch.ab") {
        const m = /^\+(\d+) -(\d+)$/.exec(val);
        if (m) [branch.ahead, branch.behind] = [Number(m[1]), Number(m[2])];
      }
      continue;
    }
    const f = rec.split(" ");
    let entry = null;
    if (f[0] === "1" && f.length >= 9) entry = { kind: "changed", xy: f[1], path: f.slice(8).join(" "), origPath: null };
    else if (f[0] === "2" && f.length >= 10) {
      if (i + 1 >= fields.length) {
        truncated = true;
        break;
      }
      entry = { kind: f[8].startsWith("C") ? "copied" : "renamed", xy: f[1], path: f.slice(9).join(" "), origPath: fields[++i] };
    } else if (f[0] === "u" && f.length >= 11) entry = { kind: "unmerged", xy: f[1], path: f.slice(10).join(" "), origPath: null };
    else if (rec.startsWith("? ")) entry = { kind: "untracked", xy: "??", path: rec.slice(2), origPath: null };
    else if (rec.startsWith("! ")) entry = { kind: "ignored", xy: "!!", path: rec.slice(2), origPath: null };
    if (!entry || !XY.test(entry.xy) || entry.path === "") {
      truncated = true;
      break;
    }
    if (entry.kind === "unmerged") counts.conflicted++;
    else if (entry.kind === "untracked") counts.untracked++;
    else if (entry.kind !== "ignored") {
      if (entry.xy[0] !== ".") counts.staged++;
      if (entry.xy[1] !== ".") counts.unstaged++;
    }
    if (entries.length < max) entries.push(entry);
    else truncated = true;
  }
  return { branch, entries, counts, truncated };
}

// `worktree list --porcelain -z`: lines end with NUL, a record with an empty line. { worktrees, truncated }: a
// record without its ending empty line was cut and is dropped. A cut output, a line out of place (nothing after it
// is trusted) and records past `max` set `truncated`.
export function parseWorktreesZ(text, { max = Infinity } = {}) {
  const worktrees = [];
  if (typeof text !== "string" || text === "") return { worktrees, truncated: false };
  const lines = text.split("\u0000");
  // Whole output ends with a NUL: whatever follows the last one is a cut line.
  let truncated = lines.pop() !== "";
  let cur = null;
  for (const line of lines) {
    if (line === "") {
      if (cur) worktrees.push(cur);
      cur = null;
      continue;
    }
    if (worktrees.length >= max) {
      truncated = true;
      break;
    }
    const sp = line.indexOf(" ");
    const key = sp < 0 ? line : line.slice(0, sp);
    const val = sp < 0 ? "" : line.slice(sp + 1);
    if (key === "worktree") {
      if (cur || !val.startsWith("/")) {
        truncated = true;
        break;
      }
      cur = { path: val, head: null, branch: null, detached: false, bare: false, locked: false, prunable: false };
    } else if (!cur) {
      truncated = true;
      break;
    } else if (key === "HEAD") cur.head = OID.test(val) ? val : null;
    else if (key === "branch") cur.branch = val.startsWith("refs/heads/") ? val.slice(11) : val;
    else if (key === "detached") cur.detached = true;
    else if (key === "bare") cur.bare = true;
    else if (key === "locked") cur.locked = true;
    else if (key === "prunable") cur.prunable = true;
  }
  if (cur) truncated = true;
  return { worktrees, truncated };
}

const REF_KINDS = [
  ["refs/heads/", "branch"],
  ["refs/remotes/", "remote"],
  ["refs/tags/", "tag"],
];

// `for-each-ref --format=REF_FORMAT`: eight NUL-ended fields, then the newline for-each-ref adds.
export function parseRefs(text, { max = Infinity } = {}) {
  const { fields, cut } = fieldsOf(text);
  const refs = [];
  let truncated = cut;
  for (let i = 0; i + REF_FIELDS <= fields.length; i += REF_FIELDS) {
    const f = fields.slice(i, i + REF_FIELDS);
    const refname = i === 0 ? f[0] : f[0].replace(/^\n/, "");
    const [, oid, type, upstream, track, date, head, symref] = f;
    const kind = REF_KINDS.find(([prefix]) => refname.startsWith(prefix));
    if (!kind || !OID.test(oid) || !(date === "" || DIGITS.test(date))) {
      truncated = true;
      break;
    }
    if (refs.length >= max) {
      truncated = true;
      break;
    }
    const tracked = upstream !== "";
    const gone = tracked && track === "gone";
    const ahead = /ahead (\d+)/.exec(track);
    const behind = /behind (\d+)/.exec(track);
    refs.push({
      kind: kind[1],
      name: refname.slice(kind[0].length),
      ref: refname,
      oid,
      type,
      upstream: tracked ? upstream : null,
      ahead: tracked && !gone ? Number(ahead?.[1] ?? 0) : null,
      behind: tracked && !gone ? Number(behind?.[1] ?? 0) : null,
      gone,
      ms: date === "" ? null : Number(date) * 1000,
      head: head === "*",
      symref: symref === "" ? null : symref,
    });
  }
  if (fields.length % REF_FIELDS !== 0) truncated = true;
  return { refs, truncated };
}

const NUMSTAT = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/;

// `diff --numstat -z`: "added TAB deleted TAB path NUL", or for a rename "added TAB deleted TAB NUL old NUL new NUL".
export function parseNumstatZ(text, { max = Infinity } = {}) {
  const { fields, cut } = fieldsOf(text);
  const files = [];
  let truncated = cut;
  for (let i = 0; i < fields.length; i++) {
    const m = NUMSTAT.exec(fields[i]);
    if (!m) {
      truncated = true;
      break;
    }
    let path = m[3];
    let oldPath = null;
    if (path === "") {
      if (i + 2 >= fields.length) {
        truncated = true;
        break;
      }
      oldPath = fields[i + 1];
      path = fields[i + 2];
      i += 2;
    }
    if (files.length >= max) {
      truncated = true;
      break;
    }
    const binary = m[1] === "-" || m[2] === "-";
    files.push({ path, oldPath, added: binary ? null : Number(m[1]), deleted: binary ? null : Number(m[2]), binary });
  }
  return { files, truncated };
}

// `ls-files -z`: unique names in order, at most `max`.
export function parseLsFilesZ(text, { max = Infinity } = {}) {
  const { fields, cut } = fieldsOf(text);
  const seen = new Set();
  const files = [];
  let truncated = cut;
  for (const name of fields) {
    if (name === "" || seen.has(name)) continue;
    if (files.length >= max) {
      truncated = true;
      break;
    }
    seen.add(name);
    files.push(name);
  }
  return { files, truncated };
}

const LS_TREE = /^(\d{6}) (blob|tree|commit) ([0-9a-f]{40}|[0-9a-f]{64}) +(\d+|-)\t([\s\S]+)$/;

// `ls-tree -l -z`: mode, type, id, size ("-" for a tree or submodule) and path.
export function parseLsTreeZ(text) {
  const out = [];
  for (const rec of fieldsOf(text).fields) {
    const m = LS_TREE.exec(rec);
    if (!m) break;
    out.push({ mode: m[1], type: m[2], oid: m[3], size: m[4] === "-" ? null : Number(m[4]), path: m[5] });
  }
  return out;
}

// `config -z --get-regexp`: "key NEWLINE value NUL", or "key NUL" for a bare boolean.
export function parseConfigZ(text) {
  return fieldsOf(text).fields.map((rec) => {
    const nl = rec.indexOf("\n");
    return nl < 0 ? { key: rec, value: null } : { key: rec.slice(0, nl), value: rec.slice(nl + 1) };
  });
}

// The filter driver names in config entries. A name with "=" or a control character cannot be overridden with
// `-c name=value`, so the caller refuses to run anything that could reach a filter.
export function filterDriverNames(entries) {
  const names = [];
  let unsafe = false;
  for (const { key } of entries) {
    if (typeof key !== "string" || !key.toLowerCase().startsWith("filter.")) continue;
    const last = key.lastIndexOf(".");
    if (last <= 7) continue;
    const name = key.slice(7, last);
    if (/[=\u0000-\u001f\u007f]/.test(name)) unsafe = true;
    if (!names.includes(name)) names.push(name);
  }
  return { names, unsafe };
}

const STAT_TYPES = {
  bsd: { "Regular File": "file", Directory: "dir", "Symbolic Link": "symlink" },
  gnu: { "regular file": "file", "regular empty file": "file", directory: "dir", "symbolic link": "symlink" },
};

const INODE = /^\d{1,20}$/;

// stat lines "type TAB size TAB links TAB mtime TAB inode TAB name" (BSD `-f "%HT…%i\t%N"`, GNU `-c "%F…%i\t%n"`),
// by name. The inode stays a string: a 64-bit inode number does not fit a JS number exactly.
export function parseStatLines(text, flavor) {
  const out = new Map();
  const types = STAT_TYPES[flavor] ?? {};
  if (typeof text !== "string") return out;
  for (const line of text.split("\n")) {
    const f = line.split("\t");
    if (f.length < 6) continue;
    const name = f.slice(5).join("\t");
    if (!DIGITS.test(f[1]) || !DIGITS.test(f[2]) || !DIGITS.test(f[3]) || !INODE.test(f[4]) || name === "") continue;
    out.set(name, { type: types[f[0]] ?? "other", size: Number(f[1]), nlink: Number(f[2]), mtimeMs: Number(f[3]) * 1000, ino: f[4] });
  }
  return out;
}

// Git's own rule: a NUL in the first 8,000 bytes means binary. Bytes are counted in UTF-8.
export function isBinary(text) {
  if (typeof text !== "string") return false;
  let bytes = 0;
  for (let i = 0; i < text.length && bytes < BINARY_PROBE_BYTES; i++) {
    const c = text.charCodeAt(i);
    if (c === 0) return true;
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return false;
}

// The longest prefix of `text` that fits in `maxBytes` UTF-8 bytes, never splitting a character.
export function cutUtf8(text, maxBytes) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    let size = 3;
    let units = 1;
    if (c < 0x80) size = 1;
    else if (c < 0x800) size = 2;
    else if (c >= 0xd800 && c <= 0xdbff && (text.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      size = 4;
      units = 2;
    }
    if (bytes + size > maxBytes) return { text: text.slice(0, i), cut: true };
    bytes += size;
    i += units - 1;
  }
  return { text, cut: false };
}
