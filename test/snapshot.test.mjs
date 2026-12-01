// core/snapshot.js is pure: a progress report (untrusted HTML text) → a validated snapshot, and a snapshot → the data the
// Gantt and Overview read. The report is parsed as text; these tests also prove it is never evaluated. The report and its
// snapshot are invented test data (fixtures/snapshots/render-report.mjs builds the one from the other).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ReportFormatError, extractReport, snapshotSource, validateSnapshot } from "../mods/sara/core/snapshot.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPORT = join(ROOT, "test/fixtures/snapshots/heron-count-progress-report.html");
const GENERATED = join(ROOT, "test/fixtures/snapshots/heron-count-2026-12-01T0459.json");
const html = readFileSync(REPORT, "utf8");
const snap = extractReport(html, { file: "heron-count-progress-report.html" });
const byId = (id) => snap.tasks.find((t) => t.id === id) ?? {};

const GROUP_NAMES = [
  "Database move (MIG)",
  "M1 · Foundations",
  "M2 · Data",
  "M3 · Chart Room",
  "M4 · Home + Wave 1",
  "M5 · Maps and regions",
  "Search and PDF",
  "M6 · Migration Dashboard (MD)",
];

// The report with one GROUPS predicate swapped for `predicate`.
const withPredicate = (predicate) => {
  const out = html.replace('(id) => id.startsWith("MIG-")', predicate);
  assert.notEqual(out, html, "the MIG predicate is in the report");
  return out;
};
const rejects = (text) => assert.throws(() => extractReport(text), (e) => e instanceof ReportFormatError && e.name === "ReportFormatError");

test("snapshot: 73 tasks", () => {
  assert.equal(snap.schema, "sara.snapshot/1");
  assert.equal(snap.tasks.length, 73);
  assert.equal(new Set(snap.tasks.map((t) => t.id)).size, 73);
  assert.deepEqual(byId("RD-1"), {
    id: "RD-1",
    title: "Route groups, v2 rewrites, preview cookie, browser test harness",
    status: "done",
    started: "2026-11-28T06:32+04:00",
    finished: "2026-11-28T06:48+04:00",
    workstream: "frontend",
    group: "M1 · Foundations",
  });
  assert.deepEqual(validateSnapshot(snap), { ok: true, errors: [] });
});

test("snapshot: 64 measured", () => {
  const measured = snap.tasks.filter((t) => t.status === "done" && t.started && t.finished);
  assert.equal(measured.length, 64);
  // Each measured row sits in exactly one of the report's groups, and that group lists it.
  for (const t of measured) {
    assert.ok(t.group, `${t.id} has a group`);
    const holders = snap.groups.filter((g) => g.ids.includes(t.id));
    assert.deepEqual(holders.map((g) => g.name), [t.group], t.id);
  }
});

test("snapshot: 8 groups", () => {
  assert.deepEqual(snap.groups.map((g) => g.name), GROUP_NAMES);
  const sizes = Object.fromEntries(snap.groups.map((g) => [g.name, g.ids.length]));
  assert.deepEqual(sizes, {
    "Database move (MIG)": 8,
    "M1 · Foundations": 7,
    "M2 · Data": 11,
    "M3 · Chart Room": 10,
    "M4 · Home + Wave 1": 5,
    "M5 · Maps and regions": 5,
    "Search and PDF": 4,
    "M6 · Migration Dashboard (MD)": 16,
  });
  assert.deepEqual([...snap.groups[5].ids].sort(), ["RD-23", "RD-24", "RD-47", "RD-53", "RD-54"]);
  assert.equal(byId("MIG-7").group, "Database move (MIG)");
  assert.equal(byId("RD-22").group, null, "a task no predicate matches has no group");
});

test("snapshot: RD-20 RD-21 undated blocked", () => {
  for (const id of ["RD-20", "RD-21"]) {
    const t = byId(id);
    assert.equal(t.status, "blocked", id);
    assert.equal(t.started, null, id);
    assert.equal(t.finished, null, id);
  }
  assert.match(byId("RD-21").title, /needs RD-20/);
});

