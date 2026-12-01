// Sara's palette (design D8, recoloured in SA-31) and the fixed-offset labels. Pure: no imports, so Node tests load it.
// D8's roles hold: amber and gold are decisions and gates, cobalt is selection and primary actions. SA-31 (the owner:
// "too pale", "more tech savvy style colors") makes the accents signal colours, the way a terminal's ANSI set and a CI
// pipeline colour status: mint done, cyan working, blue queued or in review, violet idle, red blocked. Every text colour
// keeps 4.5:1 on its own chip wash over the card, the panel, the stage and a lifted row (a selected or hovered one),
// and a tone at the `edge` alpha over the card keeps 3:1 on the stage (the view tests measure both). The dark wash
// stays at 22: at 33 blue, red and violet chips fell to 4.1:1 on a lifted row (SA-31's review).
const FIXED = { chrome: "#080808", gold: "#feb12e", cobalt: "#1667f2", navy: "#122243" };

const LIGHT = {
  stage: "#f2f6ff", side: "#e9effb", panel: "#f8faff", card: "#ffffff", lift: "#dfe8fb", line: "#c9d5ec",
  lineSoft: "#d8e1f3", ink: "#121d33", body: "#2f4260", quiet: "#53688a", mint: "#036741", blue: "#1952c6",
  amber: "#8b4900", gray: "#56698a", red: "#ae102f", cyan: "#00627b", violet: "#6934d2",
  wash: "22", edge: "cc", // a tone's wash (a chip's fill) and its outline, as the alpha appended to its hex
};

const DARK = {
  stage: "#0a0f1f", side: "#0d1428", panel: "#0f1730", card: "#131c35", lift: "#1b2848", line: "#25355c",
  lineSoft: "#1c2948", ink: "#f1f5ff", body: "#c6d1e6", quiet: "#93a4c4", mint: "#34e39a", blue: "#5aa8ff",
  amber: "#ffbe45", gray: "#a3b3d1", red: "#ff7090", cyan: "#2fd8f5", violet: "#b294ff",
  wash: "22", edge: "88",
};

// `red` is outside the plan's list: WBS (waiting-session ring) and the red chip tone both need one.
export function tokens(dark) {
  return { ...FIXED, ...(dark ? DARK : LIGHT) };
}

// D8: the appearance setting picks the set (`settings().dark`); no setting means dark.
export function pickTokens(settings) {
  return tokens(settings?.dark !== false);
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n) => String(n).padStart(2, "0");

// "UTC+04:00" for a fixed offset in minutes; never the machine's zone, never DST.
export function utcLabel(offsetMin) {
  const sign = offsetMin < 0 ? "-" : "+";
  const abs = Math.abs(offsetMin);
  return `UTC${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

export function offsetLabel(offsetMin) {
  return `${utcLabel(offsetMin)} · fixed offset, no DST`;
}

// "1 Dec 2026, 04:59 UTC+04:00" from UTC ms; "" when there is no time.
export function asOfLabel(ms, offsetMin) {
  if (ms == null) return "";
  const d = new Date(ms + offsetMin * 60_000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} ${utcLabel(offsetMin)}`;
}
