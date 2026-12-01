import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { shared } from "herdr";
import { getWorkspace } from "../adapters/workspace.js";
import { formatTime } from "../core/time.js";
import { fromCheckout, handoffSize, primaryLive, snapshotAsOfMs, sourceLabel } from "../core/tree.js";
import { chromeColors } from "../ui/kit.js";
import { offsetLabel } from "../ui/tokens.js";

const sep = (c) => div().w(1).h(12).flex_none().bg(c.line);
const joined = (els, c) => els.flatMap((el, i) => (i ? [sep(c), el] : [el]));

export default {
  render(view) {
    const c = chromeColors();
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps this copy current
    const ws = getWorkspace(view.host);
    const { projects, builtAt } = ws.model;
    const sel = shared("sara.sel");
    const project = projects.find((p) => p.id === sel?.projectId) ?? projects[0];
    const tone = { mint: c.mint, amber: c.amber, red: c.red, cobalt: c.blue, neutral: c.gray };

    // One entry per project: its source state, with the as-of time on the selected one.
    const entries = projects.map((p) => {
      const mine = p === project;
      const source = mine && sel?.source === "snapshot" ? "snapshot" : "live";
      const snapMs = source === "snapshot" ? snapshotAsOfMs(ws.snapshot(p.id), p.tz.offsetMin) : null;
      const label = sourceLabel(p, source, snapMs);
      return h_flex().gap(6).items_center().flex_none()
        .child(div().size(7).flex_none().rounded(4).bg(tone[label.tone]))
        .child(div().text_color(mine ? c.body : c.quiet).child(`${p.name} · ${label.text}`))
        .when(mine && label.asOf !== "", (el) => el.child(div().child(`as of ${label.asOf}`)));
    });

    const offsetMin = project?.tz.offsetMin ?? 0;
    const size = project ? handoffSize(primaryLive(project)?.live.sizeBytes) : null;
    const from = project ? fromCheckout(project) : null;

    // Pieces in order, a divider between neighbours; the spacer pushes refresh, size and offset to the right.
    const left = entries.length ? entries : [div().child("No project")];
    const right = [div().flex_none().child(builtAt ? `Rebuilt ${formatTime(builtAt, offsetMin, "D MMM HH:mm")}` : "Not built yet")];
    if (size) {
      right.push(div().flex_none().text_color(size.over ? c.amber : c.quiet).when(size.over, (el) => el.font_semibold()).child(`HANDOFF ${size.text}`));
    }
    if (from) right.push(div().flex_none().child(from));
    if (project) right.push(div().flex_none().child(offsetLabel(offsetMin)));
    const parts = [...joined(left, c), div().flex_1().min_w_0(), ...joined(right, c)];

    const bar = h_flex().size_full().px(12).gap(12).items_center().bg(c.chrome).border_t(1).border_color(c.line)
      .text_size(11).text_color(c.quiet).children(parts);
    return bar;
  },
};
