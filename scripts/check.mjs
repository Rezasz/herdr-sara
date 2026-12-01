#!/usr/bin/env node
// `herdr-app check` on the Sara mod, then on every probe mod under test/probes/.
// A check loads the mod and renders it once; async work started in init() is not awaited.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const targets = [join(root, "mods/sara")];
const probes = join(root, "test/probes");
if (existsSync(probes)) {
  for (const name of readdirSync(probes).sort()) {
    const dir = join(probes, name);
    if (!statSync(dir).isDirectory()) continue;
    // A probe holding a `live-only` file needs async work a check never awaits; the orchestrator runs it live.
    if (existsSync(join(dir, "live-only"))) console.log(`skip (live-only) ${dir.slice(root.length + 1)}`);
    else targets.push(dir);
  }
}

let failed = 0;
for (const dir of targets) {
  const r = spawnSync("herdr-app", ["check", dir], { encoding: "utf8", timeout: 120_000 });
  const ok = r.status === 0;
  console.log(`${ok ? "PASS" : "FAIL"} herdr-app check ${dir.slice(root.length + 1)}`);
  if (!ok) {
    failed++;
    process.stdout.write(`${r.stdout || ""}${r.stderr || ""}${r.error ? String(r.error) + "\n" : ""}`);
  }
}
console.log(`check: ${targets.length - failed}/${targets.length} passed`);
process.exit(failed ? 1 : 0);
