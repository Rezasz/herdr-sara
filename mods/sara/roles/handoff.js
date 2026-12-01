// The Prepare handoff dialog (overlay role `handoff`; design §7 Files and Inspector, §8; D13 risk class 2). It opens
// from the Files view with the lines the owner selected (roles/files/handoff.js), or from the Inspector for the
// selected task with no lines. It shows the brief exactly as it would be written or copied (core/handoff-draft.js):
// SA-10's header for the task, one line on how it reaches Claude, and each excerpt quoted as data. Sensitive paths are
// named as not included and nothing of them is read. The count stands beside the 8,000-character bound, and past it
// nothing can be reviewed.
//
// Two ways out, each through a confirmation that names it; nothing is recorded, written, typed or copied before
// Confirm, and Cancel only closes the dialog.
// - Send: the task's session, else the project's (SA-18's answerTarget order), on this Mac, through SA-10's send gate.
//   Each terminal's Claude session is pinned when the dialog opens (SA-18's pinSessions); Review refuses a session that
//   changed since (checkOpened) and names the brief's path and the one line that will be typed. Confirm checks the
//   session again, records the handoff, writes the brief create-only at exactly that path (writeBriefAt), checks Sara's
//   view and the terminal's own record once more (sendToSession) and types exactly that line (`hc send`, never --force).
// - Copy brief: always offered; the only way for a remote session, or when no session passes the gate. Confirm records
//   the handoff, then copies exactly the brief the confirmation showed (ops.js `copy`).
// The store keeps the target, the brief's path, and the paths, lines and versions of the excerpts, never their text. A
// store write that fails stops the delivery. Nothing here starts from render: deliveries start from Confirm's click.
// Under `herdr-app check` the dialog renders a sample and delivers nothing.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, notify, openOverlay, shared } from "herdr";
import { bindingFor, checkOpened, liveOf, pinSessions } from "../adapters/answer.js";
import { briefsRoot, writeBriefAt } from "../adapters/briefs.js";
import { performOp } from "../adapters/ops.js";
import { sendGate, sendToSession } from "../adapters/send.js";
import { BRIEF_CAP, briefFileName, pointerLine } from "../core/brief.js";
import { cleanName, groupDigits } from "../core/filetree.js";
import { draftHandoff } from "../core/handoff-draft.js";
import { parseTaskId } from "../core/ids.js";
import { expandHome } from "../core/model.js";
import { PROJECT_ID, recordHandoff } from "../core/store-schema.js";
import { button, colors, emptyState, segmented } from "../ui/kit.js";

const STORE_LINE = "The handoff is recorded in Sara's store first: its target, the brief's path, and the paths and lines it quotes, never their text. Cancel changes nothing.";
const COPY_LINES = [
  "Copies the brief below to this Mac's clipboard. Nothing is typed into a session and no brief file is written.",
  "Paste it into the session yourself.",
  STORE_LINE,
];
const NO_LINES = "No lines selected. Lines are added from Files: select lines in a file there, then press Prepare handoff.";
// `herdr-app check` opens no dialog: it renders this one for the check model's UI-3 with a sample excerpt and a sensitive
// path, and reads nothing.
const SAMPLE_EXCERPTS = [
  { path: "src/main.js", from: 2, to: 4, first: 2, text: "export function main() {\n  return 1;\n}", version: { kind: "working" } },
  { path: ".env", from: 1, to: 1, first: 1, text: "", version: { kind: "working" } },
];

const list = (v) => (Array.isArray(v) ? v : []);
const refuse = (reason) => ({ ok: false, reason });
const errorName = (e) => (e && typeof e.name === "string" && e.name ? e.name : "Error");
const validProject = (id) => typeof id === "string" && PROJECT_ID.test(id);

function newId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const hex = (n) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;
}

// Opens the dialog. `excerpts`: the lines the Files view hands on, only the selected ones; `repo`: the checkout they
// were read in ({root, machine}). The Inspector passes neither.
export function openHandoff({ projectId, taskKey = null, excerpts = [], repo = null }) {
  return openOverlay({
    mod: "sara",
    props: { role: "handoff", projectId, taskKey, excerpts, repo },
    kind: "dialog",
    modal: true,
    width: 720,
    height: 680,
  });
}

