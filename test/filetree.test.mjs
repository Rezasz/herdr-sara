// core/filetree.js: pure helpers of the Files view (tree, filter, language, caps, text cleanup, line ranges).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TREE_CAP,
  buildTree,
  capPaths,
  checkoutsOf,
  cleanBlock,
  cleanName,
  filterTree,
  flattenTree,
  formatBytes,
  languageFor,
  linesOfRange,
  makeSelection,
  moreNotListed,
  neutralizeMarkdown,
  reasonText,
} from "../mods/sara/core/filetree.js";

// The shape of a tree as plain data: dirs end in "/", children indented by two spaces.
function outline(nodes, depth = 0, out = []) {
  for (const n of nodes) {
    out.push(`${"  ".repeat(depth)}${n.name}${n.dir ? "/" : ""}`);
    if (n.dir) outline(n.children, depth + 1, out);
  }
  return out;
}

const PATHS = ["README.md", "src/lib/c.js", "src/a.js", "src/lib/b.js", "docs/x.md", "Zed.txt", "src/lib/b.js"];

test("filetree: nested build", () => {
  const nodes = buildTree(PATHS);
  // folders first, then files; each by name without regard to case; a repeated path is one node
  assert.deepEqual(outline(nodes), ["docs/", "  x.md", "src/", "  lib/", "    b.js", "    c.js", "  a.js", "README.md", "Zed.txt"]);
  const src = nodes.find((n) => n.name === "src");
  assert.equal(src.path, "src");
  assert.equal(src.dir, true);
  assert.equal(src.children.find((n) => n.name === "lib").path, "src/lib");
  assert.equal(src.children.find((n) => n.name === "a.js").path, "src/a.js");
  assert.equal(src.children.find((n) => n.name === "a.js").dir, false);
  // names with spaces and non-Latin letters stay whole; a name like __proto__ is a name
  const odd = buildTree(["my notes/راهنما.md", "__proto__/x", "a b.txt"]);
  assert.deepEqual(outline(odd), ["__proto__/", "  x", "my notes/", "  راهنما.md", "a b.txt"]);
  // bad input is skipped, not thrown on
  assert.deepEqual(buildTree(["", null, 7, "ok.txt"]).map((n) => n.path), ["ok.txt"]);
  assert.deepEqual(buildTree([]), []);
  assert.deepEqual(buildTree(undefined), []);
});

test("filetree: filter keeps ancestors", () => {
  const nodes = buildTree(PATHS);
  assert.deepEqual(outline(filterTree(nodes, "b.js")), ["src/", "  lib/", "    b.js"]);
  // case does not matter, and the match runs on the whole path
  assert.deepEqual(outline(filterTree(nodes, "SRC/LIB")), ["src/", "  lib/", "    b.js", "    c.js"]);
  assert.deepEqual(outline(filterTree(nodes, "md")), ["docs/", "  x.md", "README.md"]);
  // no match: nothing, and no empty folders; an empty query keeps everything
  assert.deepEqual(filterTree(nodes, "nothing-here"), []);
  assert.equal(filterTree(nodes, "").length, nodes.length);
  assert.equal(filterTree(nodes, "   ").length, nodes.length);
  // Persian
  const fa = buildTree(["اسناد/راهنما.md", "اسناد/دیگر.md", "src/a.js"]);
  assert.deepEqual(outline(filterTree(fa, "راهنما")), ["اسناد/", "  راهنما.md"]);
  // the input is not changed
  assert.deepEqual(outline(nodes).length, 9);
});

test("filetree: flatten rows follow the open folders, or all of them while searching", () => {
  const nodes = buildTree(PATHS);
  const closed = flattenTree(nodes, { open: new Set() });
  assert.deepEqual(closed.map((r) => r.name), ["docs", "src", "README.md", "Zed.txt"]);
  const some = flattenTree(nodes, { open: new Set(["src"]) });
  assert.deepEqual(some.map((r) => `${r.depth}:${r.name}`), ["0:docs", "0:src", "1:lib", "1:a.js", "0:README.md", "0:Zed.txt"]);
  assert.equal(some[1].open, true);
  assert.equal(some[0].open, false);
  const all = flattenTree(filterTree(nodes, "b.js"), { open: new Set(), all: true });
  assert.deepEqual(all.map((r) => r.path), ["src", "src/lib", "src/lib/b.js"]);
});

