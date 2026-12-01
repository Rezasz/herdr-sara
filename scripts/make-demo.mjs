#!/usr/bin/env node
// Builds Harbor Notes, an invented project for trying Sara (and for its preview.png): a git repository with a
// HANDOFF.md, two plan files, some source, a history whose commits name their tasks, one unmerged branch and a little
// uncommitted work. Dates are relative to now, in this machine's local time, so the Gantt's Today line falls just
// after the work. Nothing is written outside the folder, nothing reaches the network, and git reads none of your
// own config (signing, hooks, templates).
// Usage: node scripts/make-demo.mjs <new or empty folder> [--now <ISO time>]
// Exit 0 = built, 2 = refused (nothing written), 1 = error. Then, in Sara: Add project… and pick the folder.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const USAGE = "usage: node scripts/make-demo.mjs <new or empty folder> [--now <ISO time>]";

function refuse(why) {
  console.error(`make-demo: ${why}\n${USAGE}`);
  process.exit(2);
}

const args = process.argv.slice(2);
let folder = null;
let nowArg = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--now") nowArg = args[++i] ?? "";
  else if (folder === null && !args[i].startsWith("-")) folder = args[i];
  else refuse(`unexpected argument ${JSON.stringify(args[i])}`);
}
if (folder === null) refuse("no folder given");
const NOW = new Date(nowArg === null ? Date.now() : Date.parse(nowArg));
if (Number.isNaN(NOW.getTime())) refuse(`--now is not a time: ${JSON.stringify(nowArg)}`);
const DIR = resolve(folder);
if (existsSync(DIR)) {
  let entries;
  try {
    entries = readdirSync(DIR);
  } catch {
    refuse(`${DIR} is not a folder`);
  }
  if (entries.length > 0) refuse(`${DIR} is not empty`);
}