// ---- where Send goes -----------------------------------------------------------------------------------------------

// A session on this Mac that the send gate lets a handoff reach, judged on what Sara sees now → its binding, or null.
// The binding must be this project's: Sara's join of a session to a task does not decide that on its own.
function sendableBinding(session, bindings, projectId) {
  if (!session || session.machine != null) return null;
  const binding = bindingFor(session, bindings);
  if (!binding || binding.projectId !== projectId) return null;
  const wfc = session.wfc ?? null;
  return sendGate({ session, binding, wfcAtOpen: wfc, wfcNow: wfc }).ok ? binding : null;
}

const taskSessions = (all, taskKey) => (typeof taskKey === "string" ? all.filter((s) => s.role === "task" && s.taskKey === taskKey) : []);
const projectSessions = (all, projectId) => all.filter((s) => s.role === "project" && s.projectId === projectId);

// The task's session, else the project's: SA-18's answerTarget order (design §6.6, §8).
// → {kind: "session", session, binding} | null (Copy brief only)
export function handoffTarget({ projectId, taskKey = null, sessions = [], bindings = [] } = {}) {
  if (!validProject(projectId)) return null;
  const all = list(sessions).filter(Boolean);
  for (const session of [...taskSessions(all, taskKey), ...projectSessions(all, projectId)]) {
    const binding = sendableBinding(session, bindings, projectId);
    if (binding) return { kind: "session", session, binding };
  }
  return null;
}

// Why Send is not offered: the first session that could have taken the handoff, and what keeps it from it.
function sendNote(s) {
  const all = list(s.live.sessions()).filter(Boolean);
  const first = [...taskSessions(all, s.taskKey), ...projectSessions(all, s.projectId)][0];
  if (!first) return "No session is bound to this task or project: Copy brief.";
  const at = cleanName(first.address ?? "The session");
  if (first.machine != null) return `${at} runs on ${cleanName(first.machine)}: Sara types into sessions on this Mac only. Copy brief.`;
  const binding = bindingFor(first, s.live.bindings());
  if (!binding || binding.projectId !== s.projectId) return `${at} is not bound to this project by Sara: Copy brief.`;
  const gate = sendGate({ session: first, binding, wfcAtOpen: first.wfc ?? null, wfcNow: first.wfc ?? null });
  return gate.ok ? null : `${at}: ${gate.reason}. Copy brief.`;
}

// ---- the brief ----------------------------------------------------------------------------------------------------

const projectOf = (s) => list(s.live?.projects?.()).find((p) => p?.id === s.projectId) ?? null;
const taskOf = (s, project) => (s.taskKey ? (list(project?.tasks).find((t) => t?.key === s.taskKey) ?? null) : null);

// The folder the lines were read in, for the brief's header: a local checkout's absolute path, a remote one's as written
// with its machine.
function checkoutOf(host, repo) {
  if (!repo || typeof repo.root !== "string" || repo.root === "") return null;
  return repo.machine ? `${repo.root} on ${repo.machine}` : expandHome(repo.root, host.home());
}

// The brief for one way out, from the live project and task and the dialog's excerpts. No IO.
function draftFor(s, target) {
  const none = (reason) => ({ ok: false, reason, text: null, length: null, excluded: [], excerpts: [] });
  const project = projectOf(s);
  if (!project) return none("this project is no longer in Sara's registry");
  const task = taskOf(s, project);
  if (s.taskKey && !task) return none("this task is no longer in the project");
  return draftHandoff({ task, project, excerpts: s.excerpts, target, checkout: s.checkout });
}

// The brief Send writes, named when Review is pressed so the confirmation shows the exact line Confirm types (design
// §8): the task's id, else "project", and this moment in the project's offset. No IO.
// → {path, line, taskId, offsetMin} | null
function briefPathFor(host, s) {
  const project = projectOf(s);
  if (!validProject(s.projectId) || !project) return null;
  const task = taskOf(s, project);
  const taskId = task && parseTaskId(task.id) ? task.id : "project";
  const offsetMin = Number.isFinite(project.tz?.offsetMin) ? project.tz.offsetMin : 0;
  const root = briefsRoot(host);
  try {
    const path = `${root}/${s.projectId}/${briefFileName(taskId, host.now(), offsetMin)}`;
    return { path, line: pointerLine(path, root), taskId, offsetMin };
  } catch {
    return null;
  }
}

