<p align="center">
  <img src="assets/sara.png" width="160" alt="Sara">
</p>

# Sara

A Herdr Desktop layout for supervising Claude Code builds. Sara reads what your builds already write: each repo's
`HANDOFF.md`, its plan files and its git history. In one window it shows the decisions waiting on you across
projects, the plan as a work breakdown and a Gantt chart, the live Claude sessions, and the terminal of the task
you picked.

![Sara](preview.png)

The logo is a portrait of [Sara](https://www.linkedin.com/in/sarazamani1/).

## Why
With several Claude Code builds running, the questions they leave for you are spread across one HANDOFF file per
repo and one terminal per session. Sara collects them into a single queue. When you answer, the answer goes back to
the line the question came from. The rest of the window shows where each build stands: what is done, what is late,
which session works on what, and what changed in git.

## Features
- **One decision queue.** Sessions waiting on you come first, then each project's open `## Needs you` items with their
  recommendations. Answer, Defer, Request more evidence or Open terminal. An answer is written back into that repo's
  `HANDOFF.md`, one line, after you confirm it.
- **Work breakdown and Gantt.** Each project's task tables become a tree of groups and tasks with their state. The
  Gantt has Sprint (days) and Roadmap (weeks and months) views, drawn from actual or planned dates.
- **Live board.** The Claude sessions in Herdr, in four columns: Needs you, Working, Finished and Idle. Each card
  shows its Claude Code subagent lanes. An Activity feed lists what changed.
- **Git report.** History with task IDs, branches and worktrees with ahead and behind counts, and the working changes.
  Git runs read-only, with hooks, filters and network access off.
- **Files and Prepare handoff.** Browse a checkout, select lines, and hand them to a session as a brief file.
- **Terminal dock.** The selected task's terminal sits under the views. Expand it to take the whole work column.
- **Follows your work.** Sara shows the project of the space you're in, as Herdr's own header names it. A git repo
  with a `HANDOFF.md` that Sara doesn't have yet is added as its own project the first time you work in it. A space on
  another machine matches by its name, then its folder's (`…/lumen` → lumen, from your `~/Projects` checkout). Projects
  open in Herdr come first in the project menu, with a dot. A project you pick by hand stays until the space you're in
  changes, or its folder does (another tab, a `cd`), and after Sara reloads.

## Screenshots
The screenshots show Harbor Notes, the invented project `scripts/make-demo.mjs` builds (see Quick start).

**Gantt, Sprint view.** Each bar runs from a task's recorded start to its finish, or to now while it runs. Tasks
with no dates are listed under the chart, with the task each one waits on.

![The Gantt's Sprint view of the Harbor Notes demo](assets/screenshots/gantt.png)

## Install
Sara is in Herdr's community gallery, [herdr.dev/layouts](https://herdr.dev/layouts). To add it, tell your agent:

```
Read ~/.config/herdr-app/AGENTS.md, then add this layout: herdr.dev/layouts/Rezasz/herdr-sara
```

The agent reads Sara's files first, then copies the layout and the mod into `~/.config/herdr-app`.

Or install by hand (needs Node 22 or later):

```sh
git clone https://github.com/Rezasz/herdr-sara.git
cd herdr-sara
node scripts/install.mjs --dry-run   # print what it would write
node scripts/install.mjs             # copy the mod and the layout into ~/.config/herdr-app
```

Then pick **sara** in Herdr's layout switcher (`ctrl-shift-l`), or run
`herdr-app do layout.switch '{"name":"sara"}'`. The switcher also takes you back to your own layout.

The installer writes only Sara's files: `mods/sara/`, `layouts/sara.json`, `layouts/sara.svg`, and the `sara/` data
folder with its manifest. It refuses symlinks and never overwrites a file you edited. It leaves your other layouts,
mods, `keys.json` and `settings.json` alone. `--home <dir>` (or `HERDR_APP_HOME`) installs into another app home.

| Needs | |
|---|---|
| Herdr Desktop | `herdr-app`, tested on 0.1.18 |
| Claude Code | the `claude` agent Herdr knows; Sara starts it with Herdr's own entry, unchanged |
| git | 2.44 or later, for the Git report and Files |
| Node | 22 or later, only for the installer and the tests |
| System | macOS, tested. Linux: best effort, untested: Copy and Open in editor don't work there. Windows: not supported |
| Widget For Claude | optional, macOS. If you use it, Sara reads its session records for a sharper session status. Without it, the Board shows Herdr's own agent states |

## Quick start
1. Open the project menu (top left), pick **Add project…**, then the folder of a repo with a `HANDOFF.md`.
   **Discover repos…** lists the repos in `~/Projects`: tick the ones you want, and each becomes its own project
   (or pick "One new project" to group them). **Remove project…** takes a project off the list; its repos and files
   stay where they are, and so do Sara's records for it, which a project added later under the same name picks up.
   Sara never adds a removed project or repo back on its own; adding it by hand does.
2. The views fill from that repo. Pick a task in the work breakdown: the Inspector on the right shows its summary,
   dependencies, decisions and session.
3. Start Claude on the task from the Inspector, or **Resume** the project's own session from the header. Both name
   the terminal and the command before anything runs.
4. When a session asks you something, it moves to **Needs you** on the Board and to the top of the Overview's queue.
   Answer it there.

No project to try it on? `node scripts/make-demo.mjs ~/harbor-demo` builds Harbor Notes, an invented one: a git repo
with a HANDOFF.md, two plans, history and a branch. Then add that folder.

## What Sara expects in your repo
A `HANDOFF.md` at the repo's root. A small one:

```markdown
---
status: active
phase: M1 · Search
next: SR-3 · ranking
tests: unit 41/41 · e2e 12/12 (2026-12-01)
updated: 2026-12-01 17:40 +04
---

# Handoff

## Needs you
- [ ] 2026-12-01 · Keep fuzzy ranking for short queries? (recommendation: yes, it catches typos)

## Tasks
Search (code SR) — plan `docs/superpowers/plans/2026-11-28-search.md`, branch `search`

| ID | Task | Status | Started | Finished |
|---|---|---|---|---|
| SR-1 | Index builder | done | 2026-11-28 09:10 | 2026-11-28 11:02 |
| SR-2 | Query parser | active | 2026-11-29 08:30 | |
| SR-3 | Ranking | todo | | |

## Follow-ups
- Long queries are slow on the first run.
```

- **Front matter:** `status`, `phase`, `next`, `tests`, `hosting`, `live` and `updated` show in the Overview. None is
  required.
- **Needs you:** one `- [ ]` item per question, with its date and a `(recommendation: …)`. An answer from Sara ticks
  the box and appends ` → ANSWERED <date> <time>: <answer>` to that line.
- **Tasks:** above each table, a line naming the group and its code, `(code SR)`. The table's columns are `ID`,
  `Task` (or `Title`), `Status`, `Started` and `Finished`. Status is one of todo, active, review, fix, blocked or
  done. Times are `YYYY-MM-DD HH:MM` at the project's UTC offset; a new project takes your machine's.
- **Plans (optional):** `docs/superpowers/plans/*.md`, with a `**Code:** SR` line under the title and a task table
  with `Risk` and `Depends on` columns. Sara takes each task's dependencies and risk from it.

Ask Claude to keep this file current: one line in your `CLAUDE.md` does it.

## Keys
| Where | Key | Does |
|---|---|---|
| Work breakdown, Gantt rows | Up / Down | Move |
| | Left | Close an open group, else go to the parent |
| | Right | Open a closed group, else go to its first child |
| | Enter | Select |
| | Home / End | First / last row |
| Gantt | `-` / `=` | Zoom out / in |
| | `f` / `t` | Fit / today |
| | `[` / `]` | Pan by a quarter of the view |
| Dock bar | Up / Down | Taller / shorter by 24 px |
| | Home / End | Smallest (120 px) / largest |
| | Escape | Restore an expanded dock |
| Command palette | Sara: expand the terminal dock | The terminal takes the work column |
| | Sara: restore the terminal dock | Back to the views |

## Update
```sh
git pull
node scripts/install.mjs
```

If you edited a file in the installed copy, the install stops and names the file. It never overwrites your edit.

Added by your agent from herdr.dev? Ask it to replace the installed copy from herdr.dev/layouts/Rezasz/herdr-sara. Say
replace: Herdr's agent rules otherwise add a renamed second copy. The installer refuses to touch a copy it didn't
install. Either way, Sara's data in `~/.config/herdr-app/sara/` stays.

## Uninstall
`node scripts/install.mjs --uninstall` removes what it installed and keeps any file you edited. `--purge` also
removes the `sara/` data folder, but only when nothing else is left in it.

For a copy your agent added, delete `mods/sara/` and Sara's files in `layouts/` (`sara.json`, and `sara.svg` if it is
there) under `~/.config/herdr-app`. Delete `sara/` too to drop Sara's data: your projects, decisions, briefs and
snapshots.

## What it runs
Sara makes no network calls. Everything goes through Herdr's own functions. Programs run as argument lists, never
through a shell (except Copy, below), and each has a timeout.

- **Programs:**
  - `git`, read-only: never a network call, a lock, or a program named in the repo's config (hooks, filters, diff
    drivers, fsmonitor, remote helpers);
  - `stat`, `realpath`, `head`, `tail`, `find`, `ls` and `test`, for file times and sizes, symlink checks and bounded
    reads;
  - `ps`, to tell whether a session's process is alive and whether Claude is in front;
  - `mkdir -p` and `rm -f`, only inside `~/.config/herdr-app/sara/` (`rm` prunes Sara's own old briefs);
  - `sleep`, between checks for a terminal Sara just opened;
  - `sh -c 'printf %s "$1" | pbcopy'` for **Copy**: the brief is an argument, never part of the command;
  - `/bin/ls` and `/usr/bin/open -a <editor> <file>` for **Open in editor**: only an editor from a fixed list, and
    only a file inside the checkout.
- **Herdr commands:**
  - `tab.new` and `space.new`, to start Claude with Herdr's own `claude` entry: no permission-skipping flags and
    no model override;
  - `tab.select`, `space.select`, `pane.focus` and `terminal.peek`, to bring a task's terminal forward;
  - `layout.select`, `layout.resize`, `layout.show` and `layout.hide`, for Sara's own tabs and dock.
- **`hc`:**
  - `hc get <terminal> --json` checks the target before anything is typed;
  - `hc send <terminal> <one line>` types your answer, only after a confirmation naming the terminal and the
    line, and never with `--force`;
  - `hc label <terminal> sara.project=… sara.task=… sara.binding=…` tags a terminal Sara started.

## What it reads and writes
- **Reads:**
  - its project registry (empty until you add a project);
  - each registered repo's `HANDOFF.md`, plan files and git. Each git read is capped;
  - Herdr's terminals, panes, spaces and agents;
  - Widget For Claude's session records, if present. Their message text is never kept;
  - Claude Code's session folders under `~/.claude/projects`, for agent lanes: subagent meta files, file times, and
    the last line of a lane's `progress.md`. Transcripts are never opened;
  - `~/Projects`, when you use Discover repos, and at most every 10 minutes when you work in a space on another
    machine whose project Sara doesn't have yet (to find your checkout of it);
  - the folder of the space you're in: two `git rev-parse` calls and a check for `HANDOFF.md`; adding the repo then
    runs Add project's own read-only git checks.
- **Writes:** its store and briefs under `~/.config/herdr-app/sara/`. Answering a Needs-you item can also write it back
  into that repo's `HANDOFF.md`:
  - only after a confirmation that names the file and shows the one line that changes;
  - never when the file changed since the preview, or is a symlink;
  - never to a HANDOFF that an offline or failed project still shows from its last read.
- **Claude:**
  - A reply is typed into a session only while Claude is in front, and only into the session that was there when
    the dialog opened.
  - Quick replies (yes, go ahead, continue) need the session done or idle.
  - A long or multi-line answer goes by a brief file plus a one-line pointer.
  - Prepare handoff's brief holds only the selected lines, never a sensitive file's (`.env*`, keys, and your own
    globs), and at most 8,000 characters.

## Limits
- The store keeps at most 300 decisions, 300 handoffs, 300 defers and 500 Activity rows per project, and each
  project's file stays under 768 KiB. Open records (an answer or handoff not yet delivered) are never dropped.
- Each project keeps its 200 newest briefs.
- Git report: 100 commits in History, 5,000 changed files, 20,000 changes and 1,000 branches.
- Files: 20,000 files in the tree, 512 KB per file and 200,000 bytes per diff.
- The Git report and Files show a limit beside its count when it is reached.

## Development
```sh
npm test               # node --test over test/**/*.test.mjs; zero tests counts as a failure
npm run check          # herdr-app check mods/sara, then the live-only probes
npm run secret-scan    # after any fixture change
```

| Folder | Holds |
|---|---|
| `mods/sara/core/` | Pure logic: no IO, no clock reads. It runs in Node and in Herdr. |
| `mods/sara/adapters/` | Code that calls Herdr through a `host` object. |
| `mods/sara/roles/` | One view per layout block. |
| `mods/sara/ui/` | The shared kit: palette, chips, icons. |
| `scripts/` | Installer, demo project, test runner, check, secret scan, plant runner. |

[CONTRIBUTING.md](CONTRIBUTING.md) has the rules. [RECIPE.md](RECIPE.md) describes the layout for anyone rebuilding
it. [docs/herdr-runtime-notes.md](docs/herdr-runtime-notes.md) holds Herdr behaviours measured while building Sara,
useful to other mod authors.

## Licence
MIT, see [LICENSE](LICENSE). The icons are Lucide's (ISC), some derived from Feather (MIT); their notice ships as
`mods/sara/LICENSE-Lucide.txt`.
