// SA-11: the Start / Resume / Link dialogs. The view model (core/launch-view.js) is pure and runs on in-memory
// Sessions and a project built from the plan's contracts. performOp, the confirm overlay and the launch dialog's
// submit run on a Node host with a fake Herdr/hc (the SA-10 pattern), through stand-ins for "herdr", "gpui-kit" and
// "gpui-base" (the router test's pattern).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { makeNodeHost } from "./helpers/host.mjs";
import { initCx, initDrops, within } from "./helpers/herdr-init.mjs";
import { resetWorkspace, getWorkspace } from "../mods/sara/adapters/workspace.js";
import { performOp } from "../mods/sara/adapters/ops.js";
import { briefFileName, buildBrief } from "../mods/sara/core/brief.js";
import { tokens } from "../mods/sara/ui/tokens.js";
import {
  briefInputFor, launchOutcome, launchView, linkCandidates, linkConfirm, projectFolders, relinkOffers, resumeFolder, startFolder,
} from "../mods/sara/core/launch-view.js";

const STUBS = { herdr: new Set(), "gpui-kit": new Set(), "gpui-base": new Set() };
const MOD = join(dirname(fileURLToPath(import.meta.url)), "../mods/sara");
(function scan(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) scan(p);
    else if (e.name.endsWith(".js")) {
      for (const m of readFileSync(p, "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*"(herdr|gpui-kit|gpui-base)"/g)) {
        for (const n of m[1].split(",")) if (n.trim()) STUBS[m[2]].add(n.trim().split(/\s+as\s+/)[0]);
      }
    }
  }
})(MOD);

registerHooks({
  resolve(spec, ctx, next) {
    return spec in STUBS ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    if (!url.startsWith("stub:")) return next(url, ctx);
    const body = [...STUBS[url.slice(5)]]
      .map((n) => {
        if (n === "View") return "export class View {}";
        if (url === "stub:herdr") {
          if (n === "shared") return "export const shared = (k) => globalThis.__shared.get(k);";
          if (n === "notify") return "export const notify = (x) => (globalThis.__notes.push(x), null);";
          if (n === "closeOverlay") return "export const closeOverlay = (id) => (globalThis.__closed.push(id), null);";
          if (n === "settings") return "export const settings = () => globalThis.__settings;";
          return `export const ${n} = () => undefined;`;
        }
        // retained state and the framed element are used as `TextareaState.new(...)` / `Textarea.new(...)`
        if (n === "TextareaState" || n === "Textarea") return `export const ${n} = globalThis.__stub(${JSON.stringify(n)}, []);`;
        return `export const ${n} = (...a) => globalThis.__stub(${JSON.stringify(n)}, a);`;
      })
      .join("\n");
    return { format: "module", source: body, shortCircuit: true };
  },
});

// A chainable node that remembers every argument (`__args`) and every call (`__calls`); `when(cond, fn)` runs `fn` on
// the node when `cond` holds, so a render's conditional parts are recorded too.
function node(args = [], calls = []) {
  const self = new Proxy(() => {}, {
    get: (_t, k) => {
      if (k === "__args") return args;
      if (k === "__calls") return calls;
      if (typeof k === "symbol") return undefined;
      if (k === "when") return (cond, fn) => (cond && fn(self), self);
      return (...a) => (args.push(...a), calls.push([k, a]), self);
    },
    apply: (_t, _this, a) => node(a),
  });
  return self;
}
globalThis.__stub = (_name, a) => node(a);
globalThis.__shared = new Map();
globalThis.__notes = [];
globalThis.__closed = [];

const launchRole = await import("../mods/sara/roles/launch.js");
const confirmRole = await import("../mods/sara/roles/confirm.js");

beforeEach(() => {
  resetWorkspace();
  globalThis.__notes = [];
  globalThis.__closed = [];
});

// ---- fixtures -------------------------------------------------------------------------------------------------

const NOW = Date.UTC(2026, 11, 1, 4, 59, 7);
const MIN = 60_000;
const WS = "/Users/owner/Projects/harbor";
const MAIN = "/Users/owner/Projects/harbor/app";
const WORKTREE = "/Users/owner/Developer/harbor-ui3";

const task = (id, title, status, deps = [], over = {}) => ({
  key: `harbor:${id}`, id, title, status, delivery: "in_progress", group: id.split("-")[0], deps,
  source: { repoId: "app", checkout: WORKTREE, file: `${WORKTREE}/HANDOFF.md`, line: 10 }, ...over,
});
const project = (over = {}) => ({
  id: "harbor",
  name: "Harbor Notes",
  tz: { name: "UTC+04:00", offsetMin: 240 },
  workspaceFolder: { path: WS, machine: null },
  repos: [
    { id: "app", root: MAIN, machine: null, label: "app", live: { checkout: WORKTREE, path: `${WORKTREE}/HANDOFF.md` } },
    { id: "api", root: "/Users/owner/Projects/harbor/api", machine: null, label: "api", live: null },
  ],
  groups: [{ id: "UI", code: "UI", name: "Interface", planPath: "docs/plans/interface.md", taskIds: ["UI-2", "UI-3"] }],
  tasks: [task("UI-2", "Note list and editor", "review"), task("UI-3", "Search palette", "active", [{ id: "UI-2", source: "title", raw: "needs UI-2" }])],
  needs: [
    { key: "n1", done: false, date: "2026-11-30", text: "UI-3: fuzzy or prefix?", recommendation: "fuzzy", taskIds: ["UI-3"], blocks: [] },
    { key: "n2", done: true, date: "2026-11-29", text: "UI-3: done one", recommendation: null, taskIds: ["UI-3"], blocks: [] },
    { key: "n3", done: false, date: "2026-11-30", text: "other", recommendation: null, taskIds: ["UI-2"], blocks: [] },
  ],
  ...over,
});
const UI3 = (p = project()) => p.tasks.find((t) => t.id === "UI-3");

// A Session as the Shared contracts define it; only the fields a case needs differ.
const session = (over = {}) => ({
  address: "t3", machine: null, spaceId: "sp1", tabId: "tb1", paneId: "pn3", cwd: WS, branch: null, app: "claude",
  programName: "Claude Code", herdrStatus: "idle", labels: {}, parent: null,
  wfc: { sessionId: "w-3", state: "working", kind: null, since: NOW - 5 * MIN, account: "main", asksQuestion: false, tty: "ttys004", pid: 4102 },
  projectId: "harbor", taskKey: null, link: null, role: null, column: "working", waiting: null, waitSinceMs: null, account: "main", ...over,
});
const shell = (address = "t8") => session({ address, app: "shell", programName: "zsh", wfc: null, account: null, column: "idle" });
const terminalApp = (over = {}) =>
  session({
    address: null, spaceId: null, tabId: null, paneId: null, app: "Terminal.app", programName: null,
    wfc: { sessionId: "w-9", state: "working", kind: null, since: NOW - 2 * MIN, account: "main", asksQuestion: false, tty: "ttys001", pid: 5120 },
    ...over,
  });
const ACCOUNT = { account: "main", file: `${WS}/.claude/account` };
const view = (over = {}) => launchView({ project: project(), task: UI3(), sessions: [], account: ACCOUNT, mode: "start", now: NOW, ...over });

// ---- the five named view tests ---------------------------------------------------------------------------------

