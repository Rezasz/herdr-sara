// SA-2: the installer writes into the owner's Herdr app home, so every test runs on a temp home and a temp source
// tree, and checks the whole home listing (lstat, content hashes) before and after.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "../scripts/install.mjs";
import { SCHEMA_VERSION, validateRegistry } from "../mods/sara/core/store-schema.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const sha = (b) => createHash("sha256").update(b).digest("hex");
// Planted in a source file: the installer's output must never carry it.
const MARK = "CONTENT-MARKER-7f3a9c";
const ROOTS = ["mods/sara", "layouts/sara.json", "layouts/sara.svg", "sara"];
const inRoots = (rel) => ROOTS.some((r) => rel === r || rel.startsWith(`${r}/`));
const MANIFEST = "sara/install-manifest.json";
const SNAP = "heron-count-2026-12-01T0459.json";

function base(t) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "sara-install-")));
  t.after(() => {
    // A test may leave a read-only folder behind; make everything writable before removing it.
    spawnSync("chmod", ["-R", "u+rwx", d]);
    rmSync(d, { recursive: true, force: true });
  });
  return d;
}

function put(root, rel, data) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), data);
}

function makeSource(b, { snapshots = true } = {}) {
  const src = join(b, "src");
  put(src, "package.json", JSON.stringify({ name: "sara", version: "9.9.9" }));
  put(src, "mods/sara/mod.json", '{"place":"none"}\n');
  put(src, "mods/sara/main.js", `// ${MARK}\nexport default {};\n`);
  put(src, "mods/sara/core/a.js", "export const a = 1;\n");
  put(src, "mods/sara/data/check-model.js", "export const CHECK_MODEL = {};\n");
  put(src, "mods/sara/data/seed-registry.json", readFileSync(join(repo, "mods/sara/data/seed-registry.json")));
  // Herdr-written and hidden files in the source: never copied, never in the manifest.
  put(src, "mods/sara/jsconfig.json", "{}\n");
  put(src, "mods/sara/gpui-kit.d.ts", "declare const x: 1;\n");
  put(src, "mods/sara/.hidden", "hidden\n");
  put(src, "mods/sara/core/.DS_Store", "ds\n");
  put(src, "mods/sara/.cache/x.js", "cache\n");
  put(src, "layouts/sara.json", '{"name":"sara"}\n');
  put(src, "layouts/sara.svg", "<svg/>\n");
  if (snapshots) put(src, `mods/sara/data/snapshots/${SNAP}`, '{"snapshot":1}\n');
  return src;
}

function makeHome(b) {
  const home = join(b, "home");
  put(home, "keys.json", '{"keys":[]}\n');
  put(home, "settings.json", '{"theme":"dark"}\n');
  put(home, "AGENTS.md", "# agents\n");
  put(home, "layouts/main.json", '{"name":"main"}\n');
  put(home, "layouts/my-board.json", '{"name":"my-board"}\n');
  put(home, "mods/other/main.js", "export default {};\n");
  put(home, "mods/other/jsconfig.json", "{}\n");
  return home;
}

function setup(t, opts) {
  const b = base(t);
  return { b, src: makeSource(b, opts), home: makeHome(b) };
}

// Every path under root, never following links: dir, link:<target> or file:<sha256>.
function listTree(root) {
  const out = {};
  const walk = (rel) => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const r = rel ? `${rel}/${name}` : name;
      const abs = join(root, r);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) out[r] = `link:${readlinkSync(abs)}`;
      else if (st.isDirectory()) {
        out[r] = "dir";
        walk(r);
      } else out[r] = `file:${sha(readFileSync(abs))}`;
    }
  };
  walk("");
  return out;
}

const changedPaths = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k]).sort();

