// The Activity tab (design §7): a derived feed of the selected project's task state changes between HANDOFF reads, the
// decisions and handoffs Sara recorded, and its recent commits (read through SA-20 when the owner asks), newest first.
// Event types keep an observation apart from a delivery transition. Contract: `(view, cx) → Element | null`.
// Rows carry ids, times, enum words and cleaned repo text only (core/activity.js); a click on a row that names a task
// selects it, and the Inspector shows that task's evidence. Commits load on a click, with a request token: an answer
// whose token is stale is dropped, and one with no answer for 20 s (or SA-20's `Lost`) reads "Still waiting…" with Retry.
// Picking the Activity tab also starts a read (`loadCommitsIfIdle`, from the tab's click only) unless one was read or is
// out within the last 60 s. No IO in render.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { shared } from "herdr";
import { createGit } from "../../adapters/git.js";
import { getWorkspace } from "../../adapters/workspace.js";
import { decisionCounts, feedRows } from "../../core/activity.js";
import { formatTime } from "../../core/time.js";
import { button, chip, colors, emptyState, noDrag } from "../../ui/kit.js";

const SHOWN = 100;
const COMMITS_PER_REPO = 30;
const LOST_AFTER_MS = 20_000;
const FRESH_MS = 60_000; // a commit read this young is not repeated when the tab is picked again
const TONE = { transition: "cobalt", observation: "neutral", session: "neutral", decision: "amber", handoff: "mint", commit: "neutral" };
const OUTCOME_TONE = { answered: "mint", deferred: "amber", evidence: "cobalt" };
const errorName = (e) => (e && typeof e.name === "string" && e.name ? e.name : "Error");

// Reads the project's local repos' recent commits. A refusal keeps its reason code for the line; an unknown code shows as is.
function loadCommits(view, project, cx) {
  const s = view.s.act;
  const token = ++s.token;
  const had = s.commits.get(project.id);
  s.commits.set(project.id, { state: "loading", token, startedMs: view.host.now(), doneMs: null, rows: had?.rows ?? [], reason: null });
  s.git ??= createGit(view.host);
  cx.spawn(async (cx2) => {
    const rows = [];
    let reason = null;
    try {
      for (const repo of project.repos ?? []) {
        if (repo.machine) continue;
        const r = await s.git.log({ root: (repo.lastGood ?? repo.live)?.checkout ?? repo.root, machine: null }, { limit: COMMITS_PER_REPO });
        if (r.ok) rows.push(...r.commits);
        else reason = r.reason;
      }
    } catch (e) {
      reason = errorName(e);
    }
    if (s.commits.get(project.id)?.token !== token) return; // a newer read took over
    // SA-20 rejects a call that had no answer for 20 s with `Lost`: that reads as waiting, not as a failure
    const state = reason === "Lost" ? "lost" : reason !== null && rows.length === 0 ? "failed" : "ok";
    s.commits.set(project.id, { state, token, startedMs: null, doneMs: view.host.now(), rows, reason });
    cx2.notify?.();
  });
}

// The project the tab shows: the selected one, else the first (render and the tab's click use this one lookup).
const projectOf = (ws) => ws.model.projects.find((p) => p.id === shared("sara.sel")?.projectId) ?? ws.model.projects[0];

// Called from the Activity tab's click (never from init or render): reads the project's commits unless its state says
// there is nothing to gain, that is when it was read, lost or started within the last 60 s and did not fail.
export function loadCommitsIfIdle(view, cx) {
  const project = projectOf(getWorkspace(view.host));
  if (!project) return;
  view.s.act ??= { commits: new Map(), token: 0, git: null };
  const had = view.s.act.commits.get(project.id);
  const since = had ? (had.doneMs ?? had.startedMs) : null;
  if (!had || had.state === "idle" || had.state === "failed" || since === null || view.host.now() - since > FRESH_MS) loadCommits(view, project, cx);
}

