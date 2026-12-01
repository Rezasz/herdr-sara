// SA-8b plants: one apply → test → revert each, run by the reviewer (never by the implementer).
export default [
  {
    id: "P1",
    file: "mods/sara/core/board.js",
    find: 'return a.column === "needs" ? x - y : y - x;',
    replace: "return y - x;",
    test: "test/board.test.mjs",
    name: "board: columns and order",
  },
  {
    id: "P2",
    file: "mods/sara/core/board.js",
    find: "if (!row || row.readOnly || !row.address) return null;",
    replace: "if (!row) return null;",
    test: "test/board.test.mjs",
    name: "board: unjoined record read-only",
  },
  {
    id: "P3",
    file: "mods/sara/core/board.js",
    find: "(project == null || s.projectId === project) &&",
    replace: "(project == null || s.projectId === project || s.projectId === null) &&",
    test: "test/board.test.mjs",
    name: "board: other sessions group",
  },
  {
    // the reviewer's R1: unknown times must sort last in Working and Finished too, not only in Needs you
    id: "R1",
    file: "mods/sara/core/board.js",
    find: "if (x === null) return 1;",
    replace: 'if (x === null) return a.column === "needs" ? 1 : -1;',
    test: "test/board.test.mjs",
    name: "board: columns and order",
  },
];
