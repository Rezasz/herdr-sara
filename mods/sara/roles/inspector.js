// The right column (design §7): the selected task's facts, links, decisions, sessions and actions. SA-11 owns the
// Sessions section (roles/inspector/session.js); the commit and lane sections are stubs for SA-21 and SA-23. A section
// is `(view, cx, {project, task}) → element | null` (session.js takes `(view, cx)` and reads the selection itself).
import { div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { shared } from "herdr";
import { getWorkspace } from "../adapters/workspace.js";
import { colors, emptyState } from "../ui/kit.js";
import actions from "./inspector/actions.js";
import commits, { startCommitsWatch } from "./inspector/commits.js";
import decisions from "./inspector/decisions.js";
import deps from "./inspector/deps.js";
import lanes from "./inspector/lanes.js";
import sessionSection from "./inspector/session.js";
import summary, { clipTitle } from "./inspector/summary.js";

const CHECK_SEL = { projectId: "harbor", taskKey: "harbor:UI-3" };

export default {
  init(view, _props, cx) {
    startCommitsWatch(view, cx);
  },

  render(view, cx) {
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps this copy current
    const c = colors();
    const host = view.host;
    const ws = getWorkspace(host);
    const sel = shared("sara.sel") ?? (host.checking() ? CHECK_SEL : null);
    const project = ws.model.projects.find((p) => p.id === sel?.projectId) ?? null;
    const task = project?.tasks.find((t) => t.key === sel?.taskKey) ?? null;
    const sessions = sessionSection(view, cx);
    if (!project || !sessions) return emptyState("Select a project or task", { on: "side" });
    if (!task) {
      return v_flex().size_full().bg(c.side).p(12).gap(14).overflow_y_scrollbar()
        .child(div().text_size(13).font_semibold().text_color(c.ink).child(project.name))
        .child(sessions);
    }
    const ctx = { project, task };
    const parts = [summary(view, cx, ctx), actions(view, cx, ctx), deps(view, cx, ctx), decisions(view, cx, ctx), sessions, commits(view, cx, ctx), lanes(view, cx, ctx)];
    return v_flex().id("sara-inspector").size_full().bg(c.side).p(12).gap(14).overflow_y_scrollbar()
      .child(div().truncate().text_size(13).font_semibold().text_color(c.ink).child(`${task.id} · ${clipTitle(task.title)}`))
      .children(parts.filter(Boolean));
  },
};
