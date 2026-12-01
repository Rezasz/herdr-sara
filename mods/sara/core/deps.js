// Dependency graph (design §6.2: cycles are shown as conflicts, never silently dropped). Pure, iterative (a long
// chain must not overflow the stack). An edge is [from, to] or {from, to}: `from` must finish before `to` starts.
import { compareTaskIds } from "./ids.js";

const asEdge = (e) => (Array.isArray(e) ? { from: e[0], to: e[1] } : e && typeof e === "object" ? { from: e.from, to: e.to } : { from: undefined, to: undefined });
const isId = (x) => typeof x === "string" && x !== "";

// → {nodes: Set, succs: Map id → Set, preds: Map id → Set, rejected: [{from, to, reason}]}. A self-link and an edge
// with no id on either end are left out of the graph and listed in `rejected`; a repeated edge is the same edge. An
// edge that closes a loop is kept: `findCycles` reports it.
export function buildGraph(edges) {
  const g = { nodes: new Set(), succs: new Map(), preds: new Map(), rejected: [] };
  for (const raw of Array.isArray(edges) ? edges : []) {
    const { from, to } = asEdge(raw);
    if (!isId(from) || !isId(to)) {
      g.rejected.push({ from: from ?? null, to: to ?? null, reason: "invalid" });
      continue;
    }
    if (from === to) {
      g.rejected.push({ from, to, reason: "self" });
      continue;
    }
    for (const id of [from, to]) {
      if (!g.nodes.has(id)) {
        g.nodes.add(id);
        g.succs.set(id, new Set());
        g.preds.set(id, new Set());
      }
    }
    g.succs.get(from).add(to);
    g.preds.get(to).add(from);
  }
  return g;
}

// Would adding from → to close a loop? A self-link always would; otherwise it does when `to` already reaches `from`.
export function wouldCycle(graph, from, to) {
  if (from === to) return true;
  if (!graph.nodes.has(to) || !graph.nodes.has(from)) return false;
  const seen = new Set([to]);
  const stack = [to];
  while (stack.length) {
    const id = stack.pop();
    for (const next of graph.succs.get(id)) {
      if (next === from) return true;
      if (!seen.has(next)) {
        seen.add(next);
        stack.push(next);
      }
    }
  }
  return false;
}

// → one array per loop: the ids of each strongly connected component with two or more members (Tarjan), in id order;
// the components are in the order of their first id.
export function findCycles(graph) {
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const out = [];
  let counter = 0;
  for (const root of graph.nodes) {
    if (index.has(root)) continue;
    const work = [{ id: root, it: null }];
    while (work.length) {
      const frame = work[work.length - 1];
      const { id } = frame;
      if (frame.it === null) {
        index.set(id, counter);
        low.set(id, counter);
        counter++;
        stack.push(id);
        onStack.add(id);
        frame.it = graph.succs.get(id).values();
      }
      let descended = false;
      for (let step = frame.it.next(); !step.done; step = frame.it.next()) {
        const next = step.value;
        if (!index.has(next)) {
          work.push({ id: next, it: null });
          descended = true;
          break;
        }
        if (onStack.has(next)) low.set(id, Math.min(low.get(id), index.get(next)));
      }
      if (descended) continue;
      work.pop();
      if (work.length) {
        const parent = work[work.length - 1].id;
        low.set(parent, Math.min(low.get(parent), low.get(id)));
      }
      if (low.get(id) === index.get(id)) {
        const comp = [];
        let m;
        do {
          m = stack.pop();
          onStack.delete(m);
          comp.push(m);
        } while (m !== id);
        if (comp.length > 1) out.push(comp.sort(compareTaskIds));
      }
    }
  }
  return out.sort((a, b) => compareTaskIds(a[0], b[0]));
}

// → {preds, succs} of one id, in id order; both empty for an id the graph has not seen.
export function neighbours(graph, id) {
  const list = (m) => [...(m.get(id) ?? [])].sort(compareTaskIds);
  return { preds: list(graph.preds), succs: list(graph.succs) };
}
