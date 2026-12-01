---
status: active
phase: M6 · Migration Dashboard (code MD)
next: PM-1 go-live (owner's word) · ML multilingual (design draft, owner approval) · MD-12 cleanup ≥ 2026-12-08
tests: unit+DB 1,412/1,413 (1 skipped) · e2e gate 860 passed + the 12 shell tests on re-run (64/64), 1 flaky (chart-stage:212, 3/3 in sequence) · review fixes: 88/88 on the 4 touched specs · budgets pass incl. /trends (2026-12-01)
hosting: dokploy:heron/web
live: https://heron-count.example
updated: 2026-12-01 05:57 +04
---

# Handoff (trimmed fixture)

## Needs you

- [ ] 2026-12-01 · **Population monitor (PM-1) is built dark:** open the preview link, then /trends. Movers board,
  progress map (count change across, change against the region's median up, sized by survey effort), and a screener
  with sort, search and paging. Say "go live" to serve it to everyone (the `/trends` flag in routes.ts); species pages
  (/species/<slug>) stay legacy. (recommendation: go live after you look)
- [ ] 2026-11-30 · **Stray remote branch `origin/redesign`** (= main 9b0d3a6, nothing else on it): my `git push origin
  redesign` created it by mistake at 02:47; my delete was blocked by the permission check. Delete it with
  `git -C ~/code/heron-redesign push origin --delete redesign`, or keep it. (recommendation: delete; pushes
  go only to `redesign:main`)
- [ ] 2026-11-30 · **Search engine accounts** (SEO/GEO plan): is the site verified with the search engines? Export
  a year of performance by page, or give read access; if not, verify the domain (DNS TXT) and submit
  `/sitemap.xml` to each engine. (recommendation: today — without it no SEO change can be measured)
- [ ] 2026-11-30 · **Volunteer photo licence:** choose the licence for photos sent with counts. (recommendation: CC BY,
  so other bird projects can reuse them)

## Tasks

Redesign (code RD) — spec `docs/superpowers/specs/2026-11-28-redesign-design.md`, plan
`docs/superpowers/plans/2026-11-28-redesign.md`, branch `redesign` (worktree `~/code/heron-redesign`).

| ID | Task | Status | Started | Finished |
|---|---|---|---|---|
| RD-1 | Route groups, v2 rewrites, preview cookie, browser test harness | done | 2026-11-28 06:32 | 2026-11-28 06:48 |
| RD-2 | Design tokens, type scale, base styles, contrast check | done | 2026-11-28 06:49 | 2026-11-28 07:02 |
| RD-3 | Chart wrapper + shared option helpers | done | 2026-11-28 07:02 | 2026-11-28 07:31 |
| RD-4 | Stat tile, count-up, sparkline, empty and error states | done | 2026-11-28 07:31 | 2026-11-28 07:45 |
| RD-5 | Header, command palette, footer, phone tab bar | done | 2026-11-28 07:47 | 2026-11-28 08:11 |
| RD-6 | Filter bar with its state kept in the URL | done | 2026-11-28 08:11 | 2026-11-28 08:32 |
| RD-7 | Page budgets, reduced-motion checks, accessibility scan, style guide page | done | 2026-11-28 08:31 | 2026-11-28 09:33 |
| RD-8 | Backend: survey regions and their names | done | 2026-11-28 06:43 | 2026-11-28 07:58 |
| RD-18 | Tile-to-chart transition, 12-month outlook tile (deferred: cut for time, 2026-11-29) | todo | | |
| RD-20 | Region outline spike + join gate | blocked | | |
| MD-1 | Palette tokens, dashboard flag and dashboard cookie (security) | done | 2026-11-30 23:05 | 2026-12-01 00:08 |

## Follow-ups

- **Header link swap (found 2026-12-01, test fixed, product race open):** the Primary nav's links render first as a
  Suspense fallback (the nav component, useSearchParams) and React swaps them for the filtered links ~0.1 s after hydration on
  a busy machine; a link a keyboard user focuses before the swap loses focus to the page body (`shell:40` failed 3 of 5
  under load). The spec now waits for the hidden `nav-ready` marker (35/35 under load). Real fix: read the filters without
  a Suspense boundary (e.g. useSyncExternalStore on the URL) so the links are patched in place, never replaced.
- **PM-1 review (2026-12-01, FIX → fixed in two commits):** the new database check of "vs region" and "Change"
  (`e2e/trends.spec.ts`) was never seen red: only a plant flips the comparison, and plants are a reviewer's. Run it
  red at the next review (plant P3 swaps the two medians in the loader).
- **/lookup loading panel (2026-12-01):** the panel lists the three report requests (counts 9.0 s, trends 7.5 s,
  weather 4.6 s for Marsh Point on prod) and ticks each as it lands. The wait itself is the APIs'; making them faster is open.
