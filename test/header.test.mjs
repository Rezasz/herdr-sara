// The header's init, through the real role with stand-ins for "herdr", "gpui-kit" and "gpui-base" (the dock and router
// tests' pattern) and a Node host on temp homes that records every `run`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeNodeHost } from "./helpers/host.mjs";
import { initCx } from "./helpers/herdr-init.mjs";
import { tempDir } from "./helpers/git-fixture.mjs";
import { getWorkspace, resetWorkspace } from "../mods/sara/adapters/workspace.js";

const STUBS = { herdr: new Set(), "gpui-kit": new Set(), "gpui-base": new Set() };
const MOD = join(dirname(fileURLToPath(import.meta.url)), "../mods/sara");
(function scan(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) scan(p);
    else if (e.name.endsWith(".js")) {
      for (const m of readFileSync(p, "utf8").matchAll(/import\s*\{([^}]*)\}\s*from\s*"(herdr|gpui-kit|gpui-base)"/g)) {
        for (const n of m[1].split(",")) if (n.trim()) STUBS[m[2]].add(n.trim().split(/\s+as\s+/)[0]);
      }
    }
  }
})(MOD);

// herdr's `shared` reads the test's map; every other herdr function does nothing.
registerHooks({
  resolve(spec, ctx, next) {
    return spec in STUBS ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    if (!url.startsWith("stub:")) return next(url, ctx);
    const body = [...STUBS[url.slice(5)]]
      .map((n) => {
        if (n === "View") return "export class View {}";
        if (url === "stub:herdr") {
          if (n === "shared") return "export const shared = (k) => globalThis.__shared.get(k);";
          return `export const ${n} = (...a) => (globalThis.__herdrFns?.[${JSON.stringify(n)}] ?? (() => undefined))(...a);`;
        }
        return `export const ${n} = () => undefined;`;
      })
      .join("\n");
    return { format: "module", source: body, shortCircuit: true };
  },
});

const headerModule = await import("../mods/sara/roles/header.js");
const headerRole = headerModule.default;

// The header copy on temp homes (never the owner's WFC folder or app home).
function openHeader(t, { sel, checking = false } = {}) {
  globalThis.__shared = new Map();
  if (sel !== undefined) globalThis.__shared.set("sara.sel", sel);
  resetWorkspace();
  const home = tempDir("sara-header-home-");
  mkdirSync(join(home, "Library", "Application Support", "WidgetForClaude", "sessions"), { recursive: true });
  const host = makeNodeHost({ home, appHome: tempDir("sara-header-app-"), checking, setShared: () => null });
  const view = { host, role: "header", s: {} };
  headerRole.init(view, {}, initCx());
  // this copy's workspace, held now: the next case resets the realm's singleton
  const ws = getWorkspace(host);
  t.after(() => ws.wfc?.stop());
  return host.calls.run.filter((r) => r.name === "layout.select").map((r) => r.args);
}

// Herdr keeps the views stack's last child across layout switches, and a mod cannot read the stack, so the tab bar
// (which reads sara.sel.view) and the stack could disagree when Sara opens (O-3 live gate: Overview lit over Files).
test("header: opening Sara shows the view its tab bar lights", (t) => {
  assert.deepEqual(openHeader(t, { sel: { projectId: "app", taskKey: null, view: "live", section: null } }), [
    { stack: "sara-views", child: "sara-live" },
  ]);
  assert.deepEqual(openHeader(t, { sel: { view: "files" } }), [{ stack: "sara-views", child: "sara-files" }]);
  assert.deepEqual(openHeader(t), [{ stack: "sara-views", child: "sara-overview" }], "no selection: Overview");
  assert.deepEqual(openHeader(t, { sel: { view: "constructor" } }), [{ stack: "sara-views", child: "sara-overview" }], "an unknown view: Overview");
  assert.deepEqual(openHeader(t, { sel: { view: "live" }, checking: true }), [], "under check, nothing runs");
});

// SA-35: the follow tick on Herdr stand-ins: the shown space selects its project once; a hand pick stays; an unknown
// repo with a HANDOFF.md is added and selected while its space is still shown; one add at a time.
test("header: Sara follows the shown space", async () => {
  const { makeRepo } = await import("./helpers/git-fixture.mjs");
  const { realpathSync } = await import("node:fs");
  const { resetFollowMemo } = await import("../mods/sara/adapters/follow.js");
  resetWorkspace();
  resetFollowMemo();
  const home = realpathSync(tempDir("sara-follow-home-"));
  const known = makeRepo(join(home, "Projects/known"), { files: { "HANDOFF.md": "# k\n" } }).dir;
  const fresh = makeRepo(join(home, "Projects/fresh"), { files: { "HANDOFF.md": "# f\n" } }).dir;
  const other = makeRepo(join(home, "Projects/other")).dir;
  globalThis.__shared = new Map();
  const host = makeNodeHost({ home, appHome: tempDir("sara-follow-app-") });
  const ws = getWorkspace(host);
  await ws.store.updateRegistry((r) => {
    r.projects = [other, known].map((root) => ({ id: root.slice(root.lastIndexOf("/") + 1), name: root.slice(root.lastIndexOf("/") + 1), tz: { name: "UTC", offsetMin: 0 }, workspaceFolder: null, repos: [{ id: "r", root, machine: null, label: "r" }], sources: { handoff: true, snapshot: null }, sensitive: [] }));
  });
  await ws.refresh(null);
  let folder = known;
  globalThis.__herdrFns = {
    spaces: () => [{ id: "s1", active: true, machine: null, folder, name: "", tabs: [] }],
    panes: () => [],
    setShared: (k, v) => globalThis.__shared.set(k, v),
    notify: () => null,
  };
  const spawned = [];
  const cx = { spawn: (fn) => spawned.push(fn({ notify() {} })) };
  const view = { host, s: {} };
  const sel = () => globalThis.__shared.get("sara.sel")?.projectId;

  headerModule.followTick(view, cx);
  assert.equal(sel(), "known", "the shown space's project, over the first one");
  globalThis.__shared.set("sara.sel", { projectId: "other" });
  headerModule.followTick(view, cx);
  assert.equal(sel(), "other", "picked by hand: it stays while the place does");

  folder = fresh;
  headerModule.followTick(view, cx);
  assert.equal(spawned.length, 1, "an add started");
  headerModule.followTick(view, cx);
  assert.equal(spawned.length, 1, "one add at a time");
  await spawned[0];
  assert.equal(sel(), "fresh", "added, then selected while its space is shown");
  assert.equal(view.s.following, false);
  delete globalThis.__herdrFns;
});
