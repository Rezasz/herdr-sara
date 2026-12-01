// Gantt (design §7): one timeline, Sprint (hours and days: every task a row) or Roadmap (weeks and months: the groups and the
// milestones), drawn from the tasks' actual or planned dates. Group rows with summary bars, leaf rows with bars,
// diamonds for milestones, a labelled marker for an earliest start, connectors for the selected task and its immediate
// neighbours, and "Unscheduled & blocked" under the chart. The labels and the chart are one `v_virtual_list` (rows 28 px
// high), so 500+ rows cost what the visible ones cost. The data is core/gantt-model.js; this file holds the view state
// (range, folds, filter, cursor) and routes the events. Selecting a row writes `sara.sel.taskKey`; the Inspector, its own
// block in the layout, reads it.
import { h_flex, v_flex, VirtualListScrollHandle, v_virtual_list, Scrollbar } from "gpui-base";
import { setShared, shared } from "herdr";
import { getWorkspace } from "../adapters/workspace.js";
import {
  ROW_H, clampRange, connectorPlan, connectors, ganttRows, panView, viewFor, zoomView,
} from "../core/gantt-model.js";
import { makeScale, ticksFor } from "../core/timeline.js";
import { applySelection, keyAction } from "../core/tree.js";
import { colors, emptyState } from "../ui/kit.js";
import agents from "./gantt/agents.js";
import { axis, chartCell, gridLayer } from "./gantt/chart.js";
import { controls, legend } from "./gantt/controls.js";
import { LABEL_W, labelCell, unscheduledList } from "./gantt/rows.js";

// One switch point for the pixel unit (orchestrator ruling, SA-15 fix round 1, M8). gpui-kit.d.ts says `on_size_change`
// reports logical px (:747) and elsewhere that event positions and sizes are window px, to divide by `settings().zoom`.
// Herdr's zoom is 1.2 on the owner's machine. The chart width and every `local_position.x` go through `units.toLogical`;
// it returns `px` unchanged (the :747 reading) until O-3 measures the width of a box laid out at `.w(200)` at zoom 1.2.
// If that reads 240, this one line divides by `settings().zoom` and nothing else changes.
export const units = { toLogical: (px) => px };

const DEFAULT_W = 960; // before the first size report, and under `herdr-app check`
const MIN = 60000;

// The model's rows, rebuilt only when an input changed (the clock counts by the minute: it only moves open bars).
function modelFor(view, project, source, snapshot, now) {
  const s = view.s;
  const m = s.memo;
  const nowMin = Math.floor(now / MIN) * MIN;
  if (m && m.project === project && m.source === source && m.snapshot === snapshot && m.group === s.group && m.expanded === s.expanded && m.nowMin === nowMin && m.scale === s.scale && m.drawn === s.drawn) return m.result;
  const result = ganttRows(project, { scale: s.scale, drawn: s.drawn, source, snapshot, filter: s.group, expanded: s.expanded, now: nowMin });
  s.memo = { project, source, snapshot, group: s.group, expanded: s.expanded, nowMin, scale: s.scale, drawn: s.drawn, result };
  return result;
}

// Select a task: only `sara.sel` is written, the Inspector and the other views follow it.
function selectTask(view, project, row) {
  const next = applySelection(shared("sara.sel"), { kind: "task", projectId: project.id, key: row.key });
  if (next) setShared("sara.sel", next);
}

