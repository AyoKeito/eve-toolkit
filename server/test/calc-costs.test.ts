import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { effectiveRuns, MAX_RUNS } from "../src/calc/budget.js";
import { cheapestAsk, listingValue, walkCost, walkOrders } from "../src/calc/depth.js";
import { suspicious } from "../src/calc/flags.js";
import fs from "node:fs";
import path from "node:path";
import { calculateOffer, listOfferCalcs, recomputeAndPersist, SELL_VARIANT_OFFSET, stationNameLookup, summarizeOfferCalc } from "../src/calc/ratio.js";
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

const allRows = { hideVanity: false, hideNoSecurity: false } as const;

test("build minerals prefer Jita stock, then price only the shortfall regionally on both budget and final walks", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedType(db, 100, "Navy Ship Blueprint");
  seedType(db, 101, "Navy Ship");
  seedType(db, 34, "Tritanium");
  seedType(db, 35, "Pyerite");
  seedType(db, 40, "Regular Component");
  db.exec("UPDATE types SET group_id=18, group_name='Mineral' WHERE type_id IN (34, 35)");
  seedDeepMarket(db, 101, 100_000, 95_000);
  db.exec("UPDATE prices_book SET qty=100 WHERE type_id=101 AND side='sell'");
  for (const id of [34, 35, 40]) {
    // The first regional ask is a bargain. At the hub 150 units are available.
    seedSellBook(db, id, [[1, 200], [4, 50], [5, 50], [6, 50]]);
    db.prepare("UPDATE prices_book SET is_jita44=0, location_id=60000001 WHERE type_id=? AND rank=0").run(id);
    db.prepare("UPDATE prices SET sell_min_at_jita_44=0 WHERE type_id=?").run(id);
    db.prepare("INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, days) VALUES (?, 1000000, 4, 28)").run(id);
  }
  insertBlueprintRecipe(db, 100, 101, [{ type_id: 34, quantity: 100 }, { type_id: 35, quantity: 100 }]);
  const ship = seedOffer(db, 1, 1000, 0, 100);
  const single = calculateOffer(db, ship)!;
  assert.equal(single.build_cost, 900);
  assert.deepEqual(single.build_lines[0]?.walk.orders.map((order) => [order.price, order.consumed_qty]), [[4, 50], [5, 50]]);
  assert.deepEqual(single.flags, [], "remote minimum cannot raise OFF_HUB for an entirely local build");
  const two = calculateOffer(db, ship, { runs: 2 })!;
  assert.equal(two.build_cost, 1600);
  assert.deepEqual(two.build_lines[0]?.walk.orders.map((order) => order.price), [4, 5, 6, 1]);
  assert.deepEqual(two.flags.map((flag) => [flag.code, flag.severity]), [["OFF_HUB", "strong"]]);
  assert.equal(calculateOffer(db, ship, { iskBudget: 899 }), null);
  assert.equal(calculateOffer(db, ship, { iskBudget: 1599 })?.runs, 1);
  assert.equal(calculateOffer(db, ship, { iskBudget: 1600 })?.runs, 2);
  // Four runs need another 50 units beyond each saved book. The final off-hub
  // bargain at 1 ISK cannot price a shortfall after paying as much as 6 at Jita.
  const four = calculateOffer(db, ship, { runs: 4 })!;
  assert.ok(four.flags.some((flag) => flag.code === "INSUFFICIENT_DEPTH"));
  assert.equal(four.build_cost, 2_500);
  for (const { walk } of four.build_lines) {
    assert.equal(walk.filled_qty, 350);
    assert.equal(walk.missing_qty, 50);
    assert.equal(walk.orders.at(-1)?.is_phantom, true);
    assert.equal(walk.orders.at(-1)?.price, 6);
  }
  assert.equal(calculateOffer(db, ship, { iskBudget: 2_499 })?.runs, 3);
  assert.equal(calculateOffer(db, ship, { iskBudget: 2_500 })?.runs, 4);

  // Required inputs (even minerals) and non-mineral build components retain regional pricing.
  seedType(db, 102, "Second Blueprint");
  insertBlueprintRecipe(db, 102, 101, [{ type_id: 40, quantity: 100 }]);
  const other = seedOffer(db, 2, 1000, 0, 102, [[34, 100]]);
  const ordinary = calculateOffer(db, other)!;
  assert.equal(ordinary.build_cost, 100);
  assert.equal(ordinary.input_cost, 100);
  assert.equal(ordinary.flags.filter((flag) => flag.code === "OFF_HUB").length, 2);

  recomputeAndPersist(db);
  const query = { bpc: "manufacture", jita44Only: true } as const;
  for (const path of [{}, { runs: 1 }]) {
    const rows = listOfferCalcs(db, { ...query, ...path });
    assert.deepEqual(rows.map((row) => [row.offer_id, row.build_cost]), [[ship, 900]]);
  }
  assert.deepEqual(listOfferCalcs(db, { ...query, runs: 2 }), []);
  assert.equal(listOfferCalcs(db, { bpc: "manufacture", iskBudget: 1600 }).find((row) => row.offer_id === ship)?.runs, 2);
  assert.equal(db.prepare("SELECT sell_min FROM prices WHERE type_id=34").pluck().get(), 1);
  db.close();
});

