import assert from "node:assert/strict";
import test from "node:test";
import { canonicalOfferDetailQuery, canonicalOfferQuery, canonicalSearch, offerQueryFromRequest, parseOfferQuery } from "../src/api/query.js";
import { canonicalSortBy, defaultSortByForBasis } from "../src/calc/offer-sort.js";
import { responseCacheKey } from "../src/lib/response-materialize.js";

test("parseOfferQuery accepts separate ISK/LP sort key", () => {
  const parsed = parseOfferQuery({ query: { sortBy: "iskPerLp", sortDir: "desc" } } as never);

  assert.equal(parsed.sortBy, "iskPerLp");
  assert.equal(parsed.sortDir, undefined);
});

test("parseOfferQuery accepts volume-per-day sort key", () => {
  const parsed = parseOfferQuery({ query: { sortBy: "volume" } } as never);

  assert.equal(parsed.sortBy, "volume");
});

test("parseOfferQuery accepts buy, sell, and highest valuation basis values", () => {
  assert.equal(parseOfferQuery({ query: { basis: "buy" } } as never).basis, "instantSell");
  assert.equal(parseOfferQuery({ query: { basis: "sell" } } as never).basis, "patientSell");
  assert.equal(parseOfferQuery({ query: { basis: "highest" } } as never).basis, "best");
  assert.equal(parseOfferQuery({ query: { basis: "best" } } as never).basis, "best");
});

test("parseOfferQuery ignores client sort direction", () => {
  for (const sortDir of ["asc", "desc"]) {
    const parsed = parseOfferQuery({ query: { sortBy: "iskPerHour", sortDir } } as never);

    assert.equal(parsed.sortBy, "iskPerHour");
    assert.equal(parsed.sortDir, undefined, sortDir);
  }
});

test("parseOfferQuery hides vanity rows by default and accepts explicit opt-out", () => {
  const defaulted = parseOfferQuery({ query: {} } as never);
  const disabled = parseOfferQuery({ query: { hideVanity: "false" } } as never);

  assert.equal((defaulted as { hideVanity?: boolean }).hideVanity, true);
  assert.equal((disabled as { hideVanity?: boolean }).hideVanity, false);
});

test("parseOfferQuery hides suspicious rows by default and accepts explicit opt-out", () => {
  const defaulted = parseOfferQuery({ query: {} } as never);
  const disabled = parseOfferQuery({ query: { hideSuspicious: "false" } } as never);

  assert.equal((defaulted as { hideSuspicious?: boolean }).hideSuspicious, true);
  assert.equal((disabled as { hideSuspicious?: boolean }).hideSuspicious, false);
});

test("store filters are opt-in, legacy Special links work and the retired FW switch has no effect", () => {
  const parse = (query: Record<string, string | undefined>) => parseOfferQuery({ query } as never);
  for (const query of [{}, { search: "capital" }, { mode: "manufacturer" }, { bpc: "manufacture" }] as const) {
    const defaults = parse(query);
    assert.equal(defaults.hideNoSecurity, false);
    assert.equal(defaults.standardLpOnly, false);
  }
  assert.equal(parse({ hideNoSecurity: "true" }).hideNoSecurity, true);
  assert.equal(parse({ standardLpOnly: "true" }).standardLpOnly, true);
  assert.equal(parse({ includeSpecial: "false" }).standardLpOnly, true);
  assert.equal(parse({ includeSpecial: "false", standardLpOnly: "false" }).standardLpOnly, false);
  assert.equal(listKey({ includeSpecial: "true", includeFW: "false", hideNoSecurity: "false" }), listKey({}));
  assert.equal(listKey({ includeFW: "true" }), listKey({}));
  assert.equal(listKey({ includeSpecial: "false" }), listKey({ standardLpOnly: "true" }));
  assert.equal(new Set([listKey({}), listKey({ standardLpOnly: "true" }), listKey({ hideNoSecurity: "true" })]).size, 3);
});

