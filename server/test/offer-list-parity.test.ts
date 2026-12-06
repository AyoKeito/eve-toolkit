import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import {
  listOfferCalcs,
  recomputeAndPersist,
  SELL_VARIANT_OFFSET,
  storeOption,
  summarizeOfferCalc,
  withStoreOptions
} from "../src/calc/ratio.js";
import { canonicalOfferQuery } from "../src/api/query.js";
import { materializeCanonicalResponses, readMaterializedResponse, responseCacheKey } from "../src/lib/response-materialize.js";
import type { Basis, OfferCalc, OfferQuery, OfferSummary, SortBy } from "../src/calc/offer-types.js";
import { offerMatchesSearch, searchTokens } from "../src/calc/offer-search.js";
import { compareOfferRows } from "../src/calc/offer-sort.js";
import { insertBlueprintRecipe } from "./blueprint-recipe-fixture.js";

// The cached path (persisted calc rows, SQL ORDER BY, FTS5 search) and the live path
// (calculateOffer on every offer, JS sort and search) must return the same rows in the same
// order. A query with runs=1 is computed live with the same economics as the default runs.

type Db = Database.Database;

interface MarketSpec {
  sell: number;
  buy: number | null;
  volume: number | null;
}

function seedType(db: Db, typeId: number, name: string, extra: { categoryId?: number; categoryName?: string } = {}): void {
  db.prepare("INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES (?, ?, ?, ?, 5)").run(
    typeId,
    name,
    extra.categoryId ?? null,
    extra.categoryName ?? null
  );
}

function seedMarket(db: Db, typeId: number, market: MarketSpec): void {
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (?, ?, ?, 30, ?, 0.1, 1)
  `).run(typeId, market.sell, market.buy, market.buy === null ? 0 : 30);
  const book = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (?, ?, 0, ?, ?, 10000, 60003760, 30000142, 1)
  `);
  book.run(typeId, "sell", typeId * 10 + 1, market.sell);
  if (market.buy !== null) book.run(typeId, "buy", typeId * 10 + 2, market.buy);
  if (market.volume !== null) {
    db.prepare(`
      INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
      VALUES (?, ?, ?, ?, 28, 'now')
    `).run(typeId, market.volume, market.sell, market.sell);
  }
}

let nextEsiOfferId = 3000;
function seedOffer(db: Db, corpId: number, typeId: number, lpCost: number, iskCost: number): number {
  const esiOfferId = nextEsiOfferId++;
  const offerId = corpId * 1_000_000 + esiOfferId;
  db.prepare("INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (?, ?, ?, ?, ?, 'now', '{}')").run(
    offerId,
    esiOfferId,
    corpId,
    lpCost,
    iskCost
  );
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, ?, 1)").run(offerId, typeId);
  return offerId;
}

/** Same economics from two stores, ties on every sort key, a loss-making row, a contract-priced
 * BPC with its (sell) variant, rows without history, and a vanity item. */
function seedCatalog(db: Db): void {
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (1000120, 'Federation Navy', 'HIGHSEC', 'STANDARD')").run();
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (1000035, 'Caldari Navy', 'HIGHSEC', 'STANDARD')").run();
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (1000180, 'State Protectorate', 'LOWSEC', 'STANDARD')").run();

  seedType(db, 33_337, "Mid-grade Crystal Alpha");
  seedMarket(db, 33_337, { sell: 9_000_000, buy: 8_000_000, volume: 40 });
  seedType(db, 33_338, "Mid-grade Crystal Beta");
  seedMarket(db, 33_338, { sell: 11_000_000, buy: 8_000_000, volume: 35 });
  seedType(db, 14_270, "Shaqil's Modified Gyrostabilizer");
  seedMarket(db, 14_270, { sell: 40_000_000, buy: 20_000_000, volume: 2 });
  seedType(db, 15_700, "Caldari Navy 250mm Railgun");
  seedMarket(db, 15_700, { sell: 2_500_000, buy: 2_000_000, volume: null });
  seedType(db, 15_681, "Federation Navy Stasis Webifier");
  seedMarket(db, 15_681, { sell: 3_000_000, buy: 2_500_000, volume: 900 });
  // Sells below the LP-store ISK fee: negative instant ratio.
  seedType(db, 31_520, "Federation Navy Medium Shield Extender");
  seedMarket(db, 31_520, { sell: 700_000, buy: 600_000, volume: 120 });
  seedType(db, 33_404, "Men's 'Sterling' Dress Shirt (gold leather)", { categoryId: 30, categoryName: "Apparel" });
  seedMarket(db, 33_404, { sell: 90_000_000, buy: 50_000_000, volume: 1 });

  // The crystals and the gyrostabilizer: two stores with identical economics.
  for (const corpId of [1000120, 1000035]) {
    seedOffer(db, corpId, 33_337, 4_000, 4_000_000);
    seedOffer(db, corpId, 33_338, 4_000, 4_000_000);
  }
  seedOffer(db, 1000180, 14_270, 20_000, 10_000_000);
  seedOffer(db, 1000035, 15_700, 1_000, 1_000_000);
  seedOffer(db, 1000120, 15_681, 1_000, 1_000_000);
  seedOffer(db, 1000120, 31_520, 1_000, 1_000_000);
  seedOffer(db, 1000120, 33_404, 1_000, 0);

  // A BPC whose product trades on the market: a (manufacture) row, plus a (sell) row from the
  // contract asks, both at the same LP cost as the loss-making extender above.
  db.prepare("INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES (15676, 'Caldari Navy Co-Processor Blueprint', 9, 'Blueprint', 0.01)").run();
  seedType(db, 15_677, "Caldari Navy Co-Processor");
  seedMarket(db, 15_677, { sell: 1_200_000, buy: 900_000, volume: 50 });
  seedType(db, 34, "Tritanium");
  seedMarket(db, 34, { sell: 5, buy: 4, volume: 1_000_000_000 });
  insertBlueprintRecipe(db, 15_676, 15_677, [{ type_id: 34, quantity: 100 }]);
  seedOffer(db, 1000035, 15_676, 1_000, 0);
  db.prepare(
    "INSERT INTO contract_prices(type_id, ask_count, ask_min, ask_median, is_bpc, runs_modal, updated_at) VALUES (15676, 4, 1500000, 1600000, 1, 1, ?)"
  ).run(new Date().toISOString());
}

function listing(db: Db, query: OfferQuery): string[] {
  return listOfferCalcs(db, { n: 1000, hideNoSecurity: false, ...query }).map(
    (row) => `${row.offer_name} #${row.offer_id} x${row.store_count ?? 1}`
  );
}

function assertSameListing(db: Db, query: OfferQuery, label: string): string[] {
  const cached = listing(db, query);
  const live = listing(db, { ...query, runs: 1 });
  assert.deepEqual(cached, live, label);
  return cached;
}

