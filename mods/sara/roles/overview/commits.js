// Latest commits for the Overview's Summary (design §7): the newest few of the primary repo's log. The log is read by the
// role's timer (on its first tick and when the selected project or task changes), or when the owner presses Load commits
// (or Refresh, Retry): never from render. The Git report fills the same cache for the checkout it has open.
// summary.js calls `commits(ctx)` with the Overview context ({view, c, project, source, ...}); it returns an Element.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { shared } from "herdr";
import { getWorkspace } from "../../adapters/workspace.js";
import { SAMPLE_REPORT, cleanText, taskChips } from "../../core/gitview.js";
import { primaryLive } from "../../core/tree.js";
import { chip } from "../../ui/kit.js";
import { MONO, feedStatus, feedView, heading, quiet, taskChip, watchFeed, when } from "../git/history.js";

const SHOWN = 5;

// The repo the Summary reads: the live source's, else the project's first.
const repoOf = (project) => primaryLive(project)?.repo ?? project?.repos?.[0] ?? null;

// The Overview's role hook (roles/overview.js init): load the selected project's repo, then again when the selection changes.
export function startCommitsWatch(view, cx) {
  watchFeed(view, cx, () => {
    const sel = shared("sara.sel") ?? null;
    const projects = getWorkspace(view.host).model.projects;
    const project = projects.find((p) => p.id === sel?.projectId) ?? projects[0] ?? null;
    const repo = repoOf(project);
    return repo ? { key: `${project.id}|${sel?.taskKey ?? ""}`, repo } : null;
  });
}

export default function commits(ctx) {
  const { view, c, project } = ctx;
  const repo = repoOf(project);
  if (!repo) return null;
  const host = view.host;
  const off = project.tz?.offsetMin ?? 0;
  const checking = host.checking();
  const fv = checking ? { phase: "ready", commits: SAMPLE_REPORT.log.commits, at: SAMPLE_REPORT.fetch.ms, reason: null } : feedView(view, repo, host.now());
  const rows = fv.commits.slice(0, SHOWN).map((cm) =>
    h_flex().gap(10).items_center()
      .child(div().w(62).flex_none().text_size(12).font_family(MONO).text_color(c.blue).child(cm.short))
      .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.ink).child(cleanText(cm.subject, 200)))
      .children(taskChips(cm, project).slice(0, 2).map((k) => taskChip(view, project, k)))
      .child(div().w(88).flex_none().text_size(11).text_color(c.quiet).child(when(cm.ms, off))),
  );
  return v_flex().id("sara-ov-commits").gap(6)
    .child(h_flex().gap(8).items_center().child(heading(c, "LATEST COMMITS")).when(checking, (el) => el.child(chip({ text: "sample", tone: "amber" }))))
    .children(rows.length ? rows : [quiet(c, "No commits read yet")])
    .when(!checking, (el) => el.child(feedStatus(view, c, repo, fv, off)));
}
