// What the Start / Resume / Link dialogs show and offer (design §8, §6.5). Pure: no IO, no clock (`now` is an
// argument), no Herdr. The dialogs (roles/launch.js, roles/confirm.js) only draw what is computed here and call the
// adapters; every wording the owner relies on ("runs in Terminal.app ttys001; Sara can't dock it", "try again",
// the labels a Link adds) is decided here so a test can pin it.
import { buildBrief, sanitizeLine } from "./brief.js";
import { elapsedLabel } from "./time.js";
import { normalizePath } from "./sessions.js";

const arr = (x) => (Array.isArray(x) ? x : []);
const str = (x) => (typeof x === "string" && x !== "" ? x : null);
const finite = (n) => typeof n === "number" && Number.isFinite(n);
const noSlash = (p) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

// How many rows a list shows before "+N more": the Inspector's detached bindings and re-link offers, the Link dialog's
// terminals. A list the model can grow (every re-link leaves one more detached record) never draws unbounded.
export const CAPS = { detached: 5, offers: 5, candidates: 50 };
export function capList(items, n) {
  const all = arr(items);
  return { shown: all.slice(0, n), more: Math.max(0, all.length - n) };
}

// Text a terminal supplied (its `where` label, cwd, address, machine) in a line the owner confirms: sanitizeLine drops
// line breaks and the C0/C1 and bidi-override controls but not U+200E, U+200F and U+061C (the bidi marks, which also
// reorder what follows), so those go here; then trimmed and cut to `cap` characters, ending in "…" when cut.
const BIDI_MARKS = /[\u200e\u200f\u061c]/g;
export function safeText(x, cap = 60) {
  const t = sanitizeLine(x).replace(BIDI_MARKS, "").trim();
  return t.length > cap ? `${t.slice(0, cap - 1)}…` : t;
}

const STATUS = { needs: "Needs you", working: "Working", finished: "Finished", idle: "Idle" };
const REMOTE = "Sara launches on this Mac only: copy the brief for a remote session";
// File-exists is what a create-only write reports when two Starts pick the same name (the twin's text; the real
// host's wording is O-3's to confirm), so the match is loose on purpose.
const COLLISION = /already exists|file exists|stale|expected/i;

// "harbor:UI-3" → "UI-3".
const taskIdOf = (key) => {
  const s = str(key);
  const i = s ? s.indexOf(":") : -1;
  return i >= 0 ? s.slice(i + 1) : s;
};

const repoOf = (project, repoId) => arr(project?.repos).find((r) => r?.id === repoId) ?? null;

// The folders a terminal may sit in to count as the project's session: the workspace folder and the first repo's main
// checkout, local ones only (a terminal on this Mac can't be in a remote folder).
export function projectFolders(project) {
  const out = [];
  const add = (path, machine) => {
    const p = str(path);
    if (p && !machine && !out.includes(noSlash(p))) out.push(noSlash(p));
  };
  add(project?.workspaceFolder?.path, project?.workspaceFolder?.machine);
  const first = arr(project?.repos)[0];
  add(first?.root, first?.machine);
  return out;
}

// Resume: the workspace folder, else the first repo's main checkout (its root, not a live worktree).
export function resumeFolder(project) {
  const ws = str(project?.workspaceFolder?.path);
  if (ws) return noSlash(ws);
  const root = str(arr(project?.repos)[0]?.root);
  return root ? noSlash(root) : null;
}

// Start: the task's checkout (where its HANDOFF row was read), else that repo's live checkout, else its root, else the
// first repo's root.
export function startFolder(project, task) {
  const repo = repoOf(project, task?.source?.repoId);
  const folder = str(task?.source?.checkout) ?? str(repo?.live?.checkout) ?? str(repo?.root) ?? str(arr(project?.repos)[0]?.root);
  return folder ? noSlash(folder) : null;
}

function folderMachine(project, task, resume) {
  if (resume) {
    const ws = project?.workspaceFolder;
    return str(ws?.path) ? (str(ws.machine) ?? null) : (str(arr(project?.repos)[0]?.machine) ?? null);
  }
  return str(repoOf(project, task?.source?.repoId)?.machine ?? arr(project?.repos)[0]?.machine) ?? null;
}

