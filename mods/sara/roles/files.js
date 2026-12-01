// Files (design §7): a checkout picker, a searchable tree (git's own file list, at most 20,000 entries), and a viewer
// with Preview, Source and Diff. Every read goes through SA-20's git service with the project's sensitive globs; a
// sensitive path is listed, dimmed, and never read. The reads start from init, a click, or the timer, never from
// render. Each query carries a token and a stale answer is dropped; one with no answer for 20 s says "Still waiting…".
// The line selection lives in `view.s.selection = {path, from, to}` (plan: SA-22) and `view.s.selectionVersion`
// ({kind: "working"} or {kind: "base", label, ref}), read by roles/files/handoff.js.
import { div } from "gpui-kit";
import { InputState, VirtualListScrollHandle, h_flex, v_flex } from "gpui-base";
import { shared } from "herdr";
import { findEditors, openInApp } from "../adapters/editors.js";
import { createGit } from "../adapters/git.js";
import { getWorkspace } from "../adapters/workspace.js";
import {
  buildTree, capPaths, checkoutsOf, cleanBlock, cleanName, countFiles, filterTree, flattenTree, languageFor, linesOfRange,
  makeSelection, moreNotListed, neutralizeMarkdown, reasonText,
} from "../core/filetree.js";
import { isSensitive } from "../core/paths.js";
import { button, colors, emptyState } from "../ui/kit.js";
import { absolutePath, labelOf, makeEditor, openReason, viewerPane } from "./files/viewer.js";
import { treePane, treeSummary } from "./files/tree.js";

const TICK_MS = 100;
const DEBOUNCE_MS = 250; // typing in the search box
const STALL_MS = 20_000; // a query with no answer for this long says "Still waiting…" (a reload can lose a call)

const SAMPLE_PATHS = ["README.md", ".env", "docs/notes.md", "src/main.js", "src/lib/util.js"];
const SAMPLE_PATH = "src/main.js";
const SAMPLE_TEXT = "// A sample file, drawn by the check render: no repository is read.\nexport function main() {\n  return 1;\n}\n";

// ---- state ----

function release(editor) {
  try {
    editor?.release();
  } catch {
    // already freed
  }
}

function dropDiff(s) {
  release(s.diff?.editor);
  s.diff = null;
}

function resetFile(s) {
  release(s.editor);
  dropDiff(s);
  s.editor = null;
  s.file = null;
  s.selection = null;
  s.selectionVersion = null;
  s.selRange = null;
  s.notice = null;
}

const baseOf = (s) => s.bases.find((b) => b.id === s.baseId) ?? s.bases[0] ?? null;

// One query at a time per kind. `work()` starts the host call (synchronously: it runs in the task's first part);
// `done(value, cx, alive)` applies the answer and returns a reason to fail the request, or null. An answer whose
// token is no longer current is dropped without a trace.
function request(view, cx, kind, work, done) {
  const s = view.s;
  const token = ++s.tok[kind];
  const rec = { token, since: view.host.now(), state: "loading", reason: null, stalled: false, work, done };
  s.req[kind] = rec;
  cx.spawn(async (cx2) => {
    let value;
    try {
      value = await work();
    } catch (e) {
      if (token !== s.tok[kind]) return;
      rec.state = e?.name === "Lost" ? "lost" : "failed";
      rec.reason = typeof e?.reason === "string" ? e.reason : "exec-failed";
      cx2.notify();
      return;
    }
    if (token !== s.tok[kind]) return;
    let verdict;
    try {
      verdict = await done(value, cx2, () => token === s.tok[kind]);
    } catch {
      verdict = "git-failed"; // an answer that cannot be shown fails the request instead of ending the task unseen
    }
    if (token !== s.tok[kind]) return;
    if (typeof verdict === "string") {
      rec.state = "failed";
      rec.reason = verdict;
    } else s.req[kind] = null;
    cx2.notify();
  });
}

function retry(view, kind, cx) {
  const rec = view.s.req[kind];
  if (rec) request(view, cx, kind, rec.work, rec.done);
}

// ---- loading ----

function targetOf(view) {
  const projects = getWorkspace(view.host).model.projects;
  if (!projects.length) return { none: getWorkspace(view.host).model.builtAt ? "No projects in the registry" : "Loading projects…" };
  const sel = shared("sara.sel");
  const project = projects.find((p) => p.id === sel?.projectId) ?? projects[0];
  const list = checkoutsOf(project);
  if (!list.length) return { project, none: "This project has no repository" };
  const pick = list.find((x) => x.key === view.s.checkoutKey) ?? list[0];
  return { project, list, pick, key: `${project.id}\n${pick.key}` };
}

