// History (design §7): the latest 100 commits (short hash, subject, author, time, Task chips); select one → its changed
// files → one file's diff. Also what every Git report section shares (text helpers, the waiting note) and the commit
// feed the Overview and the Inspector borrow: one `log` per checkout, read by their timer when the selection changes (or
// when someone presses Load, Refresh or Retry) and by the Git report for the checkout it has open, and kept in a small
// cache that every copy of the mod in this realm shares (another copy shows a new entry at its next render).
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { shared } from "herdr";
import { createGit } from "../../adapters/git.js";
import {
  DEBOUNCE_MS, LIST_CAPS, LOST_MS, SHOW, checkoutKey, cleanText, countText, createQueries, diffView, queryState, reasonText, settle, startQuery,
  taskChips, touchQuery, wantQuery,
} from "../../core/gitview.js";
import { formatTime } from "../../core/time.js";
import { button, chip, noDrag } from "../../ui/kit.js";

export const MONO = "Geist Mono";
export const quiet = (c, text) => div().text_size(12).text_color(c.quiet).child(text);
export const when = (ms, off) => (Number.isFinite(ms) ? formatTime(ms, off, "D MMM HH:mm") : "—");
export const heading = (c, text) => div().text_size(11).font_semibold().text_color(c.quiet).child(text);

// ---- the feed ------------------------------------------------------------------------------------------------------

const FEED = new Map(); // checkout key → {ms, res: the log result}; at most FEED_MAX, the oldest dropped first
const FEED_MAX = 16;

export const resetGitFeed = () => FEED.clear();

export function feedPut(key, ms, res) {
  FEED.delete(key); // a checkout read again is the newest
  FEED.set(key, { ms, res });
  while (FEED.size > FEED_MAX) FEED.delete(FEED.keys().next().value);
}

// For one of a query's git calls: `alive(await call)` passes the answer on and marks the query as heard from, so the
// 20 s "lost" clock measures silence, not the length of a read made of many calls.
export const alive = (view, ch, token) => (answer) => {
  touchQuery(view.s.q, ch, token, view.host.now());
  return answer;
};

// The Inspector and the Overview load commits without a click: on the first timer tick, and again DEBOUNCE_MS after the
// selection (project, task) changes. `target()` → {key, repo} or null. The load starts in the timer callback, never from
// render or a promise job. Load, Refresh and Retry stay for the owner.
export function watchFeed(view, cx, target) {
  if (view.host.checking()) return;
  const w = { loaded: null, want: null, dueMs: 0 };
  cx.timer.every(DEBOUNCE_MS, (cx) => {
    const t = target();
    if (!t || t.key === w.loaded) {
      w.want = null;
      return;
    }
    const now = view.host.now();
    if (w.want !== t.key) {
      w.want = t.key;
      w.dueMs = now + (w.loaded === null ? 0 : DEBOUNCE_MS);
    }
    if (now < w.dueMs) return;
    w.loaded = t.key;
    w.want = null;
    feedLoad(view, cx, t.repo);
  });
}

// Reads the log of `repo`'s main checkout now (a click: Load, Refresh, Retry). Never from render.
export function feedLoad(view, cx, repo) {
  const s = view.s;
  const key = checkoutKey(repo, repo.root);
  const ch = `feed:${key}`;
  s.fq ??= createQueries();
  s.fgit ??= createGit(view.host);
  const token = startQuery(s.fq, ch, key, view.host.now());
  cx.spawn(async (cx) => {
    const r = await settle(s.fq, ch, token, () => s.fgit.log({ root: repo.root, machine: repo.machine ?? null }, { ref: "HEAD" }));
    if (r.stale) return;
    if (!r.lost) feedPut(key, view.host.now(), r.value ?? { ok: false, reason: r.reason, commits: [] });
    cx.notify();
  });
  // Nothing wakes a copy when a call is never answered: one timer notifies once the 20 s are over, then ends itself.
  let done = false;
  const wake = cx.timer?.every(LOST_MS + 1000, (cx) => {
    if (done) return;
    done = true;
    wake?.cancel?.();
    cx.notify();
  });
}

// phase: none (never read) | loading | lost | failed | ready; `commits` whenever a read succeeded, even while it reloads.
export function feedView(view, repo, now) {
  const key = checkoutKey(repo, repo.root);
  const entry = FEED.get(key) ?? null;
  const state = view.s.fq ? queryState(view.s.fq, `feed:${key}`, now) : "idle";
  const commits = entry?.res?.ok ? entry.res.commits : [];
  let phase = "none";
  if (state === "lost") phase = "lost";
  else if (state === "loading") phase = "loading";
  else if (entry) phase = entry.res.ok ? "ready" : "failed";
  return { phase, commits, at: entry?.ms ?? null, reason: entry?.res?.reason ?? null };
}

