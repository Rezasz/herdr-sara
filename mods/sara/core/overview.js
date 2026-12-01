// What the Overview sections show, computed from the model, the needs queue and the snapshot. Pure: no IO, no clock
// (ages come from the queue, which took `now` as an argument), nothing imported from "herdr" or "gpui-kit".
// The roles/overview/* files only lay these values out.
import { elapsedLabel, formatTime } from "./time.js";
import { parseTestsLine, testsLineDate } from "./quality.js";
import { DELIVERY_TEXT, primaryLive } from "./tree.js";

export const NOT_IN_SNAPSHOT = "Not in this snapshot";
const STAMP = "D MMM YYYY HH:mm";
const DAY_MS = 86_400_000;

const str = (v) => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const text = (v) => (typeof v === "string" ? v : "");
const list = (v) => (Array.isArray(v) ? v : []);
const isObj = (v) => v !== null && typeof v === "object";
// Entries of a list that are objects: data of the wrong type (a null task, a number in a queue) is skipped, never thrown on.
const objs = (v) => list(v).filter(isObj);

// ---- source ------------------------------------------------------------------------------------------------------

// The source the Overview shows: the owner's choice (`sara.sel.source`), and the snapshot only when the project has one.
export function pickSource(project, sel) {
  return sel?.source === "snapshot" && project?.hasSnapshot ? "snapshot" : "live";
}

// "~/x/y" for a path inside `home`; a sibling folder with the same prefix ("/Users/ownership") is not inside it.
export function shortPath(path, home) {
  const h = typeof home === "string" ? home.replace(/\/+$/, "") : "";
  if (!h || typeof path !== "string") return path;
  return path === h ? "~" : path.startsWith(`${h}/`) ? `~${path.slice(h.length)}` : path;
}

// The banner of one section: {state, asOfMs, detail} (state ∈ kit.sourceBanner's: live|snapshot|offline|failed|none).
// Goals have no live source; Risks are derived from HANDOFF and say so.
export function bannerFor(section, project, source, { home = null, snapshotMs = null, snapshotFile = null } = {}) {
  if (source === "snapshot") return { state: "snapshot", asOfMs: snapshotMs, detail: snapshotFile ? `report ${snapshotFile}` : "" };
  if (section === "goals") return { state: "none", asOfMs: null, detail: "" };
  const state = project?.source?.state ?? "none";
  const parts = [];
  const pick = primaryLive(project);
  if ((state === "live" || state === "offline") && pick) parts.push(`HANDOFF from ${shortPath(pick.live.checkout, home)}`);
  if (state === "failed" && project?.source?.error) parts.push(project.source.error);
  if (section === "risks") parts.push("derived");
  return { state, asOfMs: project?.source?.asOfMs ?? null, detail: parts.join(" · ") };
}

// ---- summary -----------------------------------------------------------------------------------------------------

export function summaryOf(project) {
  const fm = project?.frontMatter ?? {};
  const tasks = objs(project?.tasks);
  const testsLine = fm.tests; // read once: the line is parsed here and nowhere else in a render
  return {
    name: project?.name ?? "",
    status: str(fm.status),
    phase: str(fm.phase),
    next: str(fm.next),
    updated: str(fm.updated),
    done: tasks.filter((t) => t.delivery === "complete").length,
    total: tasks.length,
    open: objs(project?.needs).filter((n) => !n.done).length,
    tests: parseTestsLine(testsLine),
    testsDate: testsLineDate(testsLine),
    unparsed: project?.unparsed ?? 0,
  };
}

// `src` = core/snapshot.js snapshotSource(...): the task counts, the KPI cards and the report's log.
export function snapshotSummary(src) {
  const tasks = objs(src?.tasks);
  return {
    done: tasks.filter((t) => t.delivery === "complete").length,
    total: tasks.length,
    kpis: list(src?.figures?.kpis),
    log: list(src?.figures?.log),
  };
}

// ---- decisions ---------------------------------------------------------------------------------------------------

const WAIT_TEXT = { permission: "Permission prompt", question: "Question", asked: "Reply ends in ?", blocked: "Blocked" };
const ACTIONS = [
  { id: "answer", label: "Answer" },
  { id: "defer", label: "Defer" },
  { id: "evidence", label: "Request more evidence" },
  { id: "open", label: "Open terminal" },
];

const ageText = (ms) => (Number.isFinite(ms) ? elapsedLabel(ms) : "no date");

