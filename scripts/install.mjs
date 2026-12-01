#!/usr/bin/env node
// Sara installer (plan SA-2, security-critical): copies the mod and layout into the owner's Herdr app home, which
// also holds their own layouts, mods, keys.json and settings.json.
// Usage: node scripts/install.mjs [--home <appHome>] [--uninstall] [--purge] [--dry-run]
// Exit 0 = done, 2 = refused (nothing written), 1 = error.
//
// Safety model:
// - Every write and removal goes through writeAt/removeAt/ensureDir, which accept only paths inside ROOTS and walk
//   each path from the home one component at a time with lstat, refusing any symlink (a link would carry the write
//   outside the roots). All checks run before the first write, so a refusal writes nothing.
// - Files are written to a staging folder inside <home>/sara and renamed into place: a rename replaces the entry,
//   never writes through a link or a hard link.
// - The manifest is written first, marked `state: "installing"`, so an interrupted copy leaves a home this script
//   can finish on a rerun instead of a "foreign" folder.
// - A file whose hash no longer matches the manifest (the owner edited Sara's installed copy) is never overwritten
//   or removed: reinstall refuses, uninstall keeps it and reports it.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The only places under the app home this script may write or remove, relative to the home.
const ROOTS = ["mods/sara", "layouts/sara.json", "layouts/sara.svg", "sara"];
const LAYOUTS = ["layouts/sara.json", "layouts/sara.svg"];
const MANIFEST = "sara/install-manifest.json";
const REGISTRY = "sara/registry.json";
const SNAPSHOTS = "sara/snapshots";
const STAGE = "sara/.install-tmp";
const SEED_SRC = "mods/sara/data/seed-registry.json";
const SNAP_SRC = "mods/sara/data/snapshots";
const REQUIRED = ["mods/sara/mod.json", "mods/sara/main.js", SEED_SRC, ...LAYOUTS];
const HASH = /^[0-9a-f]{64}$/;
const USAGE = "usage: node scripts/install.mjs [--home <appHome>] [--uninstall] [--purge] [--dry-run]";

class Refused extends Error {}
class Failed extends Error {}

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");
const isObj = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
// Herdr writes jsconfig.json and *.d.ts beside a mod; dotfiles are editor and OS litter. Never Sara's. Compared
// case-insensitively: on APFS `JSCONFIG.JSON` names Herdr's file.
const ignoredName = (n) => {
  const l = n.toLowerCase();
  return l.startsWith(".") || l === "jsconfig.json" || l.endsWith(".d.ts");
};
const ignoredPath = (rel) => rel.split("/").some(ignoredName);
const under = (rel, root) => rel === root || rel.startsWith(`${root}/`);
// Terminal control characters: C0, DEL, C1 (U+009B is an 8-bit CSI) and the bidi marks, overrides and isolates.
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
// Manifest entries come from a file anyone could edit: quote them so control characters can't reach the terminal.
// JSON.stringify escapes C0 only; the rest are escaped here.
const q = (rel) => JSON.stringify(rel).replace(CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

function safeRel(rel) {
  return (
    typeof rel === "string" &&
    rel.length > 0 &&
    rel.length <= 1024 &&
    !rel.startsWith("/") &&
    !/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\\]/.test(rel) &&
    rel.split("/").every((s) => s !== "" && s !== "." && s !== "..")
  );
}

function inRoots(rel) {
  return safeRel(rel) && ROOTS.some((r) => under(rel, r));
}

// A manifest entry names one of Sara's installed files: inside the roots, never Sara's data folder, never a
// Herdr-written or hidden file.
const isManifestRel = (rel) => inRoots(rel) && rel !== "mods/sara" && !under(rel, "sara") && !ignoredPath(rel);

function lst(abs) {
  try {
    return lstatSync(abs);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  }
}

