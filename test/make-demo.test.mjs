// scripts/make-demo.mjs (PUB-4): Sara's own parsers read the demo's HANDOFF.md and plans with nothing left over, its
// history and branch are real git, and a folder that is not empty is refused. The script runs for real into a temp
// folder; TZ=UTC pins its local times, and git reads no global or system config.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./helpers/git-fixture.mjs";
import { parseHandoff } from "../mods/sara/core/handoff.js";
import { dependsFromCell, parsePlan } from "../mods/sara/core/planfile.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts/make-demo.mjs");
const NOW = "2026-12-01T12:00:00Z";
const ENV = { ...process.env, TZ: "UTC", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: ENV });
const git = (dir, args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: ENV });

function demo() {
  const dir = join(tempDir("sara-demo-"), "harbor");
  const r = run([dir, "--now", NOW]);
  assert.equal(r.status, 0, r.stderr);
  return dir;
}

test("make-demo: the demo's HANDOFF.md and plans parse with nothing left over", () => {
  const dir = demo();
  const h = parseHandoff(readFileSync(join(dir, "HANDOFF.md"), "utf8"), { offsetMin: 0 });
  assert.equal(h.unparsed, 0);
  assert.equal(h.frontMatter.updated, "2026-12-01 12:00 +00:00");
  assert.deepEqual(h.tables.map((t) => t.preamble.code), ["SY", "ED", "MB"]);
  assert.deepEqual(h.tables.map((t) => t.rows.length), [8, 7, 5]);
  const rows = h.tables.flatMap((t) => t.rows);
  assert.deepEqual([...new Set(rows.map((x) => x.status))].sort(), ["active", "blocked", "done", "fix", "review", "todo"]);
  const now = Date.parse(NOW);
  for (const x of rows) {
    if (x.started !== null) assert.ok(x.started < now, `${x.id} started before --now`);
    if (x.finished !== null) assert.ok(x.started !== null && x.started < x.finished && x.finished < now, `${x.id} finished after it started`);
  }
  assert.equal(h.needs.length, 3);
  assert.ok(h.needs.every((n) => n.done === false && n.recommendation), "three open items, each with a recommendation");
  assert.deepEqual(h.needs[0].blocks, ["SY-6"]);
  assert.equal(h.followups.length, 2);

  const ids = rows.map((x) => x.id);
  for (const [t, code, count] of [[h.tables[0], "SY", 8], [h.tables[1], "ED", 7]]) {
    const plan = parsePlan(readFileSync(join(dir, t.preamble.planPath), "utf8"));
    assert.equal(plan.code, code);
    assert.equal(plan.tables[0].rows.length, count);
  }
  const sy = parsePlan(readFileSync(join(dir, h.tables[0].preamble.planPath), "utf8")).tables[0].rows;
  assert.deepEqual(dependsFromCell(sy.find((r) => r.id === "SY-4").dependsRaw, ids).ids, ["SY-2", "SY-3"]);
});

test("make-demo: each done task has its commit, one branch is unmerged, and the tree holds uncommitted work", () => {
  const dir = demo();
  const subjects = git(dir, ["log", "--format=%s", "main"]).trim().split("\n");
  for (const id of ["SY-1", "SY-2", "SY-3", "SY-4", "ED-1", "ED-2", "ED-3", "MB-1", "MB-2"]) {
    assert.ok(subjects.some((s) => s.endsWith(`(${id})`)), `a commit names ${id}`);
  }
  assert.equal(git(dir, ["rev-list", "--left-right", "--count", "main...ed-4-slash-menu"]).trim(), "3\t2", "main 3 ahead, the branch 2");
  // trimEnd: a porcelain line starts with its status, and " M" begins with a space
  assert.deepEqual(git(dir, ["status", "--porcelain"]).trimEnd().split("\n").sort(), [" M src/sync/status-badge.ts", "?? src/mobile/push.ts"]);
  assert.deepEqual([...new Set(git(dir, ["log", "--all", "--format=%an <%ae>"]).trim().split("\n"))], ["Harbor Demo <demo@example.invalid>"]);
  assert.match(git(dir, ["log", "-1", "--format=%aI", "main"]), /^2026-11-30T18:30:00/);
});

test("make-demo: a folder that is not empty, a missing folder or a bad --now is refused, and nothing is written", () => {
  const dir = tempDir("sara-demo-");
  writeFileSync(join(dir, "keep.txt"), "mine\n");
  const r = run([dir, "--now", NOW]);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not empty/);
  assert.equal(run([]).status, 2);
  assert.equal(run([join(dir, "new"), "--now", "yesterday"]).status, 2);
  assert.deepEqual(readdirSync(dir), ["keep.txt"]);
  assert.equal(readFileSync(join(dir, "keep.txt"), "utf8"), "mine\n");
});
