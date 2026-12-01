// SA-7 plants: one apply → test → revert each, run by the reviewer. P1–P3 were the survivors of the first review.
export default [
  {
    id: "P1",
    file: "mods/sara/core/tree.js",
    find: "openNeeds: items.filter((n) => (n.taskIds ?? []).some((id) => ids.has(id))).length,",
    replace: "openNeeds: tasks.reduce((s, t) => s + (byTask.get(t.id) ?? 0), 0),",
    test: "test/tree.test.mjs",
    name: "tree: a group's openNeeds counts an item naming two of its tasks once",
  },
  {
    id: "P2",
    file: "mods/sara/core/tree.js",
    find: "return rows[at + 1]?.parent === row.key ? { move: rows[at + 1].key } : null;",
    replace: "return rows[at + 1] ? { move: rows[at + 1].key } : null;",
    test: "test/tree.test.mjs",
    name: "tree: Right on an open row with no child below it does nothing",
  },
  {
    id: "P3",
    file: "mods/sara/core/tree.js",
    find: "if (row.expanded === true) return { toggle: row.key, open: false };",
    replace: "if (row.expanded !== null) return { toggle: row.key, open: !row.expanded };",
    test: "test/tree.test.mjs",
    name: "tree: Left on a closed row moves to its parent",
  },
];
