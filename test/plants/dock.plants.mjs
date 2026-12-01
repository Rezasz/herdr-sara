// SA-9 plants: one apply → test → revert each, run by the reviewer (never by the implementer).
export default [
  {
    id: "P1",
    file: "mods/sara/core/dock.js",
    find: "const key = [LINK_RANK[s.link] ?? 9, -seenMs(s, bindings)];",
    replace: "const key = [0, -seenMs(s, bindings)];",
    test: "test/dock.test.mjs",
    name: "dock: task session first",
  },
  {
    id: "P2",
    file: "mods/sara/core/dock.js",
    find: "const px = clampHeight(d.px, windowH);",
    replace: "const px = DEFAULT_PX;",
    test: "test/dock.test.mjs",
    name: "dock: restore height",
  },
  {
    id: "P3",
    file: "mods/sara/core/dock.js",
    find: "const docked = (Array.isArray(sessions) ? sessions : []).filter((s) => s && text(s.address));",
    replace: "const docked = (Array.isArray(sessions) ? sessions : []).filter((s) => s);",
    test: "test/dock.test.mjs",
    name: "dock: read-only session never docked",
  },
  {
    // SA-9 review R2: a window exactly 1,100 px wide counts as narrow (design: "under 1,100 px")
    id: "R2",
    file: "mods/sara/core/dock.js",
    find: "windowW < NARROW_BELOW",
    replace: "windowW <= NARROW_BELOW",
    test: "test/dock.test.mjs",
    name: "dock: expand hides the side columns under 1,100 px, Restore shows only what it hid",
  },
  {
    // SA-9 review R3: a second Expand (palette sara.expand while expanded) overwrites `hidden`, so Restore forgets what
    // the first one hid
    id: "R3",
    file: "mods/sara/core/dock.js",
    find: "  if (d.mode === \"expanded\") return { dock: d, commands: [] };\n  const hidden = [VIEWS_ID];",
    replace: "  const hidden = [VIEWS_ID];",
    test: "test/dock.test.mjs",
    name: "dock: expand hides the side columns under 1,100 px, Restore shows only what it hid",
  },
  {
    // M1: Restore on a docked dock does nothing, so a hand-hidden sara-views stays hidden
    id: "P4",
    file: "mods/sara/core/dock.js",
    find: "const show = d.mode === \"expanded\" ? d.hidden : [VIEWS_ID];",
    replace: "const show = d.mode === \"expanded\" ? d.hidden : [];",
    test: "test/dock.test.mjs",
    name: "dock: Restore from a docked bar shows the views and resizes",
  },
  {
    // the cwd fallback also takes a subfolder of the project's folder
    id: "P5",
    file: "mods/sara/core/dock.js",
    find: "roots.includes(normalizePath(s.cwd))",
    replace: "roots.some((r) => normalizePath(s.cwd)?.startsWith(r))",
    test: "test/dock.test.mjs",
    name: "dock: project session cwd fallback",
  },
];
