// Pure helpers of the Files view (design §7): the tree and its filter, the language of a file, the 20,000-entry cap,
// the cleanup every piece of repo text goes through before it is drawn, and line ranges. No IO, no clock, no GPUI.

export const TREE_CAP = 20_000;

// ---- tree ----

const byName = (a, b) => {
  const x = a.name.toLowerCase();
  const y = b.name.toLowerCase();
  return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
};

function sortTree(nodes) {
  nodes.sort((a, b) => (a.dir === b.dir ? byName(a, b) : a.dir ? -1 : 1));
  for (const n of nodes) if (n.dir) sortTree(n.children);
}

// Paths ("a/b.txt", git's own form) → nodes: {name, path, dir, children}. Folders first, then files, each by name
// without regard to case. A Map keys the folders, so a name like "__proto__" is only a name.
export function buildTree(paths) {
  const roots = [];
  const dirs = new Map();
  const seen = new Set();
  const dirAt = (path, name, parent) => {
    let d = dirs.get(path);
    if (!d) {
      d = { name, path, dir: true, children: [] };
      dirs.set(path, d);
      (parent ? parent.children : roots).push(d);
    }
    return d;
  };
  for (const p of Array.isArray(paths) ? paths : []) {
    if (typeof p !== "string" || p === "" || seen.has(p)) continue;
    seen.add(p);
    const parts = p.split("/");
    let parent = null;
    for (let i = 0; i < parts.length - 1; i++) parent = dirAt(parts.slice(0, i + 1).join("/"), parts[i], parent);
    // a file whose path is also a folder (a submodule's entry beside files under it) is dropped: the folder wins
    if (dirs.has(p)) continue;
    (parent ? parent.children : roots).push({ name: parts[parts.length - 1], path: p, dir: false, children: [] });
  }
  sortTree(roots);
  return roots;
}

// Keeps the files whose whole path contains the query (case-insensitive) and every folder on the way to one. The
// input is not changed. An empty query keeps everything.
export function filterTree(nodes, query) {
  const q = String(query ?? "").trim().toLowerCase();
  if (q === "") return nodes;
  const walk = (list) => {
    const out = [];
    for (const n of list) {
      if (!n.dir) {
        if (n.path.toLowerCase().includes(q)) out.push(n);
      } else {
        const children = walk(n.children);
        if (children.length > 0) out.push({ ...n, children });
      }
    }
    return out;
  };
  return walk(nodes);
}

// How many files a (filtered) tree holds.
export function countFiles(nodes) {
  let n = 0;
  for (const x of nodes) n += x.dir ? countFiles(x.children) : 1;
  return n;
}

// The rows to draw: [{path, name, depth, dir, open}], folders open by `open` (a Set of paths) or all of them.
export function flattenTree(nodes, { open = new Set(), all = false } = {}) {
  const rows = [];
  const walk = (list, depth) => {
    for (const n of list) {
      const isOpen = n.dir && (all || open.has(n.path));
      rows.push({ path: n.path, name: n.name, depth, dir: n.dir, open: isOpen });
      if (isOpen) walk(n.children, depth + 1);
    }
  };
  walk(nodes, 0);
  return rows;
}

// At most `cap` (never above 20,000) paths. `truncated`: the git service stopped at its own cap and cannot say how
// many it left out, so `more` is null then (never a made-up number).
export function capPaths(paths, { cap = TREE_CAP, truncated = false } = {}) {
  const all = Array.isArray(paths) ? paths : [];
  const limit = Math.max(1, Math.min(TREE_CAP, Number.isFinite(cap) ? Math.floor(cap) : TREE_CAP));
  const shown = all.slice(0, limit);
  const more = all.length > limit ? all.length - limit : truncated ? null : 0;
  return { paths: shown, more, cap: limit };
}

// The line under the tree when the list was cut, with the count beside its bound.
export function moreNotListed(capped) {
  const bound = `${group(capped.paths.length)} / ${group(capped.cap)} shown`;
  if (capped.more === null) return `More files not listed (the count is not known) · ${bound}`;
  return capped.more > 0 ? `${group(capped.more)} more not listed · ${bound}` : null;
}

// ---- language ----

const BY_EXT = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript", ts: "typescript", tsx: "typescript",
  json: "json", jsonc: "json", md: "markdown", markdown: "markdown", py: "python", rs: "rust", go: "go",
  html: "html", htm: "html", css: "css", yml: "yaml", yaml: "yaml", toml: "toml", sh: "bash", bash: "bash",
  zsh: "bash", sql: "sql", swift: "swift", rb: "ruby", java: "java", c: "c", h: "c", cpp: "cpp", hpp: "cpp",
  php: "php", kt: "kotlin", xml: "xml", svg: "xml",
};
const BY_NAME = { dockerfile: "dockerfile", makefile: "make" };

// The editor's language for a path, from its extension (or a well-known file name); null when unknown.
export function languageFor(path) {
  if (typeof path !== "string" || path === "") return null;
  const base = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (Object.hasOwn(BY_NAME, base)) return BY_NAME[base];
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return null; // no extension, or a dotfile such as .gitignore
  const ext = base.slice(dot + 1);
  return Object.hasOwn(BY_EXT, ext) ? BY_EXT[ext] : null;
}

// ---- repo text is data: made fit to draw ----

