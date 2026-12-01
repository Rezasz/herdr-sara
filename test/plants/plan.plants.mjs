// SA-14 plants: one apply → test → revert each, run by the reviewer (`node scripts/run-plants.mjs test/plants/plan.plants.mjs`).
export default [
  {
    id: "P1",
    file: "mods/sara/core/planfile.js",
    find: "ids = expandRange(m[0]);",
    replace: "ids = [`${m[1]}-${m[2]}`];",
    test: "test/planfile.test.mjs",
    name: "plan: range and gate",
  },
  {
    id: "P2",
    file: "mods/sara/core/model.js",
    find: "    if (owner.has(t.id)) {",
    replace: "    if (owner.has(t.id) && !row) {",
    test: "test/model.test.mjs",
    name: "model: store beats plan beats title",
  },
  {
    id: "P3",
    file: "mods/sara/core/deps.js",
    find: "if (comp.length > 1) out.push(comp.sort(compareTaskIds));",
    replace: "if (comp.length > 2) out.push(comp.sort(compareTaskIds));",
    test: "test/deps.test.mjs",
    name: "deps: cycle reported not dropped",
  },
  {
    id: "P4",
    file: "mods/sara/core/deps.js",
    find: "if (from === to) return true;",
    replace: "if (from === to) return false;",
    test: "test/deps.test.mjs",
    name: "deps: self-link rejected",
  },
  // Reviewer's plants (SA-14 review): paths the first tests did not pin.
  {
    id: "R1",
    file: "mods/sara/core/model.js",
    find: ".filter((id) => id !== self);",
    replace: ".filter(() => true);",
    test: "test/model.test.mjs",
    name: "model: plan risk and gates",
  },
  {
    id: "R2",
    file: "mods/sara/adapters/sources.js",
    find: "if (main && main.path !== live.checkout) checkouts.push(main.path);",
    replace: "void main;",
    test: "test/planfile.test.mjs",
    name: "plan: a worktree HANDOFF with no plans folder falls back to the main checkout's plans",
  },
  {
    id: "R3",
    file: "mods/sara/core/deps.js",
    find: "if (onStack.has(next)) low.set(id, Math.min(low.get(id), index.get(next)));",
    replace: "low.set(id, Math.min(low.get(id), index.get(next)));",
    test: "test/deps.test.mjs",
    name: "deps: cycle reported not dropped",
  },
  {
    // orchestrator: the per-project budget on plan cells (a plan of thousands of range cells)
    id: "O1",
    file: "mods/sara/core/model.js",
    find: "if (hasCell && meter.cost >= DEP_COST_MAX) {",
    replace: "if (false) {",
    test: "test/model.test.mjs",
    name: "model: thousands of range cells stay fast",
  },
];
