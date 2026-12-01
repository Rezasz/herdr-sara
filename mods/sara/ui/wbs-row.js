// One row of the work breakdown (design §7): a stable ID, the delivery marker and text, an agent-lane marker, an amber dot
// for open decisions and a red ring for a waiting session. The WBS is black in both themes, so the chrome colours apply.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { DELIVERY_TEXT } from "../core/tree.js";
import { chromeColors, icon, noDrag } from "./kit.js";

// delivery → [icon, colour token]
const MARKER = {
  planned: ["circle", "gray"],
  ready: ["circle", "blue"],
  in_progress: ["play", "blue"],
  in_review: ["eye", "blue"],
  blocked: ["lock", "amber"],
  complete: ["circle-check", "mint"],
};

const INDENT = 12;

export function needsDot(c) {
  return div().size(8).flex_none().rounded(4).bg(c.gold);
}

// The ring is a hollow circle, so it reads apart from the filled amber dot even without colour.
export function waitingRing(c) {
  return div().size(10).flex_none().rounded(5).border(2).border_color(c.red);
}

function indicators(row, c) {
  return h_flex().gap(6).items_center().flex_none()
    .when(row.openNeeds > 0, (el) => el.child(needsDot(c)))
    .when(row.waiting, (el) => el.child(waitingRing(c)));
}

// `state` = {selected, cursor}: the selected row is filled, the cursor row carries the focus ring. `onClick(row, e, cx,
// onChevron)`: the chevron has its own handler and keeps the press from reaching the row.
export function wbsRow(row, state, onClick) {
  const c = chromeColors();
  const base = (h) =>
    noDrag(
      h_flex().id(`sara-wbs-${row.key}`).h(h).flex_none().w_full().items_center().gap(6).pr(8).pl(8 + row.depth * INDENT)
        .cursor_pointer().border_l(2).border_color(state.cursor ? c.cobalt : "#00000000")
        .bg(state.selected ? c.navy : "#00000000")
        .hover((s) => s.bg(state.selected ? c.navy : c.line)),
    ).on_click((e, cx) => onClick?.(row, e, cx));

  if (row.kind === "task") {
    const [name, tone] = MARKER[row.delivery] ?? MARKER.planned;
    const status = DELIVERY_TEXT[row.delivery] ?? "Planned";
    return base(40)
      .child(icon(name, { size: 14, color: c[tone] }))
      .child(
        v_flex().flex_1().min_w_0().gap(1)
          .child(
            h_flex().gap(6).items_center().min_w_0()
              .child(div().flex_none().text_size(11).font_family("Geist Mono").text_color(c.quiet).child(row.id))
              .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(state.selected ? c.ink : c.body).child(row.label)),
          )
          .child(
            h_flex().gap(8).items_center().min_w_0()
              .child(div().min_w_0().truncate().text_size(11).text_color(c.quiet).child(row.time ? `${status} · ${row.time}` : status))
              // the agent lanes of the task (roles/wbs.js laneMarker): "N agents", or amber "agent orphaned"
              .when(row.lanes != null, (el) => el.child(div().flex_none().text_size(11).text_color(c[row.lanes.tone]).child(row.lanes.text))),
          ),
      )
      .child(indicators(row, c));
  }

  const project = row.kind === "project";
  return base(project ? 32 : 28)
    .child(
      noDrag(
        div().id(`sara-wbs-chev-${row.key}`).size(18).flex_none().flex().items_center().justify_center().rounded(4)
          .hover((s) => s.bg(c.line)).child(icon(row.expanded ? "chevron-down" : "chevron-right", { size: 12, color: c.quiet })),
      ).on_click((e, cx) => {
        cx.stop_propagation();
        onClick?.(row, e, cx, true);
      }),
    )
    .child(
      div().flex_1().min_w_0().truncate().text_size(project ? 13 : 12).text_color(project || state.selected ? c.ink : c.body)
        .when(project, (el) => el.font_semibold()).child(row.label),
    )
    .child(div().flex_none().text_size(11).text_color(c.quiet).child(`${row.progress.done}/${row.progress.total}`))
    .child(indicators(row, c));
}

// The rail (width < 120): one square per project, its initials, with the same two indicators in the corner.
export function railItem(row, initialsText, state, onClick) {
  const c = chromeColors();
  return noDrag(
    h_flex().id(`sara-wbs-rail-${row.key}`).size(36).flex_none().relative().items_center().justify_center().rounded(8)
      .cursor_pointer().border(1).border_color(state.selected ? c.cobalt : c.line)
      .bg(state.selected ? c.navy : "#00000000").hover((s) => s.bg(state.selected ? c.navy : c.line))
      .text_size(12).font_semibold().text_color(state.selected ? c.ink : c.body)
      .child(initialsText)
      .when(row.openNeeds > 0, (el) => el.child(div().absolute().top(3).right(3).child(needsDot(c))))
      .when(row.waiting, (el) => el.child(div().absolute().bottom(3).right(3).child(waitingRing(c)))),
  ).on_click((e, cx) => onClick?.(row, e, cx));
}
