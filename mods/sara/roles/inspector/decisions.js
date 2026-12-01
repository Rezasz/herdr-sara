// The Inspector's decisions section (design §7): the Needs-you items that name the task or are blocked by it, open ones
// first, each with its date and what it blocks. Answering is SA-18's dialog; this section only lists.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { formatTime } from "../../core/time.js";
import { chip, colors } from "../../ui/kit.js";
import { sectionTitle } from "./summary.js";

const TEXT_CHARS = 200;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

// The items about this task: it is named in the text (`taskIds`) or the item blocks it. Open first, then newest.
export function linkedDecisions(project, task) {
  return (project.needs ?? [])
    .filter((n) => n.taskIds?.includes(task.id) || n.blocks?.includes(task.id))
    .sort((a, b) => Number(a.done) - Number(b.done) || String(b.date ?? "").localeCompare(String(a.date ?? "")));
}

export default function decisionsSection(view, cx, { project, task }) {
  const c = colors();
  const off = project.tz?.offsetMin ?? 0;
  const items = linkedDecisions(project, task);
  const row = (n) =>
    v_flex().gap(3).px(8).py(6).rounded(6).bg(c.panel)
      .when(!n.done, (el) => el.border(1).border_color(c.amber)) // an open item carries a mark (3:1); an answered one needs none
      .child(div().text_size(12).text_color(n.done ? c.body : c.ink).child(clip(String(n.text ?? ""), TEXT_CHARS)))
      .child(
        h_flex().gap(6).items_center().flex_wrap()
          .child(chip({ text: n.done ? "answered" : "open", tone: n.done ? "mint" : "amber" }))
          .when(Boolean(n.date), (el) => el.child(div().text_size(11).text_color(c.quiet).child(String(n.date))))
          .when(n.done && typeof n.answeredAt === "number", (el) => el.child(div().text_size(11).text_color(c.quiet).child(`answered ${formatTime(n.answeredAt, off, "D MMM HH:mm")}`)))
          .when(n.blocks?.length > 0, (el) => el.child(div().text_size(11).text_color(c.quiet).child(`blocks ${n.blocks.join(", ")}`)))
          .when(!n.done && !n.recommendation, (el) => el.child(div().text_size(11).text_color(c.quiet).child("no recommendation"))),
      );
  return v_flex().id("sara-inspector-decisions").gap(6)
    .child(sectionTitle(c, `Decisions${items.length ? ` · ${items.filter((n) => !n.done).length} open / ${items.length}` : ""}`))
    .when(items.length === 0, (el) => el.child(div().text_size(12).text_color(c.quiet).child("No decision names this task")))
    .children(items.map(row));
}
