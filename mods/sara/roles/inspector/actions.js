// The Inspector's action row beyond the session buttons (Open live work, Start / Resume, Link live in session.js):
// Edit schedule, which opens the schedule form, and Prepare handoff, which opens SA-24's dialog for this task with no
// lines (lines are added from Files). Nothing here sends to a terminal or writes a repo file.
import { h_flex } from "gpui-base";
import { notify } from "herdr";
import { button } from "../../ui/kit.js";
import { openHandoff } from "../handoff.js";
import { openSchedule } from "../schedule.js";

function guard(view, what, fn) {
  try {
    fn();
  } catch (e) {
    if (view.host.checking()) throw e;
    notify({ title: `${what} failed`, body: String(e?.message ?? e), level: "error" });
  }
}

export default function actionsSection(view, cx, { project, task }) {
  return h_flex().id("sara-inspector-actions").gap(6).flex_wrap().items_center()
    .child(button({ id: "sara-inspector-schedule", label: "Edit schedule", primary: true, onClick: () => guard(view, "Edit schedule", () => openSchedule({ projectId: project.id, taskKey: task.key })) }))
    .child(button({ id: "sara-inspector-handoff", label: "Prepare handoff", onClick: () => guard(view, "Prepare handoff", () => openHandoff({ projectId: project.id, taskKey: task.key })) }));
}
