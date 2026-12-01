import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LAYOUT = join(ROOT, "layouts/sara.json");
const MOD = join(ROOT, "mods/sara");

function loadLayout() {
  assert.ok(existsSync(LAYOUT), "layouts/sara.json exists");
  return JSON.parse(readFileSync(LAYOUT, "utf8"));
}

function walk(node, out = []) {
  out.push(node);
  for (const c of node.children ?? []) walk(c, out);
  return out;
}

const byId = (nodes) => new Map(nodes.map((n) => [n.id, n]));

const VIEWS = ["overview", "gantt", "live", "git", "files"];
const REQUIRED = [
  "sara-header", "sara-body", "sara-wbs", "sara-work", "sara-views", "sara-overview", "sara-gantt", "sara-live",
  "sara-git", "sara-files", "sara-dock", "sara-dockbar", "sara-terminal", "sara-inspector", "sara-status",
];

test("layout: ids are unique and the required nodes exist", () => {
  const nodes = walk(loadLayout());
  const ids = nodes.map((n) => n.id);
  assert.equal(new Set(ids).size, ids.length, `duplicate ids: ${ids.filter((x, i) => ids.indexOf(x) !== i)}`);
  for (const id of REQUIRED) assert.ok(ids.includes(id), `missing node ${id}`);
});

test("layout: sara-views is a stack of the five view blocks", () => {
  const nodes = byId(walk(loadLayout()));
  const views = nodes.get("sara-views");
  assert.ok(views, "sara-views exists");
  assert.equal(views.type, "stack");
  assert.deepEqual(views.children.map((c) => c.id), VIEWS.map((v) => `sara-${v}`));
  for (const c of views.children) {
    assert.equal(c.type, "block");
    assert.equal(c.content.mod, "sara");
    assert.equal(c.content.props.role, c.id.replace(/^sara-/, ""));
  }
  assert.ok(views.children.some((c) => c.id === views.active), "the active child is one of the views");
});

test("layout: the dock terminal shows the active tab and is never re-propped", () => {
  const nodes = byId(walk(loadLayout()));
  const t = nodes.get("sara-terminal");
  assert.ok(t, "sara-terminal exists");
  assert.equal(t.type, "block");
  assert.equal(t.content.tab, "active");
  assert.equal(t.content.props, undefined);
  assert.equal(nodes.get("sara-dockbar").content.props.role, "dock");
});

test("layout: sizes follow design 5.2", () => {
  const n = byId(walk(loadLayout()));
  assert.deepEqual(n.get("sara-header").size, { px: 80 });
  assert.equal(n.get("sara-header").window_drag, true);
  assert.deepEqual(n.get("sara-wbs").size, { px: 240 });
  assert.equal(n.get("sara-wbs").min, 56);
  assert.equal(n.get("sara-wbs").max, 320);
  assert.deepEqual(n.get("sara-dock").size, { px: 240 });
  assert.equal(n.get("sara-dock").min, 120);
  assert.deepEqual(n.get("sara-dockbar").size, { px: 34 });
  assert.deepEqual(n.get("sara-inspector").size, { px: 300 });
  assert.equal(n.get("sara-inspector").min, 260);
  assert.equal(n.get("sara-inspector").max, 380);
  assert.deepEqual(n.get("sara-status").size, { px: 24 });
  assert.equal(n.get("sara-body").type, "row");
  assert.notEqual(n.get("sara-body").resizable, false);
  assert.equal(n.get("sara-work").type, "column");
  // the work column holds the views above the dock, in that order
  assert.deepEqual(n.get("sara-work").children.map((c) => c.id), ["sara-views", "sara-dock"]);
  assert.deepEqual(n.get("sara-dock").children.map((c) => c.id), ["sara-dockbar", "sara-terminal"]);
});

test("layout: every role in the layout has a file in roles/", () => {
  const roles = walk(loadLayout()).map((n) => n.content?.props?.role).filter(Boolean);
  assert.ok(roles.length >= 9, `roles found: ${roles.length}`);
  for (const r of roles) assert.ok(existsSync(join(MOD, "roles", `${r}.js`)), `roles/${r}.js`);
});

test("layout: every layout and overlay role has a module file", () => {
  const all = ["header", "wbs", "overview", "gantt", "live", "git", "files", "inspector", "dock", "status",
    "launch", "answer", "handoff", "projects", "confirm", "schedule"];
  for (const r of all) {
    const f = join(MOD, "roles", `${r}.js`);
    assert.ok(existsSync(f), `roles/${r}.js`);
    assert.match(readFileSync(f, "utf8"), /export default/, `roles/${r}.js default-exports a role`);
  }
});

