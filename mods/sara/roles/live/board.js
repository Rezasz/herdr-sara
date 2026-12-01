// The Board (design §6.5, §7): the Claude sessions in four columns, with filters and an "Other sessions" group. The
// model is core/board.js; this file only draws it and routes the clicks. Nothing here types into a terminal: a click
// focuses the session (adapters/herdr.js focusSession), a child terminal opens in Peek.
import { div } from "gpui-kit";
import { h_flex, v_flex, Popover, ScrollHandle } from "gpui-base";
import { setAgentOrder, shared } from "herdr";
import { focusSession, peek } from "../../adapters/herdr.js";
import { getWorkspace } from "../../adapters/workspace.js";
import { boardModel, filterOptions, rowAction, rowKey, shownOrder } from "../../core/board.js";
import { elapsedLabel, formatTime } from "../../core/time.js";
import { chip, colors, emptyState, noDrag } from "../../ui/kit.js";
import lanes from "./lanes.js";

const COLUMN_TITLES = { needs: "Needs you", working: "Working", finished: "Finished", idle: "Idle" };
// Each column is a signal channel with its own colour (SA-31): its bar, title, count and its cards' edges. `bar` may be
// gold, which is a fill only (1.7:1 on the light stage); `text` is what words and outlines use.
const CHANNEL = { needs: ["gold", "amber"], working: ["cyan", "cyan"], finished: ["mint", "mint"], idle: ["violet", "violet"] };
const channel = (c, name) => {
  const [bar, text] = CHANNEL[name] ?? ["gray", "gray"];
  return { bar: c[bar], text: c[text] };
};
const WAITING = { permission: ["Permission", "amber"], question: ["Question", "amber"], asked: ["Asked", "cobalt"], blocked: ["Blocked", "red"] };

// When the owner deferred this session's Asked wait, or null. A defer is the store's {sessionId, since, reason, ms}, matched
// the way core/needs.js hides the row (sessionId and since both), so a session that asked again shows no mark. The reason
// is never read here: it stays in the store.
function deferredAt(ws, session) {
  const w = session?.wfc;
  if (session?.waiting !== "asked" || !w || w.sessionId == null || w.since == null || !session.projectId) return null;
  let at = null;
  for (const d of ws.activityData(session.projectId).defers ?? []) {
    if (d && d.sessionId === w.sessionId && d.since === w.since && Number.isFinite(d.ms) && (at === null || d.ms > at)) at = d.ms;
  }
  return at;
}

const noFilter = () => ({ project: null, machine: null, app: null, unassigned: false });

// "Project: All ▾" button with its menu, a controlled popover as the header's project selector.
function filterMenu(view, c, { key, title, value, options, onPick }) {
  const current = options.find((o) => o.id === value);
  const open = view.s.menu === key;
  const trigger = noDrag(
    h_flex().id(`sara-board-filter-${key}`).h(28).px(10).gap(6).items_center().flex_none().rounded(6).cursor_pointer()
      .border(1).border_color(value == null ? c.line : c.cobalt).bg(c.card).hover((s) => s.bg(c.lift))
      .text_size(12).text_color(c.ink)
      .child(div().text_color(c.quiet).child(`${title}:`))
      .child(div().max_w(160).truncate().child(current?.label ?? (value == null ? "All" : String(value)))),
  );
  const menu = v_flex().id(`sara-board-menu-${key}`).w(220).p(4).gap(2).rounded(8).border(1).border_color(c.line).bg(c.side)
    .children(
      [{ id: null, label: "All" }, ...options].map((o, i) =>
        h_flex().id(`sara-board-menu-${key}-${i}`).h(28).px(8).items_center().rounded(5).cursor_pointer()
          .bg(o.id === value ? c.cobalt : "#00000000").hover((s) => s.bg(o.id === value ? c.cobalt : c.lift)).text_size(12)
          .text_color(o.id === value ? "#ffffff" : c.body)
          .child(div().min_w_0().truncate().child(o.label))
          .on_click((_e, cx) => {
            onPick(o.id);
            view.s.menu = null;
            cx.notify();
          }),
      ),
    );
  return Popover.new(`sara-board-popover-${key}`).anchor("top_left").open(open)
    .on_open_change((next, cx) => {
      view.s.menu = next ? key : null;
      cx.notify();
    })
    .trigger(trigger)
    .when(open, (el) => el.content(menu));
}

