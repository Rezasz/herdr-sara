// The Inspector's agent-lanes section (design §7): the selected task's subagents with their state and last progress line.
// `(view, cx, {project, task}) → element`. Reads the workspace's last lane read: no IO in render.
import { div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { getWorkspace } from "../../adapters/workspace.js";
import { lanesOfTask } from "../../core/lanes.js";
import { colors } from "../../ui/kit.js";
import { laneRow, waitingLine } from "../live/lanes.js";
import { sectionTitle } from "./summary.js";

const SHOWN = 8;

export default function lanesSection(view, cx, { project, task }) {
  const c = colors();
  const feed = getWorkspace(view.host).lanes(project.id);
  const mine = lanesOfTask(feed.lanes, task.id);
  return v_flex().id("sara-inspector-lanes").gap(6)
    .child(sectionTitle(c, `Agents${mine.length ? ` · ${mine.length}` : ""}`))
    .when(feed.waiting, (el) => el.child(waitingLine(view, c, "inspector")))
    .when(!feed.waiting && mine.length === 0, (el) =>
      el.child(div().text_size(12).text_color(c.quiet).child(feed.loaded ? `No agent has been seen for ${task.id}` : "Agent lanes are not read yet")),
    )
    .when(feed.error !== null && !feed.waiting, (el) => el.child(div().text_size(11).text_color(c.quiet).child(`Last read failed (${feed.error}); showing what was read before`)))
    .children(mine.slice(0, SHOWN).map((l) => laneRow(c, l, { showTask: false })))
    .when(mine.length > SHOWN, (el) => el.child(div().text_size(11).text_color(c.quiet).child(`+${mine.length - SHOWN} older`)));
}
