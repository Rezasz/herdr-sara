// SA-32: "Open in editor" lists the editors installed on this Mac and opens the file in the one picked. The catalogue
// and the parsing are pure (core/editors.js); the adapter is driven with a host whose exec is a fake that records what
// it was given, so no test runs `ls` on the owner's folders or launches an app.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EDITOR_APPS, LISTER, OPENER, appFolders, editorCandidates, installedEditors, openCommand } from "../mods/sara/core/editors.js";
import { findEditors, openInApp } from "../mods/sara/adapters/editors.js";

const HOME = "/Users/owner";

test("editors: every bundle is looked for in Applications, the owner's own, JetBrains Toolbox's and Apple's", () => {
  const all = editorCandidates(HOME);
  for (const p of [
    "/Applications/Visual Studio Code.app",
    "/Applications/Cursor.app",
    "/Users/owner/Applications/WebStorm.app",
    "/Users/owner/Applications/JetBrains Toolbox/PyCharm CE.app",
    "/System/Applications/TextEdit.app",
  ]) assert.ok(all.includes(p), p);
  assert.equal(all.length, 4 * EDITOR_APPS.length);
  assert.equal(new Set(all).size, all.length, "no path twice");
  assert.ok(all.every((p) => p.startsWith("/") && p.endsWith(".app") && !p.includes("//")), "absolute bundle paths");
  assert.deepEqual(appFolders("/Users/owner/"), appFolders(HOME), "a trailing slash on home changes nothing");
});

test("editors: the ones ls printed, in the catalogue's order, each once from its first folder", () => {
  const listed = [
    "/System/Applications/TextEdit.app",
    "/Users/owner/Applications/Visual Studio Code.app", // also in /Applications: that one is listed
    "/Applications/PyCharm CE.app",
    "/Applications/Visual Studio Code.app",
    "/Applications/Cursor.app",
    "/Applications/Terminal.app", // printed, but not an editor of the catalogue
    "",
  ].join("\n");
  assert.deepEqual(installedEditors(listed, HOME), [
    { name: "Visual Studio Code", app: "/Applications/Visual Studio Code.app" },
    { name: "Cursor", app: "/Applications/Cursor.app" },
    { name: "PyCharm CE", app: "/Applications/PyCharm CE.app" },
    { name: "TextEdit", app: "/System/Applications/TextEdit.app" },
  ]);
  for (const nothing of ["", null, undefined, "ls: /Applications/Zed.app: No such file or directory"]) assert.deepEqual(installedEditors(nothing, HOME), []);
});

test("editors: a file opens with `open -a <app> <file>`", () => {
  assert.deepEqual(openCommand({ name: "Cursor", app: "/Applications/Cursor.app" }, "/r/src/a.js"), {
    cmd: "/usr/bin/open", args: ["-a", "/Applications/Cursor.app", "/r/src/a.js"],
  });
  assert.equal(OPENER, "/usr/bin/open");
  assert.equal(LISTER, "/bin/ls");
});

// A host whose exec answers from `answer(cmd, args)` and records each call.
function fakeHost(answer) {
  const calls = [];
  return {
    calls,
    home: () => HOME,
    exec(cmd, args, opts) {
      calls.push({ cmd, args: [...args], opts });
      return answer(cmd, args);
    },
  };
}

test("editors: findEditors looks once with ls, and its exit 1 for the missing ones still counts", async () => {
  const host = fakeHost(() => Promise.resolve({ code: 1, stdout: "/Applications/Cursor.app\n/System/Applications/TextEdit.app\n", stderr: "ls: …: No such file or directory\n" }));
  const r = await findEditors(host);
  assert.deepEqual(r, { ok: true, editors: [{ name: "Cursor", app: "/Applications/Cursor.app" }, { name: "TextEdit", app: "/System/Applications/TextEdit.app" }] });
  assert.equal(host.calls.length, 1);
  assert.equal(host.calls[0].cmd, "/bin/ls");
  assert.deepEqual(host.calls[0].args, ["-1d", ...editorCandidates(HOME)]);
  assert.ok(host.calls[0].opts.timeout > 0, "bounded");

  const broken = fakeHost(() => Promise.reject(new Error("no ls")));
  assert.deepEqual(await findEditors(broken), { ok: false, editors: [] });
});

test("editors: openInApp hands the file to a listed editor, and to nothing else", async () => {
  const cursor = { name: "Cursor", app: "/Applications/Cursor.app" };
  const ok = fakeHost(() => Promise.resolve({ code: 0, stdout: "", stderr: "" }));
  assert.equal(await openInApp(ok, cursor, "/r/src/a.js"), true);
  assert.deepEqual(ok.calls.map((c) => [c.cmd, c.args]), [["/usr/bin/open", ["-a", "/Applications/Cursor.app", "/r/src/a.js"]]]);

  const refused = fakeHost(() => Promise.resolve({ code: 1, stdout: "", stderr: "LSOpenURLsWithRole() failed" }));
  assert.equal(await openInApp(refused, cursor, "/r/src/a.js"), false, "open's own exit says it failed");
  const thrown = fakeHost(() => Promise.reject(new Error("timeout")));
  assert.equal(await openInApp(thrown, cursor, "/r/src/a.js"), false);

  // Terminal would run a script it is handed; an app outside the catalogue or a path that is not absolute never runs
  const never = fakeHost(() => Promise.resolve({ code: 0 }));
  for (const [editor, file] of [
    [{ name: "Terminal", app: "/System/Applications/Utilities/Terminal.app" }, "/r/run.command"],
    [{ name: "Cursor", app: "/Applications/../Applications/Cursor.app" }, "/r/a.js"],
    [cursor, "src/a.js"],
    [cursor, "-n"],
    [null, "/r/a.js"],
  ]) assert.equal(await openInApp(never, editor, file), false, `${editor?.app} ${file}`);
  assert.equal(never.calls.length, 0, "no exec at all");
});