// ---- the dialog ---------------------------------------------------------------------------------------------------

// Builds the dialog's state from the open props and the live view. Exported so a test builds what `init` builds.
export function prepare(view, props, live, _cx) {
  const s = view.s;
  const host = view.host;
  let p = props ?? {};
  if (host.checking() && typeof p.projectId !== "string") {
    const project = list(live?.projects?.()).find((x) => x?.id === "harbor") ?? list(live?.projects?.())[0] ?? null;
    const repo = list(project?.repos)[0] ?? null;
    p = { projectId: project?.id ?? null, taskKey: "harbor:UI-3", excerpts: SAMPLE_EXCERPTS, repo: repo ? { root: repo.root, machine: repo.machine ?? null } : null };
  }
  Object.assign(s, {
    live,
    projectId: typeof p.projectId === "string" ? p.projectId : null,
    taskKey: typeof p.taskKey === "string" ? p.taskKey : null,
    excerpts: list(p.excerpts),
    checkout: checkoutOf(host, p.repo),
    overlay: props?.overlay ?? null,
    // the Claude session of every terminal a handoff could reach, as it is now: Review and Confirm refuse one that changed
    opened: pinSessions(null, live),
    way: "copy", step: "compose", reviewed: null, confirm: null, busy: false, result: null, error: null,
  });
  if (handoffTarget({ projectId: s.projectId, taskKey: s.taskKey, sessions: live?.sessions?.(), bindings: live?.bindings?.() })) s.way = "send";
}

function fail(s, cx, message) {
  s.error = message;
  cx?.notify?.();
}

function sessionLines(target, brief) {
  const se = target.session;
  const where = typeof se.labels?.where === "string" && se.labels.where !== "" ? cleanName(se.labels.where) : null;
  const labels = Object.entries(target.binding?.labels ?? {}).map(([k, v]) => `${cleanName(k)}=${cleanName(v)}`).join(" · ");
  const lines = [`Terminal ${cleanName(se.address)}${where ? ` · ${where}` : ""} · this Mac`, `Bound by Sara: ${labels} (checked again just before typing)`];
  if (se.wfc?.sessionId) lines.push(`Claude session ${cleanName(se.wfc.sessionId)}: nothing is typed if it changes before the send.`);
  lines.push("Sara writes the brief below to a new file, never over an existing one:", brief.path, "then types this one line, then Enter:", brief.line, STORE_LINE);
  return lines;
}

// Builds the confirmation for the way picked. No IO. Send names the terminal, the brief's exact path and the one line
// that will be typed; Copy brief names the clipboard. Both show the brief exactly as Confirm delivers it.
export function review(view, cx) {
  const s = view.s;
  const host = view.host;
  if (s.busy || s.step !== "compose") return;
  s.error = null;
  s.result = null;
  if (s.way === "send") {
    const target = handoffTarget({ projectId: s.projectId, taskKey: s.taskKey, sessions: s.live.sessions(), bindings: s.live.bindings() });
    if (!target) return fail(s, cx, "No session on this Mac can take a handoff now: use Copy brief.");
    // the Claude session this dialog saw when it opened, and no other (design §6.6)
    const pin = checkOpened(target, s.opened);
    if (!pin.ok) return fail(s, cx, `Not now: ${pin.reason.replace(/answer again$/, "prepare the handoff again")}.`);
    const draft = draftFor(s, { kind: "session", address: target.session.address });
    if (!draft.ok) return fail(s, cx, `Nothing can be sent: ${draft.reason}.`);
    const brief = briefPathFor(host, s);
    if (!brief) return fail(s, cx, "No brief can be named in this project's folder: nothing can be sent.");
    s.reviewed = {
      way: "send", projectId: s.projectId, taskKey: s.taskKey, address: target.session.address, bindingId: target.binding.id,
      wfcAtOpen: pin.wfcAtOpen, briefPath: brief.path, briefTask: brief.taskId, offsetMin: brief.offsetMin, text: draft.text,
      excerpts: draft.excerpts, excluded: draft.excluded,
    };
    const at = cleanName(target.session.address);
    s.confirm = { title: `Send to ${at} (this Mac)`, confirmLabel: `Send to ${at}`, lines: sessionLines(target, brief), text: draft.text };
  } else {
    const draft = draftFor(s, { kind: "copy" });
    if (!draft.ok) return fail(s, cx, `Nothing can be copied: ${draft.reason}.`);
    s.reviewed = { way: "copy", projectId: s.projectId, taskKey: s.taskKey, text: draft.text, excerpts: draft.excerpts, excluded: draft.excluded };
    s.confirm = { title: "Copy brief", confirmLabel: "Copy brief", lines: COPY_LINES, text: draft.text };
  }
  s.step = "confirm";
  cx?.notify?.();
}

