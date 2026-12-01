// Git report (design §7): the repo/checkout picker in plain text, the header facts (branch, HEAD, base, uncommitted
// counts, last fetch), and four sections: History, Refs & worktrees, Changes, PR and CI. Everything comes from the
// read-only git service (adapters/git.js); this role never runs git itself.
//
// Reads start from init, a click, or the 250 ms timer, never from render. A selection waits one tick (debounce);
// every query has a token and an answer that is not the newest query's is dropped; a query with no answer for 20 s
// shows "Still waiting…" with Retry. Under `herdr-app check` a sample renders and no host call is made.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { shared } from "herdr";
import { createGit } from "../adapters/git.js";
import { getWorkspace } from "../adapters/workspace.js";
import { expandHome } from "../core/model.js";
import {
  DEBOUNCE_MS, REFRESH_MS, SAMPLE_REPORT, SHOW, cleanText, createQueries, defaultBranchOf, finishQuery, pickerLine, queryKey, queryState, reasonText,
  repoFacts, resolvePick, settle, startQuery, takeDue, wantQuery,
} from "../core/gitview.js";
import { button, chip, colors, emptyState, segmented } from "../ui/kit.js";
import changes, { runChangeDiff, runChangeList } from "./git/changes.js";
import history, { alive, feedPut, heading, quiet, runDiff, runFiles } from "./git/history.js";
import refs, { runWorktreeFacts } from "./git/refs.js";

const TABS = [
  { id: "history", label: "History" },
  { id: "refs", label: "Refs & worktrees" },
  { id: "changes", label: "Changes" },
  { id: "pr", label: "PR and CI" },
];
const CHANNELS = ["repo", "wt", "files", "diff", "clist", "cdiff"];
const arr = (x) => (Array.isArray(x) ? x : []);
const trimSlash = (p) => (typeof p === "string" && p.length > 1 ? p.replace(/\/+$/, "") : p);

// The project, repo and checkout the report is about: the selected project (else the first), the picked repo and
// checkout (a worktree of the repo, or its own root).
function targetOf(view) {
  const host = view.host;
  const projects = getWorkspace(host).model.projects;
  const sel = shared("sara.sel") ?? null;
  const project = projects.find((p) => p.id === sel?.projectId) ?? projects[0] ?? null;
  if (!project) return null;
  const known = arr(view.s.d?.worktrees?.worktrees).map((w) => w.path);
  const pick = resolvePick(project, view.s.pick, known);
  if (!pick) return { project, repo: null };
  return {
    project,
    repo: pick.repo,
    root: pick.root,
    key: pick.key,
    gitRepo: { root: pick.root, machine: pick.repo.machine ?? null },
    off: project.tz?.offsetMin ?? 0,
    home: host.home(),
  };
}

function resetSelection(s) {
  s.commit = null;
  s.file = null;
  s.files = null;
  s.diff = null;
  s.cfile = null;
  s.cdiff = null;
  s.clist = null;
  s.wt = null;
}

// Reads the checkout: the log, the status, the worktrees, the refs and the last fetch time, one call at a time (a call
// the host loses then leaves nothing queued behind it in the service), then which worktrees are merged.
function runRepo(view, cx, t, token) {
  const s = view.s;
  const g = s.git;
  const repo = t.gitRepo;
  const heard = alive(view, "repo", token);
  cx.spawn(async (cx) => {
    const r = await settle(s.q, "repo", token, async () => {
      const log = heard(await g.log(repo, { ref: "HEAD" }));
      const status = heard(await g.status(repo));
      const worktrees = heard(await g.worktrees(repo));
      const refsRes = heard(await g.refs(repo));
      const fetch = heard(await g.lastFetchMs(repo));
      return { log, status, worktrees, refs: refsRes, fetch };
    });
    if (r.stale) return;
    if (r.lost) {
      cx.notify();
      return;
    }
    const at = view.host.now();
    if (s.d?.key !== t.key) resetSelection(s);
    s.d = r.value ? { key: t.key, at, ...r.value } : { key: t.key, at, error: r.reason };
    if (r.value?.log) feedPut(t.key, at, r.value.log);
    cx.notify();
    if (r.value) runWorktreeFacts(view, cx, t, startQuery(s.q, "wt", t.key, view.host.now()));
  });
}

