// Real git repositories for tests (owner rule: no git fakes). Global and system git config are ignored so the
// owner's signing or hook settings never reach a test repo.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Sara Test",
  GIT_AUTHOR_EMAIL: "sara@example.invalid",
  GIT_COMMITTER_NAME: "Sara Test",
  GIT_COMMITTER_EMAIL: "sara@example.invalid",
};

/** A fresh temp folder, resolved through symlinks (macOS /var → /private/var) so paths compare with git's. */
export function tempDir(prefix = "sara-test-") {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

/** Runs git in `cwd` with an argument array; `date` (ISO) pins author and committer dates. */
export function gitIn(cwd, args, { date } = {}) {
  const env = date ? { ...ENV, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : ENV;
  return execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function writeFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const p = join(dir, rel);
    if (content === null) {
      rmSync(p, { force: true });
      continue;
    }
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
}

/**
 * makeRepo(dir, {files, commits, branches, worktrees}) creates a real repository on branch `main`.
 * files: {path: string|Buffer} committed as "chore: initial".
 * commits: [{message, files?: {path: content|null (delete)}, date?}] applied in order.
 * branches: [name] created at HEAD. worktrees: [{path, branch, files?, message?}] via `git worktree add -b`.
 * Returns {dir, git(args) → stdout, head() → sha}.
 */
export function makeRepo(dir = tempDir(), { files = { "README.md": "# test\n" }, commits = [], branches = [], worktrees = [] } = {}) {
  mkdirSync(dir, { recursive: true });
  gitIn(dir, ["init", "-q", "-b", "main"]);
  writeFiles(dir, files);
  gitIn(dir, ["add", "-A"]);
  gitIn(dir, ["commit", "-q", "--allow-empty", "-m", "chore: initial"]);
  for (const c of commits) {
    writeFiles(dir, c.files || {});
    gitIn(dir, ["add", "-A"]);
    gitIn(dir, ["commit", "-q", "--allow-empty", "-m", c.message], { date: c.date });
  }
  for (const b of branches) gitIn(dir, ["branch", b]);
  for (const w of worktrees) {
    gitIn(dir, ["worktree", "add", "-q", "-b", w.branch, w.path]);
    if (w.files) {
      writeFiles(w.path, w.files);
      gitIn(w.path, ["add", "-A"]);
      gitIn(w.path, ["commit", "-q", "-m", w.message || `feat: ${w.branch}`]);
    }
  }
  return { dir, git: (args) => gitIn(dir, args), head: () => gitIn(dir, ["rev-parse", "HEAD"]).trim() };
}