test("search defaults include warned offers and both copy variants, with distinct keys for explicit filters", () => {
  const search = "capital";
  const request = (query: Record<string, string>) => offerQueryFromRequest({ query } as never);
  const broad = request({ search, facility: "null-t2" });
  assert.equal(broad.bpc, "all");
  assert.equal(broad.hideSuspicious, false);
  assert.equal(broad.facility, "null-t2");
  assert.equal(request({ mode: "manufacturer", search }).bpc, "manufacture");
  assert.equal(request({ mode: "manufacturer", search, bpc: "sell" }).bpc, "sell");
  assert.equal(request({ mode: "manufacturer" }).hideSuspicious, true);
  assert.equal(request({ search, bpc: "none", facility: "null-t2" }).facility, undefined);
  assert.equal(listKey({ search: " -_ . " }), listKey({}));
  assert.equal(listKey({ search }), listKey({ search: "CAPITAL", bpc: "all", hideSuspicious: "false" }));
  assert.equal(new Set([
    listKey({ search }), listKey({ search, bpc: "none" }), listKey({ search, bpc: "manufacture" }),
    listKey({ search, hideSuspicious: "true" }), listKey({ search, standardLpOnly: "true" }),
    listKey({ search, hideNoSecurity: "true" })
  ]).size, 6);
});

test("parseOfferQuery groups duplicate store rows by default and accepts explicit opt-out", () => {
  const defaulted = parseOfferQuery({ query: {} } as never);
  const enabled = parseOfferQuery({ query: { showDuplicateStores: "true" } } as never);

  assert.equal(defaulted.showDuplicateStores, undefined);
  assert.equal(enabled.showDuplicateStores, true);
});

test("parseOfferQuery defaults to nullsec, which includes legacy wormhole rows", () => {
  const defaulted = parseOfferQuery({ query: {} } as never);
  const legacyWormhole = parseOfferQuery({ query: { maxRiskTier: "WORMHOLE" } } as never);

  assert.equal(defaulted.maxRiskTier, "NULLSEC");
  assert.equal(legacyWormhole.maxRiskTier, "NULLSEC");
});

test("parseOfferQuery accepts level 5 mission visibility modes", () => {
  const defaulted = parseOfferQuery({ query: {} } as never);
  const only = parseOfferQuery({ query: { level5Missions: "only" } } as never);
  const hidden = parseOfferQuery({ query: { level5Missions: "hide" } } as never);
  const shown = parseOfferQuery({ query: { level5Missions: "show" } } as never);
  const legacyEnabled = parseOfferQuery({ query: { hasLevel5Agent: "true" } } as never);

  assert.equal(defaulted.level5Missions, "show");
  assert.equal(only.level5Missions, "only");
  assert.equal(hidden.level5Missions, "hide");
  assert.equal(shown.level5Missions, "show");
  assert.equal(legacyEnabled.level5Missions, "only");
});

test("parseOfferQuery defaults volume filtering off and accepts opt-in guardrails", () => {
  const defaulted = parseOfferQuery({ query: {} } as never);
  const relaxed = parseOfferQuery({
    query: { minVolume: "100", minLpPerDay: "12500.5", maxM3: "500", jita44Only: "true", bpc: "all" }
  } as never);

  assert.equal(defaulted.minVolume, 0);
  assert.equal(defaulted.minLpPerDay, 0);
  assert.equal(defaulted.maxM3, undefined);
  assert.equal(defaulted.jita44Only, false);
  assert.equal(relaxed.minVolume, 100);
  assert.equal(relaxed.minLpPerDay, 12_500.5);
  assert.equal(relaxed.maxM3, 500);
  assert.equal(relaxed.jita44Only, true);
  assert.equal(relaxed.bpc, "all");
});

test("parseOfferQuery parses the four-position bpc mode with build/make aliases", () => {
  assert.equal(parseOfferQuery({ query: {} } as never).bpc, undefined);
  for (const mode of ["none", "sell", "manufacture", "all"] as const) {
    assert.equal(parseOfferQuery({ query: { bpc: mode } } as never).bpc, mode);
  }
  assert.equal(parseOfferQuery({ query: { bpc: "build" } } as never).bpc, "manufacture");
  assert.equal(parseOfferQuery({ query: { bpc: "make" } } as never).bpc, "manufacture");
  assert.equal(parseOfferQuery({ query: { bpc: "true" } } as never).bpc, undefined);
  assert.equal(parseOfferQuery({ query: { includeManufacturedBpc: "true" } } as never).bpc, undefined);
});

test("parseOfferQuery ignores removed standing sort key", () => {
  const parsed = parseOfferQuery({ query: { sortBy: "standing" } } as never);

  assert.equal(parsed.sortBy, undefined);
});

test("parseOfferQuery ignores flags as a removed sort key", () => {
  const parsed = parseOfferQuery({ query: { sortBy: "flags" } } as never);

  assert.equal(parsed.sortBy, undefined);
});