test("demand warnings on a required input or build material are independent of low output LP/day", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  for (const [type, name] of [[100, "Navy Module"], [101, "Navy Blueprint"], [200, "Scarce component"]] as const) {
    seedType(db, type, name);
  }
  seedDeepMarket(db, 100, 100_000, 95_000);
  db.exec("UPDATE prices_book SET qty=100 WHERE type_id=100 AND side='sell'");
  seedDeepMarket(db, 200, 1_000, 950);
  db.exec("UPDATE history SET avg_daily_volume_28d=10 WHERE type_id=200");
  insertBlueprintRecipe(db, 101, 100, [{ type_id: 200, quantity: 1 }]);
  const plain = seedOffer(db, 1, 10, 0, 100, [[200, 1]]);
  const built = seedOffer(db, 2, 10, 0, 101);
  for (const id of [plain, built]) {
    const row = calculateOffer(db, id)!;
    assert.deepEqual(row.flags.map((flag) => flag.code), ["LOW_VOLUME", "LOW_LP_PER_DAY"]);
    assert.ok(suspicious(row.flags));
  }
  recomputeAndPersist(db);
  assert.deepEqual(db.prepare("SELECT DISTINCT warn_flag_count, is_suspicious FROM calc").all(),
    [{ warn_flag_count: 2, is_suspicious: 1 }]);
  for (const path of [{}, { runs: 1 }]) {
    assert.deepEqual(listOfferCalcs(db, { ...path, bpc: "all", hideSuspicious: true }), []);
  }
  db.close();
});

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

// The drawer's profit block prints these amounts as a sum, so they have to add up to the
// net profit the table ranks by, on each way to sell that has one.
function assertProfitLinesAddUp(row: NonNullable<ReturnType<typeof calculateOffer>>, label: string): void {
  const close = (actual: number, expected: number, what: string) =>
    assert.ok(Math.abs(actual - expected) <= 1e-6 * Math.max(1, Math.abs(expected)), `${label}, ${what}: the lines give ${actual}, the row says ${expected}`);
  assert.equal(typeof row.sale_fees_instant, "number", label);
  assert.equal(typeof row.patient_adjustment, "number", label);
  if (row.input_cost === null || row.build_cost === null) {
    assert.equal(row.net_profit_instant, null, label);
    assert.equal(row.net_profit_patient, null, label);
    return;
  }
  const costs = row.isk_cost + row.input_cost + row.build_cost + row.job_cost;
  if (row.net_profit_instant !== null) {
    close(row.product_value_instant - row.sale_fees_instant - costs, row.net_profit_instant, "sold into buy orders");
  }
  if (row.net_profit_patient !== null) {
    assert.ok(row.product_value_patient !== null && row.sale_fees_patient !== null, label);
    close(row.product_value_patient - row.sale_fees_patient - row.patient_adjustment - costs, row.net_profit_patient, "listed");
  }
}

test("the sale value less the fees, the listing's wait and every cost is the row's net profit, in every mode", () => {
  // A plain offer: a hull for LP, ISK and three priced chips.
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedType(db, 72_811, "Federation Navy Comet");
  seedType(db, 17_646, "Caldari CU-1 Nexus Chip");
  seedDeepMarket(db, 72_811, 60_000_000, 55_000_000);
  seedDeepMarket(db, 17_646, 2_000_000, 1_900_000);
  const offerId = seedOffer(db, 3001, 10_000, 1_000_000, 72_811, [[17_646, 3]]);

  const base = calculateOffer(db, offerId, allRows);
  assert.ok(base);
  assertProfitLinesAddUp(base, "default");
  assert.equal(summarizeOfferCalc(base).detail_summary.buildSaleFeeRate, undefined);
  assert.ok(base.net_profit_instant !== null && base.net_profit_patient !== null);
  // Sales tax on the buy-order sale; sales tax and broker fee on the listing.
  assert.ok(base.sale_fees_instant > 0 && base.sale_fees_instant < 55_000_000 * 0.1);
  assert.ok(base.sale_fees_patient !== null && base.sale_fees_patient > base.sale_fees_instant);
  assert.equal(base.patient_adjustment, 0);
  assert.equal(base.job_cost, 0);

  // Fees off: the listing is sold by contract and pays nothing; the buy-order sale still pays its tax.
  const noFees = calculateOffer(db, offerId, { ...allRows, noMarketFees: true });
  assert.ok(noFees);
  assertProfitLinesAddUp(noFees, "noMarketFees");
  assert.equal(noFees.sale_fees_patient, 0);
  assert.equal(noFees.sale_fees_instant, base.sale_fees_instant);

  // Realistic valuation: the relists and the wait come off the listing as their own amount.
  const realistic = calculateOffer(db, offerId, { ...allRows, realisticPatient: true });
  assert.ok(realistic);
  assertProfitLinesAddUp(realistic, "realisticPatient");
  assert.ok(realistic.patient_adjustment > 0, `realisticPatient took ${realistic.patient_adjustment} off the listing`);
  assert.equal(realistic.sale_fees_patient, base.sale_fees_patient);
  assert.ok(realistic.net_profit_patient !== null && realistic.net_profit_patient < base.net_profit_patient);

  // Several runs scale every line alike.
  const ten = calculateOffer(db, offerId, { ...allRows, runs: 10 });
  assert.ok(ten);
  assertProfitLinesAddUp(ten, "runs=10");
  db.close();

  // A built hull: materials and a job fee join the costs.
  const buildDb = new Database(":memory:");
  migrate(buildDb);
  seedCorp(buildDb);
  buildDb.prepare("INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES (17635, 'Caracal Navy Issue Blueprint', 9, 'Blueprint', 0.01)").run();
  seedType(buildDb, 17_634, "Caracal Navy Issue");
  seedType(buildDb, 17_646, "Caldari CU-1 Nexus Chip");
  seedType(buildDb, 34, "Tritanium");
  seedType(buildDb, 57_486, "Life Support Backup Unit");
  insertBlueprintRecipe(buildDb, 17_635, 17_634, [
    { type_id: 34, quantity: 540_000 },
    { type_id: 57_486, quantity: 25 }
  ]);
  seedDeepMarket(buildDb, 17_634, 39_950_000, 37_060_000);
  seedDeepMarket(buildDb, 17_646, 2_000_000, 1_900_000);
  seedSellBook(buildDb, 34, [[3.95, 7_758_344_315]]);
  seedSellBook(buildDb, 57_486, [[95_440, 600]]);
  for (const [typeId, adjusted] of [[34, 2.96718051886939], [57_486, 10_567.3099154851]] as const) {
    buildDb.prepare("INSERT INTO adjusted_prices(type_id, adjusted_price, average_price, updated_at) VALUES (?, ?, ?, 'now')").run(typeId, adjusted, adjusted);
  }
  const buildOffer = seedOffer(buildDb, 19_372, 100_000, 0, 17_635, [[17_646, 10]]);
  for (const facility of ["npc", "null-t2"]) {
    for (const extra of [{}, { noMarketFees: true }, { realisticPatient: true }, { runs: 4 }]) {
      const built = calculateOffer(buildDb, buildOffer, { ...allRows, bpc: "manufacture", facility, ...extra });
      assert.ok(built);
      assert.ok(built.job_cost > 0 && (built.build_cost ?? 0) > 0);
      assertProfitLinesAddUp(built, `manufacture at ${facility} with ${JSON.stringify(extra)}`);
      assert.equal(summarizeOfferCalc(built).detail_summary.buildSaleFeeRate, extra.noMarketFees ? 0 : 0.105);
    }
  }
  // Without a listing the fee amount is unknown, but a custom price can still
  // be charged at this pilot's rate, on either basis.
  buildDb.exec(`
    DELETE FROM prices_book WHERE type_id=17634 AND side='sell';
    UPDATE prices SET sell_min=NULL, sell_order_count=0 WHERE type_id=17634;
  `);
  const missingAsk = calculateOffer(buildDb, buildOffer, { ...allRows, acc: 4, bro: 3 });
  assert.ok(missingAsk);
  assert.equal(missingAsk.sale_fees_patient, null);
  for (const basis of ["instantSell", "patientSell"] as const) {
    assert.equal(summarizeOfferCalc(missingAsk, basis).detail_summary.buildSaleFeeRate, missingAsk.fees.salesTaxRate + missingAsk.fees.brokerFeeRate);
  }
  buildDb.close();

  // A copy priced from contracts: no buy orders to sell into, and a contract sale pays no fee.
  const contractDb = new Database(":memory:");
  migrate(contractDb);
  const hookbill = seedHookbillBlueprintOffer(contractDb);
  const sell = calculateOffer(contractDb, hookbill + SELL_VARIANT_OFFSET, { ...allRows, bpc: "sell", runs: 3 });
  assert.ok(sell);
  assert.equal(sell.contract_priced, true);
  assertProfitLinesAddUp(sell, "contract-priced (sell)");
  assert.equal(summarizeOfferCalc(sell).detail_summary.buildSaleFeeRate, undefined);
  assert.equal(sell.sale_fees_patient, 0);
  assert.equal(sell.net_profit_patient, 18_000_000 - (sell.input_cost ?? NaN));
  contractDb.close();

  // A required item nobody sells: no result to add up to, but the sale side is still known.
  const unpricedDb = new Database(":memory:");
  migrate(unpricedDb);
  const unpriced = calculateOffer(unpricedDb, seedUnpricedInputOffer(unpricedDb), allRows);
  assert.ok(unpriced);
  assertProfitLinesAddUp(unpriced, "unpriced input");
  assert.ok(unpriced.sale_fees_instant > 0);
  unpricedDb.close();

  // An output with no ask: the listing has no value and so no fee, not a fee of 0.
  const noAskDb = new Database(":memory:");
  migrate(noAskDb);
  seedCorp(noAskDb);
  seedNoAskOutput(noAskDb);
  const noAsk = calculateOffer(noAskDb, seedOffer(noAskDb, 3709, 21_000, 8_400_000, 16_051), allRows);
  assert.ok(noAsk);
  assert.equal(noAsk.product_value_patient, null);
  assert.equal(noAsk.sale_fees_patient, null);
  assertProfitLinesAddUp(noAsk, "no ask");
  noAskDb.close();
});