const sorts: SortBy[] = ["iskPerLp", "rank", "instant", "patient", "lp", "isk", "roi", "iskPerHour", "volume", "daysOfSupply"];
const bases: Basis[] = ["best", "instantSell", "patientSell"];

test("cached and live listings order rows identically for every sort, basis and BPC mode", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCatalog(db);
  recomputeAndPersist(db);

  for (const sortBy of sorts) {
    for (const basis of bases) {
      for (const bpc of ["none", "sell", "all"] as const) {
        for (const lpPerHour of [undefined, 100, 45_000]) {
          assertSameListing(db, { sortBy, basis, bpc, lpPerHour, hideVanity: false }, `${sortBy}/${basis}/${bpc}/${lpPerHour}`);
        }
      }
    }
  }

  // The rows the old orders split on. By LP cost, five offers tie at 1,000 LP: the loss-making
  // extender (negative instant ratio) ranks above the (sell) row, which has no instant ratio.
  const byLp = listing(db, { sortBy: "lp", bpc: "all", hideVanity: false });
  const extender = byLp.findIndex((name) => name.startsWith("Federation Navy Medium Shield Extender"));
  const sellRow = byLp.findIndex((name) => name.startsWith("Caldari Navy Co-Processor Blueprint (sell)"));
  assert.ok(extender >= 0 && sellRow > extender, byLp.join("\n"));
  // By ISK/hour a row counts at most the LP a day its market takes (LP cost x half the daily
  // volume). The dress shirt has the highest ratio and trades once a day, 500 LP a day, so the
  // webifier (450,000) and a crystal (80,000) pass it at the default 30,000 LP/hour. The railgun
  // has no volume history and the (sell) row is contract-priced: no hourly rate, listed last.
  const offerNames = (rows: string[]): string[] => rows.map((name) => name.split(" #")[0] ?? name);
  const byRatio = offerNames(listing(db, { sortBy: "iskPerLp", bpc: "sell", hideVanity: false }));
  const byHour = offerNames(listing(db, { sortBy: "iskPerHour", bpc: "sell", hideVanity: false }));
  assert.equal(byRatio[0], "Men's 'Sterling' Dress Shirt (gold leather)");
  assert.deepEqual(byHour, [
    "Federation Navy Stasis Webifier",
    "Mid-grade Crystal Beta",
    "Men's 'Sterling' Dress Shirt (gold leather)",
    "Mid-grade Crystal Alpha",
    "Shaqil's Modified Gyrostabilizer",
    "Federation Navy Medium Shield Extender",
    "Caldari Navy 250mm Railgun",
    "Caldari Navy Co-Processor Blueprint (sell)"
  ]);
  // Without a rate the list is ordered at that default.
  assert.deepEqual(byHour, offerNames(listing(db, { sortBy: "iskPerHour", bpc: "sell", hideVanity: false, lpPerHour: 30_000 })));
  // At 100 LP/hour no market is too small: the ratio order, the two rows without a rate last.
  const hasRate = (name: string): boolean => !/Railgun|\(sell\)/.test(name);
  assert.deepEqual(offerNames(listing(db, { sortBy: "iskPerHour", bpc: "sell", hideVanity: false, lpPerHour: 100 })), [
    ...byRatio.filter(hasRate),
    "Caldari Navy 250mm Railgun",
    "Caldari Navy Co-Processor Blueprint (sell)"
  ]);
  // The crystals list once each, with both stores.
  assert.ok(byLp.some((name) => name.startsWith("Mid-grade Crystal Alpha") && name.endsWith("x2")));
  // The (sell) row sits at its own offer id, past every base offer id.
  assert.ok(byLp.some((name) => name.includes("(sell)") && Number(name.split("#")[1]?.split(" ")[0]) > SELL_VARIANT_OFFSET));

  db.close();
});

test("the SQL volume and vanity prefilters keep the rows the live filters keep", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCatalog(db);
  recomputeAndPersist(db);

  for (const minVolume of [0, 1, 40, 100, 5_000]) {
    for (const hideVanity of [true, false]) {
      for (const sortBy of ["iskPerLp", "volume"] as const) {
        assertSameListing(db, { minVolume, hideVanity, sortBy, bpc: "all" }, `minVolume=${minVolume} hideVanity=${hideVanity} ${sortBy}`);
      }
    }
  }
  assert.deepEqual(
    listing(db, { minVolume: 100, sortBy: "volume" }).map((name) => name.split(" #")[0]),
    ["Federation Navy Stasis Webifier", "Federation Navy Medium Shield Extender"]
  );
  assert.ok(listing(db, { hideVanity: false }).some((name) => name.startsWith("Men's 'Sterling'")));
  assert.ok(listing(db, {}).every((name) => !name.startsWith("Men's 'Sterling'")));

  db.close();
});

test("the cached path adds the volume prefilter only for a positive minimum", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCatalog(db);
  recomputeAndPersist(db);
  // Every API request carries minVolume=0 (parseOfferQuery's default). COALESCE(volume, 0)>=0
  // is always true, yet it made the candidate query 10-50 ms slower per chunk on real data.
  const candidateSql: string[] = [];
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    if (sql.includes("LIMIT ? OFFSET ?")) candidateSql.push(sql);
    return prepare(sql);
  }) as typeof db.prepare;

  const volumeClause = "COALESCE(calc.avg_daily_volume_28d, 0)>=?";
  assert.ok(listing(db, { minVolume: 0 }).length > 0);
  assert.equal(candidateSql.length, 1, "the listing must come from the cached path");
  assert.equal(candidateSql[0]!.includes(volumeClause), false);
  listing(db, { minVolume: 40 });
  assert.equal(candidateSql.length, 2);
  assert.equal(candidateSql[1]!.includes(volumeClause), true);

  db.close();
});

test("search splits words the way the FTS5 index does, on the cached and live paths", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCatalog(db);
  recomputeAndPersist(db);

  const names = (search: string) =>
    assertSameListing(db, { search, bpc: "all", hideVanity: false }, search).map((name) => name.split(" #")[0]).sort();

  const crystals = ["Mid-grade Crystal Alpha", "Mid-grade Crystal Beta"];
  // Before: the cached path found nothing for the hyphenated name and the live path nothing
  // for the spaced one.
  assert.deepEqual(names("mid-grade crystal"), crystals);
  assert.deepEqual(names("mid grade crystal"), crystals);
  assert.deepEqual(names("Mid-Grade"), crystals);
  assert.deepEqual(names("crystal alpha"), ["Mid-grade Crystal Alpha"]);
  assert.deepEqual(names("shaqil's"), ["Shaqil's Modified Gyrostabilizer"]);
  assert.deepEqual(names("shaqil gyro"), ["Shaqil's Modified Gyrostabilizer"]);
  assert.deepEqual(names("250mm rail"), ["Caldari Navy 250mm Railgun"]);
  // Word prefixes only, as in FTS5: "gun" is inside "Railgun", not the start of a word.
  assert.deepEqual(names("gun"), []);
  // Product names count: the (manufacture) row builds a Co-Processor.
  assert.deepEqual(names("co-processor"), [
    "Caldari Navy Co-Processor Blueprint (manufacture)",
    "Caldari Navy Co-Processor Blueprint (sell)"
  ]);
  // Punctuation-only input has no words and filters nothing.
  assert.equal(names("--").length, listing(db, { bpc: "all", hideVanity: false }).length);

  db.close();
});