const RUN = { repo: runRepo, wt: runWorktreeFacts, files: runFiles, diff: runDiff, clist: runChangeList, cdiff: runChangeDiff };

// Every 250 ms: free calls the service lost, want the checkout when it is not loaded (or is old and shown), start the
// queries whose debounce is over, and wake the view when a query turns lost.
function tick(view, cx) {
  const s = view.s;
  const host = view.host;
  if (host.checking()) return;
  const now = host.now();
  s.git.sweep();
  const t = targetOf(view);
  if (t?.repo) {
    const loaded = s.d?.key === t.key;
    if (!loaded) wantQuery(s.q, "repo", t.key, now);
    else if (host.visible() && shared("sara.sel")?.view === "git" && now - s.d.at > REFRESH_MS && queryState(s.q, "repo", now) === "idle") {
      wantQuery(s.q, "repo", t.key, now, { debounce: 0, force: true });
    }
    for (const ch of CHANNELS) {
      const due = takeDue(s.q, ch, now);
      if (!due) continue;
      if (ch === "repo" && due.key !== t.key) finishQuery(s.q, "repo", due.token);
      else RUN[ch](view, cx, t, due.token, due.key);
    }
  }
  const lost = CHANNELS.filter((ch) => queryState(s.q, ch, now) === "lost").join(",");
  if (lost !== s.lostSeen) {
    s.lostSeen = lost;
    cx.notify();
  }
}

// Retry and Refresh: the same query again, at once.
function retry(view, cx, ch) {
  const s = view.s;
  const key = queryKey(s.q, ch);
  if (key == null) return;
  wantQuery(s.q, ch, key, view.host.now(), { debounce: 0, force: true });
  tick(view, cx);
}

function refresh(view, cx, t) {
  const s = view.s;
  wantQuery(s.q, "repo", t.key, view.host.now(), { debounce: 0, force: true });
  tick(view, cx);
}

// The picker: project · repo · machine · checkout path, one line each; the repo's worktrees follow its repos.
function picker(ctx) {
  const { view, c, t, d, project, home } = ctx;
  const own = trimSlash(expandHome(t.repo.root, home));
  const choices = project.repos.map((r) => ({ repo: r, root: r.root, label: pickerLine(project, r, r.root, home) }));
  // git lists the main checkout first, by its real path: that is the registered root (however it was spelled), not another worktree
  arr(d?.worktrees?.worktrees).slice(0, SHOW.worktrees).forEach((w, i) => {
    if (i > 0 && !w.bare && trimSlash(w.path) !== own) choices.push({ repo: t.repo, root: w.path, label: `${pickerLine(project, t.repo, w.path, home)} · worktree ${w.branch ? cleanText(w.branch, 60) : "detached"}` });
  });
  const line = (ch) => {
    const on = ch.repo.id === t.repo.id && ch.root === t.root;
    return h_flex().id(`sara-git-pick-${choices.indexOf(ch)}`).flex_none().px(8).py(3).rounded(5).bg(on ? c.lift : c.stage).cursor_pointer()
      .on_click((_e, cx) => {
        view.s.pick = { repoId: ch.repo.id, root: ch.root };
        cx.notify();
      })
      .child(div().truncate().text_size(12).text_color(on ? c.ink : c.body).child(ch.label));
  };
  if (choices.length === 1) return div().truncate().text_size(12).text_color(c.body).child(choices[0].label);
  return v_flex().gap(2).children(choices.slice(0, 8).map(line)).when(choices.length > 8, (el) => el.child(quiet(c, `+${choices.length - 8} more checkouts`)));
}

function facts(ctx) {
  const { c, d, t, project } = ctx;
  const base = defaultBranchOf(d.refs?.refs ?? []);
  return h_flex().gap(18).flex_wrap().children(
    repoFacts(d, { offsetMin: t.off, globs: project.sensitive, base: base?.name ?? null }).map((f) =>
      h_flex().gap(6).items_center()
        .child(div().text_size(11).text_color(c.quiet).child(f.label))
        .child(div().text_size(12).font_family("Geist Mono").text_color(c.ink).child(f.value)),
    ),
  );
}

