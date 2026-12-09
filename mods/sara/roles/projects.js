// The projects dialog (overlay role `projects`, design §6.1 and §6.3), one role for five jobs opened from the header's
// project menu: Add project, Add repo, Remove repo, Remove project, Discover and Import snapshot. Each is a short flow: choose with the
// system picker (or scan), tick, and press the one button that writes. The dialog names what it will write before the
// button; every write changes only Sara's registry and snapshot folder (adapters/projects.js), never the owner's files.
//
// The pickers and the scan are host calls: they start directly in a click's `cx.spawn` (or, for Discover's scan, in
// `init`'s first part), never from a queued promise job (CLAUDE.md, mod runtime limits). The rules live in
// core/discover.js and adapters/projects.js; this file holds state and drawing.
import { div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { closeOverlay, notify, openOverlay, pickFiles, pickFolder, setShared, shared } from "herdr";
import { addProject, addProjects, addRepos, discoverScan, importSnapshot, machineZone, previewSnapshot, removeProject, removeRepo, resolveFolder } from "../adapters/projects.js";
import { getWorkspace } from "../adapters/workspace.js";
import { candidateRows, safeText, tidyName } from "../core/discover.js";
import { dismissedAdd, dismissedRemove } from "../core/follow.js";
import { expandHome } from "../core/model.js";
import { formatTime } from "../core/time.js";
import { button, chip, colors, emptyState, icon, segmented } from "../ui/kit.js";

export const MODES = ["add-project", "add-repo", "remove-repo", "remove-project", "discover", "import"];
const SHOWN = 200; // rows drawn, and the only rows a button writes
const thousands = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
const baseName = (p) => p.slice(p.lastIndexOf("/") + 1);

export function openProjects({ mode, projectId = null }) {
  return openOverlay({ mod: "sara", props: { role: "projects", mode, projectId }, kind: "dialog", modal: true, width: 660, height: mode === "remove-repo" || mode === "remove-project" ? 440 : 600 });
}

const TITLES = {
  "add-project": "Add project",
  "add-repo": "Add repo",
  "remove-repo": "Remove repo",
  "remove-project": "Remove project",
  discover: "Discover repos in ~/Projects",
  import: "Import report snapshot",
};

// What `herdr-app check` shows: a Discover result, nothing scanned.
const SAMPLE_ROWS = [
  { root: "/Users/owner/Projects/Harbor/notes-app", hasHandoff: true, updatedMs: Date.UTC(2026, 11, 1, 3, 0), heldBy: null, ticked: true, disabled: false },
  { root: "/Users/owner/Projects/Harbor/api", hasHandoff: true, updatedMs: Date.UTC(2026, 10, 30, 9, 0), heldBy: "Harbor Notes", ticked: false, disabled: true },
  { root: "/Users/owner/Projects/scratch", hasHandoff: false, updatedMs: null, heldBy: null, ticked: false, disabled: false },
];

// "Not done" text for a failed step: a Refused message, the store's conflict with its preview. Cleaned of control and bidi
// characters and clipped to 400, whatever it was built from.
export function reasonOf(e) {
  const text = String(e?.message ?? e);
  return safeText(Array.isArray(e?.preview) && e.preview.length ? `${text} (${e.preview.join(" | ")})` : text, 400);
}

// InputState has no setter, so a new default name is a new state.
function setName(s, value) {
  s.nameInput = InputState.new({ placeholder: "Project name", value });
  s.nameInput.on("change", (_e, cx2) => cx2?.notify?.());
}

// Builds the dialog's state from the open props and the model. Exported so a test builds the state `init` does.
export function prepare(view, props, cx) {
  const s = view.s;
  const host = view.host;
  const checking = host.checking();
  const ws = getWorkspace(host);
  const projects = ws.model.projects;
  const mode = MODES.includes(props?.mode) ? props.mode : "discover";
  const project = projects.find((p) => p.id === props?.projectId) ?? (checking ? projects[0] : null) ?? null;
  Object.assign(s, {
    mode, project, projects, overlay: props?.overlay ?? null, busy: false, error: null,
    rows: [], picked: null, scan: null, nameInput: null, target: "each",
    file: null, preview: null, confirm: null, scanning: null,
  });
  setName(s, "");
  if (checking) {
    s.mode = "discover";
    s.rows = SAMPLE_ROWS;
    s.scan = { visited: 41, maxDirs: 2000, truncated: false };
    return;
  }
  if (mode === "discover") scan(view, cx);
}

const currentRows = (s) => s.rows.slice(0, SHOWN);
const ticked = (s) => currentRows(s).filter((r) => r.ticked && !r.disabled);

// Scans ~/Projects. The first host call starts here, in this call (a task's first part), not in a queued job.
function scan(view, cx) {
  const s = view.s;
  const host = view.host;
  if (s.busy) return;
  s.busy = true;
  s.error = null;
  s.rows = [];
  s.scanning = discoverScan(host).then(
    (r) => {
      s.rows = candidateRows(r.items, getWorkspace(host).model.projects, host.home());
      s.scan = { visited: r.visited, maxDirs: r.maxDirs, truncated: r.truncated };
    },
    (e) => {
      s.error = reasonOf(e);
    },
  ).then(() => {
    s.busy = false;
  });
  // the re-render after the scan needs a cx of its own: this task only waits on the promise, it starts no host call
  cx?.spawn?.(async (cx2) => {
    await s.scanning;
    cx2.notify?.();
  });
}

// One guarded step: a second press while it runs does nothing, a failure stays in the dialog with its reason.
async function step(view, cx, fn) {
  const s = view.s;
  if (s.busy) return false;
  s.busy = true;
  s.error = null;
  cx?.notify?.();
  let ok = false;
  try {
    await fn();
    ok = true;
  } catch (e) {
    s.error = reasonOf(e);
  }
  s.busy = false;
  cx?.notify?.();
  return ok;
}

function finish(view, title, body) {
  notify({ title, body, level: "success" });
  if (view.s.overlay) closeOverlay(view.s.overlay);
}

// Choose folder → what it is. A repo (or one of its worktrees) is its main checkout; any other folder lists the main
// checkouts inside it, those with a HANDOFF.md ticked.
export async function chooseFolder(view, cx) {
  const s = view.s;
  const host = view.host;
  await step(view, cx, async () => {
    const dir = await pickFolder({ prompt: "Choose" });
    if (dir === null || dir === undefined) return;
    const r = await resolveFolder(host, dir);
    const projects = getWorkspace(host).model.projects;
    s.picked = r;
    s.scan = r.kind === "workspace" ? { visited: r.visited, maxDirs: r.maxDirs, truncated: r.truncated } : null;
    s.rows = candidateRows(r.kind === "repo" ? [{ root: r.mainCheckout, hasHandoff: true, updatedMs: null }] : r.candidates, projects, host.home());
    if (r.kind === "repo") s.rows[0].ticked = !s.rows[0].disabled; // the one repo is the whole point of the pick
    setName(s, tidyName(baseName(r.kind === "repo" ? r.mainCheckout : r.picked)));
  });
}

// The button that writes.
export async function submit(view, cx) {
  const s = view.s;
  const host = view.host;
  const roots = ticked(s).map((r) => r.root);
  if (roots.length === 0) {
    s.error = "Tick at least one repo.";
    cx?.notify?.();
    return;
  }
  const name = String(s.nameInput?.value?.() ?? "");
  let done = null;
  const ok = await step(view, cx, async () => {
    if (s.mode === "discover" && s.target === "each") {
      const added = await addProjects(host, roots); // one registry update: all of them, or none
      done = [`Added ${added.length} project${added.length === 1 ? "" : "s"}`, safeText(added.map((p) => p.name).join(", "), 200)];
    } else if (s.mode === "add-project" || (s.mode === "discover" && s.target === "new")) {
      const p = await addProject(host, { name, workspaceFolder: s.picked?.kind === "workspace" ? s.picked.picked : null, repos: roots });
      done = [`Added ${p.name}`, `${p.repos.length} repo${p.repos.length === 1 ? "" : "s"}`];
    } else {
      await addRepos(host, s.project.id, roots); // one registry update: all of them, or none
      done = [`Added to ${s.project.name}`, `${roots.length} repo${roots.length === 1 ? "" : "s"}`];
    }
  });
  if (ok && done) {
    undismiss(roots);
    finish(view, done[0], done[1]);
  }
}

// SA-35: a project removed by hand is not added back by following; a repo added by hand again is followed again.
const dismissedNow = () => (Array.isArray(shared("sara.dismissed")) ? shared("sara.dismissed") : []);
function undismiss(roots) {
  const list = dismissedNow();
  const next = dismissedRemove(list, roots);
  if (next.length !== list.length) setShared("sara.dismissed", next);
}

export async function removeProjectConfirmed(view, cx) {
  const s = view.s;
  if (!s.project) return;
  const ok = await step(view, cx, () => removeProject(view.host, s.project.id));
  if (!ok) return;
  // the views fall back to the first project; the selection follows, so the Inspector does too
  const home = view.host.home();
  setShared("sara.dismissed", dismissedAdd(dismissedNow(), (s.project.repos ?? []).filter((r) => !r.machine).map((r) => expandHome(r.root, home))));
  const sel = shared("sara.sel");
  if (sel?.projectId === s.project.id) setShared("sara.sel", { ...sel, projectId: null, taskKey: null });
  finish(view, `Removed ${s.project.name}`, "from Sara (registry only)");
}

export async function removeConfirmed(view, cx) {
  const s = view.s;
  if (!s.confirm) return;
  const ok = await step(view, cx, () => removeRepo(view.host, s.project.id, s.confirm.id));
  if (ok && !s.confirm.machine) setShared("sara.dismissed", dismissedAdd(dismissedNow(), [expandHome(s.confirm.root, view.host.home())]));
  if (ok) finish(view, `Removed ${s.confirm.label}`, `from ${s.project.name} (registry only)`);
}

export async function chooseSnapshot(view, cx) {
  const s = view.s;
  await step(view, cx, async () => {
    const files = await pickFiles({ prompt: "Import", multiple: false });
    if (!files || files.length === 0) return;
    s.file = files[0];
    s.preview = null;
    s.preview = await previewSnapshot(view.host, s.file);
  });
}

async function importConfirmed(view, cx) {
  const s = view.s;
  if (!s.preview || !s.project) return;
  const ok = await step(view, cx, () => importSnapshot(view.host, s.project.id, s.file));
  if (ok) finish(view, "Snapshot imported", `${s.preview.name} is now ${s.project.name}'s report snapshot`);
}

const close = (view) => view.s.overlay && closeOverlay(view.s.overlay);
const spawned = (fn) => (_e, cx) => cx.spawn(async (cx2) => fn(cx2)); // a click's cx is not kept across the awaits

// ---- drawing ----

const label = (c, text) => div().text_size(11).font_semibold().text_color(c.quiet).child(text);
const line = (c, text, tone = "body") => div().text_size(12).text_color(c[tone]).child(text);
// A folder path on screen: cleaned (the registry's own rules keep control and bidi characters out already) and clipped.
const shownPath = (p) => safeText(p, 300);
// A line made from a file's own text: cleaned, at most 120 characters, one row.
const fileLine = (c, text, tone = "body") => div().text_size(12).text_color(c[tone]).truncate().child(safeText(text, 120));

function tickBox(c, on, disabled) {
  return div().size(16).flex_none().rounded(4).border(1).border_color(on ? c.cobalt : c.line).bg(on ? c.cobalt : c.card).opacity(disabled ? 0.45 : 1)
    .flex().items_center().justify_center().when(on, (el) => el.child(icon("check", { size: 12, color: "#ffffff" })));
}

function candidateList(view, c, offsetMin) {
  const s = view.s;
  const rows = currentRows(s);
  return v_flex().id("sara-projects-rows").flex_1().min_h_0().gap(4).overflow_y_scrollbar()
    .children(
      rows.map((r, i) =>
        h_flex().id(`sara-projects-row-${i}`).gap(8).items_center().px(8).py(5).rounded(6).bg(c.panel).border(1).border_color(r.ticked ? c.cobalt : c.lineSoft)
          .when(!r.disabled, (el) => el.cursor_pointer().on_click((_e, cx) => {
            r.ticked = !r.ticked;
            cx.notify();
          }))
          .child(tickBox(c, r.ticked, r.disabled))
          .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.ink).child(r.root))
          .child(
            r.heldBy !== null
              ? chip({ text: `held by ${r.heldBy}`, tone: "amber" })
              : r.hasHandoff
                ? chip({ text: r.updatedMs == null ? "HANDOFF.md" : `HANDOFF.md · ${formatTime(r.updatedMs, offsetMin, "D MMM HH:mm")}`, tone: "mint" })
                : chip({ text: "no HANDOFF.md" }),
          ),
      ),
    )
    .when(s.rows.length > SHOWN, (el) => el.child(line(c, `+${thousands(s.rows.length - SHOWN)} more not shown; only the rows above are written`, "amber")));
}