test("the drawer summary names the station of a source order, lists every required item and carries the fee amounts", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  db.exec(`
    INSERT INTO systems(system_id, name, security_status, risk_tier) VALUES (30000142, 'Jita', 0.9459, 'HIGHSEC');
    INSERT INTO stations(station_id, name, system_id) VALUES (60003760, 'Jita IV - Moon 4 - Caldari Navy Assembly Plant', 30000142);
  `);
  seedType(db, 72_811, "Federation Navy Comet");
  seedDeepMarket(db, 72_811, 60_000_000, 55_000_000);
  // Five required items: the drawer used to show three and "+2 more".
  const required: Array<[number, number]> = [];
  for (let index = 0; index < 5; index += 1) {
    seedType(db, 17_640 + index, `Nexus Chip ${index + 1}`);
    seedDeepMarket(db, 17_640 + index, 1_000_000 * (index + 1), 900_000 * (index + 1));
    required.push([17_640 + index, index + 1]);
  }
  const offerId = seedOffer(db, 3001, 10_000, 1_000_000, 72_811, required);
  const row = calculateOffer(db, offerId, allRows);
  assert.ok(row);

  const stationName = stationNameLookup(db);
  assert.equal(stationName(60003760), "Jita IV - Moon 4 - Caldari Navy Assembly Plant");
  // A player structure is not in the stations table: it has no name to give.
  assert.equal(stationName(1044752365771), null);

  for (const basis of ["patientSell", "instantSell"] as const) {
    const summary = summarizeOfferCalc(row, basis, stationName);
    const order = summary.detail_summary.sourceOrders.items[0];
    assert.equal(order?.locationId, 60003760, basis);
    assert.equal(order?.locationName, "Jita IV - Moon 4 - Caldari Navy Assembly Plant", basis);
    // Only a source order has a place: no other line grows the field.
    for (const group of [summary.detail_summary.products, summary.detail_summary.requiredItems]) {
      assert.equal(group.items.some((item) => "locationName" in item), false, basis);
    }
    assert.deepEqual(summary.detail_summary.requiredItems.items.map((item) => [item.name, item.quantity]), [
      ["Nexus Chip 1", 1],
      ["Nexus Chip 2", 2],
      ["Nexus Chip 3", 3],
      ["Nexus Chip 4", 4],
      ["Nexus Chip 5", 5]
    ]);
    assert.equal(summary.detail_summary.requiredItems.total, 5);
    assert.equal(summary.detail_summary.requiredItems.remaining, 0);
    // The amounts of the profit block go out with the row.
    assert.equal(summary.sale_fees_instant, row.sale_fees_instant);
    assert.equal(summary.sale_fees_patient, row.sale_fees_patient);
    assert.equal(summary.patient_adjustment, 0);
  }

  // Buy orders in a player structure: the id goes out with a null name, and the page says
  // "Player structure" instead of making one up.
  db.prepare("UPDATE prices_book SET location_id = 1044752365771 WHERE type_id = 72811 AND side = 'buy'").run();
  const inStructure = calculateOffer(db, offerId, allRows);
  assert.ok(inStructure);
  const structureOrder = summarizeOfferCalc(inStructure, "instantSell", stationNameLookup(db)).detail_summary.sourceOrders.items[0];
  assert.equal(structureOrder?.locationId, 1044752365771);
  assert.equal(structureOrder?.locationName, null);

  // Without a lookup (a test, a tool) the summary has no name field at all, and the page falls
  // back to the id.
  const bare = summarizeOfferCalc(row).detail_summary.sourceOrders.items[0];
  assert.ok(bare);
  assert.equal("locationName" in bare, false);
  db.close();
});

