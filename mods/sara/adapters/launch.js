// Starting Claude Code and binding the session (design §8, D7, O-2; risk class 2).
// Claude starts only through Herdr's tab.new / space.new with the knownAgents() `claude` entry's `run` as argv and
// the first message as `task` (the pointer line to a brief, or `continue` for Resume). A mod's run()
// returns null, so the new terminal is found afterwards in Herdr's live data: the tab with Sara's unique name → its
// id → the one new terminal whose `herdr.tab` label is that id. Only then is it labelled and the binding stored.
import { sanitizeLine } from "../core/brief.js";
import { parseTaskId } from "../core/ids.js";
import { PROJECT_ID, addBinding, detachBinding } from "../core/store-schema.js";
import { writeBrief } from "./briefs.js";
import { pruneBriefs } from "./brief-prune.js";
import { ADDRESS, labelsMatch, readTerminal } from "./send.js";
import { getWorkspace } from "./workspace.js";

// The new tab is waited for with a bounded retry: up to LAUNCH_POLLS sleeps of POLL_SECONDS (≈ 2 s) through
// host.exec, which runs off the UI thread (the mod has no setTimeout). The caller gets one final answer, so no
// half-finished launch is left for a closed dialog to forget.
export const LAUNCH_POLLS = 8;
const POLL_SECONDS = "0.25";
const TITLE_CAP = 60;
// Permission-skipping flags, a model override and a settings file never reach a launch, even if a programs.json adds
// them. Matched anywhere in an element, so `zsh -c "claude --dangerously-…"` and a `--settings` JSON are caught too.
const FORBIDDEN_ARG = /skip-permissions|bypasspermissions|permission-mode|--model|--fallback-model|--settings/i;

// Names of launches in flight in this realm: two quick launches never share a tab name.
const inFlight = new Set();

const fail = (reason, extra = {}) => ({ ok: false, launched: false, address: null, bindingId: null, delivered: null, briefPath: null, reason, ...extra });
const errText = (e) => (e && typeof e.message === "string" && e.message ? e.message : "error");

// The account for setups whose `claude` is a shell function that reads a per-repo `.claude/account` file: the file
// at the git top level, else in the folder; `second` only when the file, trailing newlines removed, is exactly
// "second", else `main`. Sara only reads the file.
// Under `herdr-app check` nothing is run or read: the answer is "main" with no file.
export async function computeAccount(host, folder) {
  if (host.checking()) return { account: "main", file: null };
  let top = null;
  try {
    const r = await host.exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder });
    if (r.code === 0) top = r.stdout.replace(/\n+$/, "");
  } catch {
    // Not a git folder, or git is missing: such a function then reads the folder's own file.
  }
  const file = `${top && top.startsWith("/") ? top : folder}/.claude/account`;
  const text = await host.readTextFile(file).catch(() => null);
  return { account: typeof text === "string" && text.replace(/\n+$/, "") === "second" ? "second" : "main", file };
}

export function liveProjectSessions(sessions, projectId) {
  return (Array.isArray(sessions) ? sessions : []).filter((s) => s && s.projectId === projectId);
}

// The core's `first_message.sent` for a launch: true/false, or null when it kept no record ("unknown", O-2).
export async function readDelivered(host, address) {
  const fm = (await readTerminal(host, address))?.first_message;
  return fm && typeof fm.sent === "boolean" ? fm.sent : null;
}

function newBindingId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const hex = (n) => Array.from({ length: n }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  return `${hex(8)}-${hex(4)}-4${hex(3)}-${"89ab"[Math.floor(Math.random() * 4)]}${hex(3)}-${hex(12)}`;
}

