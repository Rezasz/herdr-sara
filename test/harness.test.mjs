import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { makeNodeHost } from "./helpers/host.mjs";
import { makeRepo, tempDir } from "./helpers/git-fixture.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("host: exec runs git with an argument array", async () => {
  const host = makeNodeHost();
  const r = await host.exec("git", ["--version"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /^git version /);
});

test("host: writeTextFile creates, updates and rejects a stale expected", async () => {
  const host = makeNodeHost();
  const p = join(host.appHome(), "f.txt");
  await host.writeTextFile(p, "a", null);
  await host.writeTextFile(p, "b", "a");
  await assert.rejects(host.writeTextFile(p, "c", "a"), /stale/);
  await assert.rejects(host.writeTextFile(p, "d", null), /exists/);
  assert.equal(await host.readTextFile(p), "b");
  assert.equal(await host.readTextFile(join(host.appHome(), "missing.txt")), null);
});

test("host: two writers holding the same expected, exactly one wins", async () => {
  const host = makeNodeHost();
  const p = join(host.appHome(), "g.txt");
  await host.writeTextFile(p, "base", null);
  const results = await Promise.allSettled([host.writeTextFile(p, "one", "base"), host.writeTextFile(p, "two", "base")]);
  assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
});

test("host: reads and writes reject past exactly 1 MiB, as measured in Herdr at O-1", async () => {
  const host = makeNodeHost();
  const MiB = 1024 * 1024;
  const ok = join(host.appHome(), "ok.txt");
  await host.writeTextFile(ok, "x".repeat(MiB), null);
  assert.equal((await host.readTextFile(ok)).length, MiB, "exactly 1 MiB is written and read back");
  await assert.rejects(host.writeTextFile(join(host.appHome(), "big.txt"), "x".repeat(MiB + 1), null), /exceeds 1 MiB/);
  const made = join(host.appHome(), "made.txt");
  writeFileSync(made, "x".repeat(MiB + MiB / 2));
  await assert.rejects(host.readTextFile(made), /1 MiB/);
});

test("host: hc is refused unless a fake is given", async () => {
  await assert.rejects(makeNodeHost().hc(["ls"]), /not available in tests/);
  const fake = makeNodeHost({ hc: async (args) => ({ code: 0, stdout: args.join(" "), stderr: "" }) });
  assert.equal((await fake.hc(["ls", "--json"])).stdout, "ls --json");
});

