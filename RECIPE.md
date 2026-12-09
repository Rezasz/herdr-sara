# Sara

A dark supervision desk for Claude Code builds. Across the top, a black header holds the project menu and a gold
"needs you" counter. On the left is a black work breakdown of every task and its state. In the middle, five tabbed
views (Overview with the decision queue, Gantt, Live work, Git report, Files) sit over a docked terminal. On the right,
an Inspector shows the selected task, and a thin status line runs along the bottom. Everything is read from each
repo's `HANDOFF.md`, its plan files and git.

![Sara](preview.png)

## What you see
The window is one column with no title bar (traffic lights at 16, 16) and no gaps. Herdr theme `graphite`, UI font
Geist, terminal font Geist Mono. Chrome and background are `#080808`, the accent is `#1667f2`, borders are `#25355c`,
and dividers are 1 px in the border colour. From top to bottom:

1. **Header**, 80 px; dragging it moves the window.
   - App bar, 44 px, with an 84 px left inset for the traffic lights:
     - Sara's portrait in a 26 px circle (`mods/sara/ui/sara.png`; a gold `#feb12e` circle with a bold black "S" if it
       cannot load), then "Sara" in 15 px semibold;
     - a 1 px divider;
     - the project menu, a popover listing the projects (open ones first with a mint dot, scrolling past 12),
       then Add project…, Add repo…, Remove repo…, Remove project…, Discover repos… and, for a project with a
       snapshot, Import snapshot…;
     - **Resume**, a 28 px bordered button with a play icon;
     - **Live | Snapshot**, shown only for a project with a snapshot;
     - the machine's name with a status dot;
     - at the far right, the Needs button: a bell and "N need you" in 12 px semibold. It is gold with a gold border
       when anything waits, and quiet grey ("Nothing needs you") otherwise. A split such as "2 decisions · 1 session"
       follows in 11 px.
   - Tab row, 36 px: Overview, Gantt, Live work, Git report and Files in 13 px. The active tab is semibold, with a 2 px
     cobalt (`#1667f2`) underline.
