// The Overview's section card and its Goals, Remaining, Quality, Releases and Risks sections. Each takes the Overview
// context (roles/overview.js) and returns a card; what they show is computed in core/overview.js.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { handoffSize, primaryLive } from "../../core/tree.js";
import {
  NOT_IN_SNAPSHOT, bannerFor, capList, derivedRisks, eventRows, goalGroups, qualityRows, releaseRows, remainingTasks,
  statusTone, tableFigure,
} from "../../core/overview.js";
import { chip, sourceBanner } from "../../ui/kit.js";

const MONO = "Geist Mono";
const DELIVERY_TONE = { planned: "neutral", ready: "amber", in_progress: "cobalt", in_review: "cobalt", blocked: "red", complete: "mint" };
const REMAINING_CAP = 12;
export const FOLLOWUP_CAP = 20;
const RISK_CAP = 20;
const TABLE_ROW_CAP = 200;

export const quiet = (c, text) => div().text_size(12).text_color(c.quiet).child(text);

// One card per section: its title, the source banner (state, as-of time, where it came from), then the body.
// `accent` outlines it in amber (Decisions, when the need-you button opened the Overview on it). `source` overrides the
// chosen one: the Decisions queue is always live, whichever source the owner picked; `banner` replaces the computed
// one (Decisions: the queue spans every project, so the selected project's HANDOFF state is not its source).
export function sectionCard(ctx, { id, title, children, right = null, accent = false, source = ctx.source, banner = null }) {
  const { c, project } = ctx;
  banner ??= bannerFor(id, project, source, ctx.bannerOpts);
  // The outline is the amber text colour, not gold: gold on the light card is 1.82:1, under the 3:1 a non-text cue needs.
  return v_flex().id(`sara-ov-${id}`).flex_none().p(14).gap(10).rounded(8).bg(c.card).border(accent ? 2 : 1).border_color(accent ? c.amber : c.line)
    .child(
      h_flex().gap(10).items_center().flex_wrap()
        .child(div().text_size(13).font_semibold().text_color(c.ink).child(title))
        .child(sourceBanner(banner.state, banner.asOfMs, project?.tz?.offsetMin ?? 0))
        .when(banner.detail !== "", (el) => el.child(div().min_w_0().truncate().text_size(11).text_color(c.quiet).child(banner.detail)))
        .child(div().flex_1())
        .when(right != null, (el) => el.child(right)),
    )
    .children(children);
}

// A table of strings: a quiet header row, then the rows, every column an equal share.
export function table(c, columns, rows) {
  const cell = (text, head) =>
    div().flex_1().min_w_0().text_size(head ? 11 : 12).when(head, (el) => el.font_semibold()).text_color(head ? c.quiet : c.body).child(text);
  return v_flex().gap(6)
    .child(h_flex().gap(12).pb(4).border_b(1).border_color(c.line).children(columns.map((t) => cell(t, true))))
    .children(rows.map((r) => h_flex().gap(12).items_start().children(r.map((t) => cell(t, false)))));
}

// A figure table (core/overview.js tableFigure) cut to TABLE_ROW_CAP rows, with the count of the rest.
function figureBody(c, t) {
  const { shown, hidden } = capList(t.rows, TABLE_ROW_CAP);
  return [table(c, t.columns, shown), ...(hidden > 0 ? [quiet(c, `+${hidden} more ${hidden === 1 ? "row" : "rows"}`)] : [])];
}

// The snapshot is chosen but missing a figure: the plain line, or why the whole snapshot is empty.
const snapshotLine = (ctx) => quiet(ctx.c, ctx.src ? NOT_IN_SNAPSHOT : "The snapshot could not be read.");

export function goals(ctx) {
  const { c, project, source, src } = ctx;
  let body;
  if (source === "snapshot") {
    const groups = goalGroups(src?.figures?.goals);
    body = groups.length
      ? groups.map((g) =>
          v_flex().gap(6)
            .when(g.set !== null, (el) => el.child(div().text_size(11).font_semibold().text_color(c.quiet).child(g.set)))
            .children(
              g.rows.map((r) =>
                h_flex().gap(10).items_start()
                  .child(div().w(90).flex_none().child(chip({ text: r.status || "—", tone: statusTone(r.status) })))
                  .child(
                    v_flex().flex_1().min_w_0().gap(2)
                      .child(div().text_size(12).font_medium().text_color(c.ink).child(r.goal))
                      .when(r.note !== "", (el) => el.child(div().text_size(12).text_color(c.body).child(r.note))),
                  ),
              ),
            ),
        )
      : [snapshotLine(ctx)];
  } else {
    const plans = (project?.groups ?? []).filter((g) => g.planPath).map((g) => g.planPath);
    body = [
      quiet(c, "No goals source is configured for this project. Sara reads goals from a report snapshot; add the goals to the project's spec and import a snapshot to see them here."),
      ...(plans.length ? [quiet(c, `Plans on file: ${plans.join(" · ")}`)] : []),
    ];
  }
  return sectionCard(ctx, { id: "goals", title: "Goals", children: body });
}

