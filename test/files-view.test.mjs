// roles/files.js and roles/files/* against GPUI stand-ins and real temp git repos (the git service is SA-20's, never
// faked). Every builder call is recorded, `when` runs its body, and handlers can be called. The text and read-only
// editors are fakes that record what they were given. (Real pixels and the editor's language names need the live
// window; see the SA-22 report.) SA-32: `ls` and `open` for Open in editor are fakes too (appsFake), never the real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STUBS = { herdr: new Set(), "gpui-kit": new Set(), "gpui-base": new Set() };
const MOD = join(dirname(fileURLToPath(import.meta.url)), "../mods/sara");
(function scan(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) scan(p);
    else if (e.name.endsWith(".js")) {
      for (const m of readFileSync(p, "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*"(herdr|gpui-kit|gpui-base)"/g)) {
        for (const n of m[1].split(",")) if (n.trim()) STUBS[m[2]].add(n.trim().split(/\s+as\s+/)[0]);
      }
    }
  }
})(MOD);

// The text states are real objects (their value and selection are read back); everything else is a recording node.
const FAKE = new Set(["InputState", "EditorState", "VirtualListScrollHandle"]);
registerHooks({
  resolve(spec, ctx, next) {
    return spec in STUBS ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    if (!url.startsWith("stub:")) return next(url, ctx);
    const names = [...STUBS[url.slice(5)]];
    const body = names
      .map((n) =>
        url === "stub:herdr"
          ? `export const ${n} = (...a) => (globalThis.__herdr?.[${JSON.stringify(n)}] ?? (() => undefined))(...a);`
          : FAKE.has(n)
            ? `export const ${n} = globalThis.__fakes[${JSON.stringify(n)}];`
            : `export const ${n} = globalThis.__stub(${JSON.stringify(n)});`,
      )
      .join("\n");
    return { format: "module", source: body, shortCircuit: true };
  },
});

function node(calls = []) {
  const self = new Proxy(() => {}, {
    get: (_t, k) => {
      if (k === "__args") return calls.flatMap(([, a]) => a);
      if (k === "__calls") return calls;
      if (typeof k === "symbol") return undefined;
      if (k === "when") return (cond, fn) => (cond && fn(self), self);
      return (...a) => (calls.push([k, a]), self);
    },
    apply: (_t, _this, a) => node([["", a]]),
  });
  return self;
}
globalThis.__stub = (name) =>
  new Proxy(() => {}, {
    get: (_t, k) => (typeof k === "symbol" ? undefined : (...a) => node([[`${name}.${k}`, a]])),
    apply: (_t, _this, a) => node([[name, a]]),
  });

const made = { inputs: [], editors: [] };
globalThis.__fakes = {
  InputState: {
    new(opts) {
      const st = { opts, v: opts?.value ?? "", handlers: {}, value: () => st.v, on: (ev, fn) => ((st.handlers[ev] = fn), true), focus() {}, blur() {}, release: () => true };
      made.inputs.push(st);
      return st;
    },
  },
  EditorState: {
    new(opts) {
      const st = { opts, v: opts?.value ?? "", sel: { start: 0, end: 0 }, wrap: opts?.soft_wrap ?? false, value: () => st.v, selected_range: () => st.sel, set_soft_wrap: (w) => (st.wrap = w), release: () => ((st.released = true), true) };
      made.editors.push(st);
      return st;
    },
  },
  VirtualListScrollHandle: { new: () => ({ scroll_to_item() {}, release: () => true }) },
};

const isNode = (v) => typeof v === "function" && Array.isArray(v.__calls);
const texts = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (isNode(v)) texts(v.__args, out);
  return out;
};
function findNodes(v, pred, out = []) {
  if (isNode(v)) {
    if (pred(v)) out.push(v);
    findNodes(v.__args, pred, out);
  } else if (Array.isArray(v)) v.forEach((x) => findNodes(x, pred, out));
  return out;
}
const callOf = (n, name) => n.__calls.find(([k]) => k === name);
const hasCall = (n, name, ...want) => n.__calls.some(([k, a]) => k === name && want.every((w, i) => a[i] === w));
const byId = (tree, id) => findNodes(tree, (n) => hasCall(n, "id", id))[0] ?? null;
// SA-32: the Open in editor menu, drawn only while a file can be opened (the disabled button has no menu)
const menuOf = (tree) => findNodes(tree, (n) => hasCall(n, "Popover.new", "sara-files-open-popover"))[0] ?? null;

// The tree's rows as the virtual list draws them: [{key, node, text}].
function treeRows(tree) {
  const list = findNodes(tree, (n) => n.__calls.some(([k, a]) => k === "v_virtual_list" && a[0] === "sara-files-tree"))[0];
  if (!list) return [];
  const [, [, count, , getKey, render]] = list.__calls.find(([k]) => k === "v_virtual_list");
  const drawn = render({ start: 0, end: count }, {});
  return drawn.map((n, i) => ({ key: getKey(i), node: n, text: texts(n).join(" ") }));
}
const fullText = (tree) => [...texts(tree), ...treeRows(tree).map((r) => r.text)].join("\n");

const { default: files } = await import("../mods/sara/roles/files.js");
const { openReason } = await import("../mods/sara/roles/files/viewer.js");
const { getWorkspace, resetWorkspace } = await import("../mods/sara/adapters/workspace.js");
const { LOST_AFTER_MS } = await import("../mods/sara/adapters/git.js");
const { makeNodeHost } = await import("./helpers/host.mjs");
const { initCx, initDrops, within } = await import("./helpers/herdr-init.mjs");
const { makeRepo, tempDir } = await import("./helpers/git-fixture.mjs");
const { CHECK_MODEL } = await import("../mods/sara/data/check-model.js");

