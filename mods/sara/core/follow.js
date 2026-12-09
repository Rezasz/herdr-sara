// Following the owner's work (SA-35): Sara shows the project of the space Herdr shows, the way dynamic-board's header
// names the current project. Pure: Herdr's spaces and panes come in as data, decisions go out.
import { normalizePath, projectForCwd } from "./sessions.js";

const arr = (x) => (Array.isArray(x) ? x : []);
const lower = (s) => (typeof s === "string" ? s.trim().toLowerCase() : "");
const baseOf = (p) => {
  const n = normalizePath(p);
  return n && n !== "/" ? n.slice(n.lastIndexOf("/") + 1) : null;
};

// Where a space works, as dynamic-board reads it: the first pane with a folder in its shown tab, then in its other
// tabs, else the space's own folder. → {key, spaceId, machine, folder, name}. `key` changes when the space, its
// machine or that folder does.
export function placeOf(space, panes) {
  const tabs = arr(space?.tabs);
  const order = [...tabs.filter((t) => t?.active), ...tabs.filter((t) => !t?.active)].map((t) => t?.id);
  const ps = arr(panes);
  let cwd = null;
  for (const id of order) {
    cwd = ps.find((p) => p?.tab === id && typeof p?.cwd === "string" && p.cwd !== "")?.cwd ?? null;
    if (cwd) break;
  }
  const folder = normalizePath(cwd || space?.folder || "");
  const machine = space?.machine ?? null;
  return { key: `${space?.id ?? ""}|${machine ?? ""}|${folder ?? ""}`, spaceId: space?.id ?? null, machine, folder, name: typeof space?.name === "string" ? space.name : "" };
}

// The shown space's place, or null when no space is shown.
export function shownPlace(spaces, panes) {
  const s = arr(spaces).find((x) => x?.active);
  return s ? placeOf(s, panes) : null;
}

// The project a place belongs to → {projectId, how: "path" | "name"} or null.
// On this Mac the folder decides (a repo root, live checkout or workspace folder holding it). On another machine,
// where Sara's repos are not, a name decides: the space's first (Herdr names a space after its repo), then the
// folder's, so a subfolder such as `lumen/backend` never wins over its space. One project whose repo folder, name or
// id is that name ("…/_data/lumen" → lumen); two such projects decide nothing.
export function projectForPlace(place, projects) {
  if (!place) return null;
  const list = arr(projects);
  if (place.folder) {
    const id = projectForCwd(place.folder, list, place.machine);
    if (id) return { projectId: id, how: "path" };
  }
  if (place.machine === null) return null; // a folder here that no project holds is a new repo, not a name match
  for (const name of placeNames(place)) {
    const key = lower(name);
    const hits = list.filter((p) => lower(p?.id) === key || lower(p?.name) === key || arr(p?.repos).some((r) => lower(baseOf(r?.root)) === key));
    if (hits.length === 1) return { projectId: hits[0].id, how: "name" };
    if (hits.length > 1) return null;
  }
  return null;
}

// The names a place on another machine goes by, in the order they decide: the space's, then its folder's.
export function placeNames(place) {
  return [place?.name, baseOf(place?.folder)].filter((n) => lower(n) !== "" && lower(n) !== "~");
}

// One follow step. Sara acts once per place: a project picked by hand stays until the space or its folder changes.
// → {followed, select, tryAdd}: `followed` is the place key acted on (unchanged while there is nothing to decide
// yet), `select` a project id to select or null, `tryAdd` true when the place belongs to no project and an add
// should be tried.
export function followStep({ followed = null, place, match, selected = null, loaded }) {
  if (!place || place.key === followed) return { followed, select: null, tryAdd: false };
  if (match) return { followed: place.key, select: match.projectId === selected ? null : match.projectId, tryAdd: false };
  if (!loaded) return { followed, select: null, tryAdd: false }; // the registry is not read yet: decide later
  return { followed: place.key, select: null, tryAdd: Boolean(place.folder) };
}

// The project menu's order: projects with a space open in Herdr first, each group in registry order.
export function openFirst(projects, openIds) {
  const open = openIds instanceof Set ? openIds : new Set(arr(openIds));
  const list = arr(projects);
  return [...list.filter((p) => open.has(p?.id)), ...list.filter((p) => !open.has(p?.id))];
}

// The ids of projects that have a space open in Herdr.
export function openProjectIds(spaces, panes, projects) {
  const out = new Set();
  for (const s of arr(spaces)) {
    const m = projectForPlace(placeOf(s, panes), projects);
    if (m) out.add(m.projectId);
  }
  return out;
}

// Repo roots the owner removed from Sara: an auto-add skips them. Adding one back by hand clears it. At most `max`,
// newest kept.
// Case is ignored, as macOS folders do (heldBy's sameFolder).
export const isDismissed = (list, root) => arr(list).some((r) => lower(r) === lower(root));
export function dismissedAdd(list, roots, max = 200) {
  const next = arr(list).filter((r) => typeof r === "string" && !arr(roots).includes(r));
  return [...next, ...arr(roots).filter((r) => typeof r === "string")].slice(-max);
}
export function dismissedRemove(list, roots) {
  return arr(list).filter((r) => typeof r === "string" && !arr(roots).includes(r));
}
