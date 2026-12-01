// Node twin of the Herdr host (plan: Shared contracts → Host). Adapters receive the same shape inside the mod.
// Measured in Herdr at O-1: readTextFile and writeTextFile reject past exactly 1 MiB, and writeTextFile is a real
// compare-and-swap. Deliberately conservative where Herdr differs or is unmeasured: writeTextFile needs the parent
// folder to exist (Herdr creates it), exec rejects on timeout, and `hc` refuses unless a fake is passed (tests must
// never reach real terminals).
import { spawn } from "node:child_process";
import { watch, mkdtempSync, realpathSync } from "node:fs";
import { readFile, rename, stat, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const MiB = 1024 * 1024;
// The owner's clipboard may hold a secret, so no test may read or overwrite it, even through a regression in the code
// under test (SA-24's review, 2026-12-01). An exec naming pbcopy or pbpaste, as its command or in any argument, is refused.
const CLIPBOARD = /\bpb(copy|paste)\b/;
// Nor may a test launch an app on the owner's screen (SA-32's Open in editor runs `open -a`): `open`, `xdg-open` and
// `osascript` are refused, whatever folder they are named from, and so is a shell, `env` or `xargs` handed one of them.
const LAUNCHER = /^(?:.*\/)?(?:open|xdg-open|osascript)$/;
const RELAY = /^(?:.*\/)?(?:sh|bash|zsh|dash|env|xargs)$/;
const LAUNCH_WORD = /(?:^|[\s;&|(`'"/])(?:open|xdg-open|osascript)(?=[\s;&|)`'"]|$)/;

export function makeNodeHost({
  appHome = realpathSync(mkdtempSync(join(tmpdir(), "sara-apphome-"))),
  home = homedir(),
  now = () => Date.now(),
  checking = false,
  hc = null,
  run = null,
  knownAgents = null,
  setShared = null,
  herdr = null,
  visible = true,
} = {}) {
  const calls = { exec: [], hc: [], run: [], read: [], write: [], setShared: [] };
  const writeLocks = new Map();

  function exec(cmd, args = [], { cwd, on = null, timeout = 30_000 } = {}) {
    calls.exec.push({ cmd, args: [...args], cwd, on });
    if (on) return Promise.reject(new Error(`exec on another machine is not available in tests (on: ${on})`));
    if ([cmd, ...args].some((a) => typeof a === "string" && CLIPBOARD.test(a))) {
      return Promise.reject(new Error(`the clipboard is off limits in tests: ${basename(String(cmd))} was not run`));
    }
    const relayed = RELAY.test(String(cmd)) && args.some((a) => typeof a === "string" && LAUNCH_WORD.test(a));
    if (LAUNCHER.test(String(cmd)) || relayed) {
      return Promise.reject(new Error(`launching apps is off limits in tests: ${basename(String(cmd))} was not run`));
    }
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawn(cmd, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
      } catch (e) {
        reject(e);
        return;
      }
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (d) => {
        if (stdout.length < 8 * MiB) stdout += d;
      });
      child.stderr.on("data", (d) => {
        if (stderr.length < 8 * MiB) stderr += d;
      });
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, Math.min(timeout, 600_000));
      child.on("error", (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on("close", (code, signal) => {
        clearTimeout(timer);
        if (timedOut) reject(new Error(`${cmd} timed out after ${timeout} ms`));
        else resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr });
      });
    });
  }

  async function readTextFile(path, { on = null } = {}) {
    calls.read.push(path);
    if (on) throw new Error(`readTextFile on another machine is not available in tests (on: ${on})`);
    let st;
    try {
      st = await stat(path);
    } catch (e) {
      if (e.code === "ENOENT") return null;
      throw e;
    }
    if (st.size > MiB) throw new Error(`file larger than 1 MiB: ${path}`);
    return readFile(path, "utf8");
  }

  // One write at a time per path, so two writers holding the same `expected` see a real compare-and-swap.
  function writeTextFile(path, text, expected) {
    calls.write.push(path);
    const prev = writeLocks.get(path) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      if (Buffer.byteLength(text, "utf8") > MiB) throw new Error(`text exceeds 1 MiB: ${path}`);
      let current = null;
      try {
        current = await readFile(path, "utf8");
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      if (current !== expected) {
        throw new Error(expected === null ? `file already exists: ${path}` : `stale snapshot: ${path}`);
      }
      const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString("hex")}.tmp`);
      await writeFile(tmp, text, { flag: "wx" });
      await rename(tmp, path);
      return null;
    });
    writeLocks.set(path, next);
    return next;
  }

  function watchFolder(dir) {
    let watcher = null;
    let settled = false;
    let settle;
    const p = new Promise((resolve) => {
      settle = (paths) => {
        if (settled) return;
        settled = true;
        try {
          watcher?.close();
        } catch {}
        resolve(paths);
      };
      try {
        watcher = watch(dir, { recursive: true }, (_event, name) => settle([name ? join(dir, String(name)) : dir]));
      } catch {
        settle([dir]);
      }
    });
    p.cancel = () => settle([]);
    return p;
  }

  return {
    exec,
    hc: (args) => {
      calls.hc.push([...args]);
      if (!hc) return Promise.reject(new Error("hc is not available in tests: pass a fake as makeNodeHost({ hc })"));
      return hc(args);
    },
    readTextFile,
    writeTextFile,
    watchFolder,
    run: (name, args = {}) => {
      calls.run.push({ name, args });
      return run ? run(name, args) : null;
    },
    knownAgents: async () =>
      knownAgents
        ? knownAgents()
        : [{ key: "claude", name: "Claude Code", icon: null, tint: false, tile: null, color: null, shell: false, agent: true, run: ["claude"], installed: true }],
    // Herdr's setShared(key, value): copies that read the key re-render (the workspace bumps "sara.rev").
    setShared: (key, value) => {
      calls.setShared.push({ key, value });
      return setShared ? setShared(key, value) : null;
    },
    // Herdr live data (terminals(), agents(), panes(), spaces(), machines()); tests pass captured fixtures.
    herdr: () => (herdr ? herdr() : { terminals: [], agents: [], panes: [], spaces: [], machines: [] }),
    // window()?.visible in the app; false pauses polling.
    visible: () => (typeof visible === "function" ? visible() : visible),
    now,
    home: () => home,
    appHome: () => appHome,
    checking: () => checking,
    calls,
  };
}
