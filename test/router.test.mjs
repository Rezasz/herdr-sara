// main.js imports "herdr", "gpui-kit" and "gpui-base", which exist only inside Herdr. A resolve/load hook gives
// them inert stand-ins so Node can import the router and exercise its pure dispatch helpers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The stand-ins export exactly the names the mod's own sources import, so a new import needs no edit here.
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

registerHooks({
  resolve(spec, ctx, next) {
    return spec in STUBS ? { url: `stub:${spec}`, shortCircuit: true } : next(spec, ctx);
  },
  load(url, ctx, next) {
    if (!url.startsWith("stub:")) return next(url, ctx);
    const names = [...STUBS[url.slice(5)]];
    const body = names
      .map((n) => {
        if (n === "View") return "export class View {}";
        // herdr's functions report plain host state (not in check mode, no props); the GPUI builders chain.
        if (url === "stub:herdr") {
          if (n === "notify") return "export const notify = (x) => (globalThis.__notes.push(x), null);";
          return `export const ${n} = () => undefined;`;
        }
        return `export const ${n} = (...a) => globalThis.__stub(${JSON.stringify(n)}, a);`;
      })
      .join("\n");
    return { format: "module", source: body, shortCircuit: true };
  },
});

// Every call returns a chainable node that remembers its arguments, so a test can read the text it was given.
function node(args = []) {
  const target = () => {};
  return new Proxy(target, {
    get: (_t, k) => (k === "__args" ? args : typeof k === "symbol" ? undefined : (...a) => (args.push(...a), node(args))),
    apply: (_t, _this, a) => node(a),
  });
}
const calls = [];
globalThis.__notes = [];
globalThis.__stub = (name, a) => (calls.push([name, a]), node(a));

const texts = (v, out = []) => {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => texts(x, out));
  else if (typeof v === "function" && v.__args) texts(v.__args, out);
  return out;
};

const { initRole, pumpCommands } = await import("../mods/sara/main.js");

const cx = { notify() { this.n = (this.n ?? 0) + 1; } };

test("router: a throwing init is caught outside check mode and the view reports it", () => {
  const view = { role: "git", s: {} };
  const mod = { init() { throw new Error("boom"); } };
  // Asserted, so an init error that escapes fails this test on its own assertion rather than as a crash.
  assert.doesNotThrow(() => initRole(mod, view, {}, cx, false), "an init error stays in its block outside check mode");
  assert.equal(view.error, "git failed: boom");
});

test("router: a throwing init still propagates under checking()", () => {
  const mod = { init() { throw new Error("boom"); } };
  assert.throws(() => initRole(mod, { role: "git", s: {} }, {}, cx, true), /boom/);
});

test("router: a healthy init runs once and leaves no error", () => {
  const view = { role: "git", s: {} };
  let n = 0;
  initRole({ init: () => n++ }, view, {}, cx, false);
  assert.equal(n, 1);
  assert.equal(view.error, undefined);
});

test("router: a throwing command does not end the nextCommand() loop", async () => {
  const names = ["bad", "good", "good2"];
  const seen = [];
  const next = async () => {
    if (!names.length) throw new Error("stop");
    return names.shift();
  };
  const mod = { command(_v, name) { seen.push(name); if (name === "bad") throw new Error("nope"); } };
  const c = { n: 0, notify() { this.n++; } };
  await assert.rejects(pumpCommands(mod, { role: "git", s: {} }, next, c, () => false), /stop/);
  assert.deepEqual(seen, ["bad", "good", "good2"]);
  assert.equal(c.n, 3);
});

test("router: a failing command posts an error toast and the loop keeps listening", async () => {
  globalThis.__notes = [];
  const names = ["bad", "good", "bad2"];
  const seen = [];
  const next = async () => {
    if (!names.length) throw new Error("stop");
    return names.shift();
  };
  const mod = { command(_v, name) { seen.push(name); if (name.startsWith("bad")) throw new Error(`nope ${name}`); } };
  await assert.rejects(pumpCommands(mod, { role: "git", s: {} }, next, cx, () => false), /stop/);
  assert.deepEqual(seen, ["bad", "good", "bad2"], "the pump kept listening after a failure");
  assert.equal(globalThis.__notes.length, 2, "one toast per failed command, none for the good one");
  assert.deepEqual(globalThis.__notes.map((n) => [n.level, n.title, n.body]), [
    ["error", "git: bad failed", "nope bad"],
    ["error", "git: bad2 failed", "nope bad2"],
  ]);
});

test("router: a command error propagates under checking(), with no toast", async () => {
  globalThis.__notes = [];
  const mod = { command() { throw new Error("nope"); } };
  // `next` ends the loop after one command, so a swallowed error fails the assertion instead of hanging.
  let n = 0;
  const next = async () => {
    if (n++) throw new Error("loop continued");
    return "x";
  };
  await assert.rejects(pumpCommands(mod, { role: "git", s: {} }, next, cx, () => true), /nope/);
  assert.deepEqual(globalThis.__notes, [], "check mode posts nothing");
});

test("router: render shows '<role> failed: <message>' for a block whose init threw", async () => {
  const Sara = (await import("../mods/sara/main.js")).default;
  const s = new Sara();
  const view = { role: "git", s: {} };
  s.view = view;
  s.module = { init() { throw new Error("boom"); }, render() { throw new Error("render must not run"); } };
  initRole(s.module, view, {}, cx, false);
  assert.ok(texts(s.render(cx)).includes("git failed: boom"), JSON.stringify(texts(s.render(cx))));
});
