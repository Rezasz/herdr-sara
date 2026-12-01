// The Answer dialog (overlay role `answer`; design §6.6, D5; risk class 2). It opens from a Needs-you row with one
// action: "answer" (type an answer, or pick a quick reply), "defer" (with a reason) or "evidence" (a note). The dialog
// is its own confirmation: Review names the target (a terminal by its address, place, machine and labels, with the
// exact line that will be typed; a HANDOFF.md by its path, with the one line that changes, before and after) and
// nothing is recorded, typed or written before Confirm. Cancel only closes it.
//
// Nothing here starts from render. The HANDOFF preview read and every delivery start from click handlers. The row is
// looked up in the live queue when the dialog opens, again, with its target, when Review is pressed, and once more at
// Confirm (adapters/answer.js deliverAnswer). Each terminal's WFC session is recorded when the dialog opens; Review and
// Confirm refuse a session that changed since. Confirm delivers exactly what the confirmation named: that terminal, that
// line, that brief file.
import { div } from "gpui-kit";
import { Textarea, TextareaState, h_flex, v_flex } from "gpui-base";
import { closeOverlay, notify, openOverlay, shared } from "herdr";
import {
  QUICK_REPLIES, answerTarget, briefFor, checkOpened, deferRow, deferrable, deliverAnswer, evidenceable, goesByBrief, liveOf,
  pinSessions, plannedLine, previewHandoff, quickReplyGate, requestEvidence,
} from "../adapters/answer.js";
import { focusSession } from "../adapters/herdr.js";
import { getWorkspace } from "../adapters/workspace.js";
import { sanitizeLine } from "../core/brief.js";
import { button, chip, colors, emptyState, segmented } from "../ui/kit.js";

const TITLES = { answer: "Answer", defer: "Defer", evidence: "Request more evidence" };
const ACTION_IDS = new Set(Object.keys(TITLES));
const WAIT_TEXT = { permission: "Permission prompt", question: "Question", asked: "Reply ends in ?", blocked: "Blocked" };
const MEMO_MS = 1000;
const STORE_ONLY = "Records in Sara's store only: nothing is typed, nothing is written to HANDOFF.md.";
const list = (v) => (Array.isArray(v) ? v : []);
// Item text as the dialog shows it (compose, preview, confirmation): the cleanup a typed line gets (core/brief.js
// sanitizeLine: line breaks become spaces; control characters and the bidi embeddings, overrides and isolates go), so an
// item cannot reorder what the owner reads. Persian joiners and marks stay.
const shown = (t) => sanitizeLine(t ?? "");

// Opens the dialog for one queue row (by key) and action. Only the key travels in the props: the row, its sessions and
// items are read again from the live queue.
export function openAnswer({ rowKey, action = "answer", itemKey = null }) {
  return openOverlay({
    mod: "sara",
    props: { role: "answer", rowKey, action, itemKey },
    kind: "dialog",
    modal: true,
    width: 640,
    height: action === "answer" ? 640 : 440,
  });
}

function guard(host, what, fn) {
  try {
    fn();
  } catch (e) {
    if (host.checking()) throw e;
    notify({ title: `${what} failed`, body: String(e?.message ?? e), level: "error" });
  }
}

// ---- the Overview's buttons (roles/overview/decisions.js answerAction is this) -------------------------------------

// The Overview asks for every button of every row in one render: the full queue rows, and the sessions and bindings a
// target is judged on, are read once per render, never per button. Herdr re-renders on its own live data without a
// new workspace revision, so a job queued here drops them once this render is done; the revision and a one-second
// limit stay as a backstop. The job only clears a variable: no host call starts from it.
const rowMap = (q) => new Map(list(q?.rows).filter((r) => r && typeof r.key === "string").map((r) => [r.key, r]));
let memo = null;
function lookup(host, live) {
  if (live) return { rows: rowMap(live.queue()), sessions: live.sessions(), bindings: live.bindings() };
  const ws = getWorkspace(host);
  const now = host.now();
  if (!memo || memo.ws !== ws || memo.rev !== ws.rev || !(now >= memo.at && now - memo.at < MEMO_MS)) {
    const L = liveOf(host);
    const m = { ws, rev: ws.rev, at: now, rows: rowMap(L.queue()), sessions: L.sessions(), bindings: L.bindings() };
    memo = m;
    Promise.resolve().then(() => {
      if (memo === m) memo = null;
    });
  }
  return memo;
}