// A session as the queue shows it. Only these fields are copied: a WFC `message` or `action` (which a record can
// carry) is never read here, so it cannot reach a row.
function sessionView({ session: s, waiting, ageMs }) {
  const program = s?.programName ?? s?.app ?? "session";
  return {
    id: s?.address ?? (s?.wfc?.sessionId ? `wfc:${s.wfc.sessionId}` : "unknown"),
    label: s?.address ? `${s.address} · ${program}` : program,
    waiting,
    waitingText: WAIT_TEXT[waiting] ?? String(waiting),
    ageText: ageText(ageMs),
    account: s?.account ?? s?.wfc?.account ?? null,
    readOnly: s?.address == null,
  };
}

function itemView({ item, ageMs }) {
  const rec = str(item?.recommendation);
  return {
    key: item?.key ?? "",
    text: text(item?.text),
    recommendation: rec,
    hasRecommendation: rec !== null,
    blocks: list(item?.blocks).map(String),
    ageText: ageText(ageMs),
  };
}

// queue = workspace.queue() ({rows, counts}); rows keep its order (waiting sessions first, then owner items).
export function decisionRows({ queue, projects }) {
  const byId = new Map(objs(projects).map((p) => [p.id, p]));
  // One id → task Map per project, built the first time a row links into it (the first task of an id wins, as `find` did).
  const taskMaps = new Map();
  const taskAt = (projectId, id) => {
    let m = taskMaps.get(projectId);
    if (!m) {
      m = new Map();
      for (const t of objs(byId.get(projectId)?.tasks)) if (!m.has(t.id)) m.set(t.id, t);
      taskMaps.set(projectId, m);
    }
    return m.get(id);
  };
  return objs(queue?.rows).map((row) => {
    // Linked tasks: the row's own task, then every task an item names, each looked up in its project.
    const seen = new Map();
    const link = (projectId, id) => {
      const key = `${projectId}:${id}`;
      if (!seen.has(key)) {
        const t = taskAt(projectId, id);
        seen.set(key, { id, key, title: t?.title ?? null, delivery: t?.delivery ?? null });
      }
    };
    const taskKey = typeof row.taskKey === "string" ? row.taskKey : "";
    if (taskKey && typeof row.projectId === "string" && taskKey.startsWith(`${row.projectId}:`)) link(row.projectId, taskKey.slice(row.projectId.length + 1));
    for (const x of objs(row.items)) for (const id of list(x.item?.taskIds)) if (typeof id === "string") link(x.projectId, id);
    return {
      key: row.key,
      kind: row.kind,
      projectId: row.projectId ?? null,
      projectName: byId.get(row.projectId)?.name ?? "No project",
      ageText: ageText(row.ageMs),
      reasons: list(row.reasons).map((id) => ({ id, text: id === "decision" ? "Decision" : (WAIT_TEXT[id] ?? id) })),
      tasks: [...seen.values()],
      sessions: objs(row.sessions).map(sessionView),
      items: objs(row.items).map(itemView),
    };
  });
}

// What a row offers (design §6.6): a permission or question prompt only Open terminal; an inferred "asked" session
// Answer, Defer and Open; an owner item Answer, Defer and Request more evidence. A session with no terminal cannot be
// opened or sent to. Takes a decisionRows row (or any {sessions: [{waiting, readOnly}], items}).
export function rowActions(row) {
  const ids = new Set();
  for (const s of list(row?.sessions)) {
    if (s.waiting === "asked") ids.add("defer");
    if (s.readOnly) continue;
    if (s.waiting === "asked") ids.add("answer");
    ids.add("open");
  }
  if (list(row?.items).length) ["answer", "defer", "evidence"].forEach((id) => ids.add(id));
  return ACTIONS.filter((a) => ids.has(a.id));
}

// ---- snapshot figures --------------------------------------------------------------------------------------------

// A report table ({columns, rows}) as rows of exactly `columns.length` strings; null when absent, empty or malformed.
export function tableFigure(fig) {
  if (!fig || !Array.isArray(fig.columns) || !Array.isArray(fig.rows)) return null;
  const columns = fig.columns.map(text);
  const rows = fig.rows.filter(Array.isArray).map((r) => columns.map((_, i) => text(r[i])));
  return columns.length && rows.length ? { columns, rows } : null;
}

// Goals under the table heading (`set`) they sit in, in file order; goals without one form a single unnamed group.
export function goalGroups(goals) {
  const groups = [];
  for (const g of list(goals)) {
    if (!g || typeof g !== "object") continue;
    const row = { goal: text(g.goal), status: text(g.status), note: text(g.note), set: str(g.set) };
    let group = groups.find((x) => x.set === row.set);
    if (!group) groups.push((group = { set: row.set, rows: [] }));
    group.rows.push(row);
  }
  return groups;
}

