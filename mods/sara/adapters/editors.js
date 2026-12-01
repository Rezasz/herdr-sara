// "Open in editor" (SA-32): the editors installed on this Mac, and a file opened in the one the owner picks. IO only
// through `host`, and only these:
//   ls -1d   which of core/editors.js's bundle paths exist, in one call. ls exits 1 when some are missing and still
//            prints the others, so its output counts either way.
//   open -a  the file, handed to a listed editor as a document. Only an app from that list: `open -a Terminal x.sh`
//            would run the script, so nothing else is ever passed. Never a file's default app (core/editors.js).
// Never throws.
import { LISTER, editorCandidates, installedEditors, openCommand } from "../core/editors.js";

const EXEC_MS = 10_000;

// {ok: true, editors: [{name, app}]}, or {ok: false, editors: []} when ls could not run.
export async function findEditors(host) {
  try {
    const r = await host.exec(LISTER, ["-1d", ...editorCandidates(host.home())], { timeout: EXEC_MS });
    return { ok: true, editors: installedEditors(r?.stdout, host.home()) };
  } catch {
    return { ok: false, editors: [] };
  }
}

// Opens `file` (an absolute path in a local checkout, checked by the caller) in `editor`. True when `open` exited 0.
export async function openInApp(host, editor, file) {
  if (!editorCandidates(host.home()).includes(editor?.app) || typeof file !== "string" || !file.startsWith("/")) return false;
  const { cmd, args } = openCommand(editor, file);
  try {
    const r = await host.exec(cmd, args, { timeout: EXEC_MS });
    return r?.code === 0;
  } catch {
    return false;
  }
}
