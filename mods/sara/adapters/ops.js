// Operations a dialog runs after the owner pressed Confirm (plan: Shared contracts → Overlays): `link` from the
// `confirm` overlay, `copy` from Prepare handoff (SA-24). One place maps an op's `type` to the adapter that does it, so a
// dialog never calls an adapter on its own. Never throws: a refused or failed op answers {ok: false, reason}.
import { BRIEF_CAP } from "../core/brief.js";
import { linkSession } from "./launch.js";
import { getWorkspace } from "./workspace.js";

const COPY_MS = 10_000;

const errText = (e) => (e && typeof e.message === "string" && e.message ? e.message : "error");
const errName = (e) => (e && typeof e.name === "string" && e.name ? e.name : "Error");

const OPS = {
  // {type: "link", address, projectId, taskId|null, checkout}: labels the terminal, stores the binding, then re-reads
  // that project so the Dock, the Board and the Inspector see it at once.
  async link(host, op) {
    const binding = await linkSession(host, { address: op.address, projectId: op.projectId, taskId: op.taskId ?? null, checkout: op.checkout });
    getWorkspace(host).refresh(op.projectId); // never rejects; not awaited, the dialog does not wait for the re-read
    return { ok: true, type: "link", binding };
  },

  // {type: "copy", text}: Copy brief (design §8; risk class 2). The text reaches pbcopy as the shell's "$1", an argument
  // of its own, never part of the command string, so the shell never reads anything in it. LANG is set for pbcopy alone:
  // Herdr's exec may name no locale, and pbcopy may then misread non-ASCII text such as Persian (Q2). On this Mac only
  // (no `on`), and at most a brief's length. A reason never repeats the text, nor an error's words, which could.
  async copy(host, op) {
    const text = op.text;
    if (host.checking()) return { ok: false, type: "copy", reason: "herdr-app check: nothing is copied" };
    if (typeof text !== "string" || text === "") return { ok: false, type: "copy", reason: "nothing to copy" };
    if (text.length > BRIEF_CAP) return { ok: false, type: "copy", reason: `over ${BRIEF_CAP} characters: nothing was copied` };
    if (text.includes("\u0000")) return { ok: false, type: "copy", reason: "the text holds a NUL character: nothing was copied" };
    let r;
    try {
      r = await host.exec("sh", ["-c", 'printf %s "$1" | LANG=en_US.UTF-8 pbcopy', "_", text], { timeout: COPY_MS });
    } catch (e) {
      return { ok: false, type: "copy", reason: `pbcopy did not run (${errName(e)}): nothing was copied` };
    }
    if (!r || r.code !== 0) return { ok: false, type: "copy", reason: `pbcopy failed (exit ${r?.code}): nothing was copied` };
    return { ok: true, type: "copy", length: text.length };
  },
};

export async function performOp(host, op) {
  const run = op && typeof op === "object" && typeof op.type === "string" && Object.hasOwn(OPS, op.type) ? OPS[op.type] : null;
  if (!run) return { ok: false, reason: `unsupported operation: ${JSON.stringify(op?.type ?? null)}` };
  try {
    return await run(host, op);
  } catch (e) {
    return { ok: false, type: op.type, reason: errText(e) };
  }
}
