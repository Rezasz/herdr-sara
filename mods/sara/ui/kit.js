// Sara's GPUI kit: the buttons, chips, segmented control, source banner, empty state and icons every role uses.
// Colours come from tokens.js and are read at render time, so an appearance switch repaints at once.
import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { settings } from "herdr";
import { asOfLabel, pickTokens, tokens } from "./tokens.js";

// The palette follows the app's appearance setting (D8). theme().background can't decide it: the layout root
// overrides that colour, so it always reads dark.
export function colors() {
  return pickTokens(settings());
}

// App bar, WBS, dock and terminal are black in both themes, so their text always uses the dark set.
export function chromeColors() {
  return tokens(true);
}

// Controls inside a `window_drag` block opt out of dragging the window by stopping the press.
export const noDrag = (el) => el.on_mouse_down("left", (_e, cx) => cx.stop_propagation());

export function button({ id, label, primary = false, disabled = false, onClick }) {
  const c = colors();
  const el = noDrag(
    h_flex().id(id).h(28).px(12).flex_none().items_center().justify_center().rounded(6).text_size(12).font_medium()
      .border(1).border_color(primary ? c.cobalt : c.line).bg(primary ? c.cobalt : c.card)
      .text_color(primary ? "#ffffff" : c.ink).child(label),
  );
  if (disabled) return el.opacity(0.45);
  return el.cursor_pointer().hover((s) => s.opacity(0.88)).on_click((e, cx) => onClick?.(e, cx));
}

// tone ∈ neutral|amber|cobalt|mint|red|cyan|violet; text and border take the tone, the fill is a wash of it.
export function chip({ text, tone = "neutral" }) {
  const c = colors();
  const fg = { neutral: c.gray, amber: c.amber, cobalt: c.blue, mint: c.mint, red: c.red, cyan: c.cyan, violet: c.violet }[tone] ?? c.gray;
  // The neutral text is the body colour, not its own gray: gray on its own wash is 4.05:1 on the light card, below 4.5:1.
  const ink = fg === c.gray ? c.body : fg;
  return h_flex().h(20).px(8).flex_none().items_center().rounded(10).text_size(11).font_medium()
    .border(1).border_color(`${fg}${c.edge}`).bg(`${fg}${c.wash}`).text_color(ink).child(text);
}

// items: [{id, label}] (or plain strings); onPick(itemId, cx).
export function segmented({ id, items, active, onPick }) {
  const c = colors();
  return h_flex().id(id).flex_none().p(2).gap(2).rounded(7).border(1).border_color(c.line).bg(c.panel).children(
    items.map((raw) => {
      const it = typeof raw === "string" ? { id: raw, label: raw } : raw;
      const on = it.id === active;
      return noDrag(
        h_flex().id(`${id}-${it.id}`).h(24).px(10).items_center().rounded(5).text_size(12).font_medium()
          .bg(on ? c.cobalt : c.panel).text_color(on ? "#ffffff" : c.body).child(it.label),
      ).cursor_pointer().when(!on, (el) => el.hover((s) => s.bg(c.lift))).on_click((e, cx) => onPick?.(it.id, cx));
    }),
  );
}

const SOURCE = {
  live: ["Live source", "mint"],
  snapshot: ["Report snapshot", "cobalt"],
  offline: ["Offline with last known data", "amber"],
  failed: ["Refresh failed", "red"],
  none: ["No source configured", "neutral"],
};

// Every block that shows project data says which source it came from and as of when (spec §7).
export function sourceBanner(state, asOfMs, offsetMin) {
  const c = colors();
  const [text, tone] = SOURCE[state] ?? SOURCE.none;
  const asOf = asOfLabel(asOfMs, offsetMin ?? 0);
  return h_flex().gap(8).items_center().flex_none()
    .child(chip({ text, tone }))
    .when(asOf !== "", (el) => el.child(div().text_size(11).text_color(c.quiet).child(`as of ${asOf}`)));
}

// on: "stage" (the views, default) | "side" | "card" | "chrome" (the black WBS and dock).
export function emptyState(text, { on = "stage" } = {}) {
  const c = on === "chrome" ? chromeColors() : colors();
  return v_flex().size_full().items_center().justify_center().p(16).bg(on === "chrome" ? c.chrome : c[on])
    .text_size(12).text_color(c.quiet).child(text);
}

// Lucide subset under ui/icons/; the svg takes the text colour unless `color` is given.
export function icon(name, { size = 14, color } = {}) {
  const el = svg(`mods/sara/ui/icons/${name}.svg`).size(size).flex_none();
  return color ? el.text_color(color) : el;
}
