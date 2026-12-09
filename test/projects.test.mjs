import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { registerHooks } from "node:module";
import { makeNodeHost } from "./helpers/host.mjs";
import { makeRepo, tempDir } from "./helpers/git-fixture.mjs";
import { getWorkspace, resetWorkspace } from "../mods/sara/adapters/workspace.js";
import { addProject, addRepo, discover, discoverScan, importSnapshot, machineZone, previewSnapshot, removeRepo, resolveFolder } from "../mods/sara/adapters/projects.js";
import * as projectsAdapter from "../mods/sara/adapters/projects.js";
import { MAX_DIRS, candidateRows, cleanPath, planAddProject, scanTree, snapshotFileName, tidyName } from "../mods/sara/core/discover.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REAL_SNAPSHOT = join(HERE, "fixtures/snapshots/heron-count-2026-12-01T0459.json");
const SENSITIVE = [".env*", "*.pem", "*.key", "**/secrets/**", "**/*blob.env", "**/credentials*"];
const NOW = Date.UTC(2026, 11, 1, 5, 0, 0);

beforeEach(() => resetWorkspace());

// ---- the dialog (roles/projects.js) on GPUI stand-ins: every builder call is recorded, `when` runs its body ----

const STUBS = { herdr: new Set(), "gpui-kit": new Set(), "gpui-base": new Set() };
const MOD = join(HERE, "../mods/sara");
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
registerHooks({
  resolve(spec, ctx, next) {
    return spec in STUBS ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    if (!url.startsWith("stub:")) return next(url, ctx);
    const body = [...STUBS[url.slice(5)]]
      .map((n) => {
        if (url === "stub:herdr") return `export const ${n} = (...a) => (globalThis.__herdr?.[${JSON.stringify(n)}] ?? (() => undefined))(...a);`;
        // used as `InputState.new(...)` / `Input.new(...)`
        if (n === "InputState" || n === "Input") return `export const ${n} = globalThis.__node(${JSON.stringify(n)}, []);`;
        return `export const ${n} = (...a) => globalThis.__node(${JSON.stringify(n)}, a);`;
      })
      .join("\n");
    return { format: "module", source: body, shortCircuit: true };
  },
});
function node(args = []) {
  const self = new Proxy(() => {}, {
    get: (_t, k) => {
      if (k === "__args") return args;
      if (typeof k === "symbol") return undefined;
      if (k === "when") return (cond, fn) => (cond && fn(self), self);
      return (...a) => (args.push(...a), self);
    },
    apply: (_t, _this, a) => node(a),
  });
  return self;
}
globalThis.__node = (_name, a) => node(a);
const texts = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (typeof v === "function" && v.__args) texts(v.__args, out);
  return out;
};
const dialog = await import("../mods/sara/roles/projects.js");
const cx = { notify() {} };


// A host on a temp home and a temp app home; the workspace singleton writes its registry there.
function newHost() {
  return makeNodeHost({ home: tempDir("sara-home-"), appHome: tempDir("sara-app-"), now: () => NOW });
}
const registryPath = (host) => join(host.appHome(), "sara/registry.json");
const readRegistry = (host) => JSON.parse(readFileSync(registryPath(host), "utf8"));
const registryText = (host) => (existsSync(registryPath(host)) ? readFileSync(registryPath(host), "utf8") : null);
const snapshotsDir = (host) => join(host.appHome(), "sara/snapshots");

const proj = (id, roots, extra = {}) => ({
  id,
  name: id.toUpperCase(),
  tz: { name: "UTC+04:00", offsetMin: 240 },
  workspaceFolder: null,
  repos: roots.map((root, i) => ({ id: `r${i + 1}`, root, machine: null, label: `r${i + 1}` })),
  sources: { handoff: true, snapshot: null },
  sensitive: SENSITIVE,
  ...extra,
});
async function seed(host, projects) {
  await getWorkspace(host).store.updateRegistry((r) => {
    r.projects = projects;
  });
}
const touch = (file, text, seconds) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  utimesSync(file, seconds, seconds);
};
const treeList = (dir) => readdirSync(dir, { recursive: true }).sort();

// ---- time zones ----

// TZ is read per call by Node (the cache resets when it changes), so each case runs in a real zone and is put back
// once `fn` has settled (an async `fn` reads the zone after its first await).
async function inZone(zone, fn) {
  const saved = process.env.TZ;
  process.env.TZ = zone;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.TZ;
    else process.env.TZ = saved;
  }
}

test("projects: machineZone is this machine's offset on the day, as a fixed zone named by its offset", async () => {
  const at = (ms) => makeNodeHost({ now: () => ms });
  const dec = Date.UTC(2026, 11, 1, 12, 0);
  const jul = Date.UTC(2026, 6, 1, 12, 0);
  await inZone("Asia/Kolkata", () => assert.deepEqual(machineZone(at(dec)), { name: "UTC+05:30", offsetMin: 330 }));
  await inZone("America/New_York", () => {
    assert.deepEqual(machineZone(at(dec)), { name: "UTC-05:00", offsetMin: -300 });
    assert.deepEqual(machineZone(at(jul)), { name: "UTC-04:00", offsetMin: -240 }, "daylight saving: the offset of that day");
  });
  await inZone("UTC", () => assert.deepEqual(machineZone(at(dec)), { name: "UTC+00:00", offsetMin: 0 }, "0, not -0"));
});

test("projects: a new project's zone is the one given, else the first project's, else the default, else UTC", () => {
  const empty = () => ({ schema: 1, projects: [] });
  const args = { name: "Solo", roots: ["/work/solo"], home: "/home/x" };
  const paris = { name: "Europe/Paris", offsetMin: 60 };
  const kolkata = { name: "UTC+05:30", offsetMin: 330 };
  assert.deepEqual(planAddProject(empty(), args).tz, { name: "UTC", offsetMin: 0 });
  assert.deepEqual(planAddProject(empty(), { ...args, defaultTz: kolkata }).tz, kolkata);
  assert.deepEqual(planAddProject(empty(), { ...args, tz: paris, defaultTz: kolkata }).tz, paris);
  const withFirst = { schema: 1, projects: [proj("first", ["/work/first"], { tz: paris })] };
  assert.deepEqual(planAddProject(withFirst, { ...args, defaultTz: kolkata }).tz, paris);
});

test("projects: Add project on an empty registry takes this machine's offset", async () => {
  const repo = makeRepo(join(tempDir("sara-zone-"), "solo")).dir;
  const host = newHost();
  const zone = await inZone("Asia/Kolkata", () => addProject(host, { name: "Solo", repos: [repo] }));
  assert.deepEqual(zone.tz, { name: "UTC+05:30", offsetMin: 330 });
  assert.deepEqual(readRegistry(host).projects[0].tz, { name: "UTC+05:30", offsetMin: 330 });
});

// ---- resolveFolder ----

test("projects: repo resolves to main checkout from a worktree", async () => {
  const base = tempDir("sara-res-");
  const main = join(base, "main");
  const wt = join(base, "wt");
  makeRepo(main, { files: { "README.md": "x\n", "src/a.js": "1\n" }, worktrees: [{ path: wt, branch: "feat" }] });
  const host = newHost();

  const fromWorktree = await resolveFolder(host, wt);
  assert.equal(fromWorktree.kind, "repo");
  assert.equal(fromWorktree.mainCheckout, main);
  const fromSubfolder = await resolveFolder(host, join(main, "src"));
  assert.equal(fromSubfolder.kind, "repo");
  assert.equal(fromSubfolder.mainCheckout, main);
  const fromMain = await resolveFolder(host, main);
  assert.equal(fromMain.mainCheckout, main);

  // not a folder Sara can use: relative, un-normalised, missing
  await assert.rejects(resolveFolder(host, "main"), { name: "Refused" });
  await assert.rejects(resolveFolder(host, `${base}/main/../main`), { name: "Refused" });
  await assert.rejects(resolveFolder(host, join(base, "nope")), (e) => e.name === "Refused" && /not found/.test(e.message));
});