function scanNote(c, s) {
  if (!s.scan) return null;
  const { visited, maxDirs, truncated } = s.scan;
  return v_flex().gap(2)
    .child(line(c, `Looked in ${thousands(visited)} / ${thousands(maxDirs)} folders, up to 3 levels down; worktrees are not listed and links are not followed.`, "quiet"))
    .when(truncated, (el) => el.child(line(c, "Stopped at the folder cap: some folders were not looked at. Choose a narrower folder to see them.", "amber")));
}

function nameField(c, view) {
  return h_flex().gap(10).items_center()
    .child(div().w(92).flex_none().text_size(12).text_color(c.quiet).child("Project name"))
    .child(div().flex_1().min_w_0().child(Input.new(view.s.nameInput).w_full()));
}

function renderCandidates(view, c, { choose, pickLabel, buttonLabel, name }) {
  const s = view.s;
  const offset = s.project?.tz?.offsetMin ?? machineZone(view.host).offsetMin;
  const n = ticked(s).length;
  const empty = s.rows.length === 0;
  const parent = choose ? (s.picked?.parentRepo ?? null) : null;
  return v_flex().flex_1().min_h_0().gap(10)
    .when(choose, (el) =>
      el.child(
        h_flex().gap(8).items_center()
          .child(button({ id: "sara-projects-choose", label: s.picked ? "Choose another folder…" : pickLabel, primary: !s.picked, disabled: s.busy, onClick: spawned((cx2) => chooseFolder(view, cx2)) }))
          .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.body).child(s.picked ? (s.picked.kind === "repo" ? `${s.picked.picked}${s.picked.picked !== s.picked.mainCheckout ? ` → main checkout ${s.picked.mainCheckout}` : ""}` : s.picked.picked) : "")),
      ),
    )
    // SA-19 M6: a plain folder inside a repo would add that repo, so the dialog says so before the button does
    .when(parent !== null, (el) => el.child(line(c, `${shownPath(parent.picked)} is inside the git repo at ${shownPath(parent.top)}. Sara would add ${shownPath(parent.top)}.`, "amber")))
    .when(s.picked?.kind === "repo" || s.picked?.kind === "workspace" || !choose, (el) =>
      el.child(label(c, empty ? (s.busy ? "Looking…" : "No main checkout found") : `Main checkouts · ${n} of ${Math.min(s.rows.length, SHOWN)} ticked`))
        .when(!empty, (e2) => e2.child(candidateList(view, c, offset)))
        .when(s.scan !== null, (e2) => e2.child(scanNote(c, s))),
    )
    .when(name && (s.picked || !choose), (el) => el.child(nameField(c, view)))
    .child(h_flex().gap(8).justify_end()
      .child(button({ id: "sara-projects-cancel", label: "Cancel", onClick: () => close(view) }))
      .child(button({ id: "sara-projects-go", label: s.busy ? "Working…" : parent !== null && n === 1 ? `Add ${shownPath(parent.top)}` : buttonLabel(n), primary: true, disabled: s.busy || n === 0 || (name && String(s.nameInput?.value?.() ?? "").trim() === ""), onClick: spawned((cx2) => submit(view, cx2)) })));
}