test("host: exec refuses pbcopy and pbpaste, so no test can reach the owner's clipboard", async () => {
  // The owner's clipboard may hold a secret. Fakes that only touch a marker go first on PATH, and are checked to resolve
  // before any exec, so even a host that failed to refuse would run them, never the real tools. Never call exec here
  // with an absolute path to a real clipboard tool.
  const bin = tempDir("sara-fakeclip-");
  const mark = join(bin, "ran");
  for (const name of ["pbcopy", "pbpaste"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> '${mark}'\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    for (const name of ["pbcopy", "pbpaste"]) {
      const w = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
      assert.equal(w.stdout.trim(), join(bin, name), `${name} resolves to the fake before any exec`);
    }
    const host = makeNodeHost();
    const refused = /clipboard is off limits in tests/;
    await assert.rejects(host.exec("pbcopy", []), refused);
    await assert.rejects(host.exec("pbpaste", []), refused);
    await assert.rejects(host.exec(join(bin, "pbcopy"), []), refused);
    await assert.rejects(host.exec("sh", ["-c", 'printf %s "$1" | pbcopy', "_", "x"]), refused);
    await assert.rejects(host.exec("sh", ["-c", 'printf %s "$1" | LANG=en_US.UTF-8 pbcopy', "_", "x"]), refused);
    await assert.rejects(host.exec("env", ["pbpaste"]), refused);
    assert.equal(existsSync(mark), false, "no clipboard tool ran");
    assert.equal((await host.exec("sh", ["-c", "printf ok"])).stdout, "ok", "other commands still run");
  } finally {
    process.env.PATH = oldPath;
  }
});

test("host: exec refuses to launch an app, so no test can show anything on the owner's screen (SA-32)", async () => {
  // Open in editor runs `open -a`. As for the clipboard, fakes that only touch a marker go first on PATH, so even a host
  // that failed to refuse would run them, never the real tools; /usr/bin/open by its own path is given an app and a
  // file that don't exist, so it could only exit 1.
  const bin = tempDir("sara-fakeopen-");
  const mark = join(bin, "ran");
  const names = ["open", "xdg-open", "osascript"];
  for (const name of names) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho ${name} >> '${mark}'\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  try {
    for (const name of names) {
      const w = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
      assert.equal(w.stdout.trim(), join(bin, name), `${name} resolves to the fake before any exec`);
    }
    const host = makeNodeHost();
    const refused = /launching apps is off limits in tests/;
    const nowhere = ["-a", "/nonexistent/Sara-test-no-such.app", "/nonexistent/sara-test-file"];
    for (const [cmd, args] of [
      ["open", nowhere],
      ["xdg-open", ["/nonexistent/sara-test-file"]],
      ["osascript", ["-e", "return 1"]],
      [join(bin, "open"), nowhere],
      ["/usr/bin/open", nowhere],
      ["sh", ["-c", `open ${nowhere.join(" ")}`]],
      ["/bin/sh", ["-c", `/usr/bin/open ${nowhere.join(" ")}`]],
      ["env", ["open", ...nowhere]],
      ["bash", ["-c", "osascript -e 'return 1'"]],
    ]) await assert.rejects(host.exec(cmd, args), refused, `${cmd} ${args.join(" ")}`);
    assert.equal(existsSync(mark), false, "no launcher ran");
    assert.equal((await host.exec("sh", ["-c", "printf opened"])).stdout, "opened", "a shell that launches nothing still runs");
  } finally {
    process.env.PATH = oldPath;
  }
});

test("host: herdr and visible default to an empty app and accept fakes", () => {
  const plain = makeNodeHost();
  assert.deepEqual(plain.herdr(), { terminals: [], agents: [], panes: [], spaces: [], machines: [] });
  assert.equal(plain.visible(), true);
  const snap = { terminals: [{ id: "t9" }], agents: [], panes: [], spaces: [], machines: [{ name: null, layout: "ready" }] };
  const fake = makeNodeHost({ herdr: () => snap, visible: false });
  assert.equal(fake.herdr().terminals[0].id, "t9");
  assert.equal(fake.visible(), false);
});

test("host: setShared is recorded and passed to a fake, like Herdr's setShared(key, value)", () => {
  const plain = makeNodeHost();
  assert.equal(typeof plain.setShared, "function", "the Host has setShared");
  assert.equal(plain.setShared("sara.rev", 3), null);
  assert.deepEqual(plain.calls.setShared, [{ key: "sara.rev", value: 3 }]);
  const seen = [];
  const fake = makeNodeHost({ setShared: (k, v) => (seen.push([k, v]), null) });
  fake.setShared("sara.sel", { view: "git" });
  assert.deepEqual(seen, [["sara.sel", { view: "git" }]]);
});

test("git fixture: makeRepo builds commits with trailers, branches and a worktree", () => {
  const base = tempDir();
  const repo = makeRepo(join(base, "repo one"), {
    commits: [{ message: "feat: two\n\nTask: SA-1", files: { "src/ä b.txt": "x\n" } }],
    branches: ["sa-2"],
    worktrees: [{ path: join(base, "wt"), branch: "sa-3", files: { "HANDOFF.md": "---\nupdated: 2026-12-01 06:00 +04\n---\n" } }],
  });
  assert.match(repo.head(), /^[0-9a-f]{40}$/);
  assert.match(repo.git(["log", "-1", "--format=%(trailers:key=Task,valueonly)"]), /SA-1/);
  assert.match(repo.git(["worktree", "list", "--porcelain"]), /branch refs\/heads\/sa-3/);
});

test("run-plants: kills a planted defect and reports a survivor", () => {
  const base = tempDir();
  const repo = makeRepo(join(base, "toy"), {
    files: {
      "lib.mjs": "export const add = (a, b) => a + b;\n",
      "test/lib.test.mjs":
        'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../lib.mjs";\n' +
        'test("adds two numbers", () => { assert.equal(add(2, 3), 5); });\n',
      "test/plants/toy.plants.mjs":
        "export default [\n" +
        '  { id: "minus", file: "lib.mjs", find: "a + b", replace: "a - b", test: "test/lib.test.mjs", name: "adds two numbers" },\n' +
        '  { id: "noop", file: "lib.mjs", find: "(a, b)", replace: "(a,b)", test: "test/lib.test.mjs", name: "adds two numbers" },\n' +
        "];\n",
      "scripts/run-plants.mjs": readFileSync(join(ROOT, "scripts/run-plants.mjs"), "utf8"),
    },
  });
  const r = spawnSync(
    process.execPath,
    [join(repo.dir, "scripts/run-plants.mjs"), "test/plants/toy.plants.mjs", `--worktree-root=${join(base, "plants")}`],
    { encoding: "utf8" },
  );
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout, /\| minus \|.*\| KILLED \|/);
  assert.match(r.stdout, /\| noop \|.*\| SURVIVED \|/);
  assert.match(r.stdout, /plants: 1\/2 killed/);
  assert.doesNotMatch(repo.git(["worktree", "list"]), /sara-plants-/);
});