test("every place that serves or stores a drawer summary passes the station names", () => {
  const callers = ["server/src/api/offers.ts", "server/src/api/corp.ts", "server/src/calc/offer-persist.ts", "server/src/lib/response-materialize.ts"];
  for (const file of callers) {
    const source = fs.readFileSync(path.resolve(file), "utf8");
    const calls = source.split("\n").filter((line) => line.includes("summarizeOfferCalc(") && !line.trimStart().startsWith("import"));
    assert.ok(calls.length > 0, `${file} no longer calls summarizeOfferCalc`);
    for (const call of calls) assert.match(call, /summarizeOfferCalc\([^;]*, stationName\)/, `${file}: ${call.trim()}`);
    assert.match(source, /stationNameLookup\(db\)/, `${file} makes no station lookup`);
  }
  // No other file of the server builds one.
  const others: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && /\bsummarizeOfferCalc\(/.test(fs.readFileSync(full, "utf8"))) others.push(full.split(path.sep).join("/"));
    }
  };
  walk(path.resolve("server/src"));
  const root = path.resolve(".").split(path.sep).join("/");
  assert.deepEqual(
    others.map((file) => file.replace(`${root}/`, "")).sort(),
    [...callers, "server/src/calc/offer-calc.ts"].sort()
  );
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

test("a sell-order listing past the saved depth is valued at the cheapest ask, raises no INSUFFICIENT_DEPTH and queues behind that ask only", () => {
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
  // 10 units listed against 5 saved asks: every unit at the 132M cheapest ask, read from its order.
  // Walking up the asks valued them at 3 x 132M + 132.9M + 290.1M + 5 x 132M = 1,479M.
  assert.deepEqual(row.sales_targets[0]?.walk, {
    requested_qty: 10,
    total_value: 1_320_000_000,
    avg_price: 132_000_000,
    insufficient_depth: false,
    // The order the price was read from, without its size: 3 units listed is not the 10 requested.
    ask: { price: 132_000_000, order_id: 7482141236, location_id: 60003760, system_id: 30000142, is_jita44: 1 }
  });
  assert.equal(row.product_value_patient, 10 * 132_000_000);
  const net = 10 * 132_000_000 * (1 - row.fees.salesTaxRate - row.fees.brokerFeeRate) - 10 * 50_000_000;
  assert.ok(Math.abs((row.net_profit_patient ?? Number.NaN) - net) < 1e-3);
  assert.ok(Math.abs((row.isk_per_lp_patient ?? Number.NaN) - net / 1_000_000) < 1e-9);
  assert.equal(row.isk_per_lp, row.isk_per_lp_patient); // Highest: the listing beats the bids
  // Nothing is taken from the sell book, so nothing runs short; the buy-order walk is deep enough.
  assert.equal(row.flags.some((flag) => flag.code === "INSUFFICIENT_DEPTH"), false);

  // The listing goes up at 132M, so only the 3 units already listed at 132M are ahead of it (the
  // walk's 163.8M average used to count the 132.9M unit too): (3 + 10) / (0.5 x 0.5) = 52 days.
  assert.equal(row.fill_queue_ahead, 3);
  assert.equal(row.days_to_fill, 52);
  // The fill estimate still warns that 10 units is 20 days of this item's volume.
  const slow = row.flags.find((flag) => flag.code === "SLOW_FILL");
  assert.equal(slow?.severity, "strong");
  assert.equal(suspicious(row.flags), true);

  // The drawer names the ask the listing is valued at instead of listing consumed sell orders.
  const drawer = summarizeOfferCalc(row).detail_summary;
  assert.deepEqual(drawer.products.items, [
    { name: "Zainou 'Gypsy' Signature Analysis SA-705", quantity: 10, totalValue: 1_320_000_000, avgPrice: 132_000_000, insufficientDepth: false }
  ]);
  assert.deepEqual(drawer.sourceOrders.items, [
    {
      name: "Zainou 'Gypsy' Signature Analysis SA-705",
      quantity: 10,
      totalValue: 1_320_000_000,
      avgPrice: 132_000_000,
      locationId: 60003760,
      insufficientDepth: false,
      listing: true
    }
  ]);
  // The buy-order basis still lists the bids the sale fills: 1+1+1+1+2+3 units, then 1 of the 6 at 123,400.
  const instant = summarizeOfferCalc(row, "instantSell").detail_summary;
  assert.deepEqual(
    instant.sourceOrders.items.map((item) => [item.quantity, item.avgPrice, item.listing]),
    [
      [1, 110_300_000, undefined],
      [1, 110_200_000, undefined],
      [1, 110_100_000, undefined],
      [1, 108_400_000, undefined]
    ]
  );
  assert.equal(instant.sourceOrders.total, 7);

  db.close();
});

