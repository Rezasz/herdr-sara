import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeNodeHost } from "./helpers/host.mjs";
import { makeRepo, tempDir } from "./helpers/git-fixture.mjs";
import { resetWorkspace } from "../mods/sara/adapters/workspace.js";
import { sendLine } from "../mods/sara/adapters/send.js";
import { writeBrief } from "../mods/sara/adapters/briefs.js";
import {
  LAUNCH_POLLS,
  computeAccount,
  launchClaude,
  linkSession,
  liveProjectSessions,
} from "../mods/sara/adapters/launch.js";

const FIX = join(dirname(fileURLToPath(import.meta.url)), "fixtures/herdr");
const fixture = (name) => JSON.parse(readFileSync(join(FIX, name), "utf8"));
const SCRATCH = "sp0ee816bbcefbe1c911fc2790bce4beb3"; // space "sara-o2-scratch" on /Users/owner/Developer/sara-local
const FOLDER = "/Users/owner/Developer/sara-local";
const NOW = Date.UTC(2026, 11, 1, 4, 59, 7);
const TAB_NAME = "SA-10 · Launch, briefs, send gate";

const project = {
  id: "sara",
  name: "Sara",
  tz: { name: "UTC+04:00", offsetMin: 240 },
  tasks: [{ key: "sara:SA-10", id: "SA-10", title: "Launch, briefs, send gate", status: "active" }],
};

beforeEach(() => resetWorkspace());

// A live Herdr built from the O-2 fixtures. `run` applies launches after `delayReads` reads of herdr(); each launch
// adds `newTerminals` terminals to the new tab (and `dupTabs` extra tabs with the same name, as an owner might).
// `labelSticks: false` is an `hc label` that exits 0 and changes nothing.
function fakeHerdr({ newTerminals = 1, delayReads = 0, dupTabs = 0, firstMessage, appear = true, labelCode = 0, labelSticks = true } = {}) {
  const state = { terminals: fixture("terminals.json"), spaces: fixture("spaces.json"), agents: [], panes: [], machines: [] };
  let next = 6;
  const pending = [];
  let reads = 0;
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
    for (let d = 0; d <= dupTabs; d++) {
      const tab = { id: `tbnew${next}-${d}`, index: space.tabs.length + 1, name: name === "space.new" ? "1" : args.name, named: true };
      space.tabs.push(tab);
      const count = d === 0 ? newTerminals : 1;
      for (let i = 0; i < count; i++) state.terminals.push(term(`t${next++}`, space.id, tab.id, args.folder));
    }
  }
  const run = (name, args) => {
    if (appear) pending.push({ name, args });
    return null;
  };
  const herdr = () => {
    if (pending.length && reads++ >= delayReads) for (const p of pending.splice(0)) apply(p.name, p.args);
    return state;
  };
  const hc = async (args) => {
    const t = state.terminals.find((x) => x.address === args[1]);
    if (args[0] === "label") {
      if (!t || labelCode) return { code: labelCode || 1, stdout: "", stderr: "no such terminal" };
      if (!labelSticks) return { code: 0, stdout: "", stderr: "" };
      for (const kv of args.slice(2)) {
        const i = kv.indexOf("=");
        if (kv.slice(i + 1) === "") delete t.labels[kv.slice(0, i)];
        else t.labels[kv.slice(0, i)] = kv.slice(i + 1);
      }
      return { code: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "get" && args[2] === "--json") {
      if (!t) return { code: 1, stdout: "", stderr: "no such terminal" };
      const rec = { ...t, labels: { ...t.labels } };
      if (firstMessage !== undefined) rec.first_message = firstMessage;
      return { code: 0, stdout: JSON.stringify(rec), stderr: "" };
    }
    return { code: 2, stdout: "", stderr: "unexpected" };
  };
  return { state, run, herdr, hc };
}

function launchHost(opts = {}, hostOpts = {}) {
  const h = fakeHerdr(opts);
  const host = makeNodeHost({ now: () => NOW, run: h.run, herdr: h.herdr, hc: h.hc, ...hostOpts });
  return { host, h };
}