function loadCheckout(view, cx, t) {
  const s = view.s;
  const repo = { root: t.pick.root, machine: t.pick.machine };
  s.target = t.key;
  s.repo = repo;
  s.project = t.project;
  s.tree = null;
  s.bases = [];
  s.open = new Set();
  s.tok.file++;
  s.tok.diff++;
  s.req.file = null;
  s.req.diff = null;
  resetFile(s);
  request(view, cx, "tree", () => s.git.lsFiles(repo), async (r, cx2, alive) => {
    if (!r.ok) return r.reason;
    const capped = capPaths(r.files, { truncated: r.truncated });
    s.tree = { nodes: buildTree(capped.paths), capped };
    cx2.notify();
    // The two bases a file can be compared with (HEAD, and main or master), as commit ids so a branch that moves
    // while the view is open does not change what a diff says.
    const bases = [];
    try {
      for (const [id, names] of [["head", ["HEAD"]], ["main", ["main", "master"]]]) {
        for (const name of names) {
          const found = await s.git.resolve(repo, name);
          if (!alive()) return null;
          if (found.ok) {
            bases.push({ id, label: name, ref: found.oid, short: found.oid.slice(0, 7) });
            break;
          }
        }
      }
    } catch {
      // no bases: the view still lists and reads the working tree
    }
    s.bases = bases;
    return null;
  });
}

function openFile(view, cx, path) {
  const s = view.s;
  s.tok.file++;
  s.tok.diff++;
  s.req.file = null;
  s.req.diff = null;
  resetFile(s);
  s.file = { path, state: "loading", version: s.version };
  if (isSensitive(path, s.project.sensitive)) {
    s.file = { path, state: "refused", reason: "sensitive", version: s.version }; // never read
    if (s.mode === "diff") s.diff = { path, state: "refused", reason: "sensitive" };
    return;
  }
  loadFile(view, cx);
  if (s.mode === "diff") loadDiff(view, cx);
}

function loadFile(view, cx) {
  const s = view.s;
  const path = s.file.path;
  const version = s.version;
  const base = baseOf(s);
  const sensitive = s.project.sensitive;
  if (version === "base" && !base) {
    s.file = { path, state: "refused", reason: "bad-ref", version };
    return;
  }
  s.file = { path, state: "loading", version };
  s.req.file = null;
  request(view, cx, "file", () => (version === "working" ? s.git.readWorking(s.repo, path, { sensitive }) : s.git.show(s.repo, base.ref, path, { sensitive })), async (r, cx2) => {
    if (r.ok === false) s.file = { path, state: "refused", reason: r.reason, version };
    else if (r.binary) s.file = { path, state: "binary", size: r.size, version };
    else if (r.reason === "too-large") s.file = { path, state: "too-large", size: r.size, version };
    else if (r.text === null) s.file = { path, state: "refused", reason: r.reason, version }; // any other answer without text, as loadDiff shows it
    else {
      const text = cleanBlock(r.text);
      const language = languageFor(path);
      const editor = makeEditor({ language, value: text, line_numbers: true, soft_wrap: s.mode === "preview" });
      s.editor = editor;
      s.file = { path, state: "text", text, truncated: r.truncated, size: r.size, version, md: language === "markdown" ? neutralizeMarkdown(text) : null };
    }
    cx2.notify();
    return null;
  });
}

function loadDiff(view, cx) {
  const s = view.s;
  dropDiff(s);
  const path = s.file.path;
  const base = baseOf(s);
  const sensitive = s.project.sensitive;
  if (isSensitive(path, sensitive)) {
    s.diff = { path, state: "refused", reason: "sensitive" };
    return;
  }
  if (!base) {
    s.diff = { path, state: "refused", reason: "bad-ref" };
    return;
  }
  s.diff = { path, baseId: base.id, state: "loading" };
  s.req.diff = null;
  request(view, cx, "diff", () => s.git.diff(s.repo, { base: base.ref, to: null, path, sensitive }), async (r, cx2) => {
    const at = { path, baseId: base.id };
    if (r.ok === false) s.diff = { ...at, state: "refused", reason: r.reason };
    else if (r.binary) s.diff = { ...at, state: "binary" };
    else if (r.reason === "too-large") s.diff = { ...at, state: "too-large" };
    else {
      const text = cleanBlock(r.text ?? "");
      const editor = text === "" ? null : makeEditor({ language: "diff", value: text, line_numbers: false, soft_wrap: false });
      s.diff = { ...at, state: "ok", text, truncated: r.truncated, editor };
    }
    cx2.notify();
    return null;
  });
}