function row(view, c, r, offsetMin) {
  const open = r.taskKey
    ? (_e, cx) => {
        view.host.setShared("sara.sel", { ...(shared("sara.sel") ?? {}), projectId: r.projectId, taskKey: r.taskKey });
        cx.notify?.();
      }
    : null;
  const el = h_flex().id(`sara-activity-${r.key}`).h(30).flex_none().px(10).gap(8).items_center().rounded(6).bg(c.card).border(1).border_color(c.lineSoft)
    .child(div().w(96).flex_none().text_size(11).font_family("Geist Mono").text_color(c.quiet).child(formatTime(r.ms, offsetMin, "D MMM HH:mm")))
    .child(chip({ text: r.kind === "decision" ? r.label : r.kind, tone: r.kind === "decision" ? (OUTCOME_TONE[r.outcome] ?? "neutral") : (TONE[r.kind] ?? "neutral") }))
    .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.ink).child(r.kind === "decision" ? (r.target ?? "—") : r.label))
    .when(r.kind !== "decision" && r.target !== null, (el2) => el2.child(div().flex_none().text_size(11).font_family("Geist Mono").text_color(c.body).child(r.target)))
    .when(r.delivery !== null, (el2) => el2.child(div().flex_none().text_size(11).text_color(c.quiet).child(r.delivery)))
    .child(div().flex_none().text_size(11).text_color(c.quiet).child([r.source, r.machine, r.session].filter(Boolean).join(" · ")));
  return open ? noDrag(el.cursor_pointer().hover((s) => s.bg(c.lift))).on_click(open) : el;
}

export default function activity(view) {
  const c = colors();
  const ws = getWorkspace(view.host);
  const project = projectOf(ws);
  if (!project) return emptyState("No project to show activity for");
  view.s.act ??= { commits: new Map(), token: 0, git: null };
  const commits = view.s.act.commits.get(project.id) ?? { state: "idle", rows: [], reason: null, startedMs: null };
  const offsetMin = project.tz?.offsetMin ?? 0;
  const data = ws.activityData(project.id);
  const dropped = data.dropped ?? 0;
  const rows = feedRows({ overlay: data, commits: commits.rows, projectId: project.id, knownIds: new Set(project.tasks.map((t) => t.id)) });
  const counts = decisionCounts(rows);
  const waiting = commits.state === "lost" || (commits.state === "loading" && view.host.now() - commits.startedMs >= LOST_AFTER_MS);
  const note = waiting ? "Still waiting…" : commits.state === "loading" ? "Reading commits…"
    : commits.state === "failed" ? `Commits could not be read (${commits.reason})`
    : commits.state === "ok" ? (commits.reason ? `Some commits were not read (${commits.reason})` : `${commits.rows.length} recent commits`)
    : "Commits are read when you ask";
  const load = (_e, cx) => loadCommits(view, project, cx);

  return v_flex().id("sara-activity").size_full().min_h_0().gap(8).p(16)
    .child(
      h_flex().flex_none().gap(8).items_center().flex_wrap()
        .child(div().text_size(13).font_semibold().text_color(c.ink).child(project.name))
        .child(div().text_size(11).text_color(c.quiet).child(`answered ${counts.answered} · deferred ${counts.deferred} · evidence ${counts.evidence}`))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(c.quiet).child(note))
        .when(commits.state !== "loading" || waiting, (el) =>
          el.child(button({ id: "sara-activity-commits", label: waiting || commits.state === "failed" ? "Retry" : commits.state === "ok" ? "Refresh commits" : "Load commits", onClick: load })),
        ),
    )
    .when(dropped > 0, (el) => el.child(div().flex_none().text_size(11).text_color(c.amber).child(`${dropped} change${dropped === 1 ? "" : "s"} not recorded: the store did not answer`)))
    .child(
      v_flex().id("sara-activity-list").flex_1().min_h_0().overflow_y_scrollbar().gap(4)
        .children(rows.slice(0, SHOWN).map((r) => row(view, c, r, offsetMin)))
        .when(rows.length === 0, (el) => el.child(div().text_size(12).text_color(c.quiet).child("Nothing has been observed yet: task changes appear here after the next HANDOFF read.")))
        .when(rows.length > SHOWN, (el) => el.child(div().text_size(11).text_color(c.quiet).child(`+${rows.length - SHOWN} older`))),
    );
}
