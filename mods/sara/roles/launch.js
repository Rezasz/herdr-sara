// The Start / Resume / Link dialog (overlay role `launch`, design §8). Start shows the folder, the account (computed as
// a per-repo `.claude/account` file picks it, warned about, never overridden), the first message and the project's live
// sessions; the brief is an editable draft with a preview. Resume names the note `continue` will follow. Link lists the
// live terminals and hands the pick to the `confirm` overlay. The dialog is itself the confirmation of a Start: it
// names the folder, the brief folder and the line that will be typed before its button is pressed.
//
// Nothing here starts from render. The account read starts directly in `init` (a host call queued from a promise job
// during init never settles, CLAUDE.md), and every other host call runs from a click handler.
import { div } from "gpui-kit";
import { Textarea, TextareaState, h_flex, v_flex } from "gpui-base";
import { closeOverlay, notify, openOverlay, shared } from "herdr";
import { focusSession } from "../adapters/herdr.js";
import { computeAccount, launchClaude } from "../adapters/launch.js";
import { briefsRoot } from "../adapters/briefs.js";
import { getWorkspace } from "../adapters/workspace.js";
import { BRIEF_CAP } from "../core/brief.js";
import { CAPS, briefDraft, capList, launchOutcome, launchView, linkCandidates, linkConfirm, relinkOffers, safeText } from "../core/launch-view.js";
import { button, chip, colors, emptyState, icon, segmented } from "../ui/kit.js";
import { onKey, openConfirm } from "./confirm.js";

const PREVIEW_LINES = 25; // design §8: the brief is "≤ ~25 lines"
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

// Opens the dialog from a click: mode "start" (a task), "resume" (the project session) or "link" (a task, or the
// project session when `taskKey` is null).
export function openLaunch({ mode, projectId, taskKey = null }) {
  return openOverlay({
    mod: "sara",
    props: { role: "launch", mode, projectId, taskKey },
    kind: "dialog",
    modal: true,
    width: 700,
    height: mode === "link" ? 560 : 720,
  });
}

// Builds the dialog's state from the open props and the model. Exported so a test builds the same state `init` does.
export function prepare(view, props, model, cx) {
  const s = view.s;
  const host = view.host;
  const projects = Array.isArray(model?.projects) ? model.projects : [];
  const checking = host.checking();
  const mode = props?.mode === "resume" || props?.mode === "link" ? props.mode : "start";
  const project = projects.find((p) => p.id === props?.projectId) ?? (checking ? projects[0] : null) ?? null;
  const tasks = project?.tasks ?? [];
  const task = props?.taskKey
    ? (tasks.find((t) => t.key === props.taskKey) ?? null)
    : checking && mode !== "resume" ? (tasks.find((t) => t.id === "UI-3") ?? tasks[0] ?? null) : null;
  Object.assign(s, {
    mode, project, task, overlay: props?.overlay ?? null,
    result: null, outcome: null, busy: false, error: null, account: null, accountDone: false, pending: null,
    tab: "edit", preview: "", len: 0, input: null, folder: null, machine: null,
  });
  if (!project || mode === "link") {
    s.accountDone = true;
    return;
  }

  const v = launchView({ project, task, sessions: [], account: null, mode });
  s.folder = v.folder;
  s.machine = v.machine;
  if (mode === "start" && task) {
    const draft = briefDraft({ project, task, folder: v.folder });
    s.len = draft.length;
    s.input = TextareaState.new({ value: draft, rows: 12 });
    s.input.on("change", (_e, cx2) => {
      s.len = s.input.value().length;
      cx2?.notify?.();
    });
  }
  // The account is read from the folder's own `.claude/account`; nothing is run under `herdr-app check`.
  // Start stays disabled until the read has settled (`accountDone`), so the account warning cannot be skipped.
  if (v.folder && !v.machine && !checking) {
    s.pending = computeAccount(host, v.folder).then(
      (a) => {
        s.account = a ?? null;
        s.accountDone = true;
      },
      () => {
        s.account = null;
        s.accountDone = true;
      },
    );
    // the re-render after the read needs a cx of its own: a task started here waits on the promise, it starts no host call
    cx?.spawn?.(async (cx2) => {
      await s.pending;
      cx2.notify?.();
    });
  } else s.accountDone = true; // nothing to read: check mode, a remote or missing folder (Start is blocked anyway)
}

