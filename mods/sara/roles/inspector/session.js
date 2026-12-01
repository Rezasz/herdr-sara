// The Inspector's Sessions section (design §7): the selected task's sessions (bound or inferred), its detached bindings
// with a re-link to a live terminal on the same machine and checkout, and the actions Open live work, Start / Resume
// Claude and Link session. SA-16 keeps this file and builds the rest of the Inspector around it.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { notify, shared } from "herdr";
import { focusSession } from "../../adapters/herdr.js";
import { getWorkspace } from "../../adapters/workspace.js";
import { dockTarget } from "../../core/dock.js";
import { CAPS, capList, linkConfirm, projectFolders, relinkOffers, safeText } from "../../core/launch-view.js";
import { tabSelection } from "../../core/tree.js";
import { button, chip, colors, icon } from "../../ui/kit.js";
import { openConfirm } from "../confirm.js";
import { openLaunch } from "../launch.js";

// What `herdr-app check` renders, as the dock does.
const CHECK_SEL = { projectId: "harbor", taskKey: "harbor:UI-3" };

function guard(view, what, fn) {
  try {
    fn();
  } catch (e) {
    if (view.host.checking()) throw e;
    notify({ title: `${what} failed`, body: String(e?.message ?? e), level: "error" });
  }
}

// Open live work: show the Live tab, then bring the session's terminal into the dock.
function openLiveWork(view, session) {
  view.host.run("layout.select", { stack: "sara-views", child: "sara-live" });
  view.host.setShared("sara.sel", tabSelection(shared("sara.sel"), "live", null));
  if (session) focusSession(view.host, session);
}

const moreLine = (c, text) => div().text_size(11).text_color(c.quiet).child(text);

const STATE = { needs: "Needs you", working: "Working", finished: "Finished", idle: "Idle" };

// → an element, or null when there is no project to show sessions of. `cx` is the render's.
export default function sessionSection(view) {
  const c = colors();
  const host = view.host;
  const ws = getWorkspace(host);
  const sel = shared("sara.sel") ?? (host.checking() ? CHECK_SEL : null);
  const projectId = sel?.projectId ?? (typeof sel?.taskKey === "string" ? sel.taskKey.split(":")[0] : null);
  const project = ws.model.projects.find((p) => p.id === projectId) ?? null;
  if (!project) return null;
  const task = project.tasks.find((t) => t.key === sel?.taskKey) ?? null;
  const sessions = ws.sessions();
  const bindings = ws.bindings();
  const taskId = task?.id ?? null;
  // The task's own sessions; with no task, the project's session found the way the dock finds it (a bound one, else a
  // terminal sitting in the project's folder, which is an inference).
  let inferred = null;
  let mine;
  if (task) mine = sessions.filter((s) => s.taskKey === task.key && s.address);
  else {
    const t = dockTarget({ projectId: project.id }, sessions, bindings, { [project.id]: projectFolders(project) });
    mine = t.session ? [t.session] : [];
    inferred = t.via === "cwd" ? t.session : null;
  }
  const newestFirst = (a, b) => (Number.isFinite(b.lastSeenMs) ? b.lastSeenMs : 0) - (Number.isFinite(a.lastSeenMs) ? a.lastSeenMs : 0);
  const allDetached = bindings.filter((b) => b?.status === "detached" && b.projectId === project.id && (b.taskId ?? null) === taskId).sort(newestFirst);
  const detached = capList(allDetached, CAPS.detached);
  const offers = capList(relinkOffers({ bindings, sessions, projectId: project.id, taskId }), CAPS.offers);
  const subject = task ? task.id : "the project session";

  const bound = (s) => s !== inferred && (s.link === "label" || s.link === "binding");
  const sessionRow = (s) =>
    h_flex().gap(8).items_center().px(8).py(6).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft)
      .child(icon("terminal", { size: 13, color: c.quiet }))
      .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.ink).child(safeText(`${s.address} · ${s.branch ?? s.cwd ?? ""}`, 160)))
      .child(chip({ text: bound(s) ? "bound" : "inferred", tone: bound(s) ? "mint" : "amber" }))
      .child(div().flex_none().text_size(11).text_color(c.quiet).child(STATE[s.column] ?? STATE.idle));

  const detachedRow = (b) =>
    h_flex().gap(8).items_center().px(8).py(6).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft)
      .child(icon("link", { size: 13, color: c.quiet }))
      .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.body).child(safeText(`${b.address} · ${b.checkout ?? ""}`, 160)))
      .child(chip({ text: "detached", tone: "neutral" }));

  const offerRow = (o) =>
    h_flex().gap(8).items_center().px(8).py(6).rounded(6).bg(c.panel).border(1).border_color(c.amber)
      .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.ink).child(`${safeText(o.session.address)} is live in the same checkout`))
      .child(button({
        id: `sara-inspector-relink-${o.session.address}`, label: "Re-link",
        onClick: () => guard(view, "Re-link", () => openConfirm(linkConfirm({ session: o.session, project, task, bindings }))),
      }));

  return v_flex().id("sara-inspector-sessions").gap(8)
    .child(div().text_size(11).font_semibold().text_color(c.quiet).child("Sessions"))
    .when(mine.length === 0 && allDetached.length === 0, (el) => el.child(div().text_size(12).text_color(c.quiet).child(`No session for ${subject}`)))
    .children(mine.map(sessionRow))
    .children(detached.shown.map(detachedRow))
    .when(detached.more > 0, (el) => el.child(moreLine(c, `+${detached.more} older`)))
    .children(offers.shown.map(offerRow))
    .when(offers.more > 0, (el) => el.child(moreLine(c, `+${offers.more} more`)))
    .child(
      h_flex().gap(6).flex_wrap()
        .child(button({ id: "sara-inspector-live", label: "Open live work", disabled: mine.length === 0, onClick: () => guard(view, "Open live work", () => openLiveWork(view, mine[0])) }))
        .when(task !== null, (el) => el.child(button({ id: "sara-inspector-start", label: "Start Claude", onClick: () => guard(view, "Start", () => openLaunch({ mode: "start", projectId: project.id, taskKey: task.key })) })))
        .child(button({ id: "sara-inspector-resume", label: "Resume project", onClick: () => guard(view, "Resume", () => openLaunch({ mode: "resume", projectId: project.id })) }))
        .child(button({ id: "sara-inspector-link", label: "Link session", onClick: () => guard(view, "Link", () => openLaunch({ mode: "link", projectId: project.id, taskKey: task?.key ?? null })) })),
    );
}