export function remaining(ctx) {
  const { c, project, source, src } = ctx;
  let body;
  if (source === "snapshot") {
    const t = tableFigure(src?.figures?.remaining);
    body = t ? figureBody(c, t) : [snapshotLine(ctx)];
  } else {
    const { tasks, followups } = remainingTasks(project);
    const { shown, hidden } = capList(tasks, REMAINING_CAP);
    const fups = capList(followups, FOLLOWUP_CAP);
    body = [
      ...(tasks.length
        ? shown.map((t) =>
            h_flex().gap(10).items_center()
              .child(div().w(64).flex_none().text_size(12).font_family(MONO).text_color(c.quiet).child(t.id))
              .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.ink).child(t.title))
              .child(chip({ text: t.text, tone: DELIVERY_TONE[t.delivery] ?? "neutral" })),
          )
        : [quiet(c, "Every task is done.")]),
      ...(hidden > 0 ? [quiet(c, `+${hidden} more in the work breakdown`)] : []),
      ...(followups.length
        ? [
            div().text_size(11).font_semibold().text_color(c.quiet).pt(4).child("FOLLOW-UPS"),
            ...fups.shown.map((f) => div().text_size(12).text_color(c.body).child(`• ${f?.text ?? ""}`)),
            ...(fups.hidden > 0 ? [quiet(c, `+${fups.hidden} more follow-ups`)] : []),
          ]
        : []),
    ];
  }
  return sectionCard(ctx, { id: "remaining", title: "Remaining", children: body });
}

export function quality(ctx) {
  const { c, project, source, src } = ctx;
  let body;
  if (source === "snapshot") {
    const t = tableFigure(src?.figures?.quality);
    body = t ? figureBody(c, t) : [snapshotLine(ctx)];
  } else {
    const s = ctx.summary;
    const rows = qualityRows(s.tests);
    const size = handoffSize(primaryLive(project)?.live?.sizeBytes);
    const tones = { mint: c.mint, amber: c.amber, red: c.red, neutral: c.body };
    body = [
      ...(rows.length
        ? [
            table(c, ["Suite", "Result", "Bound", "Flaky", "Note"], rows.map((r) => [r.label || "—", r.figure || "—", r.bound || "—", r.flaky || "—", r.note || "—"]))
              .child(div().text_size(11).text_color(c.quiet).child(s.testsDate ? `Tests line dated ${s.testsDate}` : "The tests line carries no date")),
            h_flex().gap(14).flex_wrap().children(
              rows.filter((r) => r.figure).map((r) =>
                h_flex().gap(6).items_baseline()
                  .child(div().text_size(11).text_color(c.quiet).child(r.label || "tests"))
                  .child(div().text_size(15).font_semibold().text_color(tones[r.tone]).child(r.figure)),
              ),
            ),
          ]
        : [quiet(c, "No tests line in the HANDOFF front matter.")]),
      ...(size ? [div().text_size(12).text_color(size.over ? c.amber : c.quiet).child(`HANDOFF ${size.text}`)] : []),
    ];
  }
  return sectionCard(ctx, { id: "quality", title: "Quality", children: body });
}

export function releases(ctx) {
  const { c, project, source, src } = ctx;
  const offsetMin = project?.tz?.offsetMin ?? 0;
  const line = (label, text) =>
    h_flex().gap(10).items_start()
      .child(div().w(150).flex_none().text_size(12).text_color(c.quiet).child(label))
      .child(div().flex_1().min_w_0().text_size(12).text_color(c.ink).child(text));
  let body;
  if (source === "snapshot") {
    const events = eventRows(src?.events, offsetMin);
    body = events.length ? events.map((e) => line(e.atText, e.label)) : [snapshotLine(ctx)];
  } else {
    const rows = releaseRows(project);
    body = rows.length
      ? rows.map((r) => line(r.label, r.text))
      : [quiet(c, "No release information. Add `live:` or `hosting:` to the HANDOFF front matter, or a milestone in Sara.")];
  }
  return sectionCard(ctx, { id: "releases", title: "Releases", children: body });
}

export function risks(ctx) {
  const { c, project, source, src, queueRows } = ctx;
  const tones = { red: c.red, amber: c.amber };
  let body;
  if (source === "snapshot") {
    const t = tableFigure(src?.figures?.risks);
    body = t ? figureBody(c, t) : [snapshotLine(ctx)];
  } else {
    const all = derivedRisks(project, { queueRows, tests: ctx.summary.tests });
    const { shown, hidden } = capList(all, RISK_CAP);
    body = all.length
      ? [...shown.map((r) =>
          h_flex().gap(8).items_start()
            .child(div().size(8).mt(4).flex_none().rounded(4).bg(tones[r.tone] ?? c.gray))
            .child(
              v_flex().flex_1().min_w_0().gap(2)
                .child(div().text_size(12).font_medium().text_color(c.ink).child(r.text))
                .when(r.detail !== "", (el) => el.child(div().text_size(12).text_color(c.body).child(r.detail))),
            ),
        ), ...(hidden > 0 ? [quiet(c, `+${hidden} more risks`)] : [])]
      : [quiet(c, "No risks derived from the HANDOFF: nothing blocked, no decision older than 24 h, no flaky tests.")];
  }
  return sectionCard(ctx, { id: "risks", title: "Risks", children: body, right: source === "snapshot" ? null : chip({ text: "derived", tone: "neutral" }) });
}
