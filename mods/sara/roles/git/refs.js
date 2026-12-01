// Refs & worktrees (design §7): the branches with ahead/behind against their upstream ("3 not pushed", "no upstream":
// as of the last fetch, which Sara only reads), and the worktrees with their path, branch and state. A worktree whose
// branch is merged into the default branch, which is clean, unlocked and not the live source, is labelled "merged,
// removable" with its reason. A label only: no button here removes, prunes or checks out anything (Sara never does).
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { LIST_CAPS, SHOW, cleanText, countText, defaultBranchOf, mergeEvidence, pushText, reasonText, settle, shortPath, worktreeRows } from "../../core/gitview.js";
import { chip } from "../../ui/kit.js";
import { MONO, alive, heading, quiet, waitingNote, when } from "./history.js";

const TONES = { amber: "amber", mint: "mint", neutral: "neutral" };

function branchRow(ctx, ref) {
  const { c, off } = ctx;
  const push = pushText(ref);
  return h_flex().id(`sara-git-row-b-${ref.name}`).flex_none().px(10).py(6).gap(10).items_center().rounded(6).bg(c.card).border(1).border_color(c.lineSoft)
    .child(div().flex_1().min_w_0().truncate().text_size(12).font_family(MONO).text_color(c.ink).child(cleanText(ref.name, 120)))
    .when(ref.head, (el) => el.child(chip({ text: "checked out", tone: "cobalt" })))
    .child(chip({ text: push.text, tone: TONES[push.tone] ?? "neutral" }))
    .child(div().w(60).flex_none().text_size(11).font_family(MONO).text_color(c.quiet).child(ref.oid.slice(0, 7)))
    .child(div().w(88).flex_none().text_size(11).text_color(c.quiet).child(when(ref.ms, off)));
}

function worktreeRow(ctx, w, i) {
  const { c, home } = ctx;
  const v = w.verdict;
  return v_flex().id(`sara-git-row-wt-${i}`).flex_none().px(10).py(6).gap(4).rounded(6).bg(c.card).border(1).border_color(c.lineSoft)
    .child(
      h_flex().gap(8).items_center()
        .child(div().flex_1().min_w_0().truncate().text_size(12).font_family(MONO).text_color(c.ink).child(cleanText(shortPath(w.path, home), 300)))
        .when(w.primary, (el) => el.child(chip({ text: "main checkout", tone: "neutral" })))
        .when(w.live, (el) => el.child(chip({ text: "live source", tone: "cobalt" })))
        .when(w.locked, (el) => el.child(chip({ text: "locked", tone: "amber" })))
        .when(w.prunable, (el) => el.child(chip({ text: "folder missing", tone: "amber" })))
        .when(v.label != null, (el) => el.child(chip({ text: v.label, tone: v.removable ? "mint" : "neutral" }))),
    )
    .child(
      h_flex().gap(8).items_center()
        .child(div().text_size(11).text_color(c.body).child(w.detached ? "detached HEAD" : w.branch ? cleanText(w.branch, 120) : "no branch"))
        .when(w.push != null, (el) => el.child(div().text_size(11).text_color(c.quiet).child(w.push.text)))
        .when(w.head != null, (el) => el.child(div().text_size(11).font_family(MONO).text_color(c.quiet).child(w.head.slice(0, 7)))),
    )
    .when(v.reason != null, (el) => el.child(div().text_size(11).text_color(c.mint).child(v.reason)))
    .when(v.note != null, (el) => el.child(div().text_size(11).text_color(c.quiet).child(v.note)));
}