// ---- the deliveries -----------------------------------------------------------------------------------------------

const findSession = (L, address) => list(L.sessions()).find((x) => x && x.address === address && (x.machine ?? null) === null) ?? null;

// The handoff as the store keeps it: the target, the brief's path, and the excerpts' paths, lines and versions.
function recordOf(host, r, via, target, brief) {
  return {
    id: newId(), ms: host.now(), author: "owner", projectId: r.projectId, taskKey: r.taskKey ?? null, via, target, brief,
    excerpts: r.excerpts, excluded: r.excluded, length: r.text.length, delivery: "pending",
  };
}

// The outcome into the store; when that write fails the delivery stands and the failure is logged by its name.
async function settle(host, L, rec, out, done) {
  const outcome = { ...rec, delivery: out.ok ? done : "refused", reason: out.ok ? null : out.reason, deliveredMs: host.now() };
  try {
    await L.store.update(rec.projectId, (ov) => recordHandoff(ov, outcome));
  } catch (e) {
    console.warn(`handoff: the delivery was not recorded: ${errorName(e)}`);
  }
}

async function toSession(host, r, binding, L) {
  // create-only, at exactly the path the confirmation showed: if a file is there nothing is typed, and no other name is
  // picked after the owner confirmed this one
  let written;
  try {
    written = await writeBriefAt(host, { projectId: r.projectId, path: r.briefPath, text: r.text });
  } catch (e) {
    return refuse(`the brief ${r.briefPath} could not be created (${errorName(e)}): nothing was sent (review it again)`);
  }
  // Sara's view of the session once more, right before typing: the dialog's open-time record is checked against it
  const latest = findSession(L, r.address);
  if (!latest) return refuse("the session is gone: nothing was sent");
  return sendToSession(host, { session: latest, binding, wfcAtOpen: r.wfcAtOpen, wfcNow: latest.wfc ?? null, text: written.line });
}

async function deliverSend(host, r, L) {
  if (host.checking()) return refuse("herdr-app check: nothing is sent");
  if (!validProject(r.projectId)) return refuse("no project to record the handoff in: nothing was sent");
  // what Sara sees now, before anything is recorded (no IO)
  const current = findSession(L, r.address);
  if (!current) return refuse("the session is gone: nothing was sent");
  const binding = list(L.bindings()).find((b) => b && b.id === r.bindingId) ?? null;
  if (!binding) return refuse("not bound: link the session first");
  const gate = sendGate({ session: current, binding, wfcAtOpen: r.wfcAtOpen, wfcNow: current.wfc ?? null });
  if (!gate.ok) return gate;

  // The store comes first: without the handoff on record nothing is written or typed.
  const rec = recordOf(host, r, "session", { address: r.address, bindingId: binding.id, sessionId: r.wfcAtOpen?.sessionId ?? null }, r.briefPath);
  try {
    await L.store.update(r.projectId, (ov) => recordHandoff(ov, rec));
  } catch (e) {
    return refuse(`the handoff could not be recorded in Sara's store (${errorName(e)}): nothing was written or sent`);
  }
  let out;
  try {
    out = await toSession(host, r, binding, L);
  } catch (e) {
    out = refuse(`not sent (${errorName(e)})`);
  }
  await settle(host, L, rec, out, "sent");
  return out;
}

