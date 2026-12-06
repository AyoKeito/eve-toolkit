import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { load as loadHtml } from "cheerio";
import {
  AGENT_TYPE_IDS,
  DEFAULT_SORT,
  RANK_PAGE,
  SORT_KEYS,
  activeFilterNames,
  agentBucket,
  agentsRequestUrl,
  compareNames,
  countOf,
  defaultView,
  dotlanUrl,
  emptyReason,
  filterAgents,
  formatCount,
  heatStep,
  keptSelection,
  largestCell,
  levelSummary,
  matchingName,
  nextShown,
  pageQuery,
  parsePageQuery,
  rankGroups,
  resolveCorpOption,
  roundedSec,
  secColor,
  secLabel,
  shownThrough,
  sortedForDetail,
  stackedQuery,
  stationParts,
  systemExtras,
  withMinimum,
  type Agent,
  type AgentFilters,
  type PageView,
  type SortKey
} from "../../web/agents/agents-util.js";
import { resolveCorpOption as lpResolveCorpOption } from "../../web/lp/ui-model.js";

/*
 * The agent finder (/agents/): the page (web/agents/index.html), its script (app.js), the DOM-free
 * logic (agents-util.js) and the stylesheet (style.css).
 *
 * The page is built in the browser, so nothing here renders it. These tests pin the logic the
 * rendering leans on (filters, ranking, paging, selection, the view in the page address,
 * corporation matching), the request the page head starts before the script arrives, and the
 * markup and style rules the script and the two layouts need.
 */

const appJs = fs.readFileSync(path.resolve("web/agents/app.js"), "utf8");
const utilJs = fs.readFileSync(path.resolve("web/agents/agents-util.js"), "utf8");
const styleCss = fs.readFileSync(path.resolve("web/agents/style.css"), "utf8");
const indexHtml = fs.readFileSync(path.resolve("web/agents/index.html"), "utf8");
const page = loadHtml(indexHtml);

let nextAgentId = 1;

/** A level 1 Security agent of Caldari Navy in Jita 4-4, with the given fields changed. */
function agent(fields: Partial<Agent> = {}): Agent {
  const id = nextAgentId++;
  return {
    agent_id: id,
    agent_name: `Agent ${id}`,
    level: 1,
    is_locator: 0,
    in_space: 0,
    station_id: 60003760,
    station_name: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
    system_id: 30000142,
    system_name: "Jita",
    security_status: 0.9459,
    risk_tier: "HIGHSEC",
    region_id: 10000002,
    region_name: "The Forge",
    constellation_id: 20000020,
    constellation_name: "Kimotoro",
    division_id: 24,
    division_name: "Security",
    agent_type_id: 2,
    agent_type_name: "BasicAgent",
    corp_id: 1000035,
    corp_name: "Caldari Navy",
    arc_id: null,
    arc_name: null,
    ...fields
  };
}

/** Agents of the given levels in one system, named like the system. */
function systemAgents(systemId: number, systemName: string, levels: number[], fields: Partial<Agent> = {}): Agent[] {
  return levels.map((level) => agent({ system_id: systemId, system_name: systemName, station_id: systemId * 10, station_name: `${systemName} I - Station`, level, ...fields }));
}

const noFilters: AgentFilters = { type: "all", sec: "all", level: "all", division: "all", locator: "all" };

/** The text of a CSS block that starts at `opening` (an at-rule prelude), braces matched. */
function cssBlock(css: string, opening: string): string {
  const start = css.indexOf(opening);
  assert.notEqual(start, -1, `the stylesheet has no "${opening}" block`);
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  throw new Error(`the "${opening}" block never closes`);
}

/** The source of a top-level function of app.js, up to the closing brace in column 0. */
function appFunction(name: string): string {
  const found = new RegExp(`\\n(?:async )?function ${name}\\([^)]*\\) \\{\\n[\\s\\S]*?\\n\\}\\n`).exec(appJs);
  assert.ok(found, `app.js has no function ${name}`);
  return found[0];
}

test("agents util: type buckets and the security label and colour", () => {
  assert.equal(agentBucket({ agent_type_id: 2 }), "basic");
  assert.equal(agentBucket({ agent_type_id: 6 }), "story");
  assert.equal(agentBucket({ agent_type_id: 7 }), "story");
  assert.equal(agentBucket({ agent_type_id: 10 }), "epic");

  // The game never shows 0.0 for a system with positive security.
  assert.equal(roundedSec(0.04), 0.1);
  assert.equal(roundedSec(0.449), 0.4);
  assert.equal(roundedSec(-0.3), -0.3);
  assert.equal(roundedSec(null), null);
  assert.equal(secLabel(0.9459), "0.9");
  assert.equal(secLabel(0.04), "0.1");
  assert.equal(secLabel(undefined), "?");
  assert.equal(secColor(0.9459), "#399aeb");
  assert.equal(secColor(1), "#2c75e1");
  assert.equal(secColor(0.04), "#731f1f");
  assert.equal(secColor(0), "#8d3163");
  assert.equal(secColor(-0.5), "#8d3163");
  assert.equal(secColor(null), "#8d3163");
});

test("agents util: each filter button narrows the agents, and 'all' switches a filter off", () => {
  const basic = agent({ level: 4, division_id: 24, risk_tier: "HIGHSEC" });
  const lowsecMining = agent({ level: 2, division_id: 23, risk_tier: "LOWSEC" });
  const storyline = agent({ level: 4, agent_type_id: 6, risk_tier: "HIGHSEC" });
  const epic = agent({ level: 1, agent_type_id: 10, risk_tier: "NULLSEC", is_locator: 0 });
  const locator = agent({ level: 3, is_locator: 1, risk_tier: "HIGHSEC" });
  const agents = [basic, lowsecMining, storyline, epic, locator];

  assert.deepEqual(filterAgents(agents, noFilters), agents);
  assert.deepEqual(filterAgents(agents, { ...noFilters, type: "basic" }), [basic, lowsecMining, locator]);
  assert.deepEqual(filterAgents(agents, { ...noFilters, type: "story" }), [storyline]);
  assert.deepEqual(filterAgents(agents, { ...noFilters, type: "epic" }), [epic]);
  assert.deepEqual(filterAgents(agents, { ...noFilters, sec: "LOWSEC" }), [lowsecMining]);
  assert.deepEqual(filterAgents(agents, { ...noFilters, level: "4" }), [basic, storyline]);
  assert.deepEqual(filterAgents(agents, { ...noFilters, division: "23" }), [lowsecMining]);
  assert.deepEqual(filterAgents(agents, { ...noFilters, locator: "1" }), [locator]);
  assert.deepEqual(filterAgents(agents, { ...noFilters, type: "basic", level: "4", sec: "HIGHSEC" }), [basic]);
  // The filter values are the strings the buttons carry: the state object of app.js is passed as is.
  assert.match(appJs, /view\.agents = filterAgents\(state\.agents, state\);/);
});

test("agents util: the systems that also host a storyline or epic-arc agent", () => {
  const extras = systemExtras([
    agent({ system_id: 1 }),
    agent({ system_id: 2, agent_type_id: 6 }),
    agent({ system_id: 3, agent_type_id: 10 }),
    agent({ system_id: 3, agent_type_id: 7 })
  ]);
  assert.equal(extras.has(1), false);
  assert.deepEqual(extras.get(2), { story: true, epic: false });
  assert.deepEqual(extras.get(3), { story: true, epic: true });
});

