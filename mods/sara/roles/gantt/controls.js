// The Gantt's controls and legend (design §7): the Sprint/Roadmap and Actual/Planned switches (their state is `view.s.scale`
// and `view.s.drawn`), group filter, zoom −/+, Fit, and Today (live) or Snapshot (snapshot source).
import { div } from "gpui-kit";
import { h_flex, v_flex, Popover } from "gpui-base";
import { formatTime } from "../../core/time.js";
import { button, chip, icon, noDrag, segmented, sourceBanner } from "../../ui/kit.js";
import { deliveryColor } from "./rows.js";

const DAY = 86400000;

// "28 Nov 02:32 → 1 Dec 06:32 · 3.4 days": the span on screen, in the project's offset.
export function spanText(range, offsetMin) {
  const days = (range.endMs - range.startMs) / DAY;
  const len = days >= 365 ? `${(days / 365.25).toFixed(1)} years` : days >= 2 ? `${days.toFixed(1)} days` : `${(days * 24).toFixed(1)} hours`;
  return `${formatTime(range.startMs, offsetMin, "D MMM YYYY HH:mm")} → ${formatTime(range.endMs, offsetMin, "D MMM YYYY HH:mm")} · ${len}`;
}

// The group menu, a controlled popover under its trigger (as the Board's filters).
function groupMenu(view, c, groups, active) {
  const current = groups.find((g) => g.id === active);
  const open = view.s.menu === "group";
  const trigger = noDrag(
    h_flex().id("sara-gantt-group").h(28).px(10).gap(6).items_center().flex_none().rounded(6).cursor_pointer()
      .border(1).border_color(active == null ? c.line : c.cobalt).bg(c.card).hover((s) => s.bg(c.lift))
      .text_size(12).text_color(c.ink)
      .child(div().text_color(c.quiet).child("Group:"))
      .child(div().max_w(180).truncate().child(current?.name ?? "All")),
  );
  const menu = v_flex().id("sara-gantt-menu").w(240).max_h(320).overflow_y_scrollbar().p(4).gap(2).rounded(8).border(1).border_color(c.line).bg(c.side)
    .children(
      [{ id: null, name: "All groups" }, ...groups].map((g, i) =>
        h_flex().id(`sara-gantt-menu-${i}`).h(28).flex_none().px(8).items_center().rounded(5).cursor_pointer()
          .bg(g.id === active ? c.cobalt : "#00000000").hover((s) => s.bg(g.id === active ? c.cobalt : c.lift)).text_size(12)
          .text_color(g.id === active ? "#ffffff" : c.body)
          .child(div().min_w_0().truncate().child(g.name))
          .on_click((_e, cx) => {
            view.s.group = g.id;
            view.s.menu = null;
            cx.notify();
          }),
      ),
    );
  return Popover.new("sara-gantt-popover").anchor("top_left").open(open)
    .on_open_change((next, cx) => {
      view.s.menu = next ? "group" : null;
      cx.notify();
    })
    .trigger(trigger)
    .when(open, (el) => el.content(menu));
}

const SCALE_ITEMS = [{ id: "sprint", label: "Sprint" }, { id: "roadmap", label: "Roadmap" }];
const DRAWN_ITEMS = [{ id: "actual", label: "Actual dates" }, { id: "planned", label: "Planned dates" }];

// `o` = {scale, drawn, groups, group, range, offsetMin, source, project, asOfMs, timed: {bars, tasks}, onScale(id, cx),
// onDrawn(id, cx), onZoom(factor, cx), onFit(cx), onToday(cx)}. `source` is "live"|"snapshot": it names the third button
// and the banner.
export function controls(view, c, o) {
  const small = (id, label, onClick) => button({ id, label, onClick });
  const state = o.source === "snapshot" ? "snapshot" : (o.project?.source?.state ?? "none");
  return v_flex().flex_none().gap(8).px(16).pt(12).pb(8)
    .child(
      h_flex().gap(12).items_center().min_w_0()
        .child(div().text_size(15).font_semibold().text_color(c.ink).child("Gantt"))
        .child(sourceBanner(state, o.asOfMs, o.offsetMin))
        .child(div().flex_1()),
    )
    .child(
      h_flex().gap(8).items_center().flex_wrap()
        .child(segmented({ id: "sara-gantt-scale", items: SCALE_ITEMS, active: o.scale, onPick: o.onScale }))
        .child(div().text_size(11).text_color(c.quiet).child("Drawn:"))
        .child(segmented({ id: "sara-gantt-drawn", items: DRAWN_ITEMS, active: o.drawn, onPick: o.onDrawn }))
        .child(groupMenu(view, c, o.groups, o.group))
        .child(small("sara-gantt-out", "−", (_e, cx) => o.onZoom(2, cx)))
        .child(small("sara-gantt-in", "+", (_e, cx) => o.onZoom(0.5, cx)))
        .child(small("sara-gantt-fit", "Fit", (_e, cx) => o.onFit(cx)))
        .child(small("sara-gantt-today", o.source === "snapshot" ? "Snapshot" : "Today", (_e, cx) => o.onToday(cx)))
        .child(div().flex_1())
        // the count sits beside its bound: tasks with a bar out of all tasks shown
        .child(div().text_size(11).text_color(c.quiet).child(`${o.timed.bars} of ${o.timed.tasks} tasks ${o.drawn === "planned" ? "planned" : "timed"}`))
        .child(div().text_size(11).font_family("Geist Mono").text_color(c.quiet).child(spanText(o.range, o.offsetMin))),
    );
}

// What the drawing means: every kind the chart draws, by its colour (a bar per delivery state, the group span, the open end,
// the reversed outline, the planned bar, the now line, the earliest-start post and the diamond), then links and which dates
// are drawn (`drawn`: "actual" | "planned").
export function legend(c, drawn = "actual") {
  const item = (mark, text) => h_flex().gap(4).items_center().flex_none().child(mark).child(div().child(text));
  const swatch = (color, text) => item(div().w(14).h(8).rounded(2).bg(color), text);
  const post = (color, text) => item(div().w(2).h(10).bg(color), text);
  return h_flex().flex_none().px(16).pb(8).gap(14).items_center().flex_wrap().text_size(11).text_color(c.quiet)
    .child(swatch(deliveryColor(c, "complete"), "Done"))
    .child(swatch(deliveryColor(c, "in_progress"), "Running"))
    .child(swatch(deliveryColor(c, "in_review"), "In review"))
    .child(swatch(deliveryColor(c, "ready"), "Ready"))
    .child(swatch(deliveryColor(c, "blocked"), "Blocked"))
    .child(swatch(deliveryColor(c, "planned"), "Planned"))
    .child(swatch(c.quiet, "Group span"))
    .child(post(c.ink, "Open end"))
    .child(item(div().w(14).h(8).rounded(2).border(2).border_color(c.body), "Planned dates (outline)"))
    .child(item(div().w(14).h(8).rounded(2).border(1).border_color(c.red), "Ends before it starts"))
    .child(post(c.amber, "Now / as of"))
    .child(post(c.amber, "Earliest start"))
    .child(item(icon("diamond", { size: 12, color: c.amber }), "Milestone"))
    .child(div().flex_none().child("Links: solid recorded, dashed from a title"))
    .child(chip({ text: drawn === "planned" ? "Drawn: planned dates" : "Drawn: actual dates", tone: "cobalt" }))
    .child(div().flex_none().child(drawn === "planned" ? "actual dates are not drawn" : "planned dates are not drawn"));
}
