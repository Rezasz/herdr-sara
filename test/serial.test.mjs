import { test } from "node:test";
import assert from "node:assert/strict";
import { createSerial } from "../mods/sara/adapters/serial.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}
const turn = () => new Promise((r) => setImmediate(r));

test("serial: an idle queue starts fn at once, inside the call", async () => {
  const serial = createSerial({ now: () => 0 });
  let ran = false;
  const p = serial(() => {
    ran = true;
    return 7;
  });
  assert.equal(ran, true, "fn ran before serial() returned");
  assert.equal(await p, 7);
});

test("serial: a busy queue runs one at a time, in order", async () => {
  const serial = createSerial({ now: () => 0 });
  const a = deferred();
  const order = [];
  const pa = serial(() => {
    order.push("a");
    return a.promise;
  });
  const pb = serial(() => {
    order.push("b");
    return "b";
  });
  await turn();
  assert.deepEqual(order, ["a"], "b waits for a");
  a.resolve("a");
  assert.equal(await pa, "a");
  assert.equal(await pb, "b");
  assert.deepEqual(order, ["a", "b"]);
  let ran = false;
  serial(() => {
    ran = true;
  });
  assert.equal(ran, true, "idle again: the next one starts at once");
});

test("serial: a failure is the caller's and does not stop the queue", async () => {
  const serial = createSerial({ now: () => 0 });
  const p1 = serial(() => {
    throw new Error("sync");
  });
  const p2 = serial(async () => {
    throw new Error("async");
  });
  const p3 = serial(() => "ok");
  await assert.rejects(p1, /sync/);
  await assert.rejects(p2, /async/);
  assert.equal(await p3, "ok");
});

test("serial: unstick abandons a run in flight past stuckMs, and its late settle starts nothing", async () => {
  let t = 1000;
  let stuck = 0;
  const serial = createSerial({ now: () => t, stuckMs: 60_000, onStuck: () => stuck++ });
  assert.equal(serial.unstick(), false, "nothing in flight");
  const hang = deferred();
  serial(() => hang.promise);
  const order = [];
  const pb = serial(() => {
    order.push("b");
    return "b";
  });
  t += 60_000;
  assert.equal(serial.unstick(), false, "exactly stuckMs is not over it");
  assert.deepEqual(order, []);
  t += 1;
  assert.equal(serial.unstick(), true);
  assert.equal(stuck, 1);
  assert.equal(await pb, "b", "the next one ran");

  const c = deferred();
  serial(() => {
    order.push("c");
    return c.promise;
  });
  const pd = serial(() => {
    order.push("d");
    return "d";
  });
  hang.resolve("late");
  await turn();
  assert.deepEqual(order, ["b", "c"], "the abandoned run settling late does not start d beside c");
  c.resolve();
  assert.equal(await pd, "d");
  assert.deepEqual(order, ["b", "c", "d"]);
});

test("serial: abandon gives up the run in flight at once, and its late settle starts nothing", async () => {
  const serial = createSerial({ now: () => 0 });
  assert.equal(typeof serial.abandon, "function", "the queue can abandon its run in flight");
  assert.equal(serial.abandon(), false, "nothing in flight");
  const hang = deferred();
  serial(() => hang.promise);
  const order = [];
  const pb = serial(() => {
    order.push("b");
    return "b";
  });
  assert.equal(serial.abandon(), true, "a run in flight for no time at all is abandoned");
  assert.equal(await pb, "b", "the next one ran at once");
  const c = deferred();
  serial(() => {
    order.push("c");
    return c.promise;
  });
  const pd = serial(() => {
    order.push("d");
    return "d";
  });
  hang.resolve("late");
  await turn();
  assert.deepEqual(order, ["b", "c"], "the abandoned run settling late does not start d beside c");
  c.resolve();
  assert.equal(await pd, "d");
});

// O-3 fix review B1: work that resumes after its run was given up must be able to tell, so it can stop before it
// writes anything.
test("serial: each run is handed its handle, marked lost once abandoned or unstuck", async () => {
  let now = 0;
  const serial = createSerial({ now: () => now, stuckMs: 10 });
  const runs = [];
  const hang = () => new Promise(() => {});
  serial((run) => {
    runs.push(run);
    return hang();
  });
  assert.equal(typeof runs[0], "object", "fn is handed its run");
  assert.equal(runs[0].lost, false, "a run starts not lost");
  serial((run) => {
    runs.push(run);
    return hang();
  });
  assert.equal(serial.abandon(), true);
  assert.equal(runs[0].lost, true, "abandon marks the run it gave up");
  assert.equal(runs[1].lost, false, "the next run starts not lost");
  now = 11;
  assert.equal(serial.unstick(), true);
  assert.equal(runs[1].lost, true, "unstick marks the run it gave up");
});

