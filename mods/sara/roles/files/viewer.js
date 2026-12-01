// The Files view's right pane: the file's name and chips, the Preview / Source / Diff and version controls, the
// notice for what was not shown, and the body. Markdown previews as text (raw HTML literal, no image fetched, no
// link followed); code is in a read-only editor. Everything from the repo is cleaned first (core/filetree.js).
import { div } from "gpui-kit";
import { Editor, EditorState, Popover, TextView, h_flex, v_flex } from "gpui-base";
import { settings } from "herdr";
import { expandHome } from "../../core/model.js";
import { CAPS } from "../../adapters/git.js";
import { cleanName, formatBytes, groupDigits, languageFor, reasonText } from "../../core/filetree.js";
import { isSensitive, validateRelPath } from "../../core/paths.js";
import { button, chip, emptyState, icon, noDrag, segmented } from "../../ui/kit.js";
import handoff from "./handoff.js";

// A read-only editor state, or null when Herdr refuses it. A language name this Herdr does not know is retried as
// plain text.
export function makeEditor(opts) {
  const base = { readonly: true, ...opts };
  const font = settings()?.font_family;
  if (font) base.font_family = font;
  const tries = base.language ? [base, { ...base, language: undefined }] : [base];
  for (const t of tries) {
    const o = { ...t };
    if (o.language === undefined) delete o.language;
    try {
      return EditorState.new(o);
    } catch {
      // not available with this option set: the next try, or no editor
    }
  }
  return null;
}

// Why "Open in editor" is disabled, or null when it may run. Local checkouts only; the path is validated here and
// resolved inside the checkout by the git service when the button runs.
export function openReason(repo, path, sensitive) {
  if (typeof path !== "string") return "Pick a file first";
  if (repo?.machine) return `This checkout is on ${cleanName(repo.machine)}: Sara opens local files only`;
  if (isSensitive(path, sensitive)) return "sensitive, not shown";
  const v = validateRelPath(path);
  return v.ok ? null : reasonText(v.reason);
}

// The absolute path of a file in a local checkout (the root may start with "~/").
export function absolutePath(host, repo, path) {
  let root = expandHome(repo.root, host.home());
  while (root.length > 1 && root.endsWith("/")) root = root.slice(0, -1);
  return `${root}/${path}`;
}

const linesText = (sel) => (sel.from === sel.to ? `Line ${sel.from} selected` : `Lines ${sel.from}–${sel.to} selected`);

// What a file read came to, as one line for the owner (null when there is nothing to say).
function noticeFor(file, base) {
  const limit = formatBytes(CAPS.readBytes);
  if (file.state === "text" && file.truncated) return `Showing the first ${limit} of ${formatBytes(file.size)} (${limit} limit). Open in editor for the rest.`;
  if (file.state === "too-large") return `${reasonText("too-large")}: ${formatBytes(file.size)} / ${limit} limit. Not read from ${base ? base.label : "this version"}; the working tree shows its first ${limit}.`;
  if (file.state === "binary") return `Binary file · ${formatBytes(file.size)} · content not shown`;
  if (file.state === "refused") return reasonText(file.reason);
  return null;
}

function diffNotice(diff, base) {
  const cap = groupDigits(CAPS.diffBytes);
  if (!diff) return "";
  if (diff.state === "loading") return "Reading the diff…";
  if (diff.state === "refused") return reasonText(diff.reason);
  if (diff.state === "binary") return "Binary files differ: not shown";
  if (diff.state === "too-large") return `The file is over the ${cap}-byte diff limit: its diff is not shown`;
  if (diff.text === "") return `No changes against ${base.label}. An untracked file has no diff.`;
  return diff.truncated ? `Cut at ${cap} bytes` : "";
}

export const labelOf = (b) => `${b.label} (${b.short})`;

// "Open in editor ▾" (SA-32): a menu of the editors installed on this Mac. While the file can't be opened it is the plain
// disabled button. `m` is view.s.editors: {open, state: "idle" | "looking" | "ok" | "failed", list: [{name, app}]}.
function editorMenu(c, m, ctx) {
  if (ctx.openBlocked !== null) return button({ id: "sara-files-open", label: "Open in editor", disabled: true });
  const trigger = noDrag(
    h_flex().id("sara-files-open").h(28).px(12).gap(6).flex_none().items_center().rounded(6).cursor_pointer().border(1)
      .border_color(m.open ? c.cobalt : c.line).bg(c.card).hover((st) => st.bg(c.lift)).text_size(12).font_medium()
      .text_color(c.ink).child("Open in editor").child(icon("chevron-down", { size: 12, color: c.quiet })),
  );
  const note = (text) => div().px(8).py(6).text_size(12).text_color(c.quiet).child(text);
  const rows =
    m.state === "ok" && m.list.length
      ? m.list.map((e, i) =>
          h_flex().id(`sara-files-editor-${i}`).h(28).px(8).items_center().rounded(5).cursor_pointer()
            .hover((st) => st.bg(c.lift)).text_size(12).text_color(c.body).child(div().min_w_0().truncate().child(e.name))
            .on_click((_e, cx) => ctx.onPickEditor(e, cx)),
        )
      : [note(m.state === "ok" ? "No editor found in Applications" : m.state === "failed" ? "Could not look for editors" : "Looking for editors…")];
  const menu = v_flex().id("sara-files-editors").w(240).p(4).gap(2).rounded(8).border(1).border_color(c.line).bg(c.side)
    .child(div().px(8).pt(4).pb(2).text_size(11).text_color(c.quiet).child("Open in"))
    .children(rows);
  return Popover.new("sara-files-open-popover").anchor("top_right").open(m.open)
    .on_open_change((next, cx) => ctx.onEditorMenu(next, cx))
    .trigger(trigger)
    .when(m.open, (el) => el.content(menu));
}