// The line under a borrowed commit list: what state it is in, and the button that starts or repeats the read.
export function feedStatus(view, c, repo, fv, off) {
  const act = (label) => button({ id: `sara-git-feed-${label}`, label, onClick: (_e, cx) => feedLoad(view, cx, repo) });
  const line = (text, label) => h_flex().gap(8).items_center().child(div().flex_1().min_w_0().text_size(11).text_color(c.quiet).child(text)).when(label != null, (el) => el.child(act(label)));
  switch (fv.phase) {
    case "none": return line("Commits are not loaded", "Load commits");
    case "loading": return line("Reading commits…", null);
    case "lost": return line("Still waiting…", "Retry");
    case "failed": return line(`Could not read commits: ${reasonText(fv.reason)}`, "Retry");
    default: return line(`as of ${when(fv.at, off)} · latest ${fv.commits.length} of up to ${SHOW.commits}`, "Refresh");
  }
}

// ---- the History section ------------------------------------------------------------------------------------------

function selectTask(view, project, key) {
  const sel = shared("sara.sel") ?? {};
  view.host.setShared("sara.sel", { ...sel, projectId: project.id, taskKey: key });
}

// A Task chip; it links to the task (sets sara.sel.taskKey) only when the ID is in this project's Tasks table.
export function taskChip(view, project, info) {
  if (!info.key) return chip({ text: cleanText(info.id, 24), tone: "neutral" });
  return noDrag(div().id(`sara-git-task-${info.id}`).flex_none().cursor_pointer().child(chip({ text: cleanText(info.id, 24), tone: "cobalt" })))
    .on_click((_e, cx) => {
      selectTask(view, project, info.key);
      cx.notify();
    });
}

export function selectCommit(view, cx, hash) {
  const s = view.s;
  s.commit = hash;
  s.file = null;
  s.files = null;
  s.diff = null;
  wantQuery(s.q, "files", hash, view.host.now());
  cx.notify();
}

function selectFile(view, cx, path) {
  const s = view.s;
  s.file = path;
  s.diff = null;
  wantQuery(s.q, "diff", `${s.commit}|${path}`, view.host.now());
  cx.notify();
}

// The "Still waiting…" note with Retry for a lost query on `ch`, or null.
export function waitingNote(ctx, ch) {
  const { view, c } = ctx;
  const state = queryState(view.s.q, ch, view.host.now());
  if (state === "lost") {
    return h_flex().gap(8).items_center().child(quiet(c, "Still waiting…")).child(button({ id: `sara-git-retry-${ch}`, label: "Retry", onClick: (_e, cx) => view.s.retry(view, cx, ch) }));
  }
  return state === "loading" || state === "waiting" ? quiet(c, "Reading…") : null;
}

// The lines of a diff view (core/gitview.js diffView), coloured by kind.
export function diffBlock(c, dv) {
  const tone = { add: c.mint, del: c.red, hunk: c.blue, meta: c.quiet, ctx: c.body };
  return v_flex().gap(4)
    .when(dv.note != null, (el) => el.child(chip({ text: dv.note, tone: dv.binary ? "neutral" : dv.tone })))
    .when(dv.lines.length > 0, (el) =>
      el.child(
        v_flex().p(8).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft)
          .children(dv.lines.map((l) => div().truncate().text_size(11).font_family(MONO).text_color(tone[l.kind] ?? c.body).child(l.text === "" ? " " : l.text))),
      ),
    );
}

function commitRow(ctx, cm, selected) {
  const { view, c, project, off } = ctx;
  const chips = taskChips(cm, project);
  return h_flex().id(`sara-git-row-c-${cm.short}`).flex_none().px(10).py(6).gap(10).items_center().rounded(6)
    .bg(selected ? c.lift : c.card).border(1).border_color(selected ? c.cobalt : c.lineSoft).cursor_pointer()
    .on_click((_e, cx) => selectCommit(view, cx, cm.hash))
    .child(div().w(62).flex_none().text_size(12).font_family(MONO).text_color(c.blue).child(cm.short))
    .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.ink).child(cleanText(cm.subject, 200)))
    .children(chips.slice(0, 3).map((k) => taskChip(view, project, k)))
    .when(chips.length > 3, (el) => el.child(div().text_size(11).text_color(c.quiet).child(`+${chips.length - 3}`)))
    .child(div().w(110).flex_none().truncate().text_size(11).text_color(c.quiet).child(cleanText(cm.author, 40)))
    .child(div().w(88).flex_none().text_size(11).text_color(c.quiet).child(when(cm.ms, off)));
}