/** Republic Fleet 220mm Autocannon, the live Jita book of 2026-12-04: bids, not one sell order, so no sell_min either. */
function seedNoAskOutput(db: Db): void {
  seedType(db, 16_051, "Republic Fleet 220mm Autocannon");
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (16051, NULL, 55300000, 0, 11, NULL, 0)
  `).run();
  const book = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (16051, 'buy', ?, ?, ?, ?, 60003760, 30000142, 1)
  `);
  book.run(0, 7470979799, 55_300_000, 1);
  book.run(1, 7482747390, 50_000_000, 5);
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (16051, 3.82142857142857, 96500000, 118800000, 12, 'now')
  `).run();
}

/**
 * Arch Angel Nuclear M, the live book of 2026-12-04 (production copy): one sell order of 5,000 at
 * 38.9 ISK outside Jita 4-4 (station 60014935), bids at Jita 4-4 from 3.44 down, 28 days of history.
 */
function seedOneOffHubAsk(db: Db): void {
  seedType(db, 19_996, "Arch Angel Nuclear M");
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (19996, 38.9, 3.44, 1, 6, 1.0, 0)
  `).run();
  const book = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (19996, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  book.run("sell", 0, 7420609694, 38.9, 5000, 60014935, 30000145, 0);
  book.run("buy", 0, 7480227220, 3.44, 28_600, 60003760, 30000142, 1);
  book.run("buy", 1, 7484489833, 3.43, 75_000, 60003760, 30000142, 1);
  book.run("buy", 2, 7482166569, 3.41, 28_000, 60003760, 30000142, 1);
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (19996, 21130, 3.3, 20.97, 28, 'now')
  `).run();
}

const flagCodes = (row: { flags: Array<{ code: string }> }): string[] => row.flags.map((flag) => flag.code);

test("an output with no sell orders has no listing value: unknown, not 0, and not a depth shortfall", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedNoAskOutput(db);
  const offerId = seedOffer(db, 3709, 21_000, 8_400_000, 16_051);

  const row = calculateOffer(db, offerId, allRows);
  assert.ok(row);
  assert.deepEqual(row.sales_targets[0]?.walk, { requested_qty: 1, total_value: null, avg_price: null, insufficient_depth: false, ask: null });
  // Before: a 0 ISK listing value, a -400 ISK/LP sell-order ratio, and INSUFFICIENT_DEPTH (sell orders).
  assert.equal(row.product_value_patient, null);
  assert.equal(row.net_profit_patient, null);
  assert.equal(row.isk_per_lp_patient, null);
  assert.equal(row.roi_patient, null);
  // The buy-order sale is real: Highest falls back to it.
  assert.equal(row.product_value_instant, 55_300_000);
  assert.equal(row.isk_per_lp, row.isk_per_lp_instant);
  assert.ok(Math.abs((row.isk_per_lp_instant ?? Number.NaN) - (55_300_000 * (1 - 0.075) - 8_400_000) / 21_000) < 1e-9);
  assert.equal(row.flags.some((flag) => flag.code === "INSUFFICIENT_DEPTH"), false);
  // No ask to queue behind and no listing price, so no fill estimate.
  assert.equal(row.days_to_fill, null);
  assert.equal(row.fill_queue_ahead, 0);
  // One strong flag says why. Before: THIN_BOOK and OFF_HUB ("Cheapest sell order is not at Jita
  // 4-4", about an order that does not exist), suspicious only through the two-warn rule.
  assert.deepEqual(row.flags, [
    {
      code: "NO_SELL_ORDERS",
      severity: "strong",
      message: "No sell orders and no contract ask for output Republic Fleet 220mm Autocannon: a sell-order listing has no price."
    }
  ]);
  assert.equal(suspicious(row.flags), true);

  const drawer = summarizeOfferCalc(row).detail_summary;
  assert.deepEqual(drawer.products.items[0], {
    name: "Republic Fleet 220mm Autocannon",
    quantity: 1,
    totalValue: null,
    avgPrice: null,
    insufficientDepth: false,
    unpriced: true
  });
  assert.equal(drawer.products.totalCost, null);
  assert.equal(drawer.sourceOrders.total, 0);

  db.close();
});

test("NO_SELL_ORDERS is raised exactly when the listing value is unknown; a listed output keeps its sell-book flags", () => {
  const db = new Database(":memory:");
  migrate(db);
  // Seeds the corporation; its (sell) variant sells the Caracal Navy Issue Blueprint at a contract ask.
  const contractOfferId = seedUnpricedBuildMaterialOffer(db);
  seedNoAskOutput(db);
  seedOneOffHubAsk(db);
  const noAskOfferId = seedOffer(db, 3709, 21_000, 8_400_000, 16_051);
  // The live offer (Archangels 1000124003867) also needs 5,000 Nuclear M, left out here.
  const offHubOfferId = seedOffer(db, 3867, 1200, 1_200_000, 19_996);
  db.prepare("UPDATE offer_products SET quantity=5000 WHERE offer_id=?").run(offHubOfferId);

  const noAsk = calculateOffer(db, noAskOfferId, allRows);
  const offHub = calculateOffer(db, offHubOfferId, allRows);
  const contract = calculateOffer(db, contractOfferId + SELL_VARIANT_OFFSET, { ...allRows, bpc: "sell" });
  assert.ok(noAsk && offHub && contract);
  for (const row of [noAsk, offHub, contract]) {
    const unknown = row.product_value_patient === null;
    assert.equal(unknown, row.sales_targets.some((target) => target.walk.ask === null), row.offer_name);
    assert.equal(flagCodes(row).includes("NO_SELL_ORDERS"), unknown, row.offer_name);
  }
  assert.equal(noAsk.product_value_patient, null);

  // One sell order, outside Jita 4-4: the order exists, so THIN_BOOK and OFF_HUB describe it as before.
  assert.equal(offHub.product_value_patient, 5000 * 38.9);
  assert.deepEqual(flagCodes(offHub), ["THIN_BOOK", "WIDE_SPREAD", "PRICE_SPIKE", "OFF_HUB", "LOW_LP_PER_DAY"]);
  assert.equal(offHub.flags[3]?.message, "Output Arch Angel Nuclear M: Cheapest sell order is not at Jita 4-4.");

  // A contract-priced output has an ask and gets no market flags of its own, before and after:
  // only the contract notes.
  assert.notEqual(contract.product_value_patient, null);
  assert.deepEqual(
    contract.flags.filter((flag) => flag.message.startsWith("Output ")).map((flag) => flag.code),
    ["CONTRACT_PRICED"]
  );

  db.close();
});

/** Arch Angel Proton L, the live book of 2026-12-04 (production copy): bids at Jita 4-4, no sell order. */
function seedNoAskProtonL(db: Db): void {
  seedType(db, 20_725, "Arch Angel Proton L");
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (20725, NULL, 5.64, 0, 9, NULL, 0)
  `).run();
  db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (20725, 'buy', 0, 7447403863, 5.64, 1414531, 60003760, 30000142, 1)
  `).run();
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (20725, 22529.3571428571, 5.43, 58.69, 28, 'now')
  `).run();
}

