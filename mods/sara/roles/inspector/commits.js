// The Inspector's commits section (design §7): the first and last commit whose `Task:` trailer names the selected task,
// the actual-time evidence, read from the latest 100 commits of the task's repo. The log is read by the role's timer
// (on its first tick and when the selected task changes), or when the owner presses Load commits (or Refresh, Retry):
// never from render. The Git report fills the same cache for the checkout it has open.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { shared } from "herdr";
import { getWorkspace } from "../../adapters/workspace.js";
import { SAMPLE_REPORT, SHOW, cleanText, commitsForTask } from "../../core/gitview.js";
import { colors } from "../../ui/kit.js";
import { MONO, feedStatus, feedView, quiet, watchFeed, when } from "../git/history.js";
import { sectionTitle } from "./summary.js";

function line(c, label, cm, off) {
  return h_flex().gap(8).items_start()
    .child(div().w(40).flex_none().text_size(11).text_color(c.quiet).child(label))
    .child(div().w(58).flex_none().text_size(11).font_family(MONO).text_color(c.blue).child(cm.short))
    .child(
      v_flex().flex_1().min_w_0()
        .child(div().text_size(12).text_color(c.ink).child(cleanText(cm.subject, 160)))
        .child(div().text_size(11).text_color(c.quiet).child(`${cleanText(cm.author, 40)} · ${when(cm.ms, off)}`)),
    );
}

// The repo the task's commits are read from: the one its source names, else the project's first.
const repoOf = (project, task) => project.repos.find((r) => r.id === task.source?.repoId) ?? project.repos[0] ?? null;

// The Inspector's role hook (roles/inspector.js init): load the selected task's repo, then again when the task changes.
export function startCommitsWatch(view, cx) {
  watchFeed(view, cx, () => {
    const sel = shared("sara.sel") ?? null;
    const project = getWorkspace(view.host).model.projects.find((p) => p.id === sel?.projectId) ?? null;
    const task = project?.tasks.find((t) => t.key === sel?.taskKey) ?? null;
    const repo = project && task ? repoOf(project, task) : null;
    return repo ? { key: `${project.id}|${task.key}`, repo } : null;
  });
}

export default function commitsSection(view, _cx, { project, task }) {
  const c = colors();
  const host = view.host;
  const repo = repoOf(project, task);
  const out = [sectionTitle(c, "COMMITS")];
  if (!repo) return v_flex().id("sara-inspector-commits").gap(6).children([...out, quiet(c, "No repo registered for this project")]);
  const off = project.tz?.offsetMin ?? 0;
  const checking = host.checking();
  // under `herdr-app check` a sample, and no read
  const fv = checking ? { phase: "ready", commits: SAMPLE_REPORT.log.commits, at: SAMPLE_REPORT.fetch.ms, reason: null } : feedView(view, repo, host.now());
  if (fv.phase === "ready" || fv.commits.length > 0) {
    const found = commitsForTask(fv.commits, task.id);
    if (found.count === 0) out.push(quiet(c, `No commit names ${cleanText(task.id, 30)} in the latest ${fv.commits.length} commits (limit ${SHOW.commits})`));
    else {
      if (found.first === found.last) out.push(line(c, "only", found.first, off));
      else out.push(line(c, "first", found.first, off), line(c, "last", found.last, off));
      out.push(quiet(c, `${found.count} ${found.count === 1 ? "commit names" : "commits name"} ${cleanText(task.id, 30)} in the latest ${fv.commits.length} (limit ${SHOW.commits})`));
    }
  }
  if (!checking) out.push(feedStatus(view, c, repo, fv, off));
  return v_flex().id("sara-inspector-commits").gap(6).children(out);
}