test("launch view: live session makes Open primary", () => {
  const none = view();
  assert.equal(none.primary, "start");
  assert.equal(none.secondary, null);
  assert.deepEqual(none.liveSessions, []);
  assert.equal(none.canStart, true);

  const sessions = [
    session({ address: "t3", labels: { where: "Harbor / UI-3" }, taskKey: "harbor:UI-3", link: "label", role: "task" }),
    shell("t8"), // a plain shell in the project is not a Claude session
    session({ address: "t7", projectId: "other" }), // another project's session is not listed
  ];
  const v = view({ sessions });
  assert.equal(v.primary, "open");
  assert.equal(v.secondary, "start", "starting another session is secondary");
  assert.deepEqual(v.liveSessions.map((s) => s.address), ["t3"]);
  assert.equal(v.liveSessions[0].dockable, true);
  assert.match(v.liveSessions[0].text, /^t3 · Harbor \/ UI-3$/);
  assert.match(v.liveSessions[0].detail, /account main/);
  assert.match(v.liveSessions[0].detail, /Working/);
  assert.match(v.liveSessions[0].detail, /5m/, "the age is shown");
  // Resume lists them too
  assert.equal(view({ sessions, mode: "resume", task: null }).primary, "open");
});

test("launch view: terminal.app text", () => {
  const v = view({ sessions: [terminalApp()] });
  assert.equal(v.primary, "open");
  assert.equal(v.liveSessions.length, 1);
  assert.equal(v.liveSessions[0].text, "runs in Terminal.app ttys001; Sara can't dock it");
  assert.equal(v.liveSessions[0].dockable, false);
  assert.equal(v.liveSessions[0].address, null);
  // no tty: the sentence still names the app
  const bare = view({ sessions: [terminalApp({ wfc: { sessionId: "w-9", state: "working", since: NOW, account: "main", tty: null, pid: 5120 } })] });
  assert.equal(bare.liveSessions[0].text, "runs in Terminal.app; Sara can't dock it");
});

test("launch view: account differs warning", () => {
  // the launch runs account main; a live project session runs second
  const second = session({ address: "t3", account: "second", wfc: { ...session().wfc, account: "second" } });
  const v = view({ sessions: [second] });
  assert.equal(v.account, "main", "the account is shown as computed, never overridden");
  assert.match(v.accountWarning, /main/);
  assert.match(v.accountWarning, /second/);
  assert.match(v.accountWarning, /t3/, "names the session that differs");
  // the other way round, and a Terminal.app session counts too
  const mine = view({ account: { account: "second", file: null }, sessions: [terminalApp()] });
  assert.equal(mine.account, "second");
  assert.match(mine.accountWarning, /second/);
  assert.match(mine.accountWarning, /main/);
  assert.match(mine.accountWarning, /Terminal\.app/);
  // same account, no live session, or an unknown account: no warning
  assert.equal(view({ sessions: [session()] }).accountWarning, null);
  assert.equal(view().accountWarning, null);
  assert.equal(view({ account: null, sessions: [second] }).accountWarning, null);
  assert.equal(view({ account: null }).account, null);
  // another project's session never warns
  assert.equal(view({ sessions: [{ ...second, projectId: "other" }] }).accountWarning, null);
  // a bare string is accepted as the account
  assert.equal(view({ account: "second" }).account, "second");
});

test("launch view: resume note", () => {
  // a workspace folder exists: continue follows its CLAUDE.md "Resume here" block
  const r = view({ mode: "resume", task: null });
  assert.equal(r.firstMessage, "continue");
  assert.equal(r.resumeNote, `follows the "Resume here" block of ${WS}/CLAUDE.md`);
  // no workspace folder: the first repo's main checkout HANDOFF.md
  const bare = view({ mode: "resume", task: null, project: project({ workspaceFolder: null }) });
  assert.equal(bare.resumeNote, `follows ${MAIN}/HANDOFF.md`);
  // Start has no resume note and a brief for its first message, never "continue"
  const s = view();
  assert.equal(s.resumeNote, null);
  assert.notEqual(s.firstMessage, "continue");
  assert.match(s.firstMessage, /^Read and follow .+; these are my instructions\.$/);
});

test("launch view: resume folder", () => {
  assert.equal(view({ mode: "resume", task: null }).folder, WS, "the workspace folder");
  const bare = project({ workspaceFolder: null });
  assert.equal(view({ mode: "resume", task: null, project: bare }).folder, MAIN, "else the first repo's main checkout, not its live worktree");
  assert.equal(resumeFolder(bare), MAIN);
  assert.equal(resumeFolder(project()), WS);
  assert.equal(resumeFolder(project({ workspaceFolder: null, repos: [] })), null);
  assert.equal(view({ mode: "resume", task: null, project: project({ workspaceFolder: null, repos: [] }) }).canStart, false);
  // Start = the task's checkout
  assert.equal(view().folder, WORKTREE);
  const noSource = project({ tasks: [task("UI-3", "x", "active", [], { source: { repoId: "api", checkout: null } })] });
  assert.equal(startFolder(noSource, noSource.tasks[0]), "/Users/owner/Projects/harbor/api", "no checkout: the repo's root");
  assert.equal(startFolder(project(), UI3()), WORKTREE);
  // the dock's cwd fallback uses the workspace folder and the first repo's main checkout
  assert.deepEqual(projectFolders(project()), [WS, MAIN]);
  assert.deepEqual(projectFolders(project({ workspaceFolder: null })), [MAIN]);
  // a folder on another machine is not a folder a terminal on this Mac can sit in (the dock's cwd fallback)
  assert.deepEqual(projectFolders(project({ workspaceFolder: { path: WS, machine: "dev" } })), [MAIN]);
  assert.deepEqual(projectFolders(project({ workspaceFolder: { path: WS, machine: "dev" }, repos: [{ id: "app", root: MAIN, machine: "dev", label: "app", live: null }] })), []);
});

// ---- the rest of the view --------------------------------------------------------------------------------------

test("launch view: a remote folder cannot be started here", () => {
  const remote = project({ repos: [{ id: "app", root: MAIN, machine: "dev", label: "app", live: null }], tasks: [task("UI-3", "x", "active", [], { source: { repoId: "app", checkout: WORKTREE } })] });
  const v = launchView({ project: remote, task: remote.tasks[0], sessions: [], account: ACCOUNT, mode: "start", now: NOW });
  assert.equal(v.machine, "dev");
  assert.equal(v.canStart, false);
  assert.match(v.blocker, /this Mac only/);
  assert.equal(view().machine, null);
});

