import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGraph, findCycles, neighbours, wouldCycle } from "../mods/sara/core/deps.js";

// An edge is [from, to]: `from` must finish before `to` starts.
const chain = [["A-1", "A-2"], ["A-2", "A-3"], ["A-3", "A-4"]];

test("deps: self-link rejected", () => {
  const g = buildGraph([["A-1", "A-1"], ["A-1", "A-2"]]);
  assert.deepEqual(neighbours(g, "A-1"), { preds: [], succs: ["A-2"] }, "the self edge is not in the graph");
  assert.deepEqual(g.rejected, [{ from: "A-1", to: "A-1", reason: "self" }], "and it is reported, not dropped silently");
  assert.equal(wouldCycle(g, "A-1", "A-1"), true, "validation refuses a new self-link");
  assert.equal(wouldCycle(buildGraph([]), "Z-1", "Z-1"), true, "even for an id the graph has never seen");
  assert.deepEqual(findCycles(g), [], "a rejected self edge is not a cycle");
  // object edges, duplicates and junk
  const h = buildGraph([{ from: "A-1", to: "A-2" }, ["A-1", "A-2"], [null, "A-2"], ["A-3"], "x", null]);
  assert.deepEqual(neighbours(h, "A-2"), { preds: ["A-1"], succs: [] });
  assert.equal(h.rejected.length, 4, "each unusable edge is listed once");
});

test("deps: cycle reported not dropped", () => {
  // A-1 → A-2 → A-3 → A-1 closes; A-4 hangs off it; B-1 ↔ B-2 is a second, separate loop
  const edges = [["A-1", "A-2"], ["A-2", "A-3"], ["A-3", "A-1"], ["A-3", "A-4"], ["B-2", "B-1"], ["B-1", "B-2"], ["C-1", "A-1"]];
  const g = buildGraph(edges);
  assert.deepEqual(findCycles(g), [["A-1", "A-2", "A-3"], ["B-1", "B-2"]], "members of each loop, in id order; A-4 and C-1 are not in one");
  assert.deepEqual(neighbours(g, "A-1"), { preds: ["A-3", "C-1"], succs: ["A-2"] }, "the closing edge is still in the graph");
  assert.deepEqual(neighbours(g, "A-4"), { preds: ["A-3"], succs: [] });
  // a loop whose search starts after an edge into an already finished component (review M9): B-1 → A-1 reaches a
  // finished part of the graph, and the B loop must still be found
  const cross = buildGraph([["A-1", "A-2"], ["B-1", "A-1"], ["B-1", "B-2"], ["B-2", "B-1"]]);
  assert.deepEqual(findCycles(cross), [["B-1", "B-2"]], "an edge into a finished component does not hide a loop");
  assert.deepEqual(findCycles(buildGraph(chain)), [], "a chain is not a cycle");
  assert.deepEqual(findCycles(buildGraph([])), []);

  // wouldCycle: only an edge that closes a path back to its start
  const c = buildGraph(chain);
  assert.equal(wouldCycle(c, "A-4", "A-1"), true, "A-1 reaches A-4: A-4 → A-1 would close the loop");
  assert.equal(wouldCycle(c, "A-3", "A-1"), true);
  assert.equal(wouldCycle(c, "A-1", "A-4"), false, "a shortcut forward is fine");
  assert.equal(wouldCycle(c, "A-2", "B-1"), false, "an id the graph has not seen");
  assert.deepEqual(neighbours(c, "nope"), { preds: [], succs: [] });
});

test("deps: a long chain does not overflow the stack", () => {
  const n = 30000;
  const edges = [];
  for (let i = 1; i < n; i++) edges.push([`T-${i}`, `T-${i + 1}`]);
  assert.deepEqual(findCycles(buildGraph(edges)), []);
  edges.push([`T-${n}`, "T-1"]);
  const g = buildGraph(edges);
  assert.equal(findCycles(g).length, 1);
  assert.equal(findCycles(g)[0].length, n);
  assert.equal(wouldCycle(buildGraph(edges.slice(0, -1)), `T-${n}`, "T-1"), true);
});
