// Briefs by file (design §8, D7 revised): written create-only under <appHome>/sara/briefs/<projectId>/, never
// overwritten, so each file is also the record of what was sent. The launch writes through writeBrief, which names the
// file itself; Prepare handoff (SA-24) through writeBriefAt, at exactly the path its confirmation showed. Long answers
// (SA-18) still use their own writer in adapters/answer.js until SA-25 brings the writers together.
import { BRIEF_CAP, briefFileName, pointerLine } from "../core/brief.js";
import { groupDigits } from "../core/filetree.js";
import { parseTaskId } from "../core/ids.js";
import { PROJECT_ID } from "../core/store-schema.js";
import { ensureDir } from "./fsutil.js";

export function briefsRoot(host) {
  return `${host.appHome()}/sara/briefs`;
}

// → {path, line}: `line` is the one line to type into the session. Rejects when the file already exists.
export async function writeBrief(host, { projectId, taskId, text, offsetMin }) {
  if (host.checking()) throw new Error("herdr-app check: no brief is written");
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) throw new Error(`invalid project id: ${JSON.stringify(projectId)}`);
  if (typeof text !== "string" || text === "") throw new Error("a brief needs text");
  const root = briefsRoot(host);
  const path = `${root}/${projectId}/${briefFileName(taskId ?? "project", host.now(), offsetMin)}`;
  const line = pointerLine(path, root); // validates before anything is written
  await ensureDir(host, `${root}/${projectId}`);
  await host.writeTextFile(path, text, null);
  return { path, line };
}

// A name briefFileName gives: "<task id or project>-YYYYMMDD-HHMMSS.md", with a date and time that exist.
const BRIEF_NAME = /^([^/]+)-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.md$/;
function isBriefName(name) {
  const m = BRIEF_NAME.exec(name);
  if (!m || (m[1] !== "project" && !parseTaskId(m[1]))) return false;
  const [y, mo, d, h, mi, s] = m.slice(2).map(Number);
  try {
    return briefFileName(m[1], Date.UTC(y, mo - 1, d, h, mi, s), 0) === name;
  } catch {
    return false;
  }
}

// The brief at exactly `path`, named by a dialog before the owner confirmed it (Prepare handoff): directly in this
// project's brief folder, with a name briefFileName gives, at most BRIEF_CAP characters, and never over an existing file.
// → {path, line}: `line` is the one line to type, pointing at exactly this file. Rejects with nothing written.
export async function writeBriefAt(host, { projectId, path, text }) {
  if (host.checking()) throw new Error("herdr-app check: no brief is written");
  if (typeof projectId !== "string" || !PROJECT_ID.test(projectId)) throw new Error(`invalid project id: ${JSON.stringify(projectId)}`);
  if (typeof text !== "string" || text === "") throw new Error("a brief needs text");
  if (text.length > BRIEF_CAP) throw new Error(`a brief is at most ${groupDigits(BRIEF_CAP)} characters`);
  const root = briefsRoot(host);
  const dir = `${root}/${projectId}`;
  const name = typeof path === "string" && path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : null;
  if (name === null || !isBriefName(name)) throw new Error("not a brief path in this project's brief folder");
  const line = pointerLine(path, root); // validates before anything is written
  await ensureDir(host, dir);
  await host.writeTextFile(path, text, null);
  return { path, line };
}