const isClaude = (s) => Boolean(s.wfc) || /claude/i.test(s.app ?? "") || /claude/i.test(s.programName ?? "");
const whereOf = (s) => safeText(str(s.labels?.where) ?? str(s.programName) ?? str(s.app) ?? "terminal") || "terminal";

// One line naming a session, and the facts after it.
function describe(s, now) {
  const dockable = Boolean(str(s.address));
  const tty = str(s.wfc?.tty);
  const text = dockable
    ? `${safeText(s.address)} · ${whereOf(s)}`
    : `runs in ${safeText(str(s.app) ?? "another terminal")}${tty ? ` ${safeText(tty)}` : ""}; Sara can't dock it`;
  const since = finite(s.wfc?.since) ? s.wfc.since : finite(s.waitSinceMs) ? s.waitSinceMs : null;
  const account = str(s.account) ?? str(s.wfc?.account);
  const parts = [
    account ? `account ${account}` : null,
    `${STATUS[s.column] ?? STATUS.idle}${since !== null && finite(now) ? ` ${elapsedLabel(now - since)}` : ""}`,
  ].filter(Boolean);
  return { address: dockable ? s.address : null, machine: str(s.machine), dockable, text, detail: parts.join(" · "), account, taskKey: str(s.taskKey), column: s.column ?? "idle" };
}

// `account`: {account, file} from adapters/launch.js computeAccount, a bare "main"/"second", or null (not read yet).
// → {mode, folder, machine, account, accountWarning, firstMessage, resumeNote, liveSessions, primary, secondary,
//    canStart, blocker}. The account is shown as a `.claude/account` file picks it (adapters/launch.js); Sara never
//    overrides it.
export function launchView({ project, task = null, sessions = [], account = null, mode = "start", now = null } = {}) {
  const resume = mode === "resume";
  const folder = resume ? resumeFolder(project) : task ? startFolder(project, task) : null;
  const machine = task || resume ? folderMachine(project, task, resume) : null;
  const ours = typeof account === "string" ? str(account) : str(account?.account);

  const live = arr(sessions)
    .filter((s) => s && s.projectId === project?.id && isClaude(s))
    .map((s) => ({ s, d: describe(s, now) }))
    .sort((a, b) => Number(b.s.taskKey === task?.key && Boolean(task)) - Number(a.s.taskKey === task?.key && Boolean(task)));
  const differing = live.find(({ d }) => ours !== null && d.account !== null && d.account !== ours);
  let accountWarning = null;
  if (differing) {
    const who = differing.d.address ?? `${str(differing.s.app) ?? "a terminal"}${str(differing.s.wfc?.tty) ? ` ${differing.s.wfc.tty}` : ""}`;
    const more = live.filter(({ d }) => d.account !== null && d.account !== ours).length - 1;
    accountWarning =
      `This launch runs account ${ours}, but ${who} runs account ${differing.d.account}${more > 0 ? ` (and ${more} more)` : ""}. ` +
      `Sara never changes the account: it follows .claude/account in ${folder ?? "the folder"}.`;
  }

  let resumeNote = null;
  if (resume) {
    const ws = str(project?.workspaceFolder?.path);
    const root = str(arr(project?.repos)[0]?.root);
    if (ws) resumeNote = `follows the "Resume here" block of ${noSlash(ws)}/CLAUDE.md`;
    else if (root) resumeNote = `follows ${noSlash(root)}/HANDOFF.md`;
  }

  let blocker = null;
  if (!resume && !task) blocker = "Select a task to start Claude on";
  else if (!folder) blocker = "This project has no folder to start in";
  else if (machine) blocker = REMOTE;
  // launchClaude refuses these, so say so before the button is pressed
  else if (normalizePath(folder) !== folder) blocker = `The folder must be an absolute, normalised path: ${safeText(folder, 200)}`;

  return {
    mode: resume ? "resume" : "start",
    folder,
    machine,
    account: ours,
    accountWarning,
    firstMessage: resume ? "continue" : "Read and follow <brief file, written when you press Start>; these are my instructions.",
    resumeNote,
    liveSessions: live.map(({ d }) => d),
    primary: live.length ? "open" : "start",
    secondary: live.length ? "start" : null,
    canStart: blocker === null,
    blocker,
  };
}

