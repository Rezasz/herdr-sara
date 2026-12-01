#!/usr/bin/env node
// Builds the progress report the snapshot tests parse, from the invented Heron Count snapshot beside it, so no real
// project's report ships. The report has the shape core/snapshot.js reads: a Written stamp, KPI blocks, goals under
// <h3> sets, asks, a build log, the Quality (two tables, merged by column), Remaining and Risks tables, and the TASKS,
// GROUPS, EVENTS and year `rows` data in a script, with one GROUPS predicate of each supported form.
// The snapshot is then rewritten the way scripts/import-report.mjs writes it, and only when the report parses back to
// exactly the snapshot it was rendered from.
// Usage: node test/fixtures/snapshots/render-report.mjs
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { extractReport, validateSnapshot } from "../../../mods/sara/core/snapshot.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const SNAPSHOT = join(HERE, "heron-count-2026-12-01T0459.json");
const snap = JSON.parse(readFileSync(SNAPSHOT, "utf8"));
const REPORT = snap.source.file;

const esc = (s) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const row = (cells) => `[${cells.map((c) => JSON.stringify(c)).join(", ")}]`;

// Every stamp is in the report's own offset, written as local "YYYY-MM-DD HH:MM".
const zone = snap.asOf.slice(-6);
const local = (iso) => {
  if (iso === null) return "";
  if (!iso.endsWith(zone)) throw new Error(`${iso} is not in the report's offset ${zone}`);
  return iso.slice(0, 16).replace("T", " ");
};
const written = `${local(snap.asOf)} ${zone.endsWith(":00") ? zone.slice(0, 3) : zone}`;

// The first group that matches takes a task, so each predicate is checked against the tasks no earlier group took.
function predicate(group, claimed) {
  const free = snap.tasks.map((t) => t.id).filter((id) => !claimed.has(id));
  const exactly = (test) => isDeepStrictEqual(free.filter(test), group.ids);
  const prefix = /^([A-Za-z]+)-/.exec(group.ids[0] ?? "")?.[1];
  if (prefix && exactly((id) => id.startsWith(`${prefix}-`))) return `(id) => id.startsWith("${prefix}-")`;
  const digits = group.ids.map((id) => new RegExp(`^${prefix}-(\\d)$`).exec(id)?.[1]);
  if (prefix && digits.every(Boolean)) {
    const re = new RegExp(`^${prefix}-[${Math.min(...digits)}-${Math.max(...digits)}]$`);
    if (exactly((id) => re.test(id))) return `(id) => ${re}.test(id)`;
  }
  return `(id) => [${group.ids.map((id) => JSON.stringify(id)).join(",")}].includes(id)`;
}
const claimed = new Set();
const groups = snap.groups.map((g) => {
  const line = `  [${JSON.stringify(g.name)}, ${predicate(g, claimed)}],`;
  for (const id of g.ids) claimed.add(id);
  return line;
});

// A constraint is a "plan" row that names its task: only its start is kept, as the task's earliest start, so the
// row's two-day span must not reach the snapshot.
const plusDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const yearRows = [
  ...snap.roadmap.map((r) => row([r.kind, r.label, r.start, r.end])),
  ...snap.constraints.map((c) => row(["plan", `${c.task} tidy-up (from the earliest start)`, c.earliestStart, plusDays(c.earliestStart, 2)])),
];

const table = (columns, rows) => `<div class="tbl"><table>
        <thead><tr>${columns.map((c) => `<th>${esc(c)}</th>`).join("")}</tr></thead>
        <tbody>
${rows.map((r) => `          <tr>${r.map((c) => `<td>${esc(c)}</td>`).join("")}</tr>`).join("\n")}
        </tbody>
      </table></div>`;

