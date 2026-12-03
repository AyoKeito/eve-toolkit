import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { effectiveRuns, MAX_RUNS } from "../src/calc/budget.js";
import { walkCost, walkOrders } from "../src/calc/depth.js";
import { suspicious } from "../src/calc/flags.js";
import { calculateOffer, listOfferCalcs, recomputeAndPersist, SELL_VARIANT_OFFSET, summarizeOfferCalc } from "../src/calc/ratio.js";
import { insertBlueprintRecipe } from "./blueprint-recipe-fixture.js";

// Fixture rows follow the live tables: offer_id = corp_id * 1e6 + ESI offer id, books ranked
// from 0, prices rows with NULL sell_min and zero sell orders for types nobody sells.

type Db = Database.Database;

const corpId = 1_000_180;

function seedCorp(db: Db): void {
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier) VALUES (?, 'Federal Defense Union', 'HIGHSEC')").run(corpId);
}

function seedType(db: Db, typeId: number, name: string): void {
  db.prepare("INSERT INTO types(type_id, name, packaged_volume) VALUES (?, ?, 1)").run(typeId, name);
}

/** A liquid Jita market: both books deep, 28 days of history. */
function seedDeepMarket(db: Db, typeId: number, sell: number, buy: number): void {
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (?, ?, ?, 40, 40, 0.1, 1)
  `).run(typeId, sell, buy);
  const book = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (?, ?, 0, ?, ?, 100000, 60003760, 30000142, 1)
  `);
  book.run(typeId, "sell", typeId * 10 + 1, sell);
  book.run(typeId, "buy", typeId * 10 + 2, buy);
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (?, 5000, ?, ?, 28, 'now')
  `).run(typeId, sell, sell);
}

/** Sell book from (price, qty) levels, cheapest first, plus the matching prices row. */
function seedSellBook(db: Db, typeId: number, levels: Array<[number, number]>): void {
  const total = levels.reduce((sum, [, qty]) => sum + qty, 0);
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (?, ?, NULL, ?, 0, ?, 1)
  `).run(typeId, levels[0]![0], levels.length, levels[0]![1] / total);
  const insert = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (?, 'sell', ?, ?, ?, ?, 60003760, 30000142, 1)
  `);
  levels.forEach(([price, qty], rank) => insert.run(typeId, rank, typeId * 100 + rank, price, qty));
}

function seedOffer(db: Db, esiOfferId: number, lpCost: number, iskCost: number, productTypeId: number, required: Array<[number, number]> = []): number {
  const offerId = corpId * 1_000_000 + esiOfferId;
  db.prepare("INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (?, ?, ?, ?, ?, 'now', '{}')").run(
    offerId,
    esiOfferId,
    corpId,
    lpCost,
    iskCost
  );
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, ?, 1)").run(offerId, productTypeId);
  for (const [typeId, quantity] of required) {
    db.prepare("INSERT INTO offer_required_items(offer_id, type_id, quantity) VALUES (?, ?, ?)").run(offerId, typeId, quantity);
  }
  return offerId;
}

const allRows = { hideVanity: false, hideNoSecurity: false, includeSpecial: true, includeFW: true } as const;

// The FW-militia pattern from the live data: a Navy hull offer that needs a State Military
// Stockpile Supply Package, which has buy orders (75.15M) but not one sell order.
function seedUnpricedInputOffer(db: Db): number {
  seedCorp(db);
  seedType(db, 72_811, "Federation Navy Comet");
  seedType(db, 93_610, "State Military Stockpile Supply Package");
  seedDeepMarket(db, 72_811, 60_000_000, 55_000_000);
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (93610, NULL, 75150000, 0, 5, NULL, 0)
  `).run();
  db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (93610, 'buy', 0, 7481000001, 75150000, 3, 60003760, 30000142, 1)
  `).run();
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (93610, 1.10714285714286, 100000000, 100885714.29, 3, 'now')
  `).run();
  return seedOffer(db, 3001, 10_000, 1_000_000, 72_811, [[93_610, 1]]);
}

