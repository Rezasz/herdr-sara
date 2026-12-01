#!/usr/bin/env node
// Scans files for secret-shaped text. Prints file:line and the rule name, never the matched text.
// Usage: node scripts/secret-scan.mjs <dir or file>… (missing paths are skipped with a note)
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const RULES = [
  ["api key (sk-)", /\bsk-[A-Za-z0-9_-]{16,}/],
  ["aws access key", /\bAKIA[0-9A-Z]{16}\b/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["github token", /\bgh[pousr]_[A-Za-z0-9]{20,}/],
  ["slack token", /\bxox[abposr]-[A-Za-z0-9-]{10,}/],
  ["zoho token", /\b1000\.[0-9a-f]{32}\.[0-9a-f]{32}\b/],
  ["bearer token", /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/],
  [
    "secret assignment",
    /(secret|passw(or)?d|token|api[_-]?key|credential|private[_-]?key)[\w-]*["']?\s*[:=]\s*["']?[A-Za-z0-9+/=_.~-]{12,}/i,
  ],
];
const MAX_BYTES = 5 * 1024 * 1024;

function* files(path) {
  const st = statSync(path);
  if (st.isFile()) {
    yield path;
    return;
  }
  for (const name of readdirSync(path).sort()) {
    if (name === ".git" || name === "node_modules") continue;
    yield* files(join(path, name));
  }
}

const targets = process.argv.slice(2);
if (targets.length === 0) {
  console.error("usage: secret-scan.mjs <dir or file>…");
  process.exit(2);
}
let scanned = 0;
const findings = [];
for (const target of targets) {
  if (!existsSync(target)) {
    console.log(`skip (missing): ${target}`);
    continue;
  }
  for (const file of files(target)) {
    if (statSync(file).size > MAX_BYTES) continue;
    const buf = readFileSync(file);
    if (buf.includes(0)) continue; // binary
    scanned++;
    buf
      .toString("utf8")
      .split("\n")
      .forEach((line, i) => {
        for (const [name, re] of RULES) if (re.test(line)) findings.push(`${relative(process.cwd(), file)}:${i + 1} ${name}`);
      });
  }
}
for (const f of findings) console.log(f);
console.log(`secret-scan: ${scanned} files, ${findings.length} findings`);
process.exit(findings.length ? 1 : 0);