test("agents util: hubs rank by level 5 agents, then level 4, then size, then top level, then name", () => {
  const agents = [
    ...systemAgents(1, "Many Small", [1, 1, 1, 1, 1, 1]),
    ...systemAgents(2, "One Five", [5]),
    ...systemAgents(3, "Two Fours", [4, 4]),
    ...systemAgents(4, "One Four Big", [4, 1, 1]),
    ...systemAgents(5, "One Four", [4, 1]),
    ...systemAgents(6, "Pair Three", [3, 1]),
    ...systemAgents(7, "Pair Two B", [2, 1]),
    ...systemAgents(8, "Pair Two A", [2, 1])
  ];
  const groups = rankGroups(agents, "system");
  assert.deepEqual(
    groups.map((group) => group.label),
    ["One Five", "Two Fours", "One Four Big", "One Four", "Many Small", "Pair Three", "Pair Two A", "Pair Two B"]
  );

  const [five] = groups;
  assert.equal(five.key, 2);
  assert.equal(five.search, "one five");
  assert.deepEqual(five.counts, [0, 0, 0, 0, 0, 1]);
  assert.equal(five.maxLevel, 5);
  const big = groups[2];
  assert.deepEqual(big.counts, [0, 2, 0, 0, 1, 0]);
  assert.equal(big.agents.length, 3);
  assert.deepEqual([...big.systemIds], [4]);
  assert.equal(big.security, 0.9459);
  assert.equal(big.region, "The Forge");

  // Names order as String.prototype.localeCompare orders them, which the page used before.
  const names = ["Zinkon", "abagawa", "Abagawa", "4-HWWF", "Émile", "Egbinger", "N-RAEL", "Nonni"];
  assert.deepEqual([...names].sort(compareNames), [...names].sort((a, b) => a.localeCompare(b)));
});

test("agents util: the four groupings key and label their hubs", () => {
  const first = agent({ level: 4 });
  const second = agent({ level: 2, station_id: 60003466, station_name: "Jita IV - Caldari Business Tribunal Bureau Offices" });
  const elsewhere = agent({ level: 3, system_id: 30000144, system_name: "Perimeter", station_id: 60000001, station_name: "Perimeter II - Station", security_status: 0.953 });
  const far = agent({ level: 1, system_id: 30002187, system_name: "Amarr", station_id: 60008494, station_name: "Amarr VIII (Oris) - Emperor Family Academy", constellation_id: 20000322, constellation_name: "Throne Worlds", region_id: 10000043, region_name: "Domain", security_status: 1 });
  const agents = [first, second, elsewhere, far];

  const stations = rankGroups(agents, "station");
  assert.equal(stations.length, 4);
  assert.deepEqual(stations[0], { ...stations[0], key: 60003760, label: "Jita IV - Moon 4 - Caldari Navy Assembly Plant", system: "Jita", region: "The Forge", riskTier: "HIGHSEC" });

  const constellations = rankGroups(agents, "constellation");
  assert.deepEqual(constellations.map((group) => [group.key, group.label, group.region, group.agents.length, group.systemIds.size]), [
    [20000020, "Kimotoro", "The Forge", 3, 2],
    [20000322, "Throne Worlds", "Domain", 1, 1]
  ]);
  assert.equal(constellations[0].security, undefined, "a constellation spans systems and has no security status");

  const regions = rankGroups(agents, "region");
  assert.deepEqual(regions.map((group) => [group.key, group.label, group.region]), [
    [10000002, "The Forge", ""],
    [10000043, "Domain", ""]
  ]);

  // Rows the import left without a station or a name still group and get a label.
  const loose = rankGroups([agent({ agent_id: 777, station_id: null, station_name: null }), agent({ system_id: 9, system_name: null })], "station");
  assert.deepEqual(loose.map((group) => [group.key, group.label]).sort(), [[60003760, "Jita IV - Moon 4 - Caldari Navy Assembly Plant"], ["s777", "In space"]].sort());
  assert.equal(rankGroups([agent({ system_id: 9, system_name: null })], "system")[0].label, "System 9");
});

test("agents util: the minimum-agents gate and the name filter", () => {
  const groups = rankGroups([...systemAgents(1, "Amamake", [4, 4, 1]), ...systemAgents(2, "Korama", [3, 1]), ...systemAgents(3, "Auga", [5])], "system");
  assert.deepEqual(withMinimum(groups, 1), groups);
  assert.deepEqual(withMinimum(groups, 2).map((group) => group.label), ["Amamake", "Korama"]);
  assert.deepEqual(withMinimum(groups, 4), []);

  assert.equal(matchingName(groups, ""), groups);
  assert.equal(matchingName(groups, "   "), groups);
  assert.deepEqual(matchingName(groups, "AMA").map((group) => group.label), ["Amamake", "Korama"]);
  assert.deepEqual(matchingName(groups, " auga ").map((group) => group.label), ["Auga"]);
  assert.deepEqual(matchingName(groups, "jita"), []);
});

test("agents util: a click on a level heading ranks the hubs by that level, 'All' by their size", () => {
  const agents = [
    ...systemAgents(1, "One Five", [5, 1]),
    ...systemAgents(2, "Four Fours", [4, 4, 4, 4]),
    ...systemAgents(3, "Three Threes", [3, 3, 3, 4]),
    ...systemAgents(4, "Many Ones", [1, 1, 1, 1, 1, 1, 2]),
    ...systemAgents(5, "Two Twos", [2, 2])
  ];
  const order = (sortBy?: SortKey): string[] => rankGroups(agents, "system", sortBy).map((group) => group.label);

  assert.equal(DEFAULT_SORT, "5");
  assert.deepEqual(SORT_KEYS, ["5", "4", "3", "2", "1", "all"]);
  // No argument is the order the page opens with, which is also what the L5 heading gives.
  assert.deepEqual(order(), ["One Five", "Four Fours", "Three Threes", "Many Ones", "Two Twos"]);
  assert.deepEqual(order("5"), order());
  assert.deepEqual(order("4"), ["Four Fours", "Three Threes", "One Five", "Many Ones", "Two Twos"]);
  assert.deepEqual(order("3"), ["Three Threes", "One Five", "Four Fours", "Many Ones", "Two Twos"]);
  // Hubs without an agent of the level follow in the default order.
  assert.deepEqual(order("2"), ["Two Twos", "Many Ones", "One Five", "Four Fours", "Three Threes"]);
  assert.deepEqual(order("1"), ["Many Ones", "One Five", "Four Fours", "Three Threes", "Two Twos"]);
  assert.deepEqual(order("all"), ["Many Ones", "Four Fours", "Three Threes", "One Five", "Two Twos"]);
  // A ranking the page does not have is a mistake in the caller, not a reason to guess.
  assert.throws(() => rankGroups(agents, "system", "7" as SortKey), /"7" is not something the hub list can be ranked by/);

  // The ranking the page asks for is the one the pressed heading names.
  assert.match(appJs, /view\.allGroups = rankGroups\(view\.agents, state\.group, state\.sort\);/);
  assert.match(appJs, /wireSegment\("sortFilter", "sort"\);/);
});