test("with several outputs, NO_SELL_ORDERS names each output without an ask and only the primary's own ask decides its sell-book flags", () => {
  // No live offer has more than one product (production copy, 2026-12-04); offer_products allows it.
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedNoAskOutput(db);
  seedOneOffHubAsk(db);
  seedNoAskProtonL(db);
  const twoProducts = (esiOfferId: number, typeIds: [number, number]): number => {
    const offerId = seedOffer(db, esiOfferId, 1200, 1_200_000, typeIds[0]);
    db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, ?, 1)").run(offerId, typeIds[1]);
    return offerId;
  };

  // Outputs are ordered by type id, so the first id is the primary output.
  const listedPrimary = calculateOffer(db, twoProducts(9001, [19_996, 20_725]), allRows);
  const unlistedPrimary = calculateOffer(db, twoProducts(9002, [16_051, 19_996]), allRows);
  const bothUnlisted = calculateOffer(db, twoProducts(9003, [16_051, 20_725]), allRows);
  assert.ok(listedPrimary && unlistedPrimary && bothUnlisted);

  // The primary output has its one off-hub sell order and keeps the flags about it; the second
  // output has no ask, so the listing value is unknown and the row says which output lacks one.
  assert.equal(listedPrimary.product_value_patient, null);
  assert.deepEqual(flagCodes(listedPrimary), ["NO_SELL_ORDERS", "THIN_BOOK", "WIDE_SPREAD", "PRICE_SPIKE", "OFF_HUB"]);
  assert.equal(
    listedPrimary.flags[0]?.message,
    "No sell orders and no contract ask for output Arch Angel Proton L: a sell-order listing has no price."
  );
  // The primary output has no ask: its sell-book flags stay off. The second output gets no per-leg
  // flags, with or without an ask, as before.
  assert.deepEqual(flagCodes(unlistedPrimary), ["NO_SELL_ORDERS", "LOW_LP_PER_DAY"]);
  assert.match(unlistedPrimary.flags[0]?.message ?? "", /for output Republic Fleet 220mm Autocannon:/);
  // One NO_SELL_ORDERS flag names both. Low LP/day still applies once to the whole offer.
  assert.deepEqual(flagCodes(bothUnlisted), ["NO_SELL_ORDERS", "LOW_LP_PER_DAY"]);
  assert.equal(
    bothUnlisted.flags[0]?.message,
    "No sell orders and no contract ask for output Republic Fleet 220mm Autocannon, output Arch Angel Proton L: a sell-order listing has no price."
  );

  db.close();
});