const NEVER = ["hunter2-NEVER-SHOWN", "NEVER-PRIVATE-KEY", "NEVER-SHOWN-PRIVATE", "OUTSIDE-NEVER-SHOWN"];
const A_JS = "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n";
const README = "# Title\n\n<script>alert(1)</script>\n![x](http://example.invalid/a.png)\n[l](http://example.invalid/l)\n";
const BIG = "line of text\n".repeat(46_000); // 598,000 bytes, over the 524,288 read limit

function makeFixtureRepo() {
  const dir = tempDir("sara-files-");
  const repo = makeRepo(dir, {
    files: {
      "README.md": README,
      "src/a.js": A_JS,
      "src/lib/b.js": "export {};\n",
      "big.txt": BIG,
      ".env": "SECRET_TOKEN=hunter2-NEVER-SHOWN\n",
      "keys/server.pem": "-----BEGIN PRIVATE KEY-----\nNEVER-PRIVATE-KEY\n",
      "private/notes.txt": "NEVER-SHOWN-PRIVATE\n",
      "bin/blob.bin": Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02, 0x03]),
      ["weird\u202etxt.md"]: "# weird\n",
    },
  });
  writeFileSync(join(dir, "untracked.txt"), "not committed\n");
  // a link that leaves the checkout: listed, never read, never opened
  const outside = join(tempDir("sara-outside-"), "target.txt");
  writeFileSync(outside, "OUTSIDE-NEVER-SHOWN\n");
  symlinkSync(outside, join(dir, "link.txt"));
  return repo;
}

// A host whose exec calls are recorded; `hold(call)` true keeps the call until `release()`.
function hostOf(base, hold = () => false, fake = () => undefined) {
  const calls = [];
  const held = [];
  const host = {
    ...base,
    exec(cmd, args, opts) {
      const call = { cmd, args: [...args], opts };
      calls.push(call);
      const faked = fake(call);
      if (faked) return faked;
      if (!hold(call)) return base.exec(cmd, args, opts);
      return new Promise((resolve, reject) => held.push(() => base.exec(cmd, args, opts).then(resolve, reject)));
    },
  };
  const release = async () => {
    for (let i = 0; i < 100 && held.length > 0; i++) {
      held.splice(0).forEach((go) => go());
      await new Promise((r) => setTimeout(r, 40));
    }
  };
  return { host, calls, held, release };
}

// What this Mac has for Open in editor (SA-32): `ls -1d` prints the `installed` bundles (exit 1, as for any missing one),
// `open` exits `openCode` (a number, or a function asked at each open). Their error text carries SECRET-DETAIL, which
// must never be drawn.
// `ls(n)`, when given, answers the n-th look instead (a list, or a promise of one, so a test can choose the order).
function appsFake({ installed = [], ls = null, openCode = 0, lsFails = false } = {}) {
  let looks = 0;
  return (call) => {
    if (call.cmd === "/bin/ls") {
      looks += 1;
      if (lsFails) return Promise.reject(new Error("ls broke: SECRET-DETAIL"));
      const printed = (list) => ({ code: 1, stdout: list.map((a) => `${a}\n`).join(""), stderr: "ls: SECRET-DETAIL: No such file or directory\n" });
      return Promise.resolve(ls ? ls(looks) : installed).then(printed);
    }
    if (call.cmd === "/usr/bin/open") {
      const code = typeof openCode === "function" ? openCode() : openCode;
      return Promise.resolve({ code, stdout: "", stderr: code ? "LSOpenURLsWithRole() failed: SECRET-DETAIL" : "" });
    }
    return undefined;
  };
}

const settle = async (cx) => {
  for (let n = -1; n !== cx.tasks.length; ) {
    n = cx.tasks.length;
    await Promise.all(cx.tasks);
  }
};

// Boots the Files view on a project with `repos` (default: the fixture repo as one checkout).
// `apps` is what this Mac has for Open in editor (appsFake).
async function boot({ repo = makeFixtureRepo(), repos = null, checking = false, hold, visible = true, sensitive = ["private/**"], now = Date.UTC(2026, 11, 1, 9, 0), apps = {} } = {}) {
  const clock = { t: now };
  resetWorkspace();
  made.inputs.length = 0;
  made.editors.length = 0;
  const wsHost = makeNodeHost({ checking: true, home: "/Users/owner" });
  const ws = getWorkspace(wsHost);
  const project = {
    ...CHECK_MODEL.projects[0], id: "p", name: "P", sensitive,
    repos: repos ?? [{ id: "r", root: repo.dir, machine: null, label: "r", state: "live", live: null }],
  };
  ws.model = { ...CHECK_MODEL, projects: [project] };
  globalThis.__herdr = { shared: (k) => (k === "sara.sel" ? { projectId: "p" } : undefined), settings: () => ({ dark: true }), setShared() {} };
  const h = hostOf(makeNodeHost({ checking, home: "/Users/owner", now: () => clock.t, visible }), hold, appsFake(apps));
  const cx = initCx();
  const view = { host: h.host, s: {}, role: "files" };
  files.init(view, {}, cx);
  const api = {
    ...h, repo, view, cx, clock, ws, project,
    render: () => files.render(view, cx),
    settle: () => settle(cx),
    tick() {
      assert.ok(cx.timers[0], "the view starts a timer in init");
      cx.timers[0].fn(cx);
    },
    click(tree, id) {
      const n = byId(tree, id);
      assert.ok(n, `a control with id ${id}`);
      const c = callOf(n, "on_click");
      assert.ok(c, `${id} is enabled`);
      c[1][0]({}, cx);
    },
    pickRow(key) {
      const list = findNodes(api.render(), (n) => n.__calls.some(([k, a]) => k === "v_virtual_list" && a[0] === "sara-files-tree"))[0];
      assert.ok(list, "the tree list is drawn");
      callOf(list, "on_item_click")[1][0](key, cx);
    },
    rowsText: () => treeRows(api.render()).map((r) => r.text),
  };
  return api;
}

