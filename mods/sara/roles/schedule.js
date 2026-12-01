// The schedule form (overlay role `schedule`, design §7: Edit schedule): planned start and finish, earliest start and
// dependencies of one task. It writes only to Sara's store, through `store.update`, never to a repo. The rules live in
// core/schedule-form.js; this file holds the inputs and the save. A save that finds the file changed again shows the
// notice with its preview and writes nothing. After a save the workspace is refreshed so every view sees it at once.
import { div } from "gpui-kit";
import { Input, InputState, h_flex, v_flex } from "gpui-base";
import { closeOverlay, notify, openOverlay } from "herdr";
import { getWorkspace } from "../adapters/workspace.js";
import { buildGraph } from "../core/deps.js";
import { MAX_DEPS, applySchedule, parseDeps, scheduleDefaults, validateSchedule } from "../core/schedule-form.js";
import { clipTitle } from "./inspector/summary.js";
import { offsetLabel } from "../core/time.js";
import { button, chip, colors, emptyState } from "../ui/kit.js";

export function openSchedule({ projectId, taskKey }) {
  return openOverlay({ mod: "sara", props: { role: "schedule", projectId, taskKey }, kind: "dialog", modal: true, width: 580, height: 540 });
}

const FIELDS = [
  ["plannedStart", "Planned start", "YYYY-MM-DD HH:mm"],
  ["plannedFinish", "Planned finish", "YYYY-MM-DD HH:mm"],
  ["earliestStart", "Earliest start", "YYYY-MM-DD HH:mm"],
  ["deps", "Depends on", "A-1, A-2"],
];

// What the form says now. `deps` is left out until the owner has touched the field (its change event), so a task keeps
// the dependencies its plan names unless the owner decides otherwise (a store entry outranks the plan). A touched field
// is written even when it reads as the plan's own ids: that is how a partly read plan cell is confirmed. "Use the
// plan's dependencies" sends null, which removes the task's store entry.
export function formOf(s) {
  const value = (k) => String(s.inputs[k].value());
  const form = { plannedStart: value("plannedStart"), plannedFinish: value("plannedFinish"), earliestStart: value("earliestStart") };
  if (s.usePlan) form.deps = null;
  else if (s.depsTouched) form.deps = value("deps");
  return form;
}

export function prepare(view, props) {
  const s = view.s;
  const host = view.host;
  const ws = getWorkspace(host);
  const checking = host.checking();
  const projects = ws.model.projects;
  const project = projects.find((p) => p.id === props?.projectId) ?? (checking ? projects[0] : null) ?? null;
  const task = project?.tasks.find((t) => t.key === props?.taskKey) ?? (checking ? (project?.tasks.find((t) => t.id === "UI-3") ?? project?.tasks[0]) : null) ?? null;
  Object.assign(s, { project, task, overlay: props?.overlay ?? null, busy: false, saved: false, error: null, conflict: null, inputs: null, depsTouched: false, usePlan: false, graph: null, graphFor: null });
  if (!project || !task) return;
  const off = project.tz?.offsetMin ?? 0;
  // Everything the form shows is in the model (the planned dates too), so it is filled here, before the first render.
  const start = scheduleDefaults(task, off);
  s.inputs = {};
  for (const [key, , placeholder] of FIELDS) {
    s.inputs[key] = InputState.new({ placeholder, value: start[key] });
    s.inputs[key].on("change", (_e, cx2) => {
      if (key === "deps") Object.assign(s, { depsTouched: true, usePlan: false }); // typing takes the list over again
      cx2?.notify?.();
    });
  }
}

// → {form, check} for the project as the model has it now.
function evaluate(view) {
  const s = view.s;
  const ws = getWorkspace(view.host);
  const project = ws.model.projects.find((p) => p.id === s.project.id) ?? s.project;
  if (s.graphFor !== project) {
    s.graph = buildGraph(project.tasks.flatMap((t) => t.deps.map((d) => [d.id, t.id])));
    s.known = project.tasks.map((t) => t.id);
    s.graphFor = project;
  }
  const form = formOf(s);
  const check = validateSchedule(form, s.graph, s.task.id, { offsetMin: project.tz?.offsetMin ?? 0, known: s.known });
  return { project, form, check };
}

