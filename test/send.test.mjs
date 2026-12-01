import { test } from "node:test";
import assert from "node:assert/strict";
import { makeNodeHost } from "./helpers/host.mjs";
import { SEND_CAP, sendGate, sendLine, sendToSession } from "../mods/sara/adapters/send.js";

const binding = (over = {}) => ({
  id: "b-1111",
  projectId: "sara",
  taskId: "SA-10",
  machine: null,
  address: "t6",
  labels: { "sara.project": "sara", "sara.task": "SA-10", "sara.binding": "b-1111" },
  checkout: "/x",
  role: "task",
  firstSeenMs: 1,
  lastSeenMs: 1,
  status: "active",
  ...over,
});

// A Session per the plan's Session contract, bound to binding() and idle.
const session = (over = {}) => ({
  address: "t6",
  machine: null,
  spaceId: "sp1",
  tabId: "tb1",
  paneId: "p1",
  cwd: "/x",
  branch: "sa-10",
  app: "Herdr",
  programName: "Claude Code",
  herdrStatus: "idle",
  labels: { "sara.project": "sara", "sara.task": "SA-10", "sara.binding": "b-1111", "herdr.tab": "tb1" },
  parent: null,
  wfc: null,
  projectId: "sara",
  taskKey: "sara:SA-10",
  link: "label",
  role: "task",
  column: "idle",
  waiting: null,
  waitSinceMs: null,
  account: "main",
  ...over,
});
const wfc = (over = {}) => ({ sessionId: "s-aaaa", state: "finished", kind: null, since: 1, account: "main", asksQuestion: false, tty: "ttys009", pid: 42, ...over });
// `hc get` → foreground {argv, cwd, name, pid} (test/fixtures/herdr/hc-get.json): Claude Code in front, or a shell.
const claudeFg = { argv: ["claude"], cwd: "/x", name: "claude", pid: 4242 };
const zshFg = { argv: ["/bin/zsh", "-l"], cwd: "/x", name: "zsh", pid: 4243 };
const fresh = (over = {}) => ({ address: "t6", state: "live", status: "idle", labels: { ...session().labels }, foreground: claudeFg, ...over });

// A fake hc: `get` answers from `terminal` (the core's fresh view), everything is recorded by the host twin.
function sendHost(terminal = fresh(), code = 0, checking = false) {
  return makeNodeHost({
    checking,
    hc: async (args) => {
      if (args[0] === "get") return terminal ? { code: 0, stdout: JSON.stringify(terminal), stderr: "" } : { code: 1, stdout: "", stderr: "gone" };
      if (args[0] === "send") return { code, stdout: "", stderr: "" };
      return { code: 2, stdout: "", stderr: "" };
    },
  });
}
const sends = (host) => host.calls.hc.filter((a) => a[0] === "send");

test("send gate: relabelled terminal", () => {
  assert.deepEqual(sendGate({ session: session(), binding: binding() }), { ok: true });
  // The address came back after a core restart as another terminal: same project, another binding.
  const reused = session({ labels: { "sara.project": "sara", "sara.task": "SA-10", "sara.binding": "b-2222" } });
  const r = sendGate({ session: reused, binding: binding() });
  assert.equal(r.ok, false);
  assert.match(r.reason, /label/);
  // Or with no Sara labels at all.
  assert.equal(sendGate({ session: session({ labels: { "herdr.tab": "tb1" } }), binding: binding() }).ok, false);
  // Or with the binding label but another project's.
  assert.equal(sendGate({ session: session({ labels: { ...session().labels, "sara.project": "heron-count" } }), binding: binding() }).ok, false);
  // Or with the binding label but another task's.
  assert.equal(sendGate({ session: session({ labels: { ...session().labels, "sara.task": "SA-11" } }), binding: binding() }).ok, false);
});