// Walks rel from home one component at a time without following links. Refuses a symlink anywhere on the way and a
// non-folder where a folder must be. Returns the final entry's lstat, or null when the path doesn't exist yet.
function checkPath(home, rel, want) {
  if (!inRoots(rel)) throw new Failed(`${q(rel)} is outside the write roots`);
  const parts = rel.split("/");
  let cur = home;
  for (let i = 0; i < parts.length; i++) {
    cur = join(cur, parts[i]);
    const st = lst(cur);
    if (!st) return null;
    const at = parts.slice(0, i + 1).join("/");
    if (st.isSymbolicLink()) throw new Refused(`${at} is a symlink`);
    const last = i === parts.length - 1;
    if (!last && !st.isDirectory()) throw new Refused(`${at} is not a folder`);
    if (last && want === "file" && !st.isFile()) throw new Refused(`${q(rel)} is not a regular file`);
    if (last && want === "dir" && !st.isDirectory()) throw new Refused(`${q(rel)} is not a folder`);
    if (last) return st;
  }
  return null;
}

function hashAt(home, rel) {
  return checkPath(home, rel, "file") ? sha256(readFileSync(join(home, rel))) : null;
}

// ---- the only functions that change the home ----

function ensureDir(home, rel) {
  const parts = rel.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const sub = parts.slice(0, i).join("/");
    if (!inRoots(sub)) continue; // `mods`, `layouts`: checked by checkHome, never created
    if (!checkPath(home, sub, "dir")) mkdirSync(join(home, sub));
  }
}

