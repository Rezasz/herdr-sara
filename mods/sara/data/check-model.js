// Fixed model served under `herdr-app check` and by the workspace stub path (no IO, no clock): one project with 3
// groups, 8 tasks and 2 needs, plus 2 sessions (one waiting for a permission, one working). Invented data with
// placeholder paths; every view renders it, so it covers every delivery state and a mix of linked and unlinked rows.
// Times are UTC+04:00 wall clock written as UTC; `month` is 1-based (the history runs 28 Nov → 1 Dec 2026).

const local = (month, day, h, m) => Date.UTC(2026, month - 1, day, h - 4, m);

const HOME = "/Users/owner/Projects/harbor";
const FILE = `${HOME}/HANDOFF.md`;
const BUILT_AT = local(12, 1, 9, 30);

const task = (id, title, status, delivery, group, line, over = {}) => ({
  key: `harbor:${id}`,
  id,
  title,
  status,
  delivery,
  group,
  started: null,
  finished: null,
  earliestStart: null,
  planned: null,
  risk: null,
  deps: [],
  gates: [],
  source: { repoId: "app", checkout: HOME, file: FILE, line },
  conflicts: [],
  ...over,
});

const needs = (id) => ({ id, source: "title", raw: `needs ${id}` });

const tasks = [
  task("UI-1", "Design tokens and base layout", "done", "complete", "UI", 24, { started: local(11, 28, 9, 0), finished: local(11, 28, 11, 40) }),
  task("UI-2", "Note list and editor", "review", "in_review", "UI", 25, { started: local(11, 29, 9, 15), risk: "standard" }),
  task("UI-3", "Search palette (needs UI-2)", "active", "in_progress", "UI", 26, { started: local(12, 1, 8, 5), deps: [needs("UI-2")] }),
  task("API-1", "Sign-in and session tokens", "done", "complete", "API", 29, { started: local(11, 28, 9, 30), finished: local(11, 29, 12, 10), risk: "security" }),
  task("API-2", "Sync endpoint", "fix", "in_progress", "API", 30, { started: local(11, 30, 10, 0), risk: "standard" }),
  task("API-3", "Offline queue (needs API-2)", "todo", "planned", "API", 31, { deps: [needs("API-2")] }),
  task("QA-1", "Keyboard and contrast pass (needs UI-1)", "todo", "ready", "QA", 34, { deps: [needs("UI-1")] }),
  task("QA-2", "Release rehearsal", "blocked", "blocked", "QA", 35, { earliestStart: local(12, 8, 0, 0), gates: ["M2 gate"] }),
];

const group = (code, name, planPath) => ({ id: code, code, name, planPath, taskIds: tasks.filter((t) => t.group === code).map((t) => t.id) });

export const CHECK_MODEL = {
  builtAt: BUILT_AT,
  projects: [
    {
      id: "harbor",
      name: "Harbor Notes",
      tz: { name: "UTC+04:00", offsetMin: 240 },
      workspaceFolder: { path: HOME, machine: null },
      sensitive: [".env*", "*.pem"],
      repos: [
        {
          id: "app",
          root: HOME,
          machine: null,
          label: "app",
          state: "live",
          error: null,
          live: { checkout: HOME, path: FILE, updatedMs: local(12, 1, 9, 12), mtimeMs: local(12, 1, 9, 12), sizeBytes: 6144, pinned: false },
          lastGood: null,
        },
      ],
      source: { state: "live", asOfMs: local(12, 1, 9, 12), error: null },
      hasSnapshot: false,
      frontMatter: { status: "active", phase: "M2 · Sync", next: "UI-3 search palette", updated: "2026-12-01 09:12 +04" },
      groups: [group("UI", "Interface", "docs/plans/interface.md"), group("API", "Sync API", "docs/plans/sync-api.md"), group("QA", "Release checks", null)],
      tasks,
      needs: [
        {
          key: "c0ffee01",
          done: false,
          date: "2026-11-30",
          text: "UI-3: keep fuzzy ranking, or match prefixes only? (recommendation: fuzzy, prefix matches first)",
          recommendation: "fuzzy, prefix matches first",
          answeredAt: null,
          answer: null,
          taskIds: ["UI-3"],
          blocks: [],
          source: { file: FILE, line: 8 },
        },
        {
          key: "c0ffee02",
          done: false,
          date: "2026-12-01",
          text: "Confirm the launch window with the domain owner · blocks QA-2",
          recommendation: null,
          answeredAt: null,
          answer: null,
          taskIds: ["QA-2"],
          blocks: ["QA-2"],
          source: { file: FILE, line: 10 },
        },
      ],
      followups: [{ id: "fcheck01", text: "Replace the placeholder sync interval with a measured one." }],
      milestones: [{ ms: local(12, 8, 0, 0), label: "Release window opens", kind: "milestone" }],
      unparsed: 0,
    },
  ],
};

export const CHECK_SESSIONS = [
  {
    address: "t3",
    machine: null,
    spaceId: "spcheck1",
    tabId: "tbcheck1",
    paneId: "pn3",
    cwd: HOME,
    branch: "ui-3",
    app: "claude",
    programName: "Claude Code",
    herdrStatus: "blocked",
    labels: { "sara.project": "harbor", "sara.task": "UI-3" },
    parent: null,
    wfc: { sessionId: "check-0001", state: "waiting", kind: "permission", since: BUILT_AT - 4 * 60_000, account: "main", asksQuestion: false, tty: "ttys004", pid: 41022 },
    projectId: "harbor",
    taskKey: "harbor:UI-3",
    link: "label",
    role: "task",
    column: "needs",
    waiting: "permission",
    waitSinceMs: BUILT_AT - 4 * 60_000,
    account: "main",
  },
  {
    address: "t4",
    machine: null,
    spaceId: "spcheck1",
    tabId: "tbcheck2",
    paneId: "pn4",
    cwd: HOME,
    branch: "api-2",
    app: "claude",
    programName: "Claude Code",
    herdrStatus: "working",
    labels: { "sara.project": "harbor", "sara.task": "API-2" },
    parent: null,
    wfc: { sessionId: "check-0002", state: "working", kind: null, since: BUILT_AT - 12 * 60_000, account: "main", asksQuestion: false, tty: "ttys005", pid: 41188 },
    projectId: "harbor",
    taskKey: "harbor:API-2",
    link: "branch",
    role: "task",
    column: "working",
    waiting: null,
    waitSinceMs: null,
    account: "main",
  },
];