test("projects: non-repo becomes workspace", async () => {
  const base = tempDir("sara-ws-");
  const ws = join(base, "Workspace");
  const front = join(ws, "front");
  makeRepo(front, { worktrees: [{ path: join(ws, "front-wt"), branch: "feat" }] });
  touch(join(front, "HANDOFF.md"), "# h\n", 1_700_000_200);
  const nested = join(ws, "svc/api");
  makeRepo(nested);
  touch(join(nested, "HANDOFF.md"), "# h\n", 1_700_000_100);
  const bare = join(ws, "notes");
  makeRepo(bare); // a main checkout with no HANDOFF.md
  const host = newHost();

  const r = await resolveFolder(host, ws);
  assert.equal(r.kind, "workspace");
  // main checkouts only (the worktree front-wt is not one), newest HANDOFF first, the one without last
  assert.deepEqual(
    r.candidates.map((c) => [c.root, c.hasHandoff]),
    [[front, true], [nested, true], [bare, false]],
  );
  // it only stat'ed: no HANDOFF was read
  assert.deepEqual(host.calls.read.filter((p) => p.endsWith("HANDOFF.md")), []);
});

// ---- SA-19 M6 (SA-27): a folder inside a parent repo says so before anything is added ----

// The Add project dialog after the picker answered `dir`: the lines it draws and its one write button.
async function pickInDialog(host, dir) {
  const view = { host, s: {} };
  dialog.prepare(view, { mode: "add-project", projectId: null }, cx);
  globalThis.__herdr = { settings: () => ({ dark: true }), pickFolder: async () => dir };
  await dialog.chooseFolder(view, cx);
  assert.equal(view.s.error, null, "the pick resolved");
  view.s.nameInput = { value: () => "Name" }; // the stand-in InputState holds no text
  const drawn = texts(dialog.default.render(view));
  return { view, drawn, text: drawn.join("\n") };
}

test("projects: a folder inside a parent repo says so before adding", async () => {
  const base = tempDir("sara-parent-");
  const home = join(base, "home"); // the owner's dotfiles repo at ~
  makeRepo(home, { files: { ".zshrc": "# rc\n" } });
  const picked = join(home, "Projects/x");
  mkdirSync(picked, { recursive: true });
  const host = newHost();

  const r = await resolveFolder(host, picked);
  assert.equal(r.kind, "repo");
  assert.equal(r.mainCheckout, home, "it still resolves to the repo that holds it");
  assert.deepEqual(r.parentRepo, { picked, top: home }, "and says the folder is not that repo's own folder");

  // the same folder reached through a link: the repo's path and the picked path are compared after resolving links
  symlinkSync(join(home, "Projects"), join(base, "via"));
  const viaLink = join(base, "via/x");
  const l = await resolveFolder(host, viaLink);
  assert.deepEqual(l.parentRepo, { picked: viaLink, top: home }, "a path through a link is still inside the repo");

  // the dialog names both paths before the button, and the button names what it adds
  const d = await pickInDialog(host, picked);
  assert.ok(d.text.includes(`${picked} is inside the git repo at ${home}. Sara would add ${home}.`), `the note: ${d.text}`);
  assert.ok(d.drawn.includes(`Add ${home}`), `the button reads "Add <top>": ${d.text}`);
  assert.ok(!d.drawn.some((t) => /^Add project with/.test(t)), "not the usual label");
  // the pick wrote nothing; the add (the button) adds the top, as before
  assert.equal(registryText(host), null, "choosing a folder writes nothing");
  const added = await addProject(host, { name: "X", repos: [picked] });
  assert.deepEqual(added.repos.map((x) => x.root), [home]);
});

test("projects: a parent repo is named when the probe fails", async () => {
  const base = tempDir("sara-parent-fail-");
  const home = join(base, "home"); // the owner's dotfiles repo at ~
  makeRepo(home, { files: { ".zshrc": "# rc\n" } });
  const picked = join(home, "Projects/x");
  mkdirSync(picked, { recursive: true });
  const host = newHost();
  // only the probe in the main checkout fails (`git rev-parse --show-toplevel`, alone); everything else runs for real
  const exec = host.exec;
  host.exec = (cmd, args, o) =>
    cmd === "git" && args.length === 2 && args[0] === "rev-parse" && args[1] === "--show-toplevel"
      ? Promise.resolve({ code: 128, stdout: "", stderr: "fatal: probe failed" })
      : exec(cmd, args, o);

  const r = await resolveFolder(host, picked);
  assert.equal(r.mainCheckout, home);
  assert.deepEqual(r.parentRepo, { picked, top: home }, "an undecided probe still names the repo that would be added");
  const d = await pickInDialog(host, picked);
  assert.ok(d.text.includes(`${picked} is inside the git repo at ${home}. Sara would add ${home}.`), `the note: ${d.text}`);

  // the same failure on the pick's own probe (a timeout throws)
  const hostThrows = newHost();
  const exec2 = hostThrows.exec;
  hostThrows.exec = (cmd, args, o) => {
    if (cmd === "git" && args[0] === "rev-parse" && args[1] === "--show-toplevel") return Promise.reject(new Error("timed out"));
    return exec2(cmd, args, o);
  };
  const t = await resolveFolder(hostThrows, picked);
  assert.deepEqual(t.parentRepo, { picked, top: home }, "a probe that throws is undecided too");
  // and the main checkout itself needs no note, whatever the probe says
  const own = await resolveFolder(host, home);
  assert.equal(own.parentRepo, undefined, "the repo's own folder: no note");
});

test("projects: a pick inside .git names the repo", async () => {
  const base = tempDir("sara-parent-dotgit-");
  const home = join(base, "home");
  makeRepo(home, { files: { ".zshrc": "# rc\n" } });
  const picked = join(home, ".git");
  const host = newHost();
  const r = await resolveFolder(host, picked);
  assert.equal(r.kind, "repo");
  assert.equal(r.mainCheckout, home);
  assert.deepEqual(r.parentRepo, { picked, top: home }, "the folder is not the repo's own folder, so it says so");
  const d = await pickInDialog(host, picked);
  assert.ok(d.text.includes(`${picked} is inside the git repo at ${home}. Sara would add ${home}.`), `the note: ${d.text}`);
});

