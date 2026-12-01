// Planted defects for SA-2 (reviewers run them: node scripts/run-plants.mjs test/plants/install.plants.mjs).
// Each `find` occurs once in `file`; with `replace` applied, the test named `name` must fail on its own assertion.
const file = "scripts/install.mjs";
const test = "test/install.test.mjs";

export default [
  {
    id: "install-foreign-refusal-dropped",
    file,
    find: "if (foreign.length) {",
    replace: "if (false) {",
    test,
    name: "install: refuses foreign sara",
  },
  {
    id: "install-write-root-widened-to-home",
    file,
    find: "return safeRel(rel) && ROOTS.some((r) => under(rel, r));",
    replace: "return safeRel(rel);",
    test,
    name: "install: never writes outside allowed roots",
  },
  {
    id: "uninstall-manifest-hash-check-skipped",
    file,
    find: "if (cur !== manifest.files[rel]) {",
    replace: "if (false) {",
    test,
    name: "uninstall: removes only manifest files",
  },
  {
    id: "install-destination-links-followed",
    file,
    find: "    const st = lst(cur);",
    replace: "    let st = null;\n    try {\n      st = statSync(cur);\n    } catch {}",
    test,
    name: "install: symlinked destination refused",
  },
  {
    id: "uninstall-manifest-entries-unvalidated",
    file,
    find: "const { good, bad } = splitEntries(manifest.files);",
    replace: "const { good, bad } = { good: Object.keys(manifest.files).sort(), bad: [] };",
    test,
    name: "uninstall: tampered manifest cannot delete outside the roots",
  },
  {
    // Writing in place instead of renaming writes through a hard link the owner made to an installed file.
    id: "R1-write-through-hard-link",
    file,
    find: "renameSync(tmp, join(home, rel));",
    replace: 'const f = openSync(join(home, rel), "w"); writeSync(f, buf); closeSync(f); unlinkSync(tmp);',
    test,
    name: "install: hard-linked destination never written through",
  },
  {
    // Without the control-character guard, manifest entries carrying ESC, C1 or bidi controls are removed and logged raw.
    id: "R2-control-chars-allowed",
    file,
    find: String.raw`!/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069\\]/.test(rel) &&`,
    replace: "true &&",
    test,
    name: "uninstall: tampered manifest cannot delete outside the roots",
  },
];