test("a required input with no sell orders leaves the row's cost unknown and flags it UNPRICED_INPUT", () => {
  const db = new Database(":memory:");
  migrate(db);
  const offerId = seedUnpricedInputOffer(db);

  const row = calculateOffer(db, offerId, allRows);
  assert.ok(row);
  assert.equal(row.input_lines[0]?.walk.filled_qty, 0);
  // Not 0 ISK: the package cannot be bought, so nothing built on its cost is known.
  assert.equal(row.input_cost, null);
  assert.equal(row.capital_required, null);
  assert.equal(row.net_profit_instant, null);
  assert.equal(row.net_profit_patient, null);
  assert.equal(row.isk_per_lp, null);
  assert.equal(row.isk_per_lp_instant, null);
  assert.equal(row.isk_per_lp_patient, null);
  assert.equal(row.roi_instant, null);
  assert.equal(row.roi_patient, null);
  // The output still has a value; only the cost side is unknown.
  assert.equal(row.product_value_instant, 55_000_000);

  const unpriced = row.flags.find((flag) => flag.code === "UNPRICED_INPUT");
  assert.ok(unpriced, "UNPRICED_INPUT flag missing");
  assert.equal(unpriced.severity, "strong");
  assert.match(unpriced.message, /required input State Military Stockpile Supply Package/);
  // The empty walk is not reported a second time as a depth shortfall.
  assert.equal(row.flags.some((flag) => flag.code === "INSUFFICIENT_DEPTH"), false);
  assert.equal(suspicious(row.flags), true);

  // The drawer shows the leg and the totals as unknown, not as 0.
  const drawer = summarizeOfferCalc(row).detail_summary;
  assert.deepEqual(drawer.requiredItems.items[0], {
    name: "State Military Stockpile Supply Package",
    quantity: 1,
    totalValue: null,
    avgPrice: null,
    insufficientDepth: false,
    unpriced: true
  });
  assert.equal(drawer.requiredItems.totalCost, null);
  assert.equal(drawer.requiredItems.unpriced, true);
  assert.equal(drawer.buildMaterials.unpriced, undefined);
  assert.equal(drawer.store.capitalRequired, null);

  db.close();
});

// The live Caracal Navy Issue Blueprint offer (1000002019372, CBD Corporation): 100,000 LP and
// 10 Caldari CU-1 Nexus Chips for a one-run copy whose recipe needs 540,000 Tritanium and
// 25 Life Support Backup Units, among others. Here the Backup Unit's sell orders are gone; it
// keeps its buy orders, as the real no-sell-order types do.
function seedUnpricedBuildMaterialOffer(db: Db): number {
  seedCorp(db);
  db.prepare("INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES (17635, 'Caracal Navy Issue Blueprint', 9, 'Blueprint', 0.01)").run();
  seedType(db, 17_634, "Caracal Navy Issue");
  seedType(db, 17_646, "Caldari CU-1 Nexus Chip");
  seedType(db, 34, "Tritanium");
  seedType(db, 57_486, "Life Support Backup Unit");
  insertBlueprintRecipe(db, 17_635, 17_634, [
    { type_id: 34, quantity: 540_000 },
    { type_id: 57_486, quantity: 25 }
  ]);
  seedDeepMarket(db, 17_634, 39_950_000, 37_060_000);
  seedSellBook(db, 17_646, [[2_000_000, 12]]);
  seedSellBook(db, 34, [[3.95, 7_758_344_315]]);
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (57486, NULL, 80270, 0, 19, NULL, 0)
  `).run();
  db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (57486, 'buy', 0, 7480000001, 80270, 384849, 60003760, 30000142, 1)
  `).run();
  db.prepare(
    "INSERT INTO contract_prices(type_id, ask_count, ask_min, ask_median, is_bpc, runs_modal, updated_at) VALUES (17635, 28, 18000000, 22900000, 1, 1, ?)"
  ).run(new Date().toISOString());
  return seedOffer(db, 19_372, 100_000, 0, 17_635, [[17_646, 10]]);
}