test("a row with no sell orders is stored with one strong flag, stays hidden by default, and the Jita-only filter still drops it", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedNoAskOutput(db);
  seedType(db, 72_811, "Federation Navy Comet");
  seedDeepMarket(db, 72_811, 60_000_000, 55_000_000);
  // 12 ships at the cheapest Jita ask, so a listing does not queue behind 100,000 (SLOW_FILL).
  db.prepare("UPDATE prices_book SET qty=12 WHERE type_id=72811 AND side='sell'").run();
  const noAskOfferId = seedOffer(db, 3709, 21_000, 8_400_000, 16_051);
  const jitaOfferId = seedOffer(db, 3001, 10_000, 1_000_000, 72_811);
  recomputeAndPersist(db);

  // Before: warn_flag_count 2 (THIN_BOOK, OFF_HUB), strong_flag_count 0, is_suspicious 1.
  const stored = db.prepare("SELECT warn_flag_count, strong_flag_count, is_suspicious, flags_json FROM calc WHERE offer_id=?").get(noAskOfferId) as {
    warn_flag_count: number;
    strong_flag_count: number;
    is_suspicious: number;
    flags_json: string;
  };
  assert.deepEqual(
    { ...stored, flags_json: (JSON.parse(stored.flags_json) as Array<{ code: string }>).map((flag) => flag.code) },
    { warn_flag_count: 0, strong_flag_count: 1, is_suspicious: 1, flags_json: ["NO_SELL_ORDERS"] }
  );

  const guarded = { hideNoSecurity: false, hideSuspicious: true };
  assert.deepEqual(listOfferCalcs(db, guarded).map((row) => row.offer_id), [jitaOfferId]);
  const shown = listOfferCalcs(db, { ...guarded, hideSuspicious: false });
  assert.deepEqual(shown.map((row) => row.offer_id).sort(), [noAskOfferId, jitaOfferId].sort());
  const noAsk = shown.find((row) => row.offer_id === noAskOfferId);
  assert.ok(noAsk);
  assert.deepEqual(flagCodes(noAsk), ["NO_SELL_ORDERS"]);

  // Jita-priced only reads where each leg's cheapest sell order is, not OFF_HUB: the row lost OFF_HUB
  // and is still dropped, on the cached and the live path.
  for (const extra of [{}, { runs: 1 }]) {
    assert.deepEqual(
      listOfferCalcs(db, { ...guarded, ...extra, hideSuspicious: false, jita44Only: true }).map((row) => row.offer_id),
      [jitaOfferId]
    );
  }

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

test("listingValue values every unit at the cheapest valid ask, however many units and however deep the book", () => {
  // Real ask levels of Zainou 'Gypsy' SA-705 (2026-12-03).
  const levels = [
    { price: 132_000_000, qty: 3, order_id: 7482141236, location_id: 60003760 },
    { price: 132_900_000, qty: 1, order_id: 7423915370, location_id: 60003760 },
    { price: 290_100_000, qty: 1, order_id: 6955359498, location_id: 60003760 }
  ];
  for (const quantity of [1, 3, 5, 10, 1_000_000]) {
    assert.deepEqual(listingValue(levels, quantity), {
      requested_qty: quantity,
      total_value: quantity * 132_000_000,
      avg_price: 132_000_000,
      insufficient_depth: false,
      ask: { price: 132_000_000, order_id: 7482141236, location_id: 60003760, system_id: null, is_jita44: null }
    });
  }
  // A buyer walking the same book still pays up the asks and extrapolates past them.
  assert.equal(walkOrders(levels, 6).total_value, 3 * 132_000_000 + 132_900_000 + 2 * 290_100_000);

  // The first rows are invalid (no price, no quantity, a negative price): the cheapest valid
  // level is the fourth row, not the first, and not the 90 ISK row that has no quantity.
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const damaged = [
      { price: 0, qty: 5 },
      { price: 90, qty: 0 },
      { price: -1, qty: 3 },
      { price: 120, qty: 3, order_id: 41 },
      { price: 120, qty: 8, order_id: 42 },
      { price: 125, qty: 2, order_id: 43 }
    ];
    assert.equal(cheapestAsk(damaged), damaged[3]);
    assert.deepEqual(listingValue(damaged, 4), {
      requested_qty: 4,
      total_value: 480,
      avg_price: 120,
      insufficient_depth: false,
      ask: { price: 120, order_id: 41, location_id: null, system_id: null, is_jita44: null }
    });
    assert.equal(cheapestAsk([{ price: Number.NaN, qty: 1 }, { price: 5, qty: -1 }]), null);
  } finally {
    console.warn = originalWarn;
  }

  // No ask at all: no value rather than 0.
  assert.deepEqual(listingValue([], 3), { requested_qty: 3, total_value: null, avg_price: null, insufficient_depth: false, ask: null });
});

test("a sell-order listing with no saved sell orders is valued at prices.sell_min for every unit, with no queue ahead", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedType(db, 17_647, "Caldari BY-1 Nexus Chip");
  // A prices row with no prices_book rows: the book falls back to sell_min as one level.
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (17647, 495700, 382300, 25, 11, 0.000158202816010125, 1)
  `).run();
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (17647, 65.6428571428571, 382300, 517872.41, 28, 'now')
  `).run();
  const offerId = seedOffer(db, 9001, 1_000, 0, 17_647);

  const row = calculateOffer(db, offerId, { ...allRows, runs: 40 });
  assert.ok(row);
  assert.deepEqual(row.sales_targets[0]?.walk, {
    requested_qty: 40,
    total_value: 40 * 495_700,
    avg_price: 495_700,
    insufficient_depth: false,
    // The stand-in level has no order and a synthetic size (Number.MAX_SAFE_INTEGER): only its price is served.
    ask: { price: 495_700, order_id: null, location_id: null, system_id: null, is_jita44: null }
  });
  assert.equal(row.product_value_patient, 40 * 495_700);
  assert.equal(row.flags.some((flag) => flag.code === "INSUFFICIENT_DEPTH"), false);
  // The stand-in level is no listed order, so nothing queues ahead: 40 / (0.5 x 65.64) days.
  assert.equal(row.fill_queue_ahead, 0);
  assert.equal(row.days_to_fill, 40 / (0.5 * 65.6428571428571));
  // The drawer has no order to name, only the price.
  assert.deepEqual(summarizeOfferCalc(row).detail_summary.sourceOrders.items, [
    { name: "Caldari BY-1 Nexus Chip", quantity: 40, totalValue: 40 * 495_700, avgPrice: 495_700, locationId: null, insufficientDepth: false, listing: true }
  ]);

  db.close();
});

// The live Caldari Navy Hookbill Blueprint offer (1000002019350, CBD Corporation): 30,000 LP and 20
// Caldari BY-1 Nexus Chips for a one-run copy, sold on contracts at 6M per run (12 asks, 2026-12-03).
function seedHookbillBlueprintOffer(db: Db): number {
  seedCorp(db);
  db.prepare("INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES (17620, 'Caldari Navy Hookbill Blueprint', 9, 'Blueprint', 0.01)").run();
  db.prepare("INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES (17619, 'Caldari Navy Hookbill', 6, 'Ship', 2500)").run();
  seedType(db, 17_647, "Caldari BY-1 Nexus Chip");
  seedType(db, 34, "Tritanium");
  insertBlueprintRecipe(db, 17_620, 17_619, [{ type_id: 34, quantity: 32_000 }]);
  seedSellBook(db, 17_647, [
    [495_700, 1],
    [495_800, 2],
    [497_900, 147]
  ]);
  seedSellBook(db, 34, [[3.95, 7_758_344_315]]);
  seedSellBook(db, 17_619, [
    [8_422_000, 2],
    [8_450_000, 5],
    [8_900_000, 40]
  ]);
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (17619, 138.142857142857, 8355000, 8422000, 28, 'now')
  `).run();
  // The blueprint itself has a prices row with no orders, as the live one does.
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (17620, NULL, NULL, 0, 0, NULL, 0)
  `).run();
  db.prepare(
    "INSERT INTO contract_prices(type_id, ask_count, ask_min, ask_median, is_bpc, runs_modal, updated_at) VALUES (17620, 12, 6000000, 7100000, 1, 1, ?)"
  ).run(new Date().toISOString());
  return seedOffer(db, 19_350, 30_000, 0, 17_620, [[17_647, 20]]);
}