2. **Body**, a resizable row:
   - **Work breakdown**, 240 px (56–320). It is black (`#080808`) in both themes. Projects, groups and tasks form a
     tree indented 12 px per level. A task row shows:
     - its ID, a delivery marker and its text;
     - an agent marker: "N agents", or "agent orphaned";
     - an 8 px gold dot for open decisions, and a 10 px red ring for a waiting session.

     Groups show done/total. The selected row is navy (`#122243`).
   - **Work column**, at least 320 px wide:
     - the five views, stacked (at least 160 px tall, Overview first);
     - under them, the **dock**: 240 px, at least 120. Its 34 px bar holds the task's title, Show, Peek and
       Expand/Restore. Below the bar is the active tab's terminal: no gap, no radius, background `#080808`, and a
       1 px accent ring when focused.
   - **Inspector**, 300 px (260–380), on the `side` colour. For the selected task it shows:
     - its summary, dependencies and decisions;
     - its session: Start Claude, Resume project or Link session;
     - Prepare handoff;
     - its agent lanes;
     - its first and latest commits;
     - Edit schedule (earliest start, planned dates and dependencies, kept in Sara's store).
3. **Status line**, 24 px: each project's source, with the selected project's time:
   - Live source;
   - Offline with last known data (amber);
   - Refresh failed (red);
   - Report snapshot;
   - No source configured.

The views:
- **Overview:**
  - the HANDOFF front matter, task and test counts, and the latest commits;
  - Quality, Remaining and Risks tables, when a snapshot has them;
  - the Decisions queue: waiting sessions first, then open Needs-you items. Each row offers Answer, Defer, Request
    more evidence or Open terminal, as its kind allows.
- **Gantt:**
  - Sprint shows task bars in days; Roadmap shows groups and milestones in weeks and months;
  - Drawn picks Actual dates or Planned dates;
  - controls − / +, Fit and Today;
  - under the chart, the tasks it cannot place, each with its reason ("No dates", "Blocked · no start time", …).
- **Live work:**
  - Board: columns Needs you, Working, Finished and Idle, with each session's agent lanes under its card, filters,
    and an "Other sessions" group;
  - Activity: what changed, newest first.
- **Git report:**
  - History: the latest 100 commits with their task IDs, a commit's files, and a file's diff;
  - Refs and worktrees: ahead and behind counts. "Merged, removable" appears only with evidence;
  - Changes: staged, unstaged and untracked files against HEAD, or the working tree against the default branch.
- **Files:**
  - the checkout's tree, read through git;
  - Preview renders Markdown and highlights code; Source shows the text with selectable lines; Diff compares the file
    with HEAD or the default branch;
  - Prepare handoff, and Open in editor.

Palette (`mods/sara/ui/tokens.js`). Dark by default; light when Herdr's appearance is light.

| Token | Dark | Light | For |
|---|---|---|---|
| stage | `#0a0f1f` | `#f2f6ff` | view background |
| side | `#0d1428` | `#e9effb` | Inspector, menus |
| panel | `#0f1730` | `#f8faff` | sections |
| card | `#131c35` | `#ffffff` | cards, dialogs |
| lift | `#1b2848` | `#dfe8fb` | a selected or hovered row |
| line | `#25355c` | `#c9d5ec` | borders, dividers |
| ink, body, quiet | `#f1f5ff`, `#c6d1e6`, `#93a4c4` | `#121d33`, `#2f4260`, `#53688a` | text |
| mint | `#34e39a` | `#036741` | done |
| cyan | `#2fd8f5` | `#00627b` | working |
| blue | `#5aa8ff` | `#1952c6` | ready, in progress, in review |
| violet | `#b294ff` | `#6934d2` | idle |
| amber | `#ffbe45` | `#8b4900` | decisions, gates, offline |
| red | `#ff7090` | `#ae102f` | blocked, waiting ring, failure |
| gray | `#a3b3d1` | `#56698a` | neutral |

These are fixed in both themes: chrome `#080808`, gold `#feb12e` (needs you), cobalt `#1667f2` (selection, primary
buttons) and navy `#122243` (selected rows on black).

A chip's text is its tone. Its fill is the tone at alpha `22`, and its outline is the tone at `88` (dark) or `cc`
(light). Every chip keeps 4.5:1 on card, panel, stage and lift.

## How it behaves
- **Sessions on the Board:**
  - Each column is a colour channel for its bar, title, count and card edges: Needs you (gold bar, amber title),
    Working (cyan), Finished (mint), Idle (violet).
  - A waiting card is marked Permission or Question (amber), Asked (blue) or Blocked (red).
  - A deferred session shows "Deferred <time>" until it asks again.
  - Status comes from Widget For Claude's record when one is joined, otherwise from Herdr's agent status.
  - Herdr's own agent list follows the Board's order.
- **Task states in the work breakdown:**
  - Planned: grey circle;
  - Ready: blue circle (a todo task whose known dependencies are all done);
  - In progress: blue play (status active or fix);
  - In review: blue eye;
  - Blocked: amber lock;
  - Done: mint circle-check.
- **Clicks:**
  - A task row selects the task in every view. The Inspector, the Gantt and the dock follow.
  - The Needs button opens the Overview's decision queue, and the tabs switch the stack.
  - In the Git report, a commit opens its files, and a file opens its diff.
- **Hovers:**
  - rows and cards in the views take `lift`;
  - menu items, buttons and work-breakdown rows take `line`;
  - a selected work-breakdown row stays navy.
- **Keys:**
  - Tree rows (the work breakdown and the Gantt's rows):
    - Up/Down move;
    - Left closes an open group, else goes to the parent;
    - Right opens a closed group, else goes to its first child;
    - Enter selects; Home/End jump.
  - Gantt: `-` and `=` zoom; `f` fits; `t` goes to today; `[` and `]` pan by a quarter of the view.
  - Dock bar: Up/Down resize by 24 px, Home/End go to 120 px or the largest size, and Escape restores an expanded
    dock.
  - Palette commands: "Sara: expand the terminal dock" and "Sara: restore the terminal dock".
- **Confirmations come before anything runs or is written:**
  - Start, Resume and Link name the terminal and the command.
  - Answer names the `HANDOFF.md` and shows the one line that changes.
  - Send names the terminal and the exact line.
  - Remove repo and Remove project ask first, and change only Sara's registry.
- **What moves:**
  - Expand makes the terminal take the work column; Restore brings the views back.
  - Cards change column as sessions change state.
  - The selected project follows the shown space, once per change of space or folder (checked every second): by
    folder on this Mac, by repo folder name or space name on another machine. A repo with a `HANDOFF.md` that Sara
    lacks is added as its own project first; a removed project or repo never is (`sara.dismissed`). A worktree
    Sara's folders don't name selects the project that holds its repo.
  - Sara re-reads each repo every 15 s and agent lanes at most every 30 s. It watches Widget For Claude's folder for
    changes, and loads commits when you open Activity.

## Built from
- **Layout:** `layouts/sara.json`. Every block is mod `sara`, with `props.role`:

  ```
  root  column · titlebar none · theme graphite · Geist / Geist Mono · not resizable
  ├─ sara-header     block 80px · window_drag              role header
  ├─ sara-body       row · resizable · divider 1px border
  │  ├─ sara-wbs        block 240px (56–320) · chrome      role wbs
  │  ├─ sara-work       column · resizable · min 320
  │  │  ├─ sara-views     stack · min 160 · active sara-overview
  │  │  │  └─ sara-overview, sara-gantt, sara-live, sara-git, sara-files   roles overview, gantt, live, git, files
  │  │  └─ sara-dock      column 240px (min 120) · chrome
  │  │     ├─ sara-dockbar  block 34px                       role dock
  │  │     └─ sara-terminal tab: active · lone pane · focus 1px accent
  │  └─ sara-inspector  block 300px (260–380)              role inspector
  └─ sara-status     block 24px                            role status
  ```
- **The mod:** `mods/sara/`.
  - `mod.json`: `place: none`, focusable, and the palette commands `sara.expand` and `sara.restore`.
  - `main.js` routes each copy by its role. The overlay roles (launch, answer, handoff, projects, confirm and
    schedule) open with `openOverlay`.
  - Under `herdr-app check` (no props), every role renders in one column on `data/check-model.js`.
  - Copies share state through `shared`/`setShared`: `sara.sel` (the selection and the active view), `sara.rev`
    (re-render), `sara.dock` and `sara.ui`.
- **Herdr's own mods:** none.
- **`herdr` functions:**
  - live data: `terminals`, `agents`, `panes`, `spaces`, `machines`, `knownAgents` and `window`;
  - running and files: `exec`, `hc`, `run`, `readTextFile`, `writeTextFile` (with the expected text as a guard) and
    `watchFolder`;
  - environment: `settings`, `home`, `appHome`, `checking`, `props` and `nextCommand`;
  - UI: `notify`, `openOverlay`, `closeOverlay`, `pickFiles`, `pickFolder`, `shared`, `setShared`, `setBadge` and
    `setAgentOrder`.
- **Commands:**
  - `tab.new` and `space.new` (Claude, with the `knownAgents()` `claude` entry's `run` as argv);
  - `tab.select`, `space.select`, `pane.focus` and `terminal.peek`;
  - `layout.select`, `layout.resize`, `layout.show` and `layout.hide`;
  - `hc get`, `hc send` (never `--force`) and `hc label`.
- **Programs:** `git` (read-only, with every config-named program off), `stat`, `realpath`, `head`, `tail`, `find`,
  `ls`, `test`, `ps`, `mkdir`, `rm` (Sara's own briefs only), `sleep`, `sh` with `pbcopy` (Copy), `/bin/ls` and
  `/usr/bin/open -a` (Open in editor).
- **Data:** `<appHome>/sara/`:
  - the registry, and one overlay per project (`projects/<id>.json`) with decisions, defers, handoffs, Activity and
    schedules;
  - briefs (`briefs/<project>/`);
  - snapshots.
- **Art:**
  - Lucide icons in `mods/sara/ui/icons/` (ISC, notice in `mods/sara/LICENSE-Lucide.txt`);
  - the layout preview `layouts/sara.svg`;
  - the logo `assets/sara.png`, and its 96 px cut `mods/sara/ui/sara.png` for the app bar.

## Watch out
- **Host calls and promise jobs.** After a layout switch, a host call started from a promise job queued while `init`
  ran never settles. Call host functions directly: in `init`, a task's first part, or a timer or event callback. Or
  call them after awaiting another host call. Queue work with `adapters/serial.js`.
- **Reloads can lose a host call.** A mod reload (any write to the installed files), or a second copy's `init` right
  after a layout switch, can lose a host call in flight. Never wait on one without a bound: the first load restarts
  itself after 6 s of silence.
- **Mod runtime limits:**
  - no `Intl`, `structuredClone`, `TextEncoder`, `setTimeout`/`setInterval` or top-level await;
  - never keep a `cx`;
  - side effects go in `init`, behind `checking()`.
- **Herdr's own behaviour:**
  - `herdr-app check` loads the mod and renders it once. It does not wait for async work started in `init`.
  - `run()` returns null in a mod; only a throw signals failure.
  - `exec` takes an argv and uses the login PATH. There is no `stat` host function: times and sizes come from
    `exec("stat")`, and both GNU and BSD flags are handled.
  - Herdr applies a changed `layouts/*.json` live, and any write under `mods/sara/` reloads the mod.
- **Times** use a fixed UTC offset per project, never the machine's zone rules.
- **Limits:**
  - the store: 300 decisions, 300 handoffs, 300 defers and 500 Activity rows per project, each project's file under
    768 KiB, and 200 briefs per project;
  - the Git report: 100 commits, 5,000 changed files, 20,000 changes and 1,000 branches;
  - Files: 20,000 files, 512 KB per file and 200,000 bytes per diff.
- **What it assumes:**
  - Claude Code is known to Herdr as `claude`, and git is 2.44 or later;
  - Copy (`pbcopy`) and Open in editor (apps in `/Applications`, `~/Applications` and JetBrains Toolbox's folder)
    need macOS;
  - Widget For Claude is optional;
  - Discover repos looks only in `~/Projects`, and by default adds each ticked repo as its own project.

## Done when
- `herdr-app check mods/sara` passes, and `npm test` reports zero failures.
- `layout.switch {"name":"sara"}` shows the header, work breakdown, views, dock, Inspector and status line, and
  Herdr reports no errors for the mod.
- After Add project… on a repo whose `HANDOFF.md` is the README's example:
  - the work breakdown lists SR-1 as Done and SR-2 as In progress;
  - the Needs button reads "1 needs you";
  - the Overview's queue shows the fuzzy-ranking item, with "yes, it catches typos" as its recommendation.
- Answering that item "yes" after the confirmation ticks its box and appends ` → ANSWERED <date> <time>: yes` to that
  line, and no other line of the file changes.
- The Gantt's Sprint view draws bars for SR-1 and SR-2, and lists SR-3 under the chart as "No dates".
- Start Claude on a task names the terminal and the command first. Then a new Herdr tab runs `claude`, labelled
  `sara.project`, `sara.task` and `sara.binding`, and the dock shows it.
