// Overview (design §7): Summary, Decisions (the cross-project Needs-you queue), Goals, Remaining, Quality, Releases and
// Risks for the selected project, each card naming its source. `sara.sel.source` picks the live HANDOFF or the report
// snapshot; `sara.sel.section = "decisions"` (the header's need-you button) outlines Decisions in gold.
import { v_flex } from "gpui-base";
import { shared } from "herdr";
import { getWorkspace } from "../adapters/workspace.js";
import { decisionRows, pickSource, summaryOf } from "../core/overview.js";
import { snapshotSource } from "../core/snapshot.js";
import { snapshotAsOfMs } from "../core/tree.js";
import { colors, emptyState } from "../ui/kit.js";
import decisions from "./overview/decisions.js";
import { goals, quality, releases, remaining, risks } from "./overview/sections.js";
import { startCommitsWatch } from "./overview/commits.js";
import summary from "./overview/summary.js";

// The snapshot read as the views read it, validated once per snapshot object (the workspace hands out the same one
// until a reload); null when it does not validate.
function snapshotOf(view, raw, offsetMin) {
  if (!raw) return null;
  const memo = view.s.snap;
  if (memo && memo.raw === raw && memo.offsetMin === offsetMin) return memo.src;
  const src = snapshotSource(raw, offsetMin);
  view.s.snap = { raw, offsetMin, src };
  return src;
}

export default {
  init(view, _props, cx) {
    view.s.snap = null;
    startCommitsWatch(view, cx);
  },

  render(view) {
    const c = colors();
    shared("sara.rev"); // the workspace bumps it after a rebuild: reading it keeps this copy current
    const ws = getWorkspace(view.host);
    const sel = shared("sara.sel");
    const projects = ws.model.projects;
    if (!projects.length) return emptyState(ws.model.builtAt ? "No projects in the registry" : "Loading projects…");
    const project = projects.find((p) => p.id === sel?.projectId) ?? projects[0];
    const offsetMin = project.tz?.offsetMin ?? 0;
    const source = pickSource(project, sel);
    const raw = source === "snapshot" ? ws.snapshot(project.id) : null;
    const src = source === "snapshot" ? snapshotOf(view, raw, offsetMin) : null;
    const queue = ws.queue();
    const rows = decisionRows({ queue, projects });

    const ctx = {
      view,
      c,
      project,
      source,
      src,
      queue,
      rows,
      queueRows: queue?.rows,
      summary: summaryOf(project), // the one parse of the tests line this render makes; Summary, Quality and Risks share it
      accent: sel?.section === "decisions",
      bannerOpts: {
        home: view.host.checking() ? null : view.host.home(),
        snapshotMs: raw ? snapshotAsOfMs(raw, offsetMin) : null,
        snapshotFile: raw?.source?.file ?? null,
      },
    };

    return v_flex().size_full().bg(c.stage).child(
      v_flex().id("sara-overview").flex_1().min_h_0().overflow_y_scrollbar().p(16).gap(12)
        .child(summary(ctx))
        .child(decisions(ctx))
        .child(goals(ctx))
        .child(remaining(ctx))
        .child(quality(ctx))
        .child(releases(ctx))
        .child(risks(ctx)),
    );
  },
};
