import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { listOfferCalcs, recomputeAndPersist, SELL_VARIANT_OFFSET, summarizeOfferCalc } from "../src/calc/ratio.js";
import { canonicalOfferQuery } from "../src/api/query.js";
import type { Basis, OfferQuery, SortBy } from "../src/calc/offer-types.js";
import { offerMatchesSearch, searchTokens } from "../src/calc/offer-search.js";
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
        for (const lpPerHour of [undefined, 45_000]) {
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
  // Without an LP/hour rate the ISK/hour sort still follows the basis ratio, (sell) row last.
  const byHour = listing(db, { sortBy: "iskPerHour", bpc: "sell", hideVanity: false });
  assert.match(byHour.at(-1) ?? "", /\(sell\)/);
  assert.deepEqual(
    byHour.slice(0, -1),
    listing(db, { sortBy: "iskPerLp", bpc: "sell", hideVanity: false }).filter((name) => !name.includes("(sell)"))
  );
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