test("a build material with no sell orders leaves a manufacture row's cost unknown and flags it UNPRICED_INPUT", () => {
  const db = new Database(":memory:");
  migrate(db);
  const offerId = seedUnpricedBuildMaterialOffer(db);

  const row = calculateOffer(db, offerId, { ...allRows, bpc: "manufacture" });
  assert.ok(row);
  assert.equal(row.offer_name, "Caracal Navy Issue Blueprint (manufacture)");
  assert.deepEqual(
    row.build_lines.map((line) => [line.name, line.quantity, line.walk.filled_qty]),
    [
      ["Tritanium", 540_000, 540_000],
      ["Life Support Backup Unit", 25, 0]
    ]
  );
  // The required chips are priced; only the build side is unknown.
  assert.equal(row.input_cost, 20_000_000);
  assert.equal(row.build_cost, null);
  assert.equal(row.capital_required, null);
  assert.equal(row.net_profit_instant, null);
  assert.equal(row.net_profit_patient, null);
  assert.equal(row.isk_per_lp, null);
  assert.equal(row.roi_patient, null);

  const unpriced = row.flags.find((flag) => flag.code === "UNPRICED_INPUT");
  assert.ok(unpriced, "UNPRICED_INPUT flag missing");
  assert.equal(unpriced.severity, "strong");
  assert.match(unpriced.message, /build material Life Support Backup Unit/);
  assert.doesNotMatch(unpriced.message, /Tritanium|Nexus/);
  assert.equal(suspicious(row.flags), true);

  const drawer = summarizeOfferCalc(row).detail_summary;
  assert.equal(drawer.store.capitalRequired, null);
  assert.equal(drawer.store.buildCost, null);
  assert.equal(drawer.buildMaterials.totalCost, null);
  assert.equal(drawer.buildMaterials.unpriced, true);
  assert.deepEqual(drawer.buildMaterials.items[1], {
    name: "Life Support Backup Unit",
    quantity: 25,
    totalValue: null,
    avgPrice: null,
    insufficientDepth: false,
    unpriced: true
  });
  assert.equal(drawer.buildMaterials.items[0]?.totalValue, 540_000 * 3.95);
  // The required items are priced, so that group keeps its total.
  assert.equal(drawer.requiredItems.totalCost, 20_000_000);
  assert.equal(drawer.requiredItems.unpriced, undefined);

  // The (sell) variant sells the copy and buys no materials, so it stays priced.
  const sell = calculateOffer(db, offerId + SELL_VARIANT_OFFSET, { ...allRows, bpc: "sell" });
  assert.ok(sell);
  assert.equal(sell.build_cost, 0);
  assert.equal(sell.capital_required, 20_000_000);
  assert.equal(sell.flags.some((flag) => flag.code === "UNPRICED_INPUT"), false);

  db.close();
});

test("rows with an unpriced cost leg are hidden by default on the cached and live paths", () => {
  const db = new Database(":memory:");
  migrate(db);
  const offerId = seedUnpricedInputOffer(db);
  recomputeAndPersist(db);

  const persisted = db.prepare("SELECT is_suspicious, input_cost, capital_required, isk_per_lp_patient FROM calc WHERE offer_id=?").get(offerId);
  assert.deepEqual(persisted, { is_suspicious: 1, input_cost: null, capital_required: null, isk_per_lp_patient: null });

  const guarded = { hideNoSecurity: false, hideSuspicious: true };
  assert.deepEqual(listOfferCalcs(db, guarded), []);
  assert.deepEqual(listOfferCalcs(db, { ...guarded, runs: 1 }), []);
  assert.deepEqual(
    listOfferCalcs(db, { ...guarded, hideSuspicious: false }).map((row) => row.offer_id),
    [offerId]
  );

  // An ISK budget cannot be checked against an unknown capital, so the row is left out;
  // an LP budget alone still sizes it.
  assert.equal(calculateOffer(db, offerId, { ...allRows, iskBudget: 1e12 }), null);
  assert.equal(calculateOffer(db, offerId, { ...allRows, lpBudget: 35_000 })?.runs, 3);

  db.close();
});