test("snapshot: RD-22 MIG-7 finish only", () => {
  assert.equal(byId("RD-22").status, "done");
  assert.equal(byId("RD-22").started, null);
  assert.equal(byId("RD-22").finished, "2026-11-30T15:58+04:00");
  assert.equal(byId("MIG-7").status, "done");
  assert.equal(byId("MIG-7").started, null);
  assert.equal(byId("MIG-7").finished, "2026-11-28T22:32+04:00");
});

test("snapshot: MD-12 earliest only", () => {
  const t = byId("MD-12");
  assert.equal(t.status, "todo");
  assert.equal(t.started, null);
  assert.equal(t.finished, null);
  assert.deepEqual(snap.constraints, [{ task: "MD-12", earliestStart: "2026-12-08" }]);
  // The report's 8–10 Dec roadmap span is not imported as dates anywhere.
  assert.ok(!JSON.stringify(snap.roadmap).includes("2026-12-08"));
  assert.ok(!JSON.stringify(snap.roadmap).includes("2026-12-10"));
  // In the project's offset the constraint is +04:00 midnight, in the model's overlay shape.
  assert.deepEqual(snapshotSource(snap, 240).constraints, [{ taskId: "MD-12", earliestStart: Date.UTC(2026, 11, 7, 20, 0) }]);
});

test("snapshot: 5 events", () => {
  assert.deepEqual(snap.events, [
    { at: "2026-11-28T22:32+04:00", label: "Count database live" },
    { at: "2026-11-29T05:10+04:00", label: "Wave 1 live" },
    { at: "2026-11-30T14:35+04:00", label: "Search and PDF live" },
    { at: "2026-11-30T22:22+04:00", label: "Dashboard design signed off" },
    { at: "2026-12-01T03:35+04:00", label: "Dashboard and regions live" },
  ]);
  const src = snapshotSource(snap, 240);
  assert.equal(src.events.length, 5);
  assert.deepEqual(src.events[0], { ms: Date.UTC(2026, 10, 28, 18, 32), label: "Count database live", kind: "event" });
});