// Quality is two tables in the report: headers "Page / Suite" split back into the two, and the rows whose last cell
// is padded belong to the second, which is one column narrower.
function quality({ columns, rows }) {
  if (!columns.some((c) => c.includes(" / "))) return table(columns, rows);
  const second = columns.filter((c) => c.includes(" / "));
  const firstRows = rows.filter((r) => r.at(-1) !== "");
  const secondRows = rows.filter((r) => r.at(-1) === "").map((r) => r.slice(0, second.length));
  return `${table(columns.map((c) => c.split(" / ")[0]), firstRows)}
      ${table(second.map((c) => c.split(" / ")[1]), secondRows)}`;
}

const sets = [...new Set(snap.figures.goals.map((g) => g.set))];
const f = snap.figures;
const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Heron Count progress report (invented test data)</title>
</head>
<body>
  <header>
    <h1>Heron Count: progress report</h1>
    <p>Invented test data: Heron Count is not a real project.</p>
    <span>Written <b>${written}</b></span>
  </header>
  <main>
    <section id="summary">
      <div class="kpis">
${f.kpis.map((k) => `        <div class="kpi"><span>${esc(k.label)}</span><b>${esc(k.value)}</b><small>${esc(k.note)}</small></div>`).join("\n")}
      </div>
    </section>
    <section id="goals">
      <h2>Goals</h2>
${sets.map((set) => `      <h3>${esc(set)}</h3>
      ${table(["Goal", "Status", "Where it stands"], f.goals.filter((g) => g.set === set).map((g) => [g.goal, g.status, g.note]))}`).join("\n")}
    </section>
    <section id="asks">
      <h2>Your decisions</h2>
      <ul class="asks">
${f.asks.map((a) => `        <li><span>${esc(a.date)}</span><span>${a.title ? `<b>${esc(a.title)}</b> ` : ""}${esc(a.text)}</span><span>${esc(a.rec)}</span></li>`).join("\n")}
      </ul>
    </section>
    <section id="log">
      <h2>Build log</h2>
      <ol class="log">
${f.log.map((l) => `        <li><time>${esc(l.time)}</time> ${esc(l.text)}</li>`).join("\n")}
      </ol>
    </section>
    <section id="quality">
      <h2>Quality</h2>
      ${quality(f.quality)}
    </section>
    <section id="remaining">
      <h2>Remaining</h2>
      ${table(f.remaining.columns, f.remaining.rows)}
    </section>
    <section id="risks">
      <h2>Risks</h2>
      ${table(f.risks.columns, f.risks.rows)}
    </section>
  </main>
  <script>
const TASKS = [${snap.tasks.map((t) => row([t.id, t.title, t.status, local(t.started), local(t.finished), t.workstream ?? ""])).join(",\n  ")}];
const GROUPS = [
${groups.join("\n")}
];
const EVENTS = [
${snap.events.map((e) => `  ${row([local(e.at), e.label])},`).join("\n")}
];
function yearRows() {
  const rows = [
${yearRows.map((r) => `    ${r},`).join("\n")}
  ];
  return rows;
}
  </script>
</body>
</html>
`;

const sha256 = createHash("sha256").update(html).digest("hex");
const parsed = extractReport(html, { project: snap.project, file: REPORT, sha256 });
const checked = validateSnapshot(parsed);
if (!checked.ok) throw new Error(`the parsed report is invalid: ${checked.errors.join("; ")}`);
const { source: _ignored, ...rest } = parsed;
const { source: _was, ...want } = snap;
if (!isDeepStrictEqual(rest, want)) {
  for (const k of Object.keys(want)) if (!isDeepStrictEqual(rest[k], want[k])) console.error(`differs: ${k}`);
  throw new Error("the report does not parse back to the snapshot: nothing written");
}
writeFileSync(join(HERE, REPORT), html);
writeFileSync(SNAPSHOT, `${JSON.stringify(parsed, null, 2)}\n`);
console.log(`${REPORT}: ${html.length} characters, sha256 ${sha256.slice(0, 12)}…; the snapshot parses back exactly`);
