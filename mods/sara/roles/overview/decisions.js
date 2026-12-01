// Decisions: the cross-project Needs-you queue (waiting sessions first, then owner items), each row with its wait age,
// the recommendation (or a "no recommendation" mark), the tasks it links and its actions. Only open questions are listed,
// with either source: an answered one leaves at the rebuild its answer starts (SA-29). The inspector, the Gantt and the
// Activity feed keep what was answered.
//
// `answerAction` below is SA-18's (roles/answer.js): a button whose action cannot work now is drawn disabled
// (`rowButtons` is what the row draws, and a test pins `disabled` to exactly the actions without a handler).
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { capList, rowActions } from "../../core/overview.js";
import { button, chip } from "../../ui/kit.js";
import { actionHandler } from "../answer.js";
import { quiet, sectionCard } from "./sections.js";

const QUEUE_CAP = 50;
const MONO = "Geist Mono";
const DELIVERY_TONE = { planned: "neutral", ready: "amber", in_progress: "cobalt", in_review: "cobalt", blocked: "red", complete: "mint" };

// SA-18 seam. `row` is a core/overview.js `decisionRows` row; `action` is one of rowActions(row): {id: "answer" | "defer" |
// "evidence" | "open", label}. Returns the click handler `(e, cx) => void` when the action can work now, or null (its
// button is then drawn disabled). `view` is the Overview's view (`view.host`, `view.s`).
// - `row` is a whitelisted copy for drawing; the handler looks the full queue row up again by `row.key`.
// - Answer opens the Answer dialog when a session or the item's HANDOFF.md can take the answer; Defer and Request more
//   evidence open it for the store record; Open terminal focuses the row's first terminal.
// - A merged row (a permission session and an owner item on one task, e.g. `harbor:UI-3` in the check model) answers
//   into the item's HANDOFF.md: the send gate refuses a waiting session.
export function answerAction(view, row, action) {
  return actionHandler(view, row, action);
}

// The buttons a row draws, one per action it offers: {id, label, primary, disabled, onClick}. A button without a
// handler is disabled.
export function rowButtons(view, row) {
  return rowActions(row).map((a) => {
    const onClick = answerAction(view, row, a);
    return { id: `sara-ov-act-${row.key}-${a.id}`, label: a.label, primary: a.id === "answer", disabled: !onClick, onClick };
  });
}

function taskChip(c, t) {
  return h_flex().gap(6).items_center().flex_none().h(22).px(8).rounded(11).border(1).border_color(c.line).bg(c.panel)
    .child(div().text_size(11).font_family(MONO).text_color(c.ink).child(t.id))
    .when(t.title != null, (el) => el.child(div().max_w(180).truncate().text_size(11).text_color(c.body).child(t.title)))
    .when(t.delivery != null, (el) => el.child(div().size(6).rounded(3).bg(c[{ mint: "mint", cobalt: "blue", red: "red", amber: "amber", neutral: "gray" }[DELIVERY_TONE[t.delivery] ?? "neutral"]])));
}

function queueRow(ctx, row) {
  const { c, view } = ctx;
  const sessionLines = row.sessions.map((s) =>
    h_flex().gap(8).items_center().flex_wrap()
      .child(div().text_size(12).font_medium().text_color(c.ink).child(s.label))
      .child(chip({ text: s.waitingText, tone: s.waiting === "permission" || s.waiting === "blocked" ? "red" : "amber" }))
      .child(div().text_size(12).text_color(c.quiet).child(`waiting ${s.ageText}`))
      .when(s.account != null, (el) => el.child(div().text_size(11).text_color(c.quiet).child(`account ${s.account}`)))
      .when(s.readOnly, (el) => el.child(chip({ text: "read-only", tone: "neutral" }))),
  );
  const itemBlocks = row.items.map((it) =>
    v_flex().gap(4)
      .child(div().text_size(12).text_color(c.ink).child(it.text))
      .child(
        h_flex().gap(8).items_center().flex_wrap()
          .child(
            it.hasRecommendation
              ? div().text_size(12).text_color(c.mint).child(`Recommendation: ${it.recommendation}`)
              : chip({ text: "no recommendation", tone: "amber" }),
          )
          .child(div().text_size(11).text_color(c.quiet).child(`open ${it.ageText}`))
          .children(it.blocks.map((id) => chip({ text: `blocks ${id}`, tone: "red" }))),
      ),
  );
  const actions = rowButtons(view, row).map(button);
  return v_flex().id(`sara-ov-row-${row.key}`).flex_none().p(10).gap(8).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft)
    .child(
      h_flex().gap(8).items_center().flex_wrap()
        .child(chip({ text: row.projectName, tone: "cobalt" }))
        .child(div().text_size(11).text_color(c.quiet).child(row.kind === "session" ? `oldest wait ${row.ageText}` : `age ${row.ageText}`))
        .children(row.tasks.map((t) => taskChip(c, t))),
    )
    .children(sessionLines)
    .children(itemBlocks)
    .when(actions.length > 0, (el) => el.child(h_flex().gap(8).flex_wrap().children(actions)));
}

export default function decisions(ctx) {
  const { c, rows, queue, accent } = ctx;
  const total = Number.isFinite(queue?.counts?.total) ? queue.counts.total : rows.length;
  const queued = capList(rows, QUEUE_CAP);
  const body = [
    ...(rows.length ? queued.shown.map((r) => queueRow(ctx, r)) : [quiet(c, "Nothing needs you.")]),
    ...(queued.hidden > 0 ? [quiet(c, `+${queued.hidden} more in the queue`)] : []),
  ];
  return sectionCard(ctx, {
    id: "decisions",
    title: "Decisions",
    // the queue is live and spans every project, so it does not borrow the selected project's HANDOFF state
    banner: { state: "live", asOfMs: null, detail: "all projects" },
    accent,
    right: total > 0 ? chip({ text: `${total} ${total === 1 ? "needs" : "need"} you`, tone: "amber" }) : null,
    children: body,
  });
}