function pr(ctx) {
  const { c } = ctx;
  return v_flex().gap(8)
    .child(heading(c, "PR AND CI"))
    .child(h_flex().child(chip({ text: "No source configured", tone: "neutral" })))
    .child(quiet(c, "Pull requests and CI runs need a source, and none is configured for this project, so Sara shows none."));
}

const SECTIONS = { history, refs, changes, pr };

export default {
  init(view, _props, cx) {
    const s = view.s;
    s.tab = "history";
    s.pick = null;
    s.q = createQueries();
    s.d = null;
    s.base = "head";
    s.lostSeen = "";
    s.tick = tick;
    s.retry = retry;
    resetSelection(s);
    if (view.host.checking()) return;
    s.git = createGit(view.host);
    cx.timer.every(DEBOUNCE_MS, (cx) => tick(view, cx));
    // The first read starts here, inside init: a host call queued from a promise job can be lost after a layout switch.
    const t = targetOf(view);
    if (t?.repo) {
      const now = view.host.now();
      wantQuery(s.q, "repo", t.key, now, { debounce: 0 });
      const due = takeDue(s.q, "repo", now);
      if (due) runRepo(view, cx, t, due.token);
    }
  },

  render(view, cx) {
    const c = colors();
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps this copy current
    const s = view.s;
    const host = view.host;
    const t = targetOf(view);
    if (!t) return emptyState("Loading projects…");
    if (!t.repo) return emptyState("This project has no repo registered");
    const checking = host.checking();
    const d = checking ? SAMPLE_REPORT : s.d?.key === t.key ? s.d : null;
    const state = checking ? "idle" : queryState(s.q, "repo", host.now());
    const ctx = { view, c, project: t.project, t, d, off: t.off, home: t.home };

    const status = (() => {
      if (state === "lost") return h_flex().gap(8).items_center().child(quiet(c, "Still waiting…")).child(button({ id: "sara-git-retry-repo", label: "Retry", onClick: (_e, cx) => retry(view, cx, "repo") }));
      if (state === "loading" || state === "waiting") return quiet(c, "Reading…");
      return null;
    })();
    const head = h_flex().h(44).flex_none().px(16).gap(12).items_center().border_b(1).border_color(c.lineSoft)
      .child(div().text_size(15).font_semibold().text_color(c.ink).child("Git report"))
      .when(checking, (el) => el.child(chip({ text: "sample · no git call made", tone: "amber" })))
      .child(div().flex_1())
      .when(status != null, (el) => el.child(status))
      .child(button({ id: "sara-git-refresh", label: "Refresh", onClick: (_e, cx) => refresh(view, cx, t) }));

    let body;
    if (!d) body = quiet(c, state === "lost" ? "Still waiting…" : "Reading the repo…");
    else if (d.error) {
      body = h_flex().gap(8).items_center()
        .child(quiet(c, `Could not read this checkout: ${reasonText(d.error)}`))
        .child(button({ id: "sara-git-retry-load", label: "Retry", onClick: (_e, cx) => refresh(view, cx, t) }));
    } else body = (SECTIONS[s.tab] ?? history)(ctx);

    return v_flex().id("sara-git").size_full().bg(c.stage)
      .child(head)
      .child(
        v_flex().flex_none().px(16).py(10).gap(8).border_b(1).border_color(c.lineSoft)
          .child(picker(ctx))
          .when(d != null && !d.error, (el) => el.child(facts(ctx))),
      )
      .child(
        h_flex().flex_none().px(16).py(8)
          .child(segmented({ id: "sara-git-tabs", items: TABS, active: TABS.some((x) => x.id === s.tab) ? s.tab : "history", onPick: (id, cx) => {
            s.tab = id;
            cx.notify();
          } })),
      )
      .child(div().flex_1().min_h_0().px(16).pb(12).child(body));
  },
};