test("files view: the check render makes no read", async () => {
  const t = await boot({ checking: true });
  const tree = t.render();
  const text = fullText(tree);
  assert.ok(text.includes("main.js"), "a sample tree is drawn");
  assert.ok(text.includes("Sample"), "and says it is a sample");
  for (const timer of t.cx.timers) timer.fn(t.cx);
  await t.settle();
  assert.equal(t.calls.length, 0, "no exec");
  assert.deepEqual(t.view.host.calls.read, []);
  assert.deepEqual(t.view.host.calls.run, []);
  assert.equal(t.view.host.calls.exec.length, 0);
  assert.equal(made.editors.length, 1, "the sample sits in the read-only editor");
  assert.equal(made.editors[0].opts.readonly, true);
});

test("files view: the first load starts in init and survives the layout switch's drop window", async () => {
  const repo = makeFixtureRepo();
  resetWorkspace();
  const wsHost = makeNodeHost({ checking: true, home: "/Users/owner" });
  const ws = getWorkspace(wsHost);
  ws.model = { ...CHECK_MODEL, projects: [{ ...CHECK_MODEL.projects[0], id: "p", name: "P", sensitive: [], repos: [{ id: "r", root: repo.dir, machine: null, label: "r", live: null }] }] };
  globalThis.__herdr = { shared: (k) => (k === "sara.sel" ? { projectId: "p" } : undefined), settings: () => ({ dark: true }), setShared() {} };
  const drops = initDrops(makeNodeHost({ home: "/Users/owner" }));
  const cx = initCx();
  const view = { host: drops.host, s: {}, role: "files" };
  await drops.init(() => files.init(view, {}, cx));
  assert.deepEqual(drops.held, [], "no host call was started inside the drop window");
  assert.ok(await within(15_000, ...cx.tasks), "the load answered");
  await settle(cx);
  assert.ok(treeRows(files.render(view, cx)).some((r) => r.text.includes("README.md")));
});

test("files view: the tree lists everything, dims what is sensitive, and cleans what a repo calls its files", async () => {
  const t = await boot();
  await t.settle();
  const rows = treeRows(t.render());
  const names = rows.map((r) => r.text);
  for (const want of ["bin", "keys", "private", "src", ".env", "README.md", "big.txt", "untracked.txt"]) {
    assert.ok(names.some((x) => x.includes(want)), `the tree lists ${want}`);
  }
  assert.ok(!fullText(t.render()).includes("\u202e"), "a bidi override in a file name is not drawn");
  assert.ok(fullText(t.render()).includes("weirdtxt.md"));
  const env = rows.find((r) => r.key === ".env");
  assert.ok(env.text.includes("sensitive, not shown"), "marked");
  assert.ok(callOf(env.node, "opacity"), "dimmed");
  assert.ok(!callOf(rows.find((r) => r.key === "README.md").node, "opacity"), "a plain file is not dimmed");
  // the count sits beside its bound
  assert.ok(fullText(t.render()).includes("/ 20,000"), "files shown against the 20,000 cap");
});

test("files view: search is debounced by 250 ms and keeps the ancestors", async () => {
  const t = await boot();
  await t.settle();
  const input = made.inputs[0];
  assert.ok(input, "the search box exists");
  input.v = "b.js";
  input.handlers.change({}, t.cx);
  t.clock.t += 100;
  t.tick();
  assert.ok(t.rowsText().some((x) => x.includes("README.md")), "nothing is filtered 100 ms after typing");
  t.clock.t += 150;
  t.tick();
  const after = treeRows(t.render()).map((r) => r.key);
  assert.deepEqual(after, ["src", "src/lib", "src/lib/b.js"], "the file and every folder on the way to it");
  input.v = "";
  input.handlers.change({}, t.cx);
  t.clock.t += 250;
  t.tick();
  assert.ok(t.rowsText().some((x) => x.includes("README.md")));
});

test("files view: a sensitive file is listed but never read", async () => {
  const t = await boot();
  await t.settle();
  const before = t.calls.length;
  const readsBefore = t.view.host.calls.read.length;
  // a file inside a folder is a row only once the folder is open: open it first, and check the pick took
  for (const [path, folders] of [[".env", []], ["keys/server.pem", ["keys"]], ["private/notes.txt", ["private"]]]) {
    for (const folder of folders) t.pickRow(folder);
    t.pickRow(path);
    await t.settle();
    assert.equal(t.view.s.file?.path, path, `${path} is the open file`);
    assert.equal(t.view.s.file.state, "refused", `${path} is refused`);
    assert.equal(t.view.s.file.reason, "sensitive");
    for (const mode of ["source", "diff", "preview"]) {
      t.click(t.render(), `sara-files-mode-${mode}`);
      await t.settle();
    }
    t.click(t.render(), "sara-files-version-base");
    await t.settle();
    t.click(t.render(), "sara-files-version-working");
    await t.settle();
    assert.equal(t.view.s.file.path, path);
    assert.equal(t.view.s.file.reason, "sensitive", `${path} stays refused after the toggles`);
    const text = fullText(t.render());
    assert.ok(text.includes("sensitive, not shown"), `${path} says why`);
    assert.equal(callOf(byId(t.render(), "sara-files-open"), "on_click"), undefined, "Open in editor is disabled");
    assert.equal(menuOf(t.render()), null, "with no menu");
  }
  // private/notes.txt is protected by the project's glob alone (the defaults do not name it): dimmed, refused, never read
  const notes = treeRows(t.render()).find((r) => r.key === "private/notes.txt");
  assert.ok(notes, "private/notes.txt is a row once its folder is open");
  assert.ok(notes.text.includes("sensitive, not shown"), "marked in the tree");
  assert.ok(callOf(notes.node, "opacity"), "dimmed in the tree");
  assert.equal(t.calls.length, before, "not one git, realpath, stat or head call after the clicks");
  assert.equal(t.calls.filter((c) => c.args.some((a) => String(a).includes("private/notes.txt") || String(a).includes("server.pem"))).length, 0, "no call names a sensitive file");
  assert.equal(t.view.host.calls.read.length, readsBefore, "no readTextFile either");
  assert.equal(made.editors.filter((e) => NEVER.some((n) => e.v.includes(n))).length, 0);
  const text = fullText(t.render());
  for (const secret of NEVER) assert.ok(!text.includes(secret));
  assert.equal(t.view.s.selection, null);
});