// The click handler for one of a row's actions, or null while it cannot work (its button is then drawn disabled).
// `row` is a core/overview.js decisionRows copy: the full queue row is looked up by its key. `live` is for tests.
export function actionHandler(view, row, action, live = null) {
  const host = view?.host;
  if (!host || typeof row?.key !== "string" || !action) return null;
  const at = lookup(host, live);
  const full = at.rows.get(row.key);
  if (!full) return null;
  const rowKey = row.key;
  switch (action.id) {
    case "answer":
      return answerTarget(full, { sessions: at.sessions, bindings: at.bindings }) ? () => guard(host, "Answer", () => openAnswer({ rowKey, action: "answer" })) : null;
    case "defer":
      return deferrable(full) ? () => guard(host, "Defer", () => openAnswer({ rowKey, action: "defer" })) : null;
    case "evidence":
      return evidenceable(full) ? () => guard(host, "Request more evidence", () => openAnswer({ rowKey, action: "evidence" })) : null;
    case "open": {
      const s = list(full.sessions).map((x) => x?.session).find((x) => typeof x?.address === "string" && x.address !== "");
      return s ? () => guard(host, "Open terminal", () => focusSession(host, s)) : null;
    }
    default:
      return null;
  }
}

// ---- the dialog ---------------------------------------------------------------------------------------------------

// Builds the dialog's state from the open props and the live view. Exported so a test builds what `init` builds.
export function prepare(view, props, live, _cx) {
  const s = view.s;
  const action = typeof props?.action === "string" && ACTION_IDS.has(props.action) ? props.action : "answer";
  const rows = list(live?.queue?.()?.rows);
  let row = typeof props?.rowKey === "string" ? (rows.find((r) => r?.key === props.rowKey) ?? null) : null;
  // `herdr-app check` opens no dialog: it renders this one on the check queue's first row with an owner item
  if (!row && view.host.checking()) row = rows.find((r) => list(r?.items).length > 0) ?? null;
  const items = list(row?.items).filter((x) => x?.item);
  const itemKey = items.some((x) => x.item.key === props?.itemKey) ? props.itemKey : (items[0]?.item.key ?? null);
  Object.assign(s, {
    live, action, row, itemKey, overlay: props?.overlay ?? null,
    // the WFC session of every terminal an answer could reach, as it is now: Review and Confirm refuse one that changed
    opened: row ? pinSessions(row, live) : new Map(),
    step: "compose", input: null, draft: "", quick: null, text: "", target: null, confirm: null, busy: false, result: null, error: null,
  });
  if (!row) return;
  s.input = TextareaState.new({ value: "", rows: action === "answer" ? 5 : 3 });
  s.input.on?.("change", (_e, cx2) => {
    s.draft = String(s.input.value());
    s.error = null;
    cx2?.notify?.();
  });
}

const projectName = (s) => list(s.live?.projects?.()).find((p) => p?.id === s.row?.projectId)?.name ?? s.row?.projectId ?? "No project";
const whereOf = (session) => (typeof session?.labels?.where === "string" && session.labels.where !== "" ? session.labels.where : null);
const sessionName = (session) => `${session?.address ?? "no terminal"} · ${session?.programName ?? session?.app ?? "session"}`;
const textOf = (s) => (s.quick !== null ? s.quick : String(s.input?.value?.() ?? ""));

// A refused Review leaves the dialog where it was. It drops a quick reply picked for it, so the next Review takes the
// typed text.
function fail(s, cx, message) {
  s.error = message;
  s.quick = null;
  cx?.notify?.();
}

// `brief`: briefFor's {path, line} for an answer by brief (Confirm writes that file and types that line), else null.
function sessionLines(target, text, brief) {
  const se = target.session;
  const where = whereOf(se);
  const labels = Object.entries(target.binding?.labels ?? {}).map(([k, v]) => `${k}=${v}`).join(" · ");
  const lines = [`Terminal ${se.address}${where ? ` · ${where}` : ""} · this Mac`, `Bound by Sara: ${labels} (checked again just before typing)`];
  if (se.wfc?.sessionId) lines.push(`Claude session ${se.wfc.sessionId}: nothing is typed if it changes before the send.`);
  if (brief) {
    lines.push(`More than one line or over 200 characters: Sara writes the answer to a new file, ${brief.path}, then types this one line, then Enter:`);
    lines.push(brief.line);
  } else {
    lines.push("Types this one line, then Enter:");
    lines.push(plannedLine(target.item, text));
  }
  lines.push("Your decision is recorded in Sara's store first. Cancel changes nothing.");
  return lines;
}

