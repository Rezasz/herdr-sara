import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeNodeHost } from "./helpers/host.mjs";
import {
  SCHEMA_VERSION,
  emptyRegistry,
  emptyOverlay,
  migrate,
  validateRegistry,
  addBinding,
  detachBinding,
  recordDecision,
  recordHandoff,
  addDefer,
  pushActivity,
} from "../mods/sara/core/store-schema.js";
import { createStore } from "../mods/sara/adapters/store.js";
import { ensureDir } from "../mods/sara/adapters/fsutil.js";

const binding = (id, extra = {}) => ({
  id,
  projectId: "p",
  taskId: null,
  machine: "local",
  address: `t-${id}`,
  labels: [],
  checkout: "/x",
  role: "project",
  firstSeenMs: 1,
  lastSeenMs: 1,
  status: "active",
  ...extra,
});

function twoStores() {
  const host = makeNodeHost();
  const root = join(host.appHome(), "sara");
  return { host, root, a: createStore(host, { root }), b: createStore(host, { root }) };
}

test("store: migrate keeps unknown", async () => {
  const input = { revision: 3, bindings: [{ id: "b1" }], future: { deep: [1, 2, { x: true }] }, prefs: { pins: { r: "/c" } } };
  const frozen = JSON.stringify(input);
  const ov = migrate(input);
  assert.equal(ov.schema, SCHEMA_VERSION);
  assert.equal(ov.revision, 3);
  assert.deepEqual(ov.future, { deep: [1, 2, { x: true }] });
  assert.deepEqual(ov.bindings, [{ id: "b1" }]);
  assert.deepEqual(ov.prefs, { pins: { r: "/c" } });
  for (const k of ["dependencies", "constraints", "decisions", "handoffs", "milestones", "activity", "defers"]) {
    assert.deepEqual(ov[k], [], k);
  }
  assert.deepEqual(ov.planned, {});
  assert.equal(JSON.stringify(input), frozen, "migrate must not mutate its input");
  assert.notEqual(ov.bindings, input.bindings, "migrate returns a copy");
  assert.deepEqual(migrate(ov), ov, "a v1 object migrates to itself");
  assert.throws(() => migrate({ schema: 99 }), /newer/);
  assert.throws(() => migrate(null), /object/);

  // The unknown field survives a trip through the store.
  const { host, root, a } = twoStores();
  await a.update("p", (o) => ({ ...addBinding(o, binding("b1")), future: { keep: "me" } }));
  await a.update("p", (o) => addBinding(o, binding("b2")));
  const disk = JSON.parse(readFileSync(join(root, "projects", "p.json"), "utf8"));
  assert.deepEqual(disk.future, { keep: "me" });
  assert.equal(disk.bindings.length, 2);
  assert.equal(host.calls.write.length, 2);
});

test("store: empty shapes and registry validation", () => {
  assert.deepEqual(emptyRegistry(), { schema: 1, projects: [] });
  const ov = emptyOverlay("heron-count");
  assert.equal(ov.schema, 1);
  assert.equal(ov.revision, 0);
  assert.equal(ov.projectId, "heron-count");
  assert.notEqual(emptyOverlay("x").bindings, emptyOverlay("x").bindings, "fresh arrays each call");

  const good = {
    schema: 1,
    projects: [
      {
        id: "sara",
        name: "Sara",
        tz: { name: "UTC+04:00", offsetMin: 240 },
        workspaceFolder: null,
        repos: [{ id: "sara", root: "~/x", machine: "local", label: "Sara" }],
        sources: { handoff: true, snapshot: null },
        sensitive: [".env*"],
      },
    ],
  };
  assert.deepEqual(validateRegistry(good), { ok: true, errors: [] });
  const bad = JSON.parse(JSON.stringify(good));
  bad.projects[0].tz.offsetMin = "240";
  bad.projects[0].repos[0].root = 5;
  bad.projects.push({ ...good.projects[0] });
  const r = validateRegistry(bad);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => /offsetMin/.test(e)), r.errors.join("|"));
  assert.ok(r.errors.some((e) => /root/.test(e)), r.errors.join("|"));
  assert.ok(r.errors.some((e) => /duplicate/.test(e)), r.errors.join("|"));
  assert.equal(validateRegistry(null).ok, false);
  assert.equal(validateRegistry({ schema: 2, projects: [] }).ok, false);
  assert.equal(validateRegistry({ schema: 1 }).ok, false);
  const slash = JSON.parse(JSON.stringify(good));
  for (const id of ["a/b", "../x", ".hidden"]) {
    slash.projects[0].id = id;
    const sr = validateRegistry(slash);
    assert.equal(sr.ok, false, id);
    assert.ok(sr.errors.some((e) => /id/.test(e)), sr.errors.join("|"));
  }
});