// Stages the bytes inside <home>/sara and renames them into place. With noClobber it links instead, which fails
// when anything (even a dangling link) already sits at rel; returns false then.
function writeAt(home, rel, buf, noClobber = false) {
  checkPath(home, rel, "file");
  ensureDir(home, dirname(rel));
  ensureDir(home, STAGE);
  const tmp = join(home, STAGE, `${process.pid}-${randomBytes(6).toString("hex")}`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);
  try {
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  checkPath(home, rel, "file");
  if (!noClobber) {
    renameSync(tmp, join(home, rel));
    return true;
  }
  try {
    linkSync(tmp, join(home, rel));
    return true;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    return false;
  } finally {
    unlinkSync(tmp);
  }
}

function removeAt(home, rel) {
  if (checkPath(home, rel, "file")) unlinkSync(join(home, rel));
}

// Removes folders under rel that are empty (never one holding anything, never through a link).
function pruneEmpty(home, rel, keepSelf) {
  if (!checkPath(home, rel, "dir")) return;
  for (const name of readdirSync(join(home, rel))) {
    const child = `${rel}/${name}`;
    const st = lst(join(home, child));
    if (safeRel(child) && st && st.isDirectory()) pruneEmpty(home, child, false);
  }
  if (!keepSelf && readdirSync(join(home, rel)).length === 0) rmdirSync(join(home, rel));
}

function clearStage(home) {
  try {
    if (checkPath(home, STAGE, "dir")) rmSync(join(home, STAGE), { recursive: true, force: true });
  } catch {
    // Best effort: leftovers are dot-named and live inside <home>/sara.
  }
}

// ---- reading ----

function readSource(src) {
  for (const rel of REQUIRED) {
    if (!lst(join(src, rel))) throw new Failed(`source file missing: ${rel}`);
  }
  const files = new Map();
  const add = (rel) => {
    const st = lst(join(src, rel));
    if (st.isSymbolicLink()) throw new Refused(`source ${q(rel)} is a symlink`);
    if (!st.isFile()) throw new Refused(`source ${q(rel)} is not a regular file`);
    // A hard link would install bytes that also live under another name, possibly outside the source tree.
    if (st.nlink > 1) throw new Refused(`source ${q(rel)} has other hard links`);
    if (!isManifestRel(rel)) throw new Failed(`source ${q(rel)} has an unusable name`);
    files.set(rel, readFileSync(join(src, rel)));
  };
  const walk = (rel) => {
    const st = lst(join(src, rel));
    if (st.isSymbolicLink()) throw new Refused(`source ${q(rel)} is a symlink`);
    if (!st.isDirectory()) throw new Failed(`source ${q(rel)} is not a folder`);
    for (const name of readdirSync(join(src, rel)).sort()) {
      if (ignoredName(name)) continue;
      const child = `${rel}/${name}`;
      const cst = lst(join(src, child));
      if (cst && cst.isDirectory() && !cst.isSymbolicLink()) walk(child);
      else add(child);
    }
  };
  walk("mods/sara");
  for (const rel of LAYOUTS) add(rel);
  const snapshots = [...files.keys()]
    .filter((rel) => dirname(rel) === SNAP_SRC && rel.endsWith(".json"))
    .map((rel) => ({ rel: `${SNAPSHOTS}/${rel.slice(SNAP_SRC.length + 1)}`, buf: files.get(rel) }));
  let version = null;
  try {
    version = JSON.parse(readFileSync(join(src, "package.json"), "utf8")).version ?? null;
  } catch {
    // A source without package.json still installs; the manifest says version null.
  }
  return { files, seed: files.get(SEED_SRC), snapshots, version };
}

// The app home must look like Herdr's: real `mods/` and `layouts/` folders. Guards against `--home ~` and the like.
function checkHome(home) {
  for (const d of ["mods", "layouts"]) {
    const st = lst(join(home, d));
    if (st && st.isSymbolicLink()) throw new Refused(`${d} is a symlink`);
    if (!st || !st.isDirectory()) throw new Failed(`not a Herdr app home (no ${d}/ folder): ${home}`);
  }
}

function readManifest(home) {
  if (!checkPath(home, MANIFEST, "file")) return null;
  let m;
  try {
    m = JSON.parse(readFileSync(join(home, MANIFEST), "utf8"));
  } catch {
    throw new Refused(`${MANIFEST} is not valid JSON`);
  }
  if (!isObj(m) || !isObj(m.files)) throw new Refused(`${MANIFEST} has no files map`);
  return m;
}

function splitEntries(files) {
  const good = [];
  const bad = [];
  for (const rel of Object.keys(files).sort()) (isManifestRel(rel) && HASH.test(files[rel]) ? good : bad).push(rel);
  return { good, bad };
}

function walkDest(home, rel, out = []) {
  for (const name of readdirSync(join(home, rel)).sort()) {
    const child = `${rel}/${name}`;
    const st = lst(join(home, child));
    if (st && st.isDirectory()) walkDest(home, child, out);
    else if (st) out.push(child);
  }
  return out;
}

// ---- install ----

function planInstall(src, home) {
  const source = readSource(src);
  checkHome(home);
  for (const rel of [MANIFEST, REGISTRY, STAGE, SNAPSHOTS, "mods/sara", ...LAYOUTS]) {
    checkPath(home, rel, rel === STAGE || rel === SNAPSHOTS || rel === "mods/sara" ? "dir" : "file");
  }
  const manifest = readManifest(home);
  const reasons = [];
  let oldFiles = {};
  if (manifest) {
    const old = splitEntries(manifest.files);
    for (const rel of old.bad) reasons.push(`manifest entry ${q(rel)} is not a Sara file`);
    if (reasons.length) throw new Refused(reasons.join("\n"));
    oldFiles = manifest.files;
  } else {
    const foreign = LAYOUTS.filter((rel) => lst(join(home, rel)));
    if (lst(join(home, "mods/sara"))) foreign.push(...walkDest(home, "mods/sara").filter((rel) => !ignoredPath(rel)));
    if (foreign.length) {
      throw new Refused(`Sara's paths hold files without an install manifest (not ours): ${foreign.map(q).join(", ")}`);
    }
  }

  const newFiles = {};
  for (const [rel, buf] of source.files) newFiles[rel] = sha256(buf);
  const writes = [];
  const unchanged = [];
  const removes = [];
  for (const rel of [...new Set([...Object.keys(oldFiles), ...Object.keys(newFiles)])].sort()) {
    const cur = hashAt(home, rel);
    const was = oldFiles[rel];
    const next = newFiles[rel];
    if (next === undefined) {
      // A Sara file the new version no longer ships.
      if (cur === null) continue;
      if (cur === was) removes.push(rel);
      else reasons.push(`${q(rel)} changed since install; not removing it`);
    } else if (cur === null) {
      writes.push(rel);
    } else if (was === undefined) {
      reasons.push(`${q(rel)} exists but is not in the install manifest`);
    } else if (cur === next) {
      unchanged.push(rel);
    } else if (cur === was) {
      writes.push(rel);
    } else {
      reasons.push(`${q(rel)} changed since install; not overwriting it`);
    }
  }
  if (reasons.length) throw new Refused(reasons.join("\n"));

  const seed = checkPath(home, REGISTRY, "file") ? null : REGISTRY;
  const snapshots = source.snapshots.filter((s) => !checkPath(home, s.rel, "file"));
  // Interim manifest: every path this run may touch, at the hash it has now or will have, so a rerun after a crash
  // finds each file at either its old or its new hash.
  const interim = {};
  for (const rel of [...new Set([...Object.keys(oldFiles), ...Object.keys(newFiles)])]) interim[rel] = oldFiles[rel] ?? newFiles[rel];
  return { source, writes, unchanged, removes, seed, snapshots, newFiles, interim };
}

function doInstall(src, home, dryRun, log) {
  const p = planInstall(src, home);
  for (const rel of p.writes) log(`  write ${rel}`);
  for (const rel of p.removes) log(`  remove ${rel}`);
  if (p.seed) log(`  seed ${p.seed}`);
  for (const s of p.snapshots) log(`  snapshot ${s.rel}`);
  log(`  manifest ${MANIFEST} (${Object.keys(p.newFiles).length} files)`);
  const counts = `wrote ${p.writes.length}, unchanged ${p.unchanged.length}, removed ${p.removes.length}, seeded ${p.seed ? 1 : 0}, snapshots ${p.snapshots.length}`;
  if (dryRun) {
    log(`dry run, nothing written; planned: ${counts.replace("wrote", "write").replace("removed", "remove").replace("seeded", "seed")}`);
    return 0;
  }
  let at = MANIFEST;
  try {
    ensureDir(home, "sara");
    writeAt(home, MANIFEST, Buffer.from(`${JSON.stringify({ version: p.source.version, state: "installing", files: p.interim }, null, 2)}\n`));
    for (const rel of p.writes) {
      at = rel;
      writeAt(home, rel, p.source.files.get(rel));
    }
    for (const rel of p.removes) {
      at = rel;
      removeAt(home, rel);
    }
    at = "mods/sara";
    pruneEmpty(home, "mods/sara", true);
    if (p.seed) {
      at = REGISTRY;
      writeAt(home, REGISTRY, p.source.seed, true);
    }
    for (const s of p.snapshots) {
      at = s.rel;
      writeAt(home, s.rel, s.buf, true);
    }
    at = MANIFEST;
    writeAt(home, MANIFEST, Buffer.from(`${JSON.stringify({ version: p.source.version, files: p.newFiles }, null, 2)}\n`));
  } catch (e) {
    throw new Failed(`install stopped at ${q(at)} (${e.code || e.name}); ${MANIFEST} lists what this run may have written; rerun to finish`);
  } finally {
    clearStage(home);
  }
  log(`done: ${counts}`);
  return 0;
}

// ---- uninstall ----

function doUninstall(home, purge, dryRun, log) {
  checkHome(home);
  const manifest = readManifest(home);
  if (!manifest) throw new Refused(`no ${MANIFEST}: nothing of Sara's to remove`);
  const { good, bad } = splitEntries(manifest.files);
  const refused = bad.map((rel) => ({ rel, why: "not a Sara file" }));
  const removes = [];
  const kept = [];
  let missing = 0;
  for (const rel of good) {
    let cur;
    try {
      cur = hashAt(home, rel);
    } catch (e) {
      // A file-system error on one entry (ENAMETOOLONG, EACCES, ...) refuses that entry, not the whole uninstall. Only
      // the code is reported: the error's message repeats the raw path.
      const ours = e instanceof Refused || e instanceof Failed;
      if (!ours && !e.code) throw e;
      refused.push({ rel, why: ours ? e.message : e.code });
      continue;
    }
    if (cur === null) {
      missing++;
      continue;
    }
    if (cur !== manifest.files[rel]) {
      kept.push(rel);
      continue;
    }
    removes.push(rel);
  }
  // Purging deletes the manifest too: never while it is the only record of files left behind.
  const left = kept.length + refused.length;
  const purgeNow = purge && left === 0;
  if (purgeNow) checkPath(home, "sara", "dir");
  for (const rel of removes) log(`  remove ${rel}`);
  for (const rel of kept) log(`  keep ${rel} (changed since install)`);
  for (const r of refused) log(`  refuse ${q(r.rel)}: ${r.why}`);
  if (purgeNow) log(`  purge sara/`);
  else if (purge) log(`  purge skipped: ${left} files stay listed in ${MANIFEST}`);
  const counts = `removed ${removes.length}, kept ${kept.length}, refused ${refused.length}, missing ${missing}${purgeNow ? ", purged sara/" : ""}`;
  const code = refused.length || (purge && !purgeNow) ? 1 : 0;
  if (dryRun) {
    log(`dry run, nothing written; planned: ${counts}`);
    return code;
  }
  let at = "";
  try {
    for (const rel of removes) {
      at = rel;
      removeAt(home, rel);
    }
    at = "mods/sara";
    try {
      pruneEmpty(home, "mods/sara", false);
    } catch (e) {
      // A linked mods/sara: its entries were refused and reported above; never prune through it.
      if (!(e instanceof Refused)) throw e;
    }
    at = MANIFEST;
    const rest = {};
    for (const rel of [...kept, ...refused.map((r) => r.rel)].sort()) rest[rel] = manifest.files[rel];
    if (left) {
      writeAt(home, MANIFEST, Buffer.from(`${JSON.stringify({ version: manifest.version ?? null, files: rest }, null, 2)}\n`));
    } else removeAt(home, MANIFEST);
    clearStage(home);
    if (purgeNow && checkPath(home, "sara", "dir")) {
      at = "sara";
      rmSync(join(home, "sara"), { recursive: true });
    }
  } catch (e) {
    throw new Failed(`uninstall stopped at ${q(at)} (${e.code || e.name}); rerun to finish`);
  }
  log(`done: ${counts}`);
  if (refused.length) log(`error: ${refused.length} manifest entries refused; they stay listed in ${MANIFEST}`);
  return code;
}

// ---- CLI ----

function parseArgs(argv) {
  const o = { home: null, uninstall: false, purge: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--home") {
      if (i + 1 >= argv.length || !argv[i + 1] || argv[i + 1].startsWith("--")) throw new Failed("--home needs a folder");
      o.home = argv[++i];
    } else if (a.startsWith("--home=") && a.length > 7) o.home = a.slice(7);
    else if (a === "--uninstall") o.uninstall = true;
    else if (a === "--purge") o.purge = true;
    else if (a === "--dry-run") o.dryRun = true;
    else throw new Failed(`unknown argument ${q(a)}`);
  }
  if (o.purge && !o.uninstall) throw new Failed("--purge works only with --uninstall");
  return o;
}