function toggle(view, c, on) {
  return noDrag(
    h_flex().id("sara-board-unassigned").h(28).px(10).items_center().flex_none().rounded(6).cursor_pointer().border(1)
      .border_color(on ? c.cobalt : c.line).bg(on ? c.cobalt : c.card).hover((s) => s.opacity(0.88))
      .text_size(12).text_color(on ? "#ffffff" : c.ink).child("Unassigned"),
  ).on_click((_e, cx) => {
    view.s.filter = { ...view.s.filter, unassigned: !on };
    cx.notify();
  });
}

// One session card. `sessions`: Map<row key, Session>: what a click needs, and where a child finds its parent.
function card(view, c, row, sessions, cx) {
  const act = rowAction(row);
  const session = sessions.get(row.key);
  const parent = row.parent ? (sessions.get(row.parent) ?? null) : null;
  const [waitText, waitTone] = WAITING[row.waiting] ?? [null, null];
  const ws = getWorkspace(view.host);
  const deferred = deferredAt(ws, session);
  const offset = ws.model.projects.find((p) => p.id === session?.projectId)?.tz?.offsetMin ?? 0;
  const age = row.waitAgeMs == null ? null : elapsedLabel(row.waitAgeMs);
  const ageText = age === null ? null : row.column === "needs" ? `waiting ${age}` : `${age} ago`;
  const open = (e, cx2) => {
    if (act === "focus") focusSession(view.host, session);
    else if (act === "peek") peek(view.host, row.address);
    cx2.notify();
  };
  // the card's edge carries its column's colour; a Needs-you card keeps D8's full gold border
  const edge = channel(c, row.column).text;
  const el = v_flex().id(`sara-board-row-${row.key}`).w_full().flex_none().p(10).gap(4).rounded(8).border(1).border_l(3)
    .border_color(row.column === "needs" ? c.gold : `${edge}${c.edge}`).bg(c.card)
    // chips and times never shrink: on a narrow card these rows wrap rather than run past the edge (SA-30)
    .child(
      h_flex().gap(6).items_center().min_w_0().flex_wrap()
        .child(div().flex_1().min_w_0().truncate().text_size(11).font_family("Geist Mono").text_color(c.quiet)
          .child(row.address ? `${row.program} · ${row.address}` : row.program))
        .when(row.account !== null, (e2) => e2.child(chip({ text: row.account, tone: "neutral" })))
        .when(waitText !== null, (e2) => e2.child(chip({ text: waitText, tone: waitTone })))
        // an Asked session the owner deferred leaves Needs you: a neutral chip says why it sits with the finished ones
        .when(deferred !== null, (e2) => e2.child(chip({ text: `Deferred ${formatTime(deferred, offset, "D MMM HH:mm")}`, tone: "neutral" }))),
    )
    .child(
      div().min_w_0().truncate().text_size(13).font_semibold().text_color(row.label ? c.ink : c.quiet)
        .child(row.label ?? "Unassigned"),
    )
    .child(
      h_flex().gap(8).items_center().min_w_0().flex_wrap().text_size(11).text_color(c.quiet)
        .when(ageText !== null, (e2) => e2.child(div().flex_none().child(ageText)))
        .child(div().flex_none().child(row.machine ?? "This Mac"))
        .when(row.inferred, (e2) => e2.child(div().flex_none().child("inferred")))
        .when(row.runsIn !== null, (e2) => e2.child(div().min_w_0().truncate().child(row.runsIn))),
    )
    .when(row.parent !== null, (e2) =>
      e2.child(
        h_flex().gap(4).items_center().text_size(11).text_color(c.quiet).child("child of")
          .child(
            parent && row.parentAction
              ? noDrag(div().id(`sara-board-parent-${row.key}`).cursor_pointer().text_color(c.blue).hover((s) => s.opacity(0.8)).child(row.parent))
                  .on_click((e, cx2) => {
                    cx2.stop_propagation();
                    // the parent's own action (core/board.js parentAction): a parent that is itself a child has no pane
                    if (row.parentAction === "peek") peek(view.host, parent.address);
                    else focusSession(view.host, parent);
                  })
              : div().child(row.parent),
          ),
      ),
    );
  const extra = lanes(view, row, cx);
  return v_flex().w_full().flex_none().gap(4)
    .child(act ? noDrag(el.cursor_pointer().hover((s) => s.bg(c.lift))).on_click(open) : el)
    .when(extra != null, (e2) => e2.child(extra));
}

