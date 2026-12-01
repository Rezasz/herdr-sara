// Folder helper for adapters. Herdr's writeTextFile may not create parent folders (unmeasured: the store-guard
// probe records it), so an adapter makes its folder before its first write there.

export async function ensureDir(host, dir) {
  const r = await host.exec("mkdir", ["-p", dir]);
  if (r.code !== 0) throw new Error(`mkdir ${dir} failed (${r.code}): ${String(r.stderr || "").trim().slice(0, 200)}`);
}
