// DOM-free logic of the agent finder (/agents/): which agents pass the filters, how they are
// grouped into hubs and ranked, how many hubs the list shows at a time, which hub stays selected,
// and how typed text resolves to a corporation. Split out of app.js so it is unit tested under
// plain Node without a browser (server/test/agents-page.test.ts).

/** BasicAgent (2), the storyline types (6, 7) and EpicArc (10): the page loads them in one request
 * so the Type filter switches without another download. */
export const AGENT_TYPE_IDS = "2,6,7,10";

/** At or below this width the page is one column and a hub's agents open under its row
 * (style.css uses the same breakpoint). */
export const stackedQuery = "(max-width: 860px)";

/** How many hubs the list draws at first, and how many "Show more" adds. */
export const RANK_PAGE = 100;

/**
 * The URL the agents are loaded from: every corporation, or one. The script in the head of
 * index.html builds the same URL to start the request before this module has arrived.
 */
export function agentsRequestUrl(corpId) {
  return corpId ? `/api/agents?corp=${encodeURIComponent(corpId)}&type=${AGENT_TYPE_IDS}` : `/api/agents?type=${AGENT_TYPE_IDS}`;
}

/** Collapses an agent's type id into the three buckets of the Type filter. */
export function agentBucket(agent) {
  if (agent.agent_type_id === 10) return "epic";
  if (agent.agent_type_id === 6 || agent.agent_type_id === 7) return "story";
  return "basic";
}

/** EVE rounds true security to one decimal for display, except that (0, 0.05) rounds up to 0.1,
 * so a system with positive security never shows 0.0. */
export function roundedSec(sec) {
  if (sec === null || sec === undefined) return null;
  if (sec > 0 && sec < 0.05) return 0.1;
  return Math.round(sec * 10) / 10;
}

export function secLabel(sec) {
  const rounded = roundedSec(sec);
  return rounded === null ? "?" : rounded.toFixed(1);
}

// The in-game security colour table (developers.eveonline.com/docs/guides/system-security).
const secPalette = {
  "1.0": "#2c75e1",
  "0.9": "#399aeb",
  "0.8": "#4ecef8",
  "0.7": "#60dba3",
  "0.6": "#71e754",
  "0.5": "#f5ff83",
  "0.4": "#dc6c06",
  "0.3": "#ce440f",
  "0.2": "#bb1116",
  "0.1": "#731f1f"
};
const nullsecColor = "#8d3163";

export function secColor(sec) {
  const rounded = roundedSec(sec);
  if (rounded === null || rounded <= 0) return nullsecColor;
  return secPalette[Math.min(rounded, 1).toFixed(1)] ?? nullsecColor;
}

/**
 * The agents that pass the filter buttons. Every filter value is the string its button carries;
 * "all" switches a filter off.
 */
export function filterAgents(agents, filters) {
  return agents.filter(
    (agent) =>
      (filters.type === "all" || agentBucket(agent) === filters.type) &&
      (filters.sec === "all" || agent.risk_tier === filters.sec) &&
      (filters.level === "all" || String(agent.level) === filters.level) &&
      (filters.division === "all" || String(agent.division_id) === filters.division) &&
      (filters.locator === "all" || agent.is_locator === 1)
  );
}

/**
 * system_id -> { story, epic }: the systems that host a storyline or epic-arc agent, whatever the
 * filters say. The Basic view marks those systems in the hub list.
 */
export function systemExtras(agents) {
  const map = new Map();
  for (const agent of agents) {
    const bucket = agentBucket(agent);
    if (bucket === "basic") continue;
    const entry = map.get(agent.system_id) ?? { story: false, epic: false };
    if (bucket === "story") entry.story = true;
    else entry.epic = true;
    map.set(agent.system_id, entry);
  }
  return map;
}

function groupKey(agent, groupBy) {
  if (groupBy === "station") return agent.station_id ?? `s${agent.agent_id}`;
  if (groupBy === "region") return agent.region_id ?? agent.region_name ?? 0;
  if (groupBy === "constellation") return agent.constellation_id ?? `c${agent.system_id}`;
  return agent.system_id;
}

// What a hub shows besides its agents. A station is finer than a system, so its label is the
// station and the system moves to the subtitle. Constellations and regions span many systems and
// carry no security status.
function describeGroup(agent, groupBy) {
  if (groupBy === "station") {
    return {
      label: agent.station_name ?? "In space",
      system: agent.system_name ?? "",
      region: agent.region_name ?? "",
      security: agent.security_status,
      riskTier: agent.risk_tier
    };
  }
  if (groupBy === "region") return { label: agent.region_name ?? "Unknown region", region: "" };
  if (groupBy === "constellation") return { label: agent.constellation_name ?? "Unknown constellation", region: agent.region_name ?? "" };
  return {
    label: agent.system_name ?? `System ${agent.system_id}`,
    region: agent.region_name ?? "",
    security: agent.security_status,
    riskTier: agent.risk_tier
  };
}

// One collator for every name comparison: the same order as String.prototype.localeCompare with
// no arguments, without building a collator for each comparison.
const nameOrder = new Intl.Collator();

