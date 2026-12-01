# Contributing

Sara is one Herdr mod (`mods/sara/`) plus a layout (`layouts/sara.json`). It reads people's repos and types into
their Claude sessions. These notes keep changes safe for the people who run it.

## Set up
- Node 22 or later. There is nothing to install: the project uses Node's built-in modules only.
- git 2.44 or later.
- Herdr Desktop with `herdr-app` on your PATH, for `npm run check`.

## Commands
| Command | Does |
|---|---|
| `npm test` | `node --test` over `test/**/*.test.mjs`; a run that collects zero tests fails |
| `node --test test/<name>.test.mjs` | One file |
| `npm run check` | `herdr-app check mods/sara`, then each `test/probes/*/` |
| `npm run secret-scan` | Scans `test/fixtures` and `mods/sara/data` for tokens; run it after any fixture change |
| `node scripts/run-plants.mjs test/plants/<area>.plants.mjs` | Planted defects, below |

`herdr-app check` loads the mod and renders it once. It does not wait for async work started in `init`, so a check
that passes says nothing about that work: test it in Node.

**Planted defects.** Each entry in `test/plants/*.plants.mjs` names a small edit to the code (`find` → `replace`;
`find` must occur exactly once in its file) and the test that must then fail on its own assertion. The runner
applies each plant in a throwaway git worktree, runs that test, reverts, and prints a table. A plant that survives
marks a test that can't catch the bug it was written for. A reviewer runs the plants, not the author of the change;
when you add a feature, add plants for its tests. The worktrees go under `~/Developer` unless you pass
`--worktree-root=<dir>`.

## Code layout
- `mods/sara/core/` is pure: no import from `"herdr"` or `"gpui-kit"`, no IO, and no clock reads (take `now` as an
  argument). It runs under Node and inside Herdr.
- `mods/sara/adapters/` gets a `host` object. Within `adapters/`, only `host.js` imports `"herdr"`. Node tests use
  `makeNodeHost()` from `test/helpers/host.mjs` in its place.
- `mods/sara/roles/` holds thin views, one file per role. Sections that grow on their own get their own files.
- Imports stay inside `mods/sara/` and use relative paths ending in `.js`.
- Times are fixed UTC offsets; data holds UTC milliseconds. Never `toLocaleString`.
- No new dependencies.

## The mod runtime
These limits were measured; [docs/herdr-runtime-notes.md](docs/herdr-runtime-notes.md) has the details.
- There is no `Intl`, `structuredClone`, `TextEncoder`, `setTimeout`/`setInterval` or top-level await.
- Never keep a `cx`. Side effects go in `init`, behind `checking()`.
- After a layout switch, a host call started from a promise job queued while `init` ran never settles. Call host
  functions directly (in `init`, a task's first part, or a timer or event callback), or after awaiting another host
  call. Queue work with `adapters/serial.js`.
- A mod reload (any write to the installed files) can lose a host call in flight. Never wait on one without a bound.

## Tests
- Test at the cheapest level that can fail for the right reason. Pure logic gets unit tests on in-memory data. Git
  behaviour runs against real repos built by `test/helpers/git-fixture.mjs`.
- Tests use temporary homes. A test never touches your real `~/.config/herdr-app`, your terminals, your clipboard or
  Claude's session files. The test host refuses `pbcopy`, `pbpaste`, and launching apps (`open`, `xdg-open`,
  `osascript`).
- Watch a new check fail before you make it pass.
- Fixtures are invented, or captured and blanked. Never commit a real HANDOFF, a transcript, an `.env` file or a
  token. [test/fixtures/README.md](test/fixtures/README.md) says where each one came from.
- `SARA_LIVE=1` turns on tests that act on a running Herdr. Run them only on a machine where that is fine.

## Rules Sara keeps
A change must keep these:
- Claude starts only through Herdr's `tab.new` or `space.new`, with the `knownAgents()` `claude` entry's `run` as
  argv: no permission-skipping flags and no model override.
- Before anything is typed, written or run, a confirmation names its target. `hc send` never uses `--force`.
- Sara writes only its own data folder and, after a confirmation, one line of a repo's `HANDOFF.md`. It never
  removes anything outside its own folder.
- Git runs read-only, with every program the repo's config could name turned off.
- Widget For Claude's `message` and `action` fields never reach the store, Activity, logs, a brief, a fixture or
  test output.

## Commits
Conventional Commits (`feat(scope): …`, `fix: …`, `test: …`, `docs: …`), with a lowercase imperative subject. One
logical change per commit.