function detail(ctx, cm) {
  const { view, c, project, off } = ctx;
  const s = view.s;
  if (!cm) return quiet(c, "Select a commit to see its changed files.");
  const out = [
    div().text_size(13).font_semibold().text_color(c.ink).child(cleanText(cm.subject, 300)),
    quiet(c, `${cm.short} · ${cleanText(cm.author, 60)} · ${when(cm.ms, off)}`),
    h_flex().gap(6).flex_wrap().children(taskChips(cm, project).map((k) => taskChip(view, project, k))),
  ];
  const wait = waitingNote(ctx, "files");
  if (wait) out.push(wait);
  else if (s.files?.key === cm.hash) {
    const res = s.files.res;
    if (!res.ok) out.push(quiet(c, reasonText(res.reason)));
    else {
      out.push(heading(c, `CHANGED FILES (${countText(res.files.length, res.truncated, LIST_CAPS.files)})`));
      if (res.files.length === 0) out.push(quiet(c, "No files changed (or only sensitive ones, which are not shown)."));
      for (const f of res.files.slice(0, SHOW.files)) {
        const on = s.file === f.path;
        out.push(
          h_flex().id(`sara-git-row-f-${f.path}`).flex_none().px(8).py(4).gap(8).items_center().rounded(5).bg(on ? c.lift : c.panel).cursor_pointer()
            .on_click((_e, cx) => selectFile(view, cx, f.path))
            .child(div().flex_1().min_w_0().truncate().text_size(12).font_family(MONO).text_color(c.ink).child(cleanText(f.path, 300)))
            .child(div().flex_none().text_size(11).text_color(c.quiet).child(f.binary ? "binary" : `+${f.added} -${f.deleted}`)),
        );
      }
      if (res.files.length > SHOW.files) out.push(quiet(c, `+${res.files.length - SHOW.files} more files`));
    }
  }
  if (s.file) {
    out.push(heading(c, `DIFF · ${cleanText(s.file, 120)}`));
    const dwait = waitingNote(ctx, "diff");
    if (dwait) out.push(dwait);
    else if (s.diff?.key === `${cm.hash}|${s.file}`) out.push(diffBlock(c, diffView(s.diff.res)));
  }
  return v_flex().gap(8).children(out);
}

// ctx = {view, c, project, t, d, off}
export default function history(ctx) {
  const { c, d, view } = ctx;
  if (!d.log?.ok) return quiet(c, `Could not read the history: ${reasonText(d.log?.reason)}`);
  const commits = d.log.commits;
  if (commits.length === 0) return quiet(c, "No commits yet.");
  const sel = commits.find((x) => x.hash === view.s.commit) ?? null;
  return h_flex().size_full().gap(12)
    .child(
      v_flex().id("sara-git-commits").flex_1().min_w_0().min_h_0().gap(4).overflow_y_scrollbar()
        .child(heading(c, `LATEST ${commits.length} COMMITS (limit ${SHOW.commits}${d.log.truncated === true ? ", cut" : ""})`))
        .children(commits.map((cm) => commitRow(ctx, cm, cm === sel))),
    )
    .child(v_flex().id("sara-git-detail").w(420).flex_none().min_h_0().overflow_y_scrollbar().child(detail(ctx, sel)));
}

// The answers of the two History queries, run by the role's tick.
export function runFiles(view, cx, t, token, hash) {
  const s = view.s;
  const cm = s.d?.log?.commits?.find((x) => x.hash === hash);
  const parent = cm?.parents?.[0] ?? null;
  cx.spawn(async (cx) => {
    const r = await settle(s.q, "files", token, async () => (parent ? s.git.numstat(t.gitRepo, { base: parent, to: hash, sensitive: t.project.sensitive }) : { ok: false, reason: "root", files: [], truncated: false }));
    if (r.stale) return;
    if (!r.lost) s.files = { key: hash, res: r.value ?? { ok: false, reason: r.reason, files: [], truncated: false } };
    cx.notify();
  });
}

export function runDiff(view, cx, t, token, key) {
  const s = view.s;
  const i = key.indexOf("|");
  const hash = key.slice(0, i);
  const path = key.slice(i + 1);
  const parent = s.d?.log?.commits?.find((x) => x.hash === hash)?.parents?.[0] ?? null;
  cx.spawn(async (cx) => {
    const r = await settle(s.q, "diff", token, async () => (parent ? s.git.diff(t.gitRepo, { base: parent, to: hash, path, sensitive: t.project.sensitive }) : { ok: false, reason: "root" }));
    if (r.stale) return;
    if (!r.lost) s.diff = { key, res: r.value ?? { ok: false, reason: r.reason } };
    cx.notify();
  });
}