test("the (sell) row values a contract-priced copy at the cheapest contract ask per run, and the manufacture row its product at the cheapest ask", () => {
  const db = new Database(":memory:");
  migrate(db);
  const offerId = seedHookbillBlueprintOffer(db);

  const sell = calculateOffer(db, offerId + SELL_VARIANT_OFFSET, { ...allRows, bpc: "sell", runs: 3 });
  assert.ok(sell);
  assert.equal(sell.offer_name, "Caldari Navy Hookbill Blueprint (sell)");
  assert.equal(sell.contract_priced, true);
  assert.deepEqual(sell.sales_targets[0]?.walk, {
    requested_qty: 3,
    total_value: 18_000_000,
    avg_price: 6_000_000,
    insufficient_depth: false,
    ask: { price: 6_000_000, order_id: null, location_id: null, system_id: null, is_jita44: null }
  });
  assert.equal(sell.product_value_patient, 18_000_000);
  // Contract value pays no market fee; the 60 chips cost 495,700 + 2 x 495,800 + 57 x 497,900.
  const chips = 495_700 + 2 * 495_800 + 57 * 497_900;
  assert.equal(sell.input_cost, chips);
  assert.equal(sell.net_profit_patient, 18_000_000 - chips);
  assert.ok(sell.flags.some((flag) => flag.code === "CONTRACT_PRICED"));
  assert.equal(sell.flags.some((flag) => flag.code === "INSUFFICIENT_DEPTH"), false);

  // The manufacture row lists 10 built hulls against 2 + 5 + 40 asks: 10 x 8,422,000, not a walk up
  // to 8.45M and 8.9M. The fixture has no bids, and 200 chips are more than the 150 listed, so the
  // buy-order sale and the chips are short legs; the listing is not.
  const build = calculateOffer(db, offerId, { ...allRows, bpc: "manufacture", runs: 10 });
  assert.ok(build);
  assert.equal(build.offer_name, "Caldari Navy Hookbill Blueprint (manufacture)");
  assert.equal(build.contract_priced, false);
  assert.equal(build.product_value_patient, 10 * 8_422_000);
  assert.equal(
    build.flags.find((flag) => flag.code === "INSUFFICIENT_DEPTH")?.message,
    "Persisted order-book depth does not cover the requested fill for output Caldari Navy Hookbill (buy orders), required input Caldari BY-1 Nexus Chip; the missing quantity is extrapolated from the listed orders."
  );
  assert.equal(build.sales_targets[0]?.walk.ask?.order_id, 17_619 * 100);
  assert.equal(build.fill_queue_ahead, 2);
  assert.equal(build.days_to_fill, (2 + 10) / (0.5 * 138.142857142857));

  db.close();
});

test("a row with several products values each at its own cheapest ask, and is unknown when one has no ask", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedCorp(db);
  seedType(db, 17_647, "Caldari BY-1 Nexus Chip");
  seedType(db, 17_619, "Caldari Navy Hookbill");
  seedType(db, 16_051, "Republic Fleet 220mm Autocannon");
  seedSellBook(db, 17_647, [
    [495_700, 1],
    [495_800, 2],
    [497_900, 147]
  ]);
  seedSellBook(db, 17_619, [
    [8_422_000, 2],
    [8_450_000, 5]
  ]);
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (16051, NULL, 55300000, 0, 11, NULL, 0)
  `).run();
  // Live offers have one product each; the calculator supports several, so both shapes are checked.
  const twoProducts = seedOffer(db, 9101, 10_000, 1_000_000, 17_647);
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, 17619, 2)").run(twoProducts);
  const withUnlisted = seedOffer(db, 9102, 10_000, 1_000_000, 17_647);
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, 16051, 1)").run(withUnlisted);

  const row = calculateOffer(db, twoProducts, { ...allRows, runs: 5 });
  assert.ok(row);
  // 5 chips against 1 + 2 + 147 asks and 10 hulls against 2 + 5 asks: both at the first ask.
  assert.deepEqual(
    row.sales_targets.map((target) => [target.name, target.quantity, target.walk.total_value]),
    [
      ["Caldari Navy Hookbill", 10, 10 * 8_422_000],
      ["Caldari BY-1 Nexus Chip", 5, 5 * 495_700]
    ]
  );
  assert.equal(row.product_value_patient, 10 * 8_422_000 + 5 * 495_700);
  // Neither book has a bid, so the buy-order sales are short; the listings never are.
  const depth = row.flags.find((flag) => flag.code === "INSUFFICIENT_DEPTH");
  assert.match(depth?.message ?? "", /output Caldari Navy Hookbill \(buy orders\), output Caldari BY-1 Nexus Chip \(buy orders\);/);
  assert.doesNotMatch(depth?.message ?? "", /sell orders/);
  assert.equal(summarizeOfferCalc(row).detail_summary.sourceOrders.total, 2);

  const unlisted = calculateOffer(db, withUnlisted, allRows);
  assert.ok(unlisted);
  assert.equal(unlisted.product_value_patient, null);
  assert.equal(unlisted.net_profit_patient, null);
  assert.equal(unlisted.isk_per_lp_patient, null);
  const drawer = summarizeOfferCalc(unlisted).detail_summary;
  assert.equal(drawer.products.unpriced, true);
  assert.deepEqual(
    drawer.sourceOrders.items.map((item) => item.name),
    ["Caldari BY-1 Nexus Chip"]
  );

  db.close();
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