test("agents util: a level cell is tinted by its share of the largest cell in the list", () => {
  const groups = rankGroups([...systemAgents(1, "Big", [1, 1, 1, 1, 1, 1, 1, 1, 1, 4]), ...systemAgents(2, "Small", [5, 4, 4])], "system");
  assert.equal(largestCell(groups), 9);
  assert.equal(largestCell([]), 0);

  assert.equal(heatStep(0, 19), 0, "an empty cell has no tint");
  // The steps the 1,612 systems of the game get, where the largest cell holds 19 agents.
  assert.deepEqual([1, 2, 4, 5, 10, 11, 18, 19].map((count) => heatStep(count, 19)), [1, 2, 2, 3, 3, 4, 4, 5]);
  // The largest cell is always the strongest, however small it is.
  assert.equal(heatStep(1, 1), 5);
  assert.equal(heatStep(3, 3), 5);
  assert.equal(heatStep(281, 281), 5);
  // Never outside the five steps the stylesheet has, and never weaker for more agents.
  for (const largest of [1, 2, 7, 19, 132, 281]) {
    let before = 0;
    for (let count = 1; count <= largest; count += 1) {
      const step = heatStep(count, largest);
      assert.ok(step >= 1 && step <= 5 && step >= before, `${count} of ${largest} gives step ${step} after ${before}`);
      before = step;
    }
  }
  for (const step of [2, 3, 4, 5]) assert.match(styleCss, new RegExp(`\\n\\.lc\\.h${step} \\{ --heat: \\d+%; \\}`));
  assert.match(appJs, /`<span class="lc l\$\{level\} h\$\{heatStep\(count, view\.largest\)\}">\$\{count\}<\/span>`/);
  assert.match(appJs, /view\.largest = largestCell\(view\.allGroups\);/);
});

test("agents util: numbers and counts are written the same way everywhere", () => {
  assert.equal(formatCount(0), "0");
  assert.equal(formatCount(999), "999");
  assert.equal(formatCount(1000), "1,000");
  assert.equal(formatCount(9484), "9,484");
  assert.equal(formatCount(1234567), "1,234,567");
  assert.equal(countOf(1, "agent", "agents"), "1 agent");
  assert.equal(countOf(0, "agent", "agents"), "0 agents");
  assert.equal(countOf(1612, "system", "systems"), "1,612 systems");

  // What a screen reader says for the five cells of a row.
  assert.equal(levelSummary([0, 11, 11, 6, 9, 1]), "1 level 5, 9 level 4, 6 level 3, 11 level 2, 11 level 1");
  assert.equal(levelSummary([0, 0, 0, 2, 0, 0]), "2 level 3");
  assert.equal(levelSummary([0, 0, 0, 0, 0, 0]), "");
  // A row is a button, so it needs a name that is not a string of bare numbers.
  assert.match(appJs, /title="\$\{label\}" aria-label="\$\{said\}">/);
});

test("agents util: a station name splits into where it orbits and what it is", () => {
  assert.deepEqual(stationParts("Auga X - Moon 3 - Brutor Tribe Bureau"), { orbit: "Auga X - Moon 3", facility: "Brutor Tribe Bureau" });
  assert.deepEqual(stationParts("Jovainnon VI - Federal Freight Storage"), { orbit: "Jovainnon VI", facility: "Federal Freight Storage" });
  assert.deepEqual(stationParts("Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum - Kor-Azor Family Bureau"), { orbit: "Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum", facility: "Kor-Azor Family Bureau" });
  // Under a heading that names the system, the orbit drops the system.
  assert.deepEqual(stationParts("Auga X - Moon 3 - Brutor Tribe Bureau", "Auga"), { orbit: "X - Moon 3", facility: "Brutor Tribe Bureau" });
  assert.deepEqual(stationParts("Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum - Kor-Azor Family Bureau", "Kor-Azor Prime").orbit, "IV (Eclipticum) - Moon Griklaeum");
  // Only a whole leading name is dropped: "Aug" is not the system of "Auga X".
  assert.equal(stationParts("Auga X - Moon 3 - Brutor Tribe Bureau", "Aug").orbit, "Auga X - Moon 3");
  // A name of another shape is all facility, and nothing is lost: the parts always give the name back.
  assert.deepEqual(stationParts("In space"), { orbit: "", facility: "In space" });
  assert.deepEqual(stationParts(null), { orbit: "", facility: "" });
  for (const name of ["Auga X - Moon 3 - Brutor Tribe Bureau", "Jovainnon VI - Federal Freight Storage", "In space", "A - B - C - D"]) {
    const { orbit, facility } = stationParts(name);
    assert.equal(orbit ? `${orbit} - ${facility}` : facility, name);
  }
});

test("agents util: a hub links to its system or its region on Dotlan", () => {
  const jita = rankGroups([agent()], "system")[0];
  assert.equal(dotlanUrl(jita, "system"), "https://evemaps.dotlan.net/system/Jita");
  assert.equal(dotlanUrl(rankGroups([agent()], "station")[0], "station"), "https://evemaps.dotlan.net/system/Jita");
  assert.equal(dotlanUrl(rankGroups([agent()], "region")[0], "region"), "https://evemaps.dotlan.net/map/The_Forge");
  // Dotlan answers 200 for any name after a region, so a constellation links to its region's map.
  assert.equal(dotlanUrl(rankGroups([agent()], "constellation")[0], "constellation"), "https://evemaps.dotlan.net/map/The_Forge");
  // Spaces become underscores; anything else that is not safe in an address is encoded.
  const prime = rankGroups([agent({ system_name: "Kor-Azor Prime", region_name: "Kor-Azor" })], "system")[0];
  assert.equal(dotlanUrl(prime, "system"), "https://evemaps.dotlan.net/system/Kor-Azor_Prime");
  assert.equal(dotlanUrl(rankGroups([agent({ system_name: "A/B C?" })], "system")[0], "system"), "https://evemaps.dotlan.net/system/A%2FB_C%3F");
  // Without the name there is no link, which the page then leaves out.
  assert.equal(dotlanUrl(rankGroups([agent({ system_name: null })], "system")[0], "system"), null);
  assert.equal(dotlanUrl(rankGroups([agent({ region_name: null })], "region")[0], "region"), null);
  assert.equal(dotlanUrl({ agents: [] }, "system"), null);
  // The link leaves the site: a new tab, and no handle on this page for the other one.
  assert.match(appJs, /<a class="maplink" href="\$\{escapeHtml\(mapUrl\)\}" target="_blank" rel="noopener noreferrer"/);
});

/** Every view the buttons of the page can produce for the given values, as the address would carry it. */
function viewWith(fields: Partial<PageView>): PageView {
  return { ...defaultView(), ...fields };
}

