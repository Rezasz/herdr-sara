// The Files view's left pane: the search box, the file count beside its bound, and the tree as one virtual list. A
// sensitive path is listed, dimmed and marked, never read. Names are repo text: they go through cleanName.
import { div } from "gpui-kit";
import { Input, Scrollbar, h_flex, v_flex, v_virtual_list } from "gpui-base";
import { TREE_CAP, cleanName, groupDigits } from "../../core/filetree.js";
import { isSensitive } from "../../core/paths.js";
import { icon } from "../../ui/kit.js";

export const ROW_H = 24;
export const TREE_W = 300;
const INDENT = 14;

// ctx: {c, rows, selected, sensitive, search (InputState), summary, more (string|null), status (element|null),
// scroll (VirtualListScrollHandle), onItem(path, cx)}
export function treePane(view, ctx) {
  const { c, rows, selected, sensitive } = ctx;
  const renderRows = (range) =>
    rows.slice(range.start, range.end).map((row) => {
      const hidden = isSensitive(row.path, sensitive);
      const on = row.path === selected;
      const glyph = row.dir ? (row.open ? "folder-open" : "folder") : hidden ? "lock" : "file";
      return h_flex().w_full().h(ROW_H).flex_none().items_center().gap(6).pr(8).pl(8 + row.depth * INDENT).overflow_hidden()
        .bg(on ? c.lift : c.panel)
        .when(hidden, (el) => el.opacity(0.55))
        .child(row.dir ? icon(row.open ? "chevron-down" : "chevron-right", { size: 12, color: c.quiet }) : div().w(12).flex_none())
        .child(icon(glyph, { size: 13, color: row.dir ? c.blue : c.quiet }))
        .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(on ? c.ink : c.body).child(cleanName(row.name)))
        .when(hidden && !row.dir, (el) => el.child(div().flex_none().text_size(10).text_color(c.quiet).child("sensitive, not shown")));
    });

  const list = v_flex().flex_1().min_h_0().relative()
    .child(
      v_virtual_list("sara-files-tree", rows.length, ROW_H, (i) => rows[i].path, renderRows)
        .track_scroll(ctx.scroll)
        .size_full()
        .on_item_click((key, cx2) => ctx.onItem(key, cx2)),
    )
    .child(Scrollbar.vertical("sara-files-tree").absolute().inset_0());

  return v_flex().w(TREE_W).h_full().flex_none().bg(c.panel).border_r(1).border_color(c.line)
    .child(
      h_flex().h(40).flex_none().px(8).gap(6).items_center().border_b(1).border_color(c.lineSoft)
        .child(icon("search", { size: 13, color: c.quiet }))
        .child(div().flex_1().min_w_0().child(Input.new(ctx.search).w_full())),
    )
    .child(div().flex_none().px(10).py(4).text_size(11).text_color(c.quiet).child(ctx.summary))
    .when(ctx.status != null, (el) => el.child(ctx.status))
    .child(rows.length > 0 ? list : div().flex_1().p(12).text_size(12).text_color(c.quiet).child(ctx.empty ?? ""))
    .when(ctx.more != null, (el) => el.child(div().flex_none().px(10).py(6).border_t(1).border_color(c.lineSoft).text_size(11).text_color(c.amber).child(ctx.more)));
}

// "1,204 / 20,000 files", or the matches beside the total while searching. `started: false`: the checkout has not been read
// yet (the view lists only while Herdr's window is shown), so no count is honest: "0 / 20,000" read as an empty checkout.
export function treeSummary({ total, shown, query, started = true }) {
  if (!started) return "Not listed yet: files are listed while the window is shown";
  if (query !== "") return `${groupDigits(shown)} of ${groupDigits(total)} files match`;
  return `${groupDigits(total)} / ${groupDigits(TREE_CAP)} files`;
}
