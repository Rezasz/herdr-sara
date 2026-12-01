// The editors "Open in editor" offers (SA-32). Pure: adapters/editors.js looks for them and runs the opener.
// macOS: each is an app bundle, and `open -a <app> <file>` hands the file to that app as a document. A file's default
// app is never offered: for some types it runs the file (a .command opens in Terminal and executes, a .jar launches).

export const LISTER = "/bin/ls";
export const OPENER = "/usr/bin/open";

// Bundle names, in the order the menu lists them: code editors, JetBrains IDEs, then Apple's and the classic Mac ones.
export const EDITOR_APPS = [
  "Visual Studio Code", "Visual Studio Code - Insiders", "Cursor", "Windsurf", "VSCodium", "Zed", "Zed Preview",
  "Sublime Text", "IntelliJ IDEA", "IntelliJ IDEA Ultimate", "IntelliJ IDEA CE", "IntelliJ IDEA Community Edition",
  "WebStorm", "PyCharm", "PyCharm Professional Edition", "PyCharm CE", "PyCharm Community Edition", "GoLand",
  "PhpStorm", "RubyMine", "CLion", "Rider", "RustRover", "DataGrip", "DataSpell", "Aqua", "Fleet", "Android Studio",
  "Xcode", "Nova", "BBEdit", "TextMate", "CotEditor", "MacVim", "Emacs", "TextEdit",
];

// Where apps are installed, first wins: the system folder, the owner's own, JetBrains Toolbox 1.x's, and Apple's
// (TextEdit is only in /System/Applications).
export function appFolders(home) {
  const h = String(home ?? "").replace(/\/+$/, "");
  return ["/Applications", `${h}/Applications`, `${h}/Applications/JetBrains Toolbox`, "/System/Applications"];
}

// Every bundle path to look for, folder by folder.
export function editorCandidates(home) {
  return appFolders(home).flatMap((folder) => EDITOR_APPS.map((name) => `${folder}/${name}.app`));
}

// The editors found, as [{name, app}] in EDITOR_APPS order, from the paths `ls -1d` printed. An app in two folders is
// listed once, from the first folder; a printed line that is not a candidate is ignored.
export function installedEditors(listed, home) {
  const lines = new Set(String(listed ?? "").split("\n").map((l) => l.trim()).filter(Boolean));
  const out = [];
  for (const name of EDITOR_APPS) {
    const app = appFolders(home).map((folder) => `${folder}/${name}.app`).find((p) => lines.has(p));
    if (app) out.push({ name, app });
  }
  return out;
}

// The command that opens `file` (an absolute path) in `editor`.
export function openCommand(editor, file) {
  return { cmd: OPENER, args: ["-a", editor.app, file] };
}
