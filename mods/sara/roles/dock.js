// The dock bar (design §5.2): which session the terminal below shows, its address, machine, checkout, status, account
// and wait age, the dock's height, and Show, Peek, Expand and Restore. The terminal itself is the layout's
// `sara-terminal` block (`{"tab": "active"}`): this role never removes or re-props it, it only hides the views above it
// (Expand) and shows them again (Restore). With nothing to dock the bar offers Start (a task) or Resume (a project) and
// Link, which open the launch dialog.
//
// The bar is focusable: Up/Down resize the dock by 24 px, Home/End go to its bounds, Escape restores an expanded dock.
// The palette's `sara.expand` / `sara.restore` reach `command()`, and `focus` (from `pane.go`) moves the keyboard here.
import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { notify, shared } from "herdr";
import { focusSession, peek } from "../adapters/herdr.js";
import { getWorkspace } from "../adapters/workspace.js";
import { buttonStates, dockFields, dockTarget, emptyActions, expandDock, heightLabel, readDock, restoreDock, resizeDock, taskIdOf } from "../core/dock.js";
import { projectFolders } from "../core/launch-view.js";
import { chromeColors, icon } from "../ui/kit.js";
import { openLaunch } from "./launch.js";

// What `herdr-app check` renders: the check model's UI-3 session, so the bar's session fields are exercised too.
const CHECK_SEL = { projectId: "harbor", taskKey: "harbor:UI-3" };

// "harbor:UI-3" → "harbor"
const taskProject = (taskKey) => (typeof taskKey === "string" && taskKey.includes(":") ? taskKey.split(":")[0] : null);

const finite = (n) => (typeof n === "number" && Number.isFinite(n) ? n : null);

// The window's drawable size, null where the runtime doesn't say (then only the minimum height applies and Expand
// hides the views alone).
function viewport() {
  try {
    const size = globalThis.window?.viewport_size?.();
    return { width: finite(size?.width), height: finite(size?.height) };
  } catch {
    return { width: null, height: null };
  }
}

// A failing layout command is reported in a toast (Herdr's own notice) instead of vanishing in the command loop;
// under `herdr-app check` it propagates, as render errors do.
function guard(view, what, fn) {
  try {
    fn();
  } catch (e) {
    if (view.host.checking()) throw e;
    notify({ title: `Dock: ${what} failed`, body: String(e?.message ?? e), level: "error" });
  }
}

// Runs the layout commands in order, then records the dock. Nothing is recorded when a command throws, so the stored
// state never claims something the layout didn't do.
function apply(view, { dock, commands }) {
  if (!commands.length) return;
  for (const [name, args] of commands) view.host.run(name, args);
  view.host.setShared("sara.dock", dock);
}

function expand(view) {
  const dock = readDock(shared("sara.dock"));
  const session = view.s.target?.session ?? null;
  // Show the docked session first, so the expanded terminal is the one the bar names (the dock follows the shown tab).
  if (dock.mode === "docked" && session) focusSession(view.host, session);
  apply(view, expandDock(dock, {
    windowW: viewport().width,
    terminal: session?.address ?? null,
    inspector: shared("sara.ui")?.inspector !== false,
  }));
}

function restore(view) {
  apply(view, restoreDock(shared("sara.dock"), { windowH: viewport().height }));
}

// → true when the key was a dock key (the caller then stops it reaching anything else).
function key(view, keystroke) {
  const dock = readDock(shared("sara.dock"));
  if (keystroke === "escape") {
    if (dock.mode !== "expanded") return false;
    guard(view, "Restore", () => restore(view));
    return true;
  }
  const next = resizeDock(dock, keystroke, { windowH: viewport().height });
  if (!next) return false;
  guard(view, "resize", () => apply(view, next));
  return true;
}

function barButton(c, { id, label, name, disabled = false, onClick }) {
  const el = h_flex().id(id).h(24).px(8).gap(5).flex_none().items_center().rounded(5).text_size(11).font_medium()
    .border(1).border_color(c.line).text_color(c.body).child(icon(name, { size: 12, color: c.body })).child(label);
  if (disabled) return el.opacity(0.4);
  return el.cursor_pointer().hover((s) => s.bg(c.line)).on_click((_e, cx) => onClick(cx));
}

const dot = (c) => div().flex_none().text_color(c.line).child("·");

