// The Files view's "Prepare handoff from selected lines" (design §7; D13 risk class 2), drawn in the viewer's selection
// row (roles/files/viewer.js) as `(view, cx, ctx) → element`, where ctx = {project, repo, path, version, selection}:
// `selection` is view.s.selection = {path, from, to} (1-based, inclusive) or null, and `version` is
// view.s.selectionVersion: {kind: "working"}, or {kind: "base", label, ref} with `ref` the commit the lines were read
// from.
//
// The button is enabled on a selection whose path is not sensitive (the project's globs and the defaults). Its click
// hands the Prepare handoff dialog (roles/handoff.js: an overlay, another copy of the mod, which cannot read this copy's
// view.s) exactly the selected lines of the text this view shows, and nothing around them; the lines must come from the
// file and the version the selection names. Nothing here does IO: the click opens the overlay and nothing more.
import { notify, shared } from "herdr";
import { selectedLines } from "../../core/handoff-draft.js";
import { isSensitive } from "../../core/paths.js";
import { button } from "../../ui/kit.js";
import { openHandoff } from "../handoff.js";

const errorName = (e) => (e && typeof e.name === "string" && e.name ? e.name : "Error");

// The selected lines of the file the view shows, as the dialog takes them: `first` says which file line the text starts
// at. → {ok: true, excerpt} | {ok: false, reason}
export function excerptOf(file, selection, version) {
  if (!selection || !file || file.state !== "text" || typeof file.text !== "string" || file.path !== selection.path) {
    return { ok: false, reason: "The file shown changed: select the lines again." };
  }
  const kind = version?.kind === "working" || version?.kind === "base" ? version.kind : null;
  if (kind === null || file.version !== kind) return { ok: false, reason: "These lines are not from the version shown: select them again." };
  const text = selectedLines(file.text, selection.from, selection.to);
  if (text === null) return { ok: false, reason: "The selected lines are not in the text shown: select them again." };
  const v = kind === "working" ? { kind: "working" } : { kind: "base", label: version.label, ref: version.ref };
  return { ok: true, excerpt: { path: selection.path, from: selection.from, to: selection.to, first: selection.from, text, version: v } };
}

// The selected task when it belongs to this project (the Files view shows the selected project's checkouts).
function taskKeyOf(project) {
  const sel = shared("sara.sel");
  const key = sel?.projectId === project.id && typeof sel?.taskKey === "string" ? sel.taskKey : null;
  return key && Array.isArray(project.tasks) && project.tasks.some((t) => t?.key === key) ? key : null;
}

export default function handoffSection(view, _cx, ctx) {
  const { project = null, repo = null, selection = null, version = null } = ctx ?? {};
  const enabled =
    selection != null && typeof selection.path === "string" && typeof project?.id === "string" && repo != null && !isSensitive(selection.path, project.sensitive);
  return button({
    id: "sara-files-handoff",
    label: "Prepare handoff",
    disabled: !enabled,
    onClick: () => {
      const picked = excerptOf(view.s.file, selection, version);
      if (!picked.ok) {
        notify({ title: "Prepare handoff", body: picked.reason, level: "warning" });
        return;
      }
      try {
        openHandoff({ projectId: project.id, taskKey: taskKeyOf(project), excerpts: [picked.excerpt], repo: { root: repo.root, machine: repo.machine ?? null } });
      } catch (e) {
        if (view.host.checking()) throw e;
        // the error's name only: its words could echo the props, which hold the selected lines
        notify({ title: "Prepare handoff failed", body: `The dialog did not open (${errorName(e)}).`, level: "error" });
      }
    },
  });
}