export default {
  init(view, _props, cx) {
    const s = view.s;
    s.scale = "sprint"; // "sprint" | "roadmap": the owner's choice outlives a change of project or source
    s.drawn = "actual"; // "actual" | "planned": the dates the bars are drawn from
    s.range = null; // null while the chart follows the fit; set once the owner zooms or pans
    s.expanded = null; // null = every group open
    s.group = null; // the group filter
    s.menu = null;
    s.cursor = null; // the keyboard row; the selection (sara.sel.taskKey) is separate
    s.width = null;
    s.seenTask = undefined; // the last sara.sel.taskKey this copy has revealed
    s.memo = null;
    s.focus = cx.focus_handle();
    s.scroll = VirtualListScrollHandle.new();
  },

  render(view, cx) {
    const c = colors();
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps this copy current
    const ws = getWorkspace(view.host);
    const projects = ws.model.projects;
    if (!projects.length) return emptyState(ws.model.builtAt ? "No projects in the registry" : "Loading projects…");
    const sel = shared("sara.sel");
    const project = projects.find((p) => p.id === sel?.projectId) ?? projects[0];
    const offsetMin = project.tz.offsetMin;
    const now = view.host.now();
    // The header's switch picks the source; the snapshot wins only when the project has one.
    const snapshot = project.hasSnapshot && sel?.source === "snapshot" ? ws.snapshot(project.id) : null;
    const source = snapshot ? "snapshot" : "live";

    const s = view.s;
    // a project or source change starts from its fit again, and its folds and filter
    const scope = `${project.id}\n${source}`;
    if (s.scope !== scope) {
      s.scope = scope;
      s.range = null;
      s.expanded = null;
      s.group = null;
      s.cursor = null;
      s.seenTask = undefined;
    }
    let model = modelFor(view, project, source, snapshot, now);
    if (model.state !== "ok") return emptyState("No report snapshot loaded for this project");
    if (s.group !== null && !model.groups.some((g) => g.id === s.group)) {
      s.group = null; // the group is gone after a refresh
      model = modelFor(view, project, source, snapshot, now);
    }

    // A task selected elsewhere (the WBS, the Inspector) is opened and scrolled into view once.
    let reveal = null;
    if (sel?.taskKey !== s.seenTask) {
      s.seenTask = sel?.taskKey;
      reveal = sel?.taskKey ?? null;
      const gk = reveal ? model.groupOf.get(reveal) : null;
      // the roadmap has no task rows to open a group for: the scroll goes to the task's group row instead
      if (gk && model.scale === "sprint" && !model.rows.some((r) => r.key === reveal)) {
        s.expanded = new Set([...(s.expanded ?? model.groupKeys), gk]);
        model = modelFor(view, project, source, snapshot, now);
      }
    }
    const rows = model.rows;

    const centre = source === "snapshot" ? (model.asOfMs ?? now) : now;
    // the scale's own window: the fit (Roadmap: at least two weeks), or with nothing to fit a week (Roadmap: half a year)
    // around the centre, held inside the dates the chart may show (a clock or an as-of time of 1960 or of the last Date
    // would otherwise give a range no tick can name)
    const base = viewFor(model.scale, model.range, centre);
    const range = s.range ?? base;
    const width = s.width ?? DEFAULT_W;
    const chartW = Math.max(0, width - LABEL_W);
    const scale = makeScale({ startMs: range.startMs, endMs: range.endMs, widthPx: chartW });
    const ticks = chartW >= 64 ? ticksFor(range, chartW, offsetMin).ticks : [];

    const selectedKey = sel?.taskKey ?? null;
    const plan = selectedKey ? connectorPlan(connectors(rows, selectedKey), rows, scale) : [];
    const nowLine = source === "snapshot" ? model.asOfMs : now;

    // ---- events ------------------------------------------------------------------------------------------------
    const setRange = (next, cx2) => {
      s.range = next;
      cx2.notify();
    };
    const current = () => s.range ?? base;
    const zoom = (factor, anchorMs, cx2) => setRange(zoomView(current(), factor, anchorMs, undefined, model.scale), cx2);
    // a new scale or set starts from its own window (the fit differs), and shows a task selected elsewhere again
    const onScale = (id, cx2) => {
      s.scale = id === "roadmap" ? "roadmap" : "sprint";
      s.range = null;
      s.seenTask = undefined;
      cx2.notify();
    };
    const onDrawn = (id, cx2) => {
      s.drawn = id === "planned" ? "planned" : "actual";
      s.range = null;
      cx2.notify();
    };
    const mid = (r) => (r.startMs + r.endMs) / 2;
    const onFit = (cx2) => setRange(null, cx2);
    const onToday = (cx2) => {
      const r = current();
      const half = (r.endMs - r.startMs) / 2;
      setRange(clampRange({ startMs: centre - half, endMs: centre + half }, r), cx2);
    };
    const toggle = (key) => {
      const open = new Set(s.expanded ?? model.groupKeys);
      if (open.has(key)) open.delete(key);
      else open.add(key);
      s.expanded = open;
    };
    const activate = (row, cx2) => {
      s.cursor = row.key;
      if (row.kind === "group") {
        if (row.expanded !== null) toggle(row.key); // the roadmap's group rows hold nothing to fold
      } else if (row.kind === "task") {
        s.seenTask = row.key; // chosen here: no need to scroll to it
        selectTask(view, project, row);
      }
      cx2.notify();
    };

    // The visible rows: the label half and the chart half of each. No handler is registered here (a virtual list takes
    // none per row); clicks come through the list's on_item_click.
    const renderRows = (visible) =>
      rows.slice(visible.start, visible.end).map((row, k) => {
        const st = { selected: row.kind === "task" && row.key === selectedKey, cursor: row.key === s.cursor && s.focus.is_focused() };
        return h_flex().w_full().h(ROW_H).flex_none().border_b(1).border_color(c.lineSoft)
          .child(labelCell(row, st, c))
          .child(chartCell(row, { c, scale, range, plan, index: visible.start + k, drawn: model.drawn, roadmap: model.scale === "roadmap" }));
      });

    const chart = v_flex().flex_1().min_h_0().relative()
      .on_scroll_wheel((e, cx2) => {
        // Ctrl/Cmd + wheel zooms around the pointer, Shift + wheel (or a sideways swipe) pans, a plain wheel scrolls the rows.
        const r = current();
        const msPerPx = (r.endMs - r.startMs) / Math.max(1, chartW);
        const { x, y } = e.delta;
        if (e.modifiers.control || e.modifiers.platform) {
          const px = e.local_position ? units.toLogical(e.local_position.x) - LABEL_W : chartW / 2;
          zoom(y > 0 ? 1.15 : 1 / 1.15, r.startMs + Math.max(0, Math.min(chartW, px)) * msPerPx, cx2);
        } else if (e.modifiers.shift || Math.abs(x) > Math.abs(y)) {
          setRange(panView(r, -(e.modifiers.shift && x === 0 ? y : x) * msPerPx), cx2);
        }
      })
      .child(gridLayer(c, scale, ticks, nowLine))
      .child(
        v_virtual_list(
          "sara-gantt-rows",
          rows.length,
          ROW_H,
          (i) => rows[i].key,
          renderRows,
        )
          .track_scroll(s.scroll)
          .size_full()
          .on_item_click((key, cx2) => {
            const row = rows.find((r) => r.key === key);
            if (!row) return;
            s.focus.focus();
            activate(row, cx2);
          }),
      )
      .child(Scrollbar.vertical("sara-gantt-rows").absolute().inset_0());

    if (reveal) {
      const at = rows.findIndex((r) => r.key === reveal);
      const i = at >= 0 ? at : rows.findIndex((r) => r.key === model.groupOf.get(reveal));
      // legal before the next frame; a copy that is not laid out yet ignores it
      if (i >= 0) {
        try {
          s.scroll.scroll_to_item(i, "center");
        } catch {
          // keeps the position it has
        }
      }
    }

    const strip = agents(view, cx);
    return v_flex().id("sara-gantt").size_full().bg(c.stage).overflow_hidden()
      .track_focus(s.focus)
      .on_size_change((size, cx2) => {
        const w = units.toLogical(size.width);
        if (w !== s.width) {
          s.width = w;
          cx2.notify();
        }
      })
      .on_key_down((e, cx2) => {
        const k = e.keystroke;
        const r = current();
        if (k === "-") zoom(2, mid(r), cx2);
        else if (k === "=" || k === "+" || k === "shift-=") zoom(0.5, mid(r), cx2);
        else if (k === "f") onFit(cx2);
        else if (k === "t") onToday(cx2);
        else if (k === "[" || k === "]") setRange(panView(r, (k === "[" ? -1 : 1) * (r.endMs - r.startMs) * 0.25), cx2);
        else {
          const action = keyAction(rows, s.cursor ?? selectedKey, k);
          if (!action) return;
          if (action.move) {
            s.cursor = action.move;
            s.scroll.scroll_to_item(rows.findIndex((x) => x.key === action.move));
          } else if (action.toggle) {
            s.cursor = action.toggle;
            toggle(action.toggle);
          } else if (action.activate) {
            activate(rows.find((x) => x.key === action.activate), cx2);
          }
        }
        cx2.stop_propagation();
        cx2.notify();
      })
      .child(
        controls(view, c, {
          scale: model.scale,
          drawn: model.drawn,
          onScale,
          onDrawn,
          groups: model.groups,
          group: s.group,
          range,
          offsetMin,
          source,
          project,
          asOfMs: source === "snapshot" ? model.asOfMs : (project.source?.asOfMs ?? null),
          timed: model.counts,
          onZoom: (factor, cx2) => zoom(factor, mid(current()), cx2),
          onFit,
          onToday,
        }),
      )
      .child(legend(c, model.drawn))
      .when(strip != null, (el) => el.child(strip))
      .child(axis(c, scale, ticks, "Work breakdown"))
      .child(rows.length ? chart : emptyState("No tasks to draw"))
      .child(unscheduledList(model.unscheduled, c, { selectedKey, total: model.counts.tasks, onPick: (key, cx2) => selectTask(view, project, { key }) }));
  },
};
