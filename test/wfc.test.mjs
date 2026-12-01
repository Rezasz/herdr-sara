import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { inspect } from "node:util";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeNodeHost } from "./helpers/host.mjs";
import { initDrops, within } from "./helpers/herdr-init.mjs";
import { accountOf, isLive, parseAccountNames, parseWfcRecord, waitingKind } from "../mods/sara/core/wfc.js";
import { ACCOUNT_NAMES, createWfcSource } from "../mods/sara/adapters/wfc.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FIX = join(ROOT, "test/fixtures/wfc");
const HOME = "/Users/owner"; // the fixtures write the owner's home like this
const fixture = (name) => readFileSync(join(FIX, name), "utf8");
const fixtureJson = (name) => JSON.parse(fixture(name));
const since = (name) => Date.parse(fixtureJson(name).since);

function tempDir() {
  return realpathSync(mkdtempSync(join(tmpdir(), "sara-wfc-")));
}

// A fixture record with a synthetic message (the fixtures hold "<blanked>"; real messages never enter the repo).
function recordText(name, over = {}) {
  return JSON.stringify({ ...fixtureJson(name), ...over });
}

// The fixtures' records start at 02:01:05 and were last updated at 06:09:34 (+04:00). The fake rows' etimes are
// fixed, so the clock is too: with the real one, "now − etime" passed the records' `since` at 11:01:05 on
// 2026-12-01 and the pid-reuse guard rightly refused them all.
const FIXTURE_NOW = Date.parse("2026-12-01T06:10:00+04:00");

// ps as the Herdr runtime would run it: a fake exec that answers `ps -o pid=,etime=,comm= -p …` with fixed rows.
function hostWithPs(rows, opts = {}) {
  const host = makeNodeHost({ home: HOME, now: () => FIXTURE_NOW, ...opts });
  const calls = [];
  const realExec = host.exec;
  const exec = (cmd, args, o) => {
    if (cmd !== "ps") return realExec(cmd, args, o);
    calls.push(args);
    return Promise.resolve({ code: 0, stdout: rows.map((r) => `${r.pid} ${r.etime} ${r.comm}`).join("\n") + "\n", stderr: "" });
  };
  return Object.assign(host, { exec, psCalls: calls });
}

test("wfc: waiting permission", () => {
  const s = parseWfcRecord(fixture("waiting-permission.json"), "waiting-permission.json");
  assert.equal(s.state, "waiting");
  assert.equal(s.kind, "permission");
  assert.equal(waitingKind(s), "permission");
  assert.equal(s.sessionId, "68052013-7c30-4a9a-80f8-d3e42274921d");
  assert.equal(s.since, Date.UTC(2026, 11, 1, 2, 1, 5) - 4 * 3600_000); // 02:01:05 at +04:00
  assert.equal(s.updated, Date.UTC(2026, 11, 1, 6, 9, 34) - 4 * 3600_000); // 06:09:34 at +04:00
  // `updated` is read as `since` is: an ISO string or a number, else null
  assert.equal(parseWfcRecord(recordText("waiting-permission.json", { updated: 1_700_000_000_000 }), "w.json").updated, 1_700_000_000_000);
  for (const bad of ["not a time", null, true, {}]) assert.equal(parseWfcRecord(recordText("waiting-permission.json", { updated: bad }), "w.json").updated, null);
  assert.equal(s.pid, 48213);
  assert.equal(s.tty, "ttys001");
  assert.equal(s.cwd, "/Users/owner/code/heron");
  assert.equal(s.counted, true);
  assert.equal(s.transcriptPath.endsWith(".jsonl"), true);
});

test("wfc: asks", () => {
  const s = parseWfcRecord(fixture("waiting-asks.json"), "waiting-asks.json");
  assert.equal(s.kind, "asks");
  assert.equal(waitingKind(s), "question");
  // working and a plain finished record are never waiting
  assert.equal(waitingKind(parseWfcRecord(fixture("working.json"), "working.json")), null);
  assert.equal(waitingKind(parseWfcRecord(fixture("finished.json"), "finished.json")), null);
  // a record WFC does not count is not waiting either
  assert.equal(waitingKind({ ...s, counted: false }), null);
});

