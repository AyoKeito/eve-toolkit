// DOM-free logic of the agent finder (/agents/): which agents pass the filters, how they are
// grouped into hubs and ranked, how many hubs the list shows at a time, which hub stays selected,
// what the page address says about the view, and how typed text resolves to a corporation. Split
// out of app.js so it is unit tested under plain Node without a browser
// (server/test/agents-page.test.ts).

/** BasicAgent (2), the storyline types (6, 7) and EpicArc (10): the page loads them in one request
 * so the Type filter switches without another download. */
export const AGENT_TYPE_IDS = "2,6,7,10";

/** At or below this width the page is one column and a hub's agents open under its row
 * (style.css uses the same breakpoint). */
export const stackedQuery = "(max-width: 860px)";

/** How many hubs the list draws at first, and how many "Show more" adds. */
export const RANK_PAGE = 100;

/** What the hub list can be ranked by: the agents of one level ("5" to "1") or all of them. */
export const SORT_KEYS = ["5", "4", "3", "2", "1", "all"];

/** The ranking the page opens with: most level 5 agents first. */
export const DEFAULT_SORT = "5";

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
// station. Systems and stations also carry the names of the places they lie in and a security
// status; constellations and regions span many systems and have none.
function describeGroup(agent, groupBy) {
  if (groupBy === "station") {
    return {
      label: agent.station_name ?? "In space",
      system: agent.system_name ?? "",
      constellation: agent.constellation_name ?? "",
      region: agent.region_name ?? "",
      security: agent.security_status,
      riskTier: agent.risk_tier
    };
  }
  if (groupBy === "region") return { label: agent.region_name ?? "Unknown region", region: "" };
  if (groupBy === "constellation") return { label: agent.constellation_name ?? "Unknown constellation", region: agent.region_name ?? "" };
  return {
    label: agent.system_name ?? `System ${agent.system_id}`,
    constellation: agent.constellation_name ?? "",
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

// The order the page opens with: most level 5 agents, then most level 4, then most agents, then
// the highest level, then the name.
function byRank(a, b) {
  return (
    b.counts[5] - a.counts[5] ||
    b.counts[4] - a.counts[4] ||
    b.agents.length - a.agents.length ||
    b.maxLevel - a.maxLevel ||
    compareNames(a.label, b.label)
  );
}

function orderFor(sortBy) {
  if (sortBy === DEFAULT_SORT) return byRank;
  if (sortBy === "all") return (a, b) => b.agents.length - a.agents.length || byRank(a, b);
  if (!SORT_KEYS.includes(sortBy)) throw new Error(`agents-util.js: "${sortBy}" is not something the hub list can be ranked by`);
  const level = Number(sortBy);
  return (a, b) => b.counts[level] - a.counts[level] || byRank(a, b);
}

/**
 * Groups agents into hubs by "system", "station", "constellation" or "region" and ranks the hubs.
 * `sortBy` is one of SORT_KEYS: "5" (the default) puts the hubs with the most level 5 agents
 * first, then most level 4, then most agents, then the highest level, then the name. Another
 * level, or "all" for the number of agents, ranks by that first and by the default order after.
 *
 * A hub is { key, label, search, region, system?, constellation?, security?, riskTier?, agents,
 * systemIds, counts, maxLevel }: `counts[level]` is the number of agents of that level, `search`
 * the label in lower case for the name filter.
 */
export function rankGroups(agents, groupBy, sortBy = DEFAULT_SORT) {
  const order = orderFor(sortBy);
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
  return [...map.values()].sort(order);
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

/** The largest number in any one level cell of the hubs; 0 when there are none. */
export function largestCell(groups) {
  let largest = 0;
  for (const group of groups) {
    for (let level = 1; level <= 5; level += 1) {
      if (group.counts[level] > largest) largest = group.counts[level];
    }
  }
  return largest;
}

/**
 * How strongly a level cell is tinted: 0 for an empty cell, else 1 (faint) to 5 (strong). The
 * step grows with the square root of the cell's share of the largest cell in the list, so the
 * difference between 1 and 4 agents shows as well as the one between 10 and 19.
 */
export function heatStep(count, largest) {
  if (!(count > 0)) return 0;
  if (!(largest > count)) return 5;
  return 1 + Math.floor(4 * Math.sqrt(count / largest));
}

/** "2 level 5, 9 level 4": a hub's agents per level in words, highest level first. */
export function levelSummary(counts) {
  const parts = [];
  for (let level = 5; level >= 1; level -= 1) {
    if (counts[level] > 0) parts.push(`${counts[level]} level ${level}`);
  }
  return parts.join(", ");
}

// One formatter for every number the page shows. Number.prototype.toLocaleString would build a
// new one on each call, which adds up over a hundred hub rows.
const wholeNumbers = new Intl.NumberFormat("en-US");

/** A whole number as the page writes it: "38", "1,612". */
export function formatCount(count) {
  return count > -1000 && count < 1000 ? String(count) : wholeNumbers.format(count);
}

/** "1 agent", "1,612 systems": a number with its noun in the right form. */
export function countOf(count, one, many) {
  return `${formatCount(count)} ${count === 1 ? one : many}`;
}

/** How many hubs are shown after one more page: `shown` plus a page, never more than `total`. */
export function nextShown(shown, total, page = RANK_PAGE) {
  return Math.min(total, shown + page);
}

/** How many hubs must be shown, in whole pages, for the hub at `index` to be among them. */
export function shownThrough(index, total, page = RANK_PAGE) {
  return Math.min(total, Math.ceil((index + 1) / page) * page);
}

/**
 * Why the hub list is empty, which decides what the page offers: "filters" when no agent passes
 * the filter buttons, "minimum" when agents pass but no hub has enough of them, "name" when hubs
 * exist and only the typed name matches none.
 */
export function emptyReason({ matchingAgents, hubs, hubsWithMinimum }) {
  if (matchingAgents === 0 || hubs === 0) return "filters";
  if (hubsWithMinimum === 0) return "minimum";
  return "name";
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

/**
 * An NPC station is named "<orbit> - <facility>", where the orbit starts with the solar system:
 * "Auga X - Moon 3 - Brutor Tribe Bureau". Returns the two parts, split at the last " - ". With
 * `systemName` the orbit loses that prefix ("X - Moon 3"), for use under a heading that already
 * names the system. A name without " - " is all facility.
 */
export function stationParts(stationName, systemName = "") {
  const name = String(stationName ?? "");
  const cut = name.lastIndexOf(" - ");
  if (cut === -1) return { orbit: "", facility: name };
  let orbit = name.slice(0, cut);
  if (systemName && orbit.startsWith(`${systemName} `)) orbit = orbit.slice(systemName.length + 1);
  return { orbit, facility: name.slice(cut + 3) };
}

// Dotlan writes names into its addresses with underscores for spaces.
const dotlanName = (name) => encodeURIComponent(String(name).replaceAll(" ", "_"));

/**
 * The Dotlan EveMaps page of a hub, or null when its agents lack the name the address needs: the
 * system page for a system or a station, the region map for a constellation or a region. (Dotlan
 * answers 200 for any second name after a region, so a constellation cannot be linked safely.)
 */
export function dotlanUrl(group, groupBy) {
  const agent = group.agents[0];
  if (!agent) return null;
  const base = "https://evemaps.dotlan.net";
  if (groupBy === "system" || groupBy === "station") return agent.system_name ? `${base}/system/${dotlanName(agent.system_name)}` : null;
  return agent.region_name ? `${base}/map/${dotlanName(agent.region_name)}` : null;
}

// ---- the view in the page address ----

const GROUPS = ["system", "station", "constellation", "region"];
const TYPES = ["all", "basic", "story", "epic"];
// How the address names a value, and the value the filter buttons carry.
const SEC_PARAM = { high: "HIGHSEC", low: "LOWSEC", null: "NULLSEC" };
const DIVISION_PARAM = { distribution: "22", mining: "23", security: "24" };

const paramFor = (table, value) => Object.keys(table).find((name) => table[name] === value);

/** The view the page opens with when its address says nothing. */
export function defaultView() {
  return { corp: "", group: "system", type: "all", sec: "all", level: "all", division: "all", locator: "all", min: "1", sort: DEFAULT_SORT, hub: null };
}

/**
 * Reads the view out of the query string of the page address. Anything missing or not understood
 * keeps its default, so an old or mistyped link still opens the page.
 *
 * corp (digits), group, type, sec (high, low, null), level (1 to 5), div (distribution, mining,
 * security), locator (1), min (2 to 5), sort (4, 3, 2, 1, all) and hub (the key of the open hub).
 */
export function parsePageQuery(search) {
  const params = new URLSearchParams(search);
  const view = defaultView();
  const corp = params.get("corp");
  if (corp !== null && /^\d+$/.test(corp)) view.corp = corp;
  const group = params.get("group");
  if (GROUPS.includes(group)) view.group = group;
  const type = params.get("type");
  if (TYPES.includes(type)) view.type = type;
  const sec = params.get("sec");
  if (sec !== null && Object.hasOwn(SEC_PARAM, sec)) view.sec = SEC_PARAM[sec];
  const level = params.get("level");
  if (level !== null && /^[1-5]$/.test(level)) view.level = level;
  const division = params.get("div");
  if (division !== null && Object.hasOwn(DIVISION_PARAM, division)) view.division = DIVISION_PARAM[division];
  if (params.get("locator") === "1") view.locator = "1";
  const min = params.get("min");
  if (min !== null && /^[2-5]$/.test(min)) view.min = min;
  const sort = params.get("sort");
  if (SORT_KEYS.includes(sort)) view.sort = sort;
  // Hub keys are ids; the two lettered forms stand in for a missing station or constellation id.
  const hub = params.get("hub");
  if (hub !== null && /^\d+$/.test(hub)) view.hub = Number(hub);
  else if (hub !== null && /^[sc]\d+$/.test(hub)) view.hub = hub;
  return view;
}

/**
 * The query string for a view, without the "?": only what differs from the default view, so the
 * plain address stays plain. parsePageQuery reads it back to the same view.
 */
export function pageQuery(view) {
  const params = new URLSearchParams();
  if (view.corp) params.set("corp", view.corp);
  if (view.group !== "system") params.set("group", view.group);
  if (view.type !== "all") params.set("type", view.type);
  const sec = paramFor(SEC_PARAM, view.sec);
  if (sec) params.set("sec", sec);
  if (view.level !== "all") params.set("level", view.level);
  const division = paramFor(DIVISION_PARAM, view.division);
  if (division) params.set("div", division);
  if (view.locator === "1") params.set("locator", "1");
  if (view.min !== "1") params.set("min", view.min);
  if (view.sort !== DEFAULT_SORT) params.set("sort", view.sort);
  if (view.hub !== null && view.hub !== undefined) params.set("hub", String(view.hub));
  return params.toString();
}

const TYPE_NAMES = { basic: "Basic", story: "Storyline", epic: "Epic arc" };
const SEC_NAMES = { HIGHSEC: "Highsec", LOWSEC: "Lowsec", NULLSEC: "Nullsec" };
const DIVISION_NAMES = { 22: "Distribution", 23: "Mining", 24: "Security" };

/**
 * The filters that are switched on, by short name and in the order of the filter card: "Basic",
 * "L4", "Security", "Highsec", "Locators", "3+ agents". Empty when every filter shows all. The
 * page counts them, lists them next to the folded filter card and offers "Reset filters" for them.
 */
export function activeFilterNames(filters) {
  const names = [];
  if (filters.type !== "all") names.push(TYPE_NAMES[filters.type] ?? filters.type);
  if (filters.level !== "all") names.push(`L${filters.level}`);
  if (filters.division !== "all") names.push(DIVISION_NAMES[filters.division] ?? `Division ${filters.division}`);
  if (filters.sec !== "all") names.push(SEC_NAMES[filters.sec] ?? filters.sec);
  if (filters.locator !== "all") names.push("Locators");
  if (filters.min !== "1") names.push(`${filters.min}+ agents`);
  return names;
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