test("parseOfferQuery ignores corp and offer as removed sort keys", () => {
  for (const sortBy of ["corp", "offer"]) {
    const parsed = parseOfferQuery({ query: { sortBy } } as never);

    assert.equal(parsed.sortBy, undefined, sortBy);
  }
});

test("parseOfferQuery ignores cargo as a removed sort key", () => {
  const parsed = parseOfferQuery({ query: { sortBy: "cargo" } } as never);

  assert.equal(parsed.sortBy, undefined);
});

test("parseOfferQuery clamps extreme runs values", () => {
  const parsed = parseOfferQuery({ query: { runs: "999999999" } } as never);

  assert.equal(parsed.runs, 10000);
});

test("parseOfferQuery stores search and corpSearch as raw values, not LIKE-escaped", () => {
  const parsed = parseOfferQuery({ query: { search: "test_mod", corpSearch: "100%" } } as never);

  // Underscore and percent must be stored verbatim; escaping happens at the SQL call site.
  assert.equal(parsed.search, "test_mod");
  assert.equal(parsed.corpSearch, "100%");
});

test("parseOfferQuery defaults realistic patient off and clamps Advanced Broker Relations", () => {
  const defaulted = parseOfferQuery({ query: {} } as never);
  const enabled = parseOfferQuery({ query: { realisticPatient: "true", advBro: "9" } } as never);

  assert.equal(defaulted.realisticPatient, false);
  assert.equal(defaulted.advBro, undefined);
  assert.equal(enabled.realisticPatient, true);
  assert.equal(enabled.advBro, 5);
});

test("parseOfferQuery defaults no-market-fees off and accepts explicit opt-in", () => {
  const defaulted = parseOfferQuery({ query: {} } as never);
  const enabled = parseOfferQuery({ query: { noMarketFees: "true" } } as never);
  const disabled = parseOfferQuery({ query: { noMarketFees: "false" } } as never);

  assert.equal(defaulted.noMarketFees, false);
  assert.equal(enabled.noMarketFees, true);
  assert.equal(disabled.noMarketFees, false);
});

test("parseOfferQuery validates the facility preset and reads cost index", () => {
  const defaulted = parseOfferQuery({ query: {} } as never);
  assert.equal(defaulted.facility, undefined);
  assert.equal(defaulted.costIndex, undefined);

  for (const value of ["npc", "highsec-t2", "null-t2"]) {
    assert.equal(parseOfferQuery({ query: { facility: value } } as never).facility, value);
  }
  // Aliases normalize onto the canonical preset names.
  assert.equal(parseOfferQuery({ query: { facility: "nullsec" } } as never).facility, "null-t2");
  assert.equal(parseOfferQuery({ query: { facility: "highsec" } } as never).facility, "highsec-t2");
  // Garbage falls through to undefined (default NPC applies in the calc).
  assert.equal(parseOfferQuery({ query: { facility: "bogus" } } as never).facility, undefined);

  assert.equal(parseOfferQuery({ query: { costIndex: "2.5" } } as never).costIndex, 2.5);
  assert.equal(parseOfferQuery({ query: { costIndex: "abc" } } as never).costIndex, undefined);
});

test("parseOfferQuery clamps non-positive or unparseable lpPerHour to the 30000 default", () => {
  // A non-positive rate makes applyLpPerHour a no-op that would still pin the canonical
  // 30000-rate body under a personalized edge key, so anything <= 0 falls back to the default.
  assert.equal(parseOfferQuery({ query: {} } as never).lpPerHour, 30000);
  assert.equal(parseOfferQuery({ query: { lpPerHour: "0" } } as never).lpPerHour, 30000);
  assert.equal(parseOfferQuery({ query: { lpPerHour: "-5" } } as never).lpPerHour, 30000);
  assert.equal(parseOfferQuery({ query: { lpPerHour: "abc" } } as never).lpPerHour, 30000);
  assert.equal(parseOfferQuery({ query: { lpPerHour: "" } } as never).lpPerHour, 30000);
  // A real positive rate passes through unchanged.
  assert.equal(parseOfferQuery({ query: { lpPerHour: "60000" } } as never).lpPerHour, 60000);
  assert.equal(parseOfferQuery({ query: { lpPerHour: "0.5" } } as never).lpPerHour, 0.5);
});