// Start or Resume. Pre-checks run before anything is written; a launch that did not start (a clash on the brief name, no
// claude agent) can be pressed again, one that started never is.
export async function submit(view, cx) {
  const s = view.s;
  const host = view.host;
  if (s.busy || s.mode === "link" || !s.project) return;
  if (s.result && (s.result.launched || s.result.ok)) return;
  s.error = null;
  const v = launchView({ project: s.project, task: s.task, sessions: [], account: s.account, mode: s.mode });
  if (!v.canStart) {
    s.error = v.blocker;
    return;
  }
  let args;
  if (s.mode === "start") {
    const text = String(s.input?.value?.() ?? "");
    if (text.trim() === "") {
      s.error = "The brief is empty: write something, or Cancel.";
      return;
    }
    if (text.length > BRIEF_CAP) {
      s.error = `The brief is ${thousands(text.length)} characters; the cap is ${thousands(BRIEF_CAP)}.`;
      return;
    }
    args = { project: s.project, taskId: s.task.id, folder: v.folder, briefText: text, machine: v.machine };
  } else {
    args = { project: s.project, taskId: null, folder: v.folder, firstMessage: "continue", machine: v.machine };
  }
  s.busy = true;
  cx?.notify?.();
  let result;
  try {
    result = await launchClaude(host, args);
  } catch (e) {
    result = { ok: false, launched: false, address: null, bindingId: null, delivered: null, briefPath: null, reason: String(e?.message ?? e) };
  }
  s.busy = false;
  s.result = result;
  s.outcome = launchOutcome(result);
  // the binding is in the store now: re-read it so the dock and the Board see the new session
  if (result.bindingId) getWorkspace(host).refresh(s.project.id);
  cx?.notify?.();
}

function guard(view, what, fn) {
  try {
    fn();
  } catch (e) {
    if (view.host.checking()) throw e;
    notify({ title: `${what} failed`, body: String(e?.message ?? e), level: "error" });
  }
}

const close = (view) => view.s.overlay && closeOverlay(view.s.overlay);

function showTerminal(view, address) {
  const session = getWorkspace(view.host).sessions().find((x) => x.address === address);
  if (session) focusSession(view.host, session);
}

// Link: the pick opens the confirmation (which names the terminal and the labels) and this dialog closes.
function pickLink(view, session) {
  const ws = getWorkspace(view.host);
  openConfirm(linkConfirm({ session, project: view.s.project, task: view.s.task, bindings: ws.bindings() }));
  close(view);
}

const field = (c, label, value) =>
  h_flex().gap(10).items_start().child(div().w(92).flex_none().text_size(12).text_color(c.quiet).child(label)).child(div().flex_1().min_w_0().text_size(12).text_color(c.ink).child(value));

const warnBox = (c, text) => div().p(8).rounded(6).bg(`${c.amber}22`).border(1).border_color(`${c.amber}55`).text_size(12).text_color(c.amber).child(text);

const moreLine = (c, text) => div().text_size(11).text_color(c.quiet).child(text);

const sectionTitle = (c, text) => div().text_size(11).font_semibold().text_color(c.quiet).child(text);

function sessionRows(c, items) {
  return v_flex().gap(4).children(
    items.map((it) =>
      h_flex().gap(8).items_center().px(8).py(5).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft).text_size(12)
        .child(icon("terminal", { size: 13, color: c.quiet }))
        .child(div().flex_1().min_w_0().truncate().text_color(c.ink).child(it.text))
        .child(div().flex_none().text_size(11).text_color(c.quiet).child(it.detail)),
    ),
  );
}