function column(view, c, name, rows, sessions, cx) {
  const ch = channel(c, name);
  const on = rows.length > 0; // an empty channel stays quiet: colour marks where something is
  return v_flex().flex_1().min_w_0().gap(8)
    .child(div().id(`sara-board-bar-${name}`).h(3).rounded(2).bg(on ? ch.bar : `${ch.bar}${c.wash}`))
    .child(
      h_flex().h(24).gap(8).items_center()
        .child(div().id(`sara-board-title-${name}`).text_size(12).font_semibold().text_color(on ? ch.text : c.quiet).child(COLUMN_TITLES[name]))
        .child(
          h_flex().id(`sara-board-count-${name}`).h(18).min_w(22).px(6).flex_none().items_center().justify_center().rounded(9)
            .border(1).border_color(on ? `${ch.text}${c.edge}` : c.lineSoft).bg(on ? `${ch.text}${c.wash}` : "#00000000")
            .text_size(11).font_semibold().text_color(on ? ch.text : c.quiet).child(String(rows.length)),
        ),
    )
    .child(
      v_flex().gap(8).children(
        rows.length
          ? rows.map((r) => card(view, c, r, sessions, cx))
          : [div().h(40).flex().items_center().justify_center().rounded(8).border(1).border_color(c.lineSoft).text_size(11).text_color(c.quiet).child("Nothing here")],
      ),
    );
}

export default {
  init(view) {
    view.s.filter = noFilter();
    view.s.menu = null; // the filter menu that is open
    view.s.scroll = ScrollHandle.new();
  },

  render(view, cx) {
    const c = colors();
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps this copy current
    const ws = getWorkspace(view.host);
    const projects = ws.model.projects;
    const sessions = ws.sessions();
    const f = view.s.filter;
    // Needs you is the queue's waiting sessions (design §6.5): a deferred Asked session is not in it, so it shows as Finished
    const model = boardModel(sessions, { projects, now: view.host.now(), queue: ws.queue(), ...f });
    // Herdr's agent navigation (agent.next, agent.prev, agent.select) follows the order shown here.
    if (!view.host.checking()) setAgentOrder(shownOrder(model));

    // a Herdr session's row key is its address, so a child's parent is found by the same map
    const byKey = new Map(sessions.map((s) => [rowKey(s), s]));
    const opts = filterOptions(sessions, projects);
    const setFilter = (key) => (id) => {
      view.s.filter = { ...view.s.filter, [key]: id };
    };

    const bar = h_flex().flex_none().px(16).py(10).gap(8).items_center().flex_wrap()
      .child(filterMenu(view, c, { key: "project", title: "Project", value: f.project, options: opts.projects.map((p) => ({ id: p.id, label: p.name })), onPick: setFilter("project") }))
      .child(filterMenu(view, c, { key: "machine", title: "Machine", value: f.machine, options: opts.machines, onPick: setFilter("machine") }))
      .child(filterMenu(view, c, { key: "app", title: "App", value: f.app, options: opts.apps.map((a) => ({ id: a, label: a })), onPick: setFilter("app") }))
      .child(toggle(view, c, f.unassigned))
      .child(div().flex_1())
      .child(div().text_size(11).text_color(c.quiet).child(`Showing ${model.counts.shown} / ${model.counts.total} sessions`));

    const columns = h_flex().px(16).gap(12).items_start().children(
      ["needs", "working", "finished", "idle"].map((name) => column(view, c, name, model.columns[name], byKey, cx)),
    );
    const other = model.other.length
      ? v_flex().px(16).pt(16).pb(16).gap(8)
          .child(
            h_flex().h(24).gap(8).items_center()
              .child(div().text_size(12).font_semibold().text_color(c.ink).child("Other sessions"))
              .child(div().text_size(11).text_color(c.quiet).child(String(model.other.length)))
              .child(div().text_size(11).text_color(c.quiet).child("outside every project")),
          )
          .child(v_flex().gap(8).max_w(520).children(model.other.map((r) => card(view, c, r, byKey, cx))))
      : null;

    if (!sessions.length && !projects.length) return emptyState("Loading sessions…");
    return v_flex().id("sara-board").size_full().min_h_0()
      .child(bar)
      .child(
        v_flex().id("sara-board-scroll").flex_1().min_h_0().overflow_y_scrollbar().track_scroll(view.s.scroll).gap(0).pb(16)
          .child(columns)
          .when(other !== null, (el) => el.child(other)),
      );
  },
};
