// HANDOFF write-back (design §6.6, D5; risk class 2): an answer ticks exactly one Needs-you item. Its checkbox line
// becomes `- [x] … → ANSWERED YYYY-MM-DD HH:MM: <answer>` and every other byte of the file stays as it was. Pure: the
// adapter (adapters/answer.js) reads the file, passes its text here, and writes the result with a compare-and-swap
// against that same text. Nothing here reads a clock or a file.
import { sanitizeLine } from "./brief.js";
import { parseHandoff } from "./handoff.js";
import { formatTime } from "./time.js";

// The item is not, or no longer, the one Sara showed: reworded, answered, removed or doubled. The message names the
// place only: HANDOFF text never goes into an error (it can reach a toast or a log).
export class ItemChanged extends Error {
  constructor(where) {
    super(`the Needs-you item changed since Sara read it (${where}): nothing was written`);
    this.name = "ItemChanged";
  }
}

const OPEN_BOX = /^([-*]\s+)\[ \](.*)$/;

// → {text, diff: {line, before, after}} (line 1-based; before/after without the line end). `item` is a parsed NeedItem
// (core/handoff.js); it is found again by its key, and must still be open, unanswered, and word for word the same.
export function tickItem(handoffText, item, answer, ms, offsetMin) {
  if (typeof handoffText !== "string") throw new TypeError("tickItem needs the HANDOFF text");
  if (!item || typeof item.key !== "string" || typeof item.text !== "string") throw new TypeError("tickItem needs a Needs-you item");
  if (!Number.isFinite(ms) || !Number.isFinite(offsetMin)) throw new TypeError("tickItem needs ms and offsetMin");
  // one line: line breaks become spaces, controls go (core/brief.js)
  const said = sanitizeLine(answer).trim();
  if (said === "") throw new Error("an empty answer is not written");

  const file = item.source?.file ?? null;
  const parsed = parseHandoff(handoffText, { offsetMin, file }).needs;
  const same = parsed.filter((n) => n.key === item.key);
  if (same.length !== 1) throw new ItemChanged(item.source?.line ? `line ${item.source.line}` : "item gone");
  const need = same[0];
  const at = `line ${need.source.line}`;
  if (need.done || need.answer != null || need.date !== (item.date ?? null) || need.text !== item.text) throw new ItemChanged(at);

  const lines = handoffText.split("\n");
  const i = need.source.line - 1;
  const raw = lines[i] ?? "";
  const cr = raw.endsWith("\r") ? "\r" : "";
  const before = cr ? raw.slice(0, -1) : raw;
  const m = OPEN_BOX.exec(before);
  if (!m) throw new ItemChanged(at);
  const after = `${m[1]}[x]${m[2].replace(/[ \t]+$/, "")} → ANSWERED ${formatTime(ms, offsetMin, "YYYY-MM-DD HH:mm")}: ${said}`;
  lines[i] = after + cr;
  const text = lines.join("\n");

  // Checked, not assumed: one line differs, and read again the item is answered with its key and text unchanged while
  // every other item is as it was.
  const was = handoffText.split("\n");
  const now = text.split("\n");
  if (now.length !== was.length || now.some((l, k) => k !== i && l !== was[k])) throw new Error("the write-back would change another line: nothing was written");
  const reparsed = parseHandoff(text, { offsetMin, file }).needs;
  const ticked = reparsed.find((n) => n.source.line === need.source.line);
  if (!ticked || !ticked.done || ticked.key !== need.key || ticked.text !== need.text || ticked.answer !== said) {
    throw new Error("the write-back would not read back as this item's answer: nothing was written");
  }
  const rest = (list) => list.filter((n) => n.source.line !== need.source.line).map((n) => `${n.key}\0${n.done}\0${n.source.line}`).join("\n");
  if (reparsed.length !== parsed.length || rest(reparsed) !== rest(parsed)) throw new Error("the write-back would change another item: nothing was written");

  return { text, diff: { line: need.source.line, before, after } };
}
