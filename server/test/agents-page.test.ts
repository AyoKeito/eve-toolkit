import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { load as loadHtml } from "cheerio";
import {
  AGENT_TYPE_IDS,
  RANK_PAGE,
  agentBucket,
  agentsRequestUrl,
  barLevels,
  compareNames,
  filterAgents,
  keptSelection,
  matchingName,
  nextShown,
  rankGroups,
  resolveCorpOption,
  roundedSec,
  secColor,
  secLabel,
  sortedForDetail,
  stackedQuery,
  systemExtras,
  withMinimum,
  type Agent,
  type AgentFilters
} from "../../web/agents/agents-util.js";
import { resolveCorpOption as lpResolveCorpOption } from "../../web/lp/ui-model.js";

/*
 * The agent finder (/agents/): the page (web/agents/index.html), its script (app.js), the DOM-free
 * logic (agents-util.js) and the stylesheet (style.css).
 *
 * The page is built in the browser, so nothing here renders it. These tests pin the logic the
 * rendering leans on (filters, ranking, paging, selection, corporation matching), the request the
 * page head starts before the script arrives, and the markup and style rules the script and the
 * two layouts need.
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
  const found = new RegExp(`\\nfunction ${name}\\([^)]*\\) \\{\\n[\\s\\S]*?\\n\\}\\n`).exec(appJs);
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

test("agents util: a hub row's bars are its agents' levels, highest first, twelve at most", () => {
  assert.deepEqual(barLevels([0, 0, 0, 3, 0, 2]), [5, 5, 3, 3, 3]);
  assert.deepEqual(barLevels([0, 20, 0, 0, 0, 0]), Array(12).fill(1));
  assert.deepEqual(barLevels([0, 5, 5, 5, 5, 5]), [5, 5, 5, 5, 5, 4, 4, 4, 4, 4, 3, 3]);
  assert.deepEqual(barLevels([0, 0, 0, 0, 0, 0]), []);

  // Before: every row copied its agents, sorted the copy by level and kept the first twelve.
  // The counts give the same bars. A fixed sequence stands in for random hubs.
  let seed = 12345;
  const random = (limit: number): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed % limit;
  };
  for (let round = 0; round < 200; round += 1) {
    const levels = Array.from({ length: random(30) + 1 }, () => random(5) + 1);
    const [group] = rankGroups(systemAgents(1, "Hub", levels), "system");
    const before = levels.slice().sort((a, b) => b - a).slice(0, 12);
    assert.deepEqual(barLevels(group.counts), before);
  }
});

test("agents util: the list grows a page at a time and never past the end", () => {
  assert.equal(RANK_PAGE, 100);
  assert.equal(nextShown(100, 1612), 200);
  assert.equal(nextShown(1600, 1612), 1612);
  assert.equal(nextShown(1612, 1612), 1612);
  assert.equal(nextShown(0, 37), 37);
  assert.equal(nextShown(10, 100, 25), 35);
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

  // app.js reads the corporation from the address the same way: the first "corp", digits only.
  assert.match(appJs, /const initialCorp = initialParams\.get\("corp"\);\nif \(initialCorp && \/\^\\d\+\$\/\.test\(initialCorp\)\) \$\("corp"\)\.value = initialCorp;/);
  for (const search of ["", "?corp=1000125", "?corp=1000125&group=station", "?group=station&min=3&corp=1000035", "?corp=12abc", "?corp=", "?xcorp=5", "?corp=7&corp=8", "?type=epic"]) {
    const corp = new URLSearchParams(search).get("corp");
    const wanted = agentsRequestUrl(corp && /^\d+$/.test(corp) ? corp : "");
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
  assert.ok(ids.length >= 15, "the lookups were not found in app.js");
  // The "Show more" footer is drawn by app.js itself.
  const drawn = ["rankMore", "rankMoreButton", "rankMoreNote"];
  for (const id of drawn) assert.match(appJs, new RegExp(`id="${id}"`), `app.js looks up #${id} but never draws it`);
  for (const id of ids.filter((name) => !drawn.includes(name))) assert.equal(page(`#${id}`).length, 1, `index.html needs exactly one #${id}`);
  for (const id of ["agentsTopbar", "detailHome", "rankRows", "detail", "hubSearch"]) assert.ok(ids.includes(id), `app.js no longer uses #${id}`);

  // The agent table starts in the right column, which is where app.js puts it back.
  assert.equal(page("#detailHome > #detail").length, 1);
  assert.equal(page("header#agentsTopbar.agents-topbar").length, 1);
  // A missing element fails with its name, not later on a null.
  assert.match(appJs, /throw new Error\(`agents\/app\.js: #\$\{id\} is missing from index\.html`\)/);
});

test("agents page: a click on a hub changes the highlight and the agent table, not the list", () => {
  // Before: every click on a hub ran render(), which filtered 9,484 agents again, ranked them and
  // rebuilt all 300 rows (about 4,700 elements).
  for (const name of ["onRowClick", "setSelection", "showDetail", "markRow", "showMore"]) {
    assert.doesNotMatch(appFunction(name), /\brender(?:Hubs)?\(|replaceRows\(|rankGroups\(view|filterAgents\(/, `${name} rebuilds the list`);
  }
  // One listener on the list instead of one per row, so rows can be written as one HTML string.
  assert.equal([...appJs.matchAll(/addEventListener\("click"/g)].length, 3, "the hub list, the filter buttons and the corporation options");
  assert.match(appJs, /\$\("rankRows"\)\.addEventListener\("click", \(event\) => \{\n\s*if \(event\.target\.closest\("#rankMoreButton"\)\) \{\n\s*showMore\(\);/);
  assert.match(appFunction("replaceRows"), /parkDetail\(\);\n[\s\S]*rankRows\.innerHTML = html;/, "the agent table leaves the list before the rows are replaced");

  // The name filter reuses the ranked hubs; only a filter button or new data ranks them again.
  assert.match(appFunction("renderHubs"), /view\.groups = matchingName\(view\.minGroups, state\.hubQuery\);\n\s*view\.shown = Math\.min\(view\.groups\.length, RANK_PAGE\);/);
  assert.equal([...appJs.matchAll(/rankGroups\(view\.agents, state\.group\)/g)].length, 1);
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

  // Wide: the list sticks under the top bar, is no taller than the window, and scrolls inside.
  assert.match(wide, /\n\.ranklist \{\n\s*position: sticky;\n\s*top: calc\(var\(--agents-topbar, 75px\) \+ 18px\);\n\s*display: flex;\n\s*flex-direction: column;\n\s*max-height: calc\(100vh - var\(--agents-topbar, 75px\) - 36px\);/);
  assert.match(wide, /\n#rankRows \{[^}]*min-height: 0;\s*overflow-y: auto;/);
  assert.match(appJs, /style\.setProperty\("--agents-topbar", `\$\{Math\.round\(\$\("agentsTopbar"\)\.getBoundingClientRect\(\)\.height\)\}px`\)/);
  assert.match(wide, /\n\.detail \{[^}]*scroll-margin-top: calc\(var\(--agents-topbar, 75px\) \+ 18px\);/);
  assert.match(wide, /\n\.detail\[hidden\] \{\s*display: none;/);
  assert.match(wide, /\n\.rankrow \.chev \{\s*display: none;/);

  // Stacked: the list is part of the page, and every card is as wide as the screen allows.
  assert.match(narrow, /\.agents-shell \{[^}]*flex-direction: column;[^}]*align-items: stretch;/);
  assert.match(narrow, /\.ranklist \{\s*position: static;\s*display: block;\s*max-height: none;[^}]*overflow: clip;/);
  assert.match(narrow, /#rankRows \{\s*overflow: visible;/);
  assert.match(narrow, /\.seg \{\s*display: flex;\s*flex-wrap: wrap;/);
  // An agent is two wrapped lines, not four table columns that were wider than a phone.
  assert.match(narrow, /\.detail table,\s*\.detail tbody \{\s*display: block;/);
  assert.match(narrow, /\.detail tr \{\s*display: flex;\s*flex-wrap: wrap;/);
  assert.doesNotMatch(narrow, /white-space: nowrap/);
  // The open hub's row sticks under the top bar for as long as its table is on screen.
  assert.match(narrow, /\.rankrow\.sel \{\s*position: sticky;\s*top: var\(--agents-topbar, 75px\);/);
  assert.match(appJs, /'<div class="rankitem">' \+/);

  // Stacked, a row says whether its table is open; wide, which hub is the current one.
  assert.match(appFunction("rowStateAttributes"), /if \(stacked\.matches\) return ` aria-expanded="\$\{selected\}" aria-controls="detail"`;\n\s*return selected \? ' aria-current="true"' : "";/);
  // The tapped row is held where it is, measured at its item because the row itself may be stuck.
  assert.match(appFunction("onRowClick"), /const before = row\.getBoundingClientRect\(\)\.top;\n[\s\S]*window\.scrollBy\(0, row\.parentElement\.getBoundingClientRect\(\)\.top - before\);/);
  // Crossing the breakpoint draws the list again for the other layout.
  assert.match(appJs, /stacked\.addEventListener\("change", \(\) => \{\n\s*if \(view\.ready\) renderHubs\(\);/);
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
