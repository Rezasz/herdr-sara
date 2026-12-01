// Work breakdown (design §7): projects → groups → tasks with delivery markers, an amber dot for open decisions and a red
// ring for a waiting session. Below 120 px wide it is a rail of project initials. Selecting a task only writes
// `sara.sel`; each view reacts to it (Gantt scrolls, Live work docks the session, the others update their context).
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { setShared, shared } from "herdr";
import { getWorkspace } from "../adapters/workspace.js";
import { agentsInUse, lanesOfTask } from "../core/lanes.js";
import { applySelection, clickActions, initials, isSelected, keyAction, toggleKey, visibleCursor, wbsRows } from "../core/tree.js";
import { chromeColors, emptyState } from "../ui/kit.js";
import { railItem, wbsRow } from "../ui/wbs-row.js";

const RAIL_BELOW = 120;

// The marker a task row carries for its agent lanes (design §7: shown per task): "N agents" counts the running and silent
// lanes (a silent one still holds its place, as in "running agents n / 3"), and an amber "agent orphaned" stands in when
// none is at work but a lane lost its parent session. A lane that handed back counts for nothing. null = no marker.
export function laneMarker(lanes) {
  const { used } = agentsInUse(lanes);
  if (used > 0) return { text: `${used} agent${used === 1 ? "" : "s"}`, tone: "blue" };
  if (lanes.some((l) => l.state === "orphaned")) return { text: "agent orphaned", tone: "amber" };
  return null;
}

// Task rows gain `lanes` (a marker or null) from the workspace's last lane read: memory only, no host call in render.
function withLanes(ws, rows) {
  const feeds = new Map(); // project id → its lanes
  return rows.map((row) => {
    if (row.kind !== "task") return row;
    if (!feeds.has(row.projectId)) feeds.set(row.projectId, ws.lanes(row.projectId)?.lanes ?? []);
    const marker = laneMarker(lanesOfTask(feeds.get(row.projectId), row.id));
    return marker ? { ...row, lanes: marker } : row;
  });
}

// The rows now on screen; the key handler asks again, so it never acts on a stale list.
function rowsOf(view) {
  const ws = getWorkspace(view.host);
  const rail = view.s.width != null && view.s.width < RAIL_BELOW;
  return {
    ws,
    rail,
    // The rail lists projects only: every project closed.
    rows: withLanes(ws, wbsRows(ws.model, { expanded: rail ? new Set() : view.s.expanded, queue: ws.queue() })),
  };
}

function select(row) {
  const next = applySelection(shared("sara.sel"), row);
  if (next) setShared("sara.sel", next);
}

// A click or Enter (clickActions says what it does): a task or project is selected, a group opens and closes, and a
// project opens and closes only from its chevron.
function activate(view, ws, row, cx, onChevron = false) {
  const act = clickActions(row, onChevron);
  view.s.cursor = row.key;
  if (act.toggle) view.s.expanded = toggleKey(ws.model, view.s.expanded, row.key);
  if (act.select) select(row);
  cx.notify();
}

export default {
  init(view, _props, cx) {
    view.s.expanded = null; // null = everything open
    view.s.cursor = null; // the keyboard row; the selection (sara.sel.taskKey) is separate
    view.s.width = null;
    view.s.focus = cx.focus_handle();
    view.s.scroll = ScrollHandle.new();
  },

  render(view) {
    const c = chromeColors();
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps this copy current
    const sel = shared("sara.sel");
    const { ws, rail, rows } = rowsOf(view);
    if (!ws.model.projects.length) return emptyState(ws.model.builtAt ? "No projects in the registry" : "Loading projects…", { on: "chrome" });

    const cursor = view.s.cursor ?? sel?.taskKey ?? null;
    const focused = view.s.focus.is_focused();
    const selected = (row) => isSelected(row, sel, { rail });
    const onClick = (row, _e, cx, onChevron = false) => {
      view.s.focus.focus();
      activate(view, ws, row, cx, onChevron);
    };

    const body = rail
      ? v_flex().id("sara-wbs-rail").flex_1().min_h_0().items_center().gap(6).py(8).overflow_y_scrollbar().track_scroll(view.s.scroll).children(
          rows.map((row) =>
            railItem(row, initials(row.label), { selected: selected(row) }, (r, _e, cx) => {
              select(r);
              cx.notify();
            }),
          ),
        )
      : v_flex().id("sara-wbs-list").flex_1().min_h_0().overflow_y_scrollbar().track_scroll(view.s.scroll).children(
          rows.map((row) => wbsRow(row, { selected: selected(row), cursor: focused && row.key === cursor }, onClick)),
        );

    return v_flex().id("sara-wbs").size_full().bg(c.chrome)
      .track_focus(view.s.focus)
      .on_size_change((size, cx) => {
        if (size.width !== view.s.width) {
          view.s.width = size.width;
          cx.notify();
        }
      })
      .on_key_down((e, cx) => {
        if (view.s.width != null && view.s.width < RAIL_BELOW) return;
        const now = rowsOf(view);
        // A cursor whose row is hidden (a collapsed group, a rebuilt model) acts from its nearest visible ancestor.
        const at = visibleCursor(now.rows, now.ws.model, view.s.cursor ?? shared("sara.sel")?.taskKey ?? null);
        const action = keyAction(now.rows, at, e.keystroke);
        if (!action) return;
        cx.stop_propagation();
        if (action.move) {
          view.s.cursor = action.move;
          view.s.scroll.scroll_to_item(now.rows.findIndex((r) => r.key === action.move));
        } else if (action.toggle) {
          view.s.cursor = action.toggle;
          view.s.expanded = toggleKey(now.ws.model, view.s.expanded, action.toggle);
        } else if (action.activate) {
          activate(view, now.ws, now.rows.find((r) => r.key === action.activate), cx);
        }
        cx.notify();
      })
      .when(!rail, (el) => el.child(h_flex().h(28).flex_none().px(10).items_center().text_size(11).font_semibold().text_color(c.quiet).child("WORK BREAKDOWN")))
      .child(body);
  },
};