function handoffLines(p) {
  return [
    `File ${p.file}`,
    `Line ${p.diff.line} is the only line that changes:`,
    `− ${shown(p.diff.before)}`,
    `+ ${shown(p.diff.after)}`,
    "Sara reads the file again just before writing: if anything in it changed, nothing is written.",
    "Your decision is recorded in Sara's store first. Cancel changes nothing.",
  ];
}

function deferLines(row, reason) {
  const out = [STORE_ONLY];
  for (const x of list(row.sessions)) if (x?.waiting === "asked" && x.session) out.push(`${x.session.address ?? "The session"} leaves Needs you until it asks again.`);
  const n = list(row.items).length;
  if (n) out.push(`${n === 1 ? "The owner item stays" : "The owner items stay"} in HANDOFF.md and the queue, with your reason on record.`);
  if (reason.trim()) out.push(`Reason: ${reason.trim()}`);
  return out;
}

// Builds the confirmation. For a HANDOFF target this reads the file (from a click, never from render) and shows the
// one line the answer changes. Nothing is recorded, typed or written here.
export async function review(view, cx) {
  const s = view.s;
  const host = view.host;
  if (s.busy || !s.row || s.step !== "compose") return;
  s.error = null;
  s.result = null;
  // the row as the live queue has it now: once answered, deferred or gone, there is nothing to confirm
  const row = list(s.live?.queue?.()?.rows).find((r) => r?.key === s.row.key) ?? null;
  if (!row) return fail(s, cx, "This row has left the queue (answered, deferred or gone): nothing to confirm.");
  s.row = row;
  const text = textOf(s);
  if (s.action === "answer") {
    if (text.trim() === "") return fail(s, cx, "Type an answer, or pick a quick reply.");
    const target = answerTarget(s.row, { sessions: s.live.sessions(), bindings: s.live.bindings(), itemKey: s.itemKey });
    if (!target) return fail(s, cx, "No session and no HANDOFF.md can take this answer now.");
    if (target.kind === "handoff") {
      if (s.quick !== null) return fail(s, cx, "A quick reply is typed into a session; this answer would go to HANDOFF.md.");
      s.busy = true;
      cx?.notify?.();
      const p = await previewHandoff(host, { row: s.row, target, answer: text, live: s.live });
      s.busy = false;
      if (!p.ok) return fail(s, cx, `Cannot write this answer: ${p.reason}.`);
      s.target = { ...target, read: p.read, ms: p.ms };
      s.confirm = { title: "Write to HANDOFF.md", confirmLabel: "Write to HANDOFF.md", lines: handoffLines(p) };
    } else {
      const quick = s.quick !== null;
      if (quick) {
        const q = quickReplyGate(target.session);
        if (!q.ok) return fail(s, cx, `Not now: ${q.reason}.`);
      }
      // the Claude session this dialog saw when it opened, and no other (design §6.6)
      const pin = checkOpened(target, s.opened);
      if (!pin.ok) return fail(s, cx, `Not now: ${pin.reason}.`);
      // an answer by brief names its file now, so the confirmation shows the exact line Confirm types (design §8)
      const byBrief = !quick && goesByBrief(text);
      const brief = byBrief ? briefFor(host, s.row, target, s.live) : null;
      if (byBrief && !brief) return fail(s, cx, "No project folder to keep the brief in: nothing can be sent.");
      s.target = { ...target, wfcAtOpen: pin.wfcAtOpen, ...(brief ? { briefPath: brief.path } : {}) };
      s.confirm = { title: `Send to ${target.session.address} (this Mac)`, confirmLabel: `Send to ${target.session.address}`, lines: sessionLines(target, text, brief) };
    }
  } else if (s.action === "defer") {
    if (list(s.row.items).length && text.trim() === "") return fail(s, cx, "An owner item is deferred with a reason.");
    s.confirm = { title: "Defer", confirmLabel: "Defer", lines: deferLines(s.row, text) };
  } else {
    s.confirm = { title: "Request more evidence", confirmLabel: "Record the request", lines: [STORE_ONLY, ...(text.trim() ? [`Note: ${text.trim()}`] : [])] };
  }
  s.text = text;
  s.step = "confirm";
  cx?.notify?.();
}