test("projects: a repo's own folder adds as before", async () => {
  const base = tempDir("sara-own-");
  const home = join(base, "home");
  makeRepo(home);
  const own = join(home, "Projects/y"); // a repo of its own inside the parent
  makeRepo(own);
  const main = join(base, "main");
  const wtOutside = join(base, "wt-out");
  const wtInside = join(main, "wt-in"); // a linked worktree inside its main checkout
  makeRepo(main, { worktrees: [{ path: wtOutside, branch: "a" }, { path: wtInside, branch: "b" }] });
  symlinkSync(main, join(base, "main-link"));
  const host = newHost();

  for (const [what, dir, top] of [
    ["its own folder", own, own],
    ["a main checkout", main, main],
    ["a linked worktree beside it", wtOutside, main],
    ["a linked worktree inside it", wtInside, main],
    ["its own folder through a link", join(base, "main-link"), main],
  ]) {
    const r = await resolveFolder(host, dir);
    assert.equal(r.kind, "repo", what);
    assert.equal(r.mainCheckout, top, what);
    assert.equal(r.parentRepo, undefined, `${what}: no parent note`);
  }
  const d = await pickInDialog(host, own);
  assert.ok(!d.text.includes("is inside the git repo"), "no note");
  assert.ok(d.drawn.some((t) => /^Add project with 1 repo$/.test(t)), `the usual button: ${d.text}`);
  const added = await addProject(host, { name: "Y", repos: [own] });
  assert.deepEqual(added.repos.map((x) => x.root), [own]);
});

// ---- the registry mutators ----

test("projects: add repo refused when held", async () => {
  const base = tempDir("sara-held-");
  const repoA = join(base, "a");
  const wtA = join(base, "a-wt");
  const repoB = join(base, "b");
  makeRepo(repoA, { files: { "HANDOFF.md": "# a\n", "keep.txt": "mine\n" }, worktrees: [{ path: wtA, branch: "feat" }] });
  makeRepo(repoB);
  const host = newHost();
  await seed(host, [proj("one", [repoA]), proj("two", [repoB])]);
  const before = registryText(host);
  const filesBefore = treeList(repoA);

  // a worktree of a held repo is the held repo
  await assert.rejects(addRepo(host, "two", wtA), (e) => e.name === "Refused" && /held by ONE/.test(e.message));
  await assert.rejects(addRepo(host, "two", repoA), (e) => e.name === "Refused" && /held by ONE/.test(e.message));
  await assert.rejects(addRepo(host, "one", repoA), (e) => e.name === "Refused" && /already/.test(e.message));
  assert.equal(registryText(host), before, "a refusal writes nothing");

  // a new project cannot take it either
  await assert.rejects(addProject(host, { name: "Three", repos: [repoA] }), (e) => e.name === "Refused" && /held by ONE/.test(e.message));
  assert.equal(registryText(host), before);

  // removing it from `one` changes the registry only, and then `two` may have it
  const removed = await removeRepo(host, "one", "r1").catch((e) => e);
  assert.equal(removed.name, "Refused", "the last repo of a project stays");
  await addRepo(host, "one", repoB).catch(() => {}); // held by two: refused, nothing changes
  assert.equal(registryText(host), before);
  const other = makeRepo(join(base, "c")).dir;
  await addRepo(host, "one", other);
  await removeRepo(host, "one", "r1");
  assert.deepEqual(readRegistry(host).projects.find((p) => p.id === "one").repos.map((r) => r.root), [other]);
  assert.deepEqual(treeList(repoA), filesBefore, "Remove repo never touches the owner's files");
  assert.equal(readFileSync(join(repoA, "keep.txt"), "utf8"), "mine\n");
  assert.equal(existsSync(wtA), true);
  const added = await addRepo(host, "two", wtA);
  assert.equal(added.root, repoA);
  assert.deepEqual(readRegistry(host).projects.find((p) => p.id === "two").repos.map((r) => r.root), [repoB, repoA]);

  // macOS folders are case-insensitive: a root spelled in lower case (a hand-edited registry) still holds the repo
  const repoC = makeRepo(join(base, "Case-Repo")).dir;
  assert.notEqual(repoC, repoC.toLowerCase(), "the fixture's path has a capital");
  await seed(host, [proj("one", [repoA]), proj("three", [repoC.toLowerCase()]), proj("two", [repoB])]);
  const seeded = registryText(host);
  await assert.rejects(addRepo(host, "two", repoC), (e) => e.name === "Refused" && /held by THREE/.test(e.message));
  await assert.rejects(addRepo(host, "three", repoC), (e) => e.name === "Refused" && /already in THREE/.test(e.message));
  await assert.rejects(addProject(host, { name: "Four", repos: [repoC] }), (e) => e.name === "Refused" && /held by THREE/.test(e.message));
  assert.equal(registryText(host), seeded);
});