function renderRemove(view, c) {
  const s = view.s;
  if (s.confirm) {
    return v_flex().flex_1().min_h_0().gap(10)
      .child(div().text_size(13).font_semibold().text_color(c.ink).child(`Remove ${s.confirm.label} from ${s.project.name}?`))
      .child(line(c, s.confirm.root))
      .child(line(c, "Registry only: the folder, its worktrees and its files stay where they are. The repo can be added back later."))
      .child(div().flex_1())
      .child(h_flex().gap(8).justify_end()
        .child(button({ id: "sara-projects-back", label: "Back", disabled: s.busy, onClick: (_e, cx) => { s.confirm = null; s.error = null; cx.notify(); } }))
        .child(button({ id: "sara-projects-remove", label: s.busy ? "Working…" : "Remove repo", primary: true, disabled: s.busy, onClick: spawned((cx2) => removeConfirmed(view, cx2)) })));
  }
  const repos = s.project?.repos ?? [];
  return v_flex().flex_1().min_h_0().gap(10)
    .child(label(c, `Repos in ${s.project?.name ?? ""} · ${repos.length}`))
    .child(
      v_flex().id("sara-projects-repos").flex_1().min_h_0().gap(4).overflow_y_scrollbar().children(
        repos.map((r) =>
          h_flex().id(`sara-projects-repo-${r.id}`).gap(8).items_center().px(8).py(5).rounded(6).bg(c.panel).border(1).border_color(c.lineSoft)
            .child(div().w(120).flex_none().truncate().text_size(12).font_semibold().text_color(c.ink).child(r.label))
            .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.body).child(r.root))
            .child(button({ id: `sara-projects-rm-${r.id}`, label: "Remove…", disabled: repos.length <= 1, onClick: (_e, cx) => { s.confirm = { id: r.id, label: r.label, root: r.root, machine: r.machine ?? null }; cx.notify(); } })),
        ),
      ),
    )
    .when(repos.length <= 1, (el) => el.child(line(c, "A project keeps at least one repo, so its only repo cannot be removed.", "quiet")))
    .child(h_flex().justify_end().child(button({ id: "sara-projects-cancel", label: "Close", onClick: () => close(view) })));
}