async function deliverCopy(host, r, L) {
  if (host.checking()) return refuse("herdr-app check: nothing is copied");
  if (!validProject(r.projectId)) return refuse("no project to record the handoff in: nothing was copied");
  const rec = recordOf(host, r, "copy", { kind: "clipboard" }, null);
  try {
    await L.store.update(r.projectId, (ov) => recordHandoff(ov, rec));
  } catch (e) {
    return refuse(`the handoff could not be recorded in Sara's store (${errorName(e)}): nothing was copied`);
  }
  let out;
  try {
    out = await performOp(host, { type: "copy", text: r.text });
  } catch (e) {
    out = refuse(`not copied (${errorName(e)})`);
  }
  await settle(host, L, rec, out, "copied");
  return out.ok ? { ok: true } : refuse(out.reason ?? "not copied");
}

// The one delivery. The dialog closes itself after a success and says why otherwise; a refused delivery is never tried
// again from here: Back, then Review, builds a fresh confirmation.
export async function confirm(view, cx) {
  const s = view.s;
  const host = view.host;
  if (s.busy || s.step !== "confirm" || s.result !== null || !s.reviewed) return;
  s.busy = true;
  cx?.notify?.();
  let r;
  try {
    r = s.reviewed.way === "send" ? await deliverSend(host, s.reviewed, s.live) : await deliverCopy(host, s.reviewed, s.live);
  } catch (e) {
    r = refuse(`not done (${errorName(e)})`);
  }
  s.busy = false;
  s.result = r;
  if (r.ok) {
    s.step = "done";
    notify({ title: s.reviewed.way === "send" ? `Handoff sent to ${cleanName(s.reviewed.address)}` : "Brief copied", body: "Done.", level: "success" });
    if (s.overlay) closeOverlay(s.overlay);
  }
  cx?.notify?.();
}

export function back(view) {
  const s = view.s;
  if (s.busy) return;
  Object.assign(s, { step: "compose", reviewed: null, confirm: null, result: null, error: null });
}

export function cancel(view) {
  if (view.s.overlay) closeOverlay(view.s.overlay);
}

// ---- render -------------------------------------------------------------------------------------------------------

const countText = (n) => `${groupDigits(n)} / ${groupDigits(BRIEF_CAP)} characters`;
const rangeText = (x) => (x.from === x.to ? `line ${x.from}` : `lines ${x.from}–${x.to}`);
const versionText = (v) => (v?.kind === "base" ? `${v.label} · commit ${String(v.ref).slice(0, 7)}` : "working tree");

// The brief exactly as it is written or copied, one row per line.
function briefBlock(c, text) {
  return v_flex().id("sara-handoff-brief").p(8).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft)
    .text_size(11).font_family("Geist Mono").text_color(c.body)
    .children(text.split("\n").map((line) => div().child(line === "" ? " " : line)));
}