test("searchTokens follows the unicode61 tokenizer: diacritics folded, punctuation separates", () => {
  assert.deepEqual(searchTokens("Shaqil's Modified"), ["shaqil", "s", "modified"]);
  assert.deepEqual(searchTokens("Mid-grade  Crystal"), ["mid", "grade", "crystal"]);
  assert.deepEqual(searchTokens("Ëxpedition 'Frigate'"), ["expedition", "frigate"]);
  assert.deepEqual(searchTokens(" -- "), []);
  assert.equal(
    offerMatchesSearch(
      {
        offer_name: "Caldari Navy 250mm Railgun",
        products: [],
        sales_targets: []
      } as unknown as Parameters<typeof offerMatchesSearch>[0],
      "250 rail"
    ),
    true
  );
});

test("a list tokenizes its search a fixed number of times, not once per row it checks", (t) => {
  const db = new Database(":memory:");
  migrate(db);
  seedCatalog(db);
  recomputeAndPersist(db);

  // searchTokens starts with String.prototype.normalize, so the normalize calls on the search
  // string count its tokenizations. Before, every row a list checked tokenized the search again:
  // an 8 KB search took 1.6 s over the 31,000 rows of the live path on a production copy.
  const search = "navy";
  let tokenizations = 0;
  const normalize = String.prototype.normalize;
  t.mock.method(String.prototype, "normalize", function (this: string, form?: string) {
    if (this === search) tokenizations += 1;
    return normalize.call(this, form);
  });

  // runs=1 takes the live path, which checks every offer in JS.
  const live = listing(db, { search, runs: 1, bpc: "all", hideVanity: false });
  assert.ok(live.length >= 3, live.join("\n"));
  assert.equal(tokenizations, 1, "the live path builds one row predicate");

  tokenizations = 0;
  const cached = listing(db, { search, bpc: "all", hideVanity: false });
  assert.deepEqual(cached, live);
  assert.equal(tokenizations, 2, "the cached path builds one row predicate and one FTS MATCH expression");

  db.close();
});

/** Every row with every summary field: the body a list response would carry. */
function fullListing(db: Db, query: OfferQuery): string {
  return JSON.stringify(
    listOfferCalcs(db, { n: 1000, hideNoSecurity: false, ...query }).map((row) => summarizeOfferCalc(row, query.basis))
  );
}

test("canonicalOfferQuery rewrites each query to one that lists the same rows with the same numbers", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCatalog(db);
  // State Protectorate is a militia without level 4/5 security agents: hidden unless asked for
  // or unless the list is scoped to it.
  db.prepare("UPDATE corporations SET has_l4_l5_security_agent = 0 WHERE corp_id = 1000180").run();
  // CCP's adjusted price gives the Co-Processor build a job cost, so the cost index shows.
  db.prepare("INSERT INTO adjusted_prices(type_id, adjusted_price, average_price, updated_at) VALUES (34, 4.52, 4.61, '2026-12-03T11:02:00Z')").run();
  recomputeAndPersist(db);

  const cases: Array<[string, OfferQuery]> = [
    ["acc above V", { acc: 7, bro: -2 }],
    ["standings past 10", { factionStand: 15, corpStand: -12 }],
    ["max standing 10 or more", { maxStanding: 12 }],
    ["advBro without realistic patient", { advBro: 4 }],
    ["advBro 0 with realistic patient", { advBro: 0, realisticPatient: true }],
    ["facility while manufacture rows are hidden", { facility: "null-t2", costIndex: 9, bpc: "none" }],
    ["facility in sell mode", { facility: "highsec-t2", bpc: "sell" }],
    ["npc facility and the default cost index", { facility: "npc", costIndex: 2.5, bpc: "all" }],
    ["cost index above 100", { costIndex: 150, bpc: "all" }],
    ["one run", { runs: 1 }],
    ["fractional LP budget", { lpBudget: 4_999.9 }],
    ["negative budgets", { lpBudget: -5, iskBudget: -1 }],
    ["negative minimums", { minVolume: -3, minLp: -5 }],
    ["rank sort", { sortBy: "rank" }],
    ["iskPerLp under instant sell", { sortBy: "iskPerLp", basis: "instantSell" }],
    ["iskPerLp under patient sell", { sortBy: "iskPerLp", basis: "patientSell" }],
    ["search with case, repeats and prefixes", { search: "  CRYSTAL mid-Grade crys Mid ", hideVanity: false }],
    ["search with punctuation only", { search: " -- " }],
    ["corporation search case and spaces", { corpSearch: "  FEDERATION navy " }],
    ["corp id with a corporation search", { corp: 1000035, corpSearch: "Federation" }],
    ["corp id with duplicate stores", { corp: 1000120, showDuplicateStores: true }],
    ["owner scope with discovery toggles", { corpSearch: "State", hideNoSecurity: true, includeFW: false, includeSpecial: false }],
    ["list size past the cap", { n: 99_999 }],
    ["list size below 1", { n: -4 }]
  ];
  for (const [label, query] of cases) {
    const canonical = canonicalOfferQuery(query);
    assert.equal(fullListing(db, canonical), fullListing(db, query), label);
  }

  // The fixture sees each value the rules keep or drop, so the equalities above are not vacuous.
  const differ = (a: OfferQuery, b: OfferQuery, label: string) => assert.notEqual(fullListing(db, a), fullListing(db, b), label);
  differ({ acc: 5 }, {}, "accounting changes the numbers");
  differ({ facility: "null-t2", bpc: "all" }, { bpc: "all" }, "the facility changes the manufacture row");
  differ({ costIndex: 40, bpc: "all" }, { bpc: "all" }, "the cost index changes the manufacture row");
  differ({ advBro: 5, realisticPatient: true }, { realisticPatient: true }, "advBro counts under realistic patient");
  differ({ sortBy: "lp" }, { sortBy: "instant" }, "the sort changes the order");
  differ({ search: "crystal alpha" }, { search: "crystal" }, "each search word filters");
  differ({ hideNoSecurity: true }, {}, "hideNoSecurity hides the militia outside an owner scope");
  // The owner-scoped list shows the militia even though hideNoSecurity asked to hide it.
  assert.ok(fullListing(db, { corpSearch: "State", hideNoSecurity: true }).includes("Shaqil"));
  assert.ok(!fullListing(db, { hideNoSecurity: true }).includes("Shaqil"));

  db.close();
});