// How a path from the manifest may appear in the output: JSON-quoted, with C1 and bidi controls escaped too.
const shown = (rel) =>
  JSON.stringify(rel).replace(/[\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function assertOnlyRootsChanged(before, after, what) {
  assert.deepEqual(changedPaths(before, after).filter((k) => !inRoots(k)), [], `${what}: changed outside the roots`);
}

function inst(src, home, ...args) {
  const lines = [];
  const code = run(["--home", home, ...args], {
    source: src,
    env: { HERDR_APP_HOME: home, HOME: home },
    log: (s) => lines.push(String(s)),
  });
  return { code, out: lines.join("\n") };
}

const readManifest = (home) => JSON.parse(readFileSync(join(home, MANIFEST), "utf8"));
const writeManifest = (home, m) => writeFileSync(join(home, MANIFEST), JSON.stringify(m));
const exists = (p) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

const SOURCE_FILES = [
  "layouts/sara.json",
  "layouts/sara.svg",
  "mods/sara/core/a.js",
  "mods/sara/data/check-model.js",
  "mods/sara/data/seed-registry.json",
  `mods/sara/data/snapshots/${SNAP}`,
  "mods/sara/main.js",
  "mods/sara/mod.json",
];

test("install: fresh", (t) => {
  const { src, home } = setup(t);
  const before = listTree(home);
  const r = inst(src, home);
  assert.equal(r.code, 0, r.out);
  const m = readManifest(home);
  assert.equal(m.version, "9.9.9");
  assert.deepEqual(Object.keys(m.files).sort(), SOURCE_FILES);
  for (const rel of SOURCE_FILES) {
    const st = lstatSync(join(home, rel));
    assert.ok(st.isFile() && !st.isSymbolicLink(), `${rel} is a regular file`);
    const data = readFileSync(join(home, rel));
    assert.deepEqual(data, readFileSync(join(src, rel)), `${rel} copied`);
    assert.equal(m.files[rel], sha(data), `${rel} hash`);
  }
  for (const rel of ["mods/sara/jsconfig.json", "mods/sara/gpui-kit.d.ts", "mods/sara/.hidden", "mods/sara/core/.DS_Store", "mods/sara/.cache"]) {
    assert.equal(exists(join(home, rel)), false, `${rel} not copied`);
  }
  assert.deepEqual(readFileSync(join(home, "sara/registry.json")), readFileSync(join(src, "mods/sara/data/seed-registry.json")));
  assert.deepEqual(readFileSync(join(home, `sara/snapshots/${SNAP}`)), readFileSync(join(src, `mods/sara/data/snapshots/${SNAP}`)));
  assert.equal(exists(join(home, "sara/.install-tmp")), false, "staging folder removed");
  assertOnlyRootsChanged(before, listTree(home), "fresh");
});

test("install: refuses foreign sara", (t) => {
  // A foreign mod whose files don't collide with Sara's: the folder still isn't ours.
  const cases = [
    ["foreign mods/sara", (home) => put(home, "mods/sara/foreign.js", "theirs\n")],
    ["foreign layouts/sara.json", (home) => put(home, "layouts/sara.json", '{"theirs":1}\n')],
    ["foreign layouts/sara.svg", (home) => put(home, "layouts/sara.svg", "<svg theirs/>\n")],
  ];
  for (const [what, plant] of cases) {
    const { src, home } = setup(t);
    plant(home);
    const before = listTree(home);
    const r = inst(src, home);
    assert.equal(r.code, 2, `${what}: ${r.out}`);
    assert.match(r.out, /refused/, what);
    assert.deepEqual(listTree(home), before, `${what}: nothing written`);
  }
  // Only Herdr-written files (a check run) in mods/sara: nothing of anyone's would be overwritten.
  const { src, home } = setup(t);
  put(home, "mods/sara/jsconfig.json", '{"herdr":1}\n');
  put(home, "mods/sara/gpui-kit.d.ts", "declare const herdr: 1;\n");
  const before = listTree(home);
  const r = inst(src, home);
  assert.equal(r.code, 0, r.out);
  const after = listTree(home);
  assert.equal(after["mods/sara/jsconfig.json"], before["mods/sara/jsconfig.json"]);
  assert.equal(after["mods/sara/gpui-kit.d.ts"], before["mods/sara/gpui-kit.d.ts"]);
});

test("install: reinstall keeps herdr-written jsconfig", (t) => {
  const { src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  put(home, "mods/sara/jsconfig.json", '{"herdr":1}\n');
  put(home, "mods/sara/gpui-kit.d.ts", "declare const herdr: 1;\n");
  put(home, "mods/sara/.DS_Store", "ds\n");
  put(home, "mods/sara/notes.txt", "owner notes, not Sara's\n");
  const kept = ["mods/sara/jsconfig.json", "mods/sara/gpui-kit.d.ts", "mods/sara/.DS_Store", "mods/sara/notes.txt"];
  const before = listTree(home);
  // New version: one file changed, one gone, one added.
  put(src, "mods/sara/main.js", "export default { v: 2 };\n");
  unlinkSync(join(src, "mods/sara/core/a.js"));
  put(src, "mods/sara/core/b.js", "export const b = 2;\n");
  const r = inst(src, home);
  assert.equal(r.code, 0, r.out);
  const after = listTree(home);
  for (const rel of kept) assert.equal(after[rel], before[rel], `${rel} untouched`);
  assert.equal(after["mods/sara/main.js"], `file:${sha("export default { v: 2 };\n")}`);
  assert.equal(after["mods/sara/core/a.js"], undefined, "stale Sara file removed");
  assert.equal(after["mods/sara/core/b.js"], `file:${sha("export const b = 2;\n")}`);
  const m = readManifest(home);
  assert.equal(m.files["mods/sara/core/a.js"], undefined);
  assert.equal(m.files["mods/sara/core/b.js"], sha("export const b = 2;\n"));
  for (const rel of kept) assert.equal(m.files[rel], undefined, `${rel} not in the manifest`);
  assert.equal(m.state, undefined, "manifest is final");
  assertOnlyRootsChanged(before, after, "reinstall");
});

test("install: seed not overwritten", (t) => {
  const { src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  put(home, "sara/registry.json", '{"schema":1,"projects":[]}\n');
  put(home, `sara/snapshots/${SNAP}`, '{"owner":"edited"}\n');
  put(home, "sara/projects/sara.json", '{"schema":1}\n');
  const before = listTree(home);
  put(src, "mods/sara/data/seed-registry.json", '{"schema":1,"projects":[{"changed":true}]}\n');
  put(src, `mods/sara/data/snapshots/${SNAP}`, '{"snapshot":2}\n');
  put(src, "mods/sara/data/snapshots/new.json", '{"snapshot":"new"}\n');
  const r = inst(src, home);
  assert.equal(r.code, 0, r.out);
  const after = listTree(home);
  assert.equal(after["sara/registry.json"], before["sara/registry.json"], "registry kept");
  assert.equal(after[`sara/snapshots/${SNAP}`], before[`sara/snapshots/${SNAP}`], "snapshot kept");
  assert.equal(after["sara/projects/sara.json"], before["sara/projects/sara.json"], "store data kept");
  assert.equal(after["sara/snapshots/new.json"], `file:${sha('{"snapshot":"new"}\n')}`, "absent snapshot copied");
});

test("install: no snapshots folder copies none", (t) => {
  const { src, home } = setup(t, { snapshots: false });
  const r = inst(src, home);
  assert.equal(r.code, 0, r.out);
  assert.ok(existsSync(join(home, "sara/registry.json")));
  const snaps = existsSync(join(home, "sara/snapshots")) ? readdirSync(join(home, "sara/snapshots")) : [];
  assert.deepEqual(snaps, []);
});

test("uninstall: removes only manifest files", (t) => {
  const { src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  put(home, "mods/sara/jsconfig.json", '{"herdr":1}\n');
  put(home, "mods/sara/gpui-kit.d.ts", "declare const herdr: 1;\n");
  put(home, "mods/sara/notes.txt", "owner notes\n");
  // The owner edited one of Sara's installed files: uninstall keeps it and says so.
  put(home, "mods/sara/core/a.js", "export const a = 'owner';\n");
  const manifest = readManifest(home);
  const before = listTree(home);
  const r = inst(src, home, "--uninstall");
  assert.equal(r.code, 0, r.out);
  const after = listTree(home);
  for (const rel of Object.keys(manifest.files)) {
    if (rel === "mods/sara/core/a.js") continue;
    assert.equal(after[rel], undefined, `${rel} removed`);
  }
  assert.equal(after["mods/sara/core/a.js"], before["mods/sara/core/a.js"], "owner-edited file kept");
  assert.match(r.out, /keep.*mods\/sara\/core\/a\.js/);
  for (const rel of ["mods/sara/jsconfig.json", "mods/sara/gpui-kit.d.ts", "mods/sara/notes.txt", "sara/registry.json", `sara/snapshots/${SNAP}`]) {
    assert.equal(after[rel], before[rel], `${rel} kept`);
  }
  assert.deepEqual(Object.keys(readManifest(home).files), ["mods/sara/core/a.js"], "manifest lists only what is left");
  assertOnlyRootsChanged(before, after, "uninstall");

  // Nothing installed: nothing to remove, nothing written.
  const fresh = setup(t);
  const snap = listTree(fresh.home);
  const r2 = inst(fresh.src, fresh.home, "--uninstall");
  assert.equal(r2.code, 2, r2.out);
  assert.deepEqual(listTree(fresh.home), snap);
});

test("uninstall --purge removes data", (t) => {
  const { src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  put(home, "sara/projects/sara.json", '{"schema":1}\n');
  put(home, "mods/sara/jsconfig.json", '{"herdr":1}\n');
  const before = listTree(home);
  const r = inst(src, home, "--uninstall", "--purge");
  assert.equal(r.code, 0, r.out);
  const after = listTree(home);
  assert.equal(exists(join(home, "sara")), false, "data folder removed");
  assert.equal(after["mods/sara/jsconfig.json"], before["mods/sara/jsconfig.json"]);
  assert.equal(after["layouts/sara.json"], undefined);
  assertOnlyRootsChanged(before, after, "purge");
  // --purge alone is an error, not a quiet uninstall.
  const r2 = inst(src, home, "--purge");
  assert.equal(r2.code, 1, r2.out);

  // A file left behind (owner edit) keeps the data folder: purging would delete the manifest that lists it.
  const s = setup(t);
  assert.equal(inst(s.src, s.home).code, 0);
  put(s.home, "mods/sara/main.js", "owner edit\n");
  const r3 = inst(s.src, s.home, "--uninstall", "--purge");
  assert.equal(r3.code, 1, r3.out);
  assert.match(r3.out, /purge skipped/);
  assert.deepEqual(Object.keys(readManifest(s.home).files), ["mods/sara/main.js"]);
  assert.ok(existsSync(join(s.home, "sara/registry.json")));
});

test("install: never writes outside allowed roots", (t) => {
  const { src, home } = setup(t);
  const steps = [
    ["fresh", () => inst(src, home), 0],
    ["reinstall", () => (put(src, "mods/sara/main.js", "export default { v: 2 };\n"), inst(src, home)), 0],
    ["dry-run", () => inst(src, home, "--dry-run"), 0],
    ["uninstall", () => inst(src, home, "--uninstall"), 0],
    ["install again", () => inst(src, home), 0],
    ["purge", () => inst(src, home, "--uninstall", "--purge"), 0],
    ["install after purge", () => inst(src, home), 0],
  ];
  for (const [what, step, code] of steps) {
    const before = listTree(home);
    const r = step();
    assert.equal(r.code, code, `${what}: ${r.out}`);
    assertOnlyRootsChanged(before, listTree(home), what);
  }
  // A manifest that names the owner's files (with their true hashes) must not make a reinstall remove them.
  const m = readManifest(home);
  m.files["keys.json"] = sha(readFileSync(join(home, "keys.json")));
  m.files["mods/other/main.js"] = sha(readFileSync(join(home, "mods/other/main.js")));
  m.files["layouts/main.json"] = sha(readFileSync(join(home, "layouts/main.json")));
  writeManifest(home, m);
  const before = listTree(home);
  const r = inst(src, home);
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(listTree(home), before, "tampered manifest: nothing written");
});

test("install: symlinked source refused", (t) => {
  const cases = [
    ["linked file", (src, b) => (put(b, "elsewhere.js", "x\n"), symlinkSync(join(b, "elsewhere.js"), join(src, "mods/sara/core/link.js")))],
    ["linked folder", (src, b) => (mkdirSync(join(b, "elsewhere")), symlinkSync(join(b, "elsewhere"), join(src, "mods/sara/ui")))],
    ["linked layout", (src, b) => (renameSync(join(src, "layouts/sara.json"), join(b, "sara.json")), symlinkSync(join(b, "sara.json"), join(src, "layouts/sara.json")))],
    ["linked snapshot", (src, b) => (put(b, "snap.json", "{}\n"), symlinkSync(join(b, "snap.json"), join(src, "mods/sara/data/snapshots/linked.json")))],
  ];
  for (const [what, plant] of cases) {
    const { b, src, home } = setup(t);
    plant(src, b);
    const before = listTree(home);
    const r = inst(src, home);
    assert.equal(r.code, 2, `${what}: ${r.out}`);
    assert.match(r.out, /symlink/, what);
    assert.deepEqual(listTree(home), before, `${what}: nothing written`);
  }
});

test("install: symlinked destination refused", (t) => {
  const cases = [
    ["<home>/sara linked", false, (home, out) => (put(out, "keep.txt", "outside\n"), symlinkSync(out, join(home, "sara")))],
    ["<home>/layouts linked", false, (home, out) => (renameSync(join(home, "layouts"), out), symlinkSync(out, join(home, "layouts")))],
    ["<home>/mods/sara linked, manifest present", true, (home, out) => (renameSync(join(home, "mods/sara"), out), symlinkSync(out, join(home, "mods/sara")))],
    ["<home>/mods/sara/core linked", true, (home, out) => (renameSync(join(home, "mods/sara/core"), out), symlinkSync(out, join(home, "mods/sara/core")))],
    ["<home>/layouts/sara.svg linked", true, (home, out) => (mkdirSync(out), renameSync(join(home, "layouts/sara.svg"), join(out, "sara.svg")), symlinkSync(join(out, "sara.svg"), join(home, "layouts/sara.svg")))],
  ];
  for (const [what, installFirst, plant] of cases) {
    const { b, src, home } = setup(t);
    if (installFirst) assert.equal(inst(src, home).code, 0, what);
    const out = join(b, "outside");
    plant(home, out);
    put(src, "mods/sara/main.js", "export default { v: 2 };\n");
    put(src, "mods/sara/core/a.js", "export const a = 2;\n");
    put(src, "layouts/sara.svg", "<svg v2/>\n");
    const beforeHome = listTree(home);
    const beforeOut = listTree(out);
    const r = inst(src, home);
    assert.equal(r.code, 2, `${what}: ${r.out}`);
    assert.match(r.out, /symlink/, what);
    assert.deepEqual(listTree(home), beforeHome, `${what}: home unchanged`);
    assert.deepEqual(listTree(out), beforeOut, `${what}: link target unchanged`);
  }
  // Uninstall through a linked mods/sara removes nothing behind the link.
  const { b, src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  const out = join(b, "outside");
  renameSync(join(home, "mods/sara"), out);
  symlinkSync(out, join(home, "mods/sara"));
  const beforeOut = listTree(out);
  const r = inst(src, home, "--uninstall");
  assert.equal(r.code, 1, r.out);
  assert.deepEqual(listTree(out), beforeOut, "uninstall: link target unchanged");
  assert.equal(lstatSync(join(home, "mods/sara")).isSymbolicLink(), true);
});

test("uninstall: tampered manifest cannot delete outside the roots", (t) => {
  const { b, src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  put(b, "outside.txt", "outside\n");
  put(home, "mods/sara/jsconfig.json", '{"herdr":1}\n');
  symlinkSync(join(b, "outside.txt"), join(home, "mods/sara/link.js"));
  // Real files under names carrying ESC, 8-bit CSI and a right-to-left override, each listed with its true hash.
  const ctl = ["mods/sara/\u001b[2Jx.js", "mods/sara/\u009bx.js", "mods/sara/\u202ex.js"];
  for (const rel of ctl) put(home, rel, "control\n");
  const h = (p) => sha(readFileSync(p));
  const m = readManifest(home);
  const legit = Object.keys(m.files);
  const tampered = {
    "../outside.txt": h(join(b, "outside.txt")),
    "../../outside.txt": h(join(b, "outside.txt")),
    "mods/sara/../../keys.json": h(join(home, "keys.json")),
    "layouts/../keys.json": h(join(home, "keys.json")),
    "keys.json": h(join(home, "keys.json")),
    [join(b, "outside.txt")]: h(join(b, "outside.txt")),
    "mods/sara/link.js": h(join(b, "outside.txt")),
    "mods/sara/jsconfig.json": h(join(home, "mods/sara/jsconfig.json")),
    "sara/registry.json": h(join(home, "sara/registry.json")),
    "mods/other/main.js": h(join(home, "mods/other/main.js")),
    "mods/sara/core": "0".repeat(64),
    ...Object.fromEntries(ctl.map((rel) => [rel, h(join(home, rel))])),
  };
  Object.assign(m.files, tampered);
  writeManifest(home, m);
  const before = listTree(home);
  const outsideBefore = readFileSync(join(b, "outside.txt"), "utf8");
  const r = inst(src, home, "--uninstall");
  assert.equal(r.code, 1, JSON.stringify(r.out));
  for (const c of ["\u001b", "\u009b", "\u202e"]) assert.equal(r.out.includes(c), false, `raw ${shown(c)} in the output`);
  for (const rel of Object.keys(tampered)) assert.ok(r.out.includes(shown(rel)), `refusal of ${shown(rel)} reported`);
  assert.equal(readFileSync(join(b, "outside.txt"), "utf8"), outsideBefore, "outside file kept");
  const after = listTree(home);
  for (const rel of ["keys.json", "mods/sara/jsconfig.json", "sara/registry.json", "mods/other/main.js"]) {
    assert.equal(after[rel], before[rel], `${rel} kept`);
  }
  assert.equal(lstatSync(join(home, "mods/sara/link.js")).isSymbolicLink(), true, "symlink entry kept");
  for (const rel of ctl) assert.equal(after[rel], before[rel], `${shown(rel)} kept`);
  for (const rel of legit) assert.equal(after[rel], undefined, `${rel} removed`);
  assertOnlyRootsChanged(before, after, "tampered uninstall");
  assert.deepEqual(Object.keys(readManifest(home).files).sort(), Object.keys(tampered).sort(), "refused entries stay listed");
});

test("install: hard-linked destination never written through", (t) => {
  const { src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  // The owner hard-links Sara's installed files to their own names outside the roots.
  const links = [
    ["layouts/sara.json", "layouts/mine.json"],
    ["mods/sara/main.js", "mods/other/linked.js"],
  ];
  for (const [sara, owner] of links) linkSync(join(home, sara), join(home, owner));
  const owned = Object.fromEntries(links.map(([, owner]) => [owner, readFileSync(join(home, owner))]));
  put(src, "layouts/sara.json", '{"name":"sara","v":2}\n');
  put(src, "mods/sara/main.js", "export default { v: 2 };\n");
  let before = listTree(home);
  let r = inst(src, home);
  assert.equal(r.code, 0, r.out);
  for (const [sara] of links) assert.deepEqual(readFileSync(join(home, sara)), readFileSync(join(src, sara)), `${sara} updated`);
  for (const [owner, bytes] of Object.entries(owned)) assert.deepEqual(readFileSync(join(home, owner)), bytes, `reinstall: ${owner} keeps its bytes`);
  assertOnlyRootsChanged(before, listTree(home), "reinstall over hard links");

  before = listTree(home);
  r = inst(src, home, "--uninstall", "--purge");
  assert.equal(r.code, 0, r.out);
  for (const [owner, bytes] of Object.entries(owned)) assert.deepEqual(readFileSync(join(home, owner)), bytes, `purge: ${owner} keeps its bytes`);
  assertOnlyRootsChanged(before, listTree(home), "purge over hard links");
});

test("install: case variants of herdr-written names never removed", (t) => {
  const { src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  put(home, "mods/sara/jsconfig.json", '{"herdr":1}\n');
  put(home, "mods/sara/gpui-kit.d.ts", "declare const herdr: 1;\n");
  // On a case-insensitive disk these entries name Herdr's files; each carries that file's real hash.
  const variants = { "mods/sara/JSCONFIG.JSON": "mods/sara/jsconfig.json", "mods/sara/GPUI-KIT.D.TS": "mods/sara/gpui-kit.d.ts" };
  const m = readManifest(home);
  for (const [v, real] of Object.entries(variants)) m.files[v] = sha(readFileSync(join(home, real)));
  writeManifest(home, m);
  const before = listTree(home);
  let r = inst(src, home);
  assert.equal(r.code, 2, r.out);
  for (const v of Object.keys(variants)) assert.ok(r.out.includes(JSON.stringify(v)), `reinstall: ${v} refused`);
  assert.deepEqual(listTree(home), before, "reinstall: nothing written");
  r = inst(src, home, "--uninstall");
  assert.equal(r.code, 1, r.out);
  for (const v of Object.keys(variants)) assert.ok(r.out.includes(`refuse ${JSON.stringify(v)}`), `uninstall: ${v} refused`);
  const after = listTree(home);
  for (const real of Object.values(variants)) assert.equal(after[real], before[real], `${real} kept`);
  assertOnlyRootsChanged(before, after, "case variants");
});

test("uninstall: an entry the file system rejects is refused, the rest removed", (t) => {
  const { src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  const m = readManifest(home);
  const legit = Object.keys(m.files);
  // A 300-character name: lstat fails with ENAMETOOLONG.
  const long = `mods/sara/${"a".repeat(300)}.js`;
  m.files[long] = "0".repeat(64);
  writeManifest(home, m);
  const before = listTree(home);
  const r = inst(src, home, "--uninstall");
  assert.equal(r.code, 1, r.out);
  assert.ok(r.out.includes(`refuse ${JSON.stringify(long)}`), r.out);
  const after = listTree(home);
  for (const rel of legit) assert.equal(after[rel], undefined, `${rel} removed`);
  assert.deepEqual(Object.keys(readManifest(home).files), [long], "the refused entry stays listed");
  assertOnlyRootsChanged(before, after, "rejected entry");
});

test("install: multiply-linked source refused", (t) => {
  const cases = [
    ["hard-linked file", (src, b) => (put(b, "secret.txt", "outside\n"), linkSync(join(b, "secret.txt"), join(src, "mods/sara/core/linked.js")))],
    ["hard-linked layout", (src, b) => linkSync(join(src, "layouts/sara.svg"), join(b, "elsewhere.svg"))],
  ];
  for (const [what, plant] of cases) {
    const { b, src, home } = setup(t);
    plant(src, b);
    const before = listTree(home);
    const r = inst(src, home);
    assert.equal(r.code, 2, `${what}: ${r.out}`);
    assert.match(r.out, /hard link/, what);
    assert.deepEqual(listTree(home), before, `${what}: nothing written`);
  }
});

test("install: owner edit blocks reinstall", (t) => {
  const { src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  put(home, "mods/sara/core/a.js", "export const a = 'owner';\n");
  put(src, "mods/sara/core/a.js", "export const a = 2;\n");
  let before = listTree(home);
  let r = inst(src, home);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /mods\/sara\/core\/a\.js/);
  assert.deepEqual(listTree(home), before, "edited file: nothing written");

  // An edited file the new version no longer ships is not removed either.
  unlinkSync(join(src, "mods/sara/core/a.js"));
  before = listTree(home);
  r = inst(src, home);
  assert.equal(r.code, 2, r.out);
  assert.deepEqual(listTree(home), before, "edited stale file: nothing written");

  // When the edit already equals the new version, nothing is lost: the reinstall goes ahead.
  put(src, "mods/sara/core/a.js", "export const a = 'owner';\n");
  r = inst(src, home);
  assert.equal(r.code, 0, r.out);
  assert.equal(readManifest(home).files["mods/sara/core/a.js"], sha("export const a = 'owner';\n"));
});

test("install: rerun after an interrupted copy succeeds", (t) => {
  const { src, home } = setup(t);
  assert.equal(inst(src, home).code, 0);
  put(src, "layouts/sara.json", '{"name":"sara","v":2}\n');
  put(src, "mods/sara/core/a.js", "export const a = 2;\n");
  put(src, "mods/sara/main.js", "export default { v: 2 };\n");
  // A read-only folder makes the copy die after layouts/sara.json and before core/a.js.
  chmodSync(join(home, "mods/sara/core"), 0o555);
  const before = listTree(home);
  const r = inst(src, home);
  chmodSync(join(home, "mods/sara/core"), 0o755);
  assert.equal(r.code, 1, r.out);
  const mid = listTree(home);
  assert.notEqual(mid["layouts/sara.json"], before["layouts/sara.json"], "the copy got part-way");
  assertOnlyRootsChanged(before, mid, "interrupted");
  assert.equal(readManifest(home).state, "installing", "manifest marks the unfinished install");
  const r2 = inst(src, home);
  assert.equal(r2.code, 0, r2.out);
  const m = readManifest(home);
  assert.equal(m.state, undefined);
  for (const rel of ["layouts/sara.json", "mods/sara/core/a.js", "mods/sara/main.js"]) {
    assert.deepEqual(readFileSync(join(home, rel)), readFileSync(join(src, rel)), rel);
    assert.equal(m.files[rel], sha(readFileSync(join(src, rel))), rel);
  }
  assert.equal(exists(join(home, "sara/.install-tmp")), false, "staging folder removed");
});

test("install: missing source fails before writing", (t) => {
  for (const rel of ["layouts/sara.svg", "layouts/sara.json", "mods/sara/main.js", "mods/sara/data/seed-registry.json"]) {
    const { src, home } = setup(t);
    unlinkSync(join(src, rel));
    const before = listTree(home);
    const r = inst(src, home);
    assert.equal(r.code, 1, `${rel}: ${r.out}`);
    assert.ok(r.out.includes(rel), `${rel} named`);
    assert.deepEqual(listTree(home), before, `${rel}: nothing written`);
  }
});

test("install: dry-run writes nothing", (t) => {
  const { src, home } = setup(t);
  let before = listTree(home);
  let r = inst(src, home, "--dry-run");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /mods\/sara\/main\.js/);
  assert.match(r.out, /sara\/registry\.json/);
  assert.deepEqual(listTree(home), before, "fresh dry-run");

  assert.equal(inst(src, home).code, 0);
  put(src, "mods/sara/main.js", "export default { v: 2 };\n");
  unlinkSync(join(src, "mods/sara/core/a.js"));
  before = listTree(home);
  r = inst(src, home, "--dry-run");
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /write.*mods\/sara\/main\.js/);
  assert.match(r.out, /remove.*mods\/sara\/core\/a\.js/);
  assert.deepEqual(listTree(home), before, "reinstall dry-run");

  for (const args of [["--uninstall"], ["--uninstall", "--purge"]]) {
    r = inst(src, home, ...args, "--dry-run");
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /remove.*layouts\/sara\.json/);
    assert.deepEqual(listTree(home), before, `${args.join(" ")} dry-run`);
  }
});

test("install: output names paths and counts, never contents", (t) => {
  const { src, home } = setup(t);
  const r = inst(src, home);
  assert.equal(r.code, 0, r.out);
  assert.ok(r.out.includes(home), "names the home");
  assert.match(r.out, /mods\/sara\/main\.js/);
  assert.match(r.out, /wrote 8\b/);
  const r2 = inst(src, home, "--uninstall", "--dry-run");
  for (const out of [r.out, r2.out]) assert.equal(out.includes(MARK), false, "no file contents");
});

test("seed: registry follows the seed contract", () => {
  const text = readFileSync(join(repo, "mods/sara/data/seed-registry.json"), "utf8");
  const seed = JSON.parse(text);
  assert.deepEqual(validateRegistry(seed), { ok: true, errors: [] });
  // A fresh install starts with no projects: each person adds their own (Add project, Discover).
  assert.deepEqual(seed, { schema: SCHEMA_VERSION, projects: [] });
});

test("cli: exit codes and default home", (t) => {
  const b = base(t);
  const src = makeSource(b);
  put(src, "scripts/install.mjs", readFileSync(join(repo, "scripts/install.mjs")));
  const script = join(src, "scripts/install.mjs");
  const cli = (args, env) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH, ...env } });

  // $HERDR_APP_HOME is the default home.
  const home = makeHome(join(b, "a"));
  let r = cli([], { HERDR_APP_HOME: home, HOME: b });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(existsSync(join(home, "mods/sara/main.js")));
  // Without it, ~/.config/herdr-app under $HOME.
  const fallback = makeHome(join(b, "h/.config")).replace(/home$/, "");
  renameSync(join(b, "h/.config/home"), join(b, "h/.config/herdr-app"));
  r = cli([], { HOME: join(b, "h") });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(existsSync(join(fallback, "herdr-app/mods/sara/main.js")));
  // --home wins over $HERDR_APP_HOME.
  const other = makeHome(join(b, "c"));
  r = cli(["--home", other], { HERDR_APP_HOME: home, HOME: b });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(existsSync(join(other, "mods/sara/main.js")));
  // Refused = 2; usage errors and a missing home = 1.
  const foreign = makeHome(join(b, "d"));
  put(foreign, "mods/sara/main.js", "theirs\n");
  assert.equal(cli(["--home", foreign], { HOME: b }).status, 2);
  assert.equal(cli(["--home", home, "--bogus"], { HOME: b }).status, 1);
  assert.equal(cli(["--home", home, "--purge"], { HOME: b }).status, 1);
  assert.equal(cli(["--home"], { HOME: b }).status, 1);
  assert.equal(cli(["--home", join(b, "missing")], { HOME: b }).status, 1);
  assert.equal(existsSync(join(b, "missing")), false);
  // A folder that is not a Herdr app home (no mods/ and layouts/) is never written.
  mkdirSync(join(b, "plain"));
  assert.equal(cli(["--home", join(b, "plain")], { HOME: b }).status, 1);
  assert.deepEqual(readdirSync(join(b, "plain")), []);
});