function renderCompose(view, c) {
  const s = view.s;
  const project = projectOf(s);
  const task = taskOf(s, project);
  const target = handoffTarget({ projectId: s.projectId, taskKey: s.taskKey, sessions: s.live.sessions(), bindings: s.live.bindings() });
  const way = s.way === "send" && target ? "send" : "copy";
  const draft = draftFor(s, way === "send" ? { kind: "session", address: target.session.address } : { kind: "copy" });
  const note = target ? null : sendNote(s);
  const ways = [...(target ? [{ id: "send", label: `Send to ${cleanName(target.session.address)} · this Mac` }] : []), { id: "copy", label: "Copy brief" }];
  const quoted = list(draft.excerpts);
  const excluded = list(draft.excluded);

  return v_flex().size_full().bg(c.card).p(16).gap(10)
    .child(div().text_size(15).font_semibold().text_color(c.ink).child(`Prepare handoff · ${cleanName(project?.name ?? s.projectId ?? "No project")}`))
    .child(div().text_size(12).text_color(c.body).child(task ? `${cleanName(task.id)} · ${cleanName(task.title ?? "")}` : "For the project's session"))
    .child(h_flex().gap(8).items_center().flex_wrap()
      .child(segmented({
        id: "sara-handoff-way", items: ways, active: way,
        onPick: (id, cx2) => {
          if (!s.busy) {
            s.way = id;
            s.error = null;
          }
          cx2?.notify?.();
        },
      }))
      .when(note !== null, (el) => el.child(div().text_size(11).text_color(c.amber).child(note))))
    .child(v_flex().id("sara-handoff-body").flex_1().min_h_0().gap(8).overflow_y_scrollbar()
      .when(s.excerpts.length === 0, (el) => el.child(div().text_size(12).text_color(c.quiet).child(NO_LINES)))
      .children(quoted.map((x) => div().text_size(12).text_color(c.ink).child(`Quoted: ${cleanName(x.path)} · ${rangeText(x)} · ${versionText(x.version)}`)))
      .when(excluded.length > 0, (el) =>
        el.child(div().text_size(12).text_color(c.amber).child(`Not included, sensitive (nothing of them was read): ${excluded.map((p) => cleanName(p)).join(", ")}`)),
      )
      .child(draft.ok
        ? briefBlock(c, draft.text)
        : div().text_size(12).text_color(c.red).child(`${way === "send" ? "Nothing can be sent" : "Nothing can be copied"}: ${draft.reason}.`)))
    .child(h_flex().gap(8).items_center().justify_end()
      .when(draft.length != null, (el) => el.child(div().text_size(11).text_color(draft.ok ? c.quiet : c.red).child(countText(draft.length))))
      .child(div().flex_1().text_size(12).text_color(c.red).child(s.error ?? ""))
      .child(button({ id: "sara-handoff-cancel", label: "Cancel", onClick: () => cancel(view) }))
      .child(button({
        id: "sara-handoff-review", label: "Review", primary: true, disabled: s.busy || !draft.ok,
        onClick: (_e, cx2) => {
          s.way = way; // Review acts on the way the owner sees
          review(view, cx2);
        },
      })));
}

function renderConfirm(view, c) {
  const s = view.s;
  const done = s.step === "done";
  const text = s.confirm?.text ?? "";
  return v_flex().size_full().bg(c.card).p(16).gap(10)
    .child(div().text_size(15).font_semibold().text_color(c.ink).child(s.confirm?.title ?? "Confirm"))
    .child(v_flex().id("sara-handoff-confirm").flex_1().min_h_0().gap(6).overflow_y_scrollbar()
      .children(list(s.confirm?.lines).map((l) => div().text_size(12).text_color(c.body).child(l)))
      .child(div().text_size(11).text_color(c.quiet).child(countText(text.length)))
      .child(briefBlock(c, text)))
    .when(s.result !== null && !s.result.ok, (el) => el.child(div().text_size(12).text_color(c.red).child(`Not done: ${s.result.reason}`)))
    .when(done, (el) => el.child(div().text_size(12).text_color(c.mint).child("Done.")))
    .child(h_flex().gap(8).justify_end()
      .when(!done, (el) =>
        el.child(button({
          id: "sara-handoff-back", label: "Back", disabled: s.busy,
          onClick: (_e, cx2) => {
            back(view);
            cx2?.notify?.();
          },
        })),
      )
      .child(button({ id: "sara-handoff-cancel", label: done ? "Close" : "Cancel", onClick: () => cancel(view) }))
      .when(!done, (el) =>
        el.child(button({
          id: "sara-handoff-go", label: s.busy ? "Working…" : (s.confirm?.confirmLabel ?? "Confirm"), primary: true, disabled: s.busy || s.result !== null,
          onClick: (_e, cx2) => cx2.spawn(async (cx3) => confirm(view, cx3)), // a click's cx is not kept across the await
        })),
      ));
}

export default {
  init(view, p, cx) {
    prepare(view, p, liveOf(view.host), cx);
  },

  render(view, _cx) {
    shared("sara.rev"); // the workspace bumps it: the target and the header follow the live sessions and plan
    const c = colors();
    const s = view.s;
    if (!s.projectId) return emptyState("No project to prepare a handoff for.", { on: "card" });
    return s.step === "compose" ? renderCompose(view, c) : renderConfirm(view, c);
  },
};