/**
 * seedCatalog with the factions the SDE gives these corporations (corporations.faction_id, names
 * from factions.jsonl): Caldari State is Caldari Navy and its militia State Protectorate, which has
 * no level 4 or 5 Security agents, as in the SDE; Federation Navy is Gallente Federation; CONCORD
 * Assembly is CONCORD and DED, both special LP stores. Offers and prices of the added stores are
 * real rows from a production copy (2026-12-03). One State Protectorate offer is a faction warfare
 * offer (offer_meta.is_fw=1), a variant: the ESI fetcher stores is_fw 0 for every offer today.
 * DED's copy of CONCORD's implant offer is a variant too, so one faction has two stores with the
 * same economics. Caldari Navy, State Protectorate and Federation Navy each sell Social Adaptation
 * Chip - Basic for 5,250 LP and 5,250,000 ISK (offer 3436 in all three stores), so the same
 * economics come from two Caldari State stores and one store of another faction.
 */
function seedFactionCatalog(db: Db): void {
  seedCatalog(db);
  db.prepare("INSERT INTO factions(faction_id, name) VALUES (500001, 'Caldari State'), (500004, 'Gallente Federation'), (500006, 'CONCORD Assembly')").run();
  db.prepare("UPDATE corporations SET has_lp_store=1, faction_id=(CASE corp_id WHEN 1000120 THEN 500004 ELSE 500001 END)").run();
  db.prepare("UPDATE corporations SET has_l4_l5_security_agent=0 WHERE corp_id=1000180").run();
  const insertSpecial = db.prepare(
    "INSERT INTO corporations(corp_id, name, faction_id, risk_tier, lp_source_tier, has_lp_store) VALUES (?, ?, 500006, 'HIGHSEC', 'SPECIAL', 1)"
  );
  insertSpecial.run(1000125, "CONCORD");
  insertSpecial.run(1000137, "DED");

  seedType(db, 3_093, "Eifyr and Co. 'Rogue' Evasive Maneuvering EM-702");
  seedMarket(db, 3_093, { sell: 6_193_000, buy: 5_217_000, volume: 18.75 });
  seedOffer(db, 1000125, 3_093, 2_500, 2_500_000);
  seedOffer(db, 1000137, 3_093, 2_500, 2_500_000);
  seedType(db, 52_308, "Triglavian Encryption Methods");
  seedMarket(db, 52_308, { sell: 151_300, buy: 20_910, volume: 34 });
  seedOffer(db, 1000137, 52_308, 30_000, 30_000_000);
  seedType(db, 9_943, "Cybernetic Subprocessor - Basic");
  seedMarket(db, 9_943, { sell: 7_992_000, buy: 7_617_000, volume: 208 });
  const fwOffer = seedOffer(db, 1000180, 9_943, 5_250, 5_250_000);
  db.prepare("INSERT INTO offer_meta(offer_id, required_standing, is_fw) VALUES (?, NULL, 1)").run(fwOffer);
  seedType(db, 9_956, "Social Adaptation Chip - Basic");
  seedMarket(db, 9_956, { sell: 4_779_000, buy: 4_369_000, volume: 265.25 });
  for (const corpId of [1000035, 1000180, 1000120]) seedOffer(db, corpId, 9_956, 5_250, 5_250_000);
}

/** The request defaults (parseOfferQuery) with every discovery guardrail on (FW and special
 * stores excluded, no-Security-agent corporations hidden), except hideSuspicious: this
 * fixture's one-order books flag most rows suspicious, and an owner scope does not relax it. */
const requestDefaults: OfferQuery = { n: 1000, minVolume: 0, hideSuspicious: false, hideVanity: true, hideNoSecurity: true, maxRiskTier: "NULLSEC" };

function summaries(rows: ReturnType<typeof listOfferCalcs>, basis: Basis): string {
  return JSON.stringify(rows.map((row) => summarizeOfferCalc(row, basis)));
}

/**
 * The default list's grouping, rebuilt from an ungrouped list: rows with the same offer name, LP
 * and ISK cost, required standing, FW flag and source tier form one group at the position of the
 * first of them, named by the store with the safest access tier, then the safest HQ tier, then the
 * first by corporation name (then corp id, then offer id), and list every store. In
 * seedFactionCatalog these fields separate exactly the rows offer-list's economics signature
 * separates.
 */
function groupedByEconomics(rows: OfferCalc[]): OfferCalc[] {
  const groups = new Map<string, OfferCalc[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.offer_name, row.lp_cost, row.isk_cost, row.required_standing, row.is_fw, row.lp_source_tier]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const tier = { HIGHSEC: 0, LOWSEC: 1, NULLSEC: 2, WORMHOLE: 2 };
  return [...groups.values()].map((stores, index) => {
    const named = [...stores].sort(
      (a, b) =>
        tier[a.access_risk_tier] - tier[b.access_risk_tier] ||
        tier[a.risk_tier] - tier[b.risk_tier] ||
        a.corp_name.localeCompare(b.corp_name) ||
        a.corp_id - b.corp_id ||
        a.offer_id - b.offer_id
    )[0]!;
    // Without its rank, so the rank lands last, where offer-list rankRows puts it.
    const { rank: _rank, ...head } = named;
    return { ...withStoreOptions(head, stores.map(storeOption)), rank: index + 1 };
  });
}