// Saves through the store's guarded update. A `{conflict}` (the file changed again) is shown with its preview and
// nothing is overwritten; the owner can press Save again, which re-reads the file.
export async function save(view, cx) {
  const s = view.s;
  const host = view.host;
  const ws = getWorkspace(host);
  if (s.busy || s.saved || !s.inputs || !ws.store) return;
  const { project, form, check } = evaluate(view);
  s.error = null;
  s.conflict = null;
  if (!check.ok) {
    s.error = check.errors[0];
    return;
  }
  s.busy = true;
  cx?.notify?.();
  const offsetMin = project.tz?.offsetMin ?? 0;
  try {
    await ws.store.update(project.id, (overlay) => applySchedule(overlay, s.task.id, form, { offsetMin }));
    s.saved = true;
    await ws.refresh(project.id); // the poll's signature covers repos only (SA-6 review m6)
    notify({ title: "Schedule saved", body: `${s.task.id} · ${project.name}`, level: "success" });
    if (s.overlay) closeOverlay(s.overlay);
  } catch (e) {
    if (e?.conflict) s.conflict = { message: String(e.message ?? "changed while saving"), preview: Array.isArray(e.preview) ? e.preview.map(String) : [] };
    else s.error = e?.refusal ? e.message : `Not saved: ${String(e?.message ?? e)}`; // a refusal is already a whole sentence
  }
  s.busy = false;
  cx?.notify?.();
}

const close = (view) => view.s.overlay && closeOverlay(view.s.overlay);

export default {
  init(view, props) {
    prepare(view, props);
  },

  render(view) {
    const c = colors();
    const s = view.s;
    if (!s.project || !s.task || !s.inputs) return emptyState("Select a task first", { on: "card" });
    const { project, form, check } = evaluate(view);
    const off = project.tz?.offsetMin ?? 0;
    const planSource = s.task.deps[0]?.source ?? null;
    const typedDeps = parseDeps(String(s.inputs.deps.value()));
    const hint = {
      plannedStart: "The owner's plan for when work starts. Actual times still come from the HANDOFF.",
      plannedFinish: "Not before the planned start.",
      earliestStart: "The task must not start before this (shown as 'or later' in the Gantt).",
      deps: form.deps === null
        ? "Saving removes this task's entry from Sara's store, so it follows its plan again."
        : form.deps === undefined
        ? `Unchanged: ${s.task.deps.length ? `read from the ${planSource}` : "none known"}. Edit the list to take it over in Sara's store.`
        : `${typedDeps.ids.length} / ${MAX_DEPS} ids. Saved in Sara's store; it outranks the plan and the title.`,
    };
    const row = ([key, label]) =>
      v_flex().gap(3)
        .child(h_flex().gap(10).items_center().child(div().w(110).flex_none().text_size(12).text_color(c.quiet).child(label)).child(div().flex_1().min_w_0().child(Input.new(s.inputs[key]).w_full())))
        .child(div().pl(120).text_size(11).text_color(c.quiet).child(hint[key]))
        .when(key === "deps", (el) =>
          el.child(h_flex().pl(120).child(button({ id: "sara-schedule-use-plan", label: "Use the plan's dependencies", onClick: (_e, cx) => { s.usePlan = true; s.depsTouched = false; cx?.notify?.(); } }))),
        );
    return v_flex().size_full().bg(c.card).p(16).gap(12)
      .child(div().truncate().text_size(15).font_semibold().text_color(c.ink).child(`Edit schedule · ${s.task.id} · ${clipTitle(s.task.title)}`))
      .child(h_flex().gap(8).items_center().child(chip({ text: `${offsetLabel(off)} · fixed offset, no DST`, tone: "neutral" })).child(div().text_size(11).text_color(c.quiet).child("A date without an offset is read in this offset. Saved to Sara's store only; no repo file is written.")))
      .child(v_flex().id("sara-schedule-fields").flex_1().min_h_0().gap(10).overflow_y_scrollbar().children(FIELDS.map(row)))
      .when(!check.ok, (el) => el.child(v_flex().gap(2).children(check.errors.map((e) => div().text_size(12).text_color(c.red).child(e)))))
      .when(s.conflict !== null, (el) =>
        el.child(
          v_flex().gap(3).p(10).rounded(6).bg(`${c.amber}22`).border(1).border_color(c.amber)
            .child(div().text_size(12).font_semibold().text_color(c.amber).child("Not saved: the schedule file changed while saving. Nothing was overwritten."))
            .children(s.conflict.preview.map((l) => div().text_size(11).text_color(c.body).child(l)))
            .child(div().text_size(11).text_color(c.body).child("Press Save to try again; it reads the file as it is now.")),
        ),
      )
      .when(s.error !== null && check.ok, (el) => el.child(div().text_size(12).text_color(c.red).child(s.error)))
      .child(
        h_flex().gap(8).items_center().justify_end()
          .child(button({ id: "sara-schedule-cancel", label: "Cancel", onClick: () => close(view) }))
          .child(button({
            id: "sara-schedule-save", label: s.busy ? "Saving…" : "Save", primary: true,
            disabled: !check.ok || s.busy || s.saved || view.host.checking(),
            onClick: (_e, cx) => cx.spawn(async (cx2) => save(view, cx2)), // a click's cx is not kept across the awaits
          })),
      );
  },
};