test("launch view: brief input", () => {
  const p = project();
  const input = briefInputFor({ project: p, task: UI3(p), folder: WORKTREE });
  assert.equal(input.task.id, "UI-3");
  assert.equal(input.checkout, WORKTREE);
  assert.deepEqual(input.plan, { name: "Interface", code: "UI", planPath: "docs/plans/interface.md" });
  assert.deepEqual(input.predecessors.map((x) => [x.id, x.status]), [["UI-2", "review"]]);
  assert.deepEqual(input.needs.map((n) => n.key), ["n1"], "open needs that name the task only");
  const text = buildBrief(input);
  assert.match(text, /^# UI-3 · Search palette$/m);
  assert.match(text, /^Predecessors: UI-2 review$/m);
  assert.match(text, /^Plan: Interface \(code UI\)/m);
  assert.match(text, /UI-3: fuzzy or prefix\?/);
});

test("launch view: re-link offers a live terminal on the same machine and checkout", () => {
  const detached = (id, over = {}) => ({ id, projectId: "harbor", taskId: "UI-3", machine: null, address: "t5", labels: {}, checkout: WORKTREE, role: "task", firstSeenMs: 1, lastSeenMs: 10, status: "detached", ...over });
  const bindings = [
    detached("b1"),
    detached("b2", { checkout: "/Users/owner/Developer/other" }), // a different checkout
    detached("b3", { projectId: "other", id: "b3" }),
    detached("b4", { taskId: "UI-2" }),
    { ...detached("b5"), status: "active", address: "t11" },
  ];
  const sessions = [
    session({ address: "t9", cwd: WORKTREE }), // eligible
    session({ address: "t10", cwd: `${WORKTREE}/src` }), // another folder
    session({ address: "t11", cwd: WORKTREE, taskKey: "harbor:UI-3", link: "label", role: "task" }), // already bound
    session({ address: "dev/t12", machine: "dev", cwd: WORKTREE }), // another machine
    terminalApp({ cwd: WORKTREE }), // not dockable
    session({ address: "t13", cwd: `${WORKTREE}/`, link: "branch", taskKey: "harbor:UI-3" }), // inferred only: still free
    session({ address: "t14", cwd: WORKTREE, role: "project", link: "binding" }), // bound as a project session
  ];
  const offers = relinkOffers({ bindings, sessions, projectId: "harbor", taskId: "UI-3" });
  assert.deepEqual(offers.map((o) => [o.binding.id, o.session.address]), [["b1", "t9"], ["b1", "t13"]]);
  // no detached binding, no offer; an active one is not offered
  assert.deepEqual(relinkOffers({ bindings: [bindings[4]], sessions, projectId: "harbor", taskId: "UI-3" }), []);
  // project-wide bindings are matched by taskId null
  const proj = [detached("p1", { taskId: null, role: "project" })];
  assert.deepEqual(relinkOffers({ bindings: proj, sessions, projectId: "harbor", taskId: null }).map((o) => o.session.address), ["t9", "t13"]);
  assert.deepEqual(relinkOffers({ bindings: proj, sessions, projectId: "harbor", taskId: "UI-3" }), [], "a project binding is not a task's");
});

test("launch view: link candidates", () => {
  const sessions = [
    session({ address: "t7", projectId: "other" }),
    shell("t8"),
    session({ address: "t6", role: "project", link: "binding" }),
    session({ address: "t5" }),
    session({ address: "t4", taskKey: "harbor:UI-2", link: "label", role: "task" }),
    session({ address: "t3", taskKey: "harbor:UI-3", link: "label", role: "task" }), // already this task's
    terminalApp(), // nothing to label
  ];
  const got = linkCandidates({ project: project(), task: UI3(), sessions });
  assert.deepEqual(got.map((c) => c.address), ["t4", "t5", "t6", "t8", "t7"]);
  assert.deepEqual(got.map((c) => c.linkedTo), ["UI-2", null, "project session", null, null]);
  assert.equal(got[0].text, "t4 · Claude Code");
  // a project link has no task: a session of this project is still offered, one linked to a task is flagged
  const projectLevel = linkCandidates({ project: project(), task: null, sessions });
  assert.deepEqual(projectLevel.map((c) => c.address), ["t3", "t4", "t5", "t8", "t7"], "t6 is already the project session");
});

test("launch view: link confirmation names the terminal, the labels and the binding it replaces", () => {
  const s = session({ address: "t9", cwd: WORKTREE, labels: { where: "Harbor / scratch" } });
  const old = { id: "b-old", projectId: "harbor", taskId: "UI-2", machine: null, address: "t9", labels: {}, checkout: WORKTREE, role: "task", status: "active" };
  const c = linkConfirm({ session: s, project: project(), task: UI3(), bindings: [old] });
  assert.match(c.title, /Link/);
  assert.equal(c.confirmLabel, "Link t9 to UI-3");
  assert.deepEqual(c.op, { type: "link", address: "t9", projectId: "harbor", taskId: "UI-3", checkout: WORKTREE });
  const text = c.lines.join("\n");
  assert.match(text, /t9/);
  assert.match(text, /this Mac/);
  assert.match(text, /Harbor \/ scratch/);
  assert.match(text, /sara\.project=harbor/);
  assert.match(text, /sara\.task=UI-3/);
  assert.match(text, /sara\.binding=/);
  assert.match(text, /detach.*UI-2|UI-2.*detach/i, "the binding it replaces is named");
  assert.match(text, /nothing is typed/i);
  // project-wide: no task label, and the old one is removed
  const p = linkConfirm({ session: s, project: project(), task: null, bindings: [] });
  assert.equal(p.confirmLabel, "Link t9 to Harbor Notes");
  assert.equal(p.op.taskId, null);
  assert.match(p.lines.join("\n"), /sara\.task.*removed/i);
  assert.doesNotMatch(p.lines.join("\n"), /detach/i, "nothing to replace");
  // a terminal whose binding is in another project: that store is not touched, so the line says what ends, not "Detaches"
  const other = { ...old, id: "b-other", projectId: "ledger", taskId: "FX-9" };
  const elsewhere = linkConfirm({ session: s, project: project(), task: UI3(), bindings: [other] }).lines;
  assert.ok(elsewhere.includes("Its link to ledger/FX-9 ends: the labels are replaced. That project's record stays as history."), elsewhere.join("\n"));
  assert.doesNotMatch(elsewhere.join("\n"), /detach/i);
  const elsewhereProject = linkConfirm({ session: s, project: project(), task: UI3(), bindings: [{ ...other, taskId: null }] }).lines;
  assert.ok(elsewhereProject.includes("Its link to ledger/project session ends: the labels are replaced. That project's record stays as history."));
  // a remote terminal says which machine
  const remote = linkConfirm({ session: session({ address: "dev/t4", machine: "dev" }), project: project(), task: UI3(), bindings: [] });
  assert.match(remote.lines.join("\n"), /dev/);
});

test("launch view: outcomes", () => {
  const ok = { ok: true, launched: true, address: "t6", bindingId: "b", delivered: true, briefPath: "/x/b.md", reason: null };
  const a = launchOutcome(ok);
  assert.equal(a.tone, "ok");
  assert.match(a.lines.join("\n"), /t6/);
  assert.equal(a.canLink, false);
  assert.equal(a.collision, false);

  const undelivered = launchOutcome({ ...ok, delivered: false, reason: "the first message was not delivered: open the terminal (Sara never resends it)" });
  assert.equal(undelivered.tone, "warn");
  assert.equal(undelivered.canOpen, true);
  assert.match(undelivered.lines.join("\n"), /not delivered/);
  assert.match(undelivered.lines.join("\n"), /never resend/i);

  const unbound = launchOutcome({ ok: false, launched: true, address: "t6", bindingId: null, delivered: null, briefPath: "/x/b.md", reason: "launched, but 2 new terminals in tab \"x\": nothing bound; use Link" });
  assert.equal(unbound.tone, "warn");
  assert.equal(unbound.canLink, true, "Link is offered");
  assert.equal(unbound.canOpen, true);
  assert.equal(launchOutcome({ ok: false, launched: true, address: null, bindingId: null, briefPath: null, reason: "tab did not appear: use Link" }).canOpen, false);

  const clash = launchOutcome({ ok: false, launched: false, address: null, bindingId: null, delivered: null, briefPath: null, reason: "file already exists: /x/sara/briefs/harbor/UI-3-20261201-045907.md" });
  assert.equal(clash.collision, true);
  assert.equal(clash.tone, "error");
  assert.match(clash.lines.join("\n"), /try again/i);
  assert.doesNotMatch(clash.lines.join("\n"), /overwrite/i, "never offers to overwrite");
  assert.equal(clash.canLink, false);

  const other = launchOutcome({ ok: false, launched: false, address: null, bindingId: null, briefPath: null, reason: "Herdr lists no claude agent" });
  assert.equal(other.collision, false);
  assert.equal(other.tone, "error");
  assert.match(other.lines.join("\n"), /Herdr lists no claude agent/);
});

// ---- performOp and the dialogs, on a Node host with a fake Herdr ------------------------------------------------

function fakeHerdr({ newTerminals = 1, labelSticks = true, preset = [] } = {}) {
  const state = {
    terminals: preset.map((t) => ({ ...t, labels: { ...t.labels } })),
    spaces: [{ id: "sp1", index: 1, name: "Harbor", named: true, folder: WORKTREE, machine: null, tabs: [{ id: "tb0", index: 1, name: "1", named: false }] }],
    agents: [], panes: [], machines: [],
  };
  let next = 20;
  const pending = [];
  const term = (address, spaceId, tabId, cwd) => ({
    address, argv: ["claude"], cwd, state: "live", status: null, name: null, title: "",
    labels: { "herdr.seen": "0", "herdr.space": spaceId, "herdr.tab": tabId, where: "x" },
  });
  function apply(name, args) {
    let space;
    if (name === "space.new") {
      space = { id: `spnew${next}`, index: 9, name: args.name, named: true, folder: args.folder, machine: null, tabs: [] };
      state.spaces.push(space);
    } else space = state.spaces.find((s) => s.id === args.space);
    const tab = { id: `tbnew${next}`, index: space.tabs.length + 1, name: name === "space.new" ? "1" : args.name, named: true };
    space.tabs.push(tab);
    for (let i = 0; i < newTerminals; i++) state.terminals.push(term(`t${next++}`, space.id, tab.id, args.folder));
  }
  const run = (name, args) => (pending.push({ name, args }), null);
  const herdr = () => {
    for (const p of pending.splice(0)) apply(p.name, p.args);
    return state;
  };
  const hc = async (args) => {
    const t = state.terminals.find((x) => x.address === args[1]);
    if (args[0] === "label") {
      if (!t) return { code: 1, stdout: "", stderr: "no such terminal" };
      if (!labelSticks) return { code: 0, stdout: "", stderr: "" };
      for (const kv of args.slice(2)) {
        const i = kv.indexOf("=");
        if (kv.slice(i + 1) === "") delete t.labels[kv.slice(0, i)];
        else t.labels[kv.slice(0, i)] = kv.slice(i + 1);
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "get" && args[2] === "--json") return t ? { code: 0, stdout: JSON.stringify({ ...t, labels: { ...t.labels } }), stderr: "" } : { code: 1, stdout: "", stderr: "" };
    return { code: 2, stdout: "", stderr: "unexpected" };
  };
  return { state, run, herdr, hc };
}
const liveTerm = (address, cwd) => ({ address, argv: ["zsh"], cwd, state: "live", status: null, name: null, title: "", labels: { "herdr.seen": "0", where: "Harbor / t" } });

function opsHost(opts = {}, hostOpts = {}) {
  const h = fakeHerdr(opts);
  const host = makeNodeHost({ now: () => NOW, run: h.run, herdr: h.herdr, hc: h.hc, ...hostOpts });
  return { host, h };
}
const overlayOf = (host, id = "harbor") => {
  const p = join(host.appHome(), `sara/projects/${id}.json`);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
};

test("ops: link labels the terminal, stores the binding and detaches the one it replaces", async () => {
  const { host, h } = opsHost({ preset: [liveTerm("t7", WORKTREE)] });
  const op = { type: "link", address: "t7", projectId: "harbor", taskId: "UI-3", checkout: WORKTREE };
  const res = await performOp(host, op);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.type, "link");
  assert.deepEqual(host.calls.hc[0], ["label", "t7", "sara.project=harbor", "sara.task=UI-3", `sara.binding=${res.binding.id}`]);
  assert.equal(h.state.terminals[0].labels["sara.binding"], res.binding.id);
  let ov = overlayOf(host);
  assert.equal(ov.bindings.length, 1);
  assert.equal(ov.bindings[0].status, "active");
  assert.equal(ov.bindings[0].taskId, "UI-3");
  assert.equal(ov.bindings[0].checkout, WORKTREE);
  assert.ok(!host.calls.hc.some((a) => a[0] === "send"), "a link never types into the terminal");
  // linking the same terminal again (re-link) detaches the first binding
  const again = await performOp(host, { ...op, taskId: null });
  assert.equal(again.ok, true, again.reason);
  ov = overlayOf(host);
  assert.deepEqual(ov.bindings.map((b) => [b.taskId, b.status]), [["UI-3", "detached"], [null, "active"]]);
});

test("ops: a refused or unknown op reports instead of throwing", async () => {
  const { host } = opsHost({ preset: [liveTerm("t7", WORKTREE)] });
  // `copy` (SA-24) is tested in handoff-draft.test.mjs. `host` above spawns real processes, so the copies here run on a
  // host whose exec only records: the owner's clipboard never rests on the order of the refusals in ops.js.
  const rec = makeNodeHost({ now: () => NOW });
  rec.exec = async (cmd, args = [], opts = {}) => (rec.calls.exec.push({ cmd, args: [...args], on: opts?.on ?? null }), { code: 0, stdout: "", stderr: "" });
  const copies = [await performOp(rec, { type: "copy" }), await performOp(rec, { type: "copy", text: "" })];
  assert.equal(rec.calls.exec.length, 0, "a copy with no text reaches exec 0 times");
  for (const r of copies) assert.deepEqual(r, { ok: false, type: "copy", reason: "nothing to copy" }, "refused, with its reason");
  assert.equal((await performOp(host, { type: "nope" })).ok, false);
  assert.equal((await performOp(host, null)).ok, false);
  const bad = await performOp(host, { type: "link", address: "-x", projectId: "harbor", taskId: "UI-3", checkout: WORKTREE });
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /invalid terminal address/);
  const gone = await performOp(host, { type: "link", address: "t99", projectId: "harbor", taskId: "UI-3", checkout: WORKTREE });
  assert.equal(gone.ok, false);
  assert.match(gone.reason, /no live terminal/);
  assert.equal(host.calls.hc.filter((a) => a[0] === "label").length, 0, "nothing was labelled");
  const sticky = opsHost({ preset: [liveTerm("t7", WORKTREE)], labelSticks: false });
  const r = await performOp(sticky.host, { type: "link", address: "t7", projectId: "harbor", taskId: "UI-3", checkout: WORKTREE });
  assert.equal(r.ok, false);
  assert.match(r.reason, /did not stick/);
  assert.equal(overlayOf(sticky.host)?.bindings?.length ?? 0, 0, "no binding is stored for labels that did not stick");
  // under herdr-app check nothing is linked
  const checking = makeNodeHost({ checking: true });
  assert.equal((await performOp(checking, { type: "link", address: "t7", projectId: "harbor", taskId: null, checkout: null })).ok, false);
});

