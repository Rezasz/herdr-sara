#!/usr/bin/env node
// Imports a progress report (HTML, the format core/snapshot.js reads) into a validated `sara.snapshot/1` JSON file for
// one project. Usage: node scripts/import-report.mjs <report.html> <out.json> <project-id>
// The report is parsed as text by core/snapshot.js and never run. A success prints counts only. A ReportFormatError
// prints its message, which may quote a short excerpt (up to 80 characters) of the report: the unsupported GROUPS
// form has to be named. A file error prints `ERROR <code>`, no stack trace. `out` is refused when it is a symlink or
// the report itself; the JSON is written to a temp file in the same folder, then renamed over `out`.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { ReportFormatError, extractReport, validateSnapshot } from "../mods/sara/core/snapshot.js";
import { PROJECT_ID } from "../mods/sara/core/store-schema.js";

const [report, out, project] = process.argv.slice(2);
if (!report || !out || !project || !PROJECT_ID.test(project)) {
  console.error("usage: import-report.mjs <report.html> <out.json> <project-id>");
  process.exit(2);
}

// null when `path` does not exist; any other file error propagates.
const lstatOrNull = (path) => {
  try {
    return lstatSync(path);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
};

let tmp = null;
try {
  const bytes = readFileSync(report);
  const existing = lstatOrNull(out);
  if (existing?.isSymbolicLink()) throw new ReportFormatError("refusing to write through a symlink at the output path");
  const reportStat = statSync(report);
  const sameFile = resolve(report) === resolve(out) || (existing && existing.dev === reportStat.dev && existing.ino === reportStat.ino) || (existing && realpathSync(out) === realpathSync(report));
  if (sameFile) throw new ReportFormatError("the output path is the report itself");

  const snapshot = extractReport(bytes.toString("utf8"), {
    project,
    file: basename(report),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  });
  const checked = validateSnapshot(snapshot);
  if (!checked.ok) throw new ReportFormatError(`the extracted snapshot is invalid: ${checked.errors.join("; ")}`);

  tmp = join(dirname(resolve(out)), `.${basename(out)}.${process.pid}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: "wx" });
  renameSync(tmp, out);
  tmp = null;
  const measured = snapshot.tasks.filter((t) => t.status === "done" && t.started && t.finished).length;
  console.log(`${out}: ${snapshot.tasks.length} tasks (${measured} measured), ${snapshot.groups.length} groups, ${snapshot.events.length} events, ${snapshot.figures.kpis.length} KPIs`);
} catch (e) {
  if (tmp) {
    try {
      unlinkSync(tmp);
    } catch {
      // the temp file was never created, or is already gone
    }
  }
  if (e instanceof ReportFormatError) {
    console.error(`ReportFormatError: ${e.message}`);
    process.exit(1);
  }
  if (typeof e?.code === "string") {
    console.error(`ERROR ${e.code}`);
    process.exit(1);
  }
  throw e;
}