test("INSUFFICIENT_DEPTH fires for a short patient walk even when the buy-order walk is deep", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedType(db, 27_130, "Zainou 'Gypsy' Signature Analysis SA-705");
  // The live Jita book of 2026-12-03: 5 units listed, 20 units bid.
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (27130, 132000000, 110300000, 3, 8, 0.6, 1)
  `).run();
  const book = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (27130, ?, ?, ?, ?, ?, 60003760, 30000142, 1)
  `);
  for (const [rank, orderId, price, qty] of [
    [0, 7481575782, 110300000, 1],
    [1, 7481539887, 110200000, 1],
    [2, 7480587853, 110100000, 1],
    [3, 7296354591, 108400000, 1],
    [4, 7423915451, 103800000, 2],
    [5, 6755258967, 82290000, 3],
    [6, 7477083528, 123400, 6],
    [7, 7311038892, 123300, 5]
  ] as const) {
    book.run("buy", rank, orderId, price, qty);
  }
  book.run("sell", 0, 7482141236, 132000000, 3);
  book.run("sell", 1, 7423915370, 132900000, 1);
  book.run("sell", 2, 6955359498, 290100000, 1);
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (27130, 0.5, 125000000, 132000000, 12, 'now')
  `).run();
  const offerId = seedOffer(db, 4267, 100_000, 50_000_000, 27_130);

  const row = calculateOffer(db, offerId, { ...allRows, runs: 10 });
  assert.ok(row);
  assert.equal(row.instant_targets[0]?.walk.insufficient_depth, false); // 20 units bid >= 10
  assert.equal(row.sales_targets[0]?.walk.insufficient_depth, true); // 5 units listed < 10
  const depth = row.flags.find((flag) => flag.code === "INSUFFICIENT_DEPTH");
  assert.ok(depth, "INSUFFICIENT_DEPTH flag missing");
  assert.equal(depth.severity, "strong");
  assert.match(depth.message, /output Zainou 'Gypsy' Signature Analysis SA-705 \(sell orders\)/);

  // The 5 unlisted units are priced at the cheapest ask (132M), not at the 290.1M top ask.
  const listed = 3 * 132_000_000 + 132_900_000 + 290_100_000;
  assert.equal(row.product_value_patient, listed + 5 * 132_000_000);

  db.close();
});

test("INSUFFICIENT_DEPTH fires for a short required input, on market and contract-priced rows", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedType(db, 17_888, "Nitrogen Fuel Block");
  // 3 units listed; the offer needs 5.
  seedSellBook(db, 17_888, [
    [15_000, 2],
    [15_500, 1]
  ]);
  seedType(db, 15_681, "Federation Navy Stasis Webifier");
  seedDeepMarket(db, 15_681, 9_000_000, 8_500_000);
  const marketOffer = seedOffer(db, 5001, 4_000, 1_000_000, 15_681, [[17_888, 5]]);

  db.prepare("INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES (57144, 'High-grade Rapture Delta Blueprint', 9, 'Blueprint', 0.01)").run();
  db.prepare(
    "INSERT INTO contract_prices(type_id, ask_count, ask_min, ask_median, is_bpc, runs_modal, updated_at) VALUES (57144, 3, 1700000000, 1780000000, 1, 1, ?)"
  ).run(new Date().toISOString());
  const contractOffer = seedOffer(db, 5002, 1_000_000, 0, 57_144, [[17_888, 5]]);

  const market = calculateOffer(db, marketOffer, allRows);
  assert.ok(market);
  assert.equal(market.instant_targets[0]?.walk.insufficient_depth, false);
  const marketDepth = market.flags.find((flag) => flag.code === "INSUFFICIENT_DEPTH");
  assert.ok(marketDepth, "short required input must raise INSUFFICIENT_DEPTH");
  assert.match(marketDepth.message, /required input Nitrogen Fuel Block/);

  const contract = calculateOffer(db, contractOffer, allRows);
  assert.ok(contract);
  assert.equal(contract.contract_priced, true);
  const contractDepth = contract.flags.find((flag) => flag.code === "INSUFFICIENT_DEPTH");
  assert.ok(contractDepth, "contract-priced outputs keep the depth check on their cost legs");
  assert.match(contractDepth.message, /required input Nitrogen Fuel Block/);
  assert.doesNotMatch(contractDepth.message, /output/);

  db.close();
});

test("walkOrders prices a seller's phantom tail at the cheapest listed ask when asked to", () => {
  const levels = [
    { price: 132, qty: 3 },
    { price: 290, qty: 1 }
  ];
  assert.equal(walkOrders(levels, 6).total_value, 3 * 132 + 290 + 2 * 290);
  const lowest = walkOrders(levels, 6, "lowest");
  assert.equal(lowest.total_value, 3 * 132 + 290 + 2 * 132);
  assert.equal(lowest.avg_price, (3 * 132 + 290) / 4); // real fills only
  assert.equal(lowest.orders.at(-1)?.is_phantom, true);
  assert.equal(lowest.orders.at(-1)?.price, 132);
});

test("an ISK budget buys the largest run count whose depth-walked capital fits it", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedType(db, 17_202, "Imperial Navy Lieutenant Insignia");
  seedSellBook(db, 17_202, [
    [1_000_000, 5],
    [3_000_000, 5],
    [10_000_000, 5]
  ]);
  seedType(db, 3_520, "Imperial Navy Heat Sink");
  seedDeepMarket(db, 3_520, 60_000_000, 50_000_000);
  const offerId = seedOffer(db, 6001, 2_000, 0, 3_520, [[17_202, 1]]);

  // One run costs 1M, so budget / per-run capital says 20 runs. At 20 runs the tag walk
  // reaches the 10M level: 5 + 15 + 50 = 70M, far past the budget. Ten runs cost 5 + 15 = 20M.
  const row = calculateOffer(db, offerId, { ...allRows, iskBudget: 20_000_000 });
  assert.ok(row);
  assert.equal(row.runs, 10);
  assert.equal(row.capital_required, 20_000_000);

  const tighter = calculateOffer(db, offerId, { ...allRows, iskBudget: 19_999_999 });
  assert.equal(tighter?.runs, 9);
  assert.equal(tighter?.capital_required, 17_000_000);

  // The live listing under a budget never returns a row over it.
  for (const budget of [3_000_000, 20_000_000, 100_000_000, 1e9]) {
    for (const listed of listOfferCalcs(db, { ...allRows, iskBudget: budget, hideSuspicious: false })) {
      assert.ok((listed.capital_required ?? Infinity) <= budget, `${budget}: capital ${listed.capital_required}`);
    }
  }

  db.close();
});

test("effectiveRuns searches past the linear guess both ways and caps runs at 10,000", () => {
  // Capital that grows slower than linearly (ME rounding): the guess 5 fits, so search upward.
  const sublinear = (runs: number) => 1000 + 500 * (runs - 1);
  assert.equal(effectiveRuns(1, sublinear, { iskBudget: 5000 }), 9);
  // Faster than linearly (thin book): the guess 50 does not fit, so search downward.
  const superlinear = (runs: number) => 1000 * runs * runs;
  assert.equal(effectiveRuns(1, superlinear, { iskBudget: 50_000 }), 7);
  // Neither budget may push past the query's maximum.
  assert.equal(MAX_RUNS, 10_000);
  assert.equal(effectiveRuns(1, (runs) => runs, { iskBudget: 1e12 }), 10_000);
  assert.equal(effectiveRuns(1, null, { lpBudget: 1e9 }), 10_000);
  assert.equal(effectiveRuns(1, null, { runs: 50_000 }), 10_000);
});

/** Wraps a capital curve to count how often the budget search evaluates it. */
function countingCapital(capital: (runs: number) => number): { capitalForRuns: (runs: number) => number; calls: () => number } {
  let calls = 0;
  return {
    capitalForRuns: (runs) => {
      calls += 1;
      return capital(runs);
    },
    calls: () => calls
  };
}

test("the ISK-budget search finds the same run count as checking every run, in at most 17 capital evaluations", () => {
  const curves: Array<[string, (runs: number) => number]> = [
    ["linear", (runs) => 1_000 * runs],
    ["fixed fee", (runs) => 50_000 + 1_000 * runs],
    ["quadratic", (runs) => 1_000 * runs * runs],
    ["sublinear", (runs) => 1_000 * Math.sqrt(runs)],
    // A 3-level ask book, 5 units at 1M, 5 at 3M, 5 at 10M, then the 10M tail.
    ["thin book", (runs) => {
      const levels: Array<[number, number]> = [[1_000_000, 5], [3_000_000, 5], [10_000_000, Infinity]];
      let left = runs;
      let total = 0;
      for (const [price, qty] of levels) {
        const take = Math.min(left, qty);
        total += take * price;
        left -= take;
      }
      return total;
    }]
  ];
  for (const [name, capital] of curves) {
    for (const budget of [999, 1_000, 1_001, 20_000_000, 19_999_999, 3.3e6, 5e7, 1e9, 1e12]) {
      let expected = 0;
      for (let runs = 1; runs <= MAX_RUNS && capital(runs) <= budget; runs += 1) expected = runs;
      const counted = countingCapital(capital);
      assert.equal(effectiveRuns(1, counted.capitalForRuns, { iskBudget: budget }), expected, `${name} at ${budget}`);
      assert.ok(counted.calls() <= 17, `${name} at ${budget}: ${counted.calls()} capital evaluations`);
    }
  }
  // An exact guess costs capital(1), the guess and the run after it.
  const linear = countingCapital((runs) => 1000 * runs);
  assert.equal(effectiveRuns(1, linear.capitalForRuns, { iskBudget: 1_000_000 }), 1000);
  assert.equal(linear.calls(), 3);
});

test("walkCost adds up exactly what walkOrders does", () => {
  const books: Array<Array<{ price: number; qty: number }>> = [
    [],
    [{ price: 3.95, qty: 7_758_344 }],
    [
      { price: 1_000_000, qty: 5 },
      { price: 3_000_000, qty: 5 },
      { price: 10_000_000, qty: 5 }
    ],
    // Real ask levels of Zainou 'Gypsy' SA-705, and a book with a row the walk skips.
    [
      { price: 132_000_000, qty: 3 },
      { price: 132_900_000, qty: 1 },
      { price: 290_100_000, qty: 1 }
    ],
    [
      { price: 0.1 + 0.2, qty: 3 },
      { price: Number.NaN, qty: 4 },
      { price: 1 / 3, qty: 7 }
    ]
  ];
  for (const levels of books) {
    for (const qty of [0, 1, 2.5, 3, 7, 10, 15, 16, 1_000, 10_000_000, -1, Number.NaN]) {
      const walk = walkOrders(levels, qty);
      assert.deepEqual(walkCost(levels, qty), { total: walk.total_value, filled: walk.filled_qty }, `${JSON.stringify(levels)} x ${qty}`);
    }
  }
});

test("under an ISK budget a manufacture row gets the largest runs whose full capital fits, with ME and the job fee", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  db.prepare("INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES (17635, 'Caracal Navy Issue Blueprint', 9, 'Blueprint', 0.01)").run();
  seedType(db, 17_634, "Caracal Navy Issue");
  seedType(db, 17_646, "Caldari CU-1 Nexus Chip");
  seedType(db, 34, "Tritanium");
  seedType(db, 57_486, "Life Support Backup Unit");
  insertBlueprintRecipe(db, 17_635, 17_634, [
    { type_id: 34, quantity: 540_000 },
    { type_id: 57_486, quantity: 25 }
  ]);
  seedDeepMarket(db, 17_634, 39_950_000, 37_060_000);
  // Thin books, so capital bends upward as runs grow: 12 chips listed, Backup Units over 3 levels.
  seedSellBook(db, 17_646, [
    [2_000_000, 12],
    [2_600_000, 10],
    [4_000_000, 6]
  ]);
  seedSellBook(db, 34, [[3.95, 7_758_344_315]]);
  seedSellBook(db, 57_486, [
    [95_440, 60],
    [97_100, 40],
    [131_000, 25]
  ]);
  for (const [typeId, adjusted] of [[34, 2.96718051886939], [57_486, 10_567.3099154851]] as const) {
    db.prepare("INSERT INTO adjusted_prices(type_id, adjusted_price, average_price, updated_at) VALUES (?, ?, ?, 'now')").run(typeId, adjusted, adjusted);
  }
  const offerId = seedOffer(db, 19_372, 100_000, 0, 17_635, [[17_646, 10]]);

  for (const facility of ["npc", "highsec-t2", "null-t2"]) {
    const query = { ...allRows, bpc: "manufacture" as const, facility };
    let lastRuns = 0;
    // One run costs about 24.6M ISK (20M of chips, 2.1M Tritanium, 2.4M Backup Units, the job fee).
    for (const budget of [25_000_000, 49_000_000, 50_000_000, 80_000_000, 123_456_789, 1e9, 1e12]) {
      const row = calculateOffer(db, offerId, { ...query, iskBudget: budget });
      assert.ok(row, `${facility} at ${budget}`);
      assert.ok(row.job_cost > 0);
      assert.ok((row.capital_required ?? Infinity) <= budget, `${facility} at ${budget}: ${row.runs} runs cost ${row.capital_required}`);
      assert.ok(row.runs >= lastRuns);
      lastRuns = row.runs;
      if (row.runs < MAX_RUNS) {
        // One run more, priced the full way, no longer fits.
        const next = calculateOffer(db, offerId, { ...query, runs: row.runs + 1 });
        assert.ok((next?.capital_required ?? 0) > budget, `${facility} at ${budget}: ${row.runs + 1} runs still fit`);
      }
    }
  }

  db.close();
});

test("an LP budget does not size a 0-LP offer", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedType(db, 34_560, "Gratuity for Warden Connection Harmonic");
  seedType(db, 34_561, "Warden Connection Harmonics");
  seedDeepMarket(db, 34_560, 2_000_000, 1_500_000);
  seedDeepMarket(db, 34_561, 500_000, 450_000);
  const offerId = seedOffer(db, 19_440, 0, 0, 34_560, [[34_561, 1]]);

  // Before: lpBudget / max(lp_cost, 1) turned a 1,000,000 LP budget into 1,000,000 runs.
  assert.equal(calculateOffer(db, offerId, { ...allRows, lpBudget: 1_000_000 })?.runs, 1);
  assert.equal(calculateOffer(db, offerId, { ...allRows, lpBudget: 1_000_000, runs: 3 })?.runs, 3);
  // An ISK budget still limits it: 1M / 0.5M per run.
  assert.equal(calculateOffer(db, offerId, { ...allRows, lpBudget: 1_000_000, iskBudget: 1_000_000 })?.runs, 2);

  db.close();
});