test("a faction list groups its corporations' identical offers, and with duplicate stores is their lists merged: cached and live", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedFactionCatalog(db);
  recomputeAndPersist(db);

  const members: Array<[number, number[]]> = [
    [500001, [1000035, 1000180]],
    [500006, [1000125, 1000137]]
  ];
  for (const [faction, corpIds] of members) {
    for (const sortBy of ["iskPerLp", "lp", "volume", "roi"] as const) {
      for (const basis of bases) {
        for (const bpc of ["none", "all"] as const) {
          // runs=1 computes live with the default economics (assertSameListing).
          for (const path of [{}, { runs: 1 }]) {
            const query: OfferQuery = { ...requestDefaults, sortBy, basis, bpc, ...path };
            const label = `faction ${faction} ${sortBy}/${basis}/${bpc}/${"runs" in path ? "live" : "cached"}`;
            const merged = corpIds
              .flatMap((corp) => listOfferCalcs(db, { ...query, corp }))
              .sort((a, b) => compareOfferRows(a, b, sortBy, basis, 30_000))
              .map((row, index) => ({ ...row, rank: index + 1 }));
            assert.ok(merged.length > 0, label);
            const everyStore = listOfferCalcs(db, { ...query, faction, showDuplicateStores: true });
            assert.equal(summaries(everyStore, basis), summaries(merged, basis), `${label} showDuplicateStores`);
            const grouped = listOfferCalcs(db, { ...query, faction });
            assert.ok(grouped.length < merged.length, `${label}: a group with two stores`);
            assert.equal(summaries(grouped, basis), summaries(groupedByEconomics(merged), basis), `${label} grouped`);
          }
        }
      }
    }
    assertSameListing(db, { ...requestDefaults, faction }, `faction ${faction} cached and live`);
    assertSameListing(db, { ...requestDefaults, faction, showDuplicateStores: true }, `faction ${faction} every store, cached and live`);

    // A page of n groups ends on a complete group: the cached path keeps merging the stores that
    // tie with the candidate that filled the page, so each page is the head of the full list.
    for (const path of [{}, { runs: 1 }]) {
      const full = listOfferCalcs(db, { ...requestDefaults, ...path, faction });
      for (let n = 1; n <= full.length; n += 1) {
        const page = listOfferCalcs(db, { ...requestDefaults, ...path, faction, n });
        assert.equal(summaries(page, "best"), summaries(full.slice(0, n), "best"), `faction ${faction} n=${n} ${"runs" in path ? "live" : "cached"}`);
      }
    }
  }

  const names = (query: OfferQuery) => listOfferCalcs(db, { ...requestDefaults, ...query }).map((row) => `${row.corp_name}: ${row.offer_name}`);
  // The guardrail relaxation, as for a corporation: the militia's offers (no Security agents) and
  // its FW offer show in Caldari State, and both special stores in CONCORD Assembly, while the
  // unscoped list hides all of them.
  const caldari = names({ faction: 500001 });
  assert.ok(caldari.includes("State Protectorate: Shaqil's Modified Gyrostabilizer"), caldari.join("\n"));
  assert.ok(caldari.includes("State Protectorate: Cybernetic Subprocessor - Basic"), caldari.join("\n"));
  assert.ok(caldari.some((name) => name.startsWith("Caldari Navy: ")));
  assert.ok(caldari.every((name) => /^(Caldari Navy|State Protectorate): /.test(name)), caldari.join("\n"));

  // A group holds only the faction's stores. Federation Navy (Gallente Federation) sells the chip
  // and the crystals with the same economics, and the unscoped list groups it with them.
  const stores = (query: OfferQuery) =>
    listOfferCalcs(db, { ...requestDefaults, ...query })
      .filter((row) => /^(Social Adaptation Chip|Mid-grade Crystal|Eifyr)/.test(row.offer_name))
      .map((row) => `${row.offer_name}: ${row.store_count} ${(row.store_options ?? []).map((store) => store.corp_name).join(", ")}`);
  assert.deepEqual(stores({ faction: 500001, sortBy: "lp" }), [
    "Social Adaptation Chip - Basic: 2 Caldari Navy, State Protectorate",
    "Mid-grade Crystal Alpha: 1 Caldari Navy",
    "Mid-grade Crystal Beta: 1 Caldari Navy"
  ]);
  assert.deepEqual(stores({ faction: 500004, sortBy: "lp" }), [
    "Social Adaptation Chip - Basic: 1 Federation Navy",
    "Mid-grade Crystal Alpha: 1 Federation Navy",
    "Mid-grade Crystal Beta: 1 Federation Navy"
  ]);
  assert.deepEqual(stores({ hideNoSecurity: false, sortBy: "lp" }), [
    "Social Adaptation Chip - Basic: 3 Caldari Navy, Federation Navy, State Protectorate",
    "Mid-grade Crystal Alpha: 2 Caldari Navy, Federation Navy",
    "Mid-grade Crystal Beta: 2 Caldari Navy, Federation Navy"
  ]);
  assert.deepEqual(stores({ faction: 500006 }), ["Eifyr and Co. 'Rogue' Evasive Maneuvering EM-702: 2 CONCORD, DED"]);
  // Show duplicate stores lists each store's row, as before grouping existed.
  const concord = names({ faction: 500006, showDuplicateStores: true });
  assert.deepEqual(
    concord.filter((name) => name.includes("Eifyr")),
    ["CONCORD: Eifyr and Co. 'Rogue' Evasive Maneuvering EM-702", "DED: Eifyr and Co. 'Rogue' Evasive Maneuvering EM-702"],
    "two stores with one economics keep a row each"
  );
  const unscoped = names({});
  assert.ok(!unscoped.some((name) => /^(State Protectorate|CONCORD|DED): /.test(name)), unscoped.join("\n"));
  // A faction without listed corporations, and ids no corporation has, list nothing.
  for (const faction of [500004 + 1, 0, -3]) assert.deepEqual(names({ faction }), [], String(faction));
  // A faction counts only listed corporations: without its LP store, Caldari Navy drops out.
  db.prepare("UPDATE corporations SET has_lp_store=0 WHERE corp_id=1000035").run();
  assert.ok(names({ faction: 500001 }).every((name) => name.startsWith("State Protectorate: ")));
  db.prepare("UPDATE corporations SET has_lp_store=1 WHERE corp_id=1000035").run();

  // canonicalOfferQuery's owner rules list the same rows: corp wins over faction, faction over a
  // name search, and the discovery toggles do not change an owner-scoped list. A faction list
  // keeps showDuplicateStores, which changes its rows; a corp list drops it, which does not.
  const cases: Array<[string, OfferQuery]> = [
    ["corp with a faction", { corp: 1000035, faction: 500004 }],
    ["corp with duplicate stores", { corp: 1000137, showDuplicateStores: true }],
    ["faction with a name search and duplicate stores", { faction: 500006, corpSearch: "Federation", showDuplicateStores: true }],
    ["faction with duplicate stores", { faction: 500001, showDuplicateStores: true }],
    ["faction scope with discovery toggles", { faction: 500001, hideNoSecurity: true, includeFW: false, includeSpecial: false }]
  ];
  for (const [label, query] of cases) {
    const canonical = canonicalOfferQuery({ ...requestDefaults, ...query });
    const listed = fullListing(db, { ...requestDefaults, ...query });
    assert.equal(fullListing(db, canonical), listed, label);
    assert.notEqual(listed, "[]", label);
  }
  for (const faction of [500001, 500006]) {
    assert.notEqual(
      fullListing(db, { ...requestDefaults, faction, showDuplicateStores: true }),
      fullListing(db, { ...requestDefaults, faction }),
      `faction ${faction}: showDuplicateStores changes the list`
    );
  }

  db.close();
});

/**
 * Real rows of a production copy (2026-12-04): offer 4352, Gallente Drone Specialization for
 * 3,000 LP, in the six of its eight stores that the default list includes, of three factions (the
 * SDE puts both Syndicate corporations in Caldari State), and Federal Intelligence Office's Cybernetic Subprocessor - Basic (offer 3414), which
 * costs more LP and earns less per LP, so the iskPerLp and lp sorts order the two rows oppositely.
 * Federation Navy has the lowest offer id of the six stores and Syndicate Space Police the lower of
 * the two Caldari State ones, so a list that named the first store it reached named those two.
 * The prices are the top two levels of each saved book side.
 */
