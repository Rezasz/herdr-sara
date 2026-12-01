// Path, ref and sensitive-glob rules for the git evidence service (SA-20). Pure: no IO, no clock.
// Every path and ref a caller hands the service passes through here before git or a file read sees it.

export const MAX_PATH_BYTES = 4096;
export const MAX_REF_LENGTH = 1024;
// The spec's defaults (design §8). They always apply; a project's own globs only add to them.
export const DEFAULT_SENSITIVE = Object.freeze([".env*", "*.pem", "*.key", "**/secrets/**", "**/*blob.env", "**/credentials*"]);
const MAX_GLOBS = 200;

const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const REF_CHARS = /^[A-Za-z0-9._/+@-]+$/;
// Code points HFS+ ignores in names, so ".g‌it" is ".git" there (git's own is_hfs_dotgit list).
const HFS_IGNORED = /[‌-‏‪-‮⁪-⁯﻿]/g;

const no = (reason) => ({ ok: false, reason });
const yes = () => ({ ok: true, reason: null });

// UTF-8 length without TextEncoder (not in the mod runtime). A lone surrogate counts as U+FFFD, 3 bytes.
export function utf8Bytes(s) {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

const isDotGit = (segment) => segment.replace(HFS_IGNORED, "").toLowerCase() === ".git";

// A path relative to the checkout root, in git's own form: "a/b.txt", never "./a", "a//b", "a/" or "../x".
export function validateRelPath(p) {
  if (typeof p !== "string") return no("type");
  if (p === "") return no("empty");
  if (utf8Bytes(p) > MAX_PATH_BYTES) return no("too-long");
  if (CONTROL.test(p)) return no("control");
  if (p.startsWith("/")) return no("absolute");
  const segments = p.split("/");
  if (segments.includes("..")) return no("dotdot");
  if (segments.some((s) => s === "" || s === ".")) return no("not-canonical");
  // The repo's own metadata (.git/config can hold a remote URL with a token) is never a working file.
  if (segments.some(isDotGit)) return no("git-dir");
  return yes();
}

// A branch, tag, remote branch or hex id. Revision syntax (~ ^ : @{ ..) is refused here; `resolve` takes it.
export function validateRef(ref) {
  if (typeof ref !== "string") return no("type");
  if (ref === "") return no("empty");
  if (ref.length > MAX_REF_LENGTH) return no("too-long");
  if (ref.startsWith("-")) return no("dash");
  if (!REF_CHARS.test(ref)) return no("chars");
  if (
    ref === "@" ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.split("/").some((s) => s.startsWith(".") || s.endsWith(".lock"))
  ) {
    return no("form");
  }
  return yes();
}

// --- sensitive globs ---
// gitignore-style: a slash at the start or in the middle anchors a glob at the root; without one it matches a
// name at any depth; a match on a folder covers everything inside it. Matching is case-insensitive and runs
// in O(glob × path) (no RegExp backtracking on names a repo controls).

const DOUBLE = "**";

// One segment's tokens: "*", "?", a class { set, negate }, or a literal (lower case); null when invalid.
function segmentTokens(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "*") {
      while (s[i] === "*") i++;
      out.push("*");
      continue;
    }
    if (c === "?") {
      out.push("?");
      i++;
      continue;
    }
    if (c === "[") {
      let j = i + 1;
      const negate = s[j] === "!" || s[j] === "^";
      if (negate) j++;
      const set = [];
      let first = true;
      while (j < s.length && (s[j] !== "]" || first)) {
        // [:digit:], [=a=], [.x.] mean something to git's wildmatch and nothing here: refused, not guessed.
        if (s[j] === "[" && (s[j + 1] === ":" || s[j + 1] === "=" || s[j + 1] === ".")) return null;
        let lo = s[j];
        if (lo === "\\") {
          if (++j >= s.length) return null;
          lo = s[j];
        }
        j++;
        let hi = lo;
        if (s[j] === "-" && j + 1 < s.length && s[j + 1] !== "]") {
          hi = s[j + 1];
          j += 2;
          if (hi === "\\") {
            if (j >= s.length) return null;
            hi = s[j++];
          }
          if (hi < lo) return null;
        }
        set.push([lo, hi]);
        first = false;
      }
      if (j >= s.length || set.length === 0) return null;
      out.push({ set, negate });
      i = j + 1;
      continue;
    }
    if (c === "\\") {
      if (i + 1 >= s.length) return null;
      out.push(s[i + 1].toLowerCase());
      i += 2;
      continue;
    }
    out.push(c.toLowerCase());
    i++;
  }
  return out;
}

const inSet = (set, ch) => set.some(([lo, hi]) => ch >= lo && ch <= hi);

