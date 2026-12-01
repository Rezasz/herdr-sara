// Summary: front matter (phase, next, updated), tasks done / total, open decisions, the tests line parsed into passed /
// total beside its bound, and the latest commits (SA-21). With the snapshot source: the report's KPIs and build log.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { capList, qualityRows, snapshotSummary } from "../../core/overview.js";
import { chip } from "../../ui/kit.js";
import commits from "./commits.js";
import { quiet, sectionCard } from "./sections.js";

const LOG_CAP = 10;

function tile(c, label, value, sub = null, tone = null) {
  return v_flex().flex_none().min_w(120).p(10).gap(2).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft)
    .child(div().text_size(11).text_color(c.quiet).child(label))
    .child(div().text_size(18).font_semibold().text_color(tone ?? c.ink).child(value))
    .when(sub != null && sub !== "", (el) => el.child(div().text_size(11).text_color(c.quiet).child(sub)));
}

function kpiCard(c, k) {
  return v_flex().flex_none().w(230).p(10).gap(3).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft)
    .child(div().text_size(11).text_color(c.quiet).child(k.label))
    .child(div().text_size(18).font_semibold().text_color(c.ink).child(k.value))
    .when(k.note !== "", (el) => el.child(div().text_size(11).text_color(c.body).child(k.note)));
}

export default function summary(ctx) {
  const { c, project, source, src } = ctx;
  if (source === "snapshot") {
    const s = snapshotSummary(src);
    const log = capList(s.log, LOG_CAP);
    const body = src
      ? [
          div().text_size(12).text_color(c.body).child(`${s.done} of ${s.total} tasks complete in the report`),
          ...(s.kpis.length ? [h_flex().gap(10).flex_wrap().children(s.kpis.map((k) => kpiCard(c, { label: k.label ?? "", value: k.value ?? "", note: k.note ?? "" })))] : []),
          ...(log.shown.length
            ? [
                div().text_size(11).font_semibold().text_color(c.quiet).pt(4).child("BUILD LOG"),
                ...log.shown.map((l) =>
                  h_flex().gap(10).items_start()
                    .child(div().w(96).flex_none().text_size(12).text_color(c.quiet).child(l.time ?? ""))
                    .child(div().flex_1().min_w_0().text_size(12).text_color(c.body).child(l.text ?? "")),
                ),
                ...(log.hidden > 0 ? [quiet(c, `+${log.hidden} more in the report`)] : []),
              ]
            : []),
        ]
      : [quiet(c, "The snapshot could not be read.")];
    return sectionCard(ctx, { id: "summary", title: project?.name ?? "Summary", children: body });
  }

  const s = ctx.summary;
  const tests = qualityRows(s.tests).filter((r) => r.figure);
  const tones = { mint: c.mint, amber: c.amber, red: c.red, neutral: null };
  const facts = [["Phase", s.phase], ["Next", s.next], ["Updated", s.updated]].filter(([, v]) => v);
  const latest = commits(ctx);
  const body = [
    h_flex().gap(10).flex_wrap()
      .child(tile(c, "Tasks done", `${s.done} / ${s.total}`, null, s.done > 0 ? c.mint : null))
      .child(tile(c, "Open decisions", String(s.open), null, s.open > 0 ? c.amber : null))
      .children(tests.map((r) => tile(c, r.label || "tests", r.figure, r.bound, tones[r.tone]))),
    ...facts.map(([k, v]) =>
      h_flex().gap(10).items_start()
        .child(div().w(64).flex_none().text_size(12).text_color(c.quiet).child(k))
        .child(div().flex_1().min_w_0().text_size(12).text_color(c.ink).child(v)),
    ),
    ...(s.unparsed > 0 ? [h_flex().child(chip({ text: `${s.unparsed} ${s.unparsed === 1 ? "line" : "lines"} not understood`, tone: "amber" }))] : []),
    ...(latest ? [latest] : []),
  ];
  return sectionCard(ctx, {
    id: "summary",
    title: s.name || "Summary",
    right: s.status ? chip({ text: s.status, tone: s.status === "active" ? "mint" : s.status === "blocked" ? "red" : "neutral" }) : null,
    children: body,
  });
}
