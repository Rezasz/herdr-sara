// The agent strip above the Gantt's axis (design §7, SA-23): "running agents n / 3" and "Ready, not dispatched". Contract:
// `(view, cx) → Element | null`; null adds nothing (a report snapshot has no live lanes). Reads the workspace's last lane
// read: no IO in render.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { shared } from "herdr";
import { getWorkspace } from "../../adapters/workspace.js";
import { MAX_AGENTS, agentsInUse, readyNotDispatched } from "../../core/lanes.js";
import { chip, colors } from "../../ui/kit.js";
import { waitingLine } from "../live/lanes.js";

const IDS_SHOWN = 6;

export default function agentStrip(view) {
  const ws = getWorkspace(view.host);
  const sel = shared("sara.sel");
  const project = ws.model.projects.find((p) => p.id === sel?.projectId) ?? ws.model.projects[0];
  if (!project || (project.hasSnapshot && sel?.source === "snapshot")) return null;
  const c = colors();
  const feed = ws.lanes(project.id);
  const use = agentsInUse(feed.lanes);
  const ready = feed.loaded ? readyNotDispatched(project, feed.lanes, ws.sessions()) : null;
  return h_flex().id("sara-gantt-agents").flex_none().h(32).px(16).gap(12).items_center().border_b(1).border_color(c.lineSoft)
    .child(feed.loaded
      ? chip({ text: `running agents ${use.used} / ${MAX_AGENTS}`, tone: use.used >= MAX_AGENTS ? "amber" : "neutral" })
      : div().text_size(11).text_color(c.quiet).child(feed.waiting ? "Agent lanes" : "Agent lanes are not read yet"))
    .when(feed.loaded && use.silent > 0, (el) => el.child(div().text_size(11).text_color(c.quiet).child(`${use.silent} silent`)))
    .when(ready !== null, (el) =>
      el.child(div().flex_none().text_size(11).text_color(c.quiet).child("Ready, not dispatched"))
        .child(div().min_w_0().truncate().text_size(12).text_color(c.ink)
          .child(ready.length ? `${ready.slice(0, IDS_SHOWN).join(", ")}${ready.length > IDS_SHOWN ? ` +${ready.length - IDS_SHOWN} more` : ""}` : "none")),
    )
    .when(feed.waiting, (el) => el.child(waitingLine(view, c, "gantt")));
}
