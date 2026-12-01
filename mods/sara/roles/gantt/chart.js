// The chart half of every row, the time axis and the grid. Everything here is clipped to the chart's own box
// (`overflow_hidden`), and bars are placed by `barGeometry` inside the scale's width, so nothing paints over the pinned
// labels, the controls or the unscheduled list. Row pieces are plain absolutely placed elements; connectors are vector
// paths per row (`PathBuilder` + `paint_path`), cut at the row's edges so each row draws its own piece and scrolls with it.
import { PathBuilder, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { ROW_H, barGeometry, connectorSegments } from "../../core/gantt-model.js";
import { icon } from "../../ui/kit.js";
import { LABEL_W, deliveryColor } from "./rows.js";

const BAR_H = 14;
const BAR_TOP = (ROW_H - BAR_H) / 2;
const AXIS_H = 28;

// Vertical lines, behind the list: one per tick, plus the "now" (live) or "as of" (snapshot) line. `layer` is placed by the
// caller over the chart's column; it clips its children.
export function gridLayer(c, scale, ticks, nowMs) {
  const layer = div().absolute().top(0).bottom(0).left(LABEL_W).right(0).overflow_hidden();
  for (const t of ticks) {
    const x = scale.x(t.ms);
    if (x >= 0 && x <= scale.widthPx) layer.child(div().absolute().top(0).bottom(0).left(x).w(1).bg(c.lineSoft));
  }
  const nx = nowMs === null ? null : scale.x(nowMs);
  if (nx !== null && nx >= 0 && nx <= scale.widthPx) layer.child(div().absolute().top(0).bottom(0).left(nx).w(2).bg(c.amber));
  return layer;
}

// The axis above the list: the labels' header and the tick labels.
export function axis(c, scale, ticks, title) {
  const cells = div().flex_1().min_w_0().h_full().relative().overflow_hidden();
  for (const t of ticks) {
    const x = scale.x(t.ms);
    if (x < 0 || x > scale.widthPx) continue;
    cells.child(div().absolute().top(0).bottom(0).left(x).w(1).bg(c.line));
    cells.child(div().absolute().top(8).left(x + 4).text_size(10).font_family("Geist Mono").text_color(c.quiet).child(t.label));
  }
  return h_flex().h(AXIS_H).flex_none().border_b(1).border_color(c.line).bg(c.panel)
    .child(h_flex().w(LABEL_W).h_full().flex_none().px(12).items_center().text_size(11).font_semibold().text_color(c.quiet).child(title))
    .child(cells);
}

// A stroked polyline as an element filling the row's chart cell.
function stroke(points, color, width, dashed) {
  const b = PathBuilder.stroke(width);
  if (dashed) b.dash_array([4, 3]);
  points.forEach(([x, y], i) => (i ? b.line_to(x, y) : b.move_to(x, y)));
  return globalThis.window.paint_path(b.build(), color).absolute().inset_0();
}

// The pieces one connector puts in row `i` (see connectorSegments).
function connectorPieces(plan, i, color) {
  if (typeof globalThis.window?.paint_path !== "function") return [];
  const out = [];
  for (const s of connectorSegments(plan, i)) {
    out.push(stroke(s.pts, color, 1.5, s.dashed));
    if (s.head) out.push(stroke(s.head, color, 1.5, false));
  }
  return out;
}

// `ctx` = {c, scale, range, plan, index, drawn, roadmap}. The cell for one row: a bar (or a group's summary), "running" for an
// open bar, a marker for an earliest start, a diamond for a milestone and the connector pieces of the selected task.
// `drawn` ("actual" | "planned") says which dates the bars come from: an actual bar is solid, a planned one an outline in the
// same state colour with a faint wash inside, so the two never read alike. `roadmap` draws a group's span as a bar.
export function chartCell(row, ctx) {
  const { c, scale, range, plan } = ctx;
  const planned = ctx.drawn === "planned";
  const W = scale.widthPx;
  const cell = div().flex_1().min_w_0().h(ROW_H).relative().overflow_hidden().bg(row.kind === "group" ? `${c.lift}66` : "#00000000");

  if (row.kind === "milestone") {
    const x = scale.x(row.milestone.ms);
    if (x >= -6 && x <= W + 6) {
      cell.child(div().absolute().top(8).left(x - 6).child(icon("diamond", { size: 12, color: c.amber })));
      cell.child(div().absolute().top(7).left(x + 9).text_size(11).text_color(c.body).whitespace_nowrap().child(row.milestone.label));
    }
    return cell;
  }

  const g = row.bar ? barGeometry(row.bar, scale) : null;
  if (g && row.kind === "group") {
    // the summary: a thin bar with a short post at each end (the roadmap's only bars: thicker)
    const thick = ctx.roadmap ? 10 : 4;
    const post = ctx.roadmap ? 14 : 10;
    // under Planned the span is a 2 px outline over a wash, as a task's planned bar is, so the dates it shows read as planned
    const span = div().absolute().top((ROW_H - thick) / 2).left(g.x).w(g.w).h(thick).rounded(2);
    cell.child(planned ? span.border(2).border_color(c.quiet).bg(`${c.quiet}33`) : span.bg(c.quiet));
    if (!g.clippedLeft) cell.child(div().absolute().top((ROW_H - post) / 2).left(g.x).w(2).h(post).bg(c.quiet));
    if (!g.clippedRight) cell.child(div().absolute().top((ROW_H - post) / 2).left(g.x + g.w - 2).w(2).h(post).bg(c.quiet));
  } else if (g) {
    const color = deliveryColor(c, row.delivery);
    const body = div().absolute().top(BAR_TOP).left(g.x).w(g.w).h(BAR_H).rounded(3);
    // a bar that ends before it starts is an outline (red, no fill), not a short bar of the delivery colour; a planned bar is a
    // 2 px outline of the state colour (3:1 on the stage in both themes) around a wash of it, an actual one the solid colour
    cell.child(row.bar.reversed ? body.border(1).border_color(c.red) : planned ? body.border(2).border_color(color).bg(`${color}33`) : body.bg(color));
    // an open bar is still being drawn out: its end is "now", not a finish. A 2 px ink post just past the end marks it, so
    // it is read against the stage (ink on a blue bar is under 3:1 in the dark theme); no opacity, no gold.
    if (row.bar.open && !g.clippedRight) cell.child(div().absolute().top(BAR_TOP).left(Math.min(g.x + g.w, W - 2)).w(2).h(BAR_H).bg(c.ink));
    // the continuation marks carry their own stage-coloured background: ink on a bar's colour is below 4.5:1
    if (g.clippedLeft) cell.child(div().absolute().top(BAR_TOP).left(0).text_size(11).text_color(c.ink).bg(c.stage).px(2).child("‹"));
    if (g.clippedRight) cell.child(div().absolute().top(BAR_TOP).right(0).text_size(11).text_color(c.ink).bg(c.stage).px(2).child("›"));
    if (row.bar.open && !g.clippedRight) {
      const label = row.delivery === "in_review" ? "in review" : "running";
      cell.child(div().absolute().top(BAR_TOP + 1).left(g.x + g.w + 6).text_size(10).text_color(c.quiet).whitespace_nowrap().child(label));
    }
  }

  // "8 Dec or later": a post at the earliest start when it is in view, else a note at the edge it lies beyond
  if (row.marker) {
    const x = scale.x(row.marker.ms);
    if (x >= 0 && x <= W) {
      cell.child(div().absolute().top(5).left(x).w(2).h(ROW_H - 10).bg(c.amber));
      cell.child(div().absolute().top(7).left(x + 6).text_size(10).text_color(c.amber).whitespace_nowrap().child(row.marker.label));
    } else if (row.marker.ms > range.endMs) {
      cell.child(div().absolute().top(7).right(6).text_size(10).text_color(c.amber).whitespace_nowrap().child(`${row.marker.label} ›`));
    }
  }

  for (const piece of connectorPieces(plan, ctx.index, c.blue)) cell.child(piece);
  return cell;
}