test("filetree: language map", () => {
  const want = {
    "a.js": "javascript", "a.mjs": "javascript", "a.cjs": "javascript", "a.jsx": "javascript",
    "a.ts": "typescript", "a.tsx": "typescript",
    "a.json": "json", "tsconfig.jsonc": "json",
    "README.md": "markdown", "notes.markdown": "markdown",
    "a.py": "python", "a.rs": "rust", "a.go": "go", "a.html": "html", "a.css": "css",
    "ci.yml": "yaml", "ci.yaml": "yaml", "Cargo.toml": "toml", "run.sh": "bash", "a.sql": "sql",
    "Dockerfile": "dockerfile", "src/Makefile": "make",
    "UPPER.JS": "javascript", "dir.js/readme": null, "noext": null, "a.unknownext": null, ".gitignore": null, "": null,
  };
  for (const [path, lang] of Object.entries(want)) assert.equal(languageFor(path), lang, path);
  assert.equal(languageFor(42), null);
  assert.equal(languageFor(null), null);
});

test("filetree: 20k cap says how many more", () => {
  assert.equal(TREE_CAP, 20000);
  const many = Array.from({ length: 20503 }, (_, i) => `d${i % 7}/f${i}.txt`);
  const c = capPaths(many);
  assert.equal(c.paths.length, 20000);
  assert.equal(c.more, 503);
  assert.equal(moreNotListed(c), "503 more not listed · 20,000 / 20,000 shown");
  // exactly at the cap, nothing is left out
  const at = capPaths(many.slice(0, 20000));
  assert.equal(at.more, 0);
  assert.equal(moreNotListed(at), null);
  // the git service stopped at its own cap and cannot count the rest: the notice says so instead of inventing a number
  const cut = capPaths(many.slice(0, 20000), { truncated: true });
  assert.equal(cut.more, null);
  assert.equal(moreNotListed(cut), "More files not listed (the count is not known) · 20,000 / 20,000 shown");
  // a smaller cap is honoured, and the largest cap is the 20,000 one
  assert.equal(capPaths(["a", "b", "c"], { cap: 2 }).more, 1);
  assert.equal(capPaths(many, { cap: 99999 }).paths.length, 20000);
  assert.equal(moreNotListed(capPaths(["a", "b", "c"], { cap: 2 })), "1 more not listed · 2 / 2 shown");
});

test("filetree: text cleanup drops controls and bidi, keeps whitespace, tabs and ZWNJ", () => {
  const dirty = "a\tb\r\nc\u0000d\u001b[31me\u202eevil\u202c\u2066x\u2069 \u007f\u0085\u2028end";
  assert.equal(cleanBlock(dirty), "a\tb\ncd[31meevilx end");
  // Persian text with its ZWNJ stays whole
  assert.equal(cleanBlock("می\u200cخواهم  \n  تو"), "می\u200cخواهم  \n  تو");
  // a name is one line
  assert.equal(cleanName("dir/\u202efdp.exe"), "dir/fdp.exe");
  assert.equal(cleanName("a\nb"), "a b");
  assert.equal(cleanName(null), "");
  assert.equal(cleanBlock(undefined), "");
});

test("filetree: Markdown neutralising escapes every image, in code too, and keeps lines and raw HTML", () => {
  const md = ["# T", "![logo](http://example.invalid/x.png)", "text ![a][ref] and `![in code](x)`", "```", "![fenced](y)", "```", "<img src=\"http://example.invalid/z\"> <script>alert(1)</script>", "[a link](http://example.invalid)"].join("\n");
  const out = neutralizeMarkdown(md);
  assert.equal(out.split("\n").length, md.split("\n").length, "line numbers are unchanged");
  assert.ok(out.includes("\\![logo](http://example.invalid/x.png)"), "an image becomes a link");
  assert.ok(out.includes("\\![a][ref]"));
  assert.ok(out.includes("`\\![in code](x)`"), "inline code is escaped too: a parser's view of code is not ours to guess");
  assert.ok(out.includes("```\n\\![fenced](y)\n```"), "so is a fenced block");
  assert.ok(out.includes("<img src=\"http://example.invalid/z\"> <script>alert(1)</script>"), "raw HTML is kept as text for raw_html(false)");
  assert.ok(out.includes("[a link](http://example.invalid)"));
  assert.equal(neutralizeMarkdown("\\![already](x)"), "\\![already](x)", "an escaped one is not escaped again");
  assert.equal(neutralizeMarkdown("\\\\![two backslashes](x)"), "\\\\\\![two backslashes](x)", "a backslash that is itself escaped does not protect the image");
});

