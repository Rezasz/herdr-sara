# Test fixtures

Captured or invented so tests never read anyone's real files.
The home folder is written as `/Users/owner` everywhere (also in encoded transcript folder names).

Heron Count is an invented project (a volunteer bird-count open-data site). Its files exercise the shapes Sara's
parsers must read: HANDOFF front matter, task tables, Needs-you items, plans and a progress report.

- `handoff/heron-trimmed.md`: a trimmed HANDOFF: front matter, the first 4 `## Needs you` items (all open), the
  `## Tasks` preamble and 11 rows (RD-1..RD-8, RD-18 todo, RD-20 blocked, MD-1), the first 3 `## Follow-ups`.
- `wfc/working.json`, `wfc/finished.json`: Widget For Claude records in the captured shape, with invented IDs, pids
  and ttys, and `message` and `action` blanked (`"<blanked>"`).
- `wfc/waiting-permission.json`, `wfc/waiting-asks.json`: synthesised from the working record's shape (no waiting
  record existed at capture time): `state` `waiting`, `kind` `permission` / `asks`, no background jobs.
- Record keys seen at capture: `action, background, background_ids, claude_pid, config_dir, counted, cwd, kind,
  message, session_id, since, state, stopped, terminal_app, transcript_path, tty, updated, waiting_agent?`;
  `since`/`updated` are ISO times with offset (`2026-12-01T02:01:05+04:00`); `terminal_app` is an app path.
- `handoff/answered.md`: answered Heron Count items: 2 plain `[x]` items with `→ done` / `→ decided` lines and 2
  `→ ANSWERED YYYY-MM-DD HH:MM: …` items, under a synthetic front matter and `## Needs you` heading.
- `handoff/odd-shapes.md`: synthetic: the HANDOFF shapes the parser must tolerate.
- `herdr/` (captured at O-2, 2026-12-01 07:33 +04, by a throwaway probe mod plus `hc get t5 --json`): what a mod
  sees from `terminals()`, `agents()` (empty: no agent ran in Herdr), `panes()`, `spaces()`, `machines()`,
  `focused()`. t3 and t5 are the orchestrator's scratch shells in space `sara-o2-scratch`; t1 and t2 are the owner's,
  with argv, cwd, foreground argv/cwd, `where` label, title and selection blanked (`<blanked>`; the structural
  `herdr.space`/`herdr.tab` ids kept). `hc-get.json` is t5. Home is `/Users/owner`.
- `plans/`: Heron Count's two plans. Each file holds only the plan's title line, its `**Code:**` line and its task
  table (header, separator, rows): `2026-11-28-redesign.md` (43 rows: ID, Task, Milestone, Risk, Depends on);
  `2026-11-30-migration-dashboard.md` (16 rows: ID, Title, Risk, Lines, Depends on, Start now).
- `snapshots/`: Heron Count's progress report and the snapshot it parses to. `render-report.mjs` rebuilds the report
  from the snapshot and writes only when the report parses back to exactly that snapshot.
- `ps/` (captured at O-1, 2026-12-01 09:55 +04, `ps -o pid=,tty=,stat= -p <pid>` on the orchestrator's own processes):
  `sleep 20` run by `zsh -fic` (interactive, job control) inside a `script` pty. `stat-running.txt`: zsh `Ss`, the
  job `S+`; `stat-suspended.txt`: after `kill -TSTP <job>`, zsh `Ss+`, the job `T`. One row per captured line, in pid
  order (each moment was read row by row).