// C0 and C1 controls, DEL, the line and paragraph separators, and the bidi embeddings, overrides and isolates
// (U+202A–U+202E, U+2066–U+2069). Tab and newline stay in a block; ZWNJ (U+200C) is never touched.
const BLOCK_DROP = /[\u{0}-\u{8}\u{b}-\u{1f}\u{7f}-\u{9f}\u{2028}\u{2029}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;
const LINE_BREAKS = /[\r\n\v\f\u{85}\u{2028}\u{2029}]+/gu;
const NAME_DROP = /[\u{0}-\u{1f}\u{7f}-\u{9f}\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;

// File content: lines, tabs and spaces kept (line numbers must match the file's), CRLF read as one break.
export function cleanBlock(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(BLOCK_DROP, "");
}

// A path, a name or any other one-line label.
export function cleanName(text) {
  return String(text ?? "").replace(LINE_BREAKS, " ").replace(NAME_DROP, "");
}

// An image in Markdown is fetched by the viewer; `\!` makes it a link, which Sara never follows. Every unescaped `![`
// is escaped, in code and fences too: deciding what a CommonMark parser takes for code takes a parser, and the
// guesses of a regex failed (unequal backtick runs, an escaped backtick, a backtick in a fence's info string, a fence
// ended by its list item, a fence inside an HTML block). The cost is a visible `\` inside code in Preview; Source is
// untouched. Raw HTML stays as it is (the viewer shows it as text). Only `\` is inserted, so every line keeps its
// number.
export function neutralizeMarkdown(text) {
  return String(text ?? "").replace(/(\\*)!(?=\[)/g, (m, bs) => (bs.length % 2 === 1 ? m : `${bs}\\!`));
}

// ---- lines ----

// A selection of character offsets in `text` → {from, to}, 1-based and inclusive; null for a plain cursor. A range
// that ends right after a line break does not take the next line.
export function linesOfRange(text, range) {
  if (typeof text !== "string" || !range || typeof range.start !== "number" || typeof range.end !== "number") return null;
  if (!Number.isFinite(range.start) || !Number.isFinite(range.end)) return null;
  let start = Math.max(0, Math.min(text.length, Math.floor(range.start)));
  let end = Math.max(0, Math.min(text.length, Math.floor(range.end)));
  if (start > end) [start, end] = [end, start];
  if (start === end) return null;
  const breaksBefore = (n) => {
    let k = 0;
    for (let i = text.indexOf("\n"); i !== -1 && i < n; i = text.indexOf("\n", i + 1)) k++;
    return k;
  };
  const last = text[end - 1] === "\n" ? end - 1 : end;
  return { from: 1 + breaksBefore(start), to: 1 + breaksBefore(last) };
}

// The one shape SA-24 reads (view.s.selection): the file and its 1-based, inclusive lines.
export function makeSelection(path, lines) {
  return lines ? { path, from: lines.from, to: lines.to } : null;
}

// ---- numbers and reasons ----

function group(n) {
  return String(Math.trunc(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

export const groupDigits = group;

// 1,023 B · 512 KB · 1.3 MB.
export function formatBytes(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "unknown size";
  if (n < 1024) return `${group(n)} B`;
  const unit = (v, name) => `${Number.isInteger(v) ? v : v.toFixed(1).replace(/\.0$/, "")} ${name}`;
  return n < 1024 * 1024 ? unit(n / 1024, "KB") : unit(n / 1024 / 1024, "MB");
}

const REASONS = {
  sensitive: "sensitive, not shown",
  binary: "Binary file: its content is not shown",
  "too-large": "Over the 512 KB read limit",
  symlink: "A link: Sara never follows links",
  hardlink: "Has more than one hard link: not read",
  outside: "Resolves outside the checkout: not read",
  "not-found": "Not found in this version",
  "not-a-file": "Not a regular file",
  "bad-ref": "That revision could not be resolved",
  "bad-root": "The checkout path is not usable",
  "bad-glob": "A sensitive-path pattern is not valid: nothing is shown",
  "exec-failed": "git could not be run on that machine",
  "git-failed": "git could not read it",
  "read-failed": "The file could not be read",
  "stat-failed": "The file could not be examined",
  "resolve-failed": "The path could not be resolved",
  "config-failed": "The repository's config could not be read",
  "unsafe-config": "The repository's config is not safe to read with",
  empty: "The path is not accepted",
  absolute: "The path is not accepted",
  dotdot: "The path is not accepted",
  control: "The path is not accepted",
  "too-long": "The path is not accepted",
  "not-canonical": "The path is not accepted",
  "git-dir": "The path is not accepted",
  type: "The path is not accepted",
};

// A refusal code of the git service in words for the owner; an unknown code is still "not shown".
export function reasonText(reason) {
  return typeof reason === "string" && Object.hasOwn(REASONS, reason) ? REASONS[reason] : "Content not shown";
}

// ---- checkouts ----

// The project's checkouts to pick from, in plain text (design §7): each repo's root and, when the HANDOFF it shows (the
// live one, or the last one read while it is offline or failed) was read in another checkout, that one too.
export function checkoutsOf(project) {
  const out = [];
  for (const repo of Array.isArray(project?.repos) ? project.repos : []) {
    if (typeof repo?.root !== "string" || repo.root === "") continue;
    const machine = typeof repo.machine === "string" && repo.machine !== "" ? repo.machine : null;
    const roots = [repo.root];
    const live = (repo.lastGood ?? repo.live)?.checkout;
    if (typeof live === "string" && live !== "" && live !== repo.root) roots.push(live);
    for (const root of roots) {
      out.push({
        key: `${repo.id}|${root}`,
        repoId: repo.id,
        root,
        machine,
        text: `${cleanName(project.name)} · ${cleanName(repo.label ?? repo.id)} · ${machine ? cleanName(machine) : "this Mac"} · ${cleanName(root)}`,
      });
    }
  }
  return out;
}