// Inputs a CommonMark parser still renders as an image although a regex for fences and code spans calls them code.
test("filetree: Markdown neutralising leaves no unescaped image whatever the code-looking text around it", () => {
  const cases = {
    "unequal backtick runs": "``![p](http://e.invalid/p.png)`",
    "an escaped backtick": "\\`![p](http://e.invalid/p.png)`",
    "a backtick in a fence's info string": "```a`b\n![p](http://e.invalid/p.png)",
    "a fence ended by its list item": "- item\n  ```\n  code\n- next ![p](http://e.invalid/p.png)",
    "a fence inside an HTML block": "<div>\n```\n</div>\n\n![p](http://e.invalid/p.png)",
    "a plain image": "![p](http://e.invalid/p.png)",
    "a data URI": "![p](data:image/png;base64,AAAA)",
    "a reference image": "![a][r]\n\n[r]: http://e.invalid/r.png",
  };
  for (const [name, md] of Object.entries(cases)) {
    const out = neutralizeMarkdown(md);
    assert.equal(out.split("\n").length, md.split("\n").length, `${name}: line numbers are unchanged`);
    // every "![" is preceded by an odd run of backslashes
    for (const m of out.matchAll(/(\\*)!\[/g)) assert.equal(m[1].length % 2, 1, `${name}: an unescaped image in ${JSON.stringify(out)}`);
    assert.ok(out.includes("!["), `${name}: the text is still there`);
  }
});

test("filetree: a character range becomes 1-based lines", () => {
  const text = "one\ntwo\nthree\nfour";
  assert.deepEqual(linesOfRange(text, { start: 0, end: 3 }), { from: 1, to: 1 });
  assert.deepEqual(linesOfRange(text, { start: 4, end: 9 }), { from: 2, to: 3 });
  // a selection that ends right after a line break does not take the next line
  assert.deepEqual(linesOfRange(text, { start: 0, end: 8 }), { from: 1, to: 2 });
  // reversed, past the end, or a plain cursor
  assert.deepEqual(linesOfRange(text, { start: 9, end: 4 }), { from: 2, to: 3 });
  assert.deepEqual(linesOfRange(text, { start: 10, end: 999 }), { from: 3, to: 4 });
  assert.equal(linesOfRange(text, { start: 5, end: 5 }), null);
  assert.equal(linesOfRange(text, null), null);
  assert.equal(linesOfRange(text, { start: "a", end: 2 }), null);
  assert.deepEqual(makeSelection("src/a.js", { from: 2, to: 3 }), { path: "src/a.js", from: 2, to: 3 });
  assert.equal(makeSelection("src/a.js", null), null);
});

test("filetree: bytes sit beside their bound, reasons read plainly, checkouts list in plain text", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(1023), "1,023 B");
  assert.equal(formatBytes(524288), "512 KB");
  assert.equal(formatBytes(1310720), "1.3 MB");
  assert.equal(reasonText("sensitive"), "sensitive, not shown");
  assert.match(reasonText("symlink"), /link/);
  assert.match(reasonText("binary"), /[Bb]inary/);
  assert.match(reasonText("something-new"), /not shown/);
  const project = {
    name: "Harbor", repos: [
      { id: "app", label: "app", root: "/Users/o/harbor", machine: null, live: { checkout: "/Users/o/harbor-wt" } },
      { id: "api", label: "api", root: "/srv/api", machine: "vps", live: null },
    ],
  };
  const list = checkoutsOf(project);
  assert.deepEqual(list.map((c) => [c.key, c.root, c.machine]), [
    ["app|/Users/o/harbor", "/Users/o/harbor", null],
    ["app|/Users/o/harbor-wt", "/Users/o/harbor-wt", null],
    ["api|/srv/api", "/srv/api", "vps"],
  ]);
  assert.equal(list[0].text, "Harbor · app · this Mac · /Users/o/harbor");
  assert.equal(list[2].text, "Harbor · api · vps · /srv/api");
  assert.deepEqual(checkoutsOf({ name: "x", repos: [] }), []);
  assert.deepEqual(checkoutsOf(null), []);
});