/** Orders two agent or hub names the way the page lists them. */
export function compareNames(a, b) {
  return nameOrder.compare(a, b);
}

/**
 * Groups agents into hubs by "system", "station", "constellation" or "region" and ranks the hubs
 * so the best mission hubs come first: most level 5 agents, then most level 4, then most agents,
 * then the highest level, then the name.
 *
 * A hub is { key, label, search, region, system?, security?, riskTier?, agents, systemIds,
 * counts, maxLevel }: `counts[level]` is the number of agents of that level, `search` the label
 * in lower case for the name filter.
 */
export function rankGroups(agents, groupBy) {
  const map = new Map();
  for (const agent of agents) {
    const key = groupKey(agent, groupBy);
    let group = map.get(key);
    if (!group) {
      group = { key, ...describeGroup(agent, groupBy), agents: [], systemIds: new Set(), counts: [0, 0, 0, 0, 0, 0], maxLevel: 0 };
      group.search = group.label.toLowerCase();
      map.set(key, group);
    }
    group.agents.push(agent);
    group.systemIds.add(agent.system_id);
    if (agent.level >= 0 && agent.level <= 5) group.counts[agent.level] += 1;
    if (agent.level > group.maxLevel) group.maxLevel = agent.level;
  }
  return [...map.values()].sort(
    (a, b) =>
      b.counts[5] - a.counts[5] ||
      b.counts[4] - a.counts[4] ||
      b.agents.length - a.agents.length ||
      b.maxLevel - a.maxLevel ||
      compareNames(a.label, b.label)
  );
}

/** The hubs with at least `minimum` agents; 1 or less keeps them all. */
export function withMinimum(groups, minimum) {
  return minimum > 1 ? groups.filter((group) => group.agents.length >= minimum) : groups;
}

/** The hubs whose name contains the typed text, in any case; empty text keeps them all. */
export function matchingName(groups, query) {
  const needle = String(query ?? "").trim().toLowerCase();
  return needle ? groups.filter((group) => group.search.includes(needle)) : groups;
}

/**
 * The levels of the bars a hub row draws, highest first and at most `limit` of them: counts of
 * two level 5 and three level 3 agents give [5, 5, 3, 3, 3].
 */
export function barLevels(counts, limit = 12) {
  const levels = [];
  for (let level = 5; level >= 1 && levels.length < limit; level -= 1) {
    const take = Math.min(counts[level] ?? 0, limit - levels.length);
    for (let index = 0; index < take; index += 1) levels.push(level);
  }
  return levels;
}

/** How many hubs are shown after one more page: `shown` plus a page, never more than `total`. */
export function nextShown(shown, total, page = RANK_PAGE) {
  return Math.min(total, shown + page);
}

/**
 * The hub that is selected after the list changed. A selection that is still among the shown
 * hubs stays. Otherwise the wide layout falls back to the first hub, because its agent table is
 * always on screen, and the stacked layout to none, because there a hub opens only when tapped.
 * Null when nothing is selected.
 */
export function keptSelection(shownGroups, selectedKey, stacked) {
  if (selectedKey !== null && shownGroups.some((group) => group.key === selectedKey)) return selectedKey;
  if (stacked || shownGroups.length === 0) return null;
  return shownGroups[0].key;
}

/** An agent table's order: highest level first, then by name. Returns a new array. */
export function sortedForDetail(agents) {
  return agents.slice().sort((a, b) => b.level - a.level || compareNames(a.agent_name, b.agent_name));
}

function startsTheName(name, needle) {
  return name.startsWith(needle);
}

// True when `needle` occurs in `name` at the start of a word (after a space, hyphen, apostrophe
// or other character that is neither a letter nor a digit).
function startsAWord(name, needle) {
  for (let index = name.indexOf(needle); index !== -1; index = name.indexOf(needle, index + 1)) {
    if (index === 0 || !/[\p{L}\p{N}]/u.test(name[index - 1])) return true;
  }
  return false;
}

/**
 * The corporation that typed text names, or null. The text resolves only when it names exactly
 * one corporation: by its exact name, else as the start of one name, else as the start of a word
 * in one name. Text that fits several corporations by the first tier that fits any resolves to
 * none, so typing toward a name never switches to a corporation the visitor did not mean.
 *
 * These are the rules of the LP calculator's owner box for corporations (matchOwnerSearch in
 * /lp/ui-model.js). They are repeated here so this page does not download that 30 KB module for
 * one function; server/test/agents-page.test.ts checks that both give the same answers.
 */
export function resolveCorpOption(options, value) {
  const corps = Array.isArray(options) ? options : [];
  const needle = String(value ?? "").trim().toLowerCase();
  if (!needle) return null;
  const nameOf = (corp) => String(corp?.name ?? corp?.corp_name ?? "").toLowerCase();
  const exact = corps.find((corp) => nameOf(corp) === needle);
  if (exact) return exact;
  for (const matches of [startsTheName, startsAWord]) {
    const found = corps.filter((corp) => matches(nameOf(corp), needle));
    if (found.length === 0) continue;
    return found.length === 1 ? found[0] : null;
  }
  return null;
}