// ---- time: local wall clock, days counted from today's midnight ----
const pad = (n) => String(n).padStart(2, "0");
const midnight = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate());
function at(day, hm) {
  const [h, m] = hm.split(":").map(Number);
  return new Date(midnight.getFullYear(), midnight.getMonth(), midnight.getDate() + day, h, m);
}
const local = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
const dateOf = (d) => local(d).slice(0, 10);
function offsetOf(d) {
  const off = -d.getTimezoneOffset();
  return `${off < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
}
const iso = (d) => `${local(d).replace(" ", "T")}:00${offsetOf(d)}`;

// ---- the project ----
// [id, title, status, start [day, "HH:MM"] | null, finish | null, milestone, risk, depends on, file the work touches]
const SY = [
  ["SY-1", "Change log table and migration", "done", [-12, "09:10"], [-12, "11:40"], "M1", "**security** (migration)", "—", "src/sync/changelog.ts"],
  ["SY-2", "Push queue with retry and backoff", "done", [-11, "09:05"], [-11, "13:20"], "M1", "standard", "SY-1", "src/sync/push-queue.ts"],
  ["SY-3", "Pull endpoint with cursor paging", "done", [-10, "10:00"], [-10, "15:45"], "M1", "**security** (auth)", "SY-1", "src/sync/pull.ts"],
  ["SY-4", "Offline store on the device", "done", [-9, "09:30"], [-8, "12:10"], "M1", "standard", "SY-2, SY-3", "src/sync/offline-store.ts"],
  ["SY-5", "Conflict detection per paragraph", "review", [-3, "10:00"], null, "M2", "standard", "SY-4", "src/sync/conflicts.ts"],
  ["SY-6", "Conflict rule and merge view", "blocked", null, null, "M2", "standard", "SY-5, owner's conflict rule", null],
  ["SY-7", "Sync status in the toolbar", "active", [-1, "14:00"], null, "M2", "standard", "SY-4", "src/sync/status-badge.ts"],
  ["SY-8", "Prune old offline edits", "todo", null, null, "M2", "standard", "SY-6", null],
];
const ED = [
  ["ED-1", "Block model and renderer", "done", [-12, "13:00"], [-11, "17:30"], "M1", "standard", "—", "src/editor/blocks.ts"],
  ["ED-2", "Markdown shortcuts", "done", [-10, "09:00"], [-10, "12:15"], "M1", "standard", "ED-1", "src/editor/shortcuts.ts"],
  ["ED-3", "Paste cleanup for rich text", "done", [-9, "13:30"], [-9, "18:05"], "M1", "**security** (untrusted HTML)", "ED-1", "src/editor/paste.ts"],
  ["ED-4", "Slash menu", "active", [-2, "09:20"], null, "M2", "standard", "ED-2", "src/editor/slash-menu.ts"],
  ["ED-5", "Inline images with upload", "fix", [-6, "10:00"], null, "M2", "**security** (file upload)", "ED-3", "src/editor/images.ts"],
  ["ED-6", "Keyboard shortcuts sheet", "todo", null, null, "M2", "standard", "ED-4", null],
  ["ED-7", "Find and replace", "todo", null, null, "M3", "standard", "ED-1", null],
];
const MB = [
  ["MB-1", "App shell and navigation", "done", [-8, "09:00"], [-7, "16:40"], null, null, null, "src/mobile/shell.ts"],
  ["MB-2", "Share sheet extension", "done", [-6, "09:15"], [-5, "11:30"], null, null, null, "src/mobile/share-sheet.ts"],
  ["MB-3", "Push notifications", "active", [-1, "10:30"], null, null, null, null, "src/mobile/push.ts"],
  ["MB-4", "Widget for recent notes", "todo", null, null, null, null, null, null],
  ["MB-5", "Store listing and screenshots", "todo", null, null, null, null, null, null],
];
const PLAN_DAY = -13;
const GROUPS = [
  { name: "Sync engine", code: "SY", scope: "sync", tasks: SY, plan: `docs/superpowers/plans/${dateOf(at(PLAN_DAY, "09:00"))}-sync-engine.md` },
  { name: "Editor", code: "ED", scope: "editor", tasks: ED, plan: `docs/superpowers/plans/${dateOf(at(PLAN_DAY, "09:00"))}-editor.md` },
  { name: "Mobile shell", code: "MB", scope: "mobile", tasks: MB, plan: null },
];
const cell = (t) => (t ? local(at(...t)) : "");

function handoff() {
  const tables = GROUPS.map((g) => [
    `${g.name} (code ${g.code}) — ${g.plan ? `plan \`${g.plan}\`, ` : ""}branch \`main\``,
    "",
    "| ID | Task | Status | Started | Finished |",
    "|---|---|---|---|---|",
    ...g.tasks.map(([id, title, status, s, f]) => `| ${id} | ${title} | ${status} | ${cell(s)} | ${cell(f)} |`),
    "",
  ].join("\n"));
  return `---
status: active
phase: M2 · Sync and editor
next: SY-5 review · ED-4 slash menu · MB-3 push notifications
tests: unit 214/214 · e2e 38/38 (${dateOf(at(-1, "18:00"))})
updated: ${local(NOW)} ${offsetOf(NOW)}
---

# Handoff

Harbor Notes is an invented notes app with offline sync. Sara's \`scripts/make-demo.mjs\` made it to show what Sara
does; nothing here is a real project.

## Needs you
- [ ] ${dateOf(NOW)} · **Conflict rule for two offline edits:** keep both versions side by side, or let the last writer
  win per paragraph? · blocks SY-6 (recommendation: the last writer wins per paragraph, and the older text stays in history)
- [ ] ${dateOf(NOW)} · Ship the slash menu (ED-4) behind a flag until the shortcuts sheet (ED-6) lands? (recommendation: yes)
- [ ] ${dateOf(at(-1, "09:00"))} · Keep offline edits for 30 days before pruning them (SY-8)? (recommendation: yes, it matches the
  sync window)

## Tasks

${tables.join("\n")}
## Follow-ups
- Pull paging (SY-3) re-reads the last page after a timeout. Harmless, but it doubles that request.
- The share sheet (MB-2) drops images over 20 MB without a message.
`;
}

function plan(g) {
  const title = `${g.name.replace(/\b\w/g, (c) => c.toUpperCase())} Implementation Plan`;
  return `# ${title}

**Code:** ${g.code}

| ID | Task | Milestone | Risk | Depends on |
|---|---|---|---|---|
${g.tasks.map(([id, t, , , , m, risk, deps]) => `| ${id} | ${t} | ${m} | ${risk} | ${deps} |`).join("\n")}
`;
}

// One short, plausible source file per task, so Files and the Git report have something to show.
const source = (id, title) => `// ${title} (${id})
export interface Change {
  id: string;
  noteId: string;
  at: number;
}

export function describe(change: Change): string {
  return \`\${change.noteId} changed at \${new Date(change.at).toISOString()}\`;
}
`;

