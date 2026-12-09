import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeNodeHost } from "./helpers/host.mjs";
import { makeRepo, tempDir } from "./helpers/git-fixture.mjs";
import { getWorkspace, resetWorkspace } from "../mods/sara/adapters/workspace.js";
import { addForPlace, resetFollowMemo, RETRY_MS } from "../mods/sara/adapters/follow.js";
import { dismissedAdd, dismissedRemove, followStep, openFirst, openProjectIds, placeOf, projectForPlace, shownPlace } from "../mods/sara/core/follow.js";

beforeEach(() => {
  resetWorkspace();
  resetFollowMemo();
});

// ---- core (in-memory) ----

const project = (id, roots, extra = {}) => ({ id, name: extra.name ?? id, repos: roots.map((root, i) => ({ id: `r${i}`, root, machine: extra.machine ?? null })) });
const PROJECTS = [
  project("lumen", ["/Users/o/Projects/lumen"]),
  project("kestrel-board", ["/Users/o/Projects/Kestrel/kestrel-board.com", "/Users/o/Projects/Kestrel/backend"], { name: "Kestrel Board" }),
];
const space = (id, { active = false, machine = null, folder = "", name = "", tabs = [] } = {}) => ({ id, active, machine, folder, name, tabs });

test("follow: the shown space's place is its shown tab's first pane folder, else the space's folder", () => {
  const spaces = [
    space("s1", { folder: "/Users/o" }),
    space("coding/s2", { active: true, machine: "coding", folder: "/root", name: "lumen", tabs: [{ id: "tA", active: false }, { id: "tB", active: true }] }),
  ];
  const panes = [
    { tab: "tA", cwd: "/elsewhere" },
    { tab: "tB", cwd: null },
    { tab: "tB", cwd: "/var/lib/docker/volumes/x/_data/lumen/" },
  ];
  const p = shownPlace(spaces, panes);
  assert.deepEqual(p, { key: "coding/s2|coding|/var/lib/docker/volumes/x/_data/lumen", spaceId: "coding/s2", machine: "coding", folder: "/var/lib/docker/volumes/x/_data/lumen", name: "lumen" });
  assert.equal(placeOf(space("s3", { folder: "/Users/o/Projects/lumen", tabs: [{ id: "t9" }] }), panes).folder, "/Users/o/Projects/lumen", "no pane with a folder: the space's");
  assert.equal(shownPlace([space("s1")], panes), null, "no shown space");
});

test("follow: a place here matches by folder; one elsewhere by its repo folder's name, then the space's name", () => {
  const here = (folder) => ({ key: "k", machine: null, folder, name: "" });
  assert.deepEqual(projectForPlace(here("/Users/o/Projects/lumen/workers"), PROJECTS), { projectId: "lumen", how: "path" });
  assert.deepEqual(projectForPlace(here("/Users/o/Projects/Kestrel/backend"), PROJECTS), { projectId: "kestrel-board", how: "path" });
  assert.equal(projectForPlace(here("/Users/o/Other/lumen"), PROJECTS), null, "here, a folder no project holds is a new repo, never a name match");
  assert.equal(projectForPlace(here("/Users/o"), PROJECTS), null);

  const there = (folder, name = "") => ({ key: "k", machine: "coding", folder, name });
  assert.deepEqual(projectForPlace(there("/var/lib/docker/volumes/x/_data/lumen"), PROJECTS), { projectId: "lumen", how: "name" });
  assert.deepEqual(projectForPlace(there("/srv/LUMEN"), PROJECTS), { projectId: "lumen", how: "name" }, "case is ignored");
  assert.deepEqual(projectForPlace(there("/root", "Kestrel Board"), PROJECTS), { projectId: "kestrel-board", how: "name" }, "the space's name, when the folder says nothing");
  assert.deepEqual(projectForPlace(there("/srv/backend"), PROJECTS), { projectId: "kestrel-board", how: "name" }, "a repo folder's name");
  assert.deepEqual(projectForPlace(there("/var/x/_data/lumen/backend", "lumen"), PROJECTS), { projectId: "lumen", how: "name" }, "the space's name beats a subfolder named like another project's repo");
  assert.equal(projectForPlace(there("/root", "~"), PROJECTS), null);
  const twins = [...PROJECTS, project("lumen-2", ["/Users/o/Fork/lumen"], { name: "lumen fork" })];
  assert.equal(projectForPlace(there("/srv/lumen"), twins), null, "two projects with that folder name decide nothing");
  // a project whose repo is registered on that machine matches by path there
  const remote = [project("svc", ["/srv/svc"], { machine: "coding" })];
  assert.deepEqual(projectForPlace(there("/srv/svc/src"), remote), { projectId: "svc", how: "path" });
});