// ctx: {c, s (view.s), project, repo, base, bases, openBlocked, waiting: {file, diff} (elements|null),
// onMode, onVersion, onBase, editors, onEditorMenu, onPickEditor, onMd}
export function viewerPane(view, cx, ctx) {
  const { c, s, base } = ctx;
  const file = s.file;
  if (!file) return v_flex().flex_1().min_w_0().h_full().child(emptyState("Pick a file in the tree"));
  const hidden = isSensitive(file.path, ctx.project?.sensitive ?? []);
  const lang = languageFor(file.path);

  const header = h_flex().flex_none().px(12).py(8).gap(8).items_center().border_b(1).border_color(c.lineSoft)
    .child(div().flex_1().min_w_0().truncate().text_size(13).font_semibold().font_family("Geist Mono").text_color(c.ink).child(cleanName(file.path)))
    .when(lang !== null, (el) => el.child(chip({ text: lang })))
    .when(hidden, (el) => el.child(chip({ text: "sensitive", tone: "amber" })))
    .when(s.sample, (el) => el.child(chip({ text: "Sample · check render", tone: "cobalt" })));

  const controls = h_flex().flex_none().px(12).py(6).gap(8).items_center().border_b(1).border_color(c.lineSoft)
    .child(segmented({ id: "sara-files-mode", items: [{ id: "preview", label: "Preview" }, { id: "source", label: "Source" }, { id: "diff", label: "Diff" }], active: s.mode, onPick: ctx.onMode }))
    .when(base !== null, (el) =>
      el.child(segmented({ id: "sara-files-version", items: [{ id: "working", label: "Working tree" }, { id: "base", label: base.label }], active: s.version, onPick: ctx.onVersion })),
    )
    .when(ctx.bases.length > 1, (el) => el.child(segmented({ id: "sara-files-base", items: ctx.bases.map((b) => ({ id: b.id, label: b.label })), active: s.baseId, onPick: ctx.onBase })))
    .child(div().flex_1())
    .child(editorMenu(c, ctx.editors, ctx));

  const note = (text, tone) => div().flex_none().px(12).py(4).text_size(11).text_color(tone === "amber" ? c.amber : c.quiet).child(text);
  const diffMode = s.mode === "diff";
  const baseText = base ? labelOf(base) : "the base";
  const context = diffMode ? `Diff · working tree vs ${baseText}` : s.version === "base" && base ? `Showing ${baseText}` : null;
  const reason = ctx.openBlocked ?? s.notice ?? null;
  const fileNote = diffMode ? diffNotice(s.diff, base ?? { label: "the base" }) : noticeFor(file, base);
  const waiting = diffMode ? ctx.waiting.diff : ctx.waiting.file;

  // SA-24's section (Prepare handoff) is asked for every file view, with the selection or null; it may draw nothing.
  const showLines = s.selection != null && s.selection.path === file.path && !diffMode;
  const section = diffMode ? null : handoff(view, cx, { project: ctx.project, repo: ctx.repo, path: file.path, version: s.selectionVersion, selection: showLines ? s.selection : null });
  const selectionRow = showLines || section != null
    ? h_flex().flex_none().px(12).py(4).gap(8).items_center().border_b(1).border_color(c.lineSoft)
      .when(showLines, (el) => el.child(chip({ text: linesText(s.selection), tone: "cobalt" })))
      .child(div().flex_1())
      .when(section != null, (el) => el.child(section))
    : null;

  return v_flex().flex_1().min_w_0().h_full().bg(c.stage)
    .child(header)
    .child(controls)
    .when(context !== null, (el) => el.child(note(context, "quiet")))
    .when(reason != null, (el) => el.child(note(reason, "quiet")))
    .when(fileNote !== null && fileNote !== "", (el) => el.child(note(fileNote, "amber")))
    .when(selectionRow !== null, (el) => el.child(selectionRow))
    .when(waiting != null, (el) => el.child(waiting))
    .child(div().flex_1().min_h_0().child(body(ctx, file)));
}

function body(ctx, file) {
  const { c, s } = ctx;
  const editor = (state) => (state ? Editor.new(state).size_full() : emptyState("The editor could not be opened for this file"));
  if (s.mode === "diff") return s.diff?.state === "ok" && s.diff.text !== "" ? editor(s.diff.editor) : div();
  if (file.state === "loading") return div().p(12).text_size(12).text_color(c.quiet).child("Reading…");
  if (file.state !== "text") return div();
  if (s.mode === "preview" && file.md != null) {
    return div().id("sara-files-md").size_full().overflow_y_scrollbar().p(12).child(
      TextView.markdown("sara-files-md-text", file.md)
        .raw_html(false)
        .selectable(true)
        .on_link_click(() => {}) // a link in a repo's Markdown is text: it is never opened
        .on_selection_change((sel, cx2) => ctx.onMd(sel, cx2)),
    );
  }
  return editor(s.editor);
}