test("store: mutators are pure and idempotent by id", () => {
  const base = emptyOverlay("p");
  const frozen = JSON.stringify(base);

  const one = addBinding(base, binding("b1"));
  assert.equal(JSON.stringify(base), frozen, "input untouched");
  assert.equal(one.bindings.length, 1);
  const again = addBinding(one, binding("b1", { lastSeenMs: 9 }));
  assert.equal(again.bindings.length, 1, "same id replaces");
  assert.equal(again.bindings[0].lastSeenMs, 9);

  const det = detachBinding(again, "b1", 77);
  assert.equal(det.bindings[0].status, "detached");
  assert.equal(det.bindings[0].lastSeenMs, 77);
  assert.equal(again.bindings[0].status, "active", "input untouched");
  assert.deepEqual(detachBinding(again, "nope", 77), again, "unknown id changes nothing");

  const d = recordDecision(base, { id: "d1", text: "x" });
  assert.deepEqual(d.decisions, [{ id: "d1", text: "x" }]);
  assert.equal(recordDecision(d, { id: "d1", text: "y" }).decisions[0].text, "y");
  assert.equal(recordDecision(d, { id: "d2", text: "z" }).decisions.length, 2);

  const h = recordHandoff(base, { id: "h1", ms: 5 });
  assert.deepEqual(h.handoffs, [{ id: "h1", ms: 5 }]);

  const df = addDefer(base, { sessionId: "s1", since: 10, reason: "later", ms: 20 });
  assert.deepEqual(df.defers, [{ sessionId: "s1", since: 10, reason: "later", ms: 20 }]);
  const df2 = addDefer(df, { sessionId: "s1", since: 10, reason: "much later", ms: 30 });
  assert.equal(df2.defers.length, 1, "same session and since: replaced");
  assert.equal(df2.defers[0].reason, "much later");
  const df3 = addDefer(df2, { sessionId: "s1", since: 99, reason: "again", ms: 40 });
  assert.deepEqual(df3.defers.map((d) => d.since), [10, 99], "a new since for the same session is a separate entry");
  assert.deepEqual(df3.defers[1], { sessionId: "s1", since: 99, reason: "again", ms: 40 }, "stored fields stay as SA-5 matches them");
  const o1 = addDefer(base, { itemKey: "need-1", since: 5, reason: "r", ms: 6 });
  const o2 = addDefer(o1, { itemKey: "need-2", since: 5, reason: "r", ms: 6 });
  assert.equal(o2.defers.length, 2, "owner-item defers with different itemKeys both stay");
  assert.equal(o2.defers[0].itemKey, "need-1");
  assert.equal(addDefer(o2, { itemKey: "need-1", since: 5, reason: "new", ms: 7 }).defers.length, 2, "same itemKey replaces");
  assert.equal(addDefer(o2, { itemKey: "need-1", since: 5, reason: "x", ms: 7 }).defers[0].reason, "x");
});

test("store: activity ring caps at 500", async () => {
  let ov = emptyOverlay("p");
  for (let i = 0; i < 520; i++) ov = pushActivity(ov, { ms: i });
  assert.equal(ov.activity.length, 500);
  assert.equal(ov.activity[0].ms, 20, "oldest dropped");
  assert.equal(ov.activity.at(-1).ms, 519);
  assert.equal(pushActivity(emptyOverlay("p"), { ms: 1 }, 2).activity.length, 1);
  let small = emptyOverlay("p");
  for (let i = 0; i < 5; i++) small = pushActivity(small, { ms: i }, 3);
  assert.deepEqual(small.activity.map((e) => e.ms), [2, 3, 4]);

  // Through the store, in one write.
  const { a } = twoStores();
  const saved = await a.update("p", (o) => {
    let x = o;
    for (let i = 0; i < 501; i++) x = pushActivity(x, { ms: i });
    return x;
  });
  assert.equal(saved.activity.length, 500);
  assert.equal((await a.loadOverlay("p")).activity[0].ms, 1);
});