const overlay = (host) => {
  const p = join(host.appHome(), "sara/projects/sara.json");
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
};
const hcVerbs = (host) => host.calls.hc.map((a) => a[0]);
const startArgs = { project, taskId: "SA-10", folder: FOLDER, briefText: "# SA-10\nRead HANDOFF.md first.\n" };

test("launch: account second only by exact file", async () => {
  const host = makeNodeHost();
  const repo = makeRepo();
  mkdirSync(join(repo.dir, "sub/deeper"), { recursive: true });
  const file = join(repo.dir, ".claude/account");
  const cases = [
    [null, "main"],
    ["second", "second"],
    ["second\n", "second"],
    ["second\n\n\n", "second"],
    ["second\r\n", "main"],
    [" second", "main"],
    ["second ", "main"],
    ["Second", "main"],
    ["second\nthird", "main"],
    ["main", "main"],
    ["", "main"],
  ];
  for (const [text, want] of cases) {
    if (text !== null) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
    const got = await computeAccount(host, join(repo.dir, "sub/deeper"));
    assert.deepEqual(got, { account: want, file }, JSON.stringify(text));
  }
  // Outside git the file is read in the folder itself.
  const plain = tempDir();
  mkdirSync(join(plain, ".claude"));
  writeFileSync(join(plain, ".claude/account"), "second\n");
  assert.deepEqual(await computeAccount(host, plain), { account: "second", file: join(plain, ".claude/account") });
  // Sara only reads it.
  assert.equal(host.calls.write.length, 0);
  assert.deepEqual(readFileSync(join(plain, ".claude/account"), "utf8"), "second\n");
});

test("launch: binds only one new terminal", async () => {
  const { host, h } = launchHost();
  // A terminal that was there before the launch never counts as the new one, whatever its labels say.
  h.state.terminals.push({ address: "t50", argv: ["zsh"], cwd: FOLDER, state: "live", status: null, labels: { "herdr.space": SCRATCH, "herdr.tab": "tbnew6-0" } });
  const res = await launchClaude(host, startArgs);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.launched, true);
  assert.equal(res.address, "t6");
  // One launch, in the existing space on that folder, with the claude entry as argv and the pointer line as task.
  assert.equal(host.calls.run.length, 1);
  const { name, args } = host.calls.run[0];
  assert.equal(name, "tab.new");
  assert.equal(args.space, SCRATCH);
  assert.equal(args.folder, FOLDER);
  assert.deepEqual(args.argv, ["claude"]);
  assert.equal(args.name, TAB_NAME);
  assert.equal(args.focus, false);
  assert.equal(args.task, `Read and follow ${res.briefPath}; these are my instructions.`);
  assert.equal(readFileSync(res.briefPath, "utf8"), startArgs.briefText);
  assert.ok(res.briefPath.startsWith(join(host.appHome(), "sara/briefs/sara/SA-10-")));
  // Labelled with an argument array, then stored.
  const label = host.calls.hc.find((a) => a[0] === "label");
  assert.deepEqual(label, ["label", "t6", "sara.project=sara", "sara.task=SA-10", `sara.binding=${res.bindingId}`]);
  const ov = overlay(host);
  assert.equal(ov.bindings.length, 1);
  const b = ov.bindings[0];
  assert.equal(b.id, res.bindingId);
  assert.equal(b.address, "t6");
  assert.equal(b.projectId, "sara");
  assert.equal(b.taskId, "SA-10");
  assert.equal(b.role, "task");
  assert.equal(b.status, "active");
  assert.equal(b.checkout, FOLDER);
  assert.deepEqual(b.labels, { "sara.project": "sara", "sara.task": "SA-10", "sara.binding": res.bindingId });
  assert.equal(b.firstSeenMs, NOW);
  assert.ok(!hcVerbs(host).includes("send"));
});