test("agents util: the page address carries the view and gives it back", () => {
  assert.deepEqual(defaultView(), { corp: "", group: "system", type: "all", sec: "all", level: "all", division: "all", locator: "all", min: "1", sort: "5", hub: null });
  // The plain address is the default view, and the default view is the plain address.
  assert.deepEqual(parsePageQuery(""), defaultView());
  assert.equal(pageQuery(defaultView()), "");

  const full = viewWith({ corp: "1000035", group: "station", type: "basic", sec: "HIGHSEC", level: "4", division: "24", locator: "1", min: "3", sort: "all", hub: 60003760 });
  assert.equal(pageQuery(full), "corp=1000035&group=station&type=basic&sec=high&level=4&div=security&locator=1&min=3&sort=all&hub=60003760");
  assert.deepEqual(parsePageQuery(`?${pageQuery(full)}`), full);

  // Every value of every row of buttons survives the trip through the address, alone and combined.
  const values: { [K in keyof PageView]: PageView[K][] } = {
    corp: ["", "1000125"],
    group: ["system", "station", "constellation", "region"],
    type: ["all", "basic", "story", "epic"],
    sec: ["all", "HIGHSEC", "LOWSEC", "NULLSEC"],
    level: ["all", "1", "2", "3", "4", "5"],
    division: ["all", "22", "23", "24"],
    locator: ["all", "1"],
    min: ["1", "2", "3", "4", "5"],
    sort: ["5", "4", "3", "2", "1", "all"],
    hub: [null, 30000142, 60003760, "s3008416", "c30000142"]
  };
  let trips = 0;
  for (const [key, options] of Object.entries(values)) {
    for (const option of options) {
      const view = viewWith({ [key]: option } as Partial<PageView>);
      assert.deepEqual(parsePageQuery(pageQuery(view)), view, `${key}=${String(option)} does not come back`);
      trips += 1;
    }
  }
  let seed = 7;
  const pick = <T>(options: T[]): T => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return options[seed % options.length];
  };
  for (let round = 0; round < 300; round += 1) {
    const view = Object.fromEntries(Object.entries(values).map(([key, options]) => [key, pick(options as unknown[])])) as unknown as PageView;
    assert.deepEqual(parsePageQuery(`?${pageQuery(view)}`), view);
    trips += 1;
  }
  assert.ok(trips > 330);

  // The buttons of the page carry exactly these values, and start on the default view.
  const buttonValues = (id: string): string[] => page(`#${id} button`).map((_, button) => page(button).attr("data-value") ?? "").get();
  const pressed = (id: string): string[] => page(`#${id} button[aria-pressed="true"]`).map((_, button) => page(button).attr("data-value") ?? "").get();
  const rows: Array<[string, keyof PageView]> = [["groupFilter", "group"], ["typeFilter", "type"], ["secFilter", "sec"], ["levelFilter", "level"], ["divisionFilter", "division"], ["locatorFilter", "locator"], ["minFilter", "min"], ["sortFilter", "sort"]];
  for (const [id, key] of rows) {
    assert.deepEqual(buttonValues(id).sort(), (values[key] as string[]).slice().sort(), `#${id} offers other values than the address understands`);
    assert.deepEqual(pressed(id), [defaultView()[key]], `#${id} does not start on the default`);
  }

  // What the address does not understand keeps its default, so an old or mistyped link still opens.
  assert.deepEqual(parsePageQuery("?corp=12abc&group=galaxy&type=rare&sec=HIGHSEC&level=9&div=24&locator=yes&min=1&sort=7&hub=abc"), defaultView());
  assert.deepEqual(parsePageQuery("?corp=&level=&hub="), defaultView());
  assert.deepEqual(parsePageQuery("?utm_source=forum&level=4"), viewWith({ level: "4" }));
  // The first value counts when a name is given twice, as URLSearchParams.get reads it.
  assert.equal(parsePageQuery("?corp=7&corp=8").corp, "7");
  // A hub key is an id, or one of the two lettered stand-ins for a missing id.
  assert.equal(parsePageQuery("?hub=30000142").hub, 30000142);
  assert.equal(parsePageQuery("?hub=s3008416").hub, "s3008416");
  assert.equal(parsePageQuery("?hub=x12").hub, null);
  assert.equal(parsePageQuery("?hub=-5").hub, null);

  // app.js reads the address once, writes it only when it changed, and not more often than Safari
  // allows (100 changes in 30 seconds): arrow keys held down change the open hub far faster.
  assert.match(appJs, /const initial = parsePageQuery\(window\.location\.search\);\n\$\("corp"\)\.value = initial\.corp;/);
  assert.equal([...appJs.matchAll(/history\.(?:replaceState|pushState)\(/g)].length, 1);
  assert.match(appFunction("writeUrl"), /const query = pageQuery\(currentView\(\)\);\n\s*if \(query === writtenQuery\) return;\n\s*writtenQuery = query;\n\s*history\.replaceState\(/);
  assert.match(appJs, /const scheduleUrl = debounce\(writeUrl, 400\);/);
  // Only a hub the visitor chose goes into the address, not the first hub the wide layout shows by itself.
  assert.match(appFunction("currentView"), /hub: state\.picked \? state\.selectedKey : null/);
});

test("agents util: the filters that are on are counted, named and reset together", () => {
  const off = { type: "all", sec: "all", level: "all", division: "all", locator: "all", min: "1" };
  assert.deepEqual(activeFilterNames(off), []);
  assert.deepEqual(activeFilterNames({ ...off, level: "4" }), ["L4"]);
  assert.deepEqual(activeFilterNames({ type: "basic", sec: "HIGHSEC", level: "4", division: "24", locator: "1", min: "3" }), ["Basic", "L4", "Security", "Highsec", "Locators", "3+ agents"]);
  assert.deepEqual(activeFilterNames({ ...off, type: "epic", sec: "NULLSEC", division: "22" }), ["Epic arc", "Distribution", "Nullsec"]);
  assert.deepEqual(activeFilterNames({ ...off, type: "story", sec: "LOWSEC", division: "23" }), ["Storyline", "Mining", "Lowsec"]);

  // "Reset filters" switches off exactly the filters that are counted: the six of the default view.
  const view = defaultView();
  const resetTo = /const FILTER_OFF = \{ type: "(\w+)", level: "(\w+)", division: "(\w+)", sec: "(\w+)", locator: "(\w+)", min: "(\w+)" \};/.exec(appJs);
  assert.ok(resetTo, "app.js no longer says what a reset sets the filters to");
  assert.deepEqual(resetTo.slice(1), [view.type, view.level, view.division, view.sec, view.locator, view.min]);
  assert.deepEqual(activeFilterNames({ type: resetTo[1], level: resetTo[2], division: resetTo[3], sec: resetTo[4], locator: resetTo[5], min: resetTo[6] }), []);
  // Grouping and ranking are not filters: a reset leaves them alone.
  assert.doesNotMatch(appFunction("resetFilters"), /group|sort/);
});

test("agents util: an empty list says why, so the page can offer the one step back", () => {
  assert.equal(emptyReason({ matchingAgents: 0, hubs: 0, hubsWithMinimum: 0 }), "filters");
  assert.equal(emptyReason({ matchingAgents: 12, hubs: 9, hubsWithMinimum: 0 }), "minimum");
  assert.equal(emptyReason({ matchingAgents: 12, hubs: 9, hubsWithMinimum: 3 }), "name");
  // Each reason has its own sentence and its own button.
  const noMatch = appFunction("noMatchHtml");
  assert.match(noMatch, /if \(reason === "name"\) return noteHtml\(`No \$\{groupNoun\(1\)\} name contains "\$\{state\.hubQuery\.trim\(\)\}"\.`, "clear-name", "Clear the name"\);/);
  assert.match(noMatch, /if \(reason === "minimum"\) return noteHtml\(`No \$\{groupNoun\(1\)\} has \$\{state\.min\} or more of these agents\.`, "reset", "Reset filters"\);/);
  assert.match(noMatch, /return noteHtml\("No agents match these filters\.", "reset", "Reset filters"\);/);
  // The message and the label go through escapeHtml: the typed name is the visitor's own text.
  assert.match(appFunction("noteHtml"), /<p>\$\{escapeHtml\(message\)\}<\/p>/);
  // A request that failed offers to ask again.
  assert.match(appJs, /renderMessage\(loadFailureMessage\(error\), "retry", "Try again"\);/);
  for (const action of ["reset", "clear-name", "retry"]) assert.match(appJs, new RegExp(`if \\(action === "${action}"\\) \\{`), `no handler for the "${action}" button`);
});

test("agents util: the list grows a page at a time and never past the end", () => {
  assert.equal(RANK_PAGE, 100);
  assert.equal(nextShown(100, 1612), 200);
  assert.equal(nextShown(1600, 1612), 1612);
  assert.equal(nextShown(1612, 1612), 1612);
  assert.equal(nextShown(0, 37), 37);
  assert.equal(nextShown(10, 100, 25), 35);

  // A hub named by the page address may lie beyond the first page: the list is drawn as far as it.
  assert.equal(shownThrough(0, 1612), 100);
  assert.equal(shownThrough(99, 1612), 100);
  assert.equal(shownThrough(100, 1612), 200);
  assert.equal(shownThrough(250, 1612), 300);
  assert.equal(shownThrough(1605, 1612), 1612);
  assert.equal(shownThrough(3, 37), 37);
  assert.equal(shownThrough(30, 100, 25), 50);
});

test("agents util: a selection stays while its hub is shown; otherwise the first hub wide, none stacked", () => {
  const shown = [{ key: 5 }, { key: "s9" }, { key: 7 }];
  assert.equal(keptSelection(shown, "s9", false), "s9");
  assert.equal(keptSelection(shown, "s9", true), "s9");
  // The hub dropped out of the shown page, or nothing was selected.
  assert.equal(keptSelection(shown, 99, false), 5);
  assert.equal(keptSelection(shown, null, false), 5);
  assert.equal(keptSelection(shown, 99, true), null);
  assert.equal(keptSelection(shown, null, true), null);
  assert.equal(keptSelection([], 5, false), null);
  assert.equal(keptSelection([], null, true), null);
});

test("agents util: an agent table lists the highest level first, then by name, without reordering its input", () => {
  const agents = [agent({ agent_name: "Zed", level: 2 }), agent({ agent_name: "Bo", level: 4 }), agent({ agent_name: "Al", level: 4 }), agent({ agent_name: "Mo", level: 1 })];
  const input = agents.slice();
  assert.deepEqual(sortedForDetail(agents).map((row) => row.agent_name), ["Al", "Bo", "Zed", "Mo"]);
  assert.deepEqual(agents, input);
});

test("agents util: typed text resolves to a corporation exactly as in the LP calculator's owner box", () => {
  const corps = [
    { corp_id: 1000084, name: "Amarr Navy" },
    { corp_id: 1000033, name: "Caldari Business Tribunal" },
    { corp_id: 1000035, name: "Caldari Navy" },
    { corp_id: 1000009, name: "Caldari Provisions" },
    { corp_id: 1000120, name: "Federation Navy" },
    { corp_id: 1000168, name: "Federal Navy Academy" },
    { corp_id: 1000051, name: "Republic Fleet" },
    { corp_id: 1000130, name: "Sisters of EVE" },
    { corp_id: 1000127, name: "EverMore" },
    { corp_id: 1000160, name: "Thukker Mix" },
    { corp_id: 1000128, name: "Mordu's Legion" },
    { corp_id: 1000137, name: "Mordu's Legion Command" },
    { corp_id: 1000179, name: "24th Imperial Crusade" },
    { corp_id: 1000148, name: "InterBus" },
    { corp_id: 1000177, name: "Jove Navy" },
    { corp_id: 1000182, name: "Tribal Liberation Force" }
  ];

  assert.equal(resolveCorpOption(corps, "caldari navy")?.corp_id, 1000035);
  assert.equal(resolveCorpOption(corps, "  Thuk ")?.corp_id, 1000160);
  assert.equal(resolveCorpOption(corps, "Tribunal")?.corp_id, 1000033, "the start of a word in one name");
  assert.equal(resolveCorpOption(corps, "Caldari"), null, "three corporations start with it");
  assert.equal(resolveCorpOption(corps, "ke"), null, "a fragment from inside a word");
  assert.equal(resolveCorpOption(corps, "Mordu's Legion")?.corp_id, 1000128, "an exact name wins over a longer one");
  assert.equal(resolveCorpOption(corps, ""), null);
  assert.equal(resolveCorpOption(null, "Caldari Navy"), null);

  // The page used to import this function from /lp/ui-model.js. Every prefix of every name, every
  // tail that starts at a word, every short fragment, in both cases: the two must agree.
  const needles = new Set<string>(["", " ", "navy", "eve", "of", "'s", "24", "th", "x"]);
  for (const { name } of corps) {
    for (let end = 1; end <= name.length; end += 1) needles.add(name.slice(0, end));
    for (let start = 0; start < name.length; start += 1) {
      if (start === 0 || /[^A-Za-z0-9]/.test(name[start - 1])) needles.add(name.slice(start));
      for (const length of [2, 3, 4]) needles.add(name.slice(start, start + length));
    }
  }
  let resolved = 0;
  for (const text of needles) {
    for (const needle of [text, text.toUpperCase(), text.toLowerCase()]) {
      const mine = resolveCorpOption(corps, needle);
      assert.equal(mine, lpResolveCorpOption(corps, needle), `"${needle}" resolves differently on the two pages`);
      if (mine) resolved += 1;
    }
  }
  assert.ok(needles.size > 400 && resolved > 100, `the comparison is too thin: ${needles.size} texts, ${resolved} resolved`);

  // The point of the copy: the agent finder no longer downloads the calculator's 30 KB module.
  assert.doesNotMatch(appJs, /ui-model/);
  assert.doesNotMatch(utilJs, /^import /m);
  assert.doesNotMatch(indexHtml, /ui-model/);
});

/** Runs the request script from the page head as a browser would, with a given query string and stored client id. */
function runEarlyRequest(search: string, stored: string | null | Error): { url: string; init: unknown; early: { url: string; request: unknown }; caught: number } {
  const scripts = page("head script:not([src])");
  assert.equal(scripts.length, 1, "index.html has exactly one inline script in its head");
  const calls: Array<{ url: string; init: unknown }> = [];
  let caught = 0;
  const request = { catch: () => { caught += 1; } };
  const window: { eveAgentsEarly?: { url: string; request: unknown } } = {};
  vm.runInNewContext(scripts.text(), {
    window,
    location: { search },
    URLSearchParams,
    localStorage: {
      getItem: (key: string) => {
        assert.equal(key, "eveClientId");
        if (stored instanceof Error) throw stored;
        return stored;
      }
    },
    fetch: (url: string, init: unknown) => {
      calls.push({ url, init });
      return request;
    }
  });
  assert.equal(calls.length, 1, "the script sends one request");
  assert.ok(window.eveAgentsEarly, "the script leaves the request in window.eveAgentsEarly");
  assert.equal(window.eveAgentsEarly.request, request);
  return { ...calls[0], early: window.eveAgentsEarly, caught };
}

test("agents page: the head starts the request app.js is going to ask for", () => {
  assert.equal(AGENT_TYPE_IDS, "2,6,7,10");
  assert.equal(agentsRequestUrl(""), "/api/agents?type=2,6,7,10");
  assert.equal(agentsRequestUrl("1000125"), "/api/agents?corp=1000125&type=2,6,7,10");

  // app.js takes the corporation from parsePageQuery, and asks for the agents of that one.
  assert.match(appJs, /const initial = parsePageQuery\(window\.location\.search\);\n\$\("corp"\)\.value = initial\.corp;/);
  assert.match(appFunction("loadAgents"), /const corpId = \$\("corp"\)\.value;\n[\s\S]*const url = agentsRequestUrl\(corpId\);/);
  for (const search of ["", "?corp=1000125", "?corp=1000125&group=station", "?group=station&min=3&corp=1000035", "?corp=12abc", "?corp=", "?xcorp=5", "?corp=7&corp=8", "?type=epic", "?hub=30000142&level=4&corp=1000035&sort=all"]) {
    const wanted = agentsRequestUrl(parsePageQuery(search).corp);
    const { url, early } = runEarlyRequest(search, null);
    assert.equal(url, wanted, `"${search}" starts the wrong request`);
    assert.equal(early.url, wanted);
  }

  // The request carries the visitor's stored client id like every other API request, when there is one.
  // (The object comes from the script's own realm, so it is compared by its JSON.)
  assert.equal(JSON.stringify(runEarlyRequest("", "cli_AbCdEf0123456789_-").init), JSON.stringify({ headers: { "X-EVE-Client-Id": "cli_AbCdEf0123456789_-" } }));
  assert.equal(runEarlyRequest("", null).init, undefined);
  assert.equal(runEarlyRequest("", "bad id!").init, undefined);
  assert.equal(runEarlyRequest("", new Error("storage is blocked")).init, undefined);
  // A request that fails before app.js arrives must not surface as an unhandled rejection.
  assert.equal(runEarlyRequest("", null).caught, 1);

  // Nothing in the head delays it: the script comes before the first stylesheet.
  assert.ok(indexHtml.indexOf("window.eveAgentsEarly") < indexHtml.indexOf('rel="stylesheet"'));

  // app.js takes the request once, only for the URL it wants, and asks again if it failed.
  assert.match(appFunction("takeEarlyRequest"), /window\.eveAgentsEarly = null;\n\s*return early && early\.url === url \? early\.request : null;/);
  assert.match(appJs, /const url = agentsRequestUrl\(corpId\);\n\s*const early = takeEarlyRequest\(url\);/);
  assert.match(appJs, /const response = \(early && \(await early\.catch\(\(\) => null\)\)\) \|\| \(await apiFetch\(url\)\);/);
});

test("agents page: the markup holds every element app.js looks up", () => {
  const ids = [...new Set([...appJs.matchAll(/\$\("([A-Za-z]+)"\)/g)].map((match) => match[1]))];
  assert.ok(ids.length >= 20, "the lookups were not found in app.js");
  // The "Show more" footer is drawn by app.js itself.
  const drawn = ["rankMore", "rankMoreButton", "rankMoreNote"];
  for (const id of drawn) assert.match(appJs, new RegExp(`id="${id}"`), `app.js looks up #${id} but never draws it`);
  for (const id of ids.filter((name) => !drawn.includes(name))) assert.equal(page(`#${id}`).length, 1, `index.html needs exactly one #${id}`);
  for (const id of ["agentsTopbar", "filterbar", "rankList", "rankScroll", "rankRows", "detailHome", "detail", "hubSearch", "filterToggle", "filterReset", "copyStatus"]) assert.ok(ids.includes(id), `app.js no longer uses #${id}`);
  // The rows of buttons are looked up through a list of ids: each of those exists too.
  const segments = [...appJs.matchAll(/\["([a-z]+Filter)", "[a-z]+"\]/g)].map((match) => match[1]);
  assert.deepEqual(segments.sort(), ["divisionFilter", "groupFilter", "levelFilter", "locatorFilter", "minFilter", "secFilter", "sortFilter", "typeFilter"]);
  for (const id of segments) assert.equal(page(`#${id}[role="group"]`).length, 1, `index.html needs one group #${id}`);

  // Every reference from one element to another points at something.
  for (const attribute of ["aria-controls", "aria-labelledby", "for"]) {
    page(`[${attribute}]`).each((_, element) => {
      const target = page(element).attr(attribute);
      assert.equal(page(`#${target}`).length, 1, `${attribute}="${target}" points at nothing`);
    });
  }
  // (#detail is what an open row controls in the stacked layout; app.js writes that attribute.)
  assert.match(appJs, /aria-controls="detail"/);

  // The order of the page: the filter card, the hub list, the agent table. The filters come
  // first because they decide what both of the others show.
  const order = page("main.agents-shell").children().map((_, element) => page(element).attr("id")).get();
  assert.deepEqual(order, ["filterbar", "rankList", "detailHome"]);
  // The agent table starts in the right column, which is where app.js puts it back.
  assert.equal(page("#detailHome > #detail").length, 1);
  assert.equal(page("body > header#agentsTopbar.topbar").length, 1);
  // What the list groups by sits on the list; the six filters fold away together on a phone.
  assert.equal(page("#rankList > #groupFilter").length, 1);
  assert.equal(page("#filterGroups > .fg").length, 6);
  assert.equal(page("#filterbar > #filterGroups").length, 1);
  assert.equal(page("#filterbar > .corp-field").length, 1, "the corporation box stays outside the fold");
  assert.equal(page("#filterToggle").attr("aria-controls"), "filterGroups");
  assert.equal(page("#filterToggle").attr("aria-expanded"), "false");
  assert.equal(page("#filterReset[hidden]").length, 1, "no filter is on at first, so there is nothing to reset");
  // The name filter and the level headings share the scrolling box with the rows they head.
  assert.equal(page("#rankScroll > .rankhead > #hubSearch").length, 1);
  assert.equal(page("#rankScroll > .rankhead > #sortFilter > button").length, 6);
  assert.equal(page("#rankScroll > #rankRows").length, 1);
  page("#sortFilter button").each((_, button) => {
    assert.match(page(button).attr("title") ?? "", /^Rank by /, "a level heading says what a click on it does");
  });
  // What was copied is announced, from outside the table that is redrawn on every hub.
  assert.equal(page('#copyStatus[role="status"]').length, 1);
  assert.equal(page("#detail #copyStatus").length, 0);
  // A missing element fails with its name, not later on a null.
  assert.match(appJs, /throw new Error\(`agents\/app\.js: #\$\{id\} is missing from index\.html`\)/);
});

test("agents page: a click on a hub changes the highlight and the agent table, not the list", () => {
  // Before: every click on a hub ran render(), which filtered 9,484 agents again, ranked them and
  // rebuilt all 300 rows (about 4,700 elements).
  for (const name of ["onRowClick", "moveTo", "setSelection", "showDetail", "markRow", "showMore"]) {
    assert.doesNotMatch(appFunction(name), /\brender(?:Hubs)?\(|replaceRows\(|rankGroups\(view|filterAgents\(/, `${name} rebuilds the list`);
  }
  // One listener on the list instead of one per row, so rows can be written as one HTML string;
  // the same goes for the buttons and links inside the agent table.
  assert.match(appJs, /\$\("rankRows"\)\.addEventListener\("click", \(event\) => \{\n\s*if \(event\.target\.closest\("#rankMoreButton"\)\) \{\n\s*showMore\(\);/);
  assert.match(appJs, /\$\("detail"\)\.addEventListener\("click", \(event\) => \{\n\s*const copy = event\.target\.closest\("\[data-copy\]"\);/);
  assert.doesNotMatch(appFunction("rowsHtml") + appFunction("agentRowsHtml") + appFunction("agentTableHtml"), /addEventListener|onclick/);
  assert.match(appFunction("replaceRows"), /parkDetail\(\);\n\s*\$\("rankRows"\)\.innerHTML = html;\n\s*\$\("rankScroll"\)\.scrollTop = 0;/, "the agent table leaves the list before the rows are replaced");
  // A click on the button that is already pressed changes nothing, so it does not redraw the list.
  assert.match(appFunction("wireSegment"), /if \(!button \|\| !button\.dataset\.value \|\| state\[key\] === button\.dataset\.value\) return;/);

  // The name filter reuses the ranked hubs; only a filter button or new data ranks them again.
  assert.match(appFunction("renderHubs"), /view\.groups = matchingName\(view\.minGroups, state\.hubQuery\);\n\s*view\.shown = Math\.min\(view\.groups\.length, RANK_PAGE\);/);
  assert.equal([...appJs.matchAll(/rankGroups\(view\.agents, /g)].length, 1);
  assert.match(appJs, /const renderHubFilter = debounce\(\(\) => \{\n\s*if \(view\.ready\) renderHubs\(\);\n\}, 80\);/);

  // "Show more" adds rows under the ones that are there.
  assert.match(appFunction("showMore"), /view\.shown = nextShown\(view\.shown, view\.groups\.length\);\n[\s\S]*insertAdjacentHTML\("beforebegin", rowsHtml\(from, view\.shown\)\);/);
});

test("agents page: the two layouts share one breakpoint between the script and the stylesheet", () => {
  assert.equal(stackedQuery, "(max-width: 860px)");
  assert.match(appJs, /const stacked = window\.matchMedia\(stackedQuery\);/);
  assert.equal([...styleCss.matchAll(/@media /g)].length, 1, "style.css has one media block, so the test reads the right one");
  const wide = styleCss.slice(0, styleCss.indexOf(`@media ${stackedQuery}`));
  const narrow = cssBlock(styleCss, `@media ${stackedQuery}`);

  // Wide: the filter card lies across both columns, with its groups open and no fold button.
  assert.match(wide, /\n\.agents-shell \{[^}]*grid-template-columns: clamp\(340px, 31vw, 400px\) minmax\(0, 1fr\);/);
  assert.match(wide, /\n\.filterbar \{\s*grid-column: 1 \/ -1;/);
  assert.match(wide, /\n\.filter-groups \{\s*display: contents;/);
  assert.match(wide, /\n\.filter-fold \{\s*display: none;/);

  // Wide: the list sticks under the top bar, ends 18px above the bottom of the window, and
  // scrolls inside. Its height hangs on its own top edge, which app.js measures: under the filter
  // card at first, under the top bar once the page has scrolled the card away.
  assert.match(wide, /\n\.ranklist \{[^}]*position: sticky;\s*top: calc\(var\(--agents-topbar, 64px\) \+ 18px\);\s*display: flex;\s*flex-direction: column;\s*max-height: calc\(100vh - var\(--agents-list-top, calc\(var\(--agents-topbar, 64px\) \+ 18px\)\) - 18px\);\s*max-height: calc\(100dvh - var\(--agents-list-top, calc\(var\(--agents-topbar, 64px\) \+ 18px\)\) - 18px\);/);
  // The same 18px under the page, so a short agent table leaves nothing to scroll.
  assert.match(wide, /\n\.agents-shell \{[^}]*margin: 18px auto;/);
  assert.match(wide, /\n\.rankscroll \{[^}]*min-height: 0;\s*overflow-y: auto;/);
  assert.match(appFunction("fitList"), /if \(stacked\.matches\) return;\n\s*const top = Math\.round\(\$\("rankList"\)\.getBoundingClientRect\(\)\.top\);\n\s*if \(top === listTop\) return;\n[\s\S]*setProperty\("--agents-list-top", `\$\{top\}px`\);/);
  assert.match(appJs, /window\.addEventListener\("scroll", fitList, \{ passive: true \}\);/);
  assert.match(appJs, /style\.setProperty\("--agents-topbar", `\$\{pinnedTopbarHeight\(\)\}px`\)/);
  // The bar counts only while it is pinned. On a phone it scrolls away with the page
  // (web/shared/base.css), and a row that kept the bar's height as its sticky offset would
  // hang 64px below the top of the screen with the page showing through above it.
  assert.match(appFunction("pinnedTopbarHeight"), /return getComputedStyle\(bar\)\.position === "sticky" \? Math\.round\(bar\.getBoundingClientRect\(\)\.height\) : 0;/);
  // Fitting the list can add or remove the page's scroll bar and so resize what is being watched:
  // the work waits for the next frame, or the browser reports a resize observer loop.
  assert.match(appJs, /new ResizeObserver\(\(\) => \{\n\s*if \(fitQueued\) return;\n\s*fitQueued = true;\n\s*requestAnimationFrame\(/);
  // A hub opened by a link is scrolled to inside the list's box, never by scrolling the page.
  // The top bar is measured again first: the reveal can run before the size watcher has reported.
  assert.match(appFunction("revealSelectedRow"), /fitToChrome\(\);\n\s*if \(stacked\.matches\) \{\n\s*row\.scrollIntoView\(\{ block: "start" \}\);\n\s*return;\n\s*\}\n[\s\S]*scroller\.scrollTop \+= place\.top - box\.top - \(box\.height - place\.height\) \/ 2;/);
  assert.match(appFunction("fitToChrome"), /setProperty\("--agents-topbar", [^\n]*\);\n\s*fitList\(\);/);
  assert.equal([...appJs.matchAll(/scrollIntoView\(/g)].length, 3, "the stacked reveal, the agent table's top, the corporation list");
  assert.match(wide, /\nhtml \{\s*scrollbar-gutter: stable;/);

  // The headings are inside the scrolling box and share one grid with the cells of every row, so
  // a heading is over its column whatever the scroll bar takes.
  assert.match(wide, /\n\.rankhead \{\s*position: sticky;\s*top: 0;/);
  assert.match(wide, /\n\.rankcols,\n\.cells \{[^}]*grid-template-columns: repeat\(5, var\(--cellw\)\) var\(--allw\);/);
  // A constellation or a region holds hundreds of agents: its cells are wider.
  assert.match(wide, /\n\.ranklist\[data-group="constellation"\],\n\.ranklist\[data-group="region"\] \{\s*--cellw: 29px;/);
  assert.match(appJs, /\$\("rankList"\)\.dataset\.group = state\.group;/);
  // Rows off screen are not laid out. Without this a filter click took 99 ms instead of 60 ms on
  // a processor slowed four times, against 70 ms for the simpler rows the page had before.
  assert.match(wide, /\n\.rankitem \{\s*content-visibility: auto;\s*contain-intrinsic-size: auto 51px;/);
  assert.match(wide, /\n\.detail \{[^}]*scroll-margin-top: calc\(var\(--agents-topbar, 64px\) \+ 18px\);/);
  assert.match(wide, /\n\[hidden\] \{\s*display: none !important;/);
  assert.match(wide, /\n\.rankrow \.chev \{\s*display: none;/);

  // Stacked: the list is part of the page, and every card is as wide as the screen allows.
  assert.match(narrow, /\.agents-shell \{[^}]*flex-direction: column;[^}]*align-items: stretch;/);
  assert.match(narrow, /\.ranklist \{\s*position: static;\s*display: block;\s*max-height: none;[^}]*overflow: clip;/);
  assert.match(narrow, /\.rankscroll \{\s*overflow: visible;/);
  assert.match(narrow, /\.rankhead \{\s*position: static;/);
  assert.match(narrow, /\.seg \{\s*display: flex;\s*flex-wrap: wrap;/);
  // The six filter groups took the whole first screen of a phone: they fold away behind a button.
  assert.match(narrow, /\.filter-fold \{\s*display: flex;/);
  assert.match(narrow, /\n\s*\.filter-groups \{\s*display: none;/);
  assert.match(narrow, /\.filterbar\.is-open \.filter-groups \{\s*display: flex;/);
  assert.match(appJs, /const open = \$\("filterbar"\)\.classList\.toggle\("is-open"\);\n\s*\$\("filterToggle"\)\.setAttribute\("aria-expanded", String\(open\)\);/);
  // An agent is two wrapped lines, not four table columns that were wider than a phone.
  assert.match(narrow, /\.agtable,\s*\.agtable tbody \{\s*display: block;/);
  assert.match(narrow, /\.agtable tr \{\s*display: flex;\s*flex-wrap: wrap;/);
  // The open hub's row sticks under the top bar for as long as its table is on screen.
  assert.match(narrow, /\.rankrow\.sel \{\s*position: sticky;\s*top: var\(--agents-topbar, 64px\);/);
  assert.match(appJs, /'<div class="rankitem">' \+/);

  // Stacked, a row says whether its table is open; wide, which hub is the current one.
  assert.match(appFunction("rowStateAttributes"), /if \(stacked\.matches\) return ` aria-expanded="\$\{selected\}" aria-controls="detail"`;\n\s*return selected \? ' aria-current="true"' : "";/);
  // The tapped row is held where it is, measured at its item because the row itself may be stuck.
  assert.match(appFunction("onRowClick"), /const before = row\.getBoundingClientRect\(\)\.top;\n[\s\S]*window\.scrollBy\(0, row\.parentElement\.getBoundingClientRect\(\)\.top - before\);/);
  // Crossing the breakpoint draws the list again for the other layout.
  assert.match(appJs, /stacked\.addEventListener\("change", \(\) => \{\n\s*if \(view\.ready\) renderHubs\(\);/);
});

test("agents page: the agents of a hub are listed by station, and the keyboard moves through the hubs", () => {
  // One table body for each station, the best station first; under a heading, one line an agent.
  const table = appFunction("agentTableHtml");
  assert.match(table, /const \{ orbit, facility \} = stationParts\(station\.label, station\.system\);/);
  assert.match(table, /bodies \+= `<tbody>\$\{heading\}\$\{agentRowsHtml\(station\.agents, showCorp\)\}<\/tbody>`;/);
  assert.match(appFunction("detailHtml"), /const stations = rankGroups\(group\.agents, "station"\);/);
  assert.match(appFunction("detailHtml"), /agentTableHtml\(rankGroups\(system\.agents, "station"\), true\)/);
  // A single station is already named by the title above its table.
  assert.match(appFunction("detailHtml"), /agentTableHtml\(stations, mode === "system"\)/);
  // The columns are named for a screen reader and fixed for the eye.
  assert.match(table, /<thead class="vh"><tr><th scope="col">Level<\/th><th scope="col">Agent<\/th>/);
  assert.match(styleCss, /\n\.agtable \{[^}]*table-layout: fixed;/);
  // The corporation column exists only while several corporations are on the page.
  assert.match(table, /const showCorp = state\.scope === "all";/);

  // Copy buttons appear only where the browser can copy, and say when it refused.
  assert.match(appJs, /const canCopy = typeof navigator\.clipboard\?\.writeText === "function";/);
  assert.match(appFunction("copyButtonHtml"), /if \(!canCopy\) return "";/);
  assert.match(appFunction("copyName"), /await navigator\.clipboard\.writeText\(name\);\n\s*flashCopy\(button, "is-done", `Copied \$\{name\}`\);\n\s*\} catch \{\n[\s\S]*flashCopy\(button, "is-failed",/);
  // A corporation's name is a real link, so it opens in a new tab the usual way; a plain click
  // narrows the page in place.
  assert.match(appFunction("agentRowsHtml"), /<a class="corplink" href="\/agents\/\?corp=\$\{encodeURIComponent\(agent\.corp_id\)\}\$\{corpLinkRest\}" data-corp="\$\{escapeHtml\(agent\.corp_id\)\}"/);
  assert.match(appJs, /if \(!corp \|\| event\.button !== 0 \|\| event\.altKey \|\| event\.ctrlKey \|\| event\.metaKey \|\| event\.shiftKey\) return;\n\s*event\.preventDefault\(\);\n\s*selectCorp\(/);

  // Up and Down move through the hubs; in the wide layout the hub under the focus shows its agents.
  assert.match(appJs, /if \(event\.key === "ArrowDown"\) next = index \+ 1;\n\s*else if \(event\.key === "ArrowUp"\) next = index - 1;\n\s*else if \(event\.key === "Home"\) next = 0;\n\s*else if \(event\.key === "End"\) next = view\.shown - 1;\n\s*else return;\n\s*event\.preventDefault\(\);/);
  assert.match(appJs, /if \(next >= view\.shown\) showMore\(\);\n\s*moveTo\(next\);/);
  assert.match(appFunction("moveTo"), /rowAt\(index\)\.focus\(\);\n\s*if \(stacked\.matches\) return;/);
  // A row brought into view by the keyboard stops below the stuck headings.
  assert.match(styleCss, /\n\.rankscroll \{[^}]*scroll-padding-top: 42px;/);
});

test("agents page: both API paths it loads are in the Cloudflare cache rule", () => {
  // Before: /api/agents/corps sent the 24 h edge cache header, but the rule listed only /api/agents,
  // so Cloudflare answered DYNAMIC and every visit fetched the corporation list from the origin.
  const loaded = [...new Set([...`${appJs}\n${utilJs}`.matchAll(/["`](\/api\/agents(?:\/[a-z]+)?)[?"`]/g)].map((match) => match[1]))].sort();
  assert.deepEqual(loaded, ["/api/agents", "/api/agents/corps"]);

  const ruleset = JSON.parse(fs.readFileSync(path.resolve("infra/cf-cache-ruleset.json"), "utf8")) as { rules: Array<{ description: string; expression: string }> };
  const rule = ruleset.rules.find((entry) => entry.description.includes("canonical LP API"));
  assert.ok(rule, "infra/cf-cache-ruleset.json has no API cache rule");
  const runbook = fs.readFileSync(path.resolve("docs/CLOUDFLARE.md"), "utf8");
  for (const apiPath of loaded) {
    assert.ok(rule.expression.includes(`"${apiPath}"`), `${apiPath} is not in the API cache rule`);
    assert.ok(runbook.includes(`"${apiPath}"`), `docs/CLOUDFLARE.md does not list ${apiPath} in the rule`);
  }
});