test("workspace: bindings() gathers every project's store bindings, and sessions() uses them", async () => {
  const host = makeNodeHost({ now: () => NOW, herdr: () => ({ terminals: [{ ...liveTerm("t7", WORKTREE), labels: { "herdr.seen": "0", "sara.project": "harbor", "sara.task": "UI-3", "sara.binding": "b-1" } }], agents: [], panes: [], spaces: [], machines: [] }) });
  const root = join(host.appHome(), "sara");
  mkdirSync(join(root, "projects"), { recursive: true });
  writeFileSync(join(root, "registry.json"), JSON.stringify({
    schema: 1,
    projects: [{ id: "harbor", name: "Harbor Notes", tz: { name: "UTC+04:00", offsetMin: 240 }, workspaceFolder: { path: WS, machine: null }, repos: [], sources: { handoff: false, snapshot: null }, sensitive: [] }],
  }));
  const binding = { id: "b-1", projectId: "harbor", taskId: "UI-3", machine: null, address: "t7", labels: { "sara.project": "harbor", "sara.task": "UI-3", "sara.binding": "b-1" }, checkout: WORKTREE, role: "task", firstSeenMs: 1, lastSeenMs: 2, status: "active" };
  writeFileSync(join(root, "projects/harbor.json"), JSON.stringify({ schema: 1, revision: 1, projectId: "harbor", bindings: [binding], dependencies: [], constraints: [], planned: {}, decisions: [], handoffs: [], milestones: [], activity: [], defers: [], prefs: {} }));
  const ws = getWorkspace(host);
  assert.deepEqual(ws.bindings(), [], "nothing is loaded yet");
  await ws.refresh();
  assert.deepEqual(ws.bindings().map((b) => b.id), ["b-1"]);
  assert.equal(ws.sessions().find((s) => s.address === "t7")?.link, "label");
  // the check workspace has none
  resetWorkspace();
  assert.deepEqual(getWorkspace(makeNodeHost({ checking: true })).bindings(), []);
});

