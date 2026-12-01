#!/usr/bin/env node
// Parses HANDOFF files in memory and prints per file only counts, never content:
//   <path>: rows R / unparsed U / needs N      or      <path>: ERROR <e.name>
// A path that is a file is parsed; a folder is searched to depth 3 for HANDOFF.md in main checkouts (a `.git`
// directory next to it; linked worktrees have a `.git` file and are skipped). Default: ~/Projects.
// Run on test/fixtures only while building; the orchestrator runs it over the real folders.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseHandoff } from "../mods/sara/core/handoff.js";

const MAX_DEPTH = 3;
const SKIP = new Set(["node_modules", ".git", "dist", "build", ".next", ".venv", "Library"]);

function isMainCheckout(dir) {
  try {
    return statSync(join(dir, ".git")).isDirectory();
  } catch {
    return false;
  }
}

function findHandoffs(dir, depth, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.some((e) => e.name === "HANDOFF.md" && e.isFile()) && isMainCheckout(dir)) out.push(join(dir, "HANDOFF.md"));
  if (depth >= MAX_DEPTH) return;
  for (const e of entries) {
    if (e.isDirectory() && !SKIP.has(e.name)) findHandoffs(join(dir, e.name), depth + 1, out);
  }
}

function expand(arg) {
  const path = arg.startsWith("~/") ? join(homedir(), arg.slice(2)) : arg;
  let st;
  try {
    st = statSync(path);
  } catch {
    return [path];
  }
  if (!st.isDirectory()) return [path];
  const out = [];
  findHandoffs(path, 0, out);
  return out.sort();
}

const args = process.argv.slice(2);
const targets = (args.length ? args : [join(homedir(), "Projects")]).flatMap(expand);
for (const file of targets) {
  try {
    const h = parseHandoff(readFileSync(file, "utf8"), { offsetMin: 240 });
    const rows = h.tables.reduce((n, t) => n + t.rows.length, 0);
    console.log(`${file}: rows ${rows} / unparsed ${h.unparsed} / needs ${h.needs.length}`);
  } catch (e) {
    console.log(`${file}: ERROR ${e?.name ?? "Error"}`);
  }
}