test("launch: two new terminals → no bind", async () => {
  const { host } = launchHost({ newTerminals: 2 });
  const res = await launchClaude(host, startArgs);
  assert.equal(res.ok, false);
  assert.equal(res.launched, true);
  assert.equal(res.bindingId, null);
  assert.equal(res.address, null);
  assert.match(res.reason, /Link/);
  assert.ok(!hcVerbs(host).includes("label"), "nothing is labelled");
  assert.ok(!hcVerbs(host).includes("send"));
  assert.ok(!overlay(host)?.bindings?.length, "nothing is stored");
  assert.equal(host.calls.run.length, 1, "never launched twice");
});

test("launch: undelivered first message reported, never resent", async () => {
  const { host } = launchHost({ firstMessage: { sent: false, reason: "trust dialog" } });
  const res = await launchClaude(host, startArgs);
  assert.equal(res.ok, true, res.reason);
  assert.equal(res.delivered, false);
  assert.match(res.reason, /not delivered/);
  assert.ok(!hcVerbs(host).includes("send"), "never resent");
  assert.equal(host.calls.run.length, 1, "never relaunched");
  assert.ok(host.calls.hc.some((a) => a[0] === "get" && a[1] === "t6" && a[2] === "--json"));

  resetWorkspace();
  const sent = launchHost({ firstMessage: { sent: true, reason: null } });
  assert.equal((await launchClaude(sent.host, startArgs)).delivered, true);

  // No record (O-2: an argv + task tab keeps none) is "unknown", never false and never a resend.
  resetWorkspace();
  const none = launchHost();
  const r3 = await launchClaude(none.host, startArgs);
  assert.equal(r3.delivered, null);
  assert.ok(!hcVerbs(none.host).includes("send"));
});

test("launch: a taken tab name gets a unique one", async () => {
  const { host, h } = launchHost();
  h.state.spaces.find((s) => s.id === SCRATCH).tabs.push({ id: "tbold", index: 3, name: TAB_NAME, named: true });
  h.state.spaces[0].tabs.push({ id: "tbold2", index: 3, name: `${TAB_NAME} · 2`, named: true });
  const res = await launchClaude(host, startArgs);
  assert.equal(res.ok, true, res.reason);
  assert.equal(host.calls.run[0].args.name, `${TAB_NAME} · 3`);
  assert.equal(res.address, "t6");

  // A second Start while the first one's tab has not appeared yet gets another name, so both bind.
  resetWorkspace();
  const resume = { project, taskId: null, folder: FOLDER, firstMessage: "continue" };
  let second = null;
  const both = launchHost({ delayReads: 2 }, {
    run: (name, args) => {
      second ??= launchClaude(both.host, resume);
      return both.h.run(name, args);
    },
  });
  const first = await launchClaude(both.host, resume);
  const other = await second;
  assert.deepEqual(both.host.calls.run.map((c) => c.args.name), ["Sara · session", "Sara · session · 2"]);
  assert.equal(first.ok, true, first.reason);
  assert.equal(other.ok, true, other.reason);
  assert.notEqual(first.address, other.address);
});

test("launch: two tabs with the new name → no bind", async () => {
  const { host } = launchHost({ dupTabs: 1 });
  const res = await launchClaude(host, startArgs);
  assert.equal(res.ok, false);
  assert.equal(res.bindingId, null);
  assert.ok(!hcVerbs(host).includes("label"));
});

test("launch: waits a bounded time for the new tab", async () => {
  const late = launchHost({ delayReads: 2 });
  const res = await launchClaude(late.host, startArgs);
  assert.equal(res.ok, true, res.reason);
  const sleeps = late.host.calls.exec.filter((c) => c.cmd === "sleep");
  assert.ok(sleeps.length >= 1 && sleeps.length <= LAUNCH_POLLS);

  resetWorkspace();
  const never = launchHost({ appear: false });
  const r2 = await launchClaude(never.host, startArgs);
  assert.equal(r2.ok, false);
  assert.equal(r2.launched, true);
  assert.equal(never.host.calls.exec.filter((c) => c.cmd === "sleep").length, LAUNCH_POLLS);
  assert.equal(never.host.calls.run.length, 1);
  assert.ok(!hcVerbs(never.host).includes("label"));
  assert.ok(LAUNCH_POLLS <= 10);
});

