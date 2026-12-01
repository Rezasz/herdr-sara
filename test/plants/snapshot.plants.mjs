// SA-12 plants: one apply → test → revert each, run by the reviewer. Each named test must fail on its own assertion.
export default [
  {
    id: "P1",
    file: "mods/sara/core/snapshot.js",
    find: "constraints.push({ task: named[1], earliestStart: dateOf(start, at) });",
    replace: "constraints.push({ task: named[1], earliestStart: dateOf(start, at) });\n      roadmap.push({ kind, label, start, end });",
    test: "test/snapshot.test.mjs",
    name: "snapshot: MD-12 earliest only",
  },
  {
    id: "P2",
    file: "mods/sara/core/snapshot.js",
    find: 'if (src[i] !== "]") fail(`GROUPS: expected "]" after the predicate for ${JSON.stringify(name.value)}`);',
    replace: 'if (src[i] !== "]") i = src.indexOf("]", i);',
    test: "test/snapshot.test.mjs",
    name: "snapshot: never evaluates",
  },
  {
    id: "P3",
    file: "mods/sara/core/snapshot.js",
    find: "if (depth >= MAX_DEPTH) fail(`${what}: nested deeper than ${MAX_DEPTH}`);",
    replace: "if (depth >= 1e9) fail(`${what}: nested deeper than ${MAX_DEPTH}`);",
    test: "test/snapshot.test.mjs",
    name: "snapshot: hostile input stays bounded",
  },
  {
    // `(id) => ["MIG-1"]` (a bare array literal, always truthy in the browser) would then import as an includes list.
    id: "R2",
    file: "mods/sara/core/snapshot.js",
    find: "    if (!tail) unsupported();",
    replace: "    if (!tail) return { test: (id) => ids.has(id), end: j + 1 };",
    test: "test/snapshot.test.mjs",
    name: "snapshot: unsupported group form throws",
  },
  {
    // A group that lists a task whose own `group` is another (or null) must be refused.
    id: "R3",
    file: "mods/sara/core/snapshot.js",
    find: "      else if (groupOf.get(id) !== g.name) bad(",
    replace: "      else if (false) bad(",
    test: "test/snapshot.test.mjs",
    name: "snapshot: validate",
  },
];