function seedSixStoreSkill(db: Db): void {
  db.prepare("INSERT INTO factions(faction_id, name) VALUES (500001, 'Caldari State'), (500004, 'Gallente Federation'), (500020, 'Serpentis')").run();
  const insertCorp = db.prepare(`
    INSERT INTO corporations(
      corp_id, name, faction_id, hq_station_id, hq_station_name, hq_system_id, hq_system_name, hq_security_status,
      risk_tier, access_risk_tier, lp_source_tier, has_lp_store, has_earnable_lp_source, has_l4_l5_security_agent, has_level5_agent
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'STANDARD', 1, 1, 1, ?)
  `);
  insertCorp.run(1000120, "Federation Navy", 500004, 60011734, "Algogille XIII - Federation Navy Testing Facilities", 30004972, "Algogille", 0.925366, "HIGHSEC", "HIGHSEC", 1);
  insertCorp.run(1000121, "Federal Intelligence Office", 500004, 60011914, "Renyn IX - Moon 4 - Federal Intelligence Office Logistic Support", 30004970, "Renyn", 0.898199, "HIGHSEC", "HIGHSEC", 1);
  insertCorp.run(1000122, "Federation Customs", 500004, 60012004, "Luminaire VII - Moon 1 - Federation Customs Testing Facilities", 30004967, "Luminaire", 0.949, "HIGHSEC", "HIGHSEC", 1);
  insertCorp.run(1000135, "Serpentis Corporation", 500020, 60012859, "Serpentis Prime VIII - Moon 2 - Serpentis Corporation Chemical Refinery", 30004623, "Serpentis Prime", -0.124803, "NULLSEC", "NULLSEC", 0);
  insertCorp.run(1000146, "Syndicate Space Police", 500001, 60013405, "Poitot VI - Moon 17 - Syndicate Space Police Assembly Plant", 30003271, "Poitot", -0.019552, "NULLSEC", "NULLSEC", 0);
  insertCorp.run(1000147, "State Syndicate", 500001, 60013465, "Poitot V - Moon 14 - State Syndicate Bureau", 30003271, "Poitot", -0.019552, "NULLSEC", "NULLSEC", 0);

  const insertType = db.prepare("INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES (?, ?, ?, ?, ?)");
  insertType.run(12_486, "Gallente Drone Specialization", 16, "Skill", 0.01);
  insertType.run(9_943, "Cybernetic Subprocessor - Basic", 20, "Implant", 1);
  const insertPrice = db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `);
  insertPrice.run(12_486, 1_701_000, 1_321_000, 38, 14, 0.002328288707799767, "2026-12-04T15:07:06.998Z");
  insertPrice.run(9_943, 7_984_000, 7_616_000, 40, 26, 0.011363636363636364, "2026-12-04T15:15:01.731Z");
  const insertBook = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertBook.run(12_486, "buy", 0, 7_479_824_009, 1_321_000, 9, 1_044_752_365_771, 30000144, 0);
  insertBook.run(12_486, "buy", 1, 7_484_489_093, 1_320_000, 1, 1_044_752_365_771, 30000144, 0);
  insertBook.run(12_486, "sell", 0, 7_484_212_880, 1_701_000, 2, 60003760, 30000142, 1);
  insertBook.run(12_486, "sell", 1, 7_485_076_073, 1_702_000, 1, 60003760, 30000142, 1);
  insertBook.run(9_943, "buy", 0, 7_485_027_110, 7_616_000, 40, 1_044_752_365_771, 30000144, 0);
  insertBook.run(9_943, "buy", 1, 7_484_206_881, 7_615_000, 4, 1_042_508_032_148, 30000144, 0);
  insertBook.run(9_943, "sell", 0, 7_485_070_862, 7_984_000, 10, 60003760, 30000142, 1);
  insertBook.run(9_943, "sell", 1, 7_485_070_863, 7_984_000, 10, 60003760, 30000142, 1);
  const insertHistory = db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (?, ?, ?, ?, 28, '2026-12-04T11:20:00.013Z')
  `);
  insertHistory.run(12_486, 100.10714285714286, 2_224_712.125, 2_858_629.63);
  insertHistory.run(9_943, 209.46428571428572, 8_187_000, 9_989_000);

  const insertOffer = db.prepare(
    "INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (?, ?, ?, ?, ?, '2026-12-04T12:09:00Z', '{}')"
  );
  const insertProduct = db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, ?, 1)");
  for (const corpId of [1000120, 1000121, 1000122, 1000135, 1000146, 1000147]) {
    const offerId = corpId * 1_000_000 + 4352;
    insertOffer.run(offerId, 4352, corpId, 3_000, 0);
    insertProduct.run(offerId, 12_486);
  }
  insertOffer.run(1000121003414, 3414, 1000121, 5_250, 5_250_000);
  insertProduct.run(1000121003414, 9_943);
}