function renderRemoveProject(view, c) {
  const s = view.s;
  const repos = s.project.repos ?? [];
  return v_flex().flex_1().min_h_0().gap(10)
    .child(div().text_size(13).font_semibold().text_color(c.ink).child(`Remove ${s.project.name} from Sara?`))
    .child(label(c, `Its repos · ${repos.length}`))
    .child(v_flex().id("sara-projects-rp-repos").max_h(200).gap(4).overflow_y_scrollbar().children(repos.map((r) => line(c, shownPath(r.root)))))
    .child(line(c, "Registry only: the repos, their worktrees and their files stay where they are. Sara keeps its records for the project (dates, decisions, briefs). A project added later under the same name, even from another repo, picks them up."))
    .child(div().flex_1())
    .child(h_flex().gap(8).justify_end()
      .child(button({ id: "sara-projects-cancel", label: "Cancel", disabled: s.busy, onClick: () => close(view) }))
      .child(button({ id: "sara-projects-remove", label: s.busy ? "Working…" : "Remove project", primary: true, disabled: s.busy, onClick: spawned((cx2) => removeProjectConfirmed(view, cx2)) })));
}

function renderImport(view, c) {
  const s = view.s;
  const p = s.preview;
  return v_flex().flex_1().min_h_0().gap(10)
    .child(line(c, `Choose a ${"`sara.snapshot/1`"} JSON file made by scripts/import-report.mjs. It is checked, then copied into Sara's own snapshot folder; the original is not changed.`))
    .child(
      h_flex().gap(8).items_center()
        .child(button({ id: "sara-projects-choose", label: s.file ? "Choose another file…" : "Choose file…", primary: !s.file, disabled: s.busy, onClick: spawned((cx2) => chooseSnapshot(view, cx2)) }))
        .child(div().flex_1().min_w_0().truncate().text_size(12).text_color(c.body).child(s.file ?? "")),
    )
    .when(p !== null, (el) =>
      el.child(
        v_flex().gap(4).p(10).rounded(6).bg(c.panel).border(1).border_color(c.line)
          .child(fileLine(c, `Project ${p.project} · as of ${p.asOf}`, "ink"))
          .child(fileLine(c, `${thousands(p.tasks)} tasks · ${thousands(p.groups)} groups · ${thousands(p.bytes)} / ${thousands(1024 * 1024)} bytes`))
          .child(fileLine(c, `Saved as ${p.name}`))
          .when(s.project?.id !== p.project, (e2) => e2.child(fileLine(c, `This snapshot is for ${p.project}; it cannot be imported into ${s.project?.name ?? "this project"}.`, "red"))),
      ),
    )
    .child(div().flex_1())
    .child(h_flex().gap(8).justify_end()
      .child(button({ id: "sara-projects-cancel", label: "Cancel", onClick: () => close(view) }))
      .child(button({ id: "sara-projects-go", label: s.busy ? "Working…" : `Import into ${s.project?.name ?? "project"}`, primary: true, disabled: s.busy || p === null || s.project?.id !== p?.project, onClick: spawned((cx2) => importConfirmed(view, cx2)) })));
}

