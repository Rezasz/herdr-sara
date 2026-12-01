// Role router: layouts/sara.json mounts this one mod once per block with props {role}; each copy renders that
// role's module. Under `herdr-app check` (no props) every role renders in one column on data/check-model.js.
import { View, div } from "gpui-kit";
import { v_flex } from "gpui-base";
import { checking, nextCommand, notify, props } from "herdr";
import { makeHost } from "./adapters/host.js";
import { chromeColors, emptyState } from "./ui/kit.js";
import header from "./roles/header.js";
import wbs from "./roles/wbs.js";
import overview from "./roles/overview.js";
import gantt from "./roles/gantt.js";
import live from "./roles/live.js";
import git from "./roles/git.js";
import files from "./roles/files.js";
import inspector from "./roles/inspector.js";
import dock from "./roles/dock.js";
import status from "./roles/status.js";
import launch from "./roles/launch.js";
import answer from "./roles/answer.js";
import handoff from "./roles/handoff.js";
import projects from "./roles/projects.js";
import confirm from "./roles/confirm.js";
import schedule from "./roles/schedule.js";

// Layout roles, then overlay roles (plan: Shared contracts → Role module).
const ROLES = { header, wbs, overview, gantt, live, git, files, inspector, dock, status, launch, answer, handoff, projects, confirm, schedule };

// Outside check mode a throwing init must not take its block down: the view keeps the message and render shows it.
// Under `herdr-app check` the error surfaces, as render's does.
export function initRole(module, view, p, cx, isChecking) {
  try {
    module?.init?.(view, p, cx);
  } catch (e) {
    if (isChecking) throw e;
    view.error = `${view.role} failed: ${e?.message ?? e}`;
  }
}

// Feeds this copy's key commands to its role. One bad command must not end the loop (or the block's later keys): outside
// check mode it is reported in an error toast and the pump keeps listening; under `herdr-app check` it propagates.
export async function pumpCommands(module, view, next, cx, isChecking) {
  for (;;) {
    const name = await next();
    try {
      module.command(view, name, cx);
    } catch (e) {
      if (isChecking()) throw e;
      notify({ title: `${view.role}: ${name} failed`, body: String(e?.message ?? e), level: "error" });
    }
    cx.notify();
  }
}

// One copy's role state lives on `view.s`; the check render gives every role its own such object.
function makeView(host, role) {
  return { host, role, s: {} };
}

export default class Sara extends View {
  init(_props, cx) {
    const host = makeHost();
    const p = props();
    this.host = host;
    if (host.checking()) {
      this.views = Object.keys(ROLES).map((name) => makeView(host, name));
      for (const v of this.views) initRole(ROLES[v.role], v, { role: v.role }, cx, true);
      return;
    }
    this.view = makeView(host, p?.role ?? null);
    this.module = ROLES[this.view.role] ?? null;
    initRole(this.module, this.view, p, cx, false);
    // Key commands ("<mod>:<command>" bindings in keys.json) reach the copies that listen with nextCommand().
    if (typeof this.module?.command === "function") {
      cx.spawn((cx) => pumpCommands(this.module, this.view, nextCommand, cx, checking));
    }
  }

  async close(cx) {
    this.module?.close?.(this.view, cx);
  }

  render(cx) {
    if (checking()) return this.renderAll(cx);
    if (!this.module) return emptyState(this.view.role ? `Unknown Sara role: ${this.view.role}` : "Sara — open the Sara layout");
    if (this.view.error) return emptyState(this.view.error);
    // A throwing role shows its error in its own block instead of blanking the window; `check` lets it surface.
    try {
      return this.module.render(this.view, cx);
    } catch (e) {
      return emptyState(`${this.view.role} failed: ${e?.message ?? e}`);
    }
  }

  renderAll(cx) {
    const c = chromeColors();
    return v_flex().w_full().bg(c.chrome).overflow_y_scrollbar().children(
      this.views.map((v) =>
        v_flex().h(300).w_full().flex_none().child(div().h(18).px(8).text_size(10).text_color(c.quiet).child(v.role))
          .child(div().flex_1().child(ROLES[v.role].render(v, cx))),
      ),
    );
  }
}