// ---- the timer: debounce, new target, stalled queries, the editor's selection ----

// The version of the lines: the working tree, or a base with the commit id it resolved to when the view listed it
// (a label like "HEAD (a1b2c3d)" alone would name another commit after a Refresh).
function setSelection(s, sel) {
  s.selection = sel;
  const base = sel && s.file.version === "base" ? baseOf(s) : null;
  s.selectionVersion = !sel ? null : base ? { kind: "base", label: labelOf(base), ref: base.ref } : { kind: "working" };
}

function pollSelection(s) {
  const f = s.file;
  if (!s.editor || !f || f.state !== "text" || s.mode === "diff" || (s.mode === "preview" && f.md != null)) return false;
  let range;
  try {
    range = s.editor.selected_range();
  } catch {
    return false; // the state was released
  }
  if (!range || (s.selRange && s.selRange.start === range.start && s.selRange.end === range.end)) return false;
  s.selRange = { start: range.start, end: range.end };
  setSelection(s, makeSelection(f.path, linesOfRange(f.text, range)));
  return true;
}

function tick(view, cx) {
  const s = view.s;
  const host = view.host;
  if (host.checking() || !s.git) return;
  s.git.sweep(); // a call a reload lost frees its slot, so a queued one starts
  const now = host.now();
  let changed = false;
  if (s.typed !== null && now - s.typedAt >= DEBOUNCE_MS) {
    s.query = s.typed;
    s.typed = null;
    changed = true;
  }
  if (host.visible()) {
    const t = targetOf(view);
    if (t.key && t.key !== s.target) {
      loadCheckout(view, cx, t);
      changed = true;
    }
    if (pollSelection(s)) changed = true;
  }
  for (const rec of Object.values(s.req)) {
    if (rec && rec.state === "loading" && !rec.stalled && now - rec.since > STALL_MS) {
      rec.stalled = true;
      changed = true;
    }
  }
  if (changed) cx.notify();
}

// ---- the pieces of the render ----

function waitingLine(view, kind, c, id) {
  const rec = view.s.req[kind];
  if (!rec) return null;
  const waiting = rec.state === "lost" || (rec.state === "loading" && rec.stalled);
  const failed = rec.state === "failed";
  if (!waiting && !failed) return null;
  return h_flex().flex_none().px(12).py(6).gap(8).items_center()
    .child(div().text_size(12).text_color(c.amber).child(waiting ? "Still waiting…" : reasonText(rec.reason)))
    .child(button({ id, label: "Retry", onClick: (_e, cx2) => retry(view, kind, cx2) }));
}

// "Open in editor" (SA-32) is a menu of the editors installed on this Mac. Herdr has no editor mod to split a pane with,
// so the file goes to the app the owner picks. Each opening of the menu looks again (one `ls`): an editor installed
// since shows, and a look lost to a reload is simply started again; a list already found stays while it looks.
function setEditorMenu(view, cx, open) {
  const m = view.s.editors;
  m.open = open;
  if (open) {
    const tok = ++m.tok;
    if (m.state !== "ok") m.state = "looking";
    cx.spawn(async (cx2) => {
      const r = await findEditors(view.host);
      if (tok !== m.tok) return;
      if (r.ok) {
        m.state = "ok";
        m.list = r.editors;
      } else if (m.state !== "ok") m.state = "failed";
      cx2.notify();
    });
  }
  cx.notify();
}

function openInEditor(view, cx, editor) {
  const s = view.s;
  s.editors.open = false;
  if (openReason(s.repo, s.file?.path, s.project.sensitive) !== null || s.file.state === "refused") return;
  s.notice = null;
  const path = s.file.path;
  const abs = absolutePath(view.host, s.repo, path);
  cx.spawn(async (cx2) => {
    try {
      // Resolves the path on the checkout's own machine: a link out of the checkout, or a folder, is refused here.
      // Known gap (one exec round trip): the editor receives the unresolved path, so a link swapped in after this
      // probe is opened. Closing it needs readWorking to return its canonical path (SA-20); the editor reads later anyway.
      const probe = await s.git.readWorking(s.repo, path, { maxBytes: 1, sensitive: s.project.sensitive });
      if (!probe.ok) s.notice = reasonText(probe.reason);
      // never the error's own text; the name cleaned as the header draws it (a bidi control would reverse it)
      else if (!(await openInApp(view.host, editor, abs))) s.notice = `${editor.name} did not open ${cleanName(path)}`;
    } catch (e) {
      s.notice = e?.name === "Lost" ? "Still waiting… try again" : reasonText(e?.reason);
    }
    cx2.notify();
  });
  cx.notify();
}