test("wfc: finished asks question", () => {
  const asked = parseWfcRecord(recordText("finished.json", { message: "Ship it?**" }), "f.json");
  assert.equal(asked.asksQuestion, true);
  assert.equal(waitingKind(asked), "asked");
  const done = parseWfcRecord(recordText("finished.json", { message: "Done." }), "f.json");
  assert.equal(done.asksQuestion, false);
  assert.equal(waitingKind(done), null);
  // only the end counts, after trailing whitespace and *_)"'` are stripped
  for (const m of ["Ready?", "Ready?  \n", "Ready? _", "(Ready?)", '"Ready?"', "`Ready?`", "Ready?'\n\n", "**Ready?**\n"]) {
    assert.equal(parseWfcRecord(recordText("finished.json", { message: m }), "f.json").asksQuestion, true, JSON.stringify(m));
  }
  for (const m of ["Which one? I picked A.", "Done. ?x", "", "?.", null]) {
    assert.equal(parseWfcRecord(recordText("finished.json", { message: m }), "f.json").asksQuestion, false, JSON.stringify(m));
  }
  // a waiting record keeps its own kind: the "?" rule is for finished records
  const w = parseWfcRecord(recordText("waiting-permission.json", { message: "Run it?" }), "w.json");
  assert.equal(waitingKind(w), "permission");
});