test("launch: no space on the folder starts a new space", async () => {
  const folder = "/Users/owner/Projects/Elsewhere";
  const { host } = launchHost();
  const res = await launchClaude(host, { ...startArgs, folder });
  assert.equal(res.ok, true, res.reason);
  const { name, args } = host.calls.run[0];
  assert.equal(name, "space.new");
  assert.equal(args.folder, folder);
  assert.equal(args.name, TAB_NAME);
  assert.deepEqual(args.argv, ["claude"]);
  assert.equal(args.focus, false);
});

test("launch: resume types continue and binds the project", async () => {
  const { host } = launchHost();
  const res = await launchClaude(host, { project, taskId: null, folder: FOLDER, firstMessage: "continue" });
  assert.equal(res.ok, true, res.reason);
  assert.equal(host.calls.run[0].args.task, "continue");
  assert.equal(host.calls.run[0].args.name, "Sara · session");
  assert.equal(res.briefPath, null);
  assert.deepEqual(host.calls.hc.find((a) => a[0] === "label"), ["label", "t6", "sara.project=sara", "sara.task=", `sara.binding=${res.bindingId}`]);
  assert.equal(overlay(host).bindings[0].role, "project");
  assert.equal(overlay(host).bindings[0].taskId, null);
});

test("launch: refuses unsafe argv, first messages and folders", async () => {
  const bad = [
    [{ knownAgents: async () => [{ key: "claude", run: ["claude", "--dangerously-skip-permissions"], installed: true }] }, {}],
    [{ knownAgents: async () => [{ key: "claude", run: ["claude", "--model", "x"], installed: true }] }, {}],
    [{ knownAgents: async () => [{ key: "claude", run: ["claude", "--permission-mode=bypassPermissions"], installed: true }] }, {}],
    [{ knownAgents: async () => [{ key: "claude-x", run: ["claude"], installed: true }] }, {}],
    [{ knownAgents: async () => [{ key: "claude", run: ["claude"], installed: false }] }, {}],
    [{ knownAgents: async () => [{ key: "claude", run: ["zsh", "-c", "claude --dangerously-skip-permissions"], installed: true }] }, {}],
    [{ knownAgents: async () => [{ key: "claude", run: ["/bin/zsh", "-lc", "claude"], installed: true }] }, {}],
    [{ knownAgents: async () => [{ key: "claude", run: ["claude", "--fallback-model", "x"], installed: true }] }, {}],
    [{ knownAgents: async () => [{ key: "claude", run: ["claude", "--settings", '{"permissions":{"defaultMode":"bypassPermissions"}}'], installed: true }] }, {}],
    [{}, { briefText: undefined, firstMessage: "--dangerously-skip-permissions" }],
    // A tab.new task reaches claude as its last positional argument (O-2): "update" would run `claude update`.
    [{}, { briefText: undefined, firstMessage: "update" }],
    [{}, { briefText: undefined, firstMessage: "-p" }],
    [{}, { briefText: undefined, firstMessage: "Continue" }],
    [{}, { firstMessage: "update" }],
    [{}, { briefText: undefined, firstMessage: "continue\nrm -rf ~" }],
    [{}, { briefText: undefined, firstMessage: "$(touch /tmp/pwned)" }],
    [{}, { briefText: undefined, firstMessage: "" }],
    [{}, { folder: "relative/path" }],
    [{}, { folder: `${FOLDER}/../..` }],
    [{}, { folder: `${FOLDER}\n` }],
    [{}, { taskId: "../SA-10" }],
    [{}, { machine: "mini" }],
  ];
  for (const [hostOpts, over] of bad) {
    resetWorkspace();
    const { host } = launchHost({}, hostOpts);
    const res = await launchClaude(host, { ...startArgs, ...over });
    assert.equal(res.ok, false, JSON.stringify(over));
    assert.equal(res.launched, false);
    assert.equal(host.calls.run.length, 0, `no launch for ${JSON.stringify([hostOpts.knownAgents ? "agents" : "", over])}`);
    assert.equal(host.calls.write.length, 0, `no brief for ${JSON.stringify(over)}`);
  }
});