test("a grouped row names the store first in its store list, under every sort, and a faction list one of its stores", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedSixStoreSkill(db);
  recomputeAndPersist(db);

  const skill = <T extends { offer_name: string }>(rows: T[]): T[] => rows.filter((row) => row.offer_name === "Gallente Drone Specialization");
  const cases: Array<[OfferQuery, { offerId: number; corp: string; station: string; stores: string[] }]> = [
    [
      {},
      {
        offerId: 1000121004352,
        corp: "Federal Intelligence Office",
        station: "Renyn IX - Moon 4 - Federal Intelligence Office Logistic Support",
        stores: ["Federal Intelligence Office", "Federation Customs", "Federation Navy", "Serpentis Corporation", "State Syndicate", "Syndicate Space Police"]
      }
    ],
    [
      { faction: 500001 },
      { offerId: 1000147004352, corp: "State Syndicate", station: "Poitot V - Moon 14 - State Syndicate Bureau", stores: ["State Syndicate", "Syndicate Space Police"] }
    ],
    [
      { faction: 500004 },
      {
        offerId: 1000121004352,
        corp: "Federal Intelligence Office",
        station: "Renyn IX - Moon 4 - Federal Intelligence Office Logistic Support",
        stores: ["Federal Intelligence Office", "Federation Customs", "Federation Navy"]
      }
    ]
  ];
  for (const [owner, expected] of cases) {
    const orders: string[][] = [];
    for (const sortBy of ["iskPerLp", "lp"] as const) {
      for (const path of [{}, { runs: 1 }]) {
        const label = `${JSON.stringify(owner)} ${sortBy} ${"runs" in path ? "live" : "cached"}`;
        const rows = listOfferCalcs(db, { ...requestDefaults, ...owner, ...path, sortBy });
        const [row, ...others] = skill(rows);
        assert.ok(row, label);
        assert.equal(others.length, 0, label);
        assert.equal(row.offer_id, expected.offerId, label);
        assert.equal(row.corp_name, expected.corp, label);
        assert.equal(row.corp_station, expected.station, label);
        assert.deepEqual(row.store_options?.map((store) => store.corp_name), expected.stores, label);
        // The drawer's store block and the corporation cell's store list name the same store first.
        const summary = summarizeOfferCalc(row);
        assert.equal(summary.detail_summary.store.corpName, expected.corp, label);
        assert.equal(summary.detail_summary.store.station, expected.station, label);
        assert.equal(summary.detail_summary.store.storeNames, expected.stores.join(", "), label);
        orders.push(rows.map((listed) => listed.offer_name));
      }
    }
    if (owner.faction !== 500001) {
      // The two sorts order the rows differently, so the named store did not follow from the order.
      assert.notDeepEqual(orders[0], orders[2], JSON.stringify(owner));
    }
  }

  // The materialized default bodies (the page's first request) and the CSV name the same store.
  for (const sortBy of ["iskPerLp", "lp"] as const) {
    const key = responseCacheKey("/api/offers/top", sortBy === "iskPerLp" ? {} : { sortBy });
    const body = readMaterializedResponse(db, key);
    assert.ok(body, key);
    const rows = (JSON.parse(body.body.toString("utf8")) as { rows: OfferSummary[] }).rows;
    const [row] = skill(rows);
    assert.ok(row, key);
    assert.equal(row.offer_id, 1000121004352, key);
    assert.equal(row.corp_name, "Federal Intelligence Office", key);
    assert.equal(row.detail_summary.store.corpName, "Federal Intelligence Office", key);
    assert.equal(row.store_options?.[0]?.corp_name, "Federal Intelligence Office", key);
  }
  const csv = readMaterializedResponse(db, responseCacheKey("/api/offers/top.csv", { n: 100 }));
  assert.ok(csv);
  assert.match(csv.body.toString("utf8"), /\n\d+,1000121004352,Federal Intelligence Office,6,HIGHSEC,HIGHSEC,Gallente Drone Specialization,/);

  db.close();
});

/**
 * Real rows of a production copy (2026-12-04) whose stores differ in risk. Cybernetic Subprocessor -
 * Basic (offer 3414, 5,250 LP) from the three Servant Sisters of EVE stores, which all have their HQ
 * in nullsec X-7OMU; Sisters of EVE also has highsec stations (access tier HIGHSEC), Food Relief
 * and The Sanctuary do not. Cybernetic Subprocessor - Standard (offer 3416, 12,000 LP) from two
 * Minmatar Republic stores with highsec access: Brutor Tribe's HQ is in highsec Rens, Boundless
 * Creation's in lowsec Hagilur. By name alone, Food Relief and Boundless Creation come first. The
 * 3414 row earns more per LP and the 3416 row costs more LP, so the iskPerLp and lp sorts order
 * them oppositely. The prices are the top two levels of each saved book side.
 */
function seedRiskTierStores(db: Db): void {
  db.prepare("INSERT INTO factions(faction_id, name) VALUES (500002, 'Minmatar Republic'), (500016, 'Servant Sisters of EVE')").run();
  const insertCorp = db.prepare(`
    INSERT INTO corporations(
      corp_id, name, faction_id, hq_station_id, hq_station_name, hq_system_id, hq_system_name, hq_security_status,
      risk_tier, access_risk_tier, lp_source_tier, has_lp_store, has_earnable_lp_source, has_l4_l5_security_agent, has_level5_agent
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'STANDARD', 1, 1, 1, ?)
  `);
  insertCorp.run(1000130, "Sisters of EVE", 500016, 60012595, "X-7OMU IV - Moon 3 - Sisters of EVE Academy", 30001978, "X-7OMU", -0.141435, "NULLSEC", "HIGHSEC", 0);
  insertCorp.run(1000139, "Food Relief", 500016, 60013075, "X-7OMU IV - Moon 16 - Food Relief Plantation", 30001978, "X-7OMU", -0.141435, "NULLSEC", "NULLSEC", 0);
  insertCorp.run(1000159, "The Sanctuary", 500016, 60014056, "X-7OMU II - Moon 7 - The Sanctuary School", 30001978, "X-7OMU", -0.141435, "NULLSEC", "NULLSEC", 0);
  insertCorp.run(1000049, "Brutor Tribe", 500002, 60004588, "Rens VI - Moon 8 - Brutor Tribe Treasury", 30002510, "Rens", 0.894582, "HIGHSEC", "HIGHSEC", 1);
  insertCorp.run(1000057, "Boundless Creation", 500002, 60005683, "Hagilur IV - Moon 3 - Boundless Creation Factory", 30002050, "Hagilur", 0.362024, "LOWSEC", "HIGHSEC", 0);

  const insertType = db.prepare("INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES (?, ?, ?, ?, ?)");
  insertType.run(9_943, "Cybernetic Subprocessor - Basic", 20, "Implant", 1);
  insertType.run(10_221, "Cybernetic Subprocessor - Standard", 20, "Implant", 1);
  const insertPrice = db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
  `);
  insertPrice.run(9_943, 7_984_000, 7_616_000, 40, 26, 0.011363636363636364, "2026-12-04T15:15:01.731Z");
  insertPrice.run(10_221, 18_110_000, 17_200_000, 29, 18, 0.0331325301204819, "2026-12-04T15:15:01.714Z");
  const insertBook = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  insertBook.run(9_943, "buy", 0, 7_485_027_110, 7_616_000, 40, 1_044_752_365_771, 30000144, 0);
  insertBook.run(9_943, "buy", 1, 7_484_206_881, 7_615_000, 4, 1_042_508_032_148, 30000144, 0);
  insertBook.run(9_943, "sell", 0, 7_485_070_862, 7_984_000, 10, 60003760, 30000142, 1);
  insertBook.run(9_943, "sell", 1, 7_485_070_863, 7_984_000, 10, 60003760, 30000142, 1);
  insertBook.run(10_221, "buy", 0, 7_483_853_114, 17_200_000, 9, 1_044_752_365_771, 30000144, 0);
  insertBook.run(10_221, "buy", 1, 7_483_113_186, 17_160_000, 14, 1_044_752_365_771, 30000144, 0);
  insertBook.run(10_221, "sell", 0, 7_483_823_653, 18_110_000, 11, 60003760, 30000142, 1);
  insertBook.run(10_221, "sell", 1, 7_485_037_134, 18_110_000, 2, 60003760, 30000142, 1);
  const insertHistory = db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (?, ?, ?, ?, 28, '2026-12-04T11:20:00.013Z')
  `);
  insertHistory.run(9_943, 209.46428571428572, 8_187_000, 9_989_000);
  insertHistory.run(10_221, 231.32142857142858, 18_420_000, 18_960_000);

  const insertOffer = db.prepare(
    "INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (?, ?, ?, ?, ?, '2026-12-04T11:10:00.003Z', '{}')"
  );
  const insertProduct = db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, ?, 1)");
  for (const corpId of [1000130, 1000139, 1000159]) {
    insertOffer.run(corpId * 1_000_000 + 3414, 3414, corpId, 5_250, 5_250_000);
    insertProduct.run(corpId * 1_000_000 + 3414, 9_943);
  }
  for (const corpId of [1000049, 1000057]) {
    insertOffer.run(corpId * 1_000_000 + 3416, 3416, corpId, 12_000, 12_000_000);
    insertProduct.run(corpId * 1_000_000 + 3416, 10_221);
  }
}