test("run-plants: no argument runs every plant file; none is a failure", () => {
  const base = tempDir();
  const runner = readFileSync(join(ROOT, "scripts/run-plants.mjs"), "utf8");
  const repo = makeRepo(join(base, "toy"), {
    files: {
      "lib.mjs": "export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n",
      "test/lib.test.mjs":
        'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add, mul } from "../lib.mjs";\n' +
        'test("adds two numbers", () => { assert.equal(add(2, 3), 5); });\n' +
        'test("multiplies two numbers", () => { assert.equal(mul(2, 3), 6); });\n',
      "test/plants/a.plants.mjs":
        'export default [{ id: "minus", file: "lib.mjs", find: "a + b", replace: "a - b", test: "test/lib.test.mjs", name: "adds two numbers" }];\n',
      "test/plants/b.plants.mjs":
        'export default [{ id: "plus", file: "lib.mjs", find: "a * b", replace: "a + b", test: "test/lib.test.mjs", name: "multiplies two numbers" }];\n',
      "scripts/run-plants.mjs": runner,
    },
  });
  const all = spawnSync(process.execPath, [join(repo.dir, "scripts/run-plants.mjs"), `--worktree-root=${join(base, "plants")}`], {
    encoding: "utf8",
  });
  assert.equal(all.status, 0, all.stdout + all.stderr);
  assert.match(all.stdout, /\| a \| minus \|.*\| KILLED \|/);
  assert.match(all.stdout, /\| b \| plus \|.*\| KILLED \|/);
  assert.match(all.stdout, /plants: 2\/2 killed/);

  const bare = makeRepo(join(base, "bare"), { files: { "scripts/run-plants.mjs": runner } });
  const none = spawnSync(process.execPath, [join(bare.dir, "scripts/run-plants.mjs"), `--worktree-root=${join(base, "plants")}`], {
    encoding: "utf8",
  });
  assert.equal(none.status, 1, none.stdout + none.stderr);
  assert.match(none.stderr, /no plant files/);
  assert.doesNotMatch(bare.git(["worktree", "list"]), /sara-plants-/);
});

test("run-plants: an absolute plant path outside the repo is used as it is", () => {
  const base = tempDir();
  const repo = makeRepo(join(base, "toy"), {
    files: {
      "lib.mjs": "export const add = (a, b) => a + b;\n",
      "test/lib.test.mjs":
        'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../lib.mjs";\n' +
        'test("adds two numbers", () => { assert.equal(add(2, 3), 5); });\n',
      "scripts/run-plants.mjs": readFileSync(join(ROOT, "scripts/run-plants.mjs"), "utf8"),
    },
  });
  // a reviewer's plant list lives in a scratch folder, not in the commit
  const outside = join(base, "scratch", "review.plants.mjs");
  mkdirSync(dirname(outside), { recursive: true });
  writeFileSync(
    outside,
    'export default [{ id: "minus", file: "lib.mjs", find: "a + b", replace: "a - b", test: "test/lib.test.mjs", name: "adds two numbers" }];\n',
  );
  const r = spawnSync(process.execPath, [join(repo.dir, "scripts/run-plants.mjs"), outside, `--worktree-root=${join(base, "plants")}`], {
    encoding: "utf8",
  });
  assert.match(r.stdout, /\| review \| minus \|.*\| KILLED \|/, r.stdout + r.stderr);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(repo.git(["worktree", "list"]), /sara-plants-/);
});

test("secret-scan: flags a secret-shaped line without printing it", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "a.md"), "fine line\nAPI_KEY=abcdef0123456789abcdef\n");
  const r = spawnSync(process.execPath, [join(ROOT, "scripts/secret-scan.mjs"), dir], { encoding: "utf8", cwd: dir });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /a\.md:2 secret assignment/);
  assert.doesNotMatch(r.stdout + r.stderr, /abcdef0123456789/);
});
