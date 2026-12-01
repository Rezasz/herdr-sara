# Herdr runtime notes (measured on one Mac, 2026-12-01)

Facts probed before design. Every claim here was observed, not read from docs, unless marked "docs".

## Installed versions
- Herdr Desktop `herdr-app 0.1.18`, herdr-core `hc 0.1.22`. App home `~/.config/herdr-app`.
- Release contract files (rewritten by the app on every start, never edit): `~/.config/herdr-app/AGENTS.md`,
  `herdr.d.ts`, `gpui-kit.d.ts` (800 KB: search it, don't read it whole).
- `herdr-app commands` lists every app command with args (no window needed). Summary of the relevant ones:
  `layout.select {stack, child}`, `layout.resize {id, px|weight}`, `layout.toggle|show|hide {id}`,
  `layout.switch {name}`, `layout.set {layout}` (personal layouts only), `agent.focus {terminal}`,
  `pane.focus {pane|terminal}`, `pane.zoom`, `tab.new {space, argv, task, mod, props, focus}`,
  `terminal.peek {terminal}`, `terminal.kill {terminal}`, `mod.open {name}`.
- `herdr-app status` prints JSON (shown layout, focused pane, errors). `herdr-app shot <file.png>` screenshots the
  window (Herdr must be running). `herdr-app do <command> '<json args>'` runs a command in the live window.

## The measuring machine's Herdr state
- A personal layout was shown, beside Herdr's own. Sara must never edit the user's layouts, and any test that switches
  layouts switches back to the one that was shown.
- `hc machine ls` → no remote machines. SSH behaviour can only be coded defensively (`on: machine`), not tested live.
- `hc ls --json` → 2 live local terminals (t1, t2) at probe time.

## Mod runtime: what works (probed with `herdr-app check` on a scratch mod)
- `herdr-app check <folder>` works on a mod folder **outside** `~/.config/herdr-app` (good for CI-style checks
  from the repo). `checking()` is true during a check; `props()` is null there.
- **A mod cannot import from a sibling mod folder** (`../other/x.js` → "resolves outside the application
  directory"). **Subfolder imports work** (`./core/lib.js`). So shared code lives inside one mod folder.
- `console.log` output is not shown by `check`. To surface values in a probe, throw an Error with them.
- Language: modern JS works: `Array.prototype.at/toSorted/findLast`, `Object.groupBy`, `replaceAll`, named groups,
  lookbehind, `\p{L}` with `u`, BigInt, private class fields, static fields, `WeakRef`, `queueMicrotask`,
  `Date.UTC`, `Date.parse("2026-12-01T04:59:00+04:00")`, `toISOString`, `padStart`, `localeCompare`.
- **Missing: `Intl` (ReferenceError), `structuredClone`, `TextEncoder`.** `Number.prototype.toLocaleString`
  does not group digits. `crypto.randomUUID` exists. `localStorage` and `fetch` exist.
- `new Date().getTimezoneOffset()` gives the machine's own zone. There is no way to convert to an arbitrary
  IANA zone in the runtime: timezone rendering must be our own code (fixed offset per project).
- `herdr` exports: agents, appHome, checking, closeOverlay, commands, exec, focused, fonts, hc, home, keys,
  knownAgents, layout, layouts, machines, nextCommand, notify, openOverlay, panes, pickFiles, pickFolder,
  placement, playSound, props, readTextFile, run, setAgentOrder, setBadge, setShared, setWindowTitle, settings,
  shared, spaces, terminals, theme, themes, updates, watchFolder, window, writeTextFile (+ feedback/telemetry).

## Rules from the installed AGENTS.md that bind Sara (docs)
- No HTML/CSS/DOM/web view, no `setTimeout`/`setInterval` (use `cx.timer`), no top-level await.
- Never keep a `cx`; every callback gets its own. Instance state in `init`, not module scope.
- `render` re-runs on Herdr live-data changes (spaces, agents, terminals, focus, theme, shared state): don't poll them.
- `setShared(key, value)` re-renders every mod: use it for selection-level events, not per-frame data.
- `init()` runs for real in `check`: guard side effects with `if (checking()) return;`.
- `mod.json` `"place"` other than `"none"` docks the mod into the **currently shown** layout the first time Herdr
  sees the folder. Sara's mods must use `"place": "none"` so the user's own layout is untouched.
- `readTextFile` max 1 MiB; `exec` output max 8 MiB, timeout default 30 s, max 10 min; `on: machine` runs remotely.
- `writeTextFile(path, text, expected)` is local-only, atomic, rejects on stale `expected`: the plan-store guard.
- `fs/promises` writes only under `~/.config/herdr-app`.
- Lazy lists (`list`, `uniform_list`, `v_virtual_list`) need a definite height from their container.
- Animate with `.frames`, `.spin`, `.loop`, `.transition`, never timers.
- A layout block can show `{ "mod", "props" }`, `{ "terminal": "t7" }`, `{ "tab": "active" }` or
  `{ "agent": "focused" }` (the agent chosen by `agent.focus`/`agent.select`). Stacks show one child
  (`layout.select`). Row/column `resizable` dividers; `layout.resize {id, px}` sizes a node.
- `Escape` hatch for the user: `ctrl-alt-shift-escape` resets to the `main` layout.

## The project format Sara reads (HANDOFF.md)
Each project Sara supervises keeps a `HANDOFF.md` at its root:
- YAML front matter: `status`, `phase`, `next`, `tests`, `hosting`, `live`, `updated` (`YYYY-MM-DD HH:MM +HH`).
- `## Needs you`: `- [ ] YYYY-MM-DD · question (recommendation)` items; `- [x]` when answered (often with
  `→ ANSWERED <date time>: ...`).
- `## Tasks`: one or more tables `| ID | Task | Status | Started | Finished |`, each preceded by a line naming the
  plan and its code (e.g. `Redesign (code RD) — spec ..., plan ..., branch ... (worktree ...)`). Status is
  todo, active, review, fix, blocked or done; times local `YYYY-MM-DD HH:MM`. Task IDs are `<CODE>-<n>`.
- Also `## Follow-ups`, `## State`, `## Next`, `## Context` sections; files can be ~36 KB.
- Example: the snapshot fixture's project, with about 65 task rows in two task codes and worktrees under
  `~/Developer/<project>-*`; `test/fixtures/snapshots/` holds its report and snapshot.

## Live-window probes (2026-12-01 05:45, the user's own layout shown, focus restored afterwards)
- `herdr-app do pane.focus '{"terminal":"t1"}'` switched the shown tab to the tab holding t1 and focused its pane;
  the same for t2 (tab "Claude Code"). So a `{ "tab": "active" }` dock follows a task's session through
  `pane.focus {terminal}`. Restoring is `pane.focus {pane: <previous pane id>}`.
- `hc ls --json` gives only `address, agent, cwd, state, turn, where` ("~ / Claude Code" = space / tab).
  Labels, parent and the agent report come from the mod API's `terminals()`, not from `hc ls --json`.
- The fixture report (`test/fixtures/snapshots/`) embeds its data as JS arrays: `const TASKS = [[id, title, status,
  start, finish, workstream], ...]` (some rows have only a finish, some no times), `const GROUPS = [[name,
  predicate], ...]` where predicates are only `id.startsWith("X-")`, a regex literal test, or `[...].includes(id)`
  (parse these three forms as data, never evaluate), `const EVENTS = [[time, label], ...]` (release lines) and the
  year roadmap `rows` `[stream, label, startDate, endDate]`. Times carry the report's own UTC offset.

## herdr-core send/label facts (from `hc send --help`, `hc label --help`, `hc --skill`, 2026-12-01 06:10)
- `hc send <t> <text>` **pastes** the text, then presses Enter. It waits (up to 60 s since the person's last key)
  for an unfinished draft. Without `--force` it refuses when the program is `blocked` (a permission or a question).
  `--if idle|working` types only if the status is exactly that. `--wait` waits for the turn it started.
  Because it pastes, a long multi-line message arrives in Claude Code as a pasted block (a session may treat a
  pasted block as untrusted until confirmed): send a short line that points to a file instead.
- Core's own advice: "Put the first task in `run`: a send to a booting agent can be dropped." Launches with a
  task record `first_message: {sent, reason}`, readable with `hc get <t>` (kept across core restarts). If
  `sent` is false the task was NOT sent; read the screen (a trust dialog may need `hc keys <t> down enter`) before
  sending again; never blindly resend.
- Status values from OSC 7501: `idle`, `working`, `done`, `blocked`, `error`; plain programs report none. Never
  infer status from screen text.
- `hc label <t> k=v ...` sets labels; `k=` removes one.
- `hc get <t>` prints one terminal's observed state/status; `hc read --lines N <t>` its screen plus history.

## Claude launch path (AGENTS.md "Programs", 2026-12-01 06:30)
- `knownAgents()` lists the built-in program table's entries that have `run` (124 built-in programs; no personal
  `programs.json` exists here). On macOS "both checks and the menu launcher load login profiles before running the
  agent" and the checks "include functions in bash and zsh": a `claude` defined as a zsh function runs as typed.
  Aliases are not expanded. Launch through `tab.new`/`space.new` with
  the `knownAgents()` entry's `run` as `argv`, never `exec`/`hc run` of a binary path.

## `herdr-app check` and async work (probed 2026-12-01 07:00, scratch probe mod)
- A check loads the mod, runs `init()` and renders once; it does **not** wait for `cx.spawn` tasks. A task that
  awaited `readTextFile`/`writeTextFile` and then threw never surfaced: the check passed and logged
  `WARN … a reload stranded script tasks that will never settle (1 a HostModule's async function)`. Its
  `writeTextFile` into a new folder never ran.
- Consequence: anything asynchronous (the store's two-writer guard, `readTextFile` over 1 MiB, whether
  `writeTextFile` creates parent folders) can only be probed in the live app: install a throwaway probe mod, open it
  with `herdr-app do mod.open {"name": …}`, let it write its result to a file, read the file, remove the mod. Until
  measured, the Node twin (`test/helpers/host.mjs`) is conservative: reads over 1 MiB reject, writes need an
  existing parent folder, `exec` rejects on timeout.

## O-2 live gate (2026-12-01 07:30–07:37 +04, scratch space `sara-o2-scratch`, closed afterwards)
- `space.new {focus: false}` keeps the shown space, but a following `tab.new` **without `space`** lands in the
  focused space (the user's), not the new one: Sara always passes `space`. (The stray tab was closed at once.)
- `herdr-app do` prints `{space, tab, terminal}`; inside a mod `run()` returns null, so a mod finds the new terminal
  by `spaces()` → the tab with its unique name → its `id` → the `terminals()` entry whose `labels["herdr.tab"]`
  equals it (`labels["herdr.space"]` too; `labels.where` = `"<space name> / <tab name>"`). Ids are not reused at
  once (t4 closed, next t5).
- `terminals()` entries: address, argv, cols/rows, created_ms, cwd, die_with_parent, exit_code, finished_ms,
  foreground {argv, cwd, name, pid}, identity, keep, labels, name, notify, parent, pid, program {key, name, icon,
  tint, tile, color, shell, agent}, reason, report, reported, rm, screen, selection, signal, state, status,
  status_ms, template, title, turn. `hc get <t> --json` has the same minus program/report/selection. Neither has a
  tty: `ps -o tty= -p <foreground.pid>` gives it (`ttys009`, the WFC record's format).
- `panes()`: pane, terminal, tab, title, name, cwd, branch, status, app, program, focused, zoomed, movable, scroll.
  `spaces()`: id, index, name, named, folder, machine, branch, status, active, tabs [{id, index, name, named, active,
  settled, settled_at, changed_at, working_since, zoomed, status, panes}]. `machines()` = `[{name: null, layout:
  "ready"}]` here. `focused()` = {space, tab, terminal, shown, pane, agent, cwd, selection}. `agents()` was empty:
  the Claude sessions ran in another terminal app (WFC `terminal_app`), none in Herdr. Captured, blanked:
  `test/fixtures/herdr/`.
- `tab.new {argv: ["cat"], task}` ran `/bin/zsh -lic '"$@"; exec "$0" -li' cat <task>`: a plain program gets the task
  as its last argument (positional, never shell-interpreted; the shell stays after it exits), and `hc get` kept no
  `first_message` record. `first_message: {sent, reason}` belongs to `hc run` launches with a task (core waits up
  to 60 s for readiness). How `tab.new` hands `task` to Claude is measured at O-3; until then a missing record means
  "unknown", never a resend.
- A probe mod (`{"place":"none","overlay":{…}}`) opened with `herdr-app do mod.open {"name": …}` runs `init`, can
  `exec("mkdir", ["-p", …])` and `writeTextFile` outside appHome, and closes itself with
  `closeOverlay(props().overlay)` (`herdr-app status` then lists no overlay). `herdr-app check` wrote
  `jsconfig.json` and `gpui-kit.d.ts` into its folder; the folder was removed after use.
- A baseline of the user's own Herdr files (keys.json, settings.json, other layouts and mods; Herdr-written and dot
  files excluded) was hashed before the live gates; after O-2 it matched.

## O-1 live gate, store-guard part (2026-12-01 07:48–07:51 +04, probe `sara-probe-store-guard`, removed afterwards)
- `writeTextFile(path, text, expected)` is a real compare-and-swap: with a stale `expected` it rejects (`Error`) and
  leaves the file as it was; two writes started together with the same `expected` → exactly one resolves. With
  `PROBE_SWAP` (a non-stale third write) the probe reported `ok: false`, then `ok: true` with the swap off.
- `writeTextFile` creates a missing parent folder. The Node twin still needs the parent to exist, so adapters keep
  `ensureDir` (harmless live).
- Both calls cap at exactly 1 MiB and never truncate: a 1,048,576-char write resolves; one char more rejects with
  `` `herdr.writeTextFile`: Text file exceeds 1 MiB ``; reading a 1.5 MiB file rejects with
  `` `herdr.readTextFile`: Text file exceeds 1 MiB ``. A Sara file past 1 MiB can neither be read nor saved.
- A mod folder copied into `mods/` is not visible to `mod.open` at once (`no mod folder "…"`); a retry seconds later
  opens it. Probe mods without an `overlay` key in `mod.json` still open as an overlay and close themselves.
- Afterwards: probe mod and `<appHome>/sara/` removed; the baseline matched; the user's layout shown, no overlays, no
  errors.

## O-1 live gate: host calls queued during init (2026-12-01 08:36–09:13 +04, installed copy patched and restored)
Symptom: after a layout switch into `sara` (also after a fresh install), header and status bar said "No project" for
good, while the same seed → store → model gave 2 projects in Node, and an in-place reload (saving a mod file while
`sara` is shown) loaded them in 2 s. Diagnostics patched the installed `adapters/workspace.js` with marker writes
(scratch folder outside the app home), restored it with a hash check each time; the baseline matched after each run.
- diag2/3: the first load starts (`load:start`), but its first `readTextFile` never settles, nor fails; WFC's first
  read never finishes either. With WFC not started at all the load still stops there, so the folder watch is not it.
- diag4: the same `load(null)` called directly in the task spawned from init (no promise queue) loads 2 projects in
  555 ms. Both stuck paths started their first host call inside a `.then` job of a queue promise.
- diag5 (18 patterns, read `f.txt`, run `true`, write scratch files; `ok` = the promise settled):

  | Where the host call starts | Settled |
  |---|---|
  | E1 directly in `init` · S1 directly at the head of a task spawned in `init` | yes |
  | E2 a `Promise.resolve().then(…)` job queued in `init` · E3 the same with `exec` · E4 `.then` on the workspace's queue promise | **never** |
  | S2 a `.then` job queued at the head of a task spawned in `init` · S5 after `await Promise.resolve()` there | **never** |
  | S3/S4 in that task after `await` of another host call (deferred or direct) | yes |
  | T1–T4, W1 in a timer callback at 2 s and 6 s: direct, `.then`-deferred, a write, a task spawned from the timer | yes |

  No render ran during the run (window not visible), so render-time calls are unmeasured here.
- A one-copy overlay probe (`mod.open`, no layout switch) settled every pattern, deferred ones included: the loss is
  tied to the layout switch, not to `.then` as such.
- Rule: never start a host call from a promise job queued while `init` runs (this
  includes the synchronous start of a task spawned there, and code after `await` of a non-host promise); call it
  directly, or after another host call settled. `adapters/serial.js` runs queued work at once when idle and abandons
  a run stuck past a minute; the workspace and the WFC source use it.
- Verified live after the fix (2026-12-01 09:22): reinstall, then a fresh module (marker patch) and a switch
  into `sara` → WFC's first read done at 105 ms, `load:done` with 2 projects at 718 ms (markers only, original
  restored, hash ok). While the window does not render, `herdr-app shot` returns the same frame (three shots at
  09:21 byte-identical), so a screenshot cannot show a change then; markers can.

## O-1 live gate: install, look and dock fill (2026-12-01 08:33–08:40 +04, back on the user's layout afterwards)
- `node scripts/install.mjs`: 84 files and the manifest; the baseline unchanged. A live smoke passed (status clean on
  `sara`, no errors, a shot of each of the five views).
- Look as designed: 80 px header with traffic lights clear, five tabs with icons, WBS / views / Inspector columns,
  dock bar and a frameless terminal, 24 px status bar. The dock's terminal block is `{"tab": "active"}`: it shows the
  current space's shown tab (here a shell with an earlier Claude session's exit lines), Sara starts nothing in it.
- Dock fill (SA-9's Expand/Restore): `layout.hide {"id": "sara-views"}` → `{"ok": true}` and the dock column takes the
  whole work column (terminal at full height); `layout.show {"id": "sara-views"}` → the dock is back at its
  `size.px` 240 with no `layout.resize` needed.
- Header tab drift seen: after the experiment selected another stack child, the stack showed Files while the
  Overview tab stayed lit (a mod cannot read the stack's active child; SA-7's note, open point).
- `window().visible` was `false` overnight; while the window does not render, renders don't run and `herdr-app shot`
  repeats the last frame.
- Watch probe (2026-12-01 09:30, overlay `sara-probe-watch`, removed afterwards): `watchFolder(dir)` resolves on a
  change in the folder (a touched file → `array(1)` after ~3.2 s); its promise has `cancel()`, and cancelling a
  pending watch resolves it with `[]` (2 ms), so a WFC loop parked on a watch wakes on `stop()` and ends. The Node
  twin's `cancel` already settles with `[]`.

## O-3 live gate (2026-12-01 10:58–12:00 +04, back on the user's layout after every step, baseline unchanged)
- **First-load hang:** "Loading projects…" stayed up for 60 s or more.
  - Cause (diag1–diag3, marker copies of the installed `adapters/workspace.js`): a mod reload loses the first load's
    in-flight host call, and so does a second copy's `init` right after a layout switch. Any write to the installed
    files triggers such a reload, an install included. The lost call never settles.
  - The fix:
    - Until the first load lands, a 2 s check restarts a first load that has heard back from no host call for 6 s.
    - The bound doubles per restart, up to `STUCK_MS` (60 s).
    - A restarted run is marked lost through its `serial` run handle and writes nothing when its call settles late.
    - Each settle of `exec` or `readTextFile` counts as progress.
  - diag3 measured the race:
    - the reload at 154 ms;
    - the load lost;
    - the restart at 6,436 ms (idle 6,422 ms, bound 6,000);
    - loaded with 2 projects at 8,156 ms.
  - diag4, run 5 s after an install and then a switch:
    - registry at 23 ms;
    - the first project's sources at 558 ms and the second's at 989 ms;
    - the load finished at 1,205 ms, with no restart.
- **The one Claude probe** (11:37, `space.new` with argv `["claude"]` → t7):
  - Herdr reported `blocked`: Claude asked to "trust this folder", which that Claude account had not trusted yet.
  - The Board showed it in Needs you within 45 s.
  - Focus (`space.select`, `tab.select`, `pane.focus`) showed the prompt in the dock.
  - `space.close` killed it.
  - Ctrl-Z and `/exit` were skipped: `hc send` has no key form without `--force`, and answering the trust prompt is
    the user's call.
- **Expand:** `layout.hide` on the views is not enough. `sara-dock` is sized `{px}`, so it kept 240 px with an empty
  band below. (At O-1 the column filled, before SA-9 gave the dock its px restore height.) `layout.resize {id:
  "sara-dock", weight: 1}` makes it take the column; a weight takes what fixed siblings leave. Live at 11:55 it filled
  the column.
- **The stack keeps its last child across layout switches**, and a mod cannot read it. The tab bar lit Overview over
  Files. The header's `init` now selects the lit view. Live at 11:55, Overview was lit and showing after the stack had
  been left on Files.
- **A shot 10 s after an install and switch** still showed "Loading projects…"; it was loaded by 12 s. The cause was
  not measured. It is probably the install's reload 2 s before the switch, which the check recovers.

## Programs `exec` runs (2026-12-01 14:00, measured with `hc exec`)
- **git:** `/usr/bin/git`, Apple Git 2.54.0 (Apple Git-157). The shell's git, which the Node tests use, is Homebrew
  2.55.0 at `/opt/homebrew/bin/git`.
  - SA-20's 36 tests pass on both: on Apple's with `PATH=/usr/bin:$PATH`.
  - SA-20's fix round adds `--no-lazy-fetch`, so every machine needs git ≥ 2.44. An older git fails closed.
- **realpath, stat, head:** `/bin/realpath`, `/usr/bin/stat` (BSD) and `/usr/bin/head`.
- **The mod's own `exec`** runs with the same programs and the login `PATH`: measured at O-4 from inside a mod (see "O-4
  exec probe" below).

## O-4 exec probe (2026-12-01 15:22 +04, probe mod `sara-probe-exec`, removed afterwards; baseline unchanged)
Measured from inside a mod, which wrote its result to a file. The user's layout, space and tab were unchanged; status
showed no overlays and no errors before and after.
- **Output past 8 MiB is cut silently.** Each case ran `sh -c 'head -c N /dev/zero | tr "\0" a'`:

  | N | `stdout` length | Result |
  |---|---|---|
  | 8 MiB − 1 KiB | 8,387,584 | whole |
  | exactly 8 MiB | 8,388,608 | whole |
  | 8 MiB + 1 KiB | 8,388,608 | cut |
  | 9 MiB | 8,388,608 | cut |

  Every case returned `code` 0 and `stderr` "", with no rejection; each took 313–370 ms. So a reader of `exec` can't
  tell a cut from a complete answer by its code.
  - SA-20's parsers drop an unterminated last `-z` field and set `truncated` (`core/gitparse.js` `fieldsOf`). A cut
    list is therefore marked as cut, never shown with a partial last name.
  - A log whose tip commit alone passes 8 MiB gives `ok`, 0 commits, `truncated: true`.
- **The result** has exactly the keys `code`, `stdout` and `stderr`.
- **The mod's `exec` environment matches `hc exec`'s:**
  - `/usr/bin/git` is git 2.54.0 (Apple Git-157);
  - `/usr/bin/stat` and `/usr/bin/find` (BSD).
  - `PATH` is the login one, not the shell's: there was no `/opt/homebrew/bin` in it, so the shell's Homebrew git 2.55
    was not used.
  - Variable names only: `COMMAND_MODE DISPLAY HOME LOGNAME OSLogRateLimit PATH PWD SHELL SHLVL SSH_AUTH_SOCK TMPDIR
    USER XPC_FLAGS XPC_SERVICE_NAME _ __CFBundleIdentifier __CF_USER_TEXT_ENCODING`. No `LANG` or `LC_*` is set.