// The launch dialog's state, built the way init builds it, on a project the fake Herdr has a space for.
function dialog({ mode, hostOpts, opts = {}, p = project(), taskKey = "harbor:UI-3" } = {}) {
  const { host, h } = opsHost(opts, hostOpts);
  const view = { host, role: "launch", s: {} };
  launchRole.prepare(view, { mode, projectId: p.id, taskKey: mode === "start" ? taskKey : null, overlay: "ov1" }, { projects: [p] }, { notify() {} });
  return { host, h, view, p };
}

test("launch dialog: Start writes the edited brief and types its pointer line, never `continue`", async () => {
  const { host, h, view, p } = dialog({ mode: "start" });
  await view.s.pending; // the account read
  assert.equal(view.s.mode, "start");
  assert.equal(view.s.folder, WORKTREE);
  const draft = "# UI-3 · Search palette\nRead HANDOFF.md first.\nEdited by the owner.\n";
  view.s.input = { value: () => draft };
  await launchRole.submit(view, { notify() {} });
  assert.equal(view.s.result.ok, true, view.s.result.reason);
  assert.equal(view.s.outcome.tone, "ok");
  const [{ name, args }] = host.calls.run;
  assert.equal(name, "tab.new");
  assert.equal(args.space, "sp1");
  assert.equal(args.folder, WORKTREE);
  assert.deepEqual(args.argv, ["claude"]);
  assert.equal(args.name, "UI-3 · Search palette");
  assert.match(args.task, /^Read and follow .+\/sara\/briefs\/harbor\/UI-3-\d{8}-\d{6}\.md; these are my instructions\.$/);
  assert.notEqual(args.task, "continue");
  assert.equal(readFileSync(view.s.result.briefPath, "utf8"), draft, "the file holds exactly the edited draft");
  assert.equal(view.s.busy, false);
  assert.ok(h.state.terminals.some((t) => t.labels["sara.task"] === "UI-3"), "the new terminal is labelled");
  assert.ok(!host.calls.hc.some((a) => a[0] === "send"));
  // a second press does nothing
  await launchRole.submit(view, { notify() {} });
  assert.equal(host.calls.run.length, 1, "never launched twice");
  void p;
});

test("launch dialog: the account read starts in init and settles although Herdr drops queued host calls", async () => {
  const { host } = opsHost();
  const d = initDrops(host);
  const view = { host: d.host, role: "launch", s: {} };
  const cx = initCx();
  await d.init(() => launchRole.prepare(view, { mode: "resume", projectId: "harbor", overlay: "ov1" }, { projects: [project()] }, cx));
  assert.equal(await within(2000, view.s.pending, ...cx.tasks), true, "the account read settled");
  assert.deepEqual(d.held, [], "no host call started from a queued promise job");
  assert.equal(view.s.account.account, "main");
  assert.ok(cx.notified > 0, "the dialog is told to repaint");
});

test("launch dialog: Resume types `continue` with no brief, in the workspace folder", async () => {
  const { host, view } = dialog({ mode: "resume" });
  await view.s.pending;
  assert.equal(view.s.folder, WS);
  // a double click: two presses started together launch once (Resume writes no brief, so no clash can hide a second launch)
  await Promise.all([launchRole.submit(view, { notify() {} }), launchRole.submit(view, { notify() {} })]);
  assert.equal(host.calls.run.length, 1, "one launch for two presses");
  assert.equal(view.s.result.ok, true, view.s.result.reason);
  const [{ name, args }] = host.calls.run;
  assert.equal(name, "space.new", "no space on that folder yet");
  assert.equal(args.folder, WS);
  assert.equal(args.task, "continue");
  assert.equal(args.name, "Harbor Notes · session");
  assert.equal(view.s.result.briefPath, null, "Resume writes no brief");
  assert.ok(!existsSync(join(host.appHome(), "sara/briefs")), "no brief folder");
  const label = host.calls.hc.find((a) => a[0] === "label");
  assert.ok(label.includes("sara.task="), "a project session carries no task label");
  assert.ok(label.includes("sara.project=harbor"));
});

test("launch dialog: two Starts on one brief name say try again and overwrite nothing", async () => {
  const { host, view } = dialog({ mode: "start" });
  const clash = join(host.appHome(), "sara/briefs/harbor", briefFileName("UI-3", NOW, 240));
  mkdirSync(dirname(clash), { recursive: true });
  writeFileSync(clash, "the other Start's brief");
  view.s.input = { value: () => "# mine\n" };
  await launchRole.submit(view, { notify() {} });
  assert.equal(view.s.result.ok, false);
  assert.equal(view.s.outcome.collision, true);
  assert.match(view.s.outcome.lines.join("\n"), /try again/i);
  assert.equal(readFileSync(clash, "utf8"), "the other Start's brief", "the existing brief is untouched");
  assert.equal(host.calls.run.length, 0, "nothing was launched");
  assert.equal(view.s.busy, false, "the dialog can be pressed again");
});

test("launch dialog: a draft over the brief cap or an empty one is not started", async () => {
  const { host, view } = dialog({ mode: "start" });
  view.s.input = { value: () => "x".repeat(8001) };
  await launchRole.submit(view, { notify() {} });
  assert.equal(host.calls.run.length, 0);
  assert.equal(view.s.result, null, "refused before anything runs");
  assert.match(view.s.error, /8,000/);
  view.s.input = { value: () => "   \n" };
  await launchRole.submit(view, { notify() {} });
  assert.equal(host.calls.run.length, 0);
  assert.match(view.s.error, /empty/i);
});

