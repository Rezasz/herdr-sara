// The Inspector's facts about the selected task (design §7): state, start, finish, elapsed wall-clock time, planned dates
// and earliest start, the source of the row and when it was read, the group. Times are shown in the project's fixed
// offset. Also holds the two row helpers the other Inspector sections share.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { DELIVERY_TEXT } from "../../core/tree.js";
import { isDateMs } from "../../core/schedule-form.js";
import { elapsedLabel, formatTime, offsetLabel } from "../../core/time.js";
import { chip, colors } from "../../ui/kit.js";

export const sectionTitle = (c, text) => div().text_size(11).font_semibold().text_color(c.quiet).child(text);

export const fact = (c, label, value, { tone = null } = {}) =>
  h_flex().gap(10).items_start()
    .child(div().w(84).flex_none().text_size(12).text_color(c.quiet).child(label))
    .child(div().flex_1().min_w_0().text_size(12).text_color(tone ? c[tone] : c.ink).child(value));

// A time that is not a date (a hand-edited 1e20, NaN) reads as none.
const at = (ms, offsetMin) => (isDateMs(ms) ? formatTime(ms, offsetMin, "D MMM YYYY HH:mm") : "—");

// A title is the owner's text, of any length: headings show at most this much of it, then "…".
export const TITLE_CHARS = 120;
export const clipTitle = (title) => {
  const t = String(title ?? "");
  return t.length > TITLE_CHARS ? `${t.slice(0, TITLE_CHARS)}…` : t;
};
const basename = (p) => String(p ?? "").split("/").pop();

// The task's planned dates ({start, finish} from the model, or null) as one line.
function plannedText(planned, offsetMin) {
  if (!planned || (planned.start == null && planned.finish == null)) return "—";
  return `${at(planned.start, offsetMin)} → ${at(planned.finish, offsetMin)}`;
}

// Elapsed wall-clock time: start to finish, or start to now while the task runs. Nothing without a start, or when the
// finish is before it.
export function elapsedText(task, now) {
  if (typeof task.started !== "number") return "—";
  const running = task.delivery === "in_progress" || task.delivery === "in_review";
  const end = typeof task.finished === "number" ? task.finished : running ? now : null;
  if (end === null || end < task.started) return "—";
  return `${elapsedLabel(end - task.started)}${typeof task.finished === "number" ? "" : " so far"}`;
}

export default function summarySection(view, cx, { project, task }) {
  const c = colors();
  const off = project.tz?.offsetMin ?? 0;
  const now = view.host.now();
  const repo = project.repos.find((r) => r.id === task.source?.repoId) ?? null;
  const shown = repo?.lastGood ?? repo?.live; // an offline or failed repo shows the HANDOFF it last read
  const readMs = shown?.updatedMs ?? shown?.mtimeMs ?? project.source?.asOfMs ?? null;
  const group = project.groups.find((g) => g.id === task.group) ?? null;
  const status = DELIVERY_TEXT[task.delivery] ?? task.delivery;
  const where = task.source?.file ? `${repo?.label ?? task.source.repoId ?? "repo"} · ${basename(task.source.file)}${task.source.line ? `:${task.source.line}` : ""}` : "—";
  return v_flex().id("sara-inspector-summary").gap(6)
    .child(
      h_flex().gap(6).items_center().flex_wrap()
        .child(chip({ text: status, tone: { complete: "mint", blocked: "red", in_review: "cobalt", in_progress: "cobalt", ready: "amber" }[task.delivery] ?? "neutral" }))
        .when(Boolean(task.status), (el) => el.child(div().text_size(11).text_color(c.quiet).child(`status "${task.status}"`)))
        .when(Boolean(task.risk), (el) => el.child(chip({ text: `${task.risk} risk`, tone: task.risk === "security" ? "red" : "neutral" }))),
    )
    .child(fact(c, "Started", at(task.started, off)))
    .child(fact(c, "Finished", typeof task.finished === "number" ? at(task.finished, off) : typeof task.started === "number" && task.delivery === "in_progress" ? "running" : "—"))
    .child(fact(c, "Elapsed", elapsedText(task, now)))
    .child(fact(c, "Earliest start", typeof task.earliestStart === "number" ? `${at(task.earliestStart, off)} or later` : "—"))
    .child(fact(c, "Planned", plannedText(task.planned, off)))
    .child(fact(c, "Source", `${where}${readMs !== null ? ` · read ${at(readMs, off)}` : ""}`))
    .child(fact(c, "Group", group ? `${group.name}${group.code && group.name !== group.code ? ` (${group.code})` : ""}` : "—"))
    .child(div().text_size(11).text_color(c.quiet).child(`${offsetLabel(off)} · fixed offset, no DST`))
    .children((task.conflicts ?? []).map((t) => div().text_size(11).text_color(c.amber).child(t)));
}
