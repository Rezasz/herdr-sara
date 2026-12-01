---
status: active
phase: M1 · Shell + live
next: SA-3 / SA-4 / SA-5 in flight
updated: 2026-12-01 07:28 +04
---

# Handoff

Sara is a Herdr Desktop layout plus one mod for supervising Claude Code work: a work breakdown, a Gantt chart, Live
work with a terminal dock, a Git report, Files, and the decisions that wait on you.

Switch Herdr layouts with `ctrl-shift-l`. Every test that switches to `sara` switches back.

## Needs you
_(Nothing open.)_

## Tasks

Sara (code SA) · spec `docs/superpowers/specs/2026-12-01-sara-design.md` · plan
`docs/superpowers/plans/2026-12-01-sara.md` · branch `main` · worktrees `~/Developer/sara-sa-<n>`

| ID | Task | Status | Started | Finished |
|---|---|---|---|---|
| SA-0 | Bootstrap: agent rules, harness, plant runner, captured fixtures | done | 2026-12-01 06:56 | 2026-12-01 07:04 |
| SA-1 | Shell: layout, router, ui kit, header tabs, status stub | todo | | |
| SA-2 | Installer, manifest, seed | todo | | |
| SA-3 | Core time, ids, HANDOFF parser | active | 2026-12-01 07:28 | |
| SA-4 | Store core: schema v1, guarded write queue, bindings, live probe | active | 2026-12-01 07:28 | |
| SA-5 | WFC source + needs queue core | active | 2026-12-01 07:28 | |
| SA-6 | Model, sources, workspace singleton | todo | | |
| SA-7 | WBS, header (project, source, needs count), status bar | todo | | |
| SA-8 | Sessions core, WFC join, herdr adapter | todo | | |
| SA-8b | Board (Live work) | todo | | |
| SA-9 | Dock | todo | | |
| SA-10 | Launch, briefs, send gate (adapters) | todo | | |
| SA-11 | Start/Resume/Link dialogs | todo | | |
| SA-12 | Snapshot import | todo | | |
| SA-13 | Timeline core | todo | | |
| SA-14 | Plan-file parser + dependency graph | todo | | |
| SA-15 | Gantt view (Sprint) | todo | | |
| SA-16 | Inspector + schedule form | todo | | |
| SA-17 | Overview + Needs-you queue UI | todo | | |
| SA-18 | Answering, quick replies, HANDOFF write-back | todo | | |
| SA-19 | Add project, Add repo, Discover, Import snapshot | todo | | |
| SA-20 | Git evidence service | todo | | |
| SA-21 | Git report view | todo | | |
| SA-22 | Files view | todo | | |
| SA-23 | Activity + agent lanes | todo | | |
| SA-24 | Prepare handoff | todo | | |
| SA-25 | GA hardening | todo | | |
| SA-26 | Gantt Roadmap scale (last of M2) | todo | | |

## Follow-ups
_(Minor review findings, for the hardening pass.)_

## Resume here
- 2026-12-01 07:05 +04 — SA-0 done: test harness, check and secret scan all pass.
- 2026-12-01 07:28 +04 — SA-3, SA-4 and SA-5 in flight, each in its own worktree. Next: review each as it lands,
  then SA-1, SA-2 and SA-6.