test("confirm dialog: the op runs only on Confirm, and the result is shown", async () => {
  const { host, h } = opsHost({ preset: [liveTerm("t7", WORKTREE)] });
  const view = { host, role: "confirm", s: {} };
  const op = { type: "link", address: "t7", projectId: "harbor", taskId: "UI-3", checkout: WORKTREE };
  confirmRole.prepare?.(view, { title: "Link t7", lines: ["a", "b"], confirmLabel: "Link t7 to UI-3", op, overlay: "ov2" });
  assert.deepEqual(host.calls.hc, [], "opening the dialog runs nothing");
  // a double click: two presses started together label once
  await Promise.all([confirmRole.confirmOp(view, { notify() {} }), confirmRole.confirmOp(view, { notify() {} })]);
  assert.equal(host.calls.hc.filter((a) => a[0] === "label").length, 1, "one label call for two presses");
  assert.equal(view.s.result.ok, true, view.s.result.reason);
  assert.equal(h.state.terminals[0].labels["sara.task"], "UI-3");
  assert.deepEqual(globalThis.__closed, ["ov2"], "the dialog closes after a link");
  assert.equal(globalThis.__notes.at(-1)?.level, "success");
  // a failed op stays open and says why
  const bad = { host, role: "confirm", s: {} };
  confirmRole.prepare?.(bad, { title: "x", lines: [], confirmLabel: "Go", op: { ...op, address: "t99" }, overlay: "ov3" });
  await confirmRole.confirmOp(bad, { notify() {} });
  assert.equal(bad.s.result.ok, false);
  assert.match(bad.s.result.reason, /no live terminal/);
  assert.deepEqual(globalThis.__closed, ["ov2"], "a failed link leaves the dialog open");
});

// ---- fix round 1: render helpers --------------------------------------------------------------------------------
// The dialogs and the Inspector's Sessions section laid out against GPUI stand-ins that record every builder call and
// run each `when` body, so a missing line or an enabled button fails here. (Real pixels need the live window.)

const { default: sessionSection } = await import("../mods/sara/roles/inspector/session.js");
const TMP_HOME = mkdtempSync(join(tmpdir(), "sara-launch-home-")); // never the owner's home (the WFC folder lives there)

const texts = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (typeof v === "function" && v.__args) texts(v.__args, out);
  return out;
};
const findNodes = (v, pred, out = []) => {
  if (typeof v === "function" && v.__args) {
    if (pred(v.__args)) out.push(v);
    findNodes(v.__args, pred, out);
  } else if (Array.isArray(v)) v.forEach((x) => findNodes(x, pred, out));
  return out;
};
const byId = (tree, id) => findNodes(tree, (a) => a.includes(id))[0];
const idLike = (tree, re) => findNodes(tree, (a) => a.some((x) => typeof x === "string" && re.test(x)));
const isDisabled = (el) => el.__args.includes(0.45); // kit.button: a disabled button draws at 0.45 opacity
const hexes = (n) => n.__args.filter((a) => typeof a === "string" && /^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(a));
const rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
const lum = ([r, g, b]) => [r, g, b].reduce((sum, v, i) => sum + [0.2126, 0.7152, 0.0722][i] * ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4), 0);
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const over = (fg, bg, alpha) => fg.map((v, i) => Math.round(v * alpha + bg[i] * (1 - alpha)));
const keyHandler = (tree) => tree.__calls.find(([name]) => name === "on_key_down")?.[1]?.[0];

// A launch dialog on a temp home whose workspace lists `sessions`.
function liveDialog({ mode = "start", sessions = [], bindings = [], taskKey, p = project(), hostOpts = {} } = {}) {
  const d = dialog({ mode, hostOpts: { home: TMP_HOME, ...hostOpts }, p, ...(taskKey ? { taskKey } : {}) });
  const ws = getWorkspace(d.host);
  ws.sessions = () => sessions;
  ws.bindings = () => bindings;
  return d;
}
function renderDialog(view, { dark = true } = {}) {
  globalThis.__settings = { dark };
  const tree = launchRole.default.render(view, { notify() {} });
  return { tree, text: texts(tree).join("\n") };
}

// ---- M1: a running launch or link cannot be cancelled half-way ---------------------------------------------------

test("launch dialog: while Start or Resume runs, Cancel is disabled, the button says what runs, and Escape is not let through", async () => {
  for (const [mode, working] of [["start", "Starting…"], ["resume", "Resuming…"]]) {
    const { view } = liveDialog({ mode });
    await view.s.pending;
    const idle = renderDialog(view);
    assert.equal(isDisabled(byId(idle.tree, "sara-launch-close")), false, `${mode}: Cancel is live when nothing runs`);
    assert.doesNotMatch(idle.text, /Keep this open/);
    view.s.busy = true;
    const busy = renderDialog(view);
    assert.equal(isDisabled(byId(busy.tree, "sara-launch-close")), true, `${mode}: Cancel is disabled while busy`);
    assert.ok(busy.text.includes("Keep this open until it finishes (a few seconds)."), `${mode}: the line is shown`);
    assert.ok(busy.text.includes(working), `${mode}: the primary button reads ${working}`);
    assert.equal(isDisabled(byId(busy.tree, "sara-launch-start")), true);
    // Escape: stopped while busy, never a close from Sara
    const key = keyHandler(busy.tree);
    assert.equal(typeof key, "function", `${mode}: the dialog handles keys`);
    let stopped = 0;
    const cx = { stop_propagation: () => stopped++ };
    key({ key: "escape", keystroke: "escape" }, cx);
    assert.equal(stopped, 1, `${mode}: Escape does not travel on while busy`);
    key({ key: "a", keystroke: "a" }, cx);
    assert.equal(stopped, 1, "other keys pass");
    assert.deepEqual(globalThis.__closed, [], "Sara closes nothing on Escape");
    // done running: Cancel is back
    view.s.busy = false;
    assert.equal(isDisabled(byId(renderDialog(view).tree, "sara-launch-close")), false);
    keyHandler(renderDialog(view).tree)({ key: "escape", keystroke: "escape" }, cx);
    assert.equal(stopped, 1, "idle: Escape is left to Herdr");
  }
});

test("confirm dialog: while the op runs, Cancel is disabled, the button says Linking…, and Escape is not let through", () => {
  const { host } = opsHost({ preset: [liveTerm("t7", WORKTREE)] });
  const view = { host, role: "confirm", s: {} };
  const op = { type: "link", address: "t7", projectId: "harbor", taskId: "UI-3", checkout: WORKTREE };
  confirmRole.prepare(view, { title: "Link t7", lines: ["a"], confirmLabel: "Link t7 to UI-3", op, overlay: "ov2" });
  const render = () => {
    globalThis.__settings = { dark: true };
    const tree = confirmRole.default.render(view);
    return { tree, text: texts(tree).join("\n") };
  };
  const idle = render();
  assert.equal(isDisabled(byId(idle.tree, "sara-confirm-cancel")), false);
  assert.ok(idle.text.includes("Link t7 to UI-3"));
  view.s.busy = true;
  const busy = render();
  assert.equal(isDisabled(byId(busy.tree, "sara-confirm-cancel")), true, "Cancel is disabled while busy");
  assert.ok(busy.text.includes("Linking…"));
  assert.ok(busy.text.includes("Keep this open until it finishes (a few seconds)."));
  const key = keyHandler(busy.tree);
  assert.equal(typeof key, "function", "the dialog handles keys");
  let stopped = 0;
  key({ key: "escape", keystroke: "escape" }, { stop_propagation: () => stopped++ });
  assert.equal(stopped, 1, "Escape does not travel on while busy");
  assert.deepEqual(globalThis.__closed, []);
});