// Labels a live terminal sara.project / sara.task / sara.binding, checks the core now reports them, and stores the
// binding (detaching any older active binding on that address). → Binding; throws when anything does not hold.
export async function linkSession(host, { address, projectId, taskId = null, checkout }) {
  if (host.checking()) throw new Error("herdr-app check: nothing is linked");
  if (typeof address !== "string" || !ADDRESS.test(address)) throw new Error(`invalid terminal address: ${JSON.stringify(address)}`);
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) throw new Error(`invalid project id: ${JSON.stringify(projectId)}`);
  if (taskId !== null && !parseTaskId(taskId)) throw new Error(`invalid task id: ${JSON.stringify(taskId)}`);
  const term = (host.herdr().terminals || []).find((t) => t && t.address === address);
  if (!term) throw new Error(`no live terminal ${address}`);
  const store = getWorkspace(host).store;
  if (!store) throw new Error("no store (check mode)");

  const id = newBindingId();
  // `sara.task=` removes a task label left from an earlier binding when this one is project-wide.
  const r = await host.hc(["label", address, `sara.project=${projectId}`, `sara.task=${taskId ?? ""}`, `sara.binding=${id}`]);
  if (!r || r.code !== 0) throw new Error(`hc label failed (exit ${r?.code})`);
  const fresh = await readTerminal(host, address);
  if (!fresh || !labelsMatch(fresh.labels, { id, projectId, taskId })) throw new Error(`the labels on ${address} did not stick`);

  const now = host.now();
  const labels = { "sara.project": projectId };
  if (taskId) labels["sara.task"] = taskId;
  labels["sara.binding"] = id;
  const slash = address.indexOf("/");
  const binding = {
    id,
    projectId,
    taskId,
    machine: slash > 0 ? address.slice(0, slash) : null,
    address,
    labels,
    checkout: typeof checkout === "string" ? checkout : typeof term.cwd === "string" ? term.cwd : null,
    role: taskId ? "task" : "project",
    firstSeenMs: now,
    lastSeenMs: now,
    status: "active",
  };
  await store.update(projectId, (ov) => {
    let out = ov;
    for (const b of ov.bindings || []) if (b && b.address === address && b.status === "active") out = detachBinding(out, b.id, now);
    return addBinding(out, binding);
  });
  return binding;
}

function checkFolder(folder) {
  if (typeof folder !== "string" || !folder.startsWith("/") || sanitizeLine(folder) !== folder) throw new Error("the folder must be an absolute path");
  if (folder.split("/").slice(1).some((p) => p === "" || p === "." || p === "..")) throw new Error("the folder must be a normalised path");
}

// A tab.new task reaches claude as its last positional argument (O-2), so a typed word could be a subcommand
// (`update`, `doctor`, `mcp`) or a flag. With a brief the task is writeBrief's pointer line; without one it is exactly
// `continue` (design §8: Resume). Anything else goes through a brief.
function checkFirstMessage(firstMessage, briefText) {
  const hasBrief = briefText !== undefined && briefText !== null;
  if (hasBrief ? firstMessage !== undefined && firstMessage !== null : firstMessage !== "continue") {
    throw new Error('the first message is the brief\'s pointer line, or "continue" without a brief');
  }
}

async function claudeArgv(host) {
  let agents;
  try {
    agents = await host.knownAgents();
  } catch (e) {
    throw new Error(`could not list agents: ${errText(e)}`);
  }
  const claude = (Array.isArray(agents) ? agents : []).find((a) => a && a.key === "claude");
  if (!claude) throw new Error("Herdr lists no claude agent");
  if (claude.installed !== true) throw new Error("claude is not installed for Herdr");
  const run = claude.run;
  if (!Array.isArray(run) || run.length === 0 || run.some((a) => typeof a !== "string" || a === "")) throw new Error("the claude entry has no run");
  if (run[0].split("/").pop() !== "claude") throw new Error("the claude entry does not run claude itself: not launched");
  if (run.some((a) => FORBIDDEN_ARG.test(a))) throw new Error("the claude entry carries a permission, model or settings flag: not launched");
  return [...run];
}

const oneLine = (s, cap) => {
  const t = sanitizeLine(s).replace(/\s+/g, " ").trim();
  return t.length > cap ? t.slice(0, cap - 1) + "…" : t;
};

function baseName(project, taskId) {
  if (!taskId) return `${oneLine(project.name ?? project.id, TITLE_CAP)} · session`;
  const title = oneLine((project.tasks || []).find((t) => t && t.id === taskId)?.title ?? "", TITLE_CAP);
  return title ? `${taskId} · ${title}` : taskId;
}