test("store: two queued updates both land", async () => {
  const { host, root, a } = twoStores();
  const order = [];
  const [r1, r2] = await Promise.all([
    a.update("p", (o) => {
      order.push("first");
      return addBinding(o, binding("b1"));
    }),
    a.update("p", (o) => {
      order.push("second");
      return addBinding(o, binding("b2"));
    }),
  ]);
  assert.deepEqual(order, ["first", "second"]);
  assert.equal(r1.revision, 1);
  assert.equal(r2.revision, 2);
  const disk = await a.loadOverlay("p");
  assert.deepEqual(disk.bindings.map((b) => b.id), ["b1", "b2"]);
  assert.equal(disk.revision, 2);
  assert.equal(host.calls.write.length, 2, "queued, so no retry write was needed");
  assert.ok(existsSync(join(root, "projects", "p.json")));

  // A rejected update does not poison the queue; its mutator error comes back and nothing is written.
  await assert.rejects(a.update("p", () => { throw new Error("boom"); }), /boom/);
  await a.update("p", (o) => addBinding(o, binding("b3")));
  assert.equal((await a.loadOverlay("p")).bindings.length, 3);
  assert.equal(host.calls.write.length, 3);

  // The registry has its own queue.
  await Promise.all([
    a.updateRegistry((r) => ({ ...r, projects: [...r.projects, { id: "one" }] })),
    a.updateRegistry((r) => ({ ...r, projects: [...r.projects, { id: "two" }] })),
  ]);
  assert.deepEqual((await a.loadRegistry()).projects.map((p) => p.id), ["one", "two"]);
});

test("store: stale write retries once", async () => {
  const { a, b } = twoStores();
  await a.update("p", (o) => addBinding(o, binding("b0")));
  let calls = 0;
  const saved = await a.update("p", async (o) => {
    calls++;
    // A second writer lands between our read and our write, once.
    if (calls === 1) await b.update("p", (o2) => addBinding(o2, binding("other")));
    return addBinding(o, binding("mine"));
  });
  assert.equal(calls, 2, "the mutator is re-applied to the reloaded file");
  assert.deepEqual(saved.bindings.map((x) => x.id), ["b0", "other", "mine"]);
  assert.deepEqual((await a.loadOverlay("p")).bindings.map((x) => x.id), ["b0", "other", "mine"]);
  assert.equal((await a.loadOverlay("p")).revision, 3);
});

test("store: second stale rejects with preview", async () => {
  const { a, b, root } = twoStores();
  await a.update("p", (o) => addBinding(o, binding("b0")));
  let calls = 0;
  await assert.rejects(
    a.update("p", async (o) => {
      calls++;
      // A long differing field, so the per-line clip is exercised.
      await b.update("p", (o2) => addBinding(o2, binding(`other-${calls}`, { checkout: "/" + "y".repeat(400) })));
      return addBinding(o, binding("mine", { checkout: "/" + "z".repeat(400) }));
    }),
    (e) => {
      assert.equal(e.conflict, true);
      assert.ok(Array.isArray(e.preview), "preview is a list of lines");
      assert.ok(e.preview.length >= 1 && e.preview.length <= 3, `preview has 1..3 lines, got ${e.preview.length}`);
      assert.match(e.preview[0], /^line \d+: file has .*other-2.*\| yours .*mine/, "first line names what the file has and what we tried");
      // clip's real maximum: two 100-char cuts plus an ellipsis each, plus "line 99999: file has " and " | yours ".
      const max = 2 * 101 + "line 99999: file has ".length + " | yours ".length;
      assert.ok(e.preview.every((l) => typeof l === "string" && l.length <= max), e.preview.map((l) => l.length).join(","));
      assert.ok(e.preview.some((l) => l.length > 200), "both long sides are shown, clipped");
      return true;
    },
  );
  assert.equal(calls, 2, "one retry, no more");
  const disk = JSON.parse(readFileSync(join(root, "projects", "p.json"), "utf8"));
  assert.deepEqual(disk.bindings.map((x) => x.id), ["b0", "other-1", "other-2"], "the other writer's data stays");
});

