// Live probe for the store's guards (SA-4). `herdr-app check` never awaits async init, so the orchestrator
// installs this mod throwaway, opens it, reads `<appHome>/sara/.probe/store-guard.json` and removes the mod.
// A probe can't import from mods/sara/, so it talks to herdr directly. Never run by an implementer.
import { View, div } from "gpui-kit";
import { appHome, checking, closeOverlay, exec, props, readTextFile, writeTextFile } from "herdr";

// true: step 1's last write expects "b" (the current text) instead of the stale "a", so it resolves and step 1
// must report ok: false. The orchestrator flips it once to watch the probe fail, then flips it back.
const PROBE_SWAP = false;

const BIG = 1.5 * 1024 * 1024;

async function steps(dir, stamp) {
  const out = [];
  const record = (name, ok, detail) => out.push({ name, ok, detail });
  const settle = (p) => p.then(() => "resolved", (e) => `rejected ${e?.name ?? "?"}`);

  // 1. compare-and-swap: create, update with the right expectation, reject with a stale one.
  try {
    const f = `${dir}/cas-${stamp}.txt`;
    const first = await settle(writeTextFile(f, "a", null));
    const second = await settle(writeTextFile(f, "b", "a"));
    const third = await settle(writeTextFile(f, "c", PROBE_SWAP ? "b" : "a"));
    const text = await readTextFile(f);
    record(
      "stale write rejects",
      first === "resolved" && second === "resolved" && third.startsWith("rejected") && text === "b",
      `create ${first}; a->b ${second}; stale c ${third}; file "${text}"`,
    );
  } catch (e) {
    record("stale write rejects", false, `threw ${e?.name}`);
  }

  // 2. two writers holding the same expected text at once: exactly one wins.
  try {
    const f = `${dir}/race-${stamp}.txt`;
    await writeTextFile(f, "base", null);
    const res = await Promise.allSettled([writeTextFile(f, "one", "base"), writeTextFile(f, "two", "base")]);
    const won = res.filter((r) => r.status === "fulfilled").length;
    record("two writers, one wins", won === 1, `${won} of 2 resolved; file "${await readTextFile(f)}"`);
  } catch (e) {
    record("two writers, one wins", false, `threw ${e?.name}`);
  }

  // 3. measurement: does writeTextFile create a missing parent folder?
  try {
    await writeTextFile(`${dir}/missing-${stamp}/f.txt`, "x", null);
    record("write into a missing folder", true, "created");
  } catch (e) {
    record("write into a missing folder", true, e?.name ?? "rejected");
  }

  // 4. measurement: the size caps. O-1 found writeTextFile rejects 1.5 MiB, so the write cap is probed at 1 MiB and
  // 1 MiB + 1, and the read cap on a 1.5 MiB file made outside writeTextFile (dd).
  try {
    const why = (e) => `rejected ${e?.name}: ${String(e?.message ?? "").slice(0, 120)}`;
    const write = (n) => writeTextFile(`${dir}/cap-${n}-${stamp}.txt`, "x".repeat(n), null).then(() => "resolved", why);
    const w1 = await write(1024 * 1024);
    const w2 = await write(1024 * 1024 + 1);
    const f = `${dir}/dd-${stamp}.txt`;
    const dd = await exec("dd", ["if=/dev/zero", `of=${f}`, "bs=1024", `count=${BIG / 1024}`]);
    let read;
    if (dd.code !== 0) read = `dd exit ${dd.code}`;
    else {
      try {
        const back = await readTextFile(f);
        read = back === null ? "null" : back.length < BIG ? `truncated ${back.length}` : "full";
      } catch (e) {
        read = why(e);
      }
    }
    record("size caps", true, `write 1 MiB ${w1}; write 1 MiB + 1 ${w2}; read 1.5 MiB ${read}`);
  } catch (e) {
    record("size caps", true, `threw ${e?.name}`);
  }
  return out;
}

async function probe() {
  const dir = `${appHome()}/sara/.probe`;
  const resultPath = `${dir}/store-guard.json`;
  let list;
  try {
    const mk = await exec("mkdir", ["-p", dir]);
    list = mk.code === 0 ? await steps(dir, Date.now()) : [{ name: "mkdir", ok: false, detail: `exit ${mk.code}` }];
  } catch (e) {
    list = [{ name: "probe", ok: false, detail: `threw ${e?.name}` }];
  }
  const result = { ok: list.every((s) => s.ok), swap: PROBE_SWAP, steps: list };
  try {
    await writeTextFile(resultPath, JSON.stringify(result, null, 2) + "\n", await readTextFile(resultPath));
  } catch {
    // Nothing more to try: the orchestrator sees a missing or stale result file.
  }
  const overlay = props()?.overlay;
  if (overlay) closeOverlay(overlay);
}

export default class StoreGuardProbe extends View {
  init(_props, cx) {
    if (checking()) return;
    cx.spawn(async () => {
      await probe();
    });
  }

  render() {
    return div().child("store-guard probe");
  }
}
