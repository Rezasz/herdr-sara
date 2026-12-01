#!/usr/bin/env node
// Reviewer-only: applies each planted defect in a throwaway worktree, runs the test it must break, reverts,
// prints a results table and removes the worktree. Implementers write plant files; they never run this.
// Usage: node <repo>/scripts/run-plants.mjs [test/plants/<area>.plants.mjs …] [--ref=<commit>] [--worktree-root=<dir>]
// With no plant file it runs every test/plants/*.plants.mjs at the commit; finding none is a failure.
// A plant file default-exports [{ id, file, find, replace, test, name }]: `find` must occur exactly once in `file`,
// and the test called `name` in `test` must then fail on its own assertion (ERR_ASSERTION) to count as KILLED.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : fallback;
};
const plantArgs = args.filter((a) => !a.startsWith("--"));
const git = (cwd, a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function judge(tap, name) {
  const lines = tap.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(not ok|ok) \d+ - (.*?)(?: # .*)?$/);
    if (!m || m[2].replace(/\\#/g, "#").replace(/\\\\/g, "\\") !== name) continue;
    if (m[1] === "ok") return { result: "SURVIVED", detail: "test passed with the plant" };
    const block = [];
    for (let j = i + 1; j < lines.length && !/^\s*(not ok|ok) \d+ - /.test(lines[j]); j++) block.push(lines[j]);
    const text = block.join("\n");
    if (/code: '?ERR_ASSERTION'?/.test(text)) return { result: "KILLED", detail: "assertion failed" };
    // node's TAP reporter drops an AssertionError's code and name when `actual` holds a function it can't serialize
    // (SA-21's B4 plant, 2026-12-01). assert's own diff header still marks it; a named non-assertion error never counts.
    if (/^\s*\+ actual - expected\s*$/m.test(text) && !/^\s*name: '?(?!AssertionError\b)\w+/m.test(text)) {
      return { result: "KILLED", detail: "assertion failed (diff)" };
    }
    const err =(text.match(/^\s*name: '?(\w+)'?/m) || [])[1] || "unknown error";
    return { result: "SETUP-ERROR", detail: `failed without an assertion (${err})` };
  }
  return { result: "SETUP-ERROR", detail: "named test not found in the run" };
}

function runPlant(wt, p) {
  const row = { id: p.id, file: p.file, test: p.name };
  const file = join(wt, p.file);
  if (!existsSync(file)) return { ...row, result: "SETUP-ERROR", detail: "file not found" };
  const original = readFileSync(file, "utf8");
  const count = original.split(p.find).length - 1;
  if (count !== 1) return { ...row, result: "SETUP-ERROR", detail: `find occurs ${count} times` };
  writeFileSync(file, original.replace(p.find, () => p.replace));
  // A parent `node --test` sets NODE_TEST_CONTEXT, which turns a nested run's TAP into its private protocol.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  try {
    const r = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", `--test-name-pattern=^${escapeRe(p.name)}$`, p.test],
      { cwd: wt, encoding: "utf8", timeout: 180_000, env },
    );
    return { ...row, ...judge(r.stdout || "", p.name) };
  } finally {
    writeFileSync(file, original);
  }
}

const commit = git(repo, ["rev-parse", "--verify", `${opt("ref", "HEAD")}^{commit}`]).trim();
const root = opt("worktree-root", join(homedir(), "Developer"));
mkdirSync(root, { recursive: true });
const wt = join(root, `sara-plants-${commit.slice(0, 8)}-${process.pid}`);
git(repo, ["worktree", "add", "--detach", "-q", wt, commit]);
const results = [];
let fatal = null;
try {
  const dir = join(wt, "test/plants");
  const files = plantArgs.length
    ? plantArgs
    : existsSync(dir)
      ? readdirSync(dir).filter((f) => f.endsWith(".plants.mjs")).sort().map((f) => `test/plants/${f}`)
      : [];
  if (files.length === 0) throw new Error("no plant files: pass one, or add test/plants/*.plants.mjs");
  for (const f of files) {
    // a relative path names a plant file in the commit; an absolute one (a reviewer's list in a scratch folder) is used as it is
    const plants = (await import(pathToFileURL(isAbsolute(f) ? f : join(wt, f)).href)).default;
    if (!Array.isArray(plants) || plants.length === 0) throw new Error(`${f}: the plant file must default-export a non-empty array`);
    for (const p of plants) results.push({ set: basename(f, ".plants.mjs"), ...runPlant(wt, p) });
  }
} catch (e) {
  fatal = e;
} finally {
  try {
    git(repo, ["worktree", "remove", "--force", wt]);
  } catch {
    console.error(`could not remove ${wt}: it holds plants; remove it by hand, never merge it`);
  }
}

if (fatal) {
  console.error(`run-plants: ${fatal.message}`);
  process.exit(1);
}
console.log(`plants at ${commit.slice(0, 12)}`);
console.log("| set | plant | file | test | result | detail |");
console.log("|---|---|---|---|---|---|");
for (const r of results) console.log(`| ${r.set} | ${r.id} | ${r.file} | ${r.test} | ${r.result} | ${r.detail} |`);
const killed = results.filter((r) => r.result === "KILLED").length;
console.log(`plants: ${killed}/${results.length} killed`);
process.exit(killed === results.length ? 0 : 1);
