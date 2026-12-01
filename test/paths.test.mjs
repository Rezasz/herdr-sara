import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SENSITIVE,
  MAX_PATH_BYTES,
  excludePathspecs,
  isSensitive,
  utf8Bytes,
  validateGlobs,
  validateRef,
  validateRelPath,
} from "../mods/sara/core/paths.js";

test("paths: relative path rules", () => {
  const ok = ["README.md", "a b/ü ñ.txt", "日本語/ファイル.txt", "-leading-dash.txt", "x/.envrc.example", "a/b/c.d", "quote's \"x\".txt", "back\\slash.txt"];
  for (const p of ok) assert.deepEqual(validateRelPath(p), { ok: true, reason: null }, p);
  const bad = [
    ["", "empty"],
    [null, "type"],
    [42, "type"],
    ["/etc/passwd", "absolute"],
    ["..", "dotdot"],
    ["../x", "dotdot"],
    ["a/../../x", "dotdot"],
    ["a/..", "dotdot"],
    ["a\u0000b", "control"],
    ["a\nb", "control"],
    ["tab\there", "control"],
    ["del\u007f", "control"],
    ["c1\u0085", "control"],
    ["./a", "not-canonical"],
    ["a//b", "not-canonical"],
    ["a/", "not-canonical"],
    ["a/./b", "not-canonical"],
    [".git/config", "git-dir"],
    ["sub/.GIT/HEAD", "git-dir"],
  ];
  for (const [p, reason] of bad) assert.deepEqual(validateRelPath(p), { ok: false, reason }, JSON.stringify(p));
});

test("paths: 4,096-byte limit counts UTF-8 bytes", () => {
  assert.equal(MAX_PATH_BYTES, 4096);
  assert.equal(utf8Bytes("aé日🎉"), 1 + 2 + 3 + 4);
  assert.equal(validateRelPath("a".repeat(4096)).ok, true);
  assert.deepEqual(validateRelPath("a".repeat(4097)), { ok: false, reason: "too-long" });
  // 1,366 three-byte characters are 4,098 bytes but only 1,366 UTF-16 units
  assert.deepEqual(validateRelPath("日".repeat(1366)), { ok: false, reason: "too-long" });
});

test("paths: ref rules", () => {
  const ok = ["HEAD", "main", "feat/sa-20", "origin/main", "refs/heads/main", "v1.2.3", "a440eaae998b5723ab73906e6d3ea65db5453d60", "release+1", "user@feature"];
  for (const r of ok) assert.deepEqual(validateRef(r), { ok: true, reason: null }, r);
  const bad = [
    ["", "empty"],
    [undefined, "type"],
    ["--output=x", "dash"],
    ["-evil", "dash"],
    ["HEAD~1", "chars"],
    ["main^", "chars"],
    ["a:b", "chars"],
    ["a b", "chars"],
    ["a\nb", "chars"],
    ["ü", "chars"],
    ["@{-1}", "chars"],
    ["a..b", "form"],
    ["a//b", "form"],
    ["/main", "form"],
    ["main/", "form"],
    ["main.", "form"],
    ["main.lock", "form"],
    ["feat/.hidden", "form"],
    ["@", "form"],
    ["a".repeat(1025), "too-long"],
  ];
  for (const [r, reason] of bad) assert.deepEqual(validateRef(r), { ok: false, reason }, JSON.stringify(r));
});

test("paths: sensitive defaults always apply", () => {
  assert.deepEqual([...DEFAULT_SENSITIVE], [".env*", "*.pem", "*.key", "**/secrets/**", "**/*blob.env", "**/credentials*"]);
  const yes = [
    ".env",
    ".env.local",
    "config/.env.production",
    ".ENV",
    "deep/a/.Env.test",
    "certs/server.pem",
    "id.key",
    "a/b/SERVER.KEY",
    "app/secrets/token.txt",
    "secrets/x",
    "deploy/prod-blob.env",
    "blob.env",
    "credentials.json",
    "a/b/credentials",
    "a/Credentials.yml",
    ".env.d/inner.txt",
    "credentials/inner.txt",
  ];
  for (const p of yes) assert.equal(isSensitive(p), true, p);
  const no = ["README.md", "env.md", "src/environment.ts", "keys.md", "a/secret.txt", "blob.env.md", "my-credential.txt", "x.pem.txt"];
  for (const p of no) assert.equal(isSensitive(p), false, p);
  // passing an empty list (or junk) never turns the defaults off
  assert.equal(isSensitive(".env", []), true);
  assert.equal(isSensitive(".env", null), true);
});

test("paths: project globs add to the defaults", () => {
  assert.equal(isSensitive("private/notes.md"), false);
  assert.equal(isSensitive("private/notes.md", ["private/**"]), true);
  assert.equal(isSensitive("a/private/notes.md", ["private/**"]), false, "a glob with a slash is anchored at the root");
  assert.equal(isSensitive("a/b/dump.sql", ["*.sql"]), true, "a glob without a slash matches at any depth");
  assert.equal(isSensitive("x/tokens/t1", ["tokens"]), true, "a matching folder covers its contents");
  assert.equal(isSensitive("a/b.txt", ["a?b.txt"]), false, "? never matches a slash");
  assert.equal(isSensitive("k1.txt", ["k[0-9].txt"]), true);
  assert.equal(isSensitive("kx.txt", ["k[0-9].txt"]), false);
  assert.equal(isSensitive("anything", ["[z-a]"]), true, "a glob that does not compile fails closed");
});

test("paths: globs validated before use", () => {
  assert.deepEqual(validateGlobs(undefined), { ok: true, reason: null, globs: [...DEFAULT_SENSITIVE] });
  assert.deepEqual(validateGlobs(["private/**"]).globs, [...DEFAULT_SENSITIVE, "private/**"]);
  assert.deepEqual(validateGlobs("private/**"), { ok: false, reason: "bad-glob", globs: [...DEFAULT_SENSITIVE] });
  for (const g of [42, "", "a\nb", "[z-a]", "x".repeat(4097), "[[:digit:]].txt", "k[", "a\\"]) assert.equal(validateGlobs([g]).ok, false, JSON.stringify(g));
});

test("paths: sensitive globs become exclude pathspecs", () => {
  const specs = excludePathspecs([]);
  assert.ok(specs.includes(":(exclude,glob,icase)**/.env*"));
  assert.ok(specs.includes(":(exclude,glob,icase)**/.env*/**"));
  assert.ok(specs.includes(":(exclude,glob,icase)**/*.pem"));
  assert.ok(specs.includes(":(exclude,glob,icase)**/secrets/**"));
  assert.ok(specs.includes(":(exclude,glob,icase)**/credentials*"));
  const withProject = excludePathspecs(["private/**", "/top.txt"]);
  assert.ok(withProject.includes(":(exclude,glob,icase)private/**"));
  assert.ok(withProject.includes(":(exclude,glob,icase)top.txt"));
  assert.equal(new Set(withProject).size, withProject.length, "no duplicates");
  for (const s of withProject) assert.ok(s.startsWith(":(exclude,glob,icase)"), s);
});