test("bool returns undefined for unrecognized values so ?? defaults apply", () => {
  // Recognized falsy strings must still return false
  const explicitFalse = parseOfferQuery({ query: { hideVanity: "0" } } as never);
  const explicitFalse2 = parseOfferQuery({ query: { hideVanity: "no" } } as never);
  // Unrecognized value must return undefined so ?? true applies
  const unrecognized = parseOfferQuery({ query: { hideVanity: "maybe" } } as never);
  const unrecognized2 = parseOfferQuery({ query: { hideVanity: "2" } } as never);

  assert.equal((explicitFalse as { hideVanity?: boolean }).hideVanity, false);
  assert.equal((explicitFalse2 as { hideVanity?: boolean }).hideVanity, false);
  // ?? true kicks in for undefined → hideVanity should be true
  assert.equal((unrecognized as { hideVanity?: boolean }).hideVanity, true);
  assert.equal((unrecognized2 as { hideVanity?: boolean }).hideVanity, true);
});

/** The response cache key a query string gets on /api/offers/top. */
function listKey(query: Record<string, string | string[]>): string {
  return responseCacheKey("/api/offers/top", offerQueryFromRequest({ query } as never));
}

test("query-string spellings of one list share a cache key: numeric forms, order, repeats, unknown names", () => {
  const key = listKey({ n: "200", acc: "4", maxRiskTier: "LOWSEC" });
  const spellings: Array<Record<string, string | string[]>> = [
    { maxRiskTier: "LOWSEC", acc: "4", n: "200" },
    { n: "200.0", acc: "4.9", maxRiskTier: "LOWSEC" },
    { n: "2e2", acc: "4", maxRiskTier: "LOWSEC", utm_source: "reddit", fbclid: "IwAR3x" },
    { n: ["200", "1000"], acc: ["4", "0"], maxRiskTier: ["LOWSEC", "HIGHSEC"] },
    { n: "200", acc: "4", maxRiskTier: "LOWSEC", sortBy: "iskPerLp", basis: "best", hideSuspicious: "true", minVolume: "0" }
  ];
  for (const query of spellings) {
    assert.equal(listKey(query), key, JSON.stringify(query));
  }
  assert.equal(key, "/api/offers/top acc=4&maxRiskTier=LOWSEC&n=200");
});

test("canonicalOfferQuery clamps each value to the range the calc reads", () => {
  assert.deepEqual(
    [99_999, 1000, 0, -3].map((n) => canonicalOfferQuery({ n }).n),
    [1000, 1000, 1, 1]
  );
  const fees = canonicalOfferQuery({ acc: 9, bro: -1, factionStand: 12.5, corpStand: -11 });
  assert.deepEqual([fees.acc, fees.bro, fees.factionStand, fees.corpStand], [5, 0, 10, -10]);
  assert.equal(canonicalOfferQuery({ maxStanding: 10 }).maxStanding, undefined);
  assert.equal(canonicalOfferQuery({ maxStanding: 7.5 }).maxStanding, 7.5);
  assert.equal(canonicalOfferQuery({ lpBudget: 125_000.8 }).lpBudget, 125_000);
  assert.equal(canonicalOfferQuery({ lpBudget: -1 }).lpBudget, 0);
  assert.equal(canonicalOfferQuery({ iskBudget: -5e9 }).iskBudget, 0);
  assert.equal(canonicalOfferQuery({ minVolume: -2 }).minVolume, 0);
  assert.equal(canonicalOfferQuery({ minLpPerDay: -2 }).minLpPerDay, 0);
  assert.equal(canonicalOfferQuery({ minLp: 0 }).minLp, undefined);
  assert.equal(canonicalOfferQuery({ minLp: 5000 }).minLp, 5000);
  assert.equal(canonicalOfferQuery({ runs: 1 }).runs, undefined);
  assert.equal(canonicalOfferQuery({ runs: 10 }).runs, 10);
});