test("files view: the selection is {path, from, to}", async () => {
  const t = await boot();
  await t.settle();
  t.pickRow("src");
  t.pickRow("src/a.js");
  await t.settle();
  t.click(t.render(), "sara-files-mode-source");
  const ed = made.editors.at(-1);
  assert.equal(ed.v, A_JS, "the file as read, whitespace and line breaks intact");
  assert.equal(ed.opts.readonly, true);
  assert.equal(ed.opts.line_numbers, true);
  assert.equal(ed.opts.language, "javascript");
  assert.equal(t.view.s.selection, null);
  ed.sel = { start: 13, end: 30 }; // each line is 13 characters: 13..25 is line 2, 26..38 is line 3
  t.tick();
  assert.deepEqual(t.view.s.selection, { path: "src/a.js", from: 2, to: 3 });
  assert.deepEqual(t.view.s.selectionVersion, { kind: "working" }, "lines of the working tree");
  assert.ok(fullText(t.render()).includes("Lines 2–3 selected"));
  // a plain cursor clears it, and so does another file
  ed.sel = { start: 5, end: 5 };
  t.tick();
  assert.equal(t.view.s.selection, null);
  ed.sel = { start: 0, end: 12 };
  t.tick();
  assert.deepEqual(t.view.s.selection, { path: "src/a.js", from: 1, to: 1 });
  t.pickRow("README.md");
  await t.settle();
  assert.equal(t.view.s.selection, null);
  assert.equal(t.view.s.selectionVersion, null);
  // lines of a base name the commit they were read from, and a Refresh that moves the base names the new one
  t.pickRow("src/a.js");
  await t.settle();
  t.click(t.render(), "sara-files-version-base");
  await t.settle();
  const atHead = made.editors.at(-1);
  assert.equal(atHead.v, A_JS);
  atHead.sel = { start: 0, end: 12 };
  t.tick();
  const head0 = t.repo.head();
  assert.deepEqual(t.view.s.selection, { path: "src/a.js", from: 1, to: 1 });
  assert.deepEqual(t.view.s.selectionVersion, { kind: "base", label: `HEAD (${head0.slice(0, 7)})`, ref: head0 });
  writeFileSync(join(t.repo.dir, "src", "a.js"), `${A_JS}// moved\n`);
  t.repo.git(["commit", "-q", "-am", "move the base"]);
  const head1 = t.repo.head();
  assert.notEqual(head1, head0);
  t.click(t.render(), "sara-files-refresh");
  await t.settle();
  assert.equal(t.view.s.selection, null, "a Refresh clears the selection");
  t.pickRow("src");
  t.pickRow("src/a.js");
  await t.settle();
  const moved = made.editors.at(-1);
  assert.equal(moved.v, `${A_JS}// moved\n`, "read at the new commit");
  moved.sel = { start: 0, end: 12 };
  t.tick();
  assert.deepEqual(t.view.s.selectionVersion, { kind: "base", label: `HEAD (${head1.slice(0, 7)})`, ref: head1 }, "the new commit, not the old one");
});

test("files view: switching between Source and Preview drops the selection", async () => {
  const t = await boot();
  await t.settle();
  t.pickRow("README.md");
  await t.settle();
  const md = () => findNodes(t.render(), (n) => n.__calls.some(([k]) => k === "TextView.markdown"))[0];
  t.click(t.render(), "sara-files-mode-source");
  const ed = made.editors.at(-1);
  ed.sel = { start: 0, end: 7 }; // "# Title": line 1
  t.tick();
  assert.deepEqual(t.view.s.selection, { path: "README.md", from: 1, to: 1 });
  t.click(t.render(), "sara-files-mode-preview");
  assert.equal(t.view.s.selection, null, "Preview does not show what Source selected");
  const source = callOf(md(), "TextView.markdown")[1][1];
  const start = source.indexOf("<script>");
  callOf(md(), "on_selection_change")[1][0]({ text: "x", range: { start, end: start + 5 } }, t.cx);
  assert.deepEqual(t.view.s.selection, { path: "README.md", from: 3, to: 3 });
  t.click(t.render(), "sara-files-mode-source");
  assert.equal(t.view.s.selection, null, "line 3 is not handed on while the editor shows line 1");
  assert.equal(t.view.s.selRange, null);
  // the editor still selects line 1: the next tick makes the selection say what the editor shows
  t.tick();
  assert.deepEqual(t.view.s.selection, { path: "README.md", from: 1, to: 1 });
  assert.ok(fullText(t.render()).includes("Line 1 selected"));
});

