import { div } from "gpui-kit";
import { Avatar, AvatarFallback, AvatarImage, h_flex, v_flex, Popover } from "gpui-base";
import { machines, notify, panes, run, setBadge, setShared, shared, spaces } from "herdr";
import { addForPlace } from "../adapters/follow.js";
import { getWorkspace } from "../adapters/workspace.js";
import { followStep, openFirst, openProjectIds, projectForPlace, shownPlace } from "../core/follow.js";
import { badgeChange, machineLabel, needsText, snapshotAsOfMs, tabSelection } from "../core/tree.js";
import { formatTime } from "../core/time.js";
import { chromeColors, icon, noDrag } from "../ui/kit.js";
import { openLaunch } from "./launch.js";
import { openProjects } from "./projects.js";

export const VIEWS = [
  { id: "overview", label: "Overview", icon: "layout-dashboard" },
  { id: "gantt", label: "Gantt", icon: "chart-gantt" },
  { id: "live", label: "Live work", icon: "activity" },
  { id: "git", label: "Git report", icon: "git-branch" },
  { id: "files", label: "Files", icon: "folder-tree" },
];

// The view the tab bar lights: the selection's, or Overview.
export function activeView(sel) {
  return VIEWS.some((v) => v.id === sel?.view) ? sel.view : "overview";
}

// Tabs keep the selection (spec §2): switch the stack, and record the view in the shared selection. The section is
// one-shot: only the need-you button names one, so a tab click clears it.
// The highlighted tab is read back from `sara.sel.view`, not from the stack, which a mod cannot read: if another
// command runs `layout.select` on sara-views the tab can drift until the next pick (open point for the O-1 check).
function pick(view, section) {
  run("layout.select", { stack: "sara-views", child: `sara-${view}` });
  setShared("sara.sel", tabSelection(shared("sara.sel"), view, section));
}

function selectProject(projectId) {
  setShared("sara.sel", { ...(shared("sara.sel") ?? {}), projectId, taskKey: null });
}

// SA-35: Sara follows the space Herdr shows, as dynamic-board's header does. Once per place (space, machine, folder):
// its project is selected, or, for a repo Sara does not have, added first (adapters/follow.js); a worktree its
// folders don't name selects the project holding its repo. A project picked by hand stays until the place changes,
// and after a reload of Sara the shown place is followed again. One tick a second reads Herdr's own state; an add runs one at a time.
export const FOLLOW_MS = 1000;
export function followTick(view, cx) {
  const s = view.s;
  if (s.following) return;
  const ws = getWorkspace(view.host);
  const projects = ws.model.projects;
  const place = shownPlace(spaces(), panes());
  const step = followStep({
    followed: s.followed ?? null, place, match: projectForPlace(place, projects),
    selected: shared("sara.sel")?.projectId ?? projects[0]?.id ?? null, loaded: Boolean(ws.model.builtAt),
  });
  s.followed = step.followed;
  if (step.select) selectProject(step.select);
  if (!step.tryAdd) return;
  s.following = true;
  // the add's first host call starts in this task's first part (CLAUDE.md, mod runtime limits)
  cx.spawn(async (cx2) => {
    try {
      const dismissed = shared("sara.dismissed");
      const found = await addForPlace(view.host, place, { dismissed: Array.isArray(dismissed) ? dismissed : [], projects: getWorkspace(view.host).model.projects });
      if (found && shownPlace(spaces(), panes())?.key === place.key) selectProject(found.projectId);
    } catch (e) {
      notify({ title: "Sara could not add this project", body: String(e?.message ?? e), level: "error" });
    } finally {
      s.following = false;
      cx2?.notify?.();
    }
  });
}

// A small switch in the chrome palette (kit.segmented follows the light theme, and the header is black in both).
function sourceSwitch(c, items, active, onPick) {
  return h_flex().id("sara-source").flex_none().p(2).gap(2).rounded(7).border(1).border_color(c.line).children(
    items.map((it) => {
      const on = it.id === active;
      return noDrag(
        h_flex().id(`sara-source-${it.id}`).h(24).px(10).items_center().rounded(5).text_size(12).font_medium()
          .bg(on ? c.cobalt : "#00000000").text_color(on ? "#ffffff" : c.body).cursor_pointer()
          .when(!on, (el) => el.hover((s) => s.bg(c.line))).child(it.label),
      ).on_click(() => onPick(it.id));
    }),
  );
}

// Resume (project area): opens the dialog for the project's own session. A failure is a toast, not a lost click.
function resumeProject(projectId) {
  try {
    openLaunch({ mode: "resume", projectId });
  } catch (e) {
    notify({ title: "Resume failed", body: String(e?.message ?? e), level: "error" });
  }
}