// Returns the exit code. `source` is the repo root holding mods/sara and layouts/.
export function run(argv, { source, env = process.env, log = console.log } = {}) {
  try {
    const o = parseArgs(argv);
    const given = o.home ?? (env.HERDR_APP_HOME || join(env.HOME || homedir(), ".config", "herdr-app"));
    let home;
    try {
      home = realpathSync(resolve(given));
    } catch {
      throw new Failed(`app home not found: ${given}`);
    }
    if (!statSync(home).isDirectory()) throw new Failed(`app home is not a folder: ${home}`);
    log(`sara ${o.uninstall ? "uninstall" : "install"}${o.dryRun ? " (dry run)" : ""}: home ${home}`);
    return o.uninstall ? doUninstall(home, o.purge, o.dryRun, log) : doInstall(resolve(source), home, o.dryRun, log);
  } catch (e) {
    if (e instanceof Refused) {
      for (const line of e.message.split("\n")) log(`refused: ${line}`);
      log("nothing written");
      return 2;
    }
    if (e instanceof Failed) {
      log(`error: ${e.message}`);
      if (/argument|--home|--purge/.test(e.message)) log(USAGE);
      return 1;
    }
    // Unexpected: name the error, never echo data it may carry.
    log(`error: ${e.code ? e.message : e.name}`);
    return 1;
  }
}

const self = fileURLToPath(import.meta.url);
let invoked = false;
try {
  invoked = !!process.argv[1] && realpathSync(process.argv[1]) === self;
} catch {
  invoked = false;
}
if (invoked) process.exitCode = run(process.argv.slice(2), { source: resolve(dirname(self), "..") });