// Unique among every tab and space name Herdr shows and every launch in flight: "<base>", else "<base> · 2", …
function uniqueName(base, data) {
  const taken = new Set(inFlight);
  for (const s of data.spaces || []) {
    taken.add(s.name);
    for (const t of s.tabs || []) taken.add(t.name);
  }
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base} · ${n}`)) return `${base} · ${n}`;
}

const stripSlash = (p) => (typeof p === "string" && p.length > 1 ? p.replace(/\/+$/, "") : p);

// → {kind: "absent"} (not there yet), {kind: "one", terminal}, or a kind that rules out binding.
function locate(data, { spaceId, name, before }) {
  let tabs;
  let spaceOf;
  if (spaceId) {
    const space = (data.spaces || []).find((s) => s.id === spaceId);
    tabs = (space?.tabs || []).filter((t) => t.name === name && !before.tabs.has(t.id));
    if (tabs.length > 1) return { kind: "ambiguous" };
    spaceOf = spaceId;
  } else {
    const spaces = (data.spaces || []).filter((s) => s.name === name && !before.spaces.has(s.id));
    if (spaces.length > 1) return { kind: "ambiguous" };
    tabs = spaces.length ? (spaces[0].tabs || []).filter((t) => !before.tabs.has(t.id)) : [];
    spaceOf = spaces[0]?.id;
  }
  if (tabs.length === 0) return { kind: "absent" };
  const tabIds = new Set(tabs.map((t) => t.id));
  const fresh = (data.terminals || []).filter(
    (t) => t && !before.terminals.has(t.address) && tabIds.has(t.labels?.["herdr.tab"]) && t.labels?.["herdr.space"] === spaceOf,
  );
  if (fresh.length === 0) return { kind: "absent" };
  if (fresh.length > 1) return { kind: "many", count: fresh.length };
  return { kind: "one", terminal: fresh[0] };
}

// → {ok, launched, address, bindingId, delivered, reason, briefPath}. `ok` = launched and bound. Never launches
// twice and never resends the first message.
export async function launchClaude(host, { project, taskId = null, folder, firstMessage, briefText, machine = null }) {
  let argv;
  let task;
  let briefPath = null;
  try {
    if (host.checking()) throw new Error("herdr-app check: nothing is launched");
    if (!project || typeof project.id !== "string" || !PROJECT_ID.test(project.id)) throw new Error("invalid project");
    if (taskId !== null && !parseTaskId(taskId)) throw new Error(`invalid task id: ${JSON.stringify(taskId)}`);
    if (machine !== null) throw new Error("Sara launches on this Mac only: copy the brief for a remote session");
    checkFolder(folder);
    checkFirstMessage(firstMessage, briefText);
    argv = await claudeArgv(host);
    if (briefText !== undefined && briefText !== null) {
      const brief = await writeBrief(host, { projectId: project.id, taskId, text: briefText, offsetMin: project.tz?.offsetMin ?? 0 });
      briefPath = brief.path;
      task = brief.line;
      // Keeps the project's 200 newest briefs. Not awaited: the launch must not wait for a host call that may never
      // answer, and a failure is logged by reason code inside (it never rejects).
      pruneBriefs(host, project.id);
    } else task = firstMessage;
  } catch (e) {
    return fail(errText(e), { briefPath });
  }

  const data = host.herdr();
  const before = {
    terminals: new Set((data.terminals || []).map((t) => t?.address)),
    spaces: new Set((data.spaces || []).map((s) => s.id)),
    tabs: new Set((data.spaces || []).flatMap((s) => (s.tabs || []).map((t) => t.id))),
  };
  const space = (data.spaces || []).find((s) => s.machine == null && stripSlash(s.folder) === folder) || null;
  const name = uniqueName(baseName(project, taskId), data);

  inFlight.add(name);
  let found = { kind: "absent" };
  try {
    try {
      // focus: false keeps the owner's keyboard where it is, so nothing they type lands in the new session.
      if (space) host.run("tab.new", { space: space.id, folder, name, argv, task, focus: false });
      else host.run("space.new", { folder, name, argv, task, focus: false });
    } catch (e) {
      return fail(`Herdr refused the launch: ${errText(e)}`, { briefPath });
    }
    for (let i = 0; i <= LAUNCH_POLLS; i++) {
      found = locate(host.herdr(), { spaceId: space?.id, name, before });
      if (found.kind !== "absent" || i === LAUNCH_POLLS) break;
      try {
        await host.exec("sleep", [POLL_SECONDS]);
      } catch {
        break; // no way to wait: decide on what is there now
      }
    }
  } finally {
    inFlight.delete(name);
  }

  const launched = { launched: true, briefPath };
  if (found.kind !== "one") {
    const why =
      found.kind === "many" ? `${found.count} new terminals in tab "${name}"` : found.kind === "ambiguous" ? `more than one new tab named "${name}"` : `tab "${name}" did not appear`;
    return fail(`launched, but ${why}: nothing bound; use Link`, launched);
  }
  const address = found.terminal.address;
  let binding;
  try {
    binding = await linkSession(host, { address, projectId: project.id, taskId, checkout: folder });
  } catch (e) {
    return fail(`launched in ${address}, not bound (${errText(e)}): use Link`, { ...launched, address: ADDRESS.test(address) ? address : null });
  }
  const delivered = await readDelivered(host, address);
  return {
    ok: true,
    launched: true,
    address,
    bindingId: binding.id,
    delivered,
    briefPath,
    reason: delivered === false ? "the first message was not delivered: open the terminal (Sara never resends it)" : null,
  };
}