export function statusTone(status) {
  const s = text(status).toLowerCase();
  if (/^(met|done|complete)/.test(s)) return "mint";
  if (/^(held|partl|partial|at risk)/.test(s)) return "amber";
  if (/^(blocked|missed|failed|not met)/.test(s)) return "red";
  return "neutral";
}

// Events newest first, in the project's offset.
export function eventRows(events, offsetMin) {
  return list(events)
    .filter((e) => Number.isFinite(e?.ms))
    .sort((a, b) => b.ms - a.ms)
    .map((e) => ({ label: text(e.label), atText: formatTime(e.ms, offsetMin ?? 0, STAMP) }));
}

// ---- live sections -----------------------------------------------------------------------------------------------

const RANK = { in_progress: 0, in_review: 1, blocked: 2, ready: 3, planned: 4 };

// Tasks that are not done (in progress, in review, blocked, ready, planned; project order within a state) and the
// Follow-ups bullets.
export function remainingTasks(project) {
  const open = objs(project?.tasks)
    .map((t, i) => ({ t, i }))
    .filter(({ t }) => t.delivery !== "complete")
    .sort((a, b) => (RANK[a.t.delivery] ?? 5) - (RANK[b.t.delivery] ?? 5) || a.i - b.i)
    .map(({ t }) => ({ id: t.id, key: t.key, title: t.title, delivery: t.delivery, text: DELIVERY_TEXT[t.delivery] ?? t.status ?? "" }));
  return { tasks: open, followups: list(project?.followups) };
}

// 1396 → "1,396" (the runtime has no Intl).
export const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

// Parsed tests entries as rows where every figure sits beside its bound ("1,396 / 1,397"); a figure with no stated
// total says "no bound stated". tone: amber when short of the total or flaky, mint when complete.
export function qualityRows(entries) {
  return list(entries).map((e) => {
    const has = Number.isFinite(e.passed);
    const bound = !has ? "" : e.total == null ? "no bound stated" : thousands(e.total);
    const figure = !has ? "" : e.total == null ? `${thousands(e.passed)} passed` : `${thousands(e.passed)} / ${thousands(e.total)}`;
    const short = has && e.total != null && e.passed < e.total;
    const flaky = e.flaky > 0;
    return {
      label: e.label,
      figure,
      bound,
      flaky: flaky ? `${thousands(e.flaky)} flaky` : "",
      note: e.note,
      tone: short || flaky ? "amber" : has && e.total != null ? "mint" : "neutral",
    };
  });
}

// Risks derived from HANDOFF (design §7): blocked tasks, this project's decisions open longer than 24 h, flaky counts.
// `tests`: the entries summaryOf already parsed this render; without them the line is parsed here.
export function derivedRisks(project, { queueRows = [], tests = null } = {}) {
  const out = [];
  for (const t of objs(project?.tasks)) {
    if (t.delivery !== "blocked") continue;
    const gates = list(t.gates);
    out.push({ kind: "blocked", text: `${t.id} blocked${gates.length ? ` by ${gates.join(", ")}` : ""}`, detail: text(t.title), tone: "red" });
  }
  for (const row of objs(queueRows)) {
    for (const x of objs(row.items)) {
      if (x.projectId !== project?.id || !(x.ageMs > DAY_MS)) continue;
      const ids = list(x.item?.taskIds).join(", ");
      out.push({ kind: "decision", text: `Decision ${ids || text(x.item?.date)} open ${elapsedLabel(x.ageMs)}`, detail: text(x.item?.text).slice(0, 100), tone: "amber" });
    }
  }
  for (const e of tests ?? parseTestsLine(project?.frontMatter?.tests)) {
    if (e.flaky > 0) out.push({ kind: "flaky", text: `${e.label || "tests"}: ${e.flaky} flaky`, detail: "", tone: "amber" });
  }
  return out;
}

// Releases from HANDOFF: its `live:` and `hosting:` front matter, then the milestones kept in Sara's store (newest first).
export function releaseRows(project) {
  const fm = project?.frontMatter ?? {};
  const out = [];
  if (str(fm.live)) out.push({ label: "Live", text: str(fm.live) });
  if (str(fm.hosting)) out.push({ label: "Hosting", text: str(fm.hosting) });
  const offsetMin = project?.tz?.offsetMin ?? 0;
  const stones = list(project?.milestones).filter((m) => Number.isFinite(m?.ms)).sort((a, b) => b.ms - a.ms);
  for (const m of stones) out.push({ label: text(m.label), text: formatTime(m.ms, offsetMin, STAMP) });
  return out;
}

export function capList(items, n) {
  const all = list(items);
  return { shown: all.slice(0, n), hidden: Math.max(0, all.length - n) };
}
