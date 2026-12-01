// The Gantt's pinned labels and the "Unscheduled & blocked" list. Labels are the left part of every row of the one virtual
// list, so they scroll with the chart and never move sideways (the chart pans by changing its range, not by scrolling).
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { DELIVERY_TEXT } from "../../core/tree.js";
import { ROW_H } from "../../core/gantt-model.js";
import { chip, icon, noDrag } from "../../ui/kit.js";

export const LABEL_W = 260;
const INDENT = 14;
// The list under the chart shows this many entries and says how many more there are.
const LIST_MAX = 200;
const LIST_H = 168;

// Delivery state → colour token of the palette (bars, dots and the legend share it).
export function deliveryColor(c, delivery) {
  return { complete: c.mint, in_progress: c.cyan, in_review: c.blue, ready: c.blue, blocked: c.amber, planned: c.gray }[delivery] ?? c.gray;
}

const TONE = { complete: "mint", in_progress: "cyan", in_review: "cobalt", ready: "cobalt", blocked: "amber", planned: "neutral" };

// `st` = {selected, cursor}. A group row folds, a task row selects, a milestone row only labels. The whole row is clicked
// through the list's on_item_click (a virtual list takes no handler per row), so nothing here registers one.
export function labelCell(row, st, c) {
  const base = h_flex().w(LABEL_W).h(ROW_H).flex_none().items_center().gap(6).pr(8).pl(8 + (row.depth - 1) * INDENT).overflow_hidden()
    .border_l(2).border_color(st.cursor ? c.cobalt : "#00000000")
    .bg(st.selected ? c.lift : row.kind === "group" ? c.side : c.stage);

  if (row.kind === "group") {
    // `expanded: null` is a group with nothing to fold (the roadmap's): no chevron, but the label keeps its place
    return base
      .child(row.expanded === null ? div().w(12).flex_none() : icon(row.expanded ? "chevron-down" : "chevron-right", { size: 12, color: c.quiet }))
      .child(div().flex_1().min_w_0().truncate().text_size(12).font_semibold().text_color(c.ink).child(row.label))
      .child(div().flex_none().text_size(11).text_color(c.quiet).child(row.progress ? `${row.progress.done}/${row.progress.total}` : String(row.count)));
  }
  if (row.kind === "milestone") {
    return base
      .child(icon("diamond", { size: 12, color: c.amber }))
      .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.body).child(row.label));
  }
  return base
    .child(div().size(8).flex_none().rounded(4).bg(deliveryColor(c, row.delivery)))
    .child(div().flex_none().text_size(11).font_family("Geist Mono").text_color(st.selected ? c.body : c.quiet).child(row.id))
    .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(st.selected ? c.ink : c.body).child(row.label))
    .when(row.marker !== null, (el) => el.child(div().flex_none().text_size(10).text_color(c.amber).child(row.marker.label)));
}

// "9 of 73 tasks", and "200 shown · 450 of 600 tasks" when the list is cut at LIST_MAX: a count always beside its bound.
function countText(n, shown, total) {
  const of = total === null ? `${n}` : `${n} of ${total} tasks`;
  return n > shown ? `${shown} shown · ${of}` : of;
}

// "Unscheduled & blocked" (design §7): the rows with no bar, and the blocked ones, each with why and what it waits for.
// `onPick(taskKey, cx)` selects one. Inside a plain scroll area, so ordinary per-row handlers work here.
export function unscheduledList(items, c, { selectedKey, onPick, total = null }) {
  const shown = items.slice(0, LIST_MAX);
  const head = h_flex().h(28).flex_none().px(12).gap(8).items_center().border_b(1).border_color(c.lineSoft)
    .child(div().text_size(12).font_semibold().text_color(c.ink).child("Unscheduled & blocked"))
    .child(div().text_size(11).text_color(c.quiet).child(countText(items.length, shown.length, total)));
  const body = items.length
    ? v_flex().id("sara-gantt-unscheduled").flex_1().min_h_0().overflow_y_scrollbar().children(
        shown.map((u) =>
          noDrag(
            h_flex().id(`sara-gantt-un-${u.key}`).h(26).flex_none().w_full().px(12).gap(8).items_center().cursor_pointer()
              .bg(u.key === selectedKey ? c.lift : "#00000000").hover((s) => s.bg(c.lift)),
          )
            .on_click((_e, cx) => onPick(u.key, cx))
            .child(div().w(70).flex_none().text_size(11).font_family("Geist Mono").text_color(c.quiet).truncate().child(u.id))
            .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.body).child(u.label))
            .child(div().flex_none().text_size(11).text_color(u.reasonKind === "blocked" || u.reasonKind === "marker" ? c.amber : c.quiet).child(u.reason))
            .children(u.deps.map((d) => div().flex_none().text_size(11).text_color(c.blue).child(`needs ${d.text}`)))
            .child(chip({ text: DELIVERY_TEXT[u.delivery] ?? u.delivery, tone: TONE[u.delivery] ?? "neutral" })),
        ),
      )
    : div().h(40).flex().items_center().justify_center().text_size(11).text_color(c.quiet).child("Every row has a bar");
  return v_flex().h(LIST_H).flex_none().border_t(1).border_color(c.line).bg(c.panel).child(head).child(body);
}
