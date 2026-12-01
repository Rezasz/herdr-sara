// Live work (design §7): Board (default) and Activity. The tab lives on this copy's `view.s`.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { colors, emptyState, segmented } from "../ui/kit.js";
import activity, { loadCommitsIfIdle } from "./live/activity.js";
import board from "./live/board.js";

const TABS = [
  { id: "board", label: "Board" },
  { id: "activity", label: "Activity" },
];

export default {
  init(view, props, cx) {
    view.s.tab = "board";
    board.init(view, props, cx);
  },

  render(view, cx) {
    const c = colors();
    const tab = view.s.tab === "activity" ? "activity" : "board";
    const body = tab === "board" ? board.render(view, cx) : (activity(view, cx) ?? emptyState("Activity — arrives with the activity feed"));
    return v_flex().id("sara-live").size_full().bg(c.stage)
      .child(
        h_flex().h(44).flex_none().px(16).gap(12).items_center().border_b(1).border_color(c.lineSoft)
          .child(div().text_size(15).font_semibold().text_color(c.ink).child("Live work"))
          .child(segmented({ id: "sara-live-tabs", items: TABS, active: tab, onPick: (id, cx) => {
            view.s.tab = id;
            if (id === "activity") loadCommitsIfIdle(view, cx);
            cx.notify();
          } })),
      )
      .child(div().flex_1().min_h_0().child(body));
  },
};