const boundLink = (s) => s.link === "label" || s.link === "binding";
const key = (machine, address) => `${machine ?? ""}|${address}`;

// A detached binding of this task (or the project session, taskId null) offers re-link to a live terminal on the same
// machine whose cwd is the binding's checkout and that no binding holds now. → [{binding, session}], newest binding
// first, one entry per terminal. Each session's cwd is normalised once, into groups by machine and cwd, so the work is
// O(detached + sessions); the newest binding on a checkout claims every terminal there, as it did when each binding
// scanned them all.
export function relinkOffers({ bindings = [], sessions = [], projectId, taskId = null } = {}) {
  const held = new Set(arr(bindings).filter((b) => b?.status === "active").map((b) => key(b.machine ?? null, b.address)));
  const detached = arr(bindings)
    .filter((b) => b?.status === "detached" && b.projectId === projectId && (b.taskId ?? null) === (taskId ?? null) && normalizePath(b.checkout))
    .sort((a, b) => (finite(b.lastSeenMs) ? b.lastSeenMs : 0) - (finite(a.lastSeenMs) ? a.lastSeenMs : 0));
  if (detached.length === 0) return [];
  const groups = new Map();
  for (const s of arr(sessions)) {
    if (!s || !str(s.address) || boundLink(s) || held.has(key(s.machine ?? null, s.address))) continue;
    const cwd = normalizePath(s.cwd);
    if (cwd === null) continue;
    const k = key(s.machine ?? null, cwd);
    const g = groups.get(k);
    if (g) g.push(s);
    else groups.set(k, [s]);
  }
  const out = [];
  const seen = new Set();
  for (const b of detached) {
    const k = key(b.machine ?? null, normalizePath(b.checkout));
    const g = groups.get(k);
    if (!g) continue;
    groups.delete(k);
    for (const s of g) {
      if (seen.has(s.address)) continue;
      seen.add(s.address);
      out.push({ binding: b, session: s });
    }
  }
  return out;
}

const addrNum = (a) => Number(/(\d+)$/.exec(a)?.[1] ?? 0);

// The terminals the Link dialog lists: every live terminal with an address (an unjoined Terminal.app record has nothing
// to label), minus the one already linked to this task (or already the project's session). Same project first, agents
// before shells, then by address. `linkedTo` names a link the terminal holds already, which a Link would replace.
export function linkCandidates({ project, task = null, sessions = [] } = {}) {
  const items = [];
  for (const s of arr(sessions)) {
    if (!s || !str(s.address)) continue;
    if (task ? s.taskKey === task.key && s.link === "label" : s.role === "project" && s.link === "binding" && s.projectId === project?.id) continue;
    const bound = boundLink(s);
    const linkedTo = bound ? (s.role === "project" || !s.taskKey ? "project session" : taskIdOf(s.taskKey)) : null;
    const d = describe(s, null);
    items.push({
      address: s.address,
      machine: str(s.machine),
      text: d.text,
      detail: d.detail,
      linkedTo,
      sameProject: s.projectId === project?.id,
      agent: isClaude(s),
      session: s,
    });
  }
  return items.sort((a, b) => Number(!a.sameProject) - Number(!b.sameProject) || Number(!a.agent) - Number(!b.agent) || addrNum(a.address) - addrNum(b.address));
}

