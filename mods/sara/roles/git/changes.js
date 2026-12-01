// Changes (design §7): staged, unstaged and untracked files of the checkout, a base toggle (the working tree against HEAD,
// or against the default branch), one file's capped diff with binary files marked, and a disabled button for Herdr's own
// Changes panel (it belongs to Herdr's main layout; Sara's layout has none). A sensitive path is listed, dimmed and
// marked; its content is never read.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { LIST_CAPS, SHOW, changeGroups, cleanText, countText, defaultBranchOf, diffView, reasonText, settle, skippedText, wantQuery } from "../../core/gitview.js";
import { button, chip, segmented } from "../../ui/kit.js";
import { MONO, diffBlock, heading, quiet, waitingNote } from "./history.js";

const SEP = "\u0001"; // between the base and the path in a diff query's key: a ref or a path cannot hold a control character

function baseRefOf(view) {
  if (view.s.base !== "default") return "HEAD";
  return defaultBranchOf(view.s.d?.refs?.refs ?? [])?.ref ?? null;
}

function setBase(view, cx, base) {
  const s = view.s;
  s.base = base;
  s.cfile = null;
  s.cdiff = null;
  s.clist = null;
  if (base === "default") wantQuery(s.q, "clist", "default", view.host.now());
  cx.notify();
}

function pickFile(view, cx, group, path) {
  const s = view.s;
  s.cfile = { group, path };
  s.cdiff = null;
  const base = baseRefOf(view);
  if (group !== "untracked" && base) wantQuery(s.q, "cdiff", `${base}${SEP}${path}`, view.host.now());
  cx.notify();
}

function fileRow(ctx, group, f, on) {
  const { view, c } = ctx;
  const row = h_flex().id(`sara-git-row-ch-${group}-${f.path}`).flex_none().px(8).py(4).gap(8).items_center().rounded(5).bg(on ? c.lift : c.panel);
  const name = cleanText(f.path, 300);
  if (f.sensitive) {
    return row.opacity(0.55)
      .child(div().w(16).flex_none().text_size(11).font_family(MONO).text_color(c.quiet).child(f.mark))
      .child(div().flex_1().min_w_0().truncate().text_size(12).font_family(MONO).text_color(c.quiet).child(name))
      .child(div().flex_none().text_size(11).text_color(c.quiet).child("sensitive, not shown"));
  }
  return row.cursor_pointer().on_click((_e, cx) => pickFile(view, cx, group, f.path))
    .child(div().w(16).flex_none().text_size(11).font_family(MONO).text_color(c.blue).child(f.mark))
    .child(div().flex_1().min_w_0().truncate().text_size(12).font_family(MONO).text_color(c.ink).child(name))
    .when(f.origPath != null, (el) => el.child(div().flex_none().text_size(11).text_color(c.quiet).child(`from ${cleanText(f.origPath, 120)}`)));
}

function group(ctx, title, group, list) {
  const { c, view, d } = ctx;
  const on = (f) => view.s.cfile?.group === group && view.s.cfile.path === f.path;
  return v_flex().gap(4)
    .child(heading(c, `${title} (${countText(list.length, d.status?.truncated, LIST_CAPS.changes)})`))
    .children(list.slice(0, SHOW.entries).map((f) => fileRow(ctx, group, f, on(f))))
    .when(list.length > SHOW.entries, (el) => el.child(quiet(c, `+${list.length - SHOW.entries} more`)));
}

function headList(ctx) {
  const { c, d, t } = ctx;
  if (!d.status?.ok) return [quiet(c, `Could not read the status: ${reasonText(d.status?.reason)}`)];
  const g = changeGroups(d.status.entries, t.project.sensitive);
  const out = [];
  if (g.staged.length) out.push(group(ctx, "STAGED", "staged", g.staged));
  if (g.unstaged.length) out.push(group(ctx, "UNSTAGED", "unstaged", g.unstaged));
  if (g.untracked.length) out.push(group(ctx, "UNTRACKED", "untracked", g.untracked));
  if (g.conflicted.length) out.push(group(ctx, "CONFLICTED", "conflicted", g.conflicted));
  if (out.length === 0) out.push(quiet(c, "Nothing changed: the working tree matches HEAD."));
  if (d.status.truncated) out.push(quiet(c, "The list was cut at the service's cap."));
  return out;
}