test("send: relabelled between the gate and the send", async () => {
  const host = sendHost(fresh({ labels: { "sara.project": "sara", "sara.binding": "b-2222" } }));
  const r = await sendToSession(host, { session: session(), binding: binding(), text: "continue" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /label/);
  assert.equal(sends(host).length, 0);
  // Gone, no longer live, blocked, or no agent status (and no WFC record) by the time of the send: nothing is typed.
  for (const t of [null, fresh({ state: "dead" }), fresh({ status: "blocked" }), fresh({ status: null })]) {
    const h = sendHost(t);
    assert.equal((await sendToSession(h, { session: session(), binding: binding(), text: "continue" })).ok, false);
    assert.equal(sends(h).length, 0);
  }
  // All checks pass: exactly one send.
  const ok = sendHost();
  assert.deepEqual(await sendToSession(ok, { session: session(), binding: binding(), text: "continue" }), { ok: true });
  assert.deepEqual(sends(ok), [["send", "t6", "continue"]]);
});

test("send gate: waiting session", () => {
  for (const waiting of ["permission", "question", "blocked"]) {
    const r = sendGate({ session: session({ waiting }), binding: binding() });
    assert.equal(r.ok, false, waiting);
    assert.match(r.reason, /waiting/);
  }
  assert.equal(sendGate({ session: session({ herdrStatus: "blocked" }), binding: binding() }).ok, false);
  const w = wfc({ state: "waiting", kind: "permission" });
  assert.equal(sendGate({ session: session({ wfc: w }), binding: binding(), wfcAtOpen: w, wfcNow: w }).ok, false);
  const asks = wfc({ state: "waiting", kind: "asks" });
  assert.equal(sendGate({ session: session({ wfc: asks }), binding: binding(), wfcAtOpen: asks, wfcNow: asks }).ok, false);
  // The WFC waiting kinds are unmeasured (the fixtures were synthesised): any waiting record is refused, whatever its kind.
  for (const kind of [null, "elicitation", "permission_prompt", "question"]) {
    const x = wfc({ state: "waiting", kind });
    const r = sendGate({ session: session({ wfc: x }), binding: binding(), wfcAtOpen: x, wfcNow: x });
    assert.equal(r.ok, false, String(kind));
    assert.match(r.reason, /waiting/);
  }
  // So is any Session wait other than Asked, known or not.
  assert.equal(sendGate({ session: session({ waiting: "error" }), binding: binding() }).ok, false);
});

test("send gate: asked session accepts a reply", () => {
  // Design §6: answers and quick replies go to finished sessions; an Asked row is a finished turn ending in "?",
  // sitting at the normal prompt, unlike a permission or question dialog where typed keys could approve something.
  const asked = wfc({ state: "finished", asksQuestion: true });
  assert.deepEqual(sendGate({ session: session({ waiting: "asked", wfc: asked }), binding: binding(), wfcAtOpen: asked, wfcNow: asked }), { ok: true });
});

test("send gate: session_id changed", () => {
  const a = wfc();
  assert.deepEqual(sendGate({ session: session({ wfc: a }), binding: binding(), wfcAtOpen: a, wfcNow: wfc() }), { ok: true });
  const r = sendGate({ session: session(), binding: binding(), wfcAtOpen: a, wfcNow: wfc({ sessionId: "s-bbbb" }) });
  assert.equal(r.ok, false);
  assert.match(r.reason, /session/);
  // Claude ended, or a session appeared that was not there when the dialog opened.
  assert.equal(sendGate({ session: session(), binding: binding(), wfcAtOpen: a, wfcNow: null }).ok, false);
  assert.equal(sendGate({ session: session(), binding: binding(), wfcAtOpen: null, wfcNow: a }).ok, false);
  // A WFC-joined session called without the dialog's records is refused, not waved through.
  const joined = sendGate({ session: session({ wfc: wfc({ sessionId: "s-new" }) }), binding: binding() });
  assert.equal(joined.ok, false);
  assert.match(joined.reason, /session/);
});

test("send: Claude must be in the foreground", async () => {
  // After /exit the tab's login shell stays, still labelled: a line sent there would run as a shell command.
  const shell = sendHost(fresh({ foreground: zshFg }));
  const r = await sendToSession(shell, { session: session(), binding: binding(), text: "continue" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /foreground/);
  assert.equal(sends(shell).length, 0);
  for (const t of [fresh({ foreground: undefined }), fresh({ foreground: null }), fresh({ foreground: { ...zshFg, name: "-zsh" } })]) {
    const h = sendHost(t);
    assert.equal((await sendToSession(h, { session: session(), binding: binding(), text: "continue" })).ok, false, JSON.stringify(t.foreground));
    assert.equal(sends(h).length, 0);
  }
  // Claude by name (a path or a login dash is stripped) …
  for (const name of ["claude", "/opt/homebrew/bin/claude", "-claude"]) {
    const h = sendHost(fresh({ foreground: { ...claudeFg, name } }));
    assert.deepEqual(await sendToSession(h, { session: session(), binding: binding(), text: "continue" }), { ok: true }, name);
    assert.deepEqual(sends(h), [["send", "t6", "continue"]]);
  }
  // … or the process the live WFC record names, whatever its name.
  const a = wfc();
  const args = { session: session({ wfc: a }), binding: binding(), wfcAtOpen: a, wfcNow: a, text: "continue" };
  const byPid = sendHost(fresh({ foreground: { argv: ["node"], cwd: "/x", name: "node", pid: 42 } }));
  assert.deepEqual(await sendToSession(byPid, args), { ok: true });
  assert.equal(sends(byPid).length, 1);
  const otherPid = sendHost(fresh({ foreground: { argv: ["node"], cwd: "/x", name: "node", pid: 43 } }));
  assert.equal((await sendToSession(otherPid, args)).ok, false);
  assert.equal(sends(otherPid).length, 0);
  // With a WFC record only its pid counts: A's dialog never types into Claude B, whose name is also claude (A
  // suspended with ctrl-Z, B started in the same tab), nor into a front process with no usable pid.
  for (const foreground of [{ ...claudeFg, pid: 43 }, { ...claudeFg, pid: undefined }, { ...claudeFg, pid: "42" }]) {
    const h = sendHost(fresh({ foreground }));
    const res = await sendToSession(h, args);
    assert.equal(res.ok, false, JSON.stringify(foreground));
    assert.match(res.reason, /foreground/);
    assert.equal(sends(h).length, 0);
  }
  const sameClaude = sendHost(fresh({ foreground: { ...claudeFg, pid: 42 } }));
  assert.deepEqual(await sendToSession(sameClaude, args), { ok: true });
});

test("send: nothing under herdr-app check", async () => {
  const host = sendHost(fresh(), 0, true);
  const r = await sendToSession(host, { session: session(), binding: binding(), text: "continue" });
  assert.equal(r.ok, false);
  assert.match(r.reason, /check/);
  assert.equal(host.calls.hc.length, 0);
});

test("send gate: unbound, detached or another terminal", () => {
  assert.equal(sendGate({ session: session(), binding: null }).ok, false);
  assert.equal(sendGate({ session: session(), binding: binding({ status: "detached" }) }).ok, false);
  assert.equal(sendGate({ session: session({ address: "t7" }), binding: binding() }).ok, false);
  assert.equal(sendGate({ session: session({ address: null }), binding: binding() }).ok, false);
  assert.equal(sendGate({ session: null, binding: binding() }).ok, false);
  // No sign that Claude still runs there (no agent status, no WFC record): the line could land in a shell.
  assert.equal(sendGate({ session: session({ herdrStatus: null }), binding: binding() }).ok, false);
});

test("send: never --force", async () => {
  const host = sendHost();
  await sendLine(host, "t6", "hello");
  await sendToSession(host, { session: session(), binding: binding(), text: "an answer" });
  for (const bad of ["--force", "-f", "--force hello"]) {
    await assert.rejects(sendLine(host, "t6", bad), /dash/);
  }
  await assert.rejects(sendLine(host, "--force", "hello"), /address/);
  assert.deepEqual(sends(host), [["send", "t6", "hello"], ["send", "t6", "an answer"]]);
  for (const call of host.calls.hc) assert.ok(!call.includes("--force") && !call.includes("-f"), JSON.stringify(call));
});

test("send: title with quotes/$(…)/backticks/newline stays one argument", async () => {
  const host = sendHost();
  const title = `Fix "quotes" and 'single' $(rm -rf ~) \`id\` a\nb\r\nc\u0000d\u001b[201~e; ls | sh`;
  await sendLine(host, "t6", `Answer to Needs-you "2026-11-30 · ${title}": yes`);
  const [call] = sends(host);
  assert.equal(call.length, 3);
  assert.equal(call[0], "send");
  assert.equal(call[1], "t6");
  assert.doesNotMatch(call[2], /[\u0000-\u001f\u007f-\u009f]/);
  assert.ok(call[2].includes(`"quotes" and 'single' $(rm -rf ~) \`id\` a b c`), call[2]);
});

test("send: 8000 characters go, 8001 do not", async () => {
  const host = sendHost();
  assert.equal(SEND_CAP, 8000);
  await sendLine(host, "t6", "y".repeat(8000));
  await assert.rejects(sendLine(host, "t6", "y".repeat(8001)), /8000/);
  assert.equal(sends(host).length, 1);
  assert.equal(sends(host)[0][2].length, 8000);
});

test("send: only terminal addresses and real text", async () => {
  const host = sendHost();
  for (const addr of ["", "-t6", "t6 t7", "t6;ls", "../t6", "t", "t6\n", null]) {
    await assert.rejects(sendLine(host, addr, "x"), /address/, JSON.stringify(addr));
  }
  for (const text of ["", "\n\r\u0000", null, 7]) {
    await assert.rejects(sendLine(host, "t6", text), /empty|text/, JSON.stringify(text));
  }
  await sendLine(host, "mini/t12", "remote ok");
  assert.deepEqual(sends(host), [["send", "mini/t12", "remote ok"]]);
  // A refused send is reported, not retried.
  const refused = sendHost(undefined, 1);
  const r = await sendToSession(refused, { session: session(), binding: binding(), text: "x" });
  assert.equal(r.ok, false);
  assert.equal(sends(refused).length, 1);
});