export default {
  init(view, props, cx) {
    prepare(view, props, cx);
  },

  render(view) {
    const c = colors();
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps the held-by chips current
    const s = view.s;
    if (!s.mode) return emptyState("Projects", { on: "card" });
    const needsProject = s.mode === "add-repo" || s.mode === "remove-repo" || s.mode === "remove-project" || s.mode === "import";
    let body;
    if (needsProject && !s.project) body = emptyState("Select a project first", { on: "card" });
    else if (s.mode === "remove-repo") body = renderRemove(view, c);
    else if (s.mode === "remove-project") body = renderRemoveProject(view, c);
    else if (s.mode === "import") body = renderImport(view, c);
    else if (s.mode === "add-project") body = renderCandidates(view, c, { choose: true, pickLabel: "Choose folder…", buttonLabel: (n) => `Add project with ${n} repo${n === 1 ? "" : "s"}`, name: true });
    else if (s.mode === "add-repo") body = renderCandidates(view, c, { choose: true, pickLabel: "Choose folder…", buttonLabel: (n) => `Add ${n} repo${n === 1 ? "" : "s"} to ${s.project.name}`, name: false });
    else {
      const each = s.target === "each" || (s.target === "current" && !s.project);
      const asNew = s.target === "new";
      body = v_flex().flex_1().min_h_0().gap(10)
        .child(
          h_flex().gap(8).items_center()
            .child(label(c, "Add the ticked repos to"))
            .child(segmented({
              id: "sara-projects-target",
              items: [{ id: "each", label: "A project each" }, { id: "new", label: "One new project" }, ...(s.project ? [{ id: "current", label: s.project.name }] : [])],
              active: each ? "each" : s.target,
              onPick: (id, cx) => { s.target = id; cx.notify(); },
            }))
            .child(div().flex_1())
            .child(button({ id: "sara-projects-rescan", label: "Rescan", disabled: s.busy, onClick: (_e, cx) => scan(view, cx) })),
        )
        .child(renderCandidates(view, c, { choose: false, pickLabel: "", buttonLabel: (n) => (each ? `Add ${n} project${n === 1 ? "" : "s"}` : asNew ? `Add new project with ${n} repo${n === 1 ? "" : "s"}` : `Add ${n} repo${n === 1 ? "" : "s"} to ${s.project.name}`), name: asNew }));
    }
    return v_flex().size_full().bg(c.card).p(16).gap(12)
      .child(div().text_size(15).font_semibold().text_color(c.ink).child(TITLES[s.mode]))
      .child(body)
      .when(s.error !== null, (el) => el.child(div().text_size(12).text_color(c.red).child(`Not done: ${s.error}`)));
  },
};
