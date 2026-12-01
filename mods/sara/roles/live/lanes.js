// Agent lanes under a session's card on the Board (design §7, SA-23). Contract: `(view, row, cx) → Element | null`, where
// `row` is a core/board.js row; null adds nothing. Observe only: nothing here docks, sends to or stops an agent. The lanes
// come from the workspace's last read (no IO in render); `laneRow` and `waitingLine` are the Inspector's and the Gantt's too.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { getWorkspace } from "../../adapters/workspace.js";
import { rowKey } from "../../core/board.js";
import { safeText } from "../../core/launch-view.js";
import { lanesOfSession, stateText } from "../../core/lanes.js";
import { elapsedLabel } from "../../core/time.js";
import { button, chip, colors } from "../../ui/kit.js";

const SHOWN = 3; // lanes under one card, then "+N more"
const TONE = { running: "mint", silent: "amber", orphaned: "red", "handed back": "neutral" };

// One lane: its state, what it is, when it last wrote, and the last progress line. Core cleaned every string when it
// read it; the view cleans again (repo text is data, and a lane may come from anywhere).
export function laneRow(c, lane, { showTask = true } = {}) {
  const what = safeText([lane.agentType ?? "agent", lane.model, lane.effort].filter(Boolean).join(" · "), 80);
  const description = lane.description ? safeText(lane.description, 80) : "";
  const progress = lane.lastProgress ? safeText(lane.lastProgress, 160) : "";
  return v_flex().gap(2).px(8).py(6).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft)
    .child(
      // chips and the time never shrink: on a narrow card the line wraps rather than run past the edge (SA-30)
      h_flex().gap(6).items_center().min_w_0().flex_wrap()
        .child(chip({ text: stateText(lane), tone: TONE[lane.state] ?? "neutral" }))
        .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.ink).child(what))
        .when(showTask && lane.taskId !== null, (el) => el.child(chip({ text: safeText(lane.taskId, 20), tone: "cobalt" })))
        .when(lane.ageMs !== null, (el) => el.child(div().flex_none().text_size(11).text_color(c.quiet).child(`wrote ${elapsedLabel(lane.ageMs)} ago`))),
    )
    .when(description !== "", (el) => el.child(div().truncate().text_size(11).text_color(c.body).child(description)))
    .when(progress !== "", (el) =>
      el.child(
        div().truncate().text_size(11).text_color(c.quiet)
          .child(lane.progressAgeMs === null ? progress : `${progress} · ${elapsedLabel(lane.progressAgeMs)} ago`),
      ),
    );
}

// "Still waiting…" with Retry, for a lane read that has had no answer for 20 s (a reload can lose a host call).
export function waitingLine(view, c, id) {
  const ws = getWorkspace(view.host);
  return h_flex().gap(8).items_center()
    .child(div().text_size(11).text_color(c.quiet).child("Still waiting…"))
    .child(button({
      id: `sara-lanes-retry-${id}`,
      label: "Retry",
      onClick: (_e, cx) => cx.spawn(async (cx2) => {
        await ws.refreshLanes({ force: true });
        cx2.notify?.();
      }),
    }));
}

export default function boardLanes(view, row, cx) {
  const ws = getWorkspace(view.host);
  const session = ws.sessions().find((s) => rowKey(s) === row?.key);
  const sessionId = session?.wfc?.sessionId;
  if (!session?.projectId || !sessionId) return null;
  const feed = ws.lanes(session.projectId);
  const mine = lanesOfSession(feed.lanes, sessionId);
  if (mine.length === 0) return null;
  const c = colors();
  return v_flex().id(`sara-board-lanes-${row.key}`).gap(4).pl(12)
    .children(mine.slice(0, SHOWN).map((l) => laneRow(c, l)))
    .when(mine.length > SHOWN, (el) => el.child(div().text_size(11).text_color(c.quiet).child(`+${mine.length - SHOWN} more`)))
    .when(feed.waiting, (el) => el.child(waitingLine(view, c, `board-${row.key}`)));
}