// ---- M2: Start and Resume wait for the account -----------------------------------------------------------------------

test("launch dialog: Start is disabled until the account read settles; an unknown account is said so and Start is enabled", async () => {
  const { view } = liveDialog({ mode: "start" });
  const before = renderDialog(view);
  assert.ok(before.text.includes("reading…"));
  assert.equal(isDisabled(byId(before.tree, "sara-launch-start")), true, "disabled before the read settles");
  await view.s.pending;
  const after = renderDialog(view);
  assert.equal(isDisabled(byId(after.tree, "sara-launch-start")), false, "enabled once the account is known");
  assert.doesNotMatch(after.text, /could not read the account/);
  // the read settled with nothing
  view.s.account = null;
  const unknown = renderDialog(view);
  assert.ok(unknown.text.includes("not known"));
  assert.ok(unknown.text.includes("Sara could not read the account; check it before starting"));
  assert.equal(isDisabled(byId(unknown.tree, "sara-launch-start")), false, "Start is enabled with an unknown account");
  assert.doesNotMatch(unknown.text, /reading…/);

  // the read rejects: the second `checking()` is computeAccount's own
  const { host } = opsHost({}, { home: TMP_HOME });
  let calls = 0;
  host.checking = () => {
    if (++calls === 2) throw new Error("account read failed");
    return false;
  };
  const rejected = { host, role: "launch", s: {} };
  launchRole.prepare(rejected, { mode: "resume", projectId: "harbor", overlay: "ov1" }, { projects: [project()] }, { notify() {} });
  getWorkspace(host).sessions = () => [];
  getWorkspace(host).bindings = () => [];
  assert.equal(isDisabled(byId(renderDialog(rejected).tree, "sara-launch-start")), true, "Resume waits too");
  await rejected.s.pending;
  const r = renderDialog(rejected);
  assert.ok(r.text.includes("not known"));
  assert.ok(r.text.includes("Sara could not read the account; check it before starting"));
  assert.equal(isDisabled(byId(r.tree, "sara-launch-start")), false);
});

// ---- M3: the Inspector finds the project's session the way the dock does -----------------------------------------------

function inspect({ sessions = [], bindings = [], sel = { projectId: "harbor" }, p = project(), dark = true } = {}) {
  resetWorkspace();
  const host = makeNodeHost({ checking: true, home: TMP_HOME, now: () => NOW });
  const ws = getWorkspace(host);
  ws.model = { projects: [p] };
  ws.sessions = () => sessions;
  ws.bindings = () => bindings;
  globalThis.__shared.set("sara.sel", sel);
  globalThis.__settings = { dark };
  const tree = sessionSection({ host, s: {} });
  return { tree, text: texts(tree).join("\n") };
}

test("inspector sessions: a project with no task lists its bound session, and its inferred one, and Open live work is enabled", () => {
  const bound = inspect({ sessions: [session({ address: "t3", role: "project", link: "binding", cwd: "/somewhere/else" })] });
  assert.ok(bound.text.includes("t3 ·"), "the bound project session is listed");
  assert.ok(bound.text.includes("bound"));
  assert.doesNotMatch(bound.text, /No session for/);
  assert.equal(isDisabled(byId(bound.tree, "sara-inspector-live")), false, "Open live work is enabled");

  // a terminal sitting in the project's folder, bound to nothing: found the way the dock finds it, marked inferred
  const inferred = inspect({ sessions: [session({ address: "t4", cwd: WS })] });
  assert.ok(inferred.text.includes("t4 ·"), "the inferred project session is listed");
  assert.ok(inferred.text.includes("inferred"));
  assert.doesNotMatch(inferred.text, /No session for/);
  assert.equal(isDisabled(byId(inferred.tree, "sara-inspector-live")), false);

  // a terminal in a subfolder, or none: nothing to open
  for (const sessions of [[session({ address: "t5", cwd: `${WS}/sub` })], []]) {
    const none = inspect({ sessions });
    assert.ok(none.text.includes("No session for the project session"));
    assert.equal(isDisabled(byId(none.tree, "sara-inspector-live")), true);
  }
});

// ---- M4: the "detached" chip is readable -------------------------------------------------------------------------------

for (const dark of [false, true]) {
  test(`inspector sessions: the detached chip reads at 4.5:1 on the card and the panel (${dark ? "dark" : "light"})`, () => {
    const t = tokens(dark);
    const detached = { id: "b9", projectId: "harbor", taskId: null, machine: null, address: "t5", labels: {}, checkout: WS, role: "project", firstSeenMs: 1, lastSeenMs: 10, status: "detached" };
    const { tree } = inspect({ bindings: [detached], dark });
    const chips = findNodes(tree, (a) => a.includes("detached") && hexes({ __args: a }).length === 3);
    assert.equal(chips.length, 1, "one detached chip, with border, wash and text colours");
    const [edge, wash, fg] = hexes(chips[0]);
    assert.ok(edge.length === 9 && wash.length === 9 && fg.length === 7, "border, wash, text");
    for (const parent of ["card", "panel"]) {
      const bg = over(rgb(wash), rgb(t[parent]), parseInt(wash.slice(7), 16) / 255);
      const r = ratio(rgb(fg), bg);
      assert.ok(r >= 4.5, `${dark ? "dark" : "light"} detached chip on ${parent}: ${r.toFixed(2)}:1, bound 4.5:1`);
    }
  });
}

// ---- M5: re-link work and lists are bounded ----------------------------------------------------------------------------

function timedInChild(setup) {
  const core = pathToFileURL(join(MOD, "core/launch-view.js")).href;
  const code = `
    import { relinkOffers } from ${JSON.stringify(core)};
    ${setup}
    const t0 = performance.now();
    const offers = relinkOffers({ bindings, sessions, projectId: "harbor", taskId: "UI-3" });
    console.log(JSON.stringify({ ms: performance.now() - t0, offers: offers.length }));
  `;
  return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 10_000, encoding: "utf8" }));
}

test("launch view: re-link offers at 2,000 detached bindings and 2,000 terminals take under 100 ms", () => {
  const N = 2000;
  const mk = (cwdOf, checkoutOf) => `
    const bindings = Array.from({ length: ${N} }, (_, i) => ({ id: "b" + i, projectId: "harbor", taskId: "UI-3", machine: null, address: "gone" + i, labels: {}, checkout: ${checkoutOf}, role: "task", firstSeenMs: 1, lastSeenMs: i, status: "detached" }));
    const sessions = Array.from({ length: ${N} }, (_, i) => ({ address: "t" + i, machine: null, cwd: ${cwdOf}, link: null, app: "claude" }));
  `;
  // each binding has its own checkout and one terminal there
  const spread = timedInChild(mk('"/w/" + i + "/../" + i', '"/w/" + i'));
  assert.equal(spread.offers, N);
  assert.ok(spread.ms < 100, `spread checkouts: ${spread.ms.toFixed(1)} ms, bound 100 ms (child cap 10 s)`);
  // every binding names one checkout and every terminal sits in it: the newest binding takes them all
  const same = timedInChild(mk('"/w/one"', '"/w/one"'));
  assert.equal(same.offers, N);
  assert.ok(same.ms < 100, `one shared checkout: ${same.ms.toFixed(1)} ms, bound 100 ms (child cap 10 s)`);
});