test("launch: label that does not stick → no binding stored", async () => {
  const { host } = launchHost({ labelCode: 1 });
  const res = await launchClaude(host, startArgs);
  assert.equal(res.ok, false);
  assert.equal(res.launched, true);
  assert.equal(res.address, "t6");
  assert.equal(res.bindingId, null);
  assert.ok(!overlay(host)?.bindings?.length);

  // hc label exits 0 but the core does not report the labels: still nothing stored.
  resetWorkspace();
  const silent = launchHost({ labelSticks: false });
  const r2 = await launchClaude(silent.host, startArgs);
  assert.equal(r2.ok, false);
  assert.equal(r2.launched, true);
  assert.equal(r2.bindingId, null);
  assert.match(r2.reason, /did not stick/);
  assert.ok(!overlay(silent.host)?.bindings?.length);
});

test("link: labels and stores, detaching an older binding on that address", async () => {
  const { host, h } = launchHost();
  h.state.terminals.push({ address: "t9", cwd: "/Users/owner/Projects/x", state: "live", labels: {} });
  const a = await linkSession(host, { address: "t9", projectId: "sara", taskId: "SA-10" });
  const b = await linkSession(host, { address: "t9", projectId: "sara", taskId: null });
  assert.notEqual(a.id, b.id);
  assert.equal(b.checkout, "/Users/owner/Projects/x");
  assert.equal(b.machine, null);
  const ov = overlay(host);
  assert.deepEqual(ov.bindings.map((x) => [x.id, x.status]), [[a.id, "detached"], [b.id, "active"]]);
  assert.equal(h.state.terminals.find((t) => t.address === "t9").labels["sara.binding"], b.id);
  assert.equal(h.state.terminals.find((t) => t.address === "t9").labels["sara.task"], undefined);
  await assert.rejects(linkSession(host, { address: "t99", projectId: "sara", taskId: null }), /terminal/);
  await assert.rejects(linkSession(host, { address: "-t9", projectId: "sara", taskId: null }), /address/);
  await assert.rejects(linkSession(host, { address: "t9", projectId: "../x", taskId: null }), /project/);
});

test("launch: live project sessions", () => {
  const s = [{ address: "t1", projectId: "sara" }, { address: null, projectId: "sara" }, { address: "t2", projectId: "heron-count" }, null];
  assert.deepEqual(liveProjectSessions(s, "sara").map((x) => x.address), ["t1", null]);
  assert.deepEqual(liveProjectSessions(null, "sara"), []);
});

test("launch, link, brief and send do nothing under herdr-app check", async () => {
  const { host } = launchHost({}, { checking: true });
  const res = await launchClaude(host, startArgs);
  assert.equal(res.ok, false);
  assert.equal(res.launched, false);
  await assert.rejects(linkSession(host, { address: "t5", projectId: "sara", taskId: null }), /check/);
  await assert.rejects(writeBrief(host, { projectId: "sara", taskId: "SA-10", text: "x", offsetMin: 240 }), /check/);
  await assert.rejects(sendLine(host, "t5", "hello"), /check/);
  // computeAccount runs no git and reads no file: "main", with no file read.
  assert.deepEqual(await computeAccount(host, FOLDER), { account: "main", file: null });
  assert.equal(host.calls.read.length, 0);
  assert.equal(host.calls.run.length, 0);
  assert.equal(host.calls.hc.length, 0);
  assert.equal(host.calls.write.length, 0);
  assert.equal(host.calls.exec.length, 0);
});
