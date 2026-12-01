// The one adapter file that imports "herdr": it turns Herdr's functions into the Host object the other adapters
// take as a parameter (plan: Shared contracts → Host). Node tests use makeNodeHost() from test/helpers/host.mjs.
import {
  agents, appHome, checking, exec, hc, home, knownAgents, machines, panes, readTextFile, run, setShared, spaces,
  terminals, watchFolder, window, writeTextFile,
} from "herdr";

export function makeHost() {
  return {
    exec: (cmd, args = [], opts = {}) => exec(cmd, args, opts),
    hc: (args) => hc(args),
    readTextFile: (path, opts = {}) => readTextFile(path, opts),
    writeTextFile: (path, text, expected) => writeTextFile(path, text, expected),
    watchFolder: (dir) => watchFolder(dir),
    run: (name, args = {}) => run(name, args),
    knownAgents: (opts) => knownAgents(opts),
    // Adapters can't import "herdr"; this is how the workspace bumps sara.rev so every copy re-renders.
    setShared: (key, value) => setShared(key, value),
    // Live data re-renders every copy; read it inside render, never poll it.
    herdr: () => ({ terminals: terminals(), agents: agents(), panes: panes(), spaces: spaces(), machines: machines() }),
    // window() is null under `herdr-app check`: read it as window()?.visible.
    visible: () => window()?.visible ?? false,
    now: () => Date.now(),
    home: () => home(),
    appHome: () => appHome(),
    checking: () => checking(),
  };
}
