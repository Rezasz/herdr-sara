// The one label rule for a Sara binding, used by the Sessions view (core/sessions.js, which also checks the binding's
// status, address and machine) and by the send gate (adapters/send.js, which re-exports it for launch.js). Pure.
//
// The terminal still carries the labels Sara set when it bound it: `sara.binding` is the identity, `sara.project` and
// `sara.task` must agree (a project binding has no task label), and every entry the binding recorded in `labels` is
// there with the same value. A binding without an id matches nothing.
export function labelsMatch(labels, binding) {
  const l = labels && typeof labels === "object" ? labels : {};
  if (!binding || typeof binding.id !== "string" || binding.id === "") return false;
  if (l["sara.binding"] !== binding.id || l["sara.project"] !== binding.projectId) return false;
  if ((l["sara.task"] ?? null) !== (binding.taskId ?? null)) return false;
  const want = binding.labels && typeof binding.labels === "object" ? binding.labels : {};
  return Object.entries(want).every(([k, v]) => l[k] === v);
}