function oneMatches(token, ch) {
  if (token === "?") return true;
  if (typeof token === "string") return token === ch.toLowerCase();
  const hit = inSet(token.set, ch) || inSet(token.set, ch.toLowerCase()) || inSet(token.set, ch.toUpperCase());
  return token.negate ? !hit : hit;
}

// Wildcard match with backtracking to the last star only: O(tokens × name).
function segmentMatches(tokens, name) {
  let t = 0;
  let n = 0;
  let starT = -1;
  let starN = 0;
  while (n < name.length) {
    if (t < tokens.length && tokens[t] === "*") {
      starT = t++;
      starN = n;
    } else if (t < tokens.length && oneMatches(tokens[t], name[n])) {
      t++;
      n++;
    } else if (starT >= 0) {
      t = starT + 1;
      n = ++starN;
    } else return false;
  }
  while (t < tokens.length && tokens[t] === "*") t++;
  return t === tokens.length;
}

// The same algorithm one level up: "**" takes any number of segments, each other glob segment exactly one.
function segmentsMatch(globSegs, names) {
  let g = 0;
  let n = 0;
  let starG = -1;
  let starN = 0;
  while (n < names.length) {
    if (g < globSegs.length && globSegs[g] === DOUBLE) {
      starG = g++;
      starN = n;
    } else if (g < globSegs.length && segmentMatches(globSegs[g], names[n])) {
      g++;
      n++;
    } else if (starG >= 0) {
      g = starG + 1;
      n = ++starN;
    } else return false;
  }
  while (g < globSegs.length && globSegs[g] === DOUBLE) g++;
  return g === globSegs.length;
}

function shapeOf(glob) {
  let g = glob;
  let anchored = false;
  if (g.startsWith("/")) {
    anchored = true;
    g = g.slice(1);
  }
  while (g.endsWith("/")) g = g.slice(0, -1);
  if (g.includes("/")) anchored = true;
  return { g, anchored };
}

const compiled = new Map();

// { segs, anchored } for a glob, or null when it cannot be used (callers fail closed).
function compile(glob) {
  if (compiled.has(glob)) return compiled.get(glob);
  let out = null;
  if (typeof glob === "string" && glob !== "" && !CONTROL.test(glob) && utf8Bytes(glob) <= MAX_PATH_BYTES) {
    const { g, anchored } = shapeOf(glob);
    const segs = g === "" ? null : g.split("/").map((s) => (s === DOUBLE ? DOUBLE : s === "" ? null : segmentTokens(s)));
    if (segs && !segs.includes(null)) out = { segs: anchored ? [...segs, DOUBLE] : segs, anchored };
  }
  if (compiled.size > 1000) compiled.clear();
  compiled.set(glob, out);
  return out;
}

// The project's globs checked once, before any use: the defaults plus every valid glob, or a refusal.
export function validateGlobs(globs) {
  const all = [...DEFAULT_SENSITIVE];
  if (globs === undefined || globs === null) return { ok: true, reason: null, globs: all };
  if (!Array.isArray(globs) || globs.length > MAX_GLOBS) return { ok: false, reason: "bad-glob", globs: all };
  for (const g of globs) {
    if (compile(g) === null) return { ok: false, reason: "bad-glob", globs: all };
    if (!all.includes(g)) all.push(g);
  }
  return { ok: true, reason: null, globs: all };
}

// True when the path, or a folder on its way, matches a default or a passed glob. A glob that cannot be
// compiled makes every path sensitive.
export function isSensitive(path, globs) {
  if (typeof path !== "string") return true;
  const names = path.split("/");
  for (const glob of [...DEFAULT_SENSITIVE, ...(Array.isArray(globs) ? globs : [])]) {
    const c = compile(glob);
    if (c === null) return true;
    if (c.anchored ? segmentsMatch(c.segs, names) : names.some((name) => segmentsMatch(c.segs, [name]))) return true;
  }
  return false;
}

// Exclude pathspecs for a whole-tree diff or numstat: the same rules in git's glob magic, case-insensitive.
export function excludePathspecs(globs) {
  const out = [];
  const add = (p) => {
    const spec = `:(exclude,glob,icase)${p}`;
    if (!out.includes(spec)) out.push(spec);
  };
  for (const glob of [...DEFAULT_SENSITIVE, ...(Array.isArray(globs) ? globs : [])]) {
    if (compile(glob) === null) continue;
    const { g, anchored } = shapeOf(glob);
    const base = anchored ? g : `**/${g}`;
    add(base);
    if (!base.endsWith("/**")) add(`${base}/**`);
  }
  return out;
}