function doneTitle(s) {
  if (s.action === "defer") return "Deferred";
  if (s.action === "evidence") return "Request recorded";
  return s.target?.kind === "handoff" ? "Written to HANDOFF.md" : `Sent to ${s.target?.session?.address ?? "the session"}`;
}

// The one delivery (or the store record). The dialog closes itself after a success and says why otherwise; a refused
// delivery is never tried again from here: Back, then Review, builds a fresh confirmation.
export async function confirm(view, cx) {
  const s = view.s;
  const host = view.host;
  if (s.busy || s.step !== "confirm" || s.result !== null) return;
  s.busy = true;
  cx?.notify?.();
  let r;
  try {
    if (s.action === "answer") r = await deliverAnswer(host, { row: s.row, target: s.target, answer: s.text, quick: s.quick !== null, live: s.live });
    else if (s.action === "defer") r = await deferRow(host, { row: s.row, reason: s.text, live: s.live });
    else r = await requestEvidence(host, { row: s.row, note: s.text, live: s.live });
  } catch (e) {
    r = { ok: false, reason: `not done (${e?.name ?? "Error"})` };
  }
  s.busy = false;
  s.result = r;
  if (r.ok) {
    s.step = "done";
    notify({ title: doneTitle(s), body: "Done.", level: "success" });
    if (s.overlay) closeOverlay(s.overlay);
  }
  cx?.notify?.();
}

export function back(view) {
  const s = view.s;
  if (s.busy) return;
  Object.assign(s, { step: "compose", quick: null, target: null, confirm: null, result: null, error: null });
}

export function cancel(view) {
  if (view.s.overlay) closeOverlay(view.s.overlay);
}

function renderCompose(view, c) {
  const s = view.s;
  const row = s.row;
  const items = list(row.items).filter((x) => x?.item);
  const sessions = list(row.sessions).filter((x) => x?.session);
  const answering = s.action === "answer";
  const target = answering ? answerTarget(row, { sessions: s.live.sessions(), bindings: s.live.bindings(), itemKey: s.itemKey }) : null;
  const targetLine = !answering
    ? STORE_ONLY
    : !target
      ? "No session and no HANDOFF.md can take this answer now."
      : target.kind === "session"
        ? `Send to ${target.session.address}${whereOf(target.session) ? ` · ${whereOf(target.session)}` : ""} · this Mac`
        : `Write to ${target.file}`;
  const hint = target?.kind === "session"
    ? goesByBrief(s.draft) ? "More than one line or over 200 characters: it goes by a brief file and one typed line pointing to it." : "Typed into the session as one line."
    : target?.kind === "handoff" ? "Written on the item's own line in HANDOFF.md; Review shows that line before anything is written." : null;
  const gate = target?.kind === "session" ? quickReplyGate(target.session) : null;
  const label = answering ? "Your answer" : s.action === "defer" ? (items.length ? "Reason (needed for an owner item)" : "Reason (optional)") : "What evidence (optional)";

  const about = v_flex().gap(6)
    .children(sessions.map((x) =>
      h_flex().gap(8).items_center()
        .child(div().text_size(12).font_medium().text_color(c.ink).child(sessionName(x.session)))
        .child(chip({ text: WAIT_TEXT[x.waiting] ?? String(x.waiting ?? "waiting"), tone: x.waiting === "asked" ? "amber" : "red" })),
    ))
    .children(items.map((x) =>
      v_flex().gap(2).p(8).rounded(6).bg(c.panel).border(1).border_color(answering && x.item.key === s.itemKey && items.length > 1 ? c.cobalt : c.lineSoft)
        .child(div().text_size(11).text_color(c.quiet).child(shown(x.item.date ?? "no date")))
        .child(div().text_size(12).text_color(c.ink).child(shown(x.item.text))),
    ));

  return v_flex().size_full().bg(c.card).p(16).gap(12)
    .child(div().text_size(15).font_semibold().text_color(c.ink).child(`${TITLES[s.action]} · ${projectName(s)}`))
    .child(v_flex().id("sara-answer-body").flex_1().min_h_0().gap(10).overflow_y_scrollbar()
      .child(about)
      .when(answering && items.length > 1, (el) =>
        el.child(segmented({
          id: "sara-answer-item",
          items: items.map((x, i) => ({ id: x.item.key, label: `${i + 1} · ${shown(x.item.date ?? "no date")}` })),
          active: s.itemKey,
          onPick: (id, cx2) => {
            s.itemKey = id;
            cx2?.notify?.();
          },
        })),
      )
      .child(div().text_size(12).font_medium().text_color(target || !answering ? c.ink : c.red).child(targetLine))
      .when(hint !== null, (el) => el.child(div().text_size(11).text_color(c.quiet).child(hint)))
      .when(gate !== null, (el) =>
        el.child(h_flex().gap(6).items_center().flex_wrap()
          .child(div().text_size(11).text_color(c.quiet).child("Quick reply"))
          .children(QUICK_REPLIES.map((q) =>
            button({
              id: `sara-answer-quick-${q.replace(/\s+/g, "-")}`, label: q, disabled: !gate.ok || s.busy,
              onClick: (_e, cx2) => {
                s.quick = q;
                cx2.spawn(async (cx3) => review(view, cx3)); // a click's cx is not kept across the await
              },
            }),
          ))
          .when(!gate.ok, (el2) => el2.child(div().text_size(11).text_color(c.amber).child(gate.reason)))),
      )
      .child(div().text_size(11).font_semibold().text_color(c.quiet).child(label))
      .child(Textarea.new(s.input).w_full().h(answering ? 120 : 72)))
    .child(h_flex().gap(8).items_center().justify_end()
      .when(s.error !== null, (el) => el.child(div().flex_1().text_size(12).text_color(c.red).child(s.error)))
      .when(s.busy, (el) => el.child(div().flex_1().text_size(12).text_color(c.quiet).child("Reading HANDOFF.md…")))
      .child(button({ id: "sara-answer-cancel", label: "Cancel", onClick: () => cancel(view) }))
      .child(button({
        id: "sara-answer-review", label: "Review", primary: true, disabled: s.busy || (answering && !target),
        onClick: (_e, cx2) => cx2.spawn(async (cx3) => review(view, cx3)),
      })));
}