test("snapshot: figures", () => {
  const f = snap.figures;
  assert.equal(f.kpis.length, 8);
  assert.equal(f.kpis[0].label, "Planned tasks done");
  assert.equal(f.kpis[0].value, "66 of 78");
  assert.match(f.kpis[0].note, /^85%\. RD redesign 43/);
  assert.equal(f.kpis[2].value, "1,396 of 1,397");
  assert.equal(f.goals.length, 19);
  assert.deepEqual(f.goals[2], {
    goal: "3. Maps come first: regions coloured by a chosen metric",
    set: "Redesign goals",
    status: "Blocked",
    note: f.goals[2].note,
  });
  assert.match(f.goals[2].note, /^Maps live with the flyway map/);
  assert.equal(f.asks.length, 14);
  assert.deepEqual(f.asks[0], {
    date: "30 Nov",
    title: "Search engine accounts.",
    text: "Is the site verified with the search engines? Without that no search change can be measured.",
    rec: "verify the domain today and submit the sitemap.",
  });
  // Each goal names the <h3> table it sits under (the numbering restarts in each).
  assert.deepEqual(f.goals.map((g) => g.set), [...Array(7).fill("Redesign goals"), ...Array(5).fill("Migration Dashboard goals"), ...Array(7).fill("Rules that must never break")]);
  assert.equal(f.goals[2].goal.slice(0, 2), "3.");
  // Quality (two tables, merged by column position), Remaining and Risks, as {columns, rows} of cell text.
  assert.deepEqual(f.quality.columns, ["Page / Suite", "Blocking script / Result", "Limit / Notes", "Shift"]);
  assert.equal(f.quality.rows.length, 12);
  assert.deepEqual(f.quality.rows[0], ["/ (Migration Dashboard)", "152,604 B", "180,000 B", "0.0000"]);
  assert.deepEqual(f.quality.rows[2], ["/explore", "166,310 B", "180,000 B target 170,000", "0.0000"]);
  assert.deepEqual(f.quality.rows[6], ["Website unit + database", "1,396 / 1,397", "1 skipped on purpose; 96 files", ""]);
  assert.ok(f.quality.rows.every((r) => r.length === 4));
  assert.deepEqual(f.remaining.columns, ["Task", "Status", "What it is", "Waiting on"]);
  assert.equal(f.remaining.rows.length, 11);
  assert.deepEqual(f.remaining.rows[0].slice(0, 2), ["MD-12", "Due \u2265 8 Dec"]);
  assert.match(f.remaining.rows[0][2], /^Delete the old homepage board/);
  assert.deepEqual(f.risks.columns, ["Item", "Effect", "Next step"]);
  assert.equal(f.risks.rows.length, 7);
  assert.deepEqual(f.risks.rows[0], ["Weather data for 10 of 12 months", "Flyway figures miss Nov\u2013Dec 2025.", "Your two missing months."]);
  // An absent block is empty, not an error.
  const bare = extractReport(html.replace('id="risks"', 'id="gone"'));
  assert.deepEqual(bare.figures.risks, { columns: [], rows: [] });
  assert.deepEqual(validateSnapshot(bare), { ok: true, errors: [] });
  assert.equal(f.log.length, 10);
  assert.deepEqual(f.log[0], {
    time: "00:08–02:46",
    text: "Migration Dashboard built in parallel: colours, header and footer, dashboard panels, estimator, flyway map, title bands (MD-1 to MD-15).",
  });
  assert.equal(f.log[3].time, "03:35");
});

test("snapshot: unsupported group form throws", () => {
  const forms = ["(id) => id.length > 3", '(id) => id.endsWith("-1")', "(id) => { return true; }", "(id) => /^RD-(1|2)$/.test(id)", "(id) => /^RD-\\d+$/.test(id.slice(1))", '(id) => ["MIG-1"]', '(id) => ["MIG-1"].some(Boolean)'];
  for (const form of forms) {
    // The message quotes the form with JSON escapes.
    const quoted = JSON.stringify(form.slice(0, 12)).slice(1, -1);
    assert.throws(() => extractReport(withPredicate(form)), (e) => e instanceof ReportFormatError && e.message.includes("GROUPS") && e.message.includes(quoted), form);
  }
  // The three supported forms stay accepted.
  extractReport(withPredicate('(id) => ["MIG-1","MIG-2"].includes(id)'));
  extractReport(withPredicate("(id) => /^MIG-[1-9]$/.test(id)"));
});

test("snapshot: never evaluates", () => {
  globalThis.__saraSnapshotRan = false;
  for (const predicate of [
    "(id) => process.exit(1)",
    '(id) => id.startsWith("MIG-") && process.exit(1)',
    '(id) => (globalThis.__saraSnapshotRan = true, id.startsWith("MIG-"))',
    '(id) => id.startsWith("MIG-") || (process.exit(1), true)',
  ]) {
    rejects(withPredicate(predicate));
  }
  // The data arrays are data too: a call in a TASKS cell is refused, not run.
  rejects(html.replace('"RD-1", "Route groups', 'globalThis.__saraSnapshotRan = true, "RD-1", "Route groups'));
  assert.equal(globalThis.__saraSnapshotRan, false);
  delete globalThis.__saraSnapshotRan;
});