function renderLink(view, c, sessions) {
  const s = view.s;
  const ws = getWorkspace(view.host);
  const target = s.task ? `${s.task.id} · ${s.task.title}` : `${s.project.name} (the project session)`;
  const bindings = ws.bindings();
  const allOffers = relinkOffers({ bindings, sessions, projectId: s.project.id, taskId: s.task?.id ?? null });
  const offers = capList(allOffers, CAPS.offers);
  const all = linkCandidates({ project: s.project, task: s.task, sessions });
  const rows = capList(all, CAPS.candidates);
  const row = (id, el, label, onClick) =>
    h_flex().gap(8).items_center().px(8).py(5).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft).child(el).child(button({ id, label, onClick }));
  return v_flex().size_full().bg(c.card).p(16).gap(12)
    .child(div().text_size(15).font_semibold().text_color(c.ink).child(`Link a session to ${target}`))
    .child(div().text_size(12).text_color(c.quiet).child("Pick a terminal. A confirmation names it and the labels Sara will add before anything is written."))
    .child(
      v_flex().id("sara-link-list").flex_1().min_h_0().gap(6).overflow_y_scrollbar()
        .when(allOffers.length > 0, (el) =>
          el.child(sectionTitle(c, "Re-link a detached binding")).children(
            offers.shown.map((o) =>
              row(`sara-relink-${o.session.address}`, div().flex_1().min_w_0().truncate().text_size(12).text_color(c.ink)
                .child(safeText(`${o.session.address} is in ${o.binding.checkout}, where ${o.binding.taskId ?? "the project session"} was bound`, 160)), "Re-link", () => guard(view, "Re-link", () => pickLink(view, o.session))),
            ),
          ).when(offers.more > 0, (e) => e.child(moreLine(c, `+${offers.more} more`))),
        )
        .child(sectionTitle(c, all.length ? "Live terminals" : "No live terminal to link"))
        .children(
          rows.shown.map((it) =>
            row(`sara-link-${it.address}`, h_flex().flex_1().min_w_0().gap(8).items_center()
              .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.ink).child(it.text))
              .child(div().flex_none().text_size(11).text_color(it.linkedTo ? c.amber : c.quiet).child(it.linkedTo ? `linked to ${it.linkedTo}` : it.detail)),
              "Link", () => guard(view, "Link", () => pickLink(view, it.session))),
          ),
        )
        .when(rows.more > 0, (el) => el.child(moreLine(c, `+${rows.more} more`))),
    )
    .child(h_flex().justify_end().child(button({ id: "sara-link-cancel", label: "Cancel", onClick: () => close(view) })));
}

function renderBrief(view, c, cx) {
  const s = view.s;
  const lines = s.preview.split("\n");
  const over = s.len > BRIEF_CAP;
  const count = `${thousands(s.len)} / ${thousands(BRIEF_CAP)} characters`;
  return v_flex().gap(6)
    .child(
      h_flex().gap(8).items_center()
        .child(sectionTitle(c, "Brief (the file Claude is told to read)"))
        .child(div().flex_1())
        .child(div().text_size(11).text_color(over ? c.red : c.quiet).child(count))
        .child(segmented({
          id: "sara-brief-tab",
          items: [{ id: "edit", label: "Edit" }, { id: "preview", label: "Preview" }],
          active: s.tab,
          onPick: (id, cx2) => {
            if (id === "preview") s.preview = String(s.input?.value?.() ?? "");
            s.tab = id;
            cx2?.notify?.();
          },
        })),
    )
    .child(
      s.tab === "preview"
        ? v_flex().id("sara-brief-preview").h(220).p(8).gap(2).rounded(6).bg(c.panel).border(1).border_color(c.line).overflow_y_scrollbar()
            .children(lines.slice(0, PREVIEW_LINES * 3).map((l) => div().text_size(12).text_color(c.body).child(l === "" ? " " : l)))
            .child(div().text_size(11).text_color(lines.length > PREVIEW_LINES ? c.amber : c.quiet).child(`${lines.length} lines (a brief is about ${PREVIEW_LINES} or fewer)`))
        : Textarea.new(s.input).w_full().h(220),
    );
}