test("projects: two adds of one repo race, exactly one wins", async () => {
  const base = tempDir("sara-race-");
  const shared = makeRepo(join(base, "shared")).dir;
  const host = newHost();
  await seed(host, [proj("one", [makeRepo(join(base, "x")).dir]), proj("two", [makeRepo(join(base, "y")).dir])]);
  const results = await Promise.allSettled([addRepo(host, "one", shared), addRepo(host, "two", shared)]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
  const holders = readRegistry(host).projects.filter((p) => p.repos.some((r) => r.root === shared));
  assert.equal(holders.length, 1);
  // two new projects with one name get two ids
  const names = await Promise.all([addProject(host, { name: "Same", repos: [makeRepo(join(base, "p")).dir] }), addProject(host, { name: "Same", repos: [makeRepo(join(base, "q")).dir] })]);
  assert.equal(new Set(names.map((p) => p.id)).size, 2);
});

test("projects: add project from a repo, from a worktree and from a workspace", async () => {
  const base = tempDir("sara-add-");
  const main = join(base, "My Repo");
  const wt = join(base, "my-wt");
  makeRepo(main, { worktrees: [{ path: wt, branch: "feat" }] });
  const ws = join(base, "Work");
  const one = makeRepo(join(ws, "one")).dir;
  const two = makeRepo(join(ws, "deep/two")).dir;
  const host = newHost();
  await seed(host, [proj("existing", [makeRepo(join(base, "other")).dir], { tz: { name: "Europe/Paris", offsetMin: 60 } })]);

  const a = await addProject(host, { name: "  My   Repo ", repos: [wt] });
  assert.equal(a.id, "my-repo");
  assert.equal(a.name, "My Repo");
  assert.deepEqual(a.repos, [{ id: "my-repo", root: main, machine: null, label: "my-repo" }], "the worktree became the main checkout");
  assert.equal(a.workspaceFolder, null);
  assert.deepEqual(a.sources, { handoff: true, snapshot: null });
  assert.deepEqual(a.sensitive, SENSITIVE);
  assert.deepEqual(a.tz, { name: "Europe/Paris", offsetMin: 60 }, "a new project takes the first project's fixed offset");

  const b = await addProject(host, { name: "Work", workspaceFolder: ws, repos: [one, two] });
  assert.deepEqual(b.workspaceFolder, { path: ws, machine: null });
  assert.deepEqual(b.repos.map((r) => [r.id, r.root]), [["one", one], ["two", two]]);
  assert.equal(readRegistry(host).projects.length, 3);

  // refused: no repo, a plain folder as a repo, the same workspace folder twice, a relative workspace folder
  await assert.rejects(addProject(host, { name: "Empty", workspaceFolder: ws, repos: [] }), { name: "Refused" });
  await assert.rejects(addProject(host, { name: "Plain", repos: [ws] }), (e) => e.name === "Refused" && /not a git repository/.test(e.message));
  const fresh = makeRepo(join(base, "fresh")).dir;
  await assert.rejects(addProject(host, { name: "Again", workspaceFolder: ws, repos: [fresh] }), (e) => e.name === "Refused" && /workspace folder/.test(e.message));
  await assert.rejects(addProject(host, { name: "Rel", workspaceFolder: "Work", repos: [fresh] }), { name: "Refused" });
  await assert.rejects(addProject(host, { name: "   ", repos: [fresh] }), { name: "Refused" });
  assert.equal(readRegistry(host).projects.length, 3);
});

test("projects: nothing is written under check mode", async () => {
  const host = makeNodeHost({ home: tempDir("sara-home-"), appHome: tempDir("sara-app-"), checking: true });
  const repo = makeRepo(tempDir("sara-chk-")).dir;
  await assert.rejects(addProject(host, { name: "X", repos: [repo] }), { name: "Refused" });
  await assert.rejects(importSnapshot(host, "x", REAL_SNAPSHOT), { name: "Refused" });
  assert.equal(registryText(host), null);
});

// ---- discover ----

function discoverTree() {
  const home = tempDir("sara-disc-");
  const P = join(home, "Projects");
  makeRepo(join(P, "alpha"));
  touch(join(P, "alpha/HANDOFF.md"), "# a\n", 1_700_000_100);
  makeRepo(join(P, "alpha/vendor/inner")); // inside a checkout: not descended into
  const beta = join(P, "group/beta");
  const betaWt = join(P, "group/beta-wt");
  makeRepo(beta, { worktrees: [{ path: betaWt, branch: "feat" }] });
  touch(join(beta, "HANDOFF.md"), "# b\n", 1_700_000_900);
  touch(join(betaWt, "HANDOFF.md"), "# b\n", 1_700_000_999); // a worktree is newer, and still never listed
  makeRepo(join(P, "a/b/gamma")); // depth 3, no HANDOFF
  makeRepo(join(P, "a/b/c/deep")); // depth 4: out of reach
  makeRepo(join(P, "node_modules/pkg"));
  makeRepo(join(P, ".hidden/repo"));
  symlinkSync(join(P, "alpha"), join(P, "alias"));
  symlinkSync(join(P, "group"), join(P, "groupalias"));
  return { home, P, beta, betaWt, alpha: join(P, "alpha"), gamma: join(P, "a/b/gamma") };
}

test("discover: worktrees excluded", async () => {
  const t = discoverTree();
  const host = makeNodeHost({ home: t.home, appHome: tempDir("sara-app-") });
  const found = await discover(host); // default root: <home>/Projects, depth 3
  assert.deepEqual(
    found.map((f) => [f.root, f.hasHandoff, f.updatedMs]),
    [[t.beta, true, 1_700_000_900_000], [t.alpha, true, 1_700_000_100_000], [t.gamma, false, null]],
    "main checkouts only, newest HANDOFF first; no worktree, symlink, hidden, node_modules, nested or depth-4 repo",
  );
  assert.deepEqual(host.calls.read, [], "discover reads no file");
  assert.equal(host.calls.exec.some((c) => c.cmd === "cat" || c.cmd === "head"), false);
  // one level shallower loses the depth-3 checkout
  const shallow = await discover(host, join(t.home, "Projects"), 2);
  assert.deepEqual(shallow.map((f) => f.root), [t.beta, t.alpha]);
});

test("discover: the directory cap holds on a wide tree", async () => {
  const home = tempDir("sara-wide-");
  const P = join(home, "Projects");
  for (let i = 0; i < 2500; i++) mkdirSync(join(P, `d${String(i).padStart(4, "0")}`), { recursive: true });
  const host = makeNodeHost({ home, appHome: tempDir("sara-app-") });
  const scan = await discoverScan(host);
  assert.equal(scan.maxDirs, MAX_DIRS);
  assert.equal(scan.visited, MAX_DIRS, "visited stops at the cap");
  assert.equal(scan.truncated, true);
  // what actually ran: the directories handed to find in all
  const handed = host.calls.exec.filter((c) => c.cmd === "find").reduce((n, c) => n + c.args.indexOf("-mindepth"), 0);
  assert.ok(handed <= MAX_DIRS, `find was handed ${handed} directories, cap ${MAX_DIRS}`);
  assert.ok(host.calls.exec.length <= 40, `${host.calls.exec.length} commands, bound 40`);

  // a small cap on a narrow, deep tree
  const small = await discoverScan(host, P, 3, { maxDirs: 25 });
  assert.equal(small.visited, 25);
  assert.equal(small.truncated, true);
  assert.equal(small.maxDirs, 25);
});

test("discover: scanTree follows the rules on in-memory data", async () => {
  const FS = {
    "/r": ["a", "b", "d", ".hid", "node_modules"],
    "/r/a": [".git", "vendor"],
    "/r/b": ["c"],
    "/r/b/c": [".git", "inner"],
    "/r/d": ["e"],
    "/r/d/e": ["f"],
    "/r/d/e/f": ["g"],
    "/r/d/e/f/g": [".git"],
    "/r/.hid": ["x"],
    "/r/node_modules": ["y"],
  };
  const asked = [];
  const list = async (dirs) => {
    asked.push(...dirs);
    return dirs.flatMap((d) => (FS[d] ?? []).map((n) => `${d}/${n}`));
  };
  const r = await scanTree({ root: "/r", depth: 3, maxDirs: 2000, list });
  assert.deepEqual(r.checkouts, ["/r/a", "/r/b/c"]);
  assert.equal(r.visited, 7);
  assert.equal(r.truncated, false);
  assert.deepEqual(asked.sort(), ["/r", "/r/a", "/r/b", "/r/b/c", "/r/d", "/r/d/e", "/r/d/e/f"], "no hidden dir, no node_modules, nothing below a checkout or below the depth");
  const capped = await scanTree({ root: "/r", depth: 3, maxDirs: 3, list });
  assert.equal(capped.visited, 3);
  assert.equal(capped.truncated, true);
  // a name with a control or bidi character is never listed
  const odd = await scanTree({ root: "/q", depth: 1, maxDirs: 10, list: async (dirs) => dirs.flatMap((d) => (d === "/q" ? ["ok", "bad‮name", "nl\nname"].map((n) => `${d}/${n}`) : [])) });
  assert.equal(odd.visited, 2, "the root and `ok`");
});

test("discover: candidate rows tick what has a HANDOFF and is free", () => {
  const projects = [{ id: "p", name: "Held", repos: [{ root: "~/x/held" }] }];
  const rows = candidateRows(
    [{ root: "/h/x/held", hasHandoff: true, updatedMs: 5 }, { root: "/h/x/free", hasHandoff: true, updatedMs: 4 }, { root: "/h/x/plain", hasHandoff: false, updatedMs: null }],
    projects,
    "/h",
  );
  assert.deepEqual(rows.map((r) => [r.root, r.ticked, r.heldBy, r.disabled]), [["/h/x/held", false, "Held", true], ["/h/x/free", true, null, false], ["/h/x/plain", false, null, false]]);
});

// ---- snapshot import ----

test("projects: invalid snapshot refused", async () => {
  const base = tempDir("sara-snap-");
  const repo = makeRepo(join(base, "repo")).dir;
  const host = newHost();
  await seed(host, [proj("heron-count", [repo]), proj("other", [makeRepo(join(base, "o")).dir])]);
  const regBefore = registryText(host);
  const good = readFileSync(REAL_SNAPSHOT, "utf8");
  const snap = JSON.parse(good);
  const write = (name, text) => {
    const f = join(base, name);
    writeFileSync(f, text);
    return f;
  };
  const cases = {
    "not json": write("a.json", "{ nope"),
    "wrong schema": write("b.json", JSON.stringify({ ...snap, schema: "sara.snapshot/9" })),
    "task without a title": write("c.json", JSON.stringify({ ...snap, tasks: [{ id: "RD-1" }] })),
    "an array": write("d.json", "[]"),
    "missing": join(base, "missing.json"),
    "relative": "heron.json",
    "too big": write("e.json", `{"pad":"${"x".repeat(1_100_000)}"}`),
  };
  const link = join(base, "link.json");
  writeFileSync(join(base, "real.json"), good);
  symlinkSync(join(base, "real.json"), link);
  cases["a symlink to a valid snapshot"] = link;
  for (const [what, file] of Object.entries(cases)) {
    await assert.rejects(importSnapshot(host, "heron-count", file), { name: "Refused" }, what);
    await assert.rejects(previewSnapshot(host, file), { name: "Refused" }, `${what} (preview)`);
  }
  // a snapshot of another project, and a project that is not in the registry
  await assert.rejects(importSnapshot(host, "other", join(base, "real.json")), (e) => e.name === "Refused" && /heron-count/.test(e.message));
  await assert.rejects(importSnapshot(host, "ghost", join(base, "real.json")), { name: "Refused" });
  // an error never carries the file's text
  const secret = write("f.json", '{"token":"sk-live-SECRET-VALUE"');
  const err = await importSnapshot(host, "heron-count", secret).catch((e) => e);
  assert.equal(err.name, "Refused");
  assert.doesNotMatch(err.message, /SECRET|sk-live/);
  assert.equal(registryText(host), regBefore, "nothing written to the registry");
  assert.equal(existsSync(snapshotsDir(host)), false, "nothing copied");

  // Valid JSON whose values are the file's own text: none reaches an error or the dialog. Each marker is a plain
  // string; the checks run on both entry points and on what the dialog draws.
  const MARK = "MARKER-7f3a";
  const RLO = "\u202e";
  const noGroups = (t) => ({ ...t, group: null });
  const hostile = {
    "a group name, twice": { ...snap, tasks: snap.tasks.map(noGroups), groups: [{ name: MARK, ids: [] }, { name: MARK, ids: [] }] },
    "an unknown id in a group": { ...snap, tasks: snap.tasks.map(noGroups), groups: [{ name: "Plain group", ids: [MARK] }] },
    "a task's group": { ...snap, tasks: snap.tasks.map((t, i) => (i === 0 ? { ...t, group: MARK } : t)) },
    "a bad task id with an unknown group": { ...snap, tasks: snap.tasks.map((t, i) => (i === 0 ? { ...t, id: `${MARK} (not an id)`, group: "Elsewhere" } : t)) },
    "a project that is not an id": { ...snap, project: `${MARK} (not an id)` },
    "a project over 64 characters": { ...snap, project: "Q".repeat(65) },
    "a project with a bidi control": { ...snap, project: `heron${RLO}index` },
  };
  const markers = /MARKER|QQQQQ|\u202e|Plain group|Elsewhere/;
  const view = { host, s: {} };
  dialog.prepare(view, { mode: "import", projectId: "heron-count" }, cx);
  view.s.project = { id: "heron-count", name: "HERON-INDEX" };
  globalThis.__herdr = { settings: () => ({ dark: true }) };
  let n = 0;
  for (const [what, body] of Object.entries(hostile)) {
    const file = write(`hostile-${n++}.json`, JSON.stringify(body));
    for (const [via, call] of [["preview", () => previewSnapshot(host, file)], ["import", () => importSnapshot(host, "heron-count", file)]]) {
      const e = await call().then(() => null, (x) => x);
      assert.ok(e, `${what} (${via}) is refused`);
      assert.equal(e.name, "Refused", `${what} (${via})`);
      assert.doesNotMatch(e.message, markers, `${what} (${via}): the file's text reached the error`);
    }
    // the dialog: pick the file, then read every line it draws
    globalThis.__herdr.pickFiles = async () => [file];
    view.s.error = null;
    view.s.preview = null;
    await dialog.chooseSnapshot(view, cx);
    assert.ok(view.s.error, `${what}: the dialog shows a reason`);
    assert.equal(view.s.preview, null, `${what}: no preview`);
    const drawn = texts(dialog.default.render(view)).join("\n");
    assert.match(drawn, /Not done: /, what);
    assert.doesNotMatch(drawn, markers, `${what}: the file's text reached the dialog`);
  }
  // a bad project id is refused with one fixed sentence that repeats nothing
  for (const what of ["a project that is not an id", "a project over 64 characters", "a project with a bidi control"]) {
    const file = join(base, `hostile-${Object.keys(hostile).indexOf(what)}.json`);
    await assert.rejects(previewSnapshot(host, file), (e) => e.message === "The snapshot does not name a valid project id; nothing was imported", what);
    await assert.rejects(importSnapshot(host, "heron-count", file), (e) => e.message === "The snapshot does not name a valid project id; nothing was imported", what);
  }
  assert.equal(registryText(host), regBefore, "nothing written to the registry");
  assert.equal(existsSync(snapshotsDir(host)), false, "nothing copied");
});

test("projects: what a valid snapshot puts in the preview is cleaned and clipped", async () => {
  const base = tempDir("sara-prev-");
  const host = newHost();
  const snap = JSON.parse(readFileSync(REAL_SNAPSHOT, "utf8"));
  // the time parser lets U+2028 (a line separator) through between the time and its offset
  const file = join(base, "odd-asof.json");
  writeFileSync(file, JSON.stringify({ ...snap, asOf: "2026-12-01T04:59\u2028+04:00" }));
  const p = await previewSnapshot(host, file);
  assert.doesNotMatch(p.asOf, /[\u2028\u2029\u202e]/, "the preview's as-of is cleaned");
  assert.equal(p.asOf, "2026-12-01T04:59 +04:00");
  assert.equal(p.project, "heron-count");

  // the dialog clips every line it takes from the file and strips bidi controls, whatever the adapter handed it
  globalThis.__herdr = { settings: () => ({ dark: true }) };
  const view = { host, s: {} };
  dialog.prepare(view, { mode: "import", projectId: null }, cx);
  view.s.project = { id: "heron-count", name: "HERON-INDEX" };
  view.s.file = file;
  view.s.preview = { name: "x.json", project: `${"Z".repeat(300)}\u202e`, asOf: `2026\u2029${"9".repeat(300)}`, tasks: 1, groups: 1, bytes: 10 };
  const lines = texts(dialog.default.render(view));
  const fromFile = lines.filter((t) => /Z{5}|9{5}/.test(t));
  assert.ok(fromFile.length >= 2, `${fromFile.length} lines carry the file's strings, bound 2 or more`);
  for (const t of fromFile) {
    assert.ok(t.length <= 120, `a preview line is ${t.length} characters, bound 120`);
    assert.ok(t.endsWith("…"), "a clipped line ends in an ellipsis");
    assert.doesNotMatch(t, /[\u2028\u2029\u202e]/);
  }
});

test("projects: the size cap is one unit, bytes", async () => {
  const base = tempDir("sara-cap-");
  const repo = makeRepo(join(base, "repo")).dir;
  const host = newHost();
  await seed(host, [proj("heron-count", [repo])]);
  const CAP = 1024 * 1024;
  const snap = JSON.parse(readFileSync(REAL_SNAPSHOT, "utf8"));
  const sized = (name, bytes) => {
    const base0 = JSON.stringify(snap);
    const f = join(base, name);
    writeFileSync(f, base0 + " ".repeat(bytes - Buffer.byteLength(base0)));
    assert.equal(statSync(f).size, bytes);
    return f;
  };
  const atCap = sized("at-cap.json", CAP);
  const p = await previewSnapshot(host, atCap);
  assert.equal(p.bytes, CAP, "the cap itself passes");
  const over = sized("over-cap.json", CAP + 1);
  host.calls.read.length = 0;
  await assert.rejects(previewSnapshot(host, over), (e) => e.name === "Refused" && /1,048,577 bytes/.test(e.message) && /1,048,576 bytes/.test(e.message) && !/character/.test(e.message));
  await assert.rejects(importSnapshot(host, "heron-count", over), (e) => e.name === "Refused" && /1,048,576 bytes/.test(e.message));
  assert.deepEqual(host.calls.read.filter((f) => f === over), [], "a file over the cap is never read");
  // multi-byte text: the figure is the file's bytes, not its characters
  const accents = join(base, "accents.json");
  writeFileSync(accents, JSON.stringify({ ...snap, tasks: snap.tasks.map((t, i) => (i === 0 ? { ...t, title: "é".repeat(200) } : t)) }));
  const q = await previewSnapshot(host, accents);
  assert.equal(q.bytes, statSync(accents).size);
  assert.ok(q.bytes > readFileSync(accents, "utf8").length, "bytes exceed characters here");
  // the dialog says bytes beside the cap, and nothing else
  globalThis.__herdr = { settings: () => ({ dark: true }) };
  const view = { host, s: {} };
  dialog.prepare(view, { mode: "import", projectId: null }, cx);
  view.s.project = { id: "heron-count", name: "HERON-INDEX" };
  view.s.preview = p;
  const drawn = texts(dialog.default.render(view)).join("\n");
  assert.match(drawn, /1,048,576 \/ 1,048,576 bytes/);
});

test("projects: a valid snapshot is copied, set as the source and the model refreshed", async () => {
  const base = tempDir("sara-snapok-");
  const repo = makeRepo(join(base, "repo")).dir;
  const host = newHost();
  await seed(host, [proj("heron-count", [repo])]);
  assert.equal(getWorkspace(host).model.projects.length, 0, "no load yet");

  const name = "heron-count-2026-12-01T0459.json";
  const preview = await previewSnapshot(host, REAL_SNAPSHOT);
  assert.equal(preview.name, name);
  assert.equal(preview.project, "heron-count");
  assert.equal(preview.tasks, 73);
  assert.equal(existsSync(snapshotsDir(host)), false, "a preview writes nothing");

  const r = await importSnapshot(host, "heron-count", REAL_SNAPSHOT);
  assert.equal(r.name, name);
  assert.equal(readFileSync(join(snapshotsDir(host), name), "utf8"), readFileSync(REAL_SNAPSHOT, "utf8"), "an exact copy");
  assert.equal(readRegistry(host).projects[0].sources.snapshot, name);
  assert.equal(readRegistry(host).projects[0].sources.handoff, true);
  const model = getWorkspace(host).model.projects.find((p) => p.id === "heron-count");
  assert.equal(model.hasSnapshot, true, "the workspace was refreshed before import returned");

  // again: the same content is fine and writes nothing new; other content under that name is never overwritten
  const writes = host.calls.write.length;
  await importSnapshot(host, "heron-count", REAL_SNAPSHOT);
  assert.equal(host.calls.write.filter((p) => p.includes("/snapshots/")).length, 1, `one snapshot write in ${host.calls.write.length - writes} later writes`);
  const changed = JSON.parse(readFileSync(REAL_SNAPSHOT, "utf8"));
  changed.tasks[0].title = `${changed.tasks[0].title} (edited)`;
  const other = join(base, "edited.json");
  writeFileSync(other, JSON.stringify(changed));
  await assert.rejects(importSnapshot(host, "heron-count", other), (e) => e.name === "Refused" && /already exists/.test(e.message));
  assert.equal(readFileSync(join(snapshotsDir(host), name), "utf8"), readFileSync(REAL_SNAPSHOT, "utf8"));
  assert.deepEqual(readdirSync(snapshotsDir(host)), [name]);
  assert.ok(statSync(join(snapshotsDir(host), name)).size > 1000);
});

test("projects: the snapshot file name comes from the project and as-of time", () => {
  assert.equal(snapshotFileName({ project: "heron-count", asOf: "2026-12-01T04:59+04:00" }), "heron-count-2026-12-01T0459.json");
  assert.equal(snapshotFileName({ project: "../Odd Name/x", asOf: "2026-12-01 04:59 +04" }), "Odd-Name-x-2026-12-01T0459.json");
});

// ---- M3: Discover's "add to current project" is one registry update ----

test("projects: add several repos is one update, all or nothing", async () => {
  assert.equal(typeof projectsAdapter.addRepos, "function", "addRepos exists");
  const base = tempDir("sara-many-");
  const [r1, r2, r3, held] = ["r1", "r2", "r3", "held"].map((n) => makeRepo(join(base, n)).dir);
  const host = newHost();
  await seed(host, [proj("one", [makeRepo(join(base, "x")).dir]), proj("two", [held])]);
  const before = registryText(host);

  // the second is held by another project: the first refused repo is named, and not even the first is added
  const e = await projectsAdapter.addRepos(host, "one", [r1, held, r3]).then(() => null, (x) => x);
  assert.ok(e, "refused");
  assert.equal(e.name, "Refused");
  assert.match(e.message, new RegExp(`${held.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} is held by TWO`));
  assert.match(e.message, /nothing was added/);
  assert.equal(registryText(host), before, "all or nothing: no write");
  // a repeated repo is the same refusal
  await assert.rejects(projectsAdapter.addRepos(host, "one", [r1, r1]), (x) => x.name === "Refused" && /nothing was added/.test(x.message));
  assert.equal(registryText(host), before);

  // the free ones: three repos, one registry write
  const registryWrites = () => host.calls.write.filter((f) => f === registryPath(host)).length;
  const writes = registryWrites();
  const added = await projectsAdapter.addRepos(host, "one", [r1, r2, r3]);
  assert.deepEqual(added.map((r) => r.root), [r1, r2, r3]);
  assert.equal(registryWrites() - writes, 1, "one registry write for three repos");
  assert.deepEqual(readRegistry(host).projects.find((p) => p.id === "one").repos.map((r) => r.root).slice(1), [r1, r2, r3]);
  // addRepo is the one-repo case
  const solo = await addRepo(host, "two", makeRepo(join(base, "solo")).dir);
  assert.equal(solo.id, "solo");
});

// ---- M2: invisible characters in a folder name ----

test("discover: invisible and separator characters in a name are never listed", async () => {
  const CHARS = { "U+061C": "\u061c", "U+2028": "\u2028", "U+2029": "\u2029", "U+200B": "\u200b", "U+200C": "\u200c", "U+200D": "\u200d", "U+FEFF": "\ufeff", "U+202E": "\u202e", "U+200E": "\u200e", "U+2066": "\u2066", NUL: "\u0000", DEL: "\u007f" };
  for (const [what, ch] of Object.entries(CHARS)) {
    const name = `ab${ch}cd`;
    const r = await scanTree({ root: "/q", depth: 1, maxDirs: 10, list: async (dirs) => dirs.flatMap((d) => (d === "/q" ? ["ok", name].map((n) => `${d}/${n}`) : [])) });
    assert.equal(r.visited, 2, `${what}: the root and \`ok\`, not the odd name`);
    assert.equal(cleanPath(`/q/${name}`), null, `${what}: not a path Sara keeps`);
    assert.equal(tidyName(name), "ab cd", `${what}: not shown in a name`);
  }
});

// ---- M7: a walk that was cut short says so ----

test("discover: a failed batch or a slow walk marks the scan truncated", async () => {
  const home = tempDir("sara-cut-");
  const P = join(home, "Projects");
  for (let i = 0; i < 150; i++) mkdirSync(join(P, `r${String(i).padStart(3, "0")}/.git`), { recursive: true });
  const full = await discoverScan(makeNodeHost({ home, appHome: tempDir("sara-app-") }), P, 2);
  assert.equal(full.items.length, 150);
  assert.equal(full.truncated, false);

  // the second `find` of the second level fails (say, output over Herdr's limit): its 50 folders are not listed
  const inner = makeNodeHost({ home, appHome: tempDir("sara-app-") });
  let finds = 0;
  const failing = { ...inner, exec: (cmd, args, o) => (cmd === "find" && ++finds === 3 ? Promise.reject(new Error("output too large")) : inner.exec(cmd, args, o)) };
  const cut = await discoverScan(failing, P, 2);
  assert.equal(cut.truncated, true, "a failed batch is recorded");
  assert.equal(cut.items.length, 100, "the first batch's repos are kept");

  // the clock jumps past 60 s between two batches: the walk stops there
  let ticks = 0;
  const slow = makeNodeHost({ home, appHome: tempDir("sara-app-"), now: () => (++ticks <= 3 ? 0 : 61_000) });
  const late = await discoverScan(slow, P, 2);
  assert.equal(late.truncated, true, "the 60 s budget is recorded");
  assert.equal(late.items.length, 100, "stopped before the second batch of the second level");
  assert.ok(ticks <= 6, `${ticks} clock reads, bound 6: it asks once per batch`);

  // a clock that stays put changes nothing
  const steady = await discoverScan(makeNodeHost({ home, appHome: tempDir("sara-app-"), now: () => 5 }), P, 2);
  assert.equal(steady.items.length, 150);
  assert.equal(steady.truncated, false);
});

// ---- SA-34: Discover adds each repo as its own project; Remove project ----

test("discover: planAddProjects makes one project per repo, all or none", async () => {
  const { planAddProjects } = await import("../mods/sara/core/discover.js");
  assert.equal(typeof planAddProjects, "function", "planAddProjects exists");
  const home = "/Users/o";
  const reg = () => ({ schema: 1, projects: [proj("rnd", ["/Users/o/P/Learning/R&D"], { name: "R&D" })] });

  const r = reg();
  const added = planAddProjects(r, ["/Users/o/P/Focus Bell", "/Users/o/P/LabLyzer/R&D", "/Users/o/P/Other/Focus Bell"], { defaultTz: { name: "UTC+01:00", offsetMin: 60 }, home });
  assert.deepEqual(added.map((p) => p.name), ["Focus Bell", "LabLyzer R&D", "Other Focus Bell"], "a taken name gets its parent folder in front");
  assert.deepEqual(added.map((p) => p.repos.map((x) => x.root)), [["/Users/o/P/Focus Bell"], ["/Users/o/P/LabLyzer/R&D"], ["/Users/o/P/Other/Focus Bell"]]);
  assert.equal(new Set(r.projects.map((p) => p.id)).size, 4, "ids stay unique");
  assert.deepEqual(added[0].tz, { name: "UTC+04:00", offsetMin: 240 }, "the first project's zone, as Add project does");

  // a held repo, or the same repo twice: refused by name. The copy passed in was changed up to the refusal; the store
  // discards it (the adapter test shows nothing is written)
  const held = reg();
  assert.throws(() => planAddProjects(held, ["/Users/o/P/a", "/Users/o/P/Learning/R&D"], { home }), (e) => e.name === "Refused" && /held by R&D; nothing was added/.test(e.message));
  assert.equal(held.projects.length, 2, "the discarded copy holds the first add");
  assert.throws(() => planAddProjects(reg(), ["/Users/o/P/a", "/Users/o/P/a"], { home }), (e) => e.name === "Refused" && /nothing was added/.test(e.message));
  assert.throws(() => planAddProjects(reg(), [], { home }), (e) => e.name === "Refused" && /no repo was chosen/.test(e.message));
  // names ignore case; a taken prefixed name gets a number; a long parent folder is cut, never the repo's own name
  const named = (projects, root) => planAddProjects({ schema: 1, projects }, [root], { home })[0].name;
  assert.equal(named([proj("x", ["/Users/o/q/x"], { name: "focus bell" })], "/Users/o/P/Focus Bell"), "P Focus Bell");
  assert.equal(named([proj("x", ["/Users/o/q/x"], { name: "x" }), proj("bx", ["/Users/o/q/bx"], { name: "B x" })], "/Users/o/P/B/x"), "B x 2");
  const long = named([proj("tool", ["/Users/o/q/tool"], { name: "tool" })], `/Users/o/P/${"p".repeat(70)}/tool`);
  assert.ok(long.endsWith(" tool") && long.length <= 60, long);

  // the empty registry takes the machine's zone
  const empty = planAddProjects({ schema: 1, projects: [] }, ["/Users/o/P/x"], { defaultTz: { name: "UTC+01:00", offsetMin: 60 }, home });
  assert.deepEqual(empty[0].tz, { name: "UTC+01:00", offsetMin: 60 });
});

test("projects: addProjects is one registry write, each repo resolved to its main checkout", async () => {
  assert.equal(typeof projectsAdapter.addProjects, "function", "addProjects exists");
  const base = tempDir("sara-each-");
  const a = join(base, "Alpha App");
  const wt = join(base, "alpha-wt");
  makeRepo(a, { worktrees: [{ path: wt, branch: "feat" }] });
  const b = makeRepo(join(base, "beta")).dir;
  const held = makeRepo(join(base, "held")).dir;
  const host = newHost();
  await seed(host, [proj("one", [held])]);
  const before = registryText(host);

  await assert.rejects(projectsAdapter.addProjects(host, [b, held]), (e) => e.name === "Refused" && /held by ONE; nothing was added/.test(e.message));
  assert.equal(registryText(host), before, "all or nothing: no write");

  const writes = () => host.calls.write.filter((f) => f === registryPath(host)).length;
  const w0 = writes();
  const added = await projectsAdapter.addProjects(host, [wt, b]);
  assert.equal(writes() - w0, 1, "one registry write for two projects");
  assert.deepEqual(added.map((p) => [p.id, p.name, p.repos[0].root]), [["alpha-app", "Alpha App", a], ["beta", "beta", b]], "the worktree became its main checkout");
  assert.deepEqual(readRegistry(host).projects.map((p) => p.id), ["one", "alpha-app", "beta"]);
  assert.deepEqual(getWorkspace(host).model.projects.map((p) => p.id), ["one", "alpha-app", "beta"], "the model was refreshed");
});

test("projects: Remove project changes the registry only", async () => {
  assert.equal(typeof projectsAdapter.removeProject, "function", "removeProject exists");
  const base = tempDir("sara-rmp-");
  const keep = makeRepo(join(base, "keep")).dir;
  const gone = makeRepo(join(base, "gone")).dir;
  touch(join(gone, "HANDOFF.md"), "# g\n", 1_700_000_000);
  const host = newHost();
  await seed(host, [proj("keep", [keep]), proj("gone", [gone])]);
  const overlay = join(host.appHome(), "sara/projects/gone.json");
  mkdirSync(dirname(overlay), { recursive: true });
  writeFileSync(overlay, "{}");
  const repoBefore = treeList(gone);

  await assert.rejects(projectsAdapter.removeProject(host, "nope"), (e) => e.name === "Refused" && /no project "nope"/.test(e.message));
  const removed = await projectsAdapter.removeProject(host, "gone");
  assert.equal(removed.id, "gone");
  assert.deepEqual(readRegistry(host).projects.map((p) => p.id), ["keep"]);
  assert.deepEqual(getWorkspace(host).model.projects.map((p) => p.id), ["keep"], "the model was refreshed");
  assert.deepEqual(treeList(gone), repoBefore, "the repo is untouched");
  assert.equal(readFileSync(overlay, "utf8"), "{}", "Sara's records for it stay");
  // the last project can go too: an empty registry is a valid one
  await projectsAdapter.removeProject(host, "keep");
  assert.deepEqual(readRegistry(host).projects, []);

  const checking = makeNodeHost({ home: tempDir("sara-home-"), appHome: tempDir("sara-app-"), checking: true });
  await assert.rejects(projectsAdapter.removeProject(checking, "x"), { name: "Refused" });
  await assert.rejects(projectsAdapter.addProjects(checking, [keep]), { name: "Refused" });
});

test("discover dialog: a project for each ticked repo is the default target", async () => {
  const base = tempDir("sara-dlg-");
  const [one, two, three] = ["one", "two", "three"].map((n) => makeRepo(join(base, n)).dir);
  const host = newHost();
  await seed(host, [proj("cur", [makeRepo(join(base, "cur")).dir])]);
  await getWorkspace(host).refresh(null);
  globalThis.__herdr = { settings: () => ({ dark: true }) };
  const view = { host, s: {} };
  dialog.prepare(view, { mode: "discover", projectId: "cur" }, cx);
  await view.s.scanning;
  assert.equal(view.s.target, "each", "each repo as its own project, by default");
  view.s.rows = [one, two, three].map((root) => ({ root, hasHandoff: true, updatedMs: null, heldBy: null, ticked: root !== three, disabled: false }));
  const text = texts(dialog.default.render(view)).join("\n");
  assert.match(text, /A project each/);
  assert.match(text, /One new project/);
  assert.match(text, /CUR/, "the current project is still a target");
  assert.match(text, /Add 2 projects/);
  assert.doesNotMatch(text, /Project name/, "each project is named after its folder");

  view.s.nameInput = { value: () => "" }; // the stand-in InputState holds no text; a project each needs none
  await dialog.submit(view, cx);
  assert.equal(view.s.error, null);
  assert.deepEqual(readRegistry(host).projects.map((p) => p.name), ["CUR", "one", "two"]);

  // without a selected project, the targets are the two new-project ones
  const bare = { host, s: {} };
  dialog.prepare(bare, { mode: "discover", projectId: null }, cx);
  await bare.s.scanning;
  bare.s.rows = [{ root: three, hasHandoff: true, updatedMs: null, heldBy: null, ticked: true, disabled: false }];
  const t2 = texts(dialog.default.render(bare)).join("\n");
  assert.match(t2, /A project each/);
  assert.match(t2, /Add 1 project\b/);
});

test("remove project dialog: names the project and its repos, then removes it from the registry", async () => {
  assert.ok(dialog.MODES.includes("remove-project"), "a remove-project mode");
  const base = tempDir("sara-rmd-");
  const a = makeRepo(join(base, "a")).dir;
  const b = makeRepo(join(base, "b")).dir;
  const host = newHost();
  await seed(host, [proj("aa", [a]), proj("bb", [b])]);
  await getWorkspace(host).refresh(null);
  globalThis.__herdr = { settings: () => ({ dark: true }) };
  const view = { host, s: {} };
  dialog.prepare(view, { mode: "remove-project", projectId: "bb" }, cx);
  const text = texts(dialog.default.render(view)).join("\n");
  assert.match(text, /Remove BB from Sara\?/);
  assert.ok(text.includes(b), "its repo is named");
  assert.match(text, /Registry only/);
  await dialog.removeProjectConfirmed(view, cx);
  assert.equal(view.s.error, null);
  assert.deepEqual(readRegistry(host).projects.map((p) => p.id), ["aa"]);

  // the selection that named it is cleared, so every view falls back together
  const store = { "sara.sel": { projectId: "aa", taskKey: "aa:T-1", view: "overview" }, "sara.dismissed": ["/gone"] };
  globalThis.__herdr = { settings: () => ({ dark: true }), shared: (k) => store[k], setShared: (k, v) => { store[k] = v; } };
  const again = { host, s: {} };
  dialog.prepare(again, { mode: "remove-project", projectId: "aa" }, cx);
  await dialog.removeProjectConfirmed(again, cx);
  assert.deepEqual(store["sara.sel"], { projectId: null, taskKey: null, view: "overview" });
  assert.deepEqual(store["sara.dismissed"], ["/gone", a], "SA-35: following never adds its repo back");

  // with no project chosen, the dialog asks for one
  const none = { host, s: {} };
  dialog.prepare(none, { mode: "remove-project", projectId: null }, cx);
  assert.match(texts(dialog.default.render(none)).join("\n"), /Select a project first/);
});

test("header: the project menu offers Remove project…", () => {
  const src = readFileSync(join(MOD, "roles/header.js"), "utf8");
  assert.match(src, /\{ id: "remove-project", label: "Remove project…", needsProject: true \}/);
});

test("discover dialog: a repo added back by hand is followed again (SA-35)", async () => {
  const base = tempDir("sara-undis-");
  const back = makeRepo(join(base, "back")).dir;
  const host = newHost();
  await seed(host, [proj("cur", [makeRepo(join(base, "cur")).dir])]);
  await getWorkspace(host).refresh(null);
  const store = { "sara.dismissed": ["/kept", back] };
  globalThis.__herdr = { settings: () => ({ dark: true }), shared: (k) => store[k], setShared: (k, v) => { store[k] = v; } };
  const view = { host, s: {} };
  dialog.prepare(view, { mode: "discover", projectId: "cur" }, cx);
  await view.s.scanning;
  view.s.rows = [{ root: back, hasHandoff: true, updatedMs: null, heldBy: null, ticked: true, disabled: false }];
  view.s.nameInput = { value: () => "" };
  await dialog.submit(view, cx);
  assert.equal(view.s.error, null);
  assert.deepEqual(store["sara.dismissed"], ["/kept"]);
});

test("remove repo dialog: the removed repo is never added back by following (SA-35)", async () => {
  const base = tempDir("sara-rmr-");
  const a = makeRepo(join(base, "a")).dir;
  const b = makeRepo(join(base, "b")).dir;
  const host = newHost();
  await seed(host, [proj("two", [a, b])]);
  await getWorkspace(host).refresh(null);
  const store = {};
  globalThis.__herdr = { settings: () => ({ dark: true }), shared: (k) => store[k], setShared: (k, v) => { store[k] = v; } };
  const view = { host, s: {} };
  dialog.prepare(view, { mode: "remove-repo", projectId: "two" }, cx);
  view.s.confirm = { id: "r2", label: "r2", root: b, machine: null };
  await dialog.removeConfirmed(view, cx);
  assert.equal(view.s.error, null);
  assert.deepEqual(readRegistry(host).projects[0].repos.map((r) => r.root), [a]);
  assert.deepEqual(store["sara.dismissed"], [b]);
});