test("files view: raw HTML in Markdown is shown as text and nothing is followed or fetched", async () => {
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = () => {
    fetched++;
    throw new Error("fetch is not allowed");
  };
  try {
    const t = await boot();
    await t.settle();
    t.pickRow("README.md");
    await t.settle();
    const tree = t.render();
    const md = findNodes(tree, (n) => n.__calls.some(([k]) => k === "TextView.markdown"))[0];
    assert.ok(md, "Markdown opens in Preview");
    assert.ok(hasCall(md, "raw_html", false), "raw HTML is literal text");
    const source = callOf(md, "TextView.markdown")[1][1];
    assert.ok(source.includes("<script>alert(1)</script>"), "the tag is in the source, to be drawn as text");
    assert.ok(source.includes("\\![x](http://example.invalid/a.png)"), "an image is defused into a link");
    assert.ok(!source.includes("\u202e"));
    const onLink = callOf(md, "on_link_click");
    assert.ok(onLink, "link clicks are taken over");
    const runs = t.view.host.calls.run.length;
    const execs = t.calls.length;
    onLink[1][0]("http://example.invalid/l", t.cx);
    onLink[1][0]("file:///etc/hosts", t.cx);
    assert.equal(t.view.host.calls.run.length, runs, "a link is not opened");
    assert.equal(t.calls.length, execs);
    assert.equal(fetched, 0);
    // a selection in the Preview maps back to the source's lines
    const onSel = callOf(md, "on_selection_change")[1][0];
    const start = source.indexOf("<script>");
    onSel({ text: "x", range: { start, end: start + 5 } }, t.cx);
    assert.deepEqual(t.view.s.selection, { path: "README.md", from: 3, to: 3 });
    onSel(null, t.cx);
    assert.equal(t.view.s.selection, null);
    // Source shows the same file in the editor, with its own line numbers
    t.click(t.render(), "sara-files-mode-source");
    assert.equal(made.editors.at(-1).opts.language, "markdown");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("files view: a stale answer is dropped", async () => {
  const hold = (c) => c.cmd === "realpath" && c.args.some((a) => a.endsWith("/src/a.js"));
  const t = await boot({ hold });
  await t.settle();
  t.pickRow("src");
  t.pickRow("src/a.js"); // its answer is held
  await within(300, ...t.cx.tasks);
  assert.equal(t.held.length, 1, "the first read is in flight");
  t.pickRow("src/lib");
  t.pickRow("src/lib/b.js");
  await within(2_000, ...t.cx.tasks.slice(-1));
  assert.equal(made.editors.at(-1).v, "export {};\n");
  await t.release(); // the old read answers now
  await within(2_000, ...t.cx.tasks);
  assert.equal(t.view.s.file.path, "src/lib/b.js", "the newer file stays");
  assert.equal(made.editors.filter((e) => e.v === A_JS).length, 0, "the late answer built nothing");
  const text = fullText(t.render());
  assert.ok(text.includes("b.js") && !text.includes("const a = 1;"));
});

test("files view: a stale tree answer is dropped when the checkout changes", async () => {
  const other = makeRepo(tempDir("sara-files-b-"), { files: { "only-here.txt": "x\n" } });
  const first = makeFixtureRepo();
  const repos = [
    { id: "r", root: first.dir, machine: null, label: "r", live: null },
    { id: "o", root: other.dir, machine: null, label: "o", live: null },
  ];
  const hold = (c) => c.args.includes("ls-files") && c.opts.cwd === first.dir;
  const t = await boot({ repo: first, repos, hold });
  await within(300, ...t.cx.tasks);
  assert.equal(t.held.length, 1, "the first list is in flight");
  t.click(t.render(), "sara-files-checkout");
  t.click(t.render(), "sara-files-pick-1");
  await within(3_000, ...t.cx.tasks.slice(-1));
  assert.deepEqual(treeRows(t.render()).map((r) => r.key), ["only-here.txt"]);
  await t.release();
  await within(3_000, ...t.cx.tasks);
  assert.deepEqual(treeRows(t.render()).map((r) => r.key), ["only-here.txt"], "the old list does not replace the new one");
});

test("files view: a call with no answer for 20 s says Still waiting and Retry asks again", async () => {
  let hold = (c) => c.args.includes("ls-files");
  const t = await boot({ hold: (c) => hold(c) });
  await within(300, ...t.cx.tasks);
  assert.ok(!fullText(t.render()).includes("Still waiting"), "not yet");
  t.clock.t += 19_000;
  t.tick();
  assert.ok(!fullText(t.render()).includes("Still waiting"), "19 s is inside the bound");
  t.clock.t += 2_000;
  t.tick();
  const text = fullText(t.render());
  assert.ok(text.includes("Still waiting…"), "21 s is not");
  assert.ok(byId(t.render(), "sara-files-retry"), "with a Retry button");
  assert.equal(t.view.s.req.tree.state, "loading", "the call has not been given up yet");
  // past LOST_AFTER_MS the git service gives the call up (Lost): the request says lost, and still waits with Retry
  t.clock.t += LOST_AFTER_MS;
  t.tick();
  await within(3_000, ...t.cx.tasks);
  assert.equal(t.view.s.req.tree.state, "lost", "SA-20's Lost is not shown as a failure");
  assert.ok(fullText(t.render()).includes("Still waiting…"));
  assert.ok(!fullText(t.render()).includes("git could not be run"), "no failure text for a lost call");
  assert.ok(byId(t.render(), "sara-files-retry"), "with a Retry button");
  hold = () => false; // the reload ended, the new call is answered
  t.click(t.render(), "sara-files-retry");
  await within(3_000, ...t.cx.tasks.slice(-1));
  assert.ok(t.rowsText().some((x) => x.includes("README.md")));
  assert.ok(!fullText(t.render()).includes("Still waiting"));
  await t.release(); // the lost answer arrives late and changes nothing
  await within(2_000, ...t.cx.tasks);
  assert.ok(t.rowsText().some((x) => x.includes("README.md")));
});

test("files view: the mode is kept across text files, and a binary file shows its reason", async () => {
  const t = await boot();
  await t.settle();
  t.pickRow("src");
  t.pickRow("src/a.js");
  await t.settle();
  t.click(t.render(), "sara-files-mode-source");
  t.pickRow("src/lib");
  t.pickRow("src/lib/b.js");
  await t.settle();
  assert.equal(t.view.s.mode, "source", "still Source");
  assert.equal(made.editors.at(-1).v, "export {};\n");
  t.pickRow("bin");
  t.pickRow("bin/blob.bin");
  await t.settle();
  const text = fullText(t.render());
  assert.ok(text.includes("Binary file"), "the reason");
  assert.ok(text.includes("6 B"), "and its size");
  assert.equal(t.view.s.mode, "source");
  t.pickRow("untracked.txt");
  await t.settle();
  assert.equal(made.editors.at(-1).v, "not committed\n", "an untracked working file reads");
});

test("files view: a file over 512 KB shows the reason, a bounded preview and a truncation notice", async () => {
  const t = await boot();
  await t.settle();
  t.pickRow("big.txt");
  await t.settle();
  let text = fullText(t.render());
  assert.ok(text.includes("first 512 KB of 584 KB"), "the notice has the size beside its bound");
  assert.ok(text.includes("512 KB limit"));
  assert.equal(made.editors.at(-1).v.length, 524_288, "the preview is the bounded part");
  // the committed version is never pulled: its size is read first
  const callsBefore = t.calls.length;
  t.click(t.render(), "sara-files-version-base");
  await t.settle();
  text = fullText(t.render());
  assert.ok(text.includes("Over the 512 KB read limit"));
  assert.ok(!t.calls.slice(callsBefore).some((c) => c.args.includes("cat-file")), "no blob was pulled");
});

test("files view: Diff is against a labelled base and capped", async () => {
  const t = await boot();
  await t.settle();
  writeFileSync(join(t.repo.dir, "src", "a.js"), A_JS.replace("const c = 3;", "const c = 33;"));
  t.pickRow("src");
  t.pickRow("src/a.js");
  await t.settle();
  t.click(t.render(), "sara-files-mode-diff");
  await t.settle();
  const text = fullText(t.render());
  assert.ok(text.includes("working tree vs HEAD"), "the base is named");
  assert.ok(text.includes(t.repo.head().slice(0, 7)), "with its short id");
  const diff = made.editors.at(-1);
  assert.ok(diff.v.includes("-const c = 3;") && diff.v.includes("+const c = 33;"));
  assert.equal(diff.opts.readonly, true);
  // the base is a choice: main is the same commit here, and the label follows it
  t.click(t.render(), "sara-files-base-main");
  await t.settle();
  assert.ok(fullText(t.render()).includes("working tree vs main"));
  // the cap: a change over 200,000 bytes is cut, and the notice has the bound
  writeFileSync(join(t.repo.dir, "src", "a.js"), "x".repeat(250_000) + "\n");
  t.pickRow("src/a.js"); // Diff is still the mode: the file reads and the diff runs again
  await t.settle();
  assert.ok(fullText(t.render()).includes("200,000"), "the diff cap is shown");
});

// ---- SA-32: Open in editor is a menu of the editors on this Mac -----------------------------------------------------
// Herdr ships no `editor` mod, so the old pane.split opened nothing. The menu lists what `ls` found and `open -a` hands
// the file to the one picked.

async function openMenu(t) {
  const pop = menuOf(t.render());
  assert.ok(pop, "Open in editor is a menu");
  callOf(pop, "on_open_change")[1][0](true, t.cx);
  await t.settle();
}
// the words of the menu (texts() also collects ids and colours)
const menuText = (t) => texts(byId(t.render(), "sara-files-editors")).filter((x) => !/^(#|sara-)/.test(x)).join(" | ");
const opens = (t) => t.calls.filter((c) => c.cmd === "/usr/bin/open");
const INSTALLED = ["/Applications/Cursor.app", "/Applications/Visual Studio Code.app", "/System/Applications/TextEdit.app"];

test("files view: Open in editor lists the editors on this Mac and opens the file in the one picked (SA-32)", async () => {
  const t = await boot({ apps: { installed: INSTALLED } });
  await t.settle();
  t.pickRow("src");
  t.pickRow("src/a.js");
  await t.settle();
  assert.equal(t.calls.filter((c) => c.cmd === "/bin/ls").length, 0, "nothing is looked for before the menu opens");
  await openMenu(t);
  assert.equal(t.calls.filter((c) => c.cmd === "/bin/ls").length, 1, "one look");
  assert.equal(menuText(t), "Open in | Visual Studio Code | Cursor | TextEdit", "the catalogue's order");
  t.click(t.render(), "sara-files-editor-1");
  await t.settle();
  assert.deepEqual(opens(t).map((c) => c.args), [["-a", "/Applications/Cursor.app", join(t.repo.dir, "src", "a.js")]]);
  assert.equal(t.view.host.calls.run.length, 0, "no pane is split");
  assert.equal(t.view.s.editors.open, false, "picking closes the menu");
  assert.equal(menuOf(t.render()).__calls.find(([k]) => k === "content"), undefined, "and it is drawn closed");

  // the menu looks again each time it opens, and shows what it found meanwhile
  callOf(menuOf(t.render()), "on_open_change")[1][0](true, t.cx);
  assert.equal(menuText(t), "Open in | Visual Studio Code | Cursor | TextEdit", "the list found before stays while it looks");
  await t.settle();
  assert.equal(t.calls.filter((c) => c.cmd === "/bin/ls").length, 2);

  // a link that leaves the checkout is never opened
  t.pickRow("link.txt");
  await t.settle();
  if (menuOf(t.render())) {
    await openMenu(t);
    t.click(t.render(), "sara-files-editor-0");
    await t.settle();
  }
  assert.equal(opens(t).length, 1, "no second open");
  assert.ok(fullText(t.render()).includes("outside the checkout"), "the link says why it was not read");
  assert.ok(!fullText(t.render()).includes("OUTSIDE-NEVER-SHOWN"));
  // a checkout on another machine, a sensitive path, a path that is not a path: disabled, each with its reason
  assert.match(openReason({ root: "/srv/x", machine: "vps" }, "a.txt", []), /vps/);
  assert.match(openReason({ root: "/srv/x", machine: "vps" }, "a.txt", []), /local/i);
  assert.match(openReason({ root: "/a", machine: null }, ".env", []), /sensitive/);
  assert.ok(openReason({ root: "/a", machine: null }, "../etc/passwd", []));
  assert.ok(openReason({ root: "/a", machine: null }, "a/./b", []));
  assert.ok(openReason({ root: "/a", machine: null }, null, []));
  assert.equal(openReason({ root: "/a", machine: null }, "src/a.js", []), null);
});

test("files view: a file that becomes a link out of the checkout after it was read is not opened", async () => {
  const t = await boot({ apps: { installed: INSTALLED } });
  await t.settle();
  t.pickRow("src");
  t.pickRow("src/a.js");
  await t.settle();
  assert.equal(t.view.s.file.state, "text", "it read fine");
  const outside = join(tempDir("sara-outside-"), "target.txt");
  writeFileSync(outside, "OUTSIDE-NEVER-SHOWN\n");
  rmSync(join(t.repo.dir, "src", "a.js"));
  symlinkSync(outside, join(t.repo.dir, "src", "a.js"));
  await openMenu(t); // still enabled: the view has not read it again
  t.click(t.render(), "sara-files-editor-0");
  await t.settle();
  assert.equal(opens(t).length, 0, "no open");
  assert.ok(fullText(t.render()).includes("outside the checkout"), "the notice says why");
  assert.ok(!fullText(t.render()).includes("OUTSIDE-NEVER-SHOWN"));
});

test("files view: Open in editor says when it found no editor, could not look, or the editor did not open (SA-32)", async () => {
  const pick = async (apps) => {
    const t = await boot({ apps });
    await t.settle();
    t.pickRow("src");
    t.pickRow("src/a.js");
    await t.settle();
    await openMenu(t);
    return t;
  };
  const none = await pick({ installed: [] });
  assert.equal(menuText(none), "Open in | No editor found in Applications");
  const broken = await pick({ lsFails: true });
  assert.equal(menuText(broken), "Open in | Could not look for editors");
  let code = 1;
  const refused = await pick({ installed: INSTALLED, openCode: () => code });
  refused.click(refused.render(), "sara-files-editor-1");
  await refused.settle();
  assert.equal(opens(refused).length, 1);
  const text = fullText(refused.render());
  assert.ok(text.includes("Cursor did not open src/a.js"), text.slice(0, 400));
  for (const t of [none, broken, refused]) assert.ok(!fullText(t.render()).includes("SECRET-DETAIL"), "an error's own text is never drawn");
  // a later pick that works clears the notice
  code = 0;
  await openMenu(refused);
  refused.click(refused.render(), "sara-files-editor-0");
  await refused.settle();
  assert.deepEqual(opens(refused).map((c) => c.args[1]), ["/Applications/Cursor.app", "/Applications/Visual Studio Code.app"]);
  assert.ok(!fullText(refused.render()).includes("did not open"));
});

test("files view: an older look for editors that answers last does not replace the newer list (SA-32's review)", async () => {
  let answerFirst = null;
  const t = await boot({ apps: { ls: (n) => (n === 1 ? new Promise((r) => (answerFirst = r)) : ["/Applications/Cursor.app"]) } });
  await t.settle();
  t.pickRow("src");
  t.pickRow("src/a.js");
  await t.settle();
  const setOpen = (open) => callOf(menuOf(t.render()), "on_open_change")[1][0](open, t.cx);
  setOpen(true); // the first look hangs
  setOpen(false);
  setOpen(true); // the second answers at once
  await new Promise((r) => setImmediate(r));
  assert.equal(menuText(t), "Open in | Cursor");
  answerFirst(["/System/Applications/TextEdit.app"]); // then the first one answers
  await t.settle();
  assert.equal(menuText(t), "Open in | Cursor", "the older answer is dropped");
});

test("files view: the notice that an editor did not open names the file as the header does (SA-32's review)", async () => {
  // weird<U+202E>txt.md: a right-to-left override would draw the name reversed; cleanName drops it, as in the header
  const t = await boot({ apps: { installed: INSTALLED, openCode: 1 } });
  await t.settle();
  t.pickRow("weird\u202etxt.md");
  await t.settle();
  await openMenu(t);
  t.click(t.render(), "sara-files-editor-0");
  await t.settle();
  assert.equal(opens(t).length, 1, "it was handed to the editor, which failed");
  const notice = texts(t.render()).find((x) => typeof x === "string" && x.includes("did not open"));
  assert.equal(notice, "Visual Studio Code did not open weirdtxt.md");
});

test("files view: the version and base toggles read again after a refusal that is not sensitivity", async () => {
  // an untracked file is not in HEAD: HEAD says so, and Working tree must read it again
  const t = await boot();
  await t.settle();
  t.pickRow("untracked.txt");
  await t.settle();
  assert.equal(t.view.s.file.state, "text");
  t.click(t.render(), "sara-files-version-base");
  await t.settle();
  assert.equal(t.view.s.file.state, "refused");
  assert.equal(t.view.s.file.reason, "not-found");
  assert.ok(fullText(t.render()).includes("Not found in this version"));
  t.click(t.render(), "sara-files-version-working");
  await t.settle();
  assert.equal(t.view.s.file.state, "text", "Working tree reads the file again");
  assert.equal(made.editors.at(-1).v, "not committed\n");
  assert.ok(!fullText(t.render()).includes("Not found in this version"));
  assert.ok(menuOf(t.render()), "Open in editor is enabled again: its menu is drawn");

  // a file the HEAD commit dropped but main still has: the base toggle reads it at main
  const dir = tempDir("sara-files-base-");
  const repo = makeRepo(dir, { files: { "moved.txt": "at main\n", "keep.txt": "k\n" } });
  repo.git(["checkout", "-q", "-b", "work"]);
  repo.git(["rm", "-q", "moved.txt"]);
  repo.git(["commit", "-q", "-m", "drop moved.txt"]);
  writeFileSync(join(dir, "moved.txt"), "back, untracked\n");
  const u = await boot({ repo });
  await u.settle();
  u.pickRow("moved.txt");
  await u.settle();
  assert.equal(u.view.s.file.state, "text");
  u.click(u.render(), "sara-files-version-base");
  await u.settle();
  assert.equal(u.view.s.file.reason, "not-found", "missing at HEAD");
  u.click(u.render(), "sara-files-base-main");
  await u.settle();
  assert.equal(u.view.s.file.state, "text", "the base toggle reads it at main");
  assert.equal(made.editors.at(-1).v, "at main\n");
  assert.ok(!fullText(u.render()).includes("Not found in this version"));
});

test("files view: an answer with no text that is not 'too-large' is shown as refused, with its reason", async () => {
  const t = await boot();
  await t.settle();
  t.view.s.git.readWorking = async () => ({ ok: true, reason: "changed", text: null, truncated: false, binary: false, size: 5 });
  t.pickRow("src");
  t.pickRow("src/a.js");
  await t.settle();
  assert.equal(t.view.s.file.state, "refused");
  assert.equal(t.view.s.file.reason, "changed");
  const text = fullText(t.render());
  assert.ok(text.includes("Content not shown"), "an unknown reason is still said plainly");
  assert.ok(!text.includes("Over the 512 KB read limit"), "and is not mistaken for a big file");
});

test("files view: the header of a file whose name holds a bidi override is drawn without it", async () => {
  const t = await boot();
  await t.settle();
  t.pickRow("weird\u202etxt.md");
  await t.settle();
  assert.equal(t.view.s.file?.path, "weird\u202etxt.md", "the file is open");
  const drawn = texts(t.render()); // the tree's rows are drawn by its list; this is the rest, the header included
  assert.ok(drawn.includes("weirdtxt.md"), "the header says the cleaned path");
  assert.ok(!drawn.some((x) => x.includes("\u202e")), "no override in the header");
  assert.ok(!fullText(t.render()).includes("\u202e"));
});

test("files view: file text is cleaned of controls and bidi before it is drawn", async () => {
  const repo = makeFixtureRepo();
  writeFileSync(join(repo.dir, "untracked.txt"), "a\u202eb\u0007c\r\nمی\u200cخواهم\t\u2066x\n");
  const t = await boot({ repo });
  await t.settle();
  t.pickRow("untracked.txt");
  await t.settle();
  assert.equal(made.editors.at(-1).v, "abc\nمی\u200cخواهم\tx\n", "controls and bidi gone; ZWNJ, tab and line breaks stay");
});

test("files view: a checkout with a bad root says so instead of throwing", async () => {
  const t = await boot({ repos: [{ id: "r", root: "relative/path", machine: null, label: "r", live: null }] });
  await t.settle();
  const text = fullText(t.render());
  assert.ok(text.includes("The checkout path is not usable"));
});

test("files view: Refresh lists a file that appeared after the first listing", async () => {
  const t = await boot();
  await t.settle();
  assert.ok(!t.rowsText().some((x) => x.includes("later.txt")));
  writeFileSync(join(t.repo.dir, "later.txt"), "new\n");
  t.click(t.render(), "sara-files-refresh");
  await t.settle();
  assert.ok(t.rowsText().some((x) => x.includes("later.txt")));
});

// M3 live smoke (2026-12-01): with the window hidden nothing is listed, and a "0 / 20,000 files" summary read as an empty checkout.
test("files: no count before the first listing", async () => {
  const shown = { v: false };
  const t = await boot({ visible: () => shown.v });
  await t.settle();
  t.tick();
  await t.settle();
  const NOTE = "Not listed yet: files are listed while the window is shown";
  let text = fullText(t.render());
  assert.ok(text.includes(NOTE), `the summary says nothing was listed: ${text}`);
  assert.ok(!text.includes("/ 20,000"), "and shows no count");
  assert.ok(!text.includes("0 /"), "not a zero either");
  assert.equal(t.calls.length, 0, "the visibility rule stands: no exec while the window is hidden");

  // the window is shown: the next tick lists the checkout, and the count takes the note's place
  shown.v = true;
  t.tick();
  await t.settle();
  text = fullText(t.render());
  assert.ok(!text.includes(NOTE), "listed: the note is gone");
  assert.ok(text.includes("/ 20,000 files"), `the count beside its cap: ${text}`);
  assert.ok(t.calls.some((c) => c.cmd === "git"), "the tree was read");
  assert.ok(t.rowsText().some((x) => x.includes("README.md")), "and its files are listed");
});