function defaultList(ctx) {
  const { c, view } = ctx;
  const wait = waitingNote(ctx, "clist");
  if (wait) return [wait];
  const l = view.s.clist;
  if (!l) return [quiet(c, "Reading…")];
  if (!l.res.ok) return [quiet(c, reasonText(l.res.reason))];
  const rows = l.res.files.slice(0, SHOW.files).map((f) => {
    const on = view.s.cfile?.path === f.path;
    return h_flex().id(`sara-git-row-ch-d-${f.path}`).flex_none().px(8).py(4).gap(8).items_center().rounded(5).bg(on ? c.lift : c.panel).cursor_pointer()
      .on_click((_e, cx) => pickFile(view, cx, "default", f.path))
      .child(div().flex_1().min_w_0().truncate().text_size(12).font_family(MONO).text_color(c.ink).child(cleanText(f.path, 300)))
      .child(div().flex_none().text_size(11).text_color(c.quiet).child(f.binary ? "binary" : `+${f.added} -${f.deleted}`));
  });
  // What numstat could not count (a hard link, a name past the stat call, an unusual name) is counted by reason, never named.
  const left = skippedText(l.res.skipped);
  return [
    heading(c, `CHANGED AGAINST THE DEFAULT BRANCH (${countText(l.res.files.length, l.res.truncated, LIST_CAPS.files)})`),
    ...(left !== "" ? [quiet(c, left)] : []),
    ...(rows.length ? rows : [quiet(c, "No differences.")]),
  ];
}

function diffPane(ctx) {
  const { c, view } = ctx;
  const f = view.s.cfile;
  if (!f) return quiet(c, "Select a file to see its diff.");
  const out = [heading(c, `DIFF · ${cleanText(f.path, 120)}`)];
  if (f.group === "untracked") out.push(quiet(c, "Untracked: it is in no commit yet, so there is nothing to compare."));
  else {
    const wait = waitingNote(ctx, "cdiff");
    const base = baseRefOf(view);
    if (wait) out.push(wait);
    else if (base && view.s.cdiff?.key === `${base}${SEP}${f.path}`) out.push(diffBlock(c, diffView(view.s.cdiff.res)));
  }
  return v_flex().gap(6).children(out);
}

// ctx = {view, c, project, t, d, off, home}
export default function changes(ctx) {
  const { c, view, d } = ctx;
  const s = view.s;
  const base = defaultBranchOf(d.refs?.refs ?? []);
  const items = [{ id: "head", label: "vs HEAD" }, ...(base ? [{ id: "default", label: `vs ${cleanText(base.name, 40)}` }] : [])];
  return v_flex().size_full().gap(10)
    .child(
      h_flex().gap(10).items_center().flex_wrap()
        .child(segmented({ id: "sara-git-base", items, active: s.base === "default" && base ? "default" : "head", onPick: (id, cx) => setBase(view, cx, id) }))
        .child(button({ id: "sara-git-open-changes", label: "Open Herdr's Changes panel", disabled: true }))
        .child(div().flex_1().min_w_0().text_size(11).text_color(c.quiet).child("Herdr's Changes panel is part of Herdr's main layout; Sara's layout has none."))
        .when(d.status?.ok, (el) => el.child(chip({ text: "diff cap 200,000 bytes", tone: "neutral" }))),
    )
    .child(
      h_flex().flex_1().min_h_0().gap(12)
        .child(v_flex().id("sara-git-changes").flex_1().min_w_0().min_h_0().gap(10).overflow_y_scrollbar().children(s.base === "default" && base ? defaultList(ctx) : headList(ctx)))
        .child(v_flex().id("sara-git-diff").w(460).flex_none().min_h_0().overflow_y_scrollbar().child(diffPane(ctx))),
    );
}

export function runChangeList(view, cx, t, token) {
  const s = view.s;
  const base = defaultBranchOf(s.d?.refs?.refs ?? []);
  cx.spawn(async (cx) => {
    const r = await settle(s.q, "clist", token, async () => (base ? s.git.numstat(t.gitRepo, { base: base.ref, to: null, sensitive: t.project.sensitive }) : { ok: false, reason: "bad-ref", files: [], truncated: false }));
    if (r.stale) return;
    if (!r.lost) s.clist = { key: "default", res: r.value ?? { ok: false, reason: r.reason, files: [], truncated: false } };
    cx.notify();
  });
}

export function runChangeDiff(view, cx, t, token, key) {
  const s = view.s;
  const i = key.indexOf(SEP);
  const base = key.slice(0, i);
  const path = key.slice(i + 1);
  cx.spawn(async (cx) => {
    const r = await settle(s.q, "cdiff", token, () => s.git.diff(t.gitRepo, { base, path, sensitive: t.project.sensitive }));
    if (r.stale) return;
    if (!r.lost) s.cdiff = { key, res: r.value ?? { ok: false, reason: r.reason } };
    cx.notify();
  });
}
