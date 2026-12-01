// The confirmation overlay (role `confirm`): props {title, lines, confirmLabel, op}. Every write, send or Link goes
// through it: it names its target, and `op` runs only when Confirm is pressed, through adapters/ops.js. The dialog stays
// open when the op fails and says why; it closes itself after a success.
import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { closeOverlay, notify, openOverlay } from "herdr";
import { performOp } from "../adapters/ops.js";
import { button, colors } from "../ui/kit.js";

// What the primary button says while the op runs.
const WORKING = { link: "Linking…" };

export function openConfirm({ title, lines, confirmLabel, op }) {
  return openOverlay({ mod: "sara", props: { role: "confirm", title, lines, confirmLabel, op }, kind: "dialog", modal: true, width: 540 });
}

// What `herdr-app check` shows: no props, no op.
const SAMPLE = { title: "Link t3 to UI-3", lines: ["Terminal t3 · Harbor / UI-3 · this Mac", "Adds labels sara.project=harbor · sara.task=UI-3 · sara.binding=<a new id>"], confirmLabel: "Link t3 to UI-3", op: null };

export function prepare(view, props) {
  const p = props && typeof props.title === "string" ? props : SAMPLE;
  Object.assign(view.s, {
    title: p.title,
    lines: Array.isArray(p.lines) ? p.lines.map(String) : [],
    confirmLabel: typeof p.confirmLabel === "string" ? p.confirmLabel : "Confirm",
    op: p.op ?? null,
    overlay: props?.overlay ?? null,
    busy: false,
    result: null,
  });
}

// Runs the op once. A second press while it runs, or after it succeeded, does nothing.
export async function confirmOp(view, cx) {
  const s = view.s;
  if (s.busy || s.result?.ok || !s.op) return;
  s.busy = true;
  cx?.notify?.();
  s.result = await performOp(view.host, s.op);
  s.busy = false;
  if (s.result.ok) {
    notify({ title: s.title, body: "Done.", level: "success" });
    if (s.overlay) closeOverlay(s.overlay);
  }
  cx?.notify?.();
}

// While a launch or an op runs, Escape must not take the dialog with it (Herdr cancels a closed view's tasks after
// 250 ms, which could leave a Claude started and never bound). Sara has no Escape handler of its own that closes
// anything; this one stops the key from travelling on while busy, and does nothing otherwise. Whether Herdr's modal
// still closes on Escape is unmeasured (O-3): if it does, an unbound Claude shows up as an inferred session that the
// Inspector offers for linking. Shared with roles/launch.js.
export function onKey(view, event, cx) {
  if (view.s.busy && (event?.key === "escape" || event?.keystroke === "escape")) cx?.stop_propagation?.();
}

export default {
  init(view, props) {
    prepare(view, props);
  },

  render(view) {
    const c = colors();
    const s = view.s;
    return v_flex().size_full().bg(c.card).p(16).gap(12).on_key_down((e, cx) => onKey(view, e, cx))
      .child(div().text_size(15).font_semibold().text_color(c.ink).child(s.title))
      .child(v_flex().id("sara-confirm-lines").flex_1().min_h_0().gap(6).overflow_y_scrollbar().children(s.lines.map((l) => div().text_size(12).text_color(c.body).child(l))))
      .when(s.busy, (el) => el.child(div().text_size(12).text_color(c.quiet).child("Keep this open until it finishes (a few seconds).")))
      .when(s.result && !s.result.ok, (el) => el.child(div().text_size(12).text_color(c.red).child(`Not done: ${s.result.reason}`)))
      .child(
        h_flex().gap(8).justify_end()
          .child(button({ id: "sara-confirm-cancel", label: "Cancel", disabled: s.busy, onClick: () => s.overlay && closeOverlay(s.overlay) }))
          .child(button({
            id: "sara-confirm-go", label: s.busy ? (WORKING[s.op?.type] ?? "Working…") : s.confirmLabel, primary: true, disabled: s.busy || !s.op,
            onClick: (_e, cx) => cx.spawn(async (cx2) => confirmOp(view, cx2)), // a click's cx is not kept across the await
          })),
      );
  },
};