test("a grouped row names its least risky store (access tier, then HQ tier, then name) on every path, sort and faction list", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedRiskTierStores(db);
  recomputeAndPersist(db);

  type Named = { offerId: number; corp: string; station: string; stores: string[] };
  const sisters: Named = {
    offerId: 1000130003414,
    corp: "Sisters of EVE",
    station: "X-7OMU IV - Moon 3 - Sisters of EVE Academy",
    stores: ["Sisters of EVE", "Food Relief", "The Sanctuary"]
  };
  const brutor: Named = { offerId: 1000049003416, corp: "Brutor Tribe", station: "Rens VI - Moon 8 - Brutor Tribe Treasury", stores: ["Brutor Tribe", "Boundless Creation"] };
  const cases: Array<[OfferQuery, Record<string, Named>]> = [
    [{}, { "Cybernetic Subprocessor - Basic": sisters, "Cybernetic Subprocessor - Standard": brutor }],
    [{ faction: 500016 }, { "Cybernetic Subprocessor - Basic": sisters }],
    [{ faction: 500002 }, { "Cybernetic Subprocessor - Standard": brutor }]
  ];
  for (const [owner, expected] of cases) {
    const orders: string[][] = [];
    for (const sortBy of ["iskPerLp", "lp"] as const) {
      for (const path of [{}, { runs: 1 }]) {
        const label = `${JSON.stringify(owner)} ${sortBy} ${"runs" in path ? "live" : "cached"}`;
        const rows = listOfferCalcs(db, { ...requestDefaults, ...owner, ...path, sortBy });
        assert.deepEqual(rows.map((row) => row.offer_name).sort(), Object.keys(expected).sort(), label);
        for (const row of rows) {
          const want = expected[row.offer_name]!;
          assert.equal(row.offer_id, want.offerId, label);
          assert.equal(row.corp_name, want.corp, label);
          assert.equal(row.corp_station, want.station, label);
          assert.equal(row.access_risk_tier, "HIGHSEC", label);
          assert.deepEqual(row.store_options?.map((store) => store.corp_name), want.stores, label);
          const summary = summarizeOfferCalc(row);
          assert.equal(summary.detail_summary.store.corpName, want.corp, label);
          assert.equal(summary.detail_summary.store.station, want.station, label);
          assert.equal(summary.detail_summary.store.storeNames, want.stores.join(", "), label);
        }
        orders.push(rows.map((row) => row.offer_name));
      }
    }
    if (Object.keys(expected).length > 1) assert.notDeepEqual(orders[0], orders[2], `${JSON.stringify(owner)}: the two sorts order the rows differently`);
  }

  // The materialized default bodies and the CSV name the same stores.
  for (const sortBy of ["iskPerLp", "lp"] as const) {
    const key = responseCacheKey("/api/offers/top", sortBy === "iskPerLp" ? {} : { sortBy });
    const body = readMaterializedResponse(db, key);
    assert.ok(body, key);
    const rows = (JSON.parse(body.body.toString("utf8")) as { rows: OfferSummary[] }).rows;
    assert.equal(rows.length, 2, key);
    for (const row of rows) {
      const want = row.offer_name === "Cybernetic Subprocessor - Basic" ? sisters : brutor;
      assert.equal(row.offer_id, want.offerId, key);
      assert.equal(row.corp_name, want.corp, key);
      assert.equal(row.detail_summary.store.corpName, want.corp, key);
      assert.equal(row.detail_summary.store.station, want.station, key);
      assert.deepEqual(row.store_options?.map((store) => store.corp_name), want.stores, key);
    }
  }
  const csv = readMaterializedResponse(db, responseCacheKey("/api/offers/top.csv", { n: 100 }));
  assert.ok(csv);
  const csvText = csv.body.toString("utf8");
  assert.match(csvText, /\n\d+,1000130003414,Sisters of EVE,3,NULLSEC,HIGHSEC,Cybernetic Subprocessor - Basic,/);
  assert.match(csvText, /\n\d+,1000049003416,Brutor Tribe,2,HIGHSEC,HIGHSEC,Cybernetic Subprocessor - Standard,/);

  db.close();
});

test("a materialized row carries the amounts of its profit sum, and one with no stored summary carries none", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedSixStoreSkill(db);
  recomputeAndPersist(db);
  const key = responseCacheKey("/api/offers/top", {});
  const served = (): OfferSummary[] => {
    const body = readMaterializedResponse(db, key);
    assert.ok(body, key);
    return (JSON.parse(body.body.toString("utf8")) as { rows: OfferSummary[] }).rows;
  };

  // The page's first request: every row has the fee amounts, and they add up to its net profits.
  const stored = served();
  assert.ok(stored.length > 0);
  for (const row of stored) {
    assert.equal(typeof row.sale_fees_instant, "number", row.offer_name);
    assert.equal(row.patient_adjustment, 0, row.offer_name);
    if (row.net_profit_instant === null || row.input_cost === null || row.build_cost === null) continue;
    const costs = row.isk_cost + row.input_cost + row.build_cost + row.job_cost;
    assert.ok(Math.abs(row.product_value_instant - (row.sale_fees_instant ?? NaN) - costs - row.net_profit_instant) < 0.01, row.offer_name);
    if (row.net_profit_patient !== null) {
      assert.ok(Math.abs((row.product_value_patient ?? NaN) - (row.sale_fees_patient ?? NaN) - costs - row.net_profit_patient) < 0.01, row.offer_name);
    }
  }

  // A calc row with no stored summary is rebuilt from its columns, which do not hold the
  // amounts. It says so with null, and the page then prints no profit sum for it: a 0 here
  // would print a sum of zeros and unknowns under real ISK/LP figures.
  db.prepare("UPDATE calc SET api_summary_json=NULL").run();
  materializeCanonicalResponses(db);
  const rebuilt = served();
  assert.equal(rebuilt.length, stored.length);
  for (const row of rebuilt) {
    assert.equal(row.sale_fees_instant, null, row.offer_name);
    assert.equal(row.sale_fees_patient, null, row.offer_name);
    assert.equal(row.net_profit_instant, null, row.offer_name);
  }
  db.close();
});