function pickerRows(view, c, t) {
  const s = view.s;
  return v_flex().flex_none().px(12).py(4).gap(2).bg(c.side).border_b(1).border_color(c.lineSoft).children(
    t.list.map((x, i) =>
      h_flex().id(`sara-files-pick-${i}`).h(24).px(8).items_center().rounded(4).cursor_pointer()
        .bg(x.key === t.pick.key ? c.lift : c.side).text_size(12).text_color(x.key === t.pick.key ? c.ink : c.body)
        .on_click((_e, cx2) => {
          s.checkoutKey = x.key;
          s.pickerOpen = false;
          const next = targetOf(view);
          if (next.key && next.key !== s.target) loadCheckout(view, cx2, next);
          cx2.notify();
        })
        .child(div().truncate().child(x.text)),
    ),
  );
}

// ---- the role ----

export default {
  init(view, _props, cx) {
    const s = view.s;
    s.tok = { tree: 0, file: 0, diff: 0 };
    s.req = { tree: null, file: null, diff: null };
    s.git = null;
    s.target = null;
    s.repo = null;
    s.project = null;
    s.checkoutKey = null;
    s.pickerOpen = false;
    s.editors = { open: false, state: "idle", list: [], tok: 0 }; // the Open in editor menu
    s.tree = null;
    s.bases = [];
    s.baseId = "head";
    s.version = "working"; // "working" | "base"
    s.mode = "preview"; // kept across text files
    s.open = new Set();
    s.query = "";
    s.typed = null;
    s.typedAt = 0;
    s.memo = null;
    s.sample = false;
    resetFile(s);
    s.scroll = VirtualListScrollHandle.new();
    s.search = InputState.new({ placeholder: "Filter files" });
    s.search.on("change", (_e, cx2) => {
      s.typed = String(s.search.value() ?? "");
      s.typedAt = view.host.now();
      cx2?.notify?.();
    });
    if (view.host.checking()) {
      // The check render draws a sample and reads nothing.
      const capped = capPaths(SAMPLE_PATHS);
      s.sample = true;
      s.tree = { nodes: buildTree(capped.paths), capped };
      s.open = new Set(["src"]);
      s.file = { path: SAMPLE_PATH, state: "text", text: SAMPLE_TEXT, truncated: false, size: SAMPLE_TEXT.length, version: "working", md: null };
      s.editor = makeEditor({ language: languageFor(SAMPLE_PATH), value: SAMPLE_TEXT, line_numbers: true, soft_wrap: false });
      return;
    }
    s.git = createGit(view.host);
    cx.timer.every(TICK_MS, (cx2) => tick(view, cx2));
    tick(view, cx); // a call made directly in init settles after a layout switch
  },

  close(view) {
    resetFile(view.s);
  },

  render(view, cx) {
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps this copy current
    const c = colors();
    const s = view.s;
    let t = null;
    if (!s.sample) {
      t = targetOf(view);
      if (t.none) return emptyState(t.none);
    }
    const project = s.sample ? null : t.project;
    const sensitive = project?.sensitive ?? [];

    // The visible rows, remembered until the tree, the folds or the query change.
    const query = s.query.trim();
    if (s.tree && (!s.memo || s.memo.tree !== s.tree || s.memo.open !== s.open || s.memo.query !== query)) {
      const nodes = filterTree(s.tree.nodes, query);
      s.memo = { tree: s.tree, open: s.open, query, rows: flattenTree(nodes, { open: s.open, all: query !== "" }), shown: query === "" ? 0 : countFiles(nodes) };
    }
    const rows = s.tree ? s.memo.rows : [];
    const total = s.tree ? s.tree.capped.paths.length : 0;
    const more = s.tree ? moreNotListed(s.tree.capped) : null;
    const treeRec = s.req.tree;
    const loadingTree = s.tree === null && treeRec?.state === "loading" && !treeRec.stalled;
    const treeStatus = waitingLine(view, "tree", c, "sara-files-retry");

    const onItem = (path, cx2) => {
      const row = rows.find((r) => r.path === path);
      if (!row || s.sample) return;
      if (row.dir) s.open = s.open.has(path) ? new Set([...s.open].filter((p) => p !== path)) : new Set([...s.open, path]);
      else openFile(view, cx2, path);
      cx2.notify();
    };
    const tree = treePane(view, {
      c, rows, selected: s.file?.path ?? null, sensitive, search: s.search, scroll: s.scroll,
      summary: loadingTree ? "Listing files…" : treeSummary({ total, shown: s.memo?.shown ?? 0, query, started: s.sample || s.target === t.key }),
      more, status: treeStatus,
      empty: s.tree ? (query !== "" ? "No file matches" : "No files in this checkout") : "",
      onItem,
    });

    const base = baseOf(s);
    const blocked = s.sample ? "Sample: nothing to open" : s.file ? (s.file.state === "refused" ? reasonText(s.file.reason) : openReason(s.repo, s.file.path, sensitive)) : null;
    const viewer = viewerPane(view, cx, {
      c, s, project, repo: s.repo, base: s.sample ? null : base, bases: s.bases,
      openBlocked: s.file ? blocked : "Pick a file first",
      waiting: { file: waitingLine(view, "file", c, "sara-files-retry-file"), diff: waitingLine(view, "diff", c, "sara-files-retry-diff") },
      onMode: (id, cx2) => {
        if (id !== s.mode) {
          // The selection belongs to the view that made it: Preview's range is in the Markdown copy, Source's in the editor.
          s.selRange = null;
          setSelection(s, null);
        }
        s.mode = id;
        s.editor?.set_soft_wrap(id === "preview");
        if (id === "diff" && s.file && !s.sample && (!s.diff || s.diff.baseId !== base?.id || s.diff.path !== s.file.path)) loadDiff(view, cx2);
        cx2.notify();
      },
      onVersion: (id, cx2) => {
        if (id === s.version) return;
        s.version = id;
        // Only a sensitive path is never read again; any other refusal (not found in the other version, ...) is read afresh.
        if (s.file && !s.sample && !isSensitive(s.file.path, s.project.sensitive)) {
          const path = s.file.path;
          resetFile(s);
          s.file = { path, state: "loading", version: id };
          loadFile(view, cx2);
          if (s.mode === "diff") loadDiff(view, cx2);
        }
        cx2.notify();
      },
      onBase: (id, cx2) => {
        s.baseId = id;
        if (s.file && !s.sample) {
          if (s.version === "base" && !isSensitive(s.file.path, s.project.sensitive)) {
            const path = s.file.path;
            resetFile(s);
            s.file = { path, state: "loading", version: "base" };
            loadFile(view, cx2);
          }
          dropDiff(s);
          if (s.mode === "diff") loadDiff(view, cx2);
        }
        cx2.notify();
      },
      editors: s.editors,
      onEditorMenu: (open, cx2) => setEditorMenu(view, cx2, open),
      onPickEditor: (editor, cx2) => openInEditor(view, cx2, editor),
      onMd: (sel, cx2) => {
        const f = s.file;
        setSelection(s, sel?.range && f?.md != null ? makeSelection(f.path, linesOfRange(f.md, sel.range)) : null);
        cx2.notify();
      },
    });

    const header = h_flex().flex_none().h(36).px(12).gap(8).items_center().bg(c.side).border_b(1).border_color(c.line)
      .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.body).child(s.sample ? "Sample checkout · no repository is read" : t.pick.text))
      .when(!s.sample && t.list.length > 1, (el) => el.child(button({ id: "sara-files-checkout", label: s.pickerOpen ? "Close" : "Change checkout", onClick: (_e, cx2) => { s.pickerOpen = !s.pickerOpen; cx2.notify(); } })))
      .when(!s.sample, (el) => el.child(button({ id: "sara-files-refresh", label: "Refresh", onClick: (_e, cx2) => { const next = targetOf(view); if (next.key) loadCheckout(view, cx2, next); cx2.notify(); } })));

    return v_flex().id("sara-files").size_full().bg(c.stage).overflow_hidden()
      .child(header)
      .when(!s.sample && s.pickerOpen, (el) => el.child(pickerRows(view, c, t)))
      .child(h_flex().flex_1().min_h_0().child(tree).child(viewer));
  },
};

