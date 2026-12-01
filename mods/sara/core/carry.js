// A refresh that cannot reach a repo keeps what the last good read gave (SA-25). Pure.
//
// `prev` and `next` are loadProjectSources results of one project (`{repos, plans, snapshotJson, signature}`). A repo of
// `next` that is `offline` or `failed` and carries no HANDOFF takes the HANDOFF of the same repo from `prev`, so the model
// is built from the last known data and the repo keeps its own state (the model then calls the project offline or failed,
// core/model.js). The plans the project had are kept for the codes this read did not find. A repo that is `none` (no
// HANDOFF.md in any checkout) is not carried: that is an answer, not a failure to ask.
export function keepLastGood(prev, next) {
  if (!prev || !next) return next;
  const before = new Map((prev.repos ?? []).map((r) => [r.id, r]));
  let kept = 0;
  const repos = (next.repos ?? []).map((r) => {
    if ((r.state !== "offline" && r.state !== "failed") || r.live) return r;
    const old = before.get(r.id);
    if (!old?.live) return r;
    kept++;
    return { ...r, live: old.live };
  });
  if (!kept) return next;
  const have = new Set((next.plans ?? []).map((p) => p.code));
  return { ...next, repos, plans: [...(next.plans ?? []), ...(prev.plans ?? []).filter((p) => !have.has(p.code))] };
}
