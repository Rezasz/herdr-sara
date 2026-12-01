// SA-18 live gate (opt-in: SARA_LIVE=1, run by the orchestrator; skipped otherwise). `hc run` starts a terminal that
// carries Sara's labels and runs `sh -c 'cat > <tmp>/out.txt'`; an answer goes through deliverAnswer → the send gate →
// `hc send`, and the bytes cat wrote are compared with the line that was typed. The terminal is killed afterwards.
//
// cat is not Claude: Sara types into a terminal only when its foreground process is the one a WFC record names, so the
// test hands deliverAnswer a WFC view whose pid is cat's own (read from `hc get`), the way a real record names Claude's.
// Everything else (the binding, its labels, the fresh `hc get` before typing, `hc send` without --force) is the real
// path. It never touches t1/t2 or any terminal it did not start, and writes only under temp folders.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeNodeHost } from "../helpers/host.mjs";
import { tempDir } from "../helpers/git-fixture.mjs";
import { createStore } from "../../mods/sara/adapters/store.js";
import { answerTarget, deliverAnswer } from "../../mods/sara/adapters/answer.js";

const LIVE = process.env.SARA_LIVE === "1";
const HC = process.env.SARA_HC || "hc";
// Quotes, a command substitution, backticks, a non-ASCII middle dot: one argument, typed as it stands.
const TEXT = `it's "quoted" $(echo no) \`echo no\` · done`;

// The real herdr-core CLI, as an argument array (never a shell).
function hc(args) {
  return new Promise((resolve) => {
    execFile(HC, args, { timeout: 70_000 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

// `hc run --json` prints the new terminal. Its address comes from the record's own fields, never from other text: a
// record also names its `parent` terminal, which may be one of the owner's.
function addressOf(stdout) {
  let j;
  try {
    j = JSON.parse(stdout);
  } catch {
    return null;
  }
  for (const v of [j?.address, j?.terminal?.address, j?.terminal, j?.id]) if (typeof v === "string" && /^t\d+$/.test(v)) return v;
  return null;
}

test("send-bytes", { skip: LIVE ? false : "opt-in: SARA_LIVE=1 (the orchestrator runs it)" }, async () => {
  const dir = tempDir("sara-live-");
  const out = join(dir, "out.txt");
  const id = randomUUID();
  const labels = { "sara.project": "sara", "sara.binding": id };
  // --bg: `hc run` otherwise waits for the program like a shell, and cat never ends. --no-parent and --no-notify: by
  // default the parent is the terminal hc is started from, and hc types notes about the new one into it; when this
  // test runs inside one of the owner's terminals, that would type into it (measured 2026-12-01, hc 0.1.22).
  const run = await hc(["run", "--bg", "--no-parent", "--no-notify", "--json", "--cwd", dir, "--label", `sara.project=${labels["sara.project"]}`, "--label", `sara.binding=${id}`, "--label", "sara.test=send-bytes", "--", "sh", "-c", 'cat > "$1"', "sh", out]);
  assert.equal(run.code, 0, `hc run: ${run.stderr}`);
  const address = addressOf(run.stdout);
  assert.ok(address, `an address in: ${run.stdout}`);
  // Killed afterwards only once `hc get` showed this run's own binding id on it: a terminal this test did not start is
  // never killed (a misread address fails the test and leaves the terminal labelled sara.test=send-bytes behind).
  let ours = false;
  try {
    let rec = null;
    for (let i = 0; i < 50 && !(rec?.state === "live" && rec?.foreground?.pid > 0); i++) {
      const g = await hc(["get", address, "--json"]);
      rec = g.code === 0 ? JSON.parse(g.stdout) : null;
      if (rec?.labels?.["sara.binding"] === id) ours = true;
      if (!(rec?.state === "live" && rec?.foreground?.pid > 0)) await pause(200);
    }
    assert.ok(rec?.foreground?.pid > 0, "the terminal is live with a foreground process");
    assert.equal(rec.labels?.["sara.binding"], id, "Sara's labels are on it");

    const appHome = tempDir("sara-live-apphome-");
    const host = makeNodeHost({ appHome, home: tempDir("sara-live-home-"), hc });
    const binding = { id, projectId: "sara", taskId: null, machine: null, address, labels, checkout: dir, role: "project", firstSeenMs: Date.now(), lastSeenMs: Date.now(), status: "active" };
    const session = {
      address, machine: null, spaceId: null, tabId: null, paneId: null, cwd: dir, branch: null, app: "cat", programName: "cat",
      herdrStatus: rec.status ?? null, labels: { ...rec.labels }, parent: null,
      wfc: { sessionId: `live-${id}`, state: "finished", kind: null, since: Date.now(), account: null, asksQuestion: true, tty: null, pid: rec.foreground.pid },
      projectId: "sara", taskKey: null, link: "binding", role: "project", column: "needs", waiting: "asked", waitSinceMs: Date.now(), account: null,
    };
    const row = { key: `session:${address}`, kind: "session", projectId: "sara", taskKey: null, sinceMs: Date.now(), ageMs: 0, reasons: ["asked"], sessions: [{ session, waiting: "asked", sinceMs: Date.now(), ageMs: 0 }], items: [] };
    const live = { store: createStore(host), sessions: () => [session], bindings: () => [binding], projects: () => [], queue: () => ({ rows: [row] }), refresh: () => Promise.resolve() };

    const target = answerTarget(row, { sessions: [session], bindings: [binding] });
    assert.equal(target?.kind, "session", "the gate holds for the labelled terminal");
    // as the dialog's Review fixes it: the WFC session the dialog saw when it opened
    const r = await deliverAnswer(host, { row, target: { ...target, wfcAtOpen: { sessionId: session.wfc.sessionId } }, answer: TEXT, live });
    assert.equal(r.ok, true, r.reason);
    assert.deepEqual(host.calls.hc.filter((a) => a[0] === "send"), [["send", address, TEXT]], "one send, no --force");

    const want = Buffer.from(`${TEXT}\n`, "utf8");
    let got = Buffer.alloc(0);
    for (let i = 0; i < 50 && !got.equals(want); i++) {
      await pause(200);
      if (existsSync(out)) got = readFileSync(out);
    }
    assert.equal(got.toString("hex"), want.toString("hex"), "cat received exactly the typed line and one newline");
  } finally {
    if (ours) {
      await hc(["kill", address]);
      // leave no finished terminal behind in the owner's list: remove it once it has ended
      for (let i = 0; i < 25; i++) {
        const g = await hc(["get", address, "--json"]);
        if (g.code !== 0 || JSON.parse(g.stdout)?.state !== "live") break;
        await pause(200);
      }
      await hc(["rm", address]);
    }
  }
});
