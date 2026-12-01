// The send gate (design §8, D5/D7 revised, risk class 2): Sara types into a Claude session only when it is the
// session Sara bound, it still carries that binding's labels, its WFC session is the one the dialog showed, and it
// is not waiting on a prompt. Every send is `hc send <address> <one line>` as an argument array, never `--force`.
import { labelsMatch } from "../core/binding.js";
import { sanitizeLine } from "../core/brief.js";

export const SEND_CAP = 8000;
// "t5", or "<machine>/t5" for a terminal on another machine; nothing an argument parser could take for an option.
export const ADDRESS = /^(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)?t\d+$/;
// Statuses only an agent reports (OSC 7501); a plain shell reports none, so a line sent there would run as a command.
const AGENT_STATUS = new Set(["idle", "working", "done", "blocked"]);
// A send never lands in a prompt or dialog: typed keys there could approve something, and `blocked` is a prompt
// `hc send` refuses. The WFC waiting kinds are unmeasured, so this is an allow-list that fails closed: no wait, or
// Asked (a finished turn ending in "?", at the normal prompt; design §6: answers go only to finished sessions).
const waitsOnOwner = (waiting) => waiting != null && waiting !== "asked";

const refuse = (reason) => ({ ok: false, reason });

// After /exit the tab's login shell stays (tab.new runs `zsh -lic '"$@"; exec "$0" -li'`, O-2) and keeps Sara's labels,
// so a line sent there would run as a shell command. Claude must be the terminal's foreground process. With a live WFC
// record that means the record's own pid and nothing else: A's dialog must never type into Claude B, whose name is
// also claude (A suspended with ctrl-Z, B started in the same tab). Only without a record does the name count; Claude's
// own foreground name is unmeasured (O-3), so anything else is refused.
function claudeInForeground(fg, wfcNow) {
  if (!fg || typeof fg !== "object") return false;
  if (wfcNow) return Number.isInteger(fg.pid) && fg.pid > 0 && fg.pid === wfcNow.pid;
  const name = typeof fg.name === "string" ? fg.name.replace(/^-/, "").split("/").pop() : "";
  return name === "claude";
}

// The labels Sara set when it bound the terminal: the one rule the Sessions view also uses (core/binding.js).
// Re-exported for launch.js.
export { labelsMatch };

// The core's own record of one terminal (`hc get <t> --json`), or null.
export async function readTerminal(host, address) {
  if (typeof address !== "string" || !ADDRESS.test(address)) return null;
  try {
    const r = await host.hc(["get", address, "--json"]);
    if (!r || r.code !== 0) return null;
    const rec = JSON.parse(r.stdout);
    return rec && typeof rec === "object" && !Array.isArray(rec) ? rec : null;
  } catch {
    // An unreadable record is treated as no record: every caller then refuses or reports "unknown".
    return null;
  }
}

// Pure: decides on what the dialog saw (`wfcAtOpen`) and what Sara sees now. sendToSession runs it, then re-reads
// the terminal from the core immediately before typing.
export function sendGate({ session, binding, wfcAtOpen = null, wfcNow = null } = {}) {
  if (!binding || binding.status !== "active") return refuse("not bound: link the session first");
  if (!session || !session.address || session.address !== binding.address) return refuse("the bound terminal is not live");
  if (!labelsMatch(session.labels, binding)) return refuse("terminal labels no longer match the binding (sara.binding): not sent");
  if ((wfcAtOpen || wfcNow || session.wfc) && (!wfcAtOpen?.sessionId || wfcAtOpen.sessionId !== wfcNow?.sessionId)) return refuse("the Claude session changed since this dialog opened");
  if (waitsOnOwner(session.waiting) || session.herdrStatus === "blocked" || wfcNow?.state === "waiting") return refuse("the session is waiting on the owner: open the terminal instead");
  if (!wfcNow && !AGENT_STATUS.has(session.herdrStatus)) return refuse("no sign that Claude still runs in this terminal");
  return { ok: true };
}

// The one place Sara types into a terminal. Throws on input it will not send; resolves with hc's result.
export async function sendLine(host, address, text) {
  if (host.checking()) throw new Error("herdr-app check: nothing is sent");
  if (typeof address !== "string" || !ADDRESS.test(address)) throw new Error(`invalid terminal address: ${JSON.stringify(address)}`);
  if (typeof text !== "string") throw new Error("send text must be a string");
  const line = sanitizeLine(text);
  if (line.trim() === "") throw new Error("refusing to send empty text");
  if (line.length > SEND_CAP) throw new Error(`text over ${SEND_CAP} characters: write a brief instead`);
  if (line.startsWith("-")) throw new Error("text starting with a dash could be read as an hc option: not sent");
  return host.hc(["send", address, line]);
}

// Gate → fresh core record → send. → {ok: true} | {ok: false, reason}; a refused send is reported, never retried.
export async function sendToSession(host, { session, binding, wfcAtOpen = null, wfcNow = null, text }) {
  if (host.checking()) return refuse("herdr-app check: nothing is sent");
  const gate = sendGate({ session, binding, wfcAtOpen, wfcNow });
  if (!gate.ok) return gate;
  // The session was built at render time; the address may have been relabelled or reused since.
  const fresh = await readTerminal(host, binding.address);
  if (!fresh || fresh.state !== "live") return refuse("the bound terminal is gone");
  if (!labelsMatch(fresh.labels, binding)) return refuse("terminal labels no longer match the binding (sara.binding): not sent");
  if (fresh.status === "blocked") return refuse("the session is waiting on the owner: open the terminal instead");
  if (!wfcNow && !AGENT_STATUS.has(fresh.status)) return refuse("no sign that Claude still runs in this terminal");
  if (!claudeInForeground(fresh.foreground, wfcNow)) return refuse("Claude is not the terminal's foreground process: not sent");
  let r;
  try {
    r = await sendLine(host, binding.address, text);
  } catch (e) {
    return refuse(e && e.message ? e.message : "not sent");
  }
  if (!r || r.code !== 0) return refuse(`hc send refused (exit ${r?.code}): open the terminal`);
  return { ok: true };
}