test("wfc: tmp and malformed skipped", async () => {
  assert.equal(parseWfcRecord(fixture("waiting-asks.json"), "a.json.tmp"), null);
  assert.equal(parseWfcRecord(fixture("waiting-asks.json"), ".a.json.1f2e.tmp"), null);
  assert.equal(parseWfcRecord('{"state": "waiting", "kind": "perm', "a.json"), null);
  assert.equal(parseWfcRecord("", "a.json"), null);
  assert.equal(parseWfcRecord("[1,2]", "a.json"), null);
  assert.equal(parseWfcRecord("null", "a.json"), null);
  assert.equal(parseWfcRecord('{"state": 7}', "a.json"), null);

  const dir = tempDir();
  try {
    writeFileSync(join(dir, "good.json"), fixture("waiting-asks.json"));
    writeFileSync(join(dir, "half.json.tmp"), fixture("working.json"));
    writeFileSync(join(dir, "bad.json"), '{"state": "waiting", "kind": "asks", "message": "x"');
    writeFileSync(join(dir, "array.json"), "[]");
    const host = hostWithPs([{ pid: 48213, etime: "09:00:00", comm: "claude" }]);
    const source = createWfcSource(host, { dir });
    await source.start(() => {});
    try {
      const got = source.sessions();
      assert.equal(got.length, 1);
      assert.equal(got[0].kind, "asks");
      assert.deepEqual(host.psCalls[0], ["-o", "pid=,etime=,comm=", "-p", "48213"]);
    } finally {
      source.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wfc: dead pid not live", async () => {
  const s = parseWfcRecord(fixture("waiting-asks.json"), "a.json");
  const ok = { pid: 48213, comm: "claude", startMs: s.since - 3600_000 };
  assert.equal(isLive(s, ok), true);
  assert.equal(isLive(s, null), false);
  assert.equal(isLive(s, undefined), false);
  assert.equal(isLive(s, { ...ok, comm: "/Applications/Claude.app/Contents/MacOS/Claude" }), false);
  assert.equal(isLive(s, { ...ok, comm: "/Applications/WidgetForClaude.app/Contents/MacOS/WidgetForClaude" }), false);
  assert.equal(isLive(s, { ...ok, comm: "zsh" }), false);
  assert.equal(isLive(s, { ...ok, comm: "/usr/local/bin/claude" }), true);
  assert.equal(isLive(s, { ...ok, pid: 1 }), false); // another process under that row
  assert.equal(isLive(s, { ...ok, startMs: s.since + 1_000 }), true); // 2 s of slack: ps etime has 1 s resolution
  assert.equal(isLive(s, { ...ok, startMs: s.since + 60_000 }), false); // pid reused after the record was written
  assert.equal(isLive({ ...s, since: null }, ok), false);

  // the real ps, a pid that is gone: the record is read and then not offered
  const gone = spawn(process.execPath, ["-e", "0"]);
  await new Promise((r) => gone.on("close", r));
  const dir = tempDir();
  try {
    writeFileSync(join(dir, "dead.json"), recordText("waiting-permission.json", { claude_pid: gone.pid }));
    const source = createWfcSource(makeNodeHost({ home: HOME }), { dir });
    await source.start(() => {});
    try {
      assert.deepEqual(source.sessions(), []);
    } finally {
      source.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wfc: live pid is offered, measured against the real ps", async () => {
  // argv[0] "claude" makes ps print comm "claude", as Claude Code does.
  const child = spawn("bash", ["-c", "exec -a claude sleep 30"], { stdio: "ignore" });
  const dir = tempDir();
  try {
    await new Promise((r) => setTimeout(r, 300));
    const pids = { ok: child.pid, self: process.pid };
    writeFileSync(join(dir, "live.json"), recordText("waiting-permission.json", { claude_pid: pids.ok, since: new Date(Date.now() + 1000).toISOString() }));
    writeFileSync(join(dir, "node.json"), recordText("waiting-asks.json", { claude_pid: pids.self, since: new Date(Date.now() + 1000).toISOString() }));
    // started after the record's `since`: a reused pid
    writeFileSync(join(dir, "late.json"), recordText("working.json", { claude_pid: pids.ok, since: new Date(Date.now() - 3600_000).toISOString() }));
    const source = createWfcSource(makeNodeHost({ home: HOME }), { dir });
    await source.start(() => {});
    try {
      const got = source.sessions();
      assert.deepEqual(got.map((s) => [s.pid, s.kind]), [[pids.ok, "permission"]]);
    } finally {
      source.stop();
    }
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wfc: one bad pid does not blind liveness", async () => {
  // Measured: `ps -p $$,-1` prints "Invalid process id: -1" and no rows at all, so one bad record would make every
  // session read as not live. Only pids 1..99999 reach ps; any other record is not live.
  const child = spawn("bash", ["-c", "exec -a claude sleep 30"], { stdio: "ignore" });
  const dir = tempDir();
  try {
    await new Promise((r) => setTimeout(r, 300));
    const soon = new Date(Date.now() + 1000).toISOString();
    writeFileSync(join(dir, "live.json"), recordText("waiting-permission.json", { claude_pid: child.pid, since: soon }));
    writeFileSync(join(dir, "neg.json"), recordText("waiting-asks.json", { claude_pid: -1, since: soon }));
    writeFileSync(join(dir, "huge.json"), recordText("waiting-asks.json", { claude_pid: 99999999999, since: soon }));
    writeFileSync(join(dir, "zero.json"), recordText("waiting-asks.json", { claude_pid: 0, since: soon }));
    const host = makeNodeHost({ home: HOME });
    const source = createWfcSource(host, { dir });
    await source.start(() => {});
    try {
      assert.deepEqual(source.sessions().map((s) => [s.pid, s.kind]), [[child.pid, "permission"]]);
      const psCall = host.calls.exec.find((c) => c.cmd === "ps");
      assert.equal(psCall.args.at(-1), String(child.pid));
    } finally {
      source.stop();
    }
  } finally {
    child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});

// A host whose ps answers from `mode`: "ok" (rows), "throw", "fail" (exit 2 with stderr), "none" (exit 1, no output:
// what ps does when no pid matches).
function flakyPsHost(rows) {
  // the rows' etimes are fixed, so the clock is too (see FIXTURE_NOW): with the real one, "now − 09:00:00" passed the
  // records' since (00:00Z) at 09:00Z and every refresh read the pid as reused
  const host = makeNodeHost({ home: HOME, now: () => FIXTURE_NOW });
  const realExec = host.exec;
  const state = { mode: "ok", calls: 0 };
  host.exec = (cmd, args, o) => {
    if (cmd !== "ps") return realExec(cmd, args, o);
    state.calls++;
    if (state.mode === "throw") return Promise.reject(new Error("spawn failed"));
    if (state.mode === "fail") return Promise.resolve({ code: 2, stdout: "", stderr: "ps: boom\n" });
    if (state.mode === "none") return Promise.resolve({ code: 1, stdout: "", stderr: "" });
    return Promise.resolve({ code: 0, stdout: rows.map((r) => `${r.pid} ${r.etime} ${r.comm}`).join("\n") + "\n", stderr: "" });
  };
  return Object.assign(host, { ps: state });
}

test("wfc: a ps failure fails closed", async () => {
  const dir = tempDir();
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    const sinceIso = "2026-12-01T00:00:00.000Z";
    const write = (pid, since = sinceIso) => writeFileSync(join(dir, "a.json"), recordText("waiting-asks.json", { claude_pid: pid, since }));
    write(48213);
    const host = flakyPsHost([
      { pid: 48213, etime: "09:00:00", comm: "claude" },
      { pid: 41000, etime: "09:00:00", comm: "claude" },
    ]);
    const source = createWfcSource(host, { dir });
    await source.start(() => {});
    try {
      assert.deepEqual(source.sessions().map((s) => s.pid), [48213]);
      for (const mode of ["throw", "fail"]) {
        host.ps.mode = mode;
        // same pid and since: the last answer stands while ps is down
        await source.refresh();
        assert.deepEqual(source.sessions().map((s) => s.pid), [48213], `${mode}: unchanged record keeps its answer`);
        // the pid changed: nothing says the new process is claude, so it is not live
        write(41000);
        await source.refresh();
        assert.deepEqual(source.sessions(), [], `${mode}: a changed pid is not live`);
        // back to the first pid with ps up, then `since` changes while ps is down
        host.ps.mode = "ok";
        write(48213);
        await source.refresh();
        assert.deepEqual(source.sessions().map((s) => s.pid), [48213]);
        host.ps.mode = mode;
        write(48213, "2026-12-01T00:00:05.000Z");
        await source.refresh();
        assert.deepEqual(source.sessions(), [], `${mode}: a changed since is not live`);
        host.ps.mode = "ok";
        write(48213);
        await source.refresh();
        assert.equal(source.sessions().length, 1);
      }
      // ps with no matching pid exits 1 and prints nothing: that is an answer (nobody is live), not a failure
      host.ps.mode = "none";
      await source.refresh();
      assert.deepEqual(source.sessions(), []);
      assert.equal(warns.filter((w) => w.includes("ps")).every((w) => !w.includes("boom")), true);
    } finally {
      source.stop();
    }
  } finally {
    console.warn = origWarn;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wfc: account labels", () => {
  assert.equal(accountOf("/Users/owner/.claude", HOME), "main");
  assert.equal(accountOf("/Users/owner/.claude/", HOME), "main");
  assert.equal(accountOf("/Users/owner/.claude-work", HOME), ".claude-work"); // no name given: the folder shows as itself
  assert.equal(accountOf("/elsewhere/.claude", HOME), ".claude"); // the folder name, not the owner's main account
  assert.equal(accountOf(null, HOME), null);
  assert.equal(parseWfcRecord(fixture("finished.json"), "f.json", HOME).account, "main");
  assert.equal(parseWfcRecord(fixture("waiting-asks.json"), "a.json", HOME).account, ".claude-work");
  assert.equal(parseWfcRecord(fixture("waiting-asks.json"), "a.json", HOME).configDir, "/Users/owner/.claude-work");
});

test("wfc: named config folders, from ~/ or absolute keys, name an account; nothing else changes", () => {
  const names = { "~/.claude-work": "second", "/Volumes/ext/claude-3/": "third" };
  assert.equal(accountOf("/Users/owner/.claude-work", HOME, names), "second");
  assert.equal(accountOf("/Users/owner/.claude-work/", HOME, names), "second");
  assert.equal(accountOf("/Volumes/ext/claude-3", HOME, names), "third");
  assert.equal(accountOf("/Users/owner/.claude", HOME, names), "main");
  assert.equal(accountOf("/Users/owner/.claude-other", HOME, names), ".claude-other");
  assert.equal(accountOf("/Users/someone/.claude-work", HOME, names), ".claude-work", "~ is this home, not any home");
  assert.equal(accountOf("/Users/owner/.claude", HOME, { "~/.claude": "personal" }), "personal", "a name wins over main");
  assert.equal(parseWfcRecord(fixture("waiting-asks.json"), "a.json", HOME, names).account, "second");
});

test("wfc: parseAccountNames keeps well-formed entries and never throws", () => {
  assert.deepEqual(parseAccountNames('{"~/.claude-work": "work", "/abs/claude": "Team 2"}'), { "~/.claude-work": "work", "/abs/claude": "Team 2" });
  for (const bad of [null, undefined, "", "{", "[]", '"x"', "null", "7", '["~/.claude-work"]']) assert.deepEqual(parseAccountNames(bad), {}, String(bad));
  const mixed = parseAccountNames(JSON.stringify({
    "~/.claude-work": "work",
    ".claude-rel": "relative",
    "~/.claude-x": "",
    "~/.claude-y": 7,
    "~/.claude-z": "a\u0007bell",
    "~/.claude-long": "x".repeat(41),
    "~/.claude-dash": "-leading",
  }));
  assert.deepEqual(mixed, { "~/.claude-work": "work" }, "each bad entry is dropped on its own");
});

test("wfc: the source reads data/accounts.json beside the mod once, and labels records with it", async () => {
  const dir = tempDir();
  const appHome = tempDir();
  try {
    mkdirSync(join(appHome, "mods/sara/data"), { recursive: true });
    writeFileSync(join(appHome, ACCOUNT_NAMES), JSON.stringify({ "~/.claude-work": "second" }));
    writeFileSync(join(dir, "a.json"), fixture("waiting-asks.json"));
    const host = hostWithPs([{ pid: 48213, etime: "09:00:00", comm: "claude" }], { appHome });
    const source = createWfcSource(host, { dir });
    await source.start(() => {});
    try {
      assert.equal(source.sessions()[0].account, "second");
      assert.equal(host.calls.read.filter((p) => p.endsWith("/accounts.json")).length, 1);
    } finally {
      source.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(appHome, { recursive: true, force: true });
  }
});

test("wfc: terminal app", () => {
  for (const f of ["working.json", "finished.json", "waiting-asks.json"]) {
    assert.equal(parseWfcRecord(fixture(f), f).app, "Terminal.app");
  }
  assert.equal(parseWfcRecord(recordText("working.json", { terminal_app: null }), "w.json").app, null);
  assert.equal(parseWfcRecord(recordText("working.json", { terminal_app: "" }), "w.json").app, null);
  const noApp = fixtureJson("working.json");
  delete noApp.terminal_app;
  assert.equal(parseWfcRecord(JSON.stringify(noApp), "w.json").app, null);
});

test("wfc: message never kept", () => {
  const marker = "MSG-MARKER-7f3a9c";
  const action = "ACT-MARKER-51d2e8";
  for (const f of ["working.json", "finished.json", "waiting-asks.json", "waiting-permission.json"]) {
    const s = parseWfcRecord(recordText(f, { message: `Should I do ${marker}?`, action }), f, HOME);
    const out = JSON.stringify(s);
    assert.equal(out.includes(marker), false);
    assert.equal(out.includes(action), false);
    assert.equal(out.includes('"message"'), false);
    assert.equal(out.includes('"action"'), false);
    assert.equal(out.includes("message"), false);
    assert.equal(out.includes("action"), false);
    assert.equal(Object.keys(s).includes("message"), false);
  }
  const keys = Object.keys(parseWfcRecord(fixture("waiting-asks.json"), "a.json")).sort();
  assert.deepEqual(keys, ["account", "app", "asksQuestion", "configDir", "counted", "cwd", "kind", "pid", "sessionId", "since", "state", "transcriptPath", "tty", "updated"]);
});

test("wfc: message never leaks", async () => {
  const marker = "LEAK-MARKER-c0ffee42";
  const dir = tempDir();
  const seen = []; // console arguments, inspected: Errors with name, message and stack
  const written = []; // process.stdout / stderr writes
  const saved = {};
  for (const m of ["log", "info", "warn", "error", "debug", "trace"]) {
    saved[m] = console[m];
    console[m] = (...a) => seen.push(a.map((x) => inspect(x, { depth: 6 })).join(" "));
  }
  const origErr = process.stderr.write;
  const origOut = process.stdout.write;
  // Record every chunk; pass it on unless it holds the marker, so a leak fails the assertion and is not also printed.
  const tap = (orig) =>
    function (chunk, ...rest) {
      const t = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
      written.push(t);
      return t.includes(marker.slice(0, 8)) ? true : orig.call(this, chunk, ...rest);
    };
  process.stderr.write = tap(origErr);
  process.stdout.write = tap(origOut);
  let offered;
  try {
    writeFileSync(join(dir, "valid.json"), recordText("waiting-asks.json", { message: `Should I ${marker}?` }));
    // V8 quotes the input only in "Unexpected token" errors: a short text whole, a longer one about 10 characters
    // around the error. These two make a parse path that returns e.message leak the marker.
    writeFileSync(join(dir, "raw.json"), marker);
    writeFileSync(join(dir, "obj.json"), `{"message": ${marker}}`);
    // truncated mid-message
    writeFileSync(join(dir, "cut.json"), `{"state": "waiting", "kind": "asks", "message": "Should I ${marker}?", "action": "${marker}`);
    writeFileSync(join(dir, "cut2.json"), recordText("waiting-asks.json", { message: `Should I ${marker}?` }).slice(0, -30));
    const host = hostWithPs([{ pid: 48213, etime: "09:00:00", comm: "claude" }]);
    const source = createWfcSource(host, { dir });
    await source.start(() => {});
    try {
      offered = JSON.stringify(source.sessions());
      assert.equal(source.sessions().length, 1);
    } finally {
      source.stop();
    }
  } finally {
    for (const m of Object.keys(saved)) console[m] = saved[m];
    process.stderr.write = origErr;
    process.stdout.write = origOut;
    rmSync(dir, { recursive: true, force: true });
  }
  const everything = [offered, ...seen, ...written].join("\n");
  assert.equal(everything.includes(marker), false);
  assert.equal(everything.includes(marker.slice(0, 8)), false);
  assert.equal(everything.includes("Should I"), false);
  // the bad records were reported (so the capture saw something), by file name and error name only
  assert.match(seen.join("\n"), /wfc: skipped raw\.json: SyntaxError/);
  assert.match(seen.join("\n"), /wfc: skipped obj\.json: SyntaxError/);
});

test("wfc: source follows the folder", async () => {
  const dir = tempDir();
  const host = hostWithPs([
    { pid: 48213, etime: "09:00:00", comm: "claude" },
    { pid: 51607, etime: "2-03:00:00", comm: "claude" },
  ]);
  const changes = [];
  const source = createWfcSource(host, { dir });
  try {
    await source.start(() => changes.push(source.sessions().map((s) => s.state)));
    assert.deepEqual(source.sessions(), []);
    const waitFor = async (pred, what) => {
      for (let i = 0; i < 100 && !pred(); i++) await new Promise((r) => setTimeout(r, 50));
      assert.ok(pred(), what);
    };
    writeFileSync(join(dir, "a.json"), fixture("waiting-permission.json"));
    await waitFor(() => source.sessions().length === 1, "a new file is picked up");
    assert.equal(source.sessions()[0].kind, "permission");
    writeFileSync(join(dir, "a.json"), fixture("waiting-asks.json"));
    await waitFor(() => source.sessions()[0]?.kind === "asks", "a rewrite is picked up");
    writeFileSync(join(dir, "b.json"), fixture("finished.json"));
    await waitFor(() => source.sessions().length === 2, "a second file is picked up");
    rmSync(join(dir, "a.json"));
    await waitFor(() => source.sessions().length === 1, "a removed file leaves");
    assert.ok(changes.length >= 3);
    // stop() ends the loop: later files are not read
    source.stop();
    writeFileSync(join(dir, "c.json"), fixture("working.json"));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(source.sessions().length, 1);
  } finally {
    source.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wfc: a write that moves only updated is not a change", async () => {
  // WFC moves `updated` on every write. A change refreshes the workspace and re-renders every view, so a write that
  // moves nothing else is not one; the new `updated` is still read (core/activity.js builds observation ids from it).
  const dir = tempDir();
  const host = hostWithPs([{ pid: 48213, etime: "09:00:00", comm: "claude" }]);
  // a watch that wakes only when cancelled, as the real one does on stop(): no folder event races the reads below
  host.watchFolder = () => {
    let wake;
    const p = new Promise((resolve) => (wake = resolve));
    p.cancel = () => wake([]);
    return p;
  };
  const T0 = Date.parse("2026-12-01T06:09:34+04:00"); // the fixture's own `updated`
  const write = (over) => writeFileSync(join(dir, "a.json"), recordText("waiting-permission.json", over));
  let changes = 0;
  const source = createWfcSource(host, { dir });
  try {
    write({});
    await source.start(() => changes++);
    assert.equal(changes, 1, "the first read is a change: a session appeared");
    assert.equal(source.sessions()[0].updated, T0);
    for (const k of [1, 2]) {
      write({ updated: new Date(T0 + k * 1000).toISOString() });
      await source.refresh();
      assert.equal(source.sessions()[0].updated, T0 + k * 1000, `read ${k}: the new updated was read`);
      assert.equal(changes, 1, `read ${k}: only updated moved, so nothing changed`);
    }
    write({ state: "working", updated: new Date(T0 + 3000).toISOString() });
    await source.refresh();
    assert.equal(source.sessions()[0].state, "working");
    assert.equal(changes, 2, "a changed state word is a change");
  } finally {
    source.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wfc: the first read settles although Herdr drops host calls queued during init", async () => {
  const dir = tempDir();
  writeFileSync(join(dir, "a.json"), fixture("waiting-permission.json"));
  const d = initDrops(
    hostWithPs([
      { pid: 48213, etime: "09:00:00", comm: "claude" },
      { pid: 51607, etime: "2-03:00:00", comm: "claude" },
    ]),
  );
  const source = createWfcSource(d.host, { dir });
  try {
    let first;
    await d.init(() => {
      first = source.start(() => {});
    });
    assert.deepEqual(d.held, [], "every host call starts directly in init or after another one settled");
    assert.equal(await within(5000, first), true, "the first read finished");
    assert.equal(source.sessions().length, 1);
  } finally {
    source.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wfc: a missing folder reads as no sessions", async () => {
  const dir = join(tempDir(), "nope");
  const source = createWfcSource(hostWithPs([]), { dir });
  await source.start(() => {});
  assert.deepEqual(source.sessions(), []);
  source.stop();
});

test("wfc: a missing folder cancels the pending watch", async () => {
  const dir = join(tempDir(), "nope");
  const host = hostWithPs([]);
  let cancels = 0;
  let watches = 0;
  // a watch that rejects when cancelled: left unhandled, that rejection would be an unhandled rejection
  host.watchFolder = () => {
    watches++;
    let rejectIt;
    const p = new Promise((_resolve, reject) => {
      rejectIt = reject;
    });
    p.cancel = () => {
      cancels++;
      rejectIt(new Error("cancelled"));
    };
    return p;
  };
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    const source = createWfcSource(host, { dir });
    await source.start(() => {});
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(source.sessions(), []);
    assert.equal(watches, 1);
    assert.equal(cancels, 1, "the watch registered for the missing folder is cancelled");
    assert.deepEqual(unhandled, []);
    source.stop();
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("wfc: a listing failure is visible", async () => {
  const marker = "STDERR-MARKER-9d1e";
  const dir = tempDir();
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(" "));
  try {
    writeFileSync(join(dir, "a.json"), recordText("waiting-asks.json", { message: `Should I ${marker}?` }));
    const host = hostWithPs([{ pid: 48213, etime: "09:00:00", comm: "claude" }]);
    const realExec = host.exec;
    host.exec = (cmd, args, o) =>
      cmd === "ls" ? Promise.resolve({ code: 7, stdout: "a.json\n", stderr: `ls: ${marker}` }) : realExec(cmd, args, o);
    const source = createWfcSource(host, { dir });
    await source.start(() => {});
    await source.refresh();
    await source.refresh();
    try {
      assert.deepEqual(source.sessions(), []);
      assert.equal(warns.length, 1, warns.join("\n"));
      assert.equal(warns[0], `wfc: cannot list ${dir}: exit 7`);
      assert.equal(warns.join("\n").includes(marker), false);
    } finally {
      source.stop();
    }
  } finally {
    console.warn = origWarn;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("wfc: default folder is the Widget For Claude sessions folder under home", () => {
  // Only the default's text: nothing here reads it.
  const src = readFileSync(join(ROOT, "mods/sara/adapters/wfc.js"), "utf8");
  assert.match(src, /Library\/Application Support\/WidgetForClaude\/sessions/);
});
