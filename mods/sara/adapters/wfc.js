// Widget For Claude source: reads the WFC session records, read-only, and says which of them are live.
// Never writes to the WFC folder. A record's `message` and `action` are not kept (core/wfc.js drops them) and nothing
// here logs or returns text from a bad record: only the file name and the error's `name`.
import { isLive, parseAccountNames, parsePsRows, tryParseWfcRecord } from "../core/wfc.js";
import { createSerial } from "./serial.js";

// A watch pending for longer than this is cancelled and started again by refresh(): Herdr can lose a `watchFolder` call
// (a reload or a layout switch), and then nothing would ever wake the loop (O-3 L1). Its own read catches any change in
// between.
export const REARM_MS = 60_000;

// Optional names for Claude config folders other than ~/.claude, beside this mod's code: {"~/.claude-work": "work"}.
export const ACCOUNT_NAMES = "mods/sara/data/accounts.json";

export function createWfcSource(host, { dir = host.home() + "/Library/Application Support/WidgetForClaude/sessions" } = {}) {
  let names = null; // read once, at the first read of the records (after the listing's exec, so it can settle)
  let records = new Map(); // file name → WfcSession, every readable record
  let live = []; // the records whose process is running claude, ordered by file name
  let lastLive = new Map(); // their file names → "pid\0since" as last confirmed by ps
  let first = Promise.resolve();
  let sig = "[]";
  let onChange = () => {};
  let stopped = true;
  let looping = false;
  let watching = null; // the pending watchFolder promise, cancelled by stop()
  let watchSince = null; // host.now() when `watching` was registered
  let loopGen = 0; // a loop that is not the current one has been replaced by a re-armed watch and ends at its next step
  let epoch = 0; // stop() moves it: a read that began before it publishes nothing
  const warned = new Set();

  const warnOnce = (file, name, listing = false) => {
    const k = `${file}\0${name}`;
    if (warned.has(k)) return;
    warned.add(k);
    console.warn(listing ? `wfc: ${file}: ${name}` : `wfc: skipped ${file}: ${name}`);
  };

  // → file names ending .json (`*.tmp` and anything else skipped), or null when the folder cannot be listed.
  async function listFiles() {
    try {
      const r = await host.exec("ls", ["-1", dir]);
      if (r.code !== 0) {
        // names the folder and the exit code only: ls's stderr is not echoed
        warnOnce(`cannot list ${dir}`, `exit ${r.code}`, true);
        return null;
      }
      return r.stdout.split("\n").filter((n) => n.endsWith(".json")).sort();
    } catch (e) {
      warnOnce(dir, e?.name ?? "Error");
      return null;
    }
  }

  async function readRecords(files) {
    const home = host.home();
    names ??= parseAccountNames(await host.readTextFile(`${host.appHome()}/${ACCOUNT_NAMES}`).catch(() => null));
    const next = new Map();
    await Promise.all(
      files.map(async (file) => {
        let raw;
        try {
          raw = await host.readTextFile(`${dir}/${file}`);
        } catch (e) {
          warnOnce(file, e?.name ?? "Error");
          return;
        }
        if (raw == null) return; // removed between the listing and the read
        const r = tryParseWfcRecord(raw, file, home, names);
        if (r.session) next.set(file, r.session);
        else warnOnce(file, r.error);
      }),
    );
    return next;
  }

  const stamp = (rec) => `${rec.pid}\0${rec.since}`;

  // One `ps` call for every valid pid; a row's start time is now − etime. → the file names of the live records.
  // Only pids 1..99999 are passed: one invalid pid makes ps print nothing for all of them. A record with another
  // pid is not live. Throws when ps itself failed (exit non-zero with output on stderr, or not run at all); ps exits 1
  // with nothing on stderr when no pid matched, which is an answer: nobody is live.
  async function liveFilesOf(recs) {
    const files = [...recs.keys()].sort();
    const valid = (rec) => Number.isInteger(rec.pid) && rec.pid >= 1 && rec.pid <= 99999;
    const pids = [...new Set(files.map((f) => recs.get(f)).filter(valid).map((rec) => rec.pid))];
    if (!pids.length) return [];
    const r = await host.exec("ps", ["-o", "pid=,etime=,comm=", "-p", pids.join(",")]);
    if (r.code !== 0 && (r.code !== 1 || String(r.stderr ?? "").trim() !== "")) throw Object.assign(new Error("ps failed"), { name: "PsFailed" });
    const rows = new Map(parsePsRows(r.stdout, host.now()).map((x) => [x.pid, x]));
    return files.filter((f) => valid(recs.get(f)) && isLive(recs.get(f), rows.get(recs.get(f).pid)));
  }

  // ok = false when the folder is missing. A failed `ps` keeps a record's last liveness answer only while its pid and
  // `since` are unchanged; any other record is not live. A read that was in flight when stop() was called ends without
  // publishing: a file that landed after stop() must not show (the "source follows the folder" flake).
  async function readAll() {
    const mine = epoch;
    const files = await listFiles();
    let nextRecords = new Map();
    let liveFiles = [];
    if (files !== null) {
      nextRecords = await readRecords(files);
      try {
        liveFiles = await liveFilesOf(nextRecords);
      } catch (e) {
        warnOnce("ps", e?.name ?? "Error");
        liveFiles = [...lastLive].filter(([f, k]) => nextRecords.has(f) && stamp(nextRecords.get(f)) === k).map(([f]) => f);
      }
    }
    if (mine !== epoch) return { ok: true, changed: false };
    records = nextRecords;
    lastLive = new Map(liveFiles.map((f) => [f, stamp(records.get(f))]));
    live = liveFiles.map((f) => records.get(f));
    // signed without `updated`: WFC moves it on every write, and a write that moves nothing else is not a change
    const next = JSON.stringify(live, (k, v) => (k === "updated" ? undefined : v));
    const changed = next !== sig;
    sig = next;
    return { ok: files !== null, changed };
  }

  // Reads run one at a time. The first starts inside start(), which the workspace calls from init: Herdr drops host
  // calls queued from init as promise jobs (adapters/serial.js). refresh() abandons a read stuck for over a minute.
  const serial = createSerial({ now: () => host.now(), stuckMs: 60_000, onStuck: () => warnOnce("queue", "Stuck", true) });

  // Register the next watch before reading, so a change that lands during the read wakes the loop again.
  async function loop(firstDone) {
    if (looping) return firstDone();
    looping = true;
    const mine = ++loopGen;
    try {
      while (!stopped && mine === loopGen) {
        watching = host.watchFolder(dir);
        watchSince = host.now();
        const woke = watching;
        const { ok, changed } = await serial(readAll);
        firstDone();
        if (mine !== loopGen) return;
        if (changed) onChange();
        if (!ok) {
          // no folder: nothing will wake the pending watch, so cancel it and swallow what that rejects with;
          // refresh() restarts the loop once the folder exists
          woke.catch(() => {});
          try {
            woke.cancel?.();
          } catch {}
          break;
        }
        await woke;
      }
    } catch (e) {
      if (mine === loopGen) warnOnce("watch", e?.name ?? "Error");
    } finally {
      if (mine === loopGen) {
        looping = false;
        watching = null;
        watchSince = null;
      }
      firstDone();
    }
  }

  // Gives up a watch that has had no answer for REARM_MS and starts the loop again. The old loop is replaced, not awaited:
  // the call it waits on may be lost for good.
  function rearm() {
    const old = watching;
    loopGen++;
    looping = false;
    watching = null;
    watchSince = null;
    if (old) {
      old.catch?.(() => {});
      try {
        old.cancel?.();
      } catch {}
    }
    loop(() => {});
  }

  return {
    // Resolves after the first full read; the watch loop then runs until stop().
    start(cb) {
      if (typeof cb === "function") onChange = cb;
      if (!stopped) return first;
      stopped = false;
      first = new Promise((resolve) => {
        loop(resolve);
      });
      return first;
    },
    stop() {
      stopped = true;
      epoch++;
      try {
        watching?.cancel?.();
      } catch {}
    },
    sessions() {
      return live.map((s) => ({ ...s }));
    },
    // Re-reads the folder and re-checks the processes; call it on a timer, because a crashed claude leaves its record
    // behind with no folder event. Restarts the watch loop when it ended because the folder was missing.
    async refresh() {
      serial.unstick();
      const r = await serial(readAll);
      if (r.changed) onChange();
      if (stopped) return;
      if (looping && watchSince !== null && host.now() - watchSince > REARM_MS) rearm();
      else if (!looping && r.ok) loop(() => {});
    },
  };
}
