# Migration Dashboard Implementation Plan

**Code:** MD

| ID | Title | Risk | Lines | Depends on | Start now |
|---|---|---|---|---|---|
| MD-1 | Palette tokens, flag, `theme` cookie, head script | **security** | ~260 | — | **y** |
| MD-4 | Dashboard data layer | standard | ~450 | — | **y** |
| MD-7 | Flyway estimator model and CSV (pure) | standard | ~400 | — | **y** |
| MD-13 | Copy sweep and live freshness (**ships live**) | standard | ~130 | — | **y** |
| MD-14 | Renew the cache when the data changes | standard | ~110 | MD-13 (shares `src/data/counts.ts`) | n |
| MD-2 | Shell: header, menu, tab bar, More, footer, `TitleBand` | standard | ~330 | MD-1 | n |
| MD-3 | Chart, tile, PDF and OG palette | standard | ~260 | MD-1 | n |
| MD-8a | Explore by region, server side | standard | ~320 | MD-1, MD-2, MD-4 (map fixture), MD-7 | n |
| MD-5 | Dashboard UI 1: hero, tiles, chart range, rankings, MTD | standard | ~430 | MD-1, MD-3, MD-4, **RD-54 merged** | n |
| MD-8b | Estimator client island | standard | ~350 | MD-8a | n |
| MD-9 | Maps: flyway map, estimator link, dashboard default | standard | ~110 | MD-1, MD-8a | n |
| MD-6 | Dashboard UI 2: alerts, outlook, teaser, directory, Suspense | standard | ~450 | MD-5 (same page) | n |
| MD-15 | Inner-page title bands | standard | ~200 | MD-2, MD-9 (shares maps files), **RD-54 merged** | n |
| MD-10 | Switch wiring | standard | ~230 | **RD-54 merged**, MD-2, MD-5, MD-6, MD-8b | n |
| MD-11 | Gate, then push dark | — | 0 | all above | n |
| MD-12 | Cleanup, ≥ 7 days after the flip | standard | ~−300 | flip + 7 days | n |