// ---- git, with none of the user's config ----
// Inherited GIT_* variables are dropped: a GIT_DIR or GIT_WORK_TREE would point git at another repository.
const ENV = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Harbor Demo",
  GIT_AUTHOR_EMAIL: "demo@example.invalid",
  GIT_COMMITTER_NAME: "Harbor Demo",
  GIT_COMMITTER_EMAIL: "demo@example.invalid",
};
function git(args, when = null) {
  const env = when ? { ...ENV, GIT_AUTHOR_DATE: iso(when), GIT_COMMITTER_DATE: iso(when) } : ENV;
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "-c", "init.templateDir=", ...args], {
    cwd: DIR, env, stdio: ["ignore", "ignore", "pipe"],
  });
}
function put(rel, text) {
  const p = join(DIR, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}
function commit(message, when, files) {
  for (const [rel, text] of Object.entries(files)) put(rel, text);
  git(["add", "-A"]);
  git(["commit", "-q", "-m", message], when);
}

try {
  mkdirSync(DIR, { recursive: true });
  git(["init", "-q", "-b", "main"]);
  commit("chore: start harbor notes", at(PLAN_DAY, "09:00"), {
    "README.md": "# Harbor Notes\n\nAn invented notes app with offline sync, made by Sara's `scripts/make-demo.mjs`.\n",
    "CLAUDE.md": "# Harbor Notes: agent rules\n\nKeep HANDOFF.md current: one row per task in its group's table (todo, active, review, fix,\nblocked or done; times `YYYY-MM-DD HH:MM`), and put anything only the owner can decide under `## Needs you`,\nwith your recommendation.\n",
    "package.json": `${JSON.stringify({ name: "harbor-notes", private: true, version: "0.2.0", type: "module" }, null, 2)}\n`,
    ".gitignore": "node_modules/\ndist/\n",
    "src/sync/status-badge.ts": "// Sync status in the toolbar (SY-7)\nexport {};\n",
    ...Object.fromEntries(GROUPS.filter((g) => g.plan).map((g) => [g.plan, plan(g)])),
  });
  const done = GROUPS.flatMap((g) => g.tasks.filter((t) => t[2] === "done").map((t) => ({ g, t })))
    .sort((a, b) => at(...a.t[4]) - at(...b.t[4]));
  for (const { g, t: [id, title, , , finish, , , , file] } of done) {
    commit(`feat(${g.scope}): ${title[0].toLowerCase()}${title.slice(1)} (${id})`, at(...finish), { [file]: source(id, title) });
  }
  // ED-4 is on its own branch, two commits ahead; main moves on by three.
  git(["switch", "-q", "-c", "ed-4-slash-menu"]);
  commit("feat(editor): slash menu skeleton (ED-4)", at(-2, "11:00"), { "src/editor/slash-menu.ts": source("ED-4", "Slash menu") });
  commit("feat(editor): filter the slash menu as you type (ED-4)", at(-1, "16:10"), {
    "src/editor/slash-menu.ts": `${source("ED-4", "Slash menu")}\nexport const COMMANDS = ["heading", "list", "quote", "code", "image"];\n`,
  });
  git(["switch", "-q", "main"]);
  commit("fix(editor): retry a failed image upload (ED-5)", at(-3, "15:20"), { "src/editor/images.ts": source("ED-5", "Inline images with upload") });
  commit("feat(sync): detect conflicting paragraph edits (SY-5)", at(-2, "17:45"), { "src/sync/conflicts.ts": source("SY-5", "Conflict detection per paragraph") });
  commit("docs: update handoff", at(-1, "18:30"), { "HANDOFF.md": handoff() });
  // Work in progress: SY-7 edits a tracked file, MB-3 adds a new one.
  put("src/sync/status-badge.ts", `${source("SY-7", "Sync status in the toolbar")}\nexport const STATES = ["synced", "syncing", "offline"];\n`);
  put("src/mobile/push.ts", source("MB-3", "Push notifications"));
} catch (e) {
  console.error(`make-demo: ${e?.stderr?.toString().trim() || e?.message || e}`);
  process.exit(1);
}
console.log(`make-demo: Harbor Notes is in ${DIR}. In Sara, use Add project… and pick that folder.`);