test("canonicalOfferQuery keeps facility values only where a manufacture row can read them", () => {
  for (const bpc of [undefined, "none", "sell"] as const) {
    const query = canonicalOfferQuery({ bpc, facility: "null-t2", costIndex: 8.4 });
    assert.deepEqual([query.facility, query.costIndex], [undefined, undefined], String(bpc));
  }
  for (const bpc of ["manufacture", "all"] as const) {
    assert.deepEqual(
      [canonicalOfferQuery({ bpc, facility: "null-t2", costIndex: 8.4 }).facility, canonicalOfferQuery({ bpc, costIndex: 8.4 }).costIndex],
      ["null-t2", 8.4]
    );
    assert.equal(canonicalOfferQuery({ bpc, facility: "npc" }).facility, undefined);
    assert.equal(canonicalOfferQuery({ bpc, costIndex: 2.5 }).costIndex, undefined);
    assert.equal(canonicalOfferQuery({ bpc, costIndex: 250 }).costIndex, 100);
  }
  assert.equal(canonicalOfferQuery({ advBro: 4 }).advBro, undefined);
  assert.equal(canonicalOfferQuery({ advBro: 4, realisticPatient: true }).advBro, 4);
});

test("canonicalSortBy names each distinct order once", () => {
  assert.deepEqual(
    (["best", "instantSell", "patientSell"] as const).map((basis) => [canonicalSortBy(undefined, basis), canonicalSortBy("iskPerLp", basis)]),
    [
      ["iskPerLp", "iskPerLp"],
      ["instant", "instant"],
      ["patient", "patient"]
    ]
  );
  assert.equal(canonicalSortBy("rank", "best"), "instant");
  assert.equal(canonicalSortBy("lp", "instantSell"), "lp");
  assert.equal(defaultSortByForBasis("patientSell"), "patient");
});

test("canonicalSearch keeps the words a search matches on, once, in one order", () => {
  assert.equal(canonicalSearch("  Mid-Grade CRYSTAL crys mid "), "crystal grade mid");
  assert.equal(canonicalSearch("crystal mid-grade"), "crystal grade mid");
  assert.equal(canonicalSearch("Ëxpedition"), "expedition");
  assert.equal(canonicalSearch(" -- "), undefined);
  assert.equal(canonicalSearch(undefined), undefined);
  // Prefix chains and prefixes that are not neighbours in the input.
  assert.equal(canonicalSearch("a ab abc"), "abc");
  assert.equal(canonicalSearch("b abd ab abc a"), "abc abd b");
  assert.equal(canonicalSearch("navy nav na navyx"), "navyx");
});

test("canonicalSearch drops exactly the tokens that prefix another token", () => {
  // The pairwise definition, against random token sets over a 3-letter alphabet (many prefixes).
  const pairwise = (search: string): string | undefined => {
    const tokens = [...new Set(search.split(" ").filter(Boolean))];
    const kept = tokens.filter((token) => !tokens.some((other) => other !== token && other.startsWith(token)));
    return kept.length === 0 ? undefined : kept.sort().join(" ");
  };
  let seed = 7;
  const random = (below: number): number => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed % below;
  };
  for (let round = 0; round < 500; round += 1) {
    const words = Array.from({ length: 1 + random(12) }, () => Array.from({ length: 1 + random(4) }, () => "abc"[random(3)]).join(""));
    const search = words.join(" ");
    assert.equal(canonicalSearch(search), pairwise(search), search);
  }
});

test("canonicalSearch stays fast on a search of 20,000 distinct words", () => {
  // It runs on every list request, cache hits included, before any budget. Comparing every pair
  // of tokens took 49 ms at 2,000 tokens and grows with the square (about 5 s here).
  const search = Array.from({ length: 20_000 }, (_, index) => index.toString(36).padStart(4, "0")).join(" ");
  const started = performance.now();
  const canonical = canonicalSearch(search);
  const elapsedMs = performance.now() - started;
  assert.equal(canonical?.split(" ").length, 20_000);
  assert.ok(elapsedMs < 1_000, `canonicalSearch took ${elapsedMs.toFixed(0)} ms`);
});

test("canonicalOfferQuery folds the owner scope: corp wins over a name search, and scoped lists ignore discovery toggles", () => {
  assert.equal(canonicalOfferQuery({ corpSearch: "  FEDERATION Navy " }).corpSearch, "federation navy");
  assert.equal(canonicalOfferQuery({ corpSearch: "   " }).corpSearch, undefined);
  // SQL LIKE folds ASCII case only, so a non-ASCII letter keeps its case.
  assert.equal(canonicalOfferQuery({ corpSearch: "ÄKTA" }).corpSearch, "Äkta");
  const corp = canonicalOfferQuery({ corp: 1000035, corpSearch: "Federation", showDuplicateStores: true, standardLpOnly: true, hideNoSecurity: true });
  assert.deepEqual(
    [corp.corpSearch, corp.showDuplicateStores, corp.standardLpOnly, corp.hideNoSecurity],
    [undefined, undefined, false, false]
  );
  // Unscoped, the toggles are kept.
  const open = canonicalOfferQuery({ standardLpOnly: true, hideNoSecurity: true, showDuplicateStores: true });
  assert.deepEqual([open.standardLpOnly, open.hideNoSecurity, open.showDuplicateStores], [true, true, true]);
});

