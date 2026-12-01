---
updated: 2026-12-01 05:57 +04
---

# Answered items (fixture)

## Needs you

- [x] 2026-11-28 · Merge `feat/new-db` → `main` and push (deploys). Recommendation: right after the DNS record and env.
  → done 2026-11-28 22:32 (owner said "push"; main 2a91f0c live).
- [x] 2026-11-28 · Wave 1 canonical host: `https://heron-count.example` answers 307 → `https://www.heron-count.example/`, but
  `metadataBase`, the sitemap and robots.txt use the apex, so every canonical and share-card URL points at a redirect.
  (recommendation: `www` everywhere through one `SITE_URL` constant, and make the apex redirect permanent (308) in
  the host's domain settings)
  → decided 2026-11-29 00:44 (owner: www); done on main 6e3c1d8, bare domain 308.
- [x] 2026-11-30 · Migration Dashboard homepage + flyway estimator (owner's mockup, night-sky colours): dark scope — night-sky pattern (dark header + hero site-wide, homepage a full dark dashboard, inner pages white below) / everything dark / homepage only? (recommend the night-sky pattern) → ANSWERED 2026-11-30 20:15: Night-sky pattern on the WHOLE site (navy, white, teal, amber); map colours unchanged; real data only (the mockup is a design sample); Maps mode renamed "Flyway map".
- [x] 2026-11-30 · **Migration Dashboard design approval** (docs/superpowers/specs/2026-11-30-migration-dashboard-design.md §7–§8): cache renewal on
  data change vs the 6-hour clock (recommend on change); disclaimer wording (recommend as written); estimator defaults 3 stopovers,
  a 40 km day, spring season (recommend keep); approve the design → plan (code MD). → ANSWERED 2026-11-30 22:22: renew on new data; disclaimer as written; estimator defaults kept; design approved.
