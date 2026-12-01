// The Inspector's dependencies section (design §7): what the task waits for (predecessors) and what waits for it
// (successors), each with where the link came from (store, plan or title) and, for a plan link, the cell it was read from.
// A row selects that task. The links are the model's: the store first, then the plan's Depends cell, then the title.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { shared } from "herdr";
import { compareTaskIds } from "../../core/ids.js";
import { DELIVERY_TEXT } from "../../core/tree.js";
import { chip, colors } from "../../ui/kit.js";
import { sectionTitle } from "./summary.js";

const RAW_CHARS = 90; // a Depends cell can be a paragraph
const MAX_ROWS = 50; // rows per list; the rest is a "+N more" line (a plan can name thousands)
const SOURCE_TONE = { store: "cobalt", plan: "neutral", title: "amber" };
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

// `kind` ("pred" or "succ") keeps the element id apart when one task is both a predecessor and a successor.
function linkRow(view, c, project, kind, other, link) {
  if (!other) return null;
  const done = other.delivery === "complete";
  const raw = typeof link.raw === "string" && link.raw !== other.id ? clip(link.raw.replace(/\s+/g, " ").trim(), RAW_CHARS) : null;
  return v_flex().id(`sara-inspector-dep-${kind}-${other.key}`).gap(2).px(8).py(5).rounded(6).bg(c.panel)
    .cursor_pointer().hover((s) => s.bg(c.lift))
    .on_click(() => view.host.setShared("sara.sel", { ...(shared("sara.sel") ?? {}), projectId: project.id, taskKey: other.key, section: null }))
    .child(
      h_flex().gap(8).items_center()
        .child(div().flex_none().text_size(12).font_semibold().text_color(c.ink).child(other.id))
        .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.body).child(other.title))
        .child(div().flex_none().text_size(11).text_color(done ? c.mint : c.quiet).child(DELIVERY_TEXT[other.delivery] ?? other.delivery))
        .child(chip({ text: link.source, tone: SOURCE_TONE[link.source] ?? "neutral" })),
    )
    .when(raw !== null, (el) => el.child(div().text_size(11).text_color(c.quiet).child(`cell: ${raw}`)));
}

const moreLine = (c, n) => div().text_size(11).text_color(c.quiet).child(`+${n} more`);

export default function depsSection(view, cx, { project, task }) {
  const c = colors();
  const byId = new Map(project.tasks.map((t) => [t.id, t]));
  const preds = task.deps.slice().sort((a, b) => compareTaskIds(a.id, b.id));
  const succs = project.tasks
    .filter((t) => t.deps.some((d) => d.id === task.id))
    .sort((a, b) => compareTaskIds(a.id, b.id));
  const complete = preds.filter((d) => byId.get(d.id)?.delivery === "complete").length;
  const gates = task.gates ?? [];

  return v_flex().id("sara-inspector-deps").gap(6)
    .child(sectionTitle(c, `Depends on${preds.length ? ` · ${complete} / ${preds.length} complete` : ""}`))
    .when(preds.length === 0, (el) => el.child(div().text_size(12).text_color(c.quiet).child("No dependencies known")))
    .children(preds.slice(0, MAX_ROWS).map((d) => linkRow(view, c, project, "pred", byId.get(d.id), d)).filter(Boolean))
    .when(preds.length > MAX_ROWS, (el) => el.child(moreLine(c, preds.length - MAX_ROWS)))
    .when(gates.length > 0, (el) => el.child(h_flex().gap(6).items_center().flex_wrap().child(div().text_size(11).text_color(c.quiet).child("Gates")).children(gates.map((g) => chip({ text: g, tone: "amber" })))))
    .child(sectionTitle(c, `Blocks${succs.length ? ` · ${succs.length}` : ""}`))
    .when(succs.length === 0, (el) => el.child(div().text_size(12).text_color(c.quiet).child("Nothing waits for this task")))
    .children(succs.slice(0, MAX_ROWS).map((t) => linkRow(view, c, project, "succ", t, t.deps.find((d) => d.id === task.id))).filter(Boolean))
    .when(succs.length > MAX_ROWS, (el) => el.child(moreLine(c, succs.length - MAX_ROWS)));
}