// Project-menu entries: each opens the projects dialog in one mode. A failure to open is a toast, not a lost click.
const MENU_ACTIONS = [
  { id: "add-project", label: "Add project…", needsProject: false },
  { id: "add-repo", label: "Add repo…", needsProject: true },
  { id: "remove-repo", label: "Remove repo…", needsProject: true },
  { id: "remove-project", label: "Remove project…", needsProject: true },
  { id: "discover", label: "Discover repos…", needsProject: false },
  // Only a project that already reads a report snapshot offers it: the report format is the author's own (core/snapshot.js).
  { id: "import", label: "Import snapshot…", needsProject: true, needsSnapshot: true },
];

function openProjectsDialog(mode, projectId) {
  try {
    openProjects({ mode, projectId });
  } catch (e) {
    notify({ title: "Could not open the dialog", body: String(e?.message ?? e), level: "error" });
  }
}

const TONE = (c) => ({ mint: c.mint, amber: c.amber, red: c.red, cobalt: c.blue, neutral: c.gray });

export default {
  init(view, _props, cx) {
    view.s.menuOpen = false;
    view.s.badge = null; // the last total this copy put on the Dock icon
    if (view.host.checking()) return;
    // The header copy is the workspace controller: it loads the sources and starts the 15 s poll.
    getWorkspace(view.host).ensureStarted(cx);
    cx.timer.every(FOLLOW_MS, (cx2) => followTick(view, cx2));
    // Herdr keeps the stack's last child across layout switches, so show the view the tab bar lights (O-3 live gate:
    // Overview was lit over Files).
    view.host.run("layout.select", { stack: "sara-views", child: `sara-${activeView(shared("sara.sel"))}` });
  },

  // The badge is this copy's, so it clears with it.
  close(view) {
    if (view.host.checking() || view.s.badge == null) return;
    view.s.badge = null;
    setBadge(null);
  },

  render(view) {
    const c = chromeColors();
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps this copy current
    const ws = getWorkspace(view.host);
    const projects = ws.model.projects;
    const sel = shared("sara.sel");
    const active = activeView(sel);
    const project = projects.find((p) => p.id === sel?.projectId) ?? projects[0];
    const source = sel?.source === "snapshot" && project?.hasSnapshot ? "snapshot" : "live";
    const queue = ws.queue();
    const needs = needsText(queue.counts);
    const machine = machineLabel(machines());
    const tone = TONE(c);

    // Dock badge: the number that need the owner, set when it changes (render is where a change becomes visible).
    const b = badgeChange(view.s.badge, queue.counts.total);
    if (b.changed && !view.host.checking()) {
      setBadge(b.text);
      view.s.badge = b.next;
    }

    // Project selector: a controlled popover under the trigger. It owns the trigger press (a second press closes it),
    // the press outside and Escape, and reports each through on_open_change.
    const trigger = noDrag(
      h_flex().id("sara-project-trigger").h(28).px(10).gap(6).items_center().rounded(6).cursor_pointer()
        .border(1).border_color(c.line).hover((s) => s.bg(c.line)).text_size(12).text_color(c.ink)
        .child(div().max_w(220).truncate().child(project?.name ?? "No project"))
        .child(icon("chevron-down", { size: 12, color: c.quiet })),
    );
    // The project rows scroll past 12 rows, so a long registry keeps the actions below in reach. Projects with a space
    // open in Herdr come first, with a dot.
    const openIds = openProjectIds(spaces(), panes(), projects);
    const menu = v_flex().id("sara-project-menu").w(240).p(4).gap(2).rounded(8).border(1).border_color(c.line).bg(c.side)
      .child(v_flex().id("sara-project-list").max_h(384).gap(2).overflow_y_scrollbar().children(
        openFirst(projects, openIds).map((p) => {
          const on = p.id === project?.id;
          return h_flex().id(`sara-project-${p.id}`).h(30).flex_none().px(8).gap(8).items_center().rounded(5).cursor_pointer()
            .bg(on ? c.navy : "#00000000").hover((s) => s.bg(c.line)).text_size(12).text_color(on ? c.ink : c.body)
            .child(div().size(6).flex_none().rounded(3).bg(openIds.has(p.id) ? c.mint : "#00000000"))
            .child(div().flex_1().min_w_0().truncate().child(p.name))
            .child(div().flex_none().text_size(11).text_color(c.quiet).child(`${p.tasks.filter((t) => t.delivery === "complete").length}/${p.tasks.length}`))
            .on_click((_e, cx) => {
              selectProject(p.id);
              view.s.menuOpen = false;
              cx.notify();
            });
        }),
      ))
      .child(div().h(1).my(2).bg(c.line))
      .children(
        MENU_ACTIONS.filter((a) => !a.needsSnapshot || project?.hasSnapshot).map((a) => {
          const off = a.needsProject && !project;
          return h_flex().id(`sara-menu-${a.id}`).h(30).px(8).gap(8).items_center().rounded(5).text_size(12)
            .text_color(off ? c.quiet : c.body).opacity(off ? 0.5 : 1)
            .when(!off, (el) => el.cursor_pointer().hover((s) => s.bg(c.line)).on_click((_e, cx) => {
              view.s.menuOpen = false;
              cx.notify();
              openProjectsDialog(a.id, project?.id ?? null);
            }))
            .child(a.label);
        }),
      );
    const open = view.s.menuOpen;
    const selector = Popover.new("sara-project-popover").anchor("top_left").open(open)
      .on_open_change((next, cx) => {
        view.s.menuOpen = next;
        cx.notify();
      })
      .trigger(trigger)
      .when(open, (el) => el.content(menu));

    const resume = noDrag(
      h_flex().id("sara-resume").h(28).px(10).gap(6).items_center().flex_none().rounded(6).cursor_pointer()
        .border(1).border_color(c.line).hover((s) => s.bg(c.line)).text_size(12).text_color(c.ink)
        .child(icon("play", { size: 12, color: c.quiet }))
        .child("Resume"),
    ).on_click(() => resumeProject(project.id));

    const snapshotMs = project?.hasSnapshot ? snapshotAsOfMs(ws.snapshot(project.id), project.tz.offsetMin) : null;
    const switchItems = [
      { id: "live", label: "Live" },
      { id: "snapshot", label: snapshotMs == null ? "Snapshot" : `Snapshot ${formatTime(snapshotMs, project.tz.offsetMin, "D MMM HH:mm")}` },
    ];

    const needsButton = noDrag(
      h_flex().id("sara-needs").h(28).px(10).gap(8).items_center().flex_none().rounded(6).cursor_pointer().border(1)
        .border_color(queue.counts.total > 0 ? c.gold : c.line).hover((s) => s.bg(c.line))
        .child(icon("bell", { size: 14, color: queue.counts.total > 0 ? c.gold : c.quiet }))
        .child(div().text_size(12).font_semibold().text_color(queue.counts.total > 0 ? c.gold : c.quiet).child(needs.headline))
        .when(needs.split !== "", (el) => el.child(div().text_size(11).text_color(c.quiet).child(needs.split))),
    ).on_click(() => pick("overview", "decisions"));

    // The traffic lights sit at x 16 in the layout: the app bar leaves 84 px for them.
    const appBar = h_flex().h(44).flex_none().pl(84).pr(16).gap(12).items_center()
      .child(
        h_flex().gap(8).items_center()
          // Sara's portrait (assets/sara.png cut to its ring, 96 px); the gold "S" shows only if it cannot load.
          .child(Avatar.new().size(26).rounded_full().overflow_hidden().flex_none()
            .image(AvatarImage.new("mods/sara/ui/sara.png").size_full())
            .fallback(AvatarFallback.new().size_full().bg(c.gold).items_center().justify_center()
              .text_size(13).font_bold().text_color(c.chrome).child("S")))
          .child(div().text_size(15).font_semibold().text_color(c.ink).child("Sara")),
      )
      .child(div().w(1).h(18).bg(c.line))
      .child(selector)
      .when(project, (el) => el.child(resume))
      .when(project?.hasSnapshot, (el) => el.child(sourceSwitch(c, switchItems, source, (id) => setShared("sara.sel", { ...(shared("sara.sel") ?? {}), source: id }))))
      .child(
        h_flex().gap(6).items_center().min_w_0()
          .child(div().size(8).flex_none().rounded(4).bg(tone[machine.tone]))
          .child(div().truncate().text_size(12).text_color(c.quiet).child(machine.text)),
      )
      .child(div().flex_1())
      .child(needsButton);

    const task = project?.tasks.find((t) => t.key === sel?.taskKey);
    const tabs = h_flex().h(36).flex_none().px(8).gap(2).items_end().border_t(1).border_color(c.line)
      .children(
        VIEWS.map((v) => {
          const on = v.id === active;
          return noDrag(
            h_flex().id(`sara-tab-${v.id}`).h(36).px(14).gap(6).items_center().text_size(13).cursor_pointer()
              .border_b(2).border_color(on ? c.cobalt : "#00000000")
              .text_color(on ? c.ink : c.quiet).when(on, (el) => el.font_semibold())
              .hover((s) => s.text_color(c.ink))
              .child(icon(v.icon, { size: 14 }))
              .child(v.label),
          ).on_click(() => pick(v.id));
        }),
      )
      .child(div().flex_1())
      .child(
        div().h(36).min_w_0().flex().items_center().pr(8).truncate().text_size(12).text_color(c.quiet)
          .child(task ? `${project.name} › ${task.id} · ${task.title}` : (project?.name ?? "")),
      );

    return v_flex().size_full().bg(c.chrome).child(appBar).child(tabs);
  },
};