test("snapshot: hostile input stays bounded", () => {
  // Each report has a Written time, so the failure comes from the data scanner it targets, not from a missing header.
  const wrap = (body) => `<span>Written <b>2026-12-01 04:59 +04</b></span><script>${body}</script>`;
  const hostile = {
    "unclosed TASKS bracket": [wrap('const TASKS = [["A-1", "t", "done", "", "", "x"],'), /unterminated array/],
    "unclosed string": [wrap('const TASKS = [["A-1", "never closes'), /string/],
    "unclosed GROUPS": [wrap('const TASKS = []; const GROUPS = [["a", (id) => id.startsWith("A-")'), /GROUPS/],
    "deep nesting": [wrap(`const TASKS = ${"[".repeat(200000)}${"]".repeat(200000)};`), /nested deeper/],
    "huge array": [wrap(`const TASKS = [${"0,".repeat(1500000)}];`), /more than 20000 values/],
    "many strings": [wrap(`const TASKS = [${'"x",'.repeat(500000)}`), /more than 20000 values/],
    "long regex predicate": [wrap(`const TASKS = []; const GROUPS = [["a", (id) => /^${"a?".repeat(50000)}$/.test(id)]];`), /unsupported GROUPS form/],
    "many quantifiers": [wrap('const TASKS = []; const GROUPS = [["a", (id) => /^\\w+\\w+\\w+\\w+$/.test(id)]];'), /unsupported GROUPS form/],
    "unclosed regex": [wrap('const TASKS = []; const GROUPS = [["a", (id) => /^abc'), /unsupported GROUPS form/],
    "unclosed includes": [wrap(`const TASKS = []; const GROUPS = [["a", (id) => [${'"A-1",'.repeat(100000)}`), /unsupported GROUPS form/],
    "backslashes": [wrap(`const TASKS = [["${"\\".repeat(300001)}`), /string/],
    "whitespace run": [wrap(`const TASKS = [${" ".repeat(2000000)}`), /unterminated array/],
    "leading-zero number": [wrap("const TASKS = [01];"), /expected "," or "]"/],
    "signed zero run": [wrap("const TASKS = [-00];"), /expected "," or "]"/],
    "no scripts": [`<span>Written <b>2026-12-01 04:59 +04</b></span>${"<".repeat(2000000)}`, /no "const TASKS/],
  };
  for (const [name, [text, why]] of Object.entries(hostile)) {
    const t0 = Date.now();
    assert.throws(() => extractReport(text), (e) => e instanceof ReportFormatError && why.test(e.message), name);
    assert.ok(Date.now() - t0 < 1500, `${name} took ${Date.now() - t0} ms (bound 1500 ms)`);
  }
  // A report over the size cap is refused before parsing.
  rejects("x".repeat(4 * 1024 * 1024 + 1));
});

test("snapshot: validate", () => {
  const ok = (s) => validateSnapshot(s).ok;
  const fix = JSON.parse(JSON.stringify(snap));
  assert.equal(ok(fix), true);
  assert.equal(ok(null), false);
  assert.equal(ok({ ...fix, schema: "sara.snapshot/2" }), false);
  assert.equal(ok({ ...fix, asOf: "yesterday" }), false);
  assert.equal(ok({ ...fix, tasks: [...fix.tasks, fix.tasks[0]] }), false, "duplicate id");
  assert.equal(ok({ ...fix, tasks: fix.tasks.map((t, i) => (i ? t : { ...t, started: "28 Nov" })) }), false, "bad time");
  assert.equal(ok({ ...fix, tasks: fix.tasks.map((t, i) => (i ? t : { ...t, group: "No such group" })) }), false, "unknown group");
  assert.equal(ok({ ...fix, groups: [{ name: "G", ids: ["ZZ-1"] }] }), false, "group names an unknown task");
  assert.equal(ok({ ...fix, constraints: [{ task: "ZZ-9", earliestStart: "2026-12-08" }] }), false, "constraint on an unknown task");
  assert.equal(ok({ ...fix, constraints: [{ task: "MD-12", earliestStart: "8 Dec" }] }), false, "bad constraint date");
  assert.equal(ok({ ...fix, events: [{ at: "soon", label: "x" }] }), false);
  assert.equal(ok({ ...fix, figures: { ...fix.figures, kpis: "none" } }), false);
  // Group membership is checked both ways, and each id is listed once.
  const errorsOf = (s) => validateSnapshot(s).errors;
  const clone = () => JSON.parse(JSON.stringify(snap));
  const lacking = clone();
  lacking.tasks.find((t) => t.id === "RD-22").group = "M1 \u00b7 Foundations"; // a group that does not list RD-22
  assert.ok(errorsOf(lacking).some((e) => /RD-22 names group .*which does not list it/.test(e)), "task names a group that does not list it");
  const twice = clone();
  twice.groups[1].ids.push(twice.groups[1].ids[0]);
  assert.ok(errorsOf(twice).some((e) => /listed twice in/.test(e)), "id listed twice in one group");
  const two = clone();
  const moved = two.groups[1].ids[0];
  two.groups[2].ids.push(moved);
  assert.ok(errorsOf(two).some((e) => /listed in two groups/.test(e)), "id listed in two groups");
  const stray = clone();
  stray.groups[0].ids.push("RD-22"); // RD-22 has group null
  assert.ok(errorsOf(stray).some((e) => /RD-22, whose group is null/.test(e)), "a group lists a task whose group is another");
  // The new figures keep their shapes.
  for (const name of ["quality", "remaining", "risks"]) {
    const f1 = clone();
    delete f1.figures[name];
    assert.equal(ok(f1), false, `figures.${name} is required`);
    const f2 = clone();
    f2.figures[name].rows[0] = [1];
    assert.equal(ok(f2), false, `figures.${name} rows hold strings`);
    const f3 = clone();
    f3.figures[name].columns = "Item";
    assert.equal(ok(f3), false, `figures.${name} columns is an array`);
    // Every row has exactly one cell per column: a short or a long row of strings is refused, by its own message.
    const perColumn = new RegExp(`^figures\\.${name}\\.rows\\[0\\] must be one text per column`);
    const short = clone();
    short.figures[name].rows[0] = short.figures[name].rows[0].slice(0, -1);
    assert.ok(errorsOf(short).some((e) => perColumn.test(e)), `figures.${name} rows[0] one cell short is refused`);
    const long = clone();
    long.figures[name].rows[0] = [...long.figures[name].rows[0], "extra"];
    assert.ok(errorsOf(long).some((e) => perColumn.test(e)), `figures.${name} rows[0] with an extra cell is refused`);
  }
  const noSet = clone();
  delete noSet.figures.goals[0].set;
  assert.equal(ok(noSet), false, "a goals row needs its set");
  // A roadmap row may not end before it starts.
  const reversed = clone();
  [reversed.roadmap[0].start, reversed.roadmap[0].end] = ["2026-03-02", "2026-03-01"];
  assert.ok(errorsOf(reversed).some((e) => /roadmap\[0\] ends before it starts/.test(e)), "roadmap end before start");
  const bad = validateSnapshot({ ...fix, schema: "x", tasks: "no" });
  assert.ok(bad.errors.length >= 2 && bad.errors.every((e) => typeof e === "string"));
});

test("snapshot: source in the project offset", () => {
  const src = snapshotSource(snap, 240);
  assert.equal(src.asOfMs, Date.UTC(2026, 11, 1, 0, 59));
  assert.equal(src.tasks.length, 73);
  const rd1 = src.tasks.find((t) => t.id === "RD-1") ?? {};
  assert.equal(rd1.started, Date.UTC(2026, 10, 28, 2, 32), "an explicit +04:00 wins over the offset given");
  assert.equal(rd1.finished, Date.UTC(2026, 10, 28, 2, 48));
  assert.equal(rd1.delivery, "complete");
  assert.equal(snapshotSource(snap, 0).tasks[0].started, rd1.started);
  const rd20 = src.tasks.find((t) => t.id === "RD-20") ?? {};
  assert.deepEqual([rd20.delivery, rd20.started, rd20.finished], ["blocked", null, null]);
  assert.equal((src.tasks.find((t) => t.id === "MD-12") ?? {}).delivery, "planned");
  assert.deepEqual(src.groups.map((g) => g.name), GROUP_NAMES);
  assert.equal(src.figures.kpis.length, 8);
  assert.equal(snapshotSource(null, 240), null);
  // A roadmap row's end is exclusive: the start of the day after its last day, in the project's offset.
  const row = snap.roadmap[0];
  const nextDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  const got = src.roadmap[0];
  assert.equal(got.start, Date.parse(`${row.start}T00:00:00Z`) - 240 * 60_000);
  assert.equal(got.end, Date.parse(`${nextDay(row.end)}T00:00:00Z`) - 240 * 60_000);
  assert.ok(src.roadmap.every((r) => r.end > r.start), "no zero-length roadmap row");
});

test("snapshot: a declaration found twice is refused", () => {
  // A commented-out copy before the real one must not win silently, nor be ignored: the import fails naming it.
  const decoys = {
    TASKS: ['const TASKS = [["RD-1"', '// const TASKS = [["ZZ-1", "decoy", "todo", "", "", ""]];\nconst TASKS = [["RD-1"'],
    GROUPS: ["const GROUPS = [", '// const GROUPS = [["Decoy", (id) => id.startsWith("ZZ-")]];\nconst GROUPS = ['],
    EVENTS: ["const EVENTS = [", '// const EVENTS = [["2026-12-01 00:00", "Decoy"]];\nconst EVENTS = ['],
    "year rows": ["  const rows = [\n", '  // const rows = [["plan", "decoy", "2026-01-01", "2026-01-02"]];\n  const rows = [\n'],
  };
  for (const [name, [find, replace]] of Object.entries(decoys)) {
    assert.equal(html.split(find).length, 2, `${name}: the real declaration occurs once in the report`);
    assert.throws(() => extractReport(html.replace(find, replace)), (e) => e instanceof ReportFormatError && /declared more than once/.test(e.message) && e.message.includes(name.split(" ").pop()), name);
  }
});

test("snapshot: new scanners stay bounded in a child process", () => {
  // Each input runs in its own process so a hang is killed by the cap instead of freezing the suite.
  const modUrl = new URL("../mods/sara/core/snapshot.js", import.meta.url).href;
  const wrap = (body) => `<span>Written <b>2026-12-01 04:59 +04</b></span><script>${body}</script>`;
  const cases = {
    "declaration flood": wrap(`${"const TASKS = [];".repeat(200000)}`),
    "declaration whitespace": wrap(`const GROUPS${" ".repeat(3000000)}`),
    "table flood": html.replace('<section id="risks">', `<section id="risks">${"<table><thead>".repeat(100000)}`),
    "row flood": html.replace('<section id="risks">', `<section id="risks"><table><tbody>${"<tr><td>x".repeat(300000)}`),
    "cell flood": html.replace('<section id="risks">', `<section id="risks"><table><tbody><tr>${"<td>x</td>".repeat(300000)}</tr></tbody></table>`),
    "heading flood": html.replace('<section id="goals">', `<section id="goals">${"<h3>x".repeat(300000)}`),
    "br flood": html.replace('<section id="risks">', `<section id="risks"><table><tbody><tr><td>${"<br".repeat(1000000)}`),
  };
  for (const [name, text] of Object.entries(cases)) {
    const script = `import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os"; import { extractReport } from ${JSON.stringify(modUrl)};
      const t0 = Date.now();
      let out;
      try { extractReport(readFileSync(0, "utf8")); out = "ok"; } catch (e) { out = e.name; }
      console.log(JSON.stringify({ out, ms: Date.now() - t0 }));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { input: text, timeout: 10_000, encoding: "utf8", maxBuffer: 1 << 20 });
    assert.equal(r.error, undefined, `${name}: ${r.error?.message}`);
    assert.equal(r.status, 0, `${name}: ${r.stderr.slice(0, 200)}`);
    const { out, ms } = JSON.parse(r.stdout);
    assert.ok(out === "ok" || out === "ReportFormatError", `${name} ended in ${out}`);
    assert.ok(ms < 1500, `${name} took ${ms} ms (bound 1500 ms)`);
  }
});

test("snapshot: import script writes safely", () => {
  const script = join(ROOT, "scripts/import-report.mjs");
  const dir = mkdtempSync(join(tmpdir(), "sara-import-"));
  try {
    const spawn = (args) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 10_000 });
    const run = (...args) => spawn([...args, "heron-count"]);
    const rep = join(dir, "report.html");
    copyFileSync(REPORT, rep);
    // The project id is required and must be one the registry accepts; nothing is written without it.
    for (const args of [[rep, join(dir, "x.json")], [rep, join(dir, "x.json"), "../up"], [rep, join(dir, "x.json"), ""]]) {
      const r = spawn(args);
      assert.equal(r.status, 2, JSON.stringify(args.slice(2)));
      assert.match(r.stderr, /usage: import-report\.mjs <report\.html> <out\.json> <project-id>/);
    }
    // A normal run writes the same bytes as the committed file and leaves no temp file behind.
    const out = join(dir, "out.json");
    const ok = run(rep, out);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(readFileSync(out, "utf8").replaceAll("report.html", "heron-count-progress-report.html"), readFileSync(GENERATED, "utf8"));
    assert.deepEqual(readdirSync(dir).sort(), ["out.json", "report.html"]);
    // A symlink at `out` is refused, and its target stays as it was.
    const target = join(dir, "target.json");
    writeFileSync(target, "keep");
    const link = join(dir, "link.json");
    symlinkSync(target, link);
    const viaLink = run(rep, link);
    assert.equal(viaLink.status, 1);
    assert.match(viaLink.stderr, /symlink/);
    assert.equal(readFileSync(target, "utf8"), "keep");
    // `out` that is the report, by path or by another name, is refused and the report is not overwritten.
    const before = readFileSync(rep, "utf8");
    for (const same of [rep, join(dir, ".", "report.html")]) {
      const r = run(rep, same);
      assert.equal(r.status, 1, same);
      assert.match(r.stderr, /the report itself/);
    }
    assert.equal(readFileSync(rep, "utf8"), before);
    // File errors print a code, not a stack trace.
    const missing = run(join(dir, "nope.html"), out);
    assert.equal(missing.status, 1);
    assert.equal(missing.stderr.trim(), "ERROR ENOENT");
    const noFolder = run(rep, join(dir, "no-such-folder", "out.json"));
    assert.equal(noFolder.status, 1);
    assert.equal(noFolder.stderr.trim(), "ERROR ENOENT");
    mkdirSync(join(dir, "adir"));
    const asDir = run(rep, join(dir, "adir"));
    assert.equal(asDir.status, 1);
    assert.match(asDir.stderr, /^ERROR [A-Z]+\n$/);
    assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".tmp")), [], "no temp file is left");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("snapshot: the generated file is the validated snapshot", () => {
  const generated = JSON.parse(readFileSync(GENERATED, "utf8"));
  assert.deepEqual(validateSnapshot(generated), { ok: true, errors: [] });
  assert.equal(generated.project, "heron-count");
  assert.equal(generated.asOf, "2026-12-01T04:59+04:00");
  assert.equal(generated.tasks.length, 73);
  assert.match(generated.source.sha256, /^[0-9a-f]{64}$/);
  assert.equal(generated.source.file, "heron-count-progress-report.html");
  assert.deepEqual(["quality", "remaining", "risks"].map((k) => generated.figures[k]?.rows.length), [12, 11, 7]);
  assert.deepEqual(generated.figures, snap.figures);
  assert.ok(generated.figures.goals.every((g) => typeof g.set === "string" && g.set !== ""));
});
