// Models a Herdr behaviour measured at O-1 (docs/herdr-runtime-notes.md, "Host calls queued during init"): when a
// layout switch loads a copy, a host call started from a promise job that was queued while the copy's `init` ran
// (this includes the synchronous start of a task spawned there) never settles. A call made directly in `init`, after
// another host call settled, or in a timer callback settles. Copied from the observed failure (diagnostic 5: E2–E4,
// S2 and S5 never settled; E1, S1, S3, S4, T1–T4 and W1 settled), not from documentation.
//
// initDrops(host) → {host, init(fn), held}. `host` is a copy of `host` whose async calls are held forever when they
// start in the window after `fn` returned and before the jobs it queued have drained; `init(fn)` runs `fn` as a copy's
// init and resolves once that window has closed; `held` names every call that was held. A call that is let through
// settles on a later macrotask, so what follows it runs outside the window, as in Herdr.
const ASYNC = ["exec", "hc", "readTextFile", "writeTextFile", "watchFolder"];

export function initDrops(host) {
  let inWindow = false;
  const held = [];
  const wrapped = { ...host };
  for (const name of ASYNC) {
    if (typeof host[name] !== "function") continue;
    wrapped[name] = (...args) => {
      if (inWindow) {
        held.push(name);
        const never = new Promise(() => {});
        never.cancel = () => {};
        return never;
      }
      const inner = host[name](...args);
      const later = new Promise((resolve, reject) => {
        Promise.resolve(inner).then(
          (v) => setImmediate(() => resolve(v)),
          (e) => setImmediate(() => reject(e)),
        );
      });
      if (inner && typeof inner.cancel === "function") later.cancel = (...a) => inner.cancel(...a);
      return later;
    };
  }
  return {
    host: wrapped,
    held,
    async init(fn) {
      fn();
      inWindow = true;
      await new Promise((r) => setImmediate(r));
      inWindow = false;
    },
  };
}

// A cx the way Herdr hands one to `init` (measured at O-1): `cx.spawn` runs the task's first part at once, inside the
// caller. `tasks` keeps each task's promise.
export function initCx() {
  const cx = {
    timers: [],
    tasks: [],
    notified: 0,
    timer: { every: (ms, fn) => cx.timers.push({ ms, fn }) },
    spawn: (fn) => {
      const p = Promise.resolve(fn(cx));
      cx.tasks.push(p);
      return p;
    },
    notify: () => cx.notified++,
  };
  return cx;
}

// Waits until every promise has settled, or `ms` at most. → true when they all settled in time.
export async function within(ms, ...promises) {
  let timer;
  const bound = new Promise((r) => {
    timer = setTimeout(() => r(false), ms);
  });
  const ok = await Promise.race([Promise.allSettled(promises).then(() => true), bound]);
  clearTimeout(timer);
  return ok;
}