test("layout: root look and preview", () => {
  const root = loadLayout();
  assert.equal(root.id, "root");
  assert.equal(root.titlebar, "none");
  assert.equal(root.theme, "graphite");
  assert.equal(root.font, "Geist Mono");
  assert.equal(root.ui_font, "Geist");
  assert.equal(root.preview, "layouts/sara.svg");
  assert.ok(existsSync(join(ROOT, root.preview)), "the preview file exists");
  assert.match(readFileSync(join(ROOT, root.preview), "utf8"), /^<svg /);
});

// SA-31: Herdr's own accent and borders (its dialogs, focus rings) and the layout picker's preview use Sara's palette, so
// a recolour can't leave them on the old one. The chrome is black in both themes, so the layout takes the dark set.
test("layout: Herdr's accent and border, and every colour of the preview, come from the palette (SA-31)", async () => {
  const { tokens } = await import("../mods/sara/ui/tokens.js");
  const root = loadLayout();
  const dark = tokens(true);
  assert.equal(root.colors.accent, dark.cobalt, "Herdr's accent is cobalt");
  assert.equal(root.colors.border, dark.line, "Herdr's borders are the dark line");
  const palette = new Set([...Object.values(tokens(false)), ...Object.values(dark)].filter((v) => /^#[0-9a-f]{6}$/.test(v)));
  // white is the light card; #fff3d6 is the gold wash of the preview's Needs-you card
  for (const extra of ["#ffffff", "#fff3d6"]) palette.add(extra);
  const used = new Set(readFileSync(join(ROOT, root.preview), "utf8").toLowerCase().match(/#[0-9a-f]{6}\b/g));
  const stray = [...used].filter((h) => !palette.has(h));
  assert.deepEqual(stray, [], "the preview draws only with the palette's colours");
});

test("mod.json: place is none and nothing docks into the owner's layout", () => {
  const mod = JSON.parse(readFileSync(join(MOD, "mod.json"), "utf8"));
  assert.equal(mod.place, "none");
});

// SA-31 recoloured D8's sets at the owner's request ("too pale", "more tech savvy style colors"); the roles stay D8's.
test("tokens: the palette for both appearances (D8, recoloured in SA-31)", async () => {
  const { tokens } = await import("../mods/sara/ui/tokens.js");
  const light = tokens(false);
  const dark = tokens(true);
  for (const t of [light, dark]) {
    assert.equal(t.chrome, "#080808");
    assert.equal(t.gold, "#feb12e");
    assert.equal(t.cobalt, "#1667f2");
    assert.equal(t.navy, "#122243");
  }
  assert.deepEqual(
    { stage: light.stage, side: light.side, panel: light.panel, card: light.card, lift: light.lift, line: light.line,
      lineSoft: light.lineSoft, ink: light.ink, body: light.body, quiet: light.quiet, mint: light.mint,
      blue: light.blue, amber: light.amber, gray: light.gray, red: light.red, cyan: light.cyan, violet: light.violet,
      wash: light.wash, edge: light.edge },
    { stage: "#f2f6ff", side: "#e9effb", panel: "#f8faff", card: "#ffffff", lift: "#dfe8fb", line: "#c9d5ec",
      lineSoft: "#d8e1f3", ink: "#121d33", body: "#2f4260", quiet: "#53688a", mint: "#036741", blue: "#1952c6",
      amber: "#8b4900", gray: "#56698a", red: "#ae102f", cyan: "#00627b", violet: "#6934d2", wash: "22", edge: "cc" },
  );
  assert.deepEqual(
    { stage: dark.stage, side: dark.side, panel: dark.panel, card: dark.card, lift: dark.lift, line: dark.line,
      lineSoft: dark.lineSoft, ink: dark.ink, body: dark.body, quiet: dark.quiet, mint: dark.mint,
      blue: dark.blue, amber: dark.amber, gray: dark.gray, red: dark.red, cyan: dark.cyan, violet: dark.violet,
      wash: dark.wash, edge: dark.edge },
    { stage: "#0a0f1f", side: "#0d1428", panel: "#0f1730", card: "#131c35", lift: "#1b2848", line: "#25355c",
      lineSoft: "#1c2948", ink: "#f1f5ff", body: "#c6d1e6", quiet: "#93a4c4", mint: "#34e39a", blue: "#5aa8ff",
      amber: "#ffbe45", gray: "#a3b3d1", red: "#ff7090", cyan: "#2fd8f5", violet: "#b294ff", wash: "22", edge: "88" },
  );
  assert.deepEqual(Object.keys(light).sort(), Object.keys(dark).sort());
});

test("tokens: pickTokens follows settings().dark, and a missing setting means dark (D8)", async () => {
  const { pickTokens, tokens } = await import("../mods/sara/ui/tokens.js");
  assert.deepEqual(pickTokens({ dark: false }), tokens(false));
  assert.deepEqual(pickTokens({ dark: true }), tokens(true));
  assert.deepEqual(pickTokens(null), tokens(true));
  assert.deepEqual(pickTokens(undefined), tokens(true));
  assert.deepEqual(pickTokens({}), tokens(true));
  assert.notEqual(pickTokens({ dark: false }).stage, pickTokens({ dark: true }).stage);
});

test("kit: colors() is pickTokens(settings()) and no longer reads theme().background", () => {
  // kit.js imports gpui-kit, so Node can't load it; the source is the only place to pin the wiring.
  const src = readFileSync(join(MOD, "ui/kit.js"), "utf8").replace(/^\s*\/\/.*$/gm, "");
  assert.match(src, /import\s*\{[^}]*\bsettings\b[^}]*\}\s*from\s*"herdr"/, "kit.js imports settings from herdr");
  assert.match(src, /export function colors\(\)\s*\{\s*return pickTokens\(settings\(\)\);?\s*\}/, "colors() is pickTokens(settings())");
  assert.doesNotMatch(src, /theme\(\)/, "kit.js must not call theme()");
  assert.doesNotMatch(src, /\bisDark\b/, "isDark is gone");
});

test("tokens: offsetLabel and asOfLabel render a fixed offset, never the machine's zone", async () => {
  const { offsetLabel, asOfLabel } = await import("../mods/sara/ui/tokens.js");
  assert.equal(offsetLabel(240), "UTC+04:00 · fixed offset, no DST");
  assert.equal(offsetLabel(0), "UTC+00:00 · fixed offset, no DST");
  assert.equal(offsetLabel(-330), "UTC-05:30 · fixed offset, no DST");
  // 1 Dec 2026 00:59 UTC is 04:59 at +04:00
  assert.equal(asOfLabel(Date.UTC(2026, 11, 1, 0, 59), 240), "1 Dec 2026, 04:59 UTC+04:00");
  assert.equal(asOfLabel(Date.UTC(2026, 11, 1, 0, 59), 0), "1 Dec 2026, 00:59 UTC+00:00");
  assert.equal(asOfLabel(Date.UTC(2026, 11, 31, 22, 0), 240), "1 Jan 2027, 02:00 UTC+04:00");
  assert.equal(asOfLabel(null, 240), "");
});

test("icons: every icon the code names exists as a Lucide-style svg", () => {
  const dir = join(MOD, "ui/icons");
  assert.ok(existsSync(dir), "ui/icons exists");
  const files = readdirSync(dir).filter((f) => f.endsWith(".svg"));
  assert.ok(files.length >= 20, `icons: ${files.length}`);
  for (const f of files) {
    const svg = readFileSync(join(dir, f), "utf8");
    assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">/, f);
  }
  assert.ok(existsSync(join(MOD, "LICENSE-Lucide.txt")));
  const names = new Set(files.map((f) => f.replace(/\.svg$/, "")));
  const used = [];
  const scan = (d) => {
    for (const e of readdirSync(d)) {
      const p = join(d, e);
      if (statSync(p).isDirectory()) scan(p);
      else if (e.endsWith(".js")) for (const m of readFileSync(p, "utf8").matchAll(/\bicon(?:\(\s*|:\s*)"([a-z0-9-]+)"/g)) used.push([p, m[1]]);
    }
  };
  scan(MOD);
  assert.ok(used.length >= 5, `icon names found: ${used.length}`);
  for (const [p, n] of used) assert.ok(names.has(n), `${p.slice(ROOT.length + 1)} names icon "${n}", no such svg`);
});

test("router: main.js picks a role module by props().role and renders every role under checking()", () => {
  const src = readFileSync(join(MOD, "main.js"), "utf8");
  assert.match(src, /props\(\)/);
  assert.match(src, /checking\(\)/);
  for (const r of ["header", "wbs", "overview", "gantt", "live", "git", "files", "inspector", "dock", "status",
    "launch", "answer", "handoff", "projects", "confirm", "schedule"]) {
    assert.match(src, new RegExp(`roles/${r}\\.js`), `main.js imports roles/${r}.js`);
  }
  // An import alone routes nothing: every role must also be a key of the ROLES literal.
  const lit = /const ROLES = \{([^}]*)\}/.exec(src);
  assert.ok(lit, "main.js defines `const ROLES = { ... }`");
  const keys = new Set(lit[1].split(",").map((k) => k.trim().split(":")[0].trim()).filter(Boolean));
  const layoutRoles = ["header", "wbs", "overview", "gantt", "live", "git", "files", "inspector", "dock", "status"];
  const overlayRoles = ["launch", "answer", "handoff", "projects", "confirm", "schedule"];
  for (const r of [...layoutRoles, ...overlayRoles]) assert.ok(keys.has(r), `ROLES has a key "${r}"`);
});