// ctx = {view, c, project, t, d, off, home}
export default function refs(ctx) {
  const { c, d, view, t, home } = ctx;
  const out = [];
  if (!d.refs?.ok) out.push(quiet(c, `Could not read the branches: ${reasonText(d.refs?.reason)}`));
  else {
    const all = d.refs.refs;
    const base = defaultBranchOf(all);
    const branches = all.filter((r) => r.kind === "branch").sort((a, b) => Number(b.head) - Number(a.head) || (b.ms ?? 0) - (a.ms ?? 0));
    const remotes = all.filter((r) => r.kind === "remote" && !r.name.endsWith("/HEAD")).length;
    const tags = all.filter((r) => r.kind === "tag").length;
    out.push(heading(c, `BRANCHES (${countText(branches.length, d.refs.truncated, LIST_CAPS.branches)})`));
    out.push(quiet(c, `Compared with ${base ? cleanText(base.name, 80) : "no main or master"}. Not-pushed counts are as of the last fetch: Sara never fetches.`));
    out.push(...branches.slice(0, SHOW.branches).map((r) => branchRow(ctx, r)));
    if (branches.length > SHOW.branches) out.push(quiet(c, `+${branches.length - SHOW.branches} more branches`));
    out.push(quiet(c, `${remotes} remote ${remotes === 1 ? "branch" : "branches"} · ${tags} ${tags === 1 ? "tag" : "tags"}`));
  }
  out.push(heading(c, "WORKTREES"));
  if (!d.worktrees?.ok) out.push(quiet(c, `Could not read the worktrees: ${reasonText(d.worktrees?.reason)}`));
  else {
    const facts = view.s.wt?.key === t.key ? view.s.wt : {};
    const rows = worktreeRows({ worktrees: d.worktrees.worktrees, refs: d.refs?.refs ?? [], facts, repo: t.repo, project: t.project, home });
    out.push(...rows.map((w, i) => worktreeRow(ctx, w, i)));
    if (d.worktrees.truncated === true) out.push(quiet(c, "The worktree list was cut: more exist than are shown."));
    if (d.worktrees.worktrees.length > SHOW.worktrees) out.push(quiet(c, `+${d.worktrees.worktrees.length - SHOW.worktrees} more worktrees`));
    const wait = waitingNote(ctx, "wt");
    if (wait) out.push(wait);
  }
  return v_flex().id("sara-git-refs").size_full().gap(6).overflow_y_scrollbar().children(out);
}

// After the repo is read: the merges in the default branch's latest 100 commits, which worktree branches are its
// ancestors, and which of those have uncommitted changes (the only ones that could be labelled removable). One call at a
// time, reads only. A label comes only from the facts of the read that is running: the last read's are dropped when it
// starts, and a read that is lost leaves no facts at all.
export function runWorktreeFacts(view, cx, t, token) {
  const s = view.s;
  const g = s.git;
  s.wt = null;
  const heard = alive(view, "wt", token);
  const d = s.d ?? {};
  const base = defaultBranchOf(d.refs?.refs ?? []);
  const rows = d.worktrees?.ok ? worktreeRows({ worktrees: d.worktrees.worktrees, refs: d.refs?.refs ?? [], repo: t.repo, project: t.project, home: t.home }) : [];
  const candidates = rows.filter((w) => w.branch && !w.primary && !w.live && !w.bare && !w.prunable && w.branch !== base?.name).slice(0, SHOW.candidates);
  cx.spawn(async (cx) => {
    const r = await settle(s.q, "wt", token, async () => {
      const merged = new Set();
      const dirty = new Map();
      let evidence = null;
      if (base) {
        const log = heard(await g.log(t.gitRepo, { ref: base.ref }));
        evidence = log.ok ? mergeEvidence(log.commits) : null;
        // no evidence of the merges, no label: skip the calls that would only feed one
        for (const w of evidence ? candidates : []) {
          const m = heard(await g.mergedInto(t.gitRepo, `refs/heads/${w.branch}`, base.ref));
          if (m.ok && m.merged) merged.add(w.branch);
        }
        for (const w of candidates.filter((x) => merged.has(x.branch) && !x.locked)) {
          const st = heard(await g.status({ root: w.path, machine: t.gitRepo.machine }));
          if (st.ok) dirty.set(w.path, st.truncated || st.entries.length > 0);
        }
      }
      return { merged, dirty, evidence };
    });
    if (r.stale) return;
    if (!r.lost) s.wt = { key: t.key, merged: r.value?.merged ?? new Set(), dirty: r.value?.dirty ?? new Map(), evidence: r.value?.evidence ?? null, done: true };
    cx.notify();
  });
}