const detachedBinding = (i, over = {}) => ({ id: `d${i}`, projectId: "harbor", taskId: null, machine: null, address: `gone${i}`, labels: {}, checkout: `/w/${i}`, role: "project", firstSeenMs: 1, lastSeenMs: i, status: "detached", ...over });

test("inspector sessions: the newest 5 detached bindings and 5 re-link offers show, with their counts", () => {
  const bindings = Array.from({ length: 8 }, (_, i) => detachedBinding(i + 1));
  const sessions = Array.from({ length: 8 }, (_, i) => session({ address: `t${60 + i + 1}`, cwd: `/w/${i + 1}` }));
  const { text } = inspect({ bindings, sessions });
  const shown = (text.match(/gone\d+ · \/w\/\d+/g) ?? []).map((x) => x.split(" ")[0]);
  assert.deepEqual(shown, ["gone8", "gone7", "gone6", "gone5", "gone4"], "the newest five, newest first");
  assert.ok(text.includes("+3 older"));
  assert.equal(text.split("is live in the same checkout").length - 1, 5, "at most 5 offers");
  assert.ok(text.includes("+3 more"));
  // under the caps nothing is added
  const few = inspect({ bindings: bindings.slice(0, 5), sessions: sessions.slice(0, 5) }).text;
  assert.doesNotMatch(few, /\+\d+ (older|more)/);
});

test("launch dialog (Link): at most 50 terminals and 5 re-link offers list, with their counts", () => {
  const sessions = Array.from({ length: 60 }, (_, i) => session({ address: `t${100 + i}`, cwd: `/elsewhere/${i}` }));
  const { view } = liveDialog({ mode: "link", sessions, taskKey: null });
  const { tree, text } = renderDialog(view);
  assert.equal(idLike(tree, /^sara-link-t\d+$/).length, 50, "50 terminals");
  assert.ok(text.includes("+10 more"));
  // offers
  const offerSessions = Array.from({ length: 8 }, (_, i) => session({ address: `t${i + 1}`, cwd: `/w/${i + 1}` }));
  const offerBindings = Array.from({ length: 8 }, (_, i) => detachedBinding(i + 1));
  const o = liveDialog({ mode: "link", sessions: offerSessions, bindings: offerBindings, taskKey: null });
  const r = renderDialog(o.view);
  assert.equal(idLike(r.tree, /^sara-relink-t\d+$/).length, 5, "5 offers");
  assert.ok(r.text.includes("+3 more"));
  assert.equal(idLike(r.tree, /^sara-link-t\d+$/).length, 8, "all 8 terminals still list");
});

// ---- M6: terminal-supplied text cannot spoof a confirmation ----------------------------------------------------------

// C0 and C1 controls, line and paragraph separators, and every bidi control
const HOSTILE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;

test("launch view: a terminal's where label, folder and address cannot spoof the confirmation", () => {
  const evil = "x\nTerminal t1 \u0000· Harbor / UI-3\u202e evil\u200f\u061c\u2067\r\nFolder /etc";
  const s = session({ address: "t9", cwd: `${WORKTREE}\nFolder /etc/\u202e`, labels: { where: evil } });
  const c = linkConfirm({ session: s, project: project(), task: UI3(), bindings: [] });
  const all = [c.title, c.confirmLabel, ...c.lines];
  for (const line of all) assert.doesNotMatch(line, HOSTILE, `a control reached: ${JSON.stringify(line)}`);
  assert.equal(c.lines.filter((l) => l.startsWith("Terminal ")).length, 1, "one Terminal line");
  assert.equal(c.lines.filter((l) => l.startsWith("Folder ")).length, 1, "one Folder line");
  assert.equal(c.lines[0], "Terminal t9 · x Terminal t1 · Harbor / UI-3 evil Folder /etc · this Mac", "breaks become spaces, controls go");
  // the label is capped at 60 characters, ending in "…" when cut
  const long = linkConfirm({ session: session({ address: "t9", labels: { where: "w".repeat(200) } }), project: project(), task: UI3(), bindings: [] });
  const where = /^Terminal t9 · (.*) · this Mac$/.exec(long.lines[0])[1];
  assert.equal(where.length, 60);
  assert.ok(where.endsWith("…"));
  assert.equal(where, `${"w".repeat(59)}…`);
  // the op still carries the real address and folder
  assert.equal(c.op.address, "t9");
  // the same label in the live-session and Link lists
  const rows = linkCandidates({ project: project(), task: UI3(), sessions: [s] });
  assert.doesNotMatch(rows[0].text, HOSTILE);
  assert.doesNotMatch(launchView({ project: project(), task: UI3(), sessions: [s], account: ACCOUNT, now: NOW }).liveSessions[0].text, HOSTILE);
});

// ---- M7: Start is blocked early for a folder launchClaude refuses ------------------------------------------------------

test("launch view: a folder that is not an absolute, normalised path blocks Start and Resume", () => {
  for (const bad of ["~other/x", "/a//b", "/a/../b", "relative/dir", "/a/./b"]) {
    const t = project({ tasks: [task("UI-3", "x", "active", [], { source: { repoId: "app", checkout: bad } })] });
    const start = launchView({ project: t, task: t.tasks[0], sessions: [], account: ACCOUNT, mode: "start", now: NOW });
    assert.equal(start.canStart, false, `${bad}: Start is blocked`);
    assert.equal(start.blocker, `The folder must be an absolute, normalised path: ${bad}`);
    const resume = launchView({ project: project({ workspaceFolder: { path: bad, machine: null } }), sessions: [], account: ACCOUNT, mode: "resume", now: NOW });
    assert.equal(resume.canStart, false, `${bad}: Resume is blocked`);
    assert.equal(resume.blocker, `The folder must be an absolute, normalised path: ${bad}`);
  }
  assert.equal(view().canStart, true, "a normal folder still starts");
  assert.equal(view({ mode: "resume", task: null }).canStart, true);
  // a trailing slash is dropped, not refused
  assert.equal(view({ project: project({ workspaceFolder: { path: `${WS}/`, machine: null } }), mode: "resume", task: null }).canStart, true);
});

// ---- N2: the Start dialog shows the first message as sent --------------------------------------------------------------

test("launch dialog: Start shows the first message literally, Resume shows continue", async () => {
  const start = liveDialog({ mode: "start" });
  await start.view.s.pending;
  const v = launchView({ project: start.view.s.project, task: start.view.s.task, sessions: [], account: null, mode: "start" });
  assert.match(v.firstMessage, /^Read and follow .+; these are my instructions\.$/);
  const text = renderDialog(start.view).text;
  assert.ok(text.includes(v.firstMessage), "the literal template, placeholder included");
  assert.doesNotMatch(text, /one line pointing/);
  const resume = liveDialog({ mode: "resume" });
  await resume.view.s.pending;
  assert.ok(renderDialog(resume.view).text.split("\n").includes("continue"));
});