test("parseOfferQuery reads faction exactly as it reads corp", () => {
  // Text is ignored (no filter), a number is floored, and 0, negative and unknown ids are kept
  // as filters, which list no rows (no listed corporation has them).
  for (const raw of ["500001", "500001.9", "5.00001e5", "abc", "", "0", "-3", "999999"]) {
    const parsed = parseOfferQuery({ query: { faction: raw, corp: raw } } as never);
    assert.equal(parsed.faction, parsed.corp, raw);
  }
  assert.equal(parseOfferQuery({ query: { faction: "500001.9" } } as never).faction, 500001);
  assert.equal(parseOfferQuery({ query: { faction: "abc" } } as never).faction, undefined);
  assert.equal(parseOfferQuery({ query: { faction: "-3" } } as never).faction, -3);
  assert.equal(parseOfferQuery({ query: { faction: ["500003", "500001"] } } as never).faction, 500003);
  assert.equal(parseOfferQuery({ query: {} } as never).faction, undefined);
});

test("canonicalOfferQuery keeps one owner filter: corp over faction, faction over a name search", () => {
  const scoped = { showDuplicateStores: true, standardLpOnly: true, hideNoSecurity: true };
  const faction = canonicalOfferQuery({ faction: 500001, corpSearch: "Navy", ...scoped });
  assert.deepEqual(
    [faction.faction, faction.corpSearch, faction.showDuplicateStores, faction.standardLpOnly, faction.hideNoSecurity],
    [500001, undefined, true, false, false],
    "a faction drops the name search, keeps showDuplicateStores (its list groups), and relaxes the discovery toggles like a corp"
  );
  const corp = canonicalOfferQuery({ corp: 1000035, faction: 500004, corpSearch: "Navy", showDuplicateStores: true });
  assert.deepEqual(
    [corp.corp, corp.faction, corp.corpSearch, corp.showDuplicateStores],
    [1000035, undefined, undefined, undefined],
    "a corp drops the faction, the name search and showDuplicateStores (a corp list never groups)"
  );

  // Equivalent requests share one key, so one ETag and one computation.
  assert.equal(listKey({ faction: "500001", corpSearch: "Navy", includeFW: "true" }), "/api/offers/top faction=500001");
  assert.equal(
    listKey({ faction: "500001", corpSearch: "Navy", showDuplicateStores: "1", includeFW: "true" }),
    "/api/offers/top faction=500001&showDuplicateStores=true"
  );
  assert.equal(listKey({ faction: "500001.4" }), "/api/offers/top faction=500001");
  assert.equal(listKey({ corp: "1000035", faction: "500004" }), listKey({ corp: "1000035" }));
  assert.equal(listKey({ corp: "1000035", faction: "500004", corpSearch: "x" }), "/api/offers/top corp=1000035");
  assert.equal(listKey({ corp: "1000035", showDuplicateStores: "1" }), "/api/offers/top corp=1000035");
  assert.equal(listKey({ faction: "abc", corpSearch: "Navy" }), "/api/offers/top corpSearch=navy");
  // Distinct factions, a faction against a corp of the same number, and a faction list with and
  // without its duplicate stores keep distinct keys.
  const keys = new Set([
    listKey({ faction: "500001" }),
    listKey({ faction: "500001", showDuplicateStores: "true" }),
    listKey({ faction: "500004" }),
    listKey({ corp: "500001" }),
    listKey({})
  ]);
  assert.equal(keys.size, 5);
});

test("canonicalOfferDetailQuery keeps only the values an offer's numbers depend on", () => {
  const detail = canonicalOfferDetailQuery(
    parseOfferQuery({
      query: { n: "50", sortBy: "lp", search: "web", bpc: "none", facility: "null-t2", acc: "8", basis: "sell", lpPerHour: "45000" }
    } as never)
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(detail).filter(([, value]) => value !== undefined)),
    { basis: "patientSell", acc: 5, noMarketFees: false, realisticPatient: false, facility: "null-t2", lpPerHour: 45000 }
  );
});