test("follow: each place is acted on once, so a project picked by hand stays until the place changes", () => {
  const place = { key: "A", machine: null, folder: "/f" };
  const m = { projectId: "lumen", how: "path" };
  assert.deepEqual(followStep({ followed: null, place, match: m, selected: "kestrel-board", loaded: true }), { followed: "A", select: "lumen", tryAdd: false });
  assert.deepEqual(followStep({ followed: "A", place, match: m, selected: "kestrel-board", loaded: true }), { followed: "A", select: null, tryAdd: false }, "picked by hand: kept");
  assert.deepEqual(followStep({ followed: null, place, match: m, selected: "lumen", loaded: true }), { followed: "A", select: null, tryAdd: false }, "already shown");
  assert.deepEqual(followStep({ followed: null, place, match: null, selected: null, loaded: false }), { followed: null, select: null, tryAdd: false }, "not loaded: decide later");
  assert.deepEqual(followStep({ followed: null, place, match: null, selected: null, loaded: true }), { followed: "A", select: null, tryAdd: true });
  assert.deepEqual(followStep({ followed: null, place: { key: "B", machine: null, folder: null }, match: null, loaded: true }), { followed: "B", select: null, tryAdd: false }, "no folder: nothing to add");
  assert.deepEqual(followStep({ followed: "A", place: null, match: null, loaded: true }), { followed: "A", select: null, tryAdd: false });
});

test("follow: open projects come first in the menu; the dismissed list adds, clears and caps", () => {
  const spaces = [space("s1", { folder: "/Users/o/Projects/Kestrel/backend" }), space("c/s2", { machine: "coding", folder: "/x/lumen" }), space("s3", { folder: "/tmp" })];
  const open = openProjectIds(spaces, [], [project("sara", ["/Users/o/Sara"]), ...PROJECTS]);
  assert.deepEqual([...open].sort(), ["kestrel-board", "lumen"]);
  assert.deepEqual(openFirst([{ id: "sara" }, { id: "lumen" }, { id: "kestrel-board" }], open).map((p) => p.id), ["lumen", "kestrel-board", "sara"]);
  assert.deepEqual(dismissedAdd(["/a", "/b"], ["/a", "/c"]), ["/b", "/a", "/c"]);
  assert.deepEqual(dismissedAdd(["/a", "/b", "/c"], ["/d"], 3), ["/b", "/c", "/d"]);
  assert.deepEqual(dismissedRemove(["/a", "/b"], ["/a"]), ["/b"]);
});

// ---- adapter (real git repos, a temp app home) ----

const NOW = Date.UTC(2026, 11, 9, 13, 0, 0);
function hostAt(home, clock = { t: NOW }) {
  return makeNodeHost({ home, appHome: tempDir("sara-app-"), now: () => clock.t });
}
const registry = (host) => {
  const f = join(host.appHome(), "sara/registry.json");
  return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : { projects: [] }; // never written: empty
};
const here = (folder) => ({ key: `s|${folder}`, machine: null, folder, name: "" });