export default {
  init(view, _props, cx) {
    view.s.focus = cx.focus_handle();
    view.s.target = null; // {session, label} from the last render: commands run outside render and don't read Herdr
  },

  key,

  command(view, name, cx) {
    if (name === "focus") {
      view.s.focus?.focus();
      return;
    }
    if (name === "expand") guard(view, "Expand", () => expand(view));
    else if (name === "restore") guard(view, "Restore", () => restore(view));
    cx?.notify?.();
  },

  render(view) {
    const c = chromeColors();
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps this copy current
    const host = view.host;
    const sel = shared("sara.sel") ?? (host.checking() ? CHECK_SEL : null);
    const ws = getWorkspace(host);
    // the project session falls back to a live terminal in the project's own folder (design §5.2)
    const project = ws.model.projects.find((p) => p.id === (sel?.projectId ?? taskProject(sel?.taskKey)));
    const folders = project ? { [project.id]: projectFolders(project) } : {};
    const target = dockTarget(sel, ws.sessions(), ws.bindings(), folders);
    view.s.target = target;
    const dock = readDock(shared("sara.dock"));
    const session = target.session;
    const expanded = dock.mode === "expanded";
    const buttons = buttonStates({ session, mode: dock.mode });

    // Who is docked: the task ID or "Project session", then the session's fields; or why nothing is.
    let who;
    if (session) {
      const f = dockFields(session, { now: host.now(), home: host.home() });
      const parts = [
        f.address, f.machine, f.branch ? `${f.checkout ?? ""} (${f.branch})` : f.checkout, f.status, f.account ? `account ${f.account}` : null,
        f.waitAge ? `waiting ${f.waitAge}` : null,
      ].filter(Boolean);
      who = [
        div().flex_none().text_size(12).font_semibold().text_color(c.ink).child(target.label),
        ...(f.inferred || target.via === "cwd" ? [div().flex_none().text_color(c.amber).child("inferred")] : []),
        div().flex_1().min_w_0().truncate().text_color(c.quiet).child(parts.join(" · ")),
      ];
    } else {
      const task = taskIdOf(sel?.taskKey);
      who = [
        div().flex_1().min_w_0().truncate().text_color(c.quiet).child(
          task ? `${task} has no session to dock` : sel?.projectId ? "No session to dock for this project" : "Select a task to dock its session",
        ),
      ];
    }

    return h_flex().id("sara-dockbar").size_full().px(10).gap(8).items_center().bg(c.chrome)
      .border_t(view.s.focus.is_focused() ? 2 : 1).border_color(view.s.focus.is_focused() ? c.cobalt : c.line)
      .text_size(11).track_focus(view.s.focus)
      .on_mouse_down("left", () => view.s.focus.focus())
      .on_key_down((e, cx) => {
        if (key(view, e.keystroke)) {
          cx.stop_propagation();
          cx.notify();
        }
      })
      .child(icon("terminal", { size: 14, color: c.quiet }))
      .children(who)
      .child(dot(c))
      .child(div().flex_none().text_color(c.quiet).child(expanded ? `Expanded · back to ${heightLabel(dock.px, viewport().height)}` : heightLabel(dock.px, viewport().height)))
      .children(session ? [] : emptyActions(sel).map((a) => barButton(c, {
        id: `sara-dock-${a.id}`, label: a.label, name: a.id === "link" ? "link" : "play",
        onClick: (cx) => { guard(view, a.label, () => openLaunch({ mode: a.id, projectId: project?.id ?? sel?.projectId ?? taskProject(sel?.taskKey), taskKey: sel?.taskKey ?? null })); cx.notify(); },
      })))
      .child(barButton(c, { id: "sara-dock-show", label: "Show", name: "terminal", disabled: !buttons.show, onClick: (cx) => { guard(view, "Show", () => focusSession(host, session)); cx.notify(); } }))
      .child(barButton(c, { id: "sara-dock-peek", label: "Peek", name: "eye", disabled: !buttons.peek, onClick: (cx) => { guard(view, "Peek", () => peek(host, session.address)); cx.notify(); } }))
      .child(barButton(c, { id: "sara-dock-expand", label: "Expand", name: "maximize-2", disabled: !buttons.expand, onClick: (cx) => { guard(view, "Expand", () => expand(view)); cx.notify(); } }))
      .child(barButton(c, { id: "sara-dock-restore", label: "Restore", name: "minimize-2", disabled: !buttons.restore, onClick: (cx) => { guard(view, "Restore", () => restore(view)); cx.notify(); } }));
  },
};