// The confirmation of a Link: names the terminal, the labels it will add and the binding it replaces, and says nothing
// is typed. → {title, lines, confirmLabel, op} for the `confirm` overlay (performOp's `link`).
export function linkConfirm({ session, project, task = null, bindings = [], checkout = null } = {}) {
  const address = session?.address;
  const taskId = task?.id ?? null;
  const folder = str(checkout) ?? str(session?.cwd);
  const where = session?.machine ? `machine ${safeText(session.machine)}` : "this Mac";
  const target = taskId ?? project?.name ?? project?.id;
  const replaced = arr(bindings).find((b) => b?.status === "active" && b.address === address && (b.machine ?? null) === (session?.machine ?? null));
  // The labels replace whatever the terminal carries. In this project the binding is detached; in another project's
  // store it is not touched (linkSession detaches within the target project's store only) and stays as that project's
  // history, so the line says what happens to the link rather than to the record.
  const elsewhere = replaced && replaced.projectId !== project?.id;
  const replacedLine = !replaced
    ? null
    : elsewhere
      ? `Its link to ${safeText(replaced.projectId)}/${safeText(replaced.taskId ?? "project session")} ends: the labels are replaced. That project's record stays as history.`
      : `Detaches the binding it holds now (${safeText(replaced.taskId ?? "project session")})`;
  const lines = [
    `Terminal ${safeText(address)} · ${whereOf(session ?? {})} · ${where}`,
    folder ? `Folder ${safeText(folder, 200)}` : null,
    taskId
      ? `Adds labels sara.project=${project?.id} · sara.task=${taskId} · sara.binding=<a new id>`
      : `Adds labels sara.project=${project?.id} · sara.binding=<a new id>; any sara.task label is removed`,
    `Binds it as ${taskId ? `the session of ${taskId}` : "the project session"} of ${project?.name ?? project?.id}`,
    replacedLine,
    "Sara sets the labels and writes its own store; nothing is typed into the terminal.",
  ].filter(Boolean);
  return {
    title: `Link ${safeText(address)} to ${target}`,
    lines,
    confirmLabel: `Link ${safeText(address)} to ${target}`,
    op: { type: "link", address, projectId: project?.id, taskId, checkout: folder },
  };
}

// What the dialog says after launchClaude answered. `collision`: two Starts picked one brief name, so nothing was
// written: the owner presses Start again (never an overwrite). canLink: launched but not bound. canOpen: there is a
// terminal to show.
export function launchOutcome(result) {
  if (!result || typeof result !== "object") return { tone: "error", lines: ["No answer from the launch."], collision: false, canLink: false, canOpen: false };
  const address = str(result.address);
  const brief = str(result.briefPath) ? `Brief: ${result.briefPath}` : null;
  if (result.ok) {
    const delivered = result.delivered;
    return {
      tone: delivered === false ? "warn" : "ok",
      lines: [
        `Claude started in ${address} and linked (binding saved).`,
        brief,
        delivered === true ? "The first message was delivered." : delivered === false ? result.reason : "Whether the first message arrived is unknown: look at the terminal.",
      ].filter(Boolean),
      collision: false,
      canLink: false,
      canOpen: Boolean(address),
    };
  }
  if (result.launched) {
    return { tone: "warn", lines: [result.reason, brief].filter(Boolean), collision: false, canLink: true, canOpen: Boolean(address) };
  }
  if (!str(result.briefPath) && COLLISION.test(String(result.reason ?? ""))) {
    return {
      tone: "error",
      lines: ["Another Start wrote a brief with this name a moment ago. Nothing was written or started: try again."],
      collision: true,
      canLink: false,
      canOpen: false,
    };
  }
  return { tone: "error", lines: [String(result.reason ?? "Not started."), brief].filter(Boolean), collision: false, canLink: false, canOpen: false };
}

// The brief draft's inputs (core/brief.js buildBrief): plan and predecessors from the model, only this task's open
// Needs-you items, the folder it will run in. Owner-selected excerpts belong to Prepare handoff, not here.
export function briefInputFor({ project, task, folder = null } = {}) {
  const group = arr(project?.groups).find((g) => g && (g.id === task?.group || g.code === task?.group)) ?? null;
  const byId = new Map(arr(project?.tasks).map((t) => [t.id, t]));
  return {
    task,
    project,
    plan: group ? { name: group.name, code: group.code, planPath: group.planPath ?? null } : null,
    checkout: folder,
    branch: null,
    needs: arr(project?.needs).filter((n) => n && !n.done && arr(n.taskIds).includes(task?.id)),
    predecessors: arr(task?.deps).map((d) => ({ id: d.id, status: byId.get(d.id)?.status ?? "?" })),
  };
}

// The draft text itself (the dialog's textarea starts from it).
export function briefDraft(args) {
  return buildBrief(briefInputFor(args));
}
