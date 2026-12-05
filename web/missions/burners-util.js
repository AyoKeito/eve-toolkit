// DOM-free helpers for the Anomic burners guide (/missions/burners): EFT parsing, the rows a fit
// panel shows, variant ordering, enemy-ship detection, difficulty levels, and the small pieces of
// navigation logic. Split out of burners.js, for the same reason as combat-stats.js and
// missions-ewar.js: the logic is unit tested under plain Node without a DOM
// (server/test/burners-page.test.ts).

/** Below this width the side menu becomes the "Jump to" bar that sticks to the top (burners.css). */
export const railFoldQuery = "(max-width: 900px)";

/** Below this width a fit's module list starts folded; the copy button stays in view. */
export const phoneQuery = "(max-width: 700px)";

/** How far below the top of the viewport a section counts as reached, per layout. A link target
 * stops at burners.css's scroll-margin-top (78px under the sticky topbar, 128px under the topbar
 * plus the "Jump to" bar, 64px under the bar alone on a phone); the line sits 18px below that. */
export const readingLine = { wide: 96, tablet: 146, phone: 82 };

// Parses a single EFT clipboard block into its ship/fit name and module/cargo lines.
// Cargo & charges lines are the ones ending in "xN" (e.g. "Nova Rage Rocket x6486");
// everything else between the header and end-of-text is a fitted module/rig line.
export function parseEft(eft) {
  const lines = String(eft || "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const header = lines[0] || "";
  const headerMatch = header.match(/^\[(.+?),\s*(.+)\]$/);
  const shipName = headerMatch ? headerMatch[1] : "";
  const fitName = headerMatch ? headerMatch[2] : header;
  const modules = [];
  const cargo = [];
  for (const line of lines.slice(1)) {
    if (isCargoLine(line)) cargo.push(line);
    else modules.push(line);
  }
  return { shipName, fitName, modules, cargo };
}

export function isCargoLine(line) {
  return /\sx\d+$/.test(line);
}

export function isEmptySlotLine(line) {
  return /^\[Empty .*slot\]$/i.test(line);
}

/**
 * Merges each run of identical neighbouring lines into one entry with a count:
 * ["A", "A", "B", "A"] gives A x2, B x1, A x1. Only neighbours merge, so the order of an EFT
 * block (low, mid, high slots, then rigs) is kept.
 */
export function mergeRepeats(lines) {
  const merged = [];
  for (const line of lines) {
    const last = merged[merged.length - 1];
    if (last && last.name === line) last.count += 1;
    else merged.push({ name: line, count: 1 });
  }
  return merged;
}

/** "Nova Rage Rocket x6486" gives { name: "Nova Rage Rocket", quantity: 6486 }. */
export function parseCargoLine(line) {
  const match = /^(.+?)\sx(\d+)$/.exec(line);
  if (!match) throw new Error(`burners: not a cargo line: ${line}`);
  return { name: match[1], quantity: Number(match[2]) };
}

/**
 * What a fit panel shows for one EFT block: the ship and fit name, the fitted modules with
 * repeats merged, and the cargo lines split into name and quantity. `moduleCount` counts fitted
 * modules, not rows, and leaves out empty slots. The copy button copies the EFT block itself,
 * never this view.
 */
export function fitView(eft) {
  const { shipName, fitName, modules, cargo } = parseEft(eft);
  return {
    shipName,
    fitName,
    moduleCount: modules.filter((line) => !isEmptySlotLine(line)).length,
    rows: mergeRepeats(modules).map(({ name, count }) => ({ name, count, empty: isEmptySlotLine(name) })),
    cargo: cargo.map(parseCargoLine)
  };
}

// Standard variant first, then original order otherwise: the "recommended" fit reads
// as the default tab without the seed data needing to list it first.
export function sortVariants(variants) {
  return (variants || [])
    .map((v, i) => ({ v, i }))
    .sort((a, b) => {
      const pa = a.v.tier === "standard" ? 0 : 1;
      const pb = b.v.tier === "standard" ? 0 : 1;
      return pa - pb || a.i - b.i;
    })
    .map((x) => x.v);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * The known ship names a mission's "enemy" line mentions, in the order they appear:
 * "2x Burner Sentinel + Burner Ashimmu" gives ["Sentinel", "Ashimmu"]. Where two names match at
 * the same place the longer one wins. `shipNames` is any iterable of ship names (the keys of the
 * payload's ship_type_ids). An enemy line that names no known ship gives [].
 */
export function findEnemyShips(text, shipNames) {
  if (!text) return [];
  const hits = [];
  for (const name of shipNames) {
    const match = new RegExp("\\b" + escapeRegExp(name) + "\\b", "i").exec(text);
    if (match) hits.push({ name, index: match.index });
  }
  hits.sort((a, b) => a.index - b.index || b.name.length - a.name.length);
  const found = [];
  let coveredUntil = -1;
  for (const hit of hits) {
    if (hit.index < coveredUntil) continue;
    found.push(hit.name);
    coveredUntil = hit.index + hit.name.length;
  }
  return found;
}

/**
 * Splits an enemy line into the main opponent and the rest, at the first " + ", " - " or " (":
 * "Burner Enyo + 2 logistics frigates" gives { main: "Burner Enyo", rest: "+ 2 logistics frigates" }.
 * No text is dropped: main and rest together are the whole line.
 */
export function splitEnemy(text) {
  const value = String(text || "").trim();
  const match = /\s(?:[+-]\s|\()/.exec(value);
  if (!match) return { main: value, rest: "" };
  return { main: value.slice(0, match.index), rest: value.slice(match.index).trim() };
}

export function missionNameLookup(categories) {
  const map = new Map();
  for (const cat of categories || []) for (const m of cat.missions || []) map.set(m.id, m.name);
  return map;
}

const DIFFICULTY_LEVELS = { entry: 1, medium: 2, highest: 3 };

/** The difficulty values the page has a colour and a meter for (burners.css [data-difficulty]). */
export const knownDifficulties = Object.keys(DIFFICULTY_LEVELS);

/** 1 to 3 for entry, medium and highest; 0 for a category without a difficulty or an unknown one. */
export function difficultyLevel(difficulty) {
  return DIFFICULTY_LEVELS[difficulty] ?? 0;
}

/** "Entry difficulty" for "entry"; "" for a category without a difficulty. */
export function difficultyLabel(difficulty) {
  if (!difficulty) return "";
  const word = String(difficulty);
  return `${word.charAt(0).toUpperCase()}${word.slice(1)} difficulty`;
}

const FACTS_LABELS = [
  ["hulls", "Hulls"],
  ["enemies", "Enemies"],
  ["challenge", "Challenge"],
  ["investment", "Investment"],
  ["income", "Income"]
];

// Ordered [label, value] pairs for a category's fact strip, skipping unset facts.
export function factsEntries(facts) {
  return FACTS_LABELS.filter(([key]) => facts && facts[key]).map(([key, label]) => [label, facts[key]]);
}

/**
 * The short facts of one variant or unified build, in display order: { key, label, value }.
 * The guide's "orbit" text already says "Orbit at 18 km" or "Keep at range 1700m", so its label is
 * "Position", not a second "Orbit".
 */
export function keyFacts(subject) {
  const facts = [];
  const quick = subject.quick || {};
  if (quick.orbit) facts.push({ key: "position", label: "Position", value: quick.orbit });
  if (quick.ammo && quick.ammo.length) facts.push({ key: "ammo", label: "Ammo", value: quick.ammo.join(" / ") });
  if (subject.cost) facts.push({ key: "cost", label: "Cost", value: subject.cost });
  if (subject.missions_to_profit != null) {
    const count = Number(subject.missions_to_profit);
    facts.push({ key: "payback", label: "Pays off after", value: `${count} ${count === 1 ? "mission" : "missions"}` });
  }
  return facts;
}

/** How many mission guides (cards) and how many fits (variants plus unified builds) the guide holds. */
export function guideCounts(data) {
  let guides = 0;
  let fits = 0;
  for (const category of data.categories || []) {
    for (const mission of category.missions || []) {
      guides += 1;
      fits += (mission.variants || []).filter((variant) => variant.eft).length;
    }
  }
  fits += (data.unified_builds || []).filter((build) => build.eft).length;
  return { guides, fits };
}

/**
 * The id of the section being read: the last one, in page order, whose top is at or above `line`
 * (pixels from the top of the viewport). A category holds its missions, so a mission wins over its
 * category once its own top reaches the line. Null while no section has reached the line.
 *
 * @param {{ id: string, top: number }[]} sections in page order
 * @param {number} line
 */
export function sectionAt(sections, line) {
  let current = null;
  for (const section of sections) {
    if (section.top <= line) current = section.id;
  }
  return current;
}

/**
 * Which tab a key press moves to in a row of `count` tabs: the arrow keys wrap around, Home and
 * End jump to the ends. Null for any other key.
 */
export function nextTabIndex(current, count, key) {
  if (count <= 0) return null;
  if (key === "ArrowRight") return (current + 1) % count;
  if (key === "ArrowLeft") return (current - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}