function renderConfirm(view, c) {
  const s = view.s;
  const done = s.step === "done";
  return v_flex().size_full().bg(c.card).p(16).gap(12)
    .child(div().text_size(15).font_semibold().text_color(c.ink).child(s.confirm?.title ?? "Confirm"))
    .child(v_flex().id("sara-answer-confirm").flex_1().min_h_0().gap(6).overflow_y_scrollbar()
      .children(list(s.confirm?.lines).map((l) => div().text_size(12).text_color(c.body).child(l))))
    .when(s.result !== null && !s.result.ok, (el) => el.child(div().text_size(12).text_color(c.red).child(`Not done: ${s.result.reason}`)))
    .when(done, (el) => el.child(div().text_size(12).text_color(c.mint).child("Done.")))
    .child(h_flex().gap(8).justify_end()
      .when(!done, (el) =>
        el.child(button({
          id: "sara-answer-back", label: "Back", disabled: s.busy,
          onClick: (_e, cx2) => {
            back(view);
            cx2?.notify?.();
          },
        })),
      )
      .child(button({ id: "sara-answer-cancel", label: done ? "Close" : "Cancel", onClick: () => cancel(view) }))
      .when(!done, (el) =>
        el.child(button({
          id: "sara-answer-go", label: s.busy ? "Working…" : (s.confirm?.confirmLabel ?? "Confirm"), primary: true, disabled: s.busy || s.result !== null,
          onClick: (_e, cx2) => cx2.spawn(async (cx3) => confirm(view, cx3)), // a click's cx is not kept across the await
        })),
      ));
}

export default {
  init(view, p, cx) {
    prepare(view, p, liveOf(view.host), cx);
  },

  render(view, _cx) {
    shared("sara.rev"); // the workspace bumps it: the target and the quick-reply state follow the live sessions
    const c = colors();
    const s = view.s;
    if (!s.row) return emptyState("This row has left the queue: nothing to answer.", { on: "card" });
    return s.step === "compose" ? renderCompose(view, c) : renderConfirm(view, c);
  },
};