export default {
  init(view, p, cx) {
    const host = view.host;
    prepare(view, p, getWorkspace(host).model, cx);
  },

  render(view, cx) {
    const c = colors();
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps the session list current
    const s = view.s;
    const host = view.host;
    if (!s.project) return emptyState("Select a project first", { on: "card" });
    const sessions = getWorkspace(host).sessions();
    if (s.mode === "link") return renderLink(view, c, sessions);

    const v = launchView({ project: s.project, task: s.task, sessions, account: s.account, mode: s.mode, now: host.now() });
    const resume = s.mode === "resume";
    const verb = resume ? "Resume" : "Start";
    const title = resume ? `Resume Claude · ${s.project.name}` : `Start Claude · ${s.task ? `${s.task.id} · ${s.task.title}` : "no task selected"}`;
    const done = s.result && (s.result.ok || s.result.launched);
    const briefFile = `${briefsRoot(host)}/${s.project.id}/${s.task?.id ?? "project"}-<time>.md`;

    const body = v_flex().id("sara-launch-body").flex_1().min_h_0().gap(12).overflow_y_scrollbar()
      .child(
        v_flex().gap(6)
          .child(field(c, "Folder", v.folder ?? "none"))
          .child(field(c, "Account", v.account ? `${v.account} (read from .claude/account; Sara never changes it)` : s.accountDone ? "not known" : "reading…"))
          .when(s.pending !== null && s.accountDone && !v.account, (el) => el.child(warnBox(c, "Sara could not read the account; check it before starting")))
          .when(v.accountWarning !== null, (el) => el.child(warnBox(c, v.accountWarning)))
          .child(field(c, "First message", v.firstMessage))
          .when(resume && v.resumeNote !== null, (el) => el.child(field(c, "continue", v.resumeNote)))
          .when(!resume, (el) => el.child(field(c, "Brief file", briefFile)))
          .when(v.blocker !== null, (el) => el.child(div().text_size(12).text_color(c.red).child(v.blocker))),
      )
      .when(v.liveSessions.length > 0, (el) =>
        el.child(sectionTitle(c, `Live sessions in ${s.project.name}`)).child(sessionRows(c, v.liveSessions)),
      )
      .when(!resume && s.input !== null && !done, (el) => el.child(renderBrief(view, c, cx)))
      .when(s.error !== null, (el) => el.child(div().text_size(12).text_color(c.red).child(s.error)))
      .when(s.outcome !== null, (el) =>
        el.child(
          v_flex().gap(4).p(10).rounded(6).bg(c.panel).border(1).border_color(c.line)
            .child(chip({ text: { ok: "Started", warn: "Started with a note", error: "Not started" }[s.outcome.tone] ?? "Result", tone: { ok: "mint", warn: "amber", error: "red" }[s.outcome.tone] ?? "neutral" }))
            .children(s.outcome.lines.map((l) => div().text_size(12).text_color(c.body).child(l))),
        ),
      );

    const openTarget = v.liveSessions.find((x) => x.dockable);
    const footer = h_flex().gap(8).items_center().justify_end()
      .when(s.busy, (el) => el.child(div().flex_1().text_size(12).text_color(c.quiet).child("Keep this open until it finishes (a few seconds).")))
      .child(button({ id: "sara-launch-close", label: done ? "Close" : "Cancel", disabled: s.busy, onClick: () => close(view) }))
      .when(s.outcome?.canLink === true, (el) =>
        el.child(button({ id: "sara-launch-link", label: "Link…", onClick: () => guard(view, "Link", () => { openLaunch({ mode: "link", projectId: s.project.id, taskKey: s.task?.key ?? null }); close(view); }) })),
      )
      .when(s.outcome?.canOpen === true && s.result?.address, (el) =>
        el.child(button({ id: "sara-launch-show", label: "Show terminal", primary: s.outcome.tone !== "ok", onClick: () => guard(view, "Show", () => showTerminal(view, s.result.address)) })),
      )
      .when(!done && v.primary === "open", (el) =>
        el.child(button({ id: "sara-launch-open", label: "Open terminal", primary: true, disabled: !openTarget, onClick: () => guard(view, "Open terminal", () => { showTerminal(view, openTarget.address); close(view); }) })),
      )
      .when(!done, (el) =>
        el.child(button({
          id: "sara-launch-start",
          label: s.busy ? (resume ? "Resuming…" : "Starting…") : v.primary === "open" ? `${verb} another session` : `${verb} Claude`,
          primary: v.primary !== "open",
          disabled: !v.canStart || s.busy || !s.accountDone,
          onClick: (_e, cx2) => cx2.spawn(async (cx3) => submit(view, cx3)), // a click's cx is not kept across the awaits
        })),
      );

    return v_flex().size_full().bg(c.card).p(16).gap(12).on_key_down((e, cx2) => onKey(view, e, cx2))
      .child(div().text_size(15).font_semibold().text_color(c.ink).child(title))
      .child(body)
      .child(footer);
  },
};
