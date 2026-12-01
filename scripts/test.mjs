#!/usr/bin/env node
// Runs `node --test` from the repo root and fails when the run collects zero tests, or when a test file collects
// none (owner rule: a run that collects nothing is a failure, not a pass). Node reports a file without tests as one
// passing "test" named after the file's path, so tests are counted from a TAP copy of the run.
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const files = process.argv.slice(2);
const tapDir = mkdtempSync(join(tmpdir(), "sara-tap-"));
const tapFile = join(tapDir, "run.tap");
const child = spawn(
  process.execPath,
  [
    "--test",
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    "--test-reporter=tap",
    `--test-reporter-destination=${tapFile}`,
    ...(files.length ? files : ["test/**/*.test.mjs"]),
  ],
  { cwd: root, stdio: "inherit" },
);

child.on("close", (code) => {
  let tap = "";
  try {
    tap = readFileSync(tapFile, "utf8");
  } catch {}
  rmSync(tapDir, { recursive: true, force: true });
  const lines = tap.split("\n");
  let real = 0;
  const empty = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(not ok|ok) \d+ - (.*?)(?: # .*)?$/);
    if (!m) continue;
    const type = lines.slice(i + 1, i + 6).find((l) => /^\s*type: /.test(l)) || "";
    if (/'suite'/.test(type)) continue;
    if (/^\/.*\.(mjs|cjs|js)$/.test(m[2])) {
      if (m[1] === "ok") empty.push(m[2]);
    } else real++;
  }
  if (empty.length) console.error(`FAIL: test files that collected zero tests:\n  ${empty.join("\n  ")}`);
  if (real === 0) console.error("FAIL: the run collected zero tests");
  process.exit(empty.length || real === 0 ? 1 : (code ?? 1));
});