test("store: a write failure that is not staleness is not retried or reported as a conflict", async () => {
  const host = makeNodeHost();
  const root = join(host.appHome(), "sara");
  let writes = 0;
  const failing = {
    ...host,
    writeTextFile: (...args) => {
      writes++;
      return Promise.reject(new Error("disk on fire"));
    },
  };
  const s = createStore(failing, { root });
  await assert.rejects(s.update("p", (o) => addBinding(o, binding("b1"))), (e) => e.message === "disk on fire" && !e.conflict);
  assert.equal(writes, 1);
});

test("store: a write that lands but whose promise rejects is not applied twice", async () => {
  const host = makeNodeHost();
  const root = join(host.appHome(), "sara");
  let applied = 0;
  const flaky = {
    ...host,
    writeTextFile: async (...args) => {
      await host.writeTextFile(...args);
      throw new Error("host timeout");
    },
  };
  const s = createStore(flaky, { root });
  const saved = await s.update("p", (o) => {
    applied++;
    return pushActivity(o, { ms: 1 });
  });
  assert.equal(applied, 1, "the mutator ran once");
  assert.equal(saved.revision, 1);
  const disk = await createStore(host, { root }).loadOverlay("p");
  assert.equal(disk.activity.length, 1);
  assert.equal(disk.revision, 1);
});

test("store: creates its folders", async () => {
  const host = makeNodeHost(); // a fresh appHome: no sara/ yet
  assert.equal(existsSync(join(host.appHome(), "sara")), false);
  const s = createStore(host); // default root = appHome + "/sara"
  const ov = await s.update("heron-count", (o) => addBinding(o, binding("b1")));
  assert.equal(ov.revision, 1);
  assert.ok(existsSync(join(host.appHome(), "sara", "projects", "heron-count.json")));
  await s.update("heron-count", (o) => addBinding(o, binding("b2")));
  const mkdirs = () => host.calls.exec.filter((c) => c.cmd === "mkdir").length;
  assert.equal(mkdirs(), 1, "the folder is made once, before the first write there");

  const reg = await s.updateRegistry((r) => ({ ...r, projects: [{ id: "sara" }] }));
  assert.equal(reg.schema, 1);
  assert.ok(existsSync(join(host.appHome(), "sara", "registry.json")));
  assert.equal(mkdirs(), 2);

  // Reads of a missing project give an empty overlay and write nothing.
  const fresh = await s.loadOverlay("never-written");
  assert.deepEqual(fresh, emptyOverlay("never-written"));
  assert.equal(existsSync(join(host.appHome(), "sara", "projects", "never-written.json")), false);
  assert.deepEqual(await createStore(makeNodeHost()).loadRegistry(), emptyRegistry());
});

test("store: ids that could leave the projects folder are refused", async () => {
  const { a } = twoStores();
  for (const id of ["../x", "a/b", "", ".hidden", "a\\b"]) {
    await assert.rejects(a.loadOverlay(id), /project id/, JSON.stringify(id));
    await assert.rejects(a.update(id, (o) => o), /project id/, JSON.stringify(id));
  }
});

test("store: corrupt json is reported, never overwritten", async () => {
  const { host, root, a } = twoStores();
  await a.update("p", (o) => o);
  const p = join(root, "projects", "p.json");
  const { writeFileSync } = await import("node:fs");
  writeFileSync(p, "{ not json");
  await assert.rejects(a.update("p", (o) => addBinding(o, binding("b1"))), /p\.json/);
  assert.equal(readFileSync(p, "utf8"), "{ not json");
  assert.equal(host.calls.write.length, 1);
});

test("fsutil: ensureDir makes nested folders and rejects on a non-zero exit", async () => {
  const host = makeNodeHost();
  const dir = join(host.appHome(), "a", "b", "c");
  await ensureDir(host, dir);
  assert.ok(existsSync(dir));
  await ensureDir(host, dir); // already there: fine
  await assert.rejects(ensureDir(host, "/dev/null/nope"), /mkdir/);
});
