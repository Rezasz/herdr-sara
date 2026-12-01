// One-at-a-time runner for async work that makes host calls (the workspace's loads and ticks, the WFC reads).
//
// Idle: `fn` starts at once, inside the caller. Busy: it starts when the run in flight settles. Why not the usual
// `tail = tail.then(fn)`: after a layout switch, Herdr drops the result of a host call started from a promise job that
// was queued while a copy's `init` ran, so a first load deferred that way never settles and everything queued behind
// it waits for good (docs/herdr-runtime-notes.md, O-1 diagnostic 5). Calls made directly, in a timer callback, or after
// another host call settled are not affected, and a queued `fn` starts in the settle of the run before it.
//
// `unstick()`: a run in flight for longer than `stuckMs` is abandoned (what it settles with later is ignored) and the
// next one starts, so a host call that never settles stops the queue for at most that long. The caller of an
// abandoned run is never answered. → true when it abandoned one.
//
// `abandon()`: the same for a run in flight of any age, for a caller that knows better than the clock that it is lost
// (the workspace's first-load check). → true when it abandoned one.
//
// `fn` is handed its run, `{since, lost}`. Both give-ups set `lost` before the next run starts: an abandoned run whose
// host call settles after all goes on running, so it checks `lost` after each await and stops before it writes.
export function createSerial({ now, stuckMs = 60_000, onStuck = () => {} }) {
  const waiting = []; // {fn, resolve, reject}
  let running = null; // {since, lost}

  function next() {
    const job = waiting.shift();
    if (!job) {
      running = null;
      return;
    }
    const run = { since: now(), lost: false };
    running = run;
    let p;
    try {
      p = Promise.resolve(job.fn(run));
    } catch (e) {
      p = Promise.reject(e);
    }
    // The queue moves on before this caller hears back, so a caller that resumes finds it idle when it is.
    const done = () => {
      if (running === run) next();
    };
    p.then(
      (v) => {
        done();
        job.resolve(v);
      },
      (e) => {
        done();
        job.reject(e);
      },
    );
  }

  function serial(fn) {
    return new Promise((resolve, reject) => {
      waiting.push({ fn, resolve, reject });
      if (!running) next();
    });
  }

  serial.unstick = () => {
    if (!running || now() - running.since <= stuckMs) return false;
    running.lost = true;
    onStuck();
    next();
    return true;
  };

  serial.abandon = () => {
    if (!running) return false;
    running.lost = true;
    next();
    return true;
  };

  return serial;
}