test("follow: a repo here with a HANDOFF.md is added once as its own project; others are not", async () => {
  const home = realpathSync(tempDir("sara-fh-"));
  const repo = makeRepo(join(home, "Projects/Harbor Notes"), { files: { "HANDOFF.md": "# h\n", "src/a.txt": "a\n" } }).dir;
  const bare = makeRepo(join(home, "Projects/plain")).dir;
  const clock = { t: NOW };
  const host = hostAt(home, clock);

  const p = await addForPlace(host, here(join(repo, "src")));
  assert.deepEqual(p, { projectId: "harbor-notes", added: true });
  assert.deepEqual(registry(host).projects.map((x) => x.repos[0].root), [repo]);
  assert.deepEqual(getWorkspace(host).model.projects.map((x) => x.id), ["harbor-notes"], "the model was refreshed");

  assert.equal(await addForPlace(host, here(bare)), null, "no HANDOFF.md: not added");
  const before = host.calls.exec.length;
  assert.equal(await addForPlace(host, here(home)), null, "not a repo: nothing added");
  assert.ok(!host.calls.exec.slice(before).some((c) => c.cmd === "find"), "a plain folder starts no Discover walk");
  assert.deepEqual(await addForPlace(host, { ...here(repo), key: "other" }, { projects: getWorkspace(host).model.projects }), { projectId: "harbor-notes", added: false }, "already in Sara: that project");
  assert.equal(registry(host).projects.length, 1);

  // a place tried and found nothing is not tried again before RETRY_MS
  writeFileSync(join(bare, "HANDOFF.md"), "# now\n");
  assert.equal(await addForPlace(host, here(bare)), null, "tried a moment ago");
  clock.t += RETRY_MS + 1;
  assert.deepEqual(await addForPlace(host, here(bare)), { projectId: "plain", added: true }, "tried again later");
});

test("follow: a removed repo is never added back by following, from a worktree or in another case", async () => {
  const home = realpathSync(tempDir("sara-fd-"));
  const wt = join(home, "Developer/kept-out-x");
  const repo = makeRepo(join(home, "Projects/kept-out"), { files: { "HANDOFF.md": "# h\n" }, worktrees: [{ path: wt, branch: "x" }] }).dir;
  const host = hostAt(home);
  assert.equal(await addForPlace(host, here(repo), { dismissed: [repo] }), null);
  assert.equal(await addForPlace(host, here(wt), { dismissed: [repo] }), null, "a worktree resolves to its main checkout");
  assert.equal(await addForPlace(host, { ...here(repo), key: "again" }, { dismissed: [repo.toUpperCase()] }), null, "case is ignored");
  assert.equal(registry(host).projects.length, 0);
});

test("follow: a worktree Sara's folders don't name selects the project holding its repo", async () => {
  const home = realpathSync(tempDir("sara-fw-"));
  const wtX = join(home, "Developer/app-x");
  const wtY = join(home, "Developer/app-y");
  const repo = makeRepo(join(home, "Projects/app"), { files: { "HANDOFF.md": "# h\n" }, worktrees: [{ path: wtX, branch: "x" }, { path: wtY, branch: "y" }] }).dir;
  const projects = [{ id: "app", name: "app", repos: [{ id: "r", root: repo, machine: null, live: { checkout: wtY } }] }];
  assert.equal(projectForPlace(here(wtX), projects), null, "the folder alone names no project");
  const host = hostAt(home);
  assert.deepEqual(await addForPlace(host, here(wtX), { projects }), { projectId: "app", added: false });
  assert.equal(registry(host).projects.length, 0, "nothing added");
});

test("follow: a place on another machine adds the one ~/Projects checkout with its folder name", async () => {
  const home = realpathSync(tempDir("sara-fr-"));
  const repo = makeRepo(join(home, "Projects/lumen"), { files: { "HANDOFF.md": "# h\n" } }).dir;
  makeRepo(join(home, "Projects/other")); // no HANDOFF
  makeRepo(join(home, "Projects/client/backend"), { files: { "HANDOFF.md": "# h\n" } }); // named like the subfolder
  const host = hostAt(home);
  const p = await addForPlace(host, { key: "coding/s|coding|/var/x/_data/lumen/backend", machine: "coding", folder: "/var/x/_data/lumen/backend", name: "lumen" });
  assert.deepEqual(p, { projectId: "lumen", added: true }, "by the space's name, not the subfolder's");
  assert.deepEqual(registry(host).projects[0].repos.map((r) => [r.root, r.machine]), [[repo, null]], "the Mac's checkout, read here");
  assert.ok(!host.calls.exec.some((c) => c.on), "nothing runs on the other machine");

  // two checkouts with that name: none is guessed
  mkdirSync(join(home, "Projects/b"), { recursive: true });
  makeRepo(join(home, "Projects/a/svc"), { files: { "HANDOFF.md": "# h\n" } });
  makeRepo(join(home, "Projects/b/svc"), { files: { "HANDOFF.md": "# h\n" } });
  resetFollowMemo();
  assert.equal(await addForPlace(host, { key: "k2", machine: "coding", folder: "/srv/svc", name: "" }), null);
});
