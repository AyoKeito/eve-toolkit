import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { contractPricedInputFlag, qualityFlags, suspicious, type FlagInputs, type QualityFlag } from "../src/calc/flags.js";
import { calculateOffer, listOfferCalcs, recomputeAndPersist, SELL_VARIANT_OFFSET } from "../src/calc/ratio.js";
import { insertBlueprintRecipe } from "./blueprint-recipe-fixture.js";
import { enableMockTimers } from "./test-output.js";

// A required input or build material with no sell order is priced from public-contract asks
// (offer-calc computeBook). It gets CONTRACT_PRICED_INPUT instead of the sell-order flags
// (THIN_BOOK, OFF_HUB, WIDE_SPREAD, PRICE_SPIKE), which describe orders it does not have.
//
// Fixture rows are the production copy of 2026-12-05: the Caldari Navy Raven Navy Issue Blueprint
// offer (1000035004318) needs a Taisu Magdesh's Insignia (17639), which has a prices row with no
// orders, no history and 3 contract asks from 1M; it is the only contract-priced cost leg on that
// copy, at 2.309% of the real offer's capital. The Federation Navy Ion Blaster Cannon offer of
// TransStellar Shipping (1000094003646) needs an Ion Blaster Cannon I (575), whose one sell order
// is outside Jita 4-4.

type Db = Database.Database;

const caldariNavy = 1_000_035;
const transStellar = 1_000_094;
const fixtureNow = "2026-12-05T12:00:00.000Z";
const allRows = { hideVanity: false, hideNoSecurity: false, includeSpecial: true, includeFW: true } as const;

// Contract prices are fresh for 30 days from now, so the clock is the copy's.
function atFixtureTime(t: TestContext): void {
  enableMockTimers(t, { apis: ["Date"], now: Date.parse(fixtureNow) });
}

function seedCorps(db: Db): void {
  const insert = db.prepare(`
    INSERT INTO corporations(corp_id, name, faction_id, hq_station_id, hq_station_name, hq_system_id, hq_system_name, hq_security_status, risk_tier)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'HIGHSEC')
  `);
  insert.run(caldariNavy, "Caldari Navy", 500_001, 60_003_754, "Perimeter II - Moon 1 - Caldari Navy Assembly Plant", 30_000_144, "Perimeter", 0.949);
  insert.run(transStellar, "TransStellar Shipping", 500_004, 60_009_034, "Doussivitte VIII - Moon 20 - TransStellar Shipping Storage", 30_002_706, "Doussivitte", 0.76192);
}

function seedType(db: Db, typeId: number, name: string, group: [number, string], category: [number, string], volume: number, packagedVolume = volume): void {
  db.prepare(`
    INSERT INTO types(type_id, name, group_id, group_name, category_id, category_name, volume, packaged_volume)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(typeId, name, group[0], group[1], category[0], category[1], volume, packagedVolume);
}

interface MarketRow {
  sellMin: number | null;
  buyMax: number | null;
  sellOrders: number;
  buyOrders: number;
  sellTopQtyShare: number | null;
  sellMinAtJita44: 0 | 1;
}

function seedPrices(db: Db, typeId: number, row: MarketRow): void {
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, '2026-12-05T08:07:07.010Z')
  `).run(typeId, row.sellMin, row.buyMax, row.sellOrders, row.buyOrders, row.sellTopQtyShare, row.sellMinAtJita44);
}

/** Book levels as stored: [order_id, price, qty, location_id, system_id, is_jita44], cheapest sell / highest buy first. */
type Level = [number, number, number, number, number, 0 | 1];

function seedBook(db: Db, typeId: number, side: "sell" | "buy", levels: Level[]): void {
  const insert = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  levels.forEach(([orderId, price, qty, locationId, systemId, jita], rank) => insert.run(typeId, side, rank, orderId, price, qty, locationId, systemId, jita));
}

function seedHistory(db: Db, typeId: number, avgDailyVolume: number, medianPrice: number, maxPrice: number, days: number): void {
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (?, ?, ?, ?, ?, '2026-12-04T11:20:00.013Z')
  `).run(typeId, avgDailyVolume, medianPrice, maxPrice, days);
}

function seedContractPrice(db: Db, typeId: number, askCount: number, askMin: number, askMedian: number, bpc: boolean): void {
  db.prepare(`
    INSERT INTO contract_prices(type_id, ask_count, ask_min, ask_median, is_bpc, runs_modal, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, '2026-12-04T13:00:33.527Z')
  `).run(typeId, askCount, askMin, askMedian, bpc ? 1 : 0, bpc ? 1 : null);
}

const jita: [number, number, 1] = [60_003_760, 30_000_142, 1];
const noOrders: MarketRow = { sellMin: null, buyMax: null, sellOrders: 0, buyOrders: 0, sellTopQtyShare: null, sellMinAtJita44: 0 };

/** The Raven Navy Issue Blueprint, its built hull, and every leg of the real offer. */
function seedRavenMarket(db: Db): void {
  seedType(db, 17_637, "Raven Navy Issue Blueprint", [107, "Battleship Blueprint"], [9, "Blueprint"], 0.01);
  seedType(db, 17_636, "Raven Navy Issue", [27, "Battleship"], [6, "Ship"], 470_000, 50_000);
  seedType(db, 12_545, "Guristas Platinum Tag", [370, "Criminal Tags"], [17, "Commodity"], 0.1);
  seedType(db, 17_206, "Guristas Diamond Tag", [370, "Criminal Tags"], [17, "Commodity"], 0.1);
  seedType(db, 17_244, "Dread Guristas Crystal Tag", [370, "Criminal Tags"], [17, "Commodity"], 0.1);
  seedType(db, 17_295, "Estamel Tharchon's Tag", [370, "Criminal Tags"], [17, "Commodity"], 0.1);
  seedType(db, 17_639, "Taisu Magdesh's Insignia", [409, "Empire Insignia Drops"], [17, "Commodity"], 0.1);
  // The (sell) row sells the copy; it reads the recipe only to know the copy is recipe-bearing.
  insertBlueprintRecipe(db, 17_637, 17_636, [
    { type_id: 34, quantity: 8_000_000 },
    { type_id: 35, quantity: 4_000_000 },
    { type_id: 36, quantity: 600_000 },
    { type_id: 37, quantity: 400_000 },
    { type_id: 38, quantity: 30_000 },
    { type_id: 39, quantity: 8_000 },
    { type_id: 40, quantity: 4_000 },
    { type_id: 57_478, quantity: 200 },
    { type_id: 57_479, quantity: 1 },
    { type_id: 57_486, quantity: 100 }
  ]);

  seedPrices(db, 17_637, noOrders);
  seedContractPrice(db, 17_637, 21, 118_000_000, 120_000_000, true);
  seedPrices(db, 17_636, { sellMin: 410_600_000, buyMax: 385_700_000, sellOrders: 22, buyOrders: 25, sellTopQtyShare: 0.0101010101010101, sellMinAtJita44: 1 });
  seedBook(db, 17_636, "sell", [[7_477_618_865, 410_600_000, 1, ...jita], [7_484_675_125, 417_900_000, 4, ...jita], [7_485_333_561, 418_000_000, 1, ...jita]]);
  seedBook(db, 17_636, "buy", [[7_485_447_466, 385_700_000, 1, ...jita], [7_484_871_843, 385_600_000, 1, ...jita]]);
  seedHistory(db, 17_636, 19.5, 406_561_057.69, 432_330_000, 28);

  seedPrices(db, 12_545, { sellMin: 18_860, buyMax: 1806, sellOrders: 25, buyOrders: 6, sellTopQtyShare: 0.0215677782589866, sellMinAtJita44: 1 });
  seedBook(db, 12_545, "sell", [[7_471_607_899, 18_860, 249, ...jita], [7_484_442_079, 18_870, 20, ...jita]]);
  seedHistory(db, 12_545, 293.035714285714, 1805.765, 38_960, 28);
  seedPrices(db, 17_206, { sellMin: 5396, buyMax: 1316, sellOrders: 32, buyOrders: 8, sellTopQtyShare: 0.329264312291925, sellMinAtJita44: 1 });
  seedBook(db, 17_206, "sell", [[7_478_048_739, 5396, 5044, ...jita], [7_471_593_861, 5397, 2307, ...jita]]);
  seedHistory(db, 17_206, 1124.64285714286, 1000, 5469, 28);
  seedPrices(db, 17_244, { sellMin: 399_500, buyMax: 291_100, sellOrders: 84, buyOrders: 6, sellTopQtyShare: 0.010852469329978, sellMinAtJita44: 1 });
  seedBook(db, 17_244, "sell", [[7_485_447_639, 399_500, 69, ...jita], [7_485_054_355, 399_600, 13, ...jita]]);
  seedHistory(db, 17_244, 352.5, 294_100, 435_700, 28);
  seedPrices(db, 17_295, { sellMin: 41_660_000, buyMax: 9_000_000, sellOrders: 5, buyOrders: 2, sellTopQtyShare: 0.4, sellMinAtJita44: 1 });
  seedBook(db, 17_295, "sell", [[7_452_433_920, 41_660_000, 4, ...jita], [7_422_053_408, 41_670_000, 3, ...jita]]);
  seedHistory(db, 17_295, 0.142857142857143, 35_840_000, 41_680_000, 4);
  // No order on either side and no history row; 3 contract asks.
  seedPrices(db, 17_639, noOrders);
  seedContractPrice(db, 17_639, 3, 1_000_000, 2_500_000, false);
}

/** A second leg with no sell order: Prototype Iris Probe Launcher, 7 contract asks from 20M on the copy. */
function seedIrisProbeLauncher(db: Db): void {
  seedType(db, 2083, "Prototype Iris Probe Launcher", [481, "Scan Probe Launcher"], [7, "Module"], 5);
  seedPrices(db, 2083, noOrders);
  seedContractPrice(db, 2083, 7, 20_000_000, 24_000_000, false);
}

function seedOffer(db: Db, corpId: number, esiOfferId: number, lpCost: number, iskCost: number, product: [number, number], required: Array<[number, number]>): number {
  const offerId = corpId * 1_000_000 + esiOfferId;
  const rawJson = JSON.stringify({
    ak_cost: 0,
    isk_cost: iskCost,
    lp_cost: lpCost,
    offer_id: esiOfferId,
    quantity: product[1],
    required_items: required.map(([typeId, quantity]) => ({ quantity, type_id: typeId })),
    type_id: product[0]
  });
  db.prepare("INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (?, ?, ?, ?, ?, '2026-12-04T11:10:00.003Z', ?)").run(
    offerId,
    esiOfferId,
    corpId,
    lpCost,
    iskCost,
    rawJson
  );
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, ?, ?)").run(offerId, product[0], product[1]);
  for (const [typeId, quantity] of required) {
    db.prepare("INSERT INTO offer_required_items(offer_id, type_id, quantity) VALUES (?, ?, ?)").run(offerId, typeId, quantity);
  }
  return offerId;
}

/** The real offer: 500,000 LP, no ISK, 10 + 10 + 1 + 1 tags and the insignia. */
function seedRealRavenOffer(db: Db): number {
  return seedOffer(db, caldariNavy, 4318, 500_000, 0, [17_637, 1], [
    [17_206, 10],
    [17_244, 1],
    [12_545, 10],
    [17_295, 1],
    [17_639, 1]
  ]);
}

function freshDb(): Db {
  const db = new Database(":memory:");
  migrate(db);
  seedCorps(db);
  seedRavenMarket(db);
  return db;
}

const sellRow = { ...allRows, bpc: "sell" } as const;
const codes = (flags: QualityFlag[]): string[] => flags.map((flag) => flag.code);
const insigniaMessage =
  "Required input Taisu Magdesh's Insignia: No sell orders; priced from 3 public-contract asks (as of 2026-12-04), so it is bought through contracts.";
const outputMessage =
  "Output Raven Navy Issue Blueprint: Valued from 21 public-contract asks (as of 2026-12-04); sells via contracts only, no instant-sell channel.";

test("a contract-priced required input at 5% or more of the capital gets CONTRACT_PRICED_INPUT naming the leg, its asks and their date, and no sell-order flags", (t) => {
  atFixtureTime(t);
  const db = freshDb();
  // The real offer's insignia and Dread Guristas Crystal Tag only: the insignia is 1,000,000 of
  // 1,399,500 ISK, 71% of the capital.
  const offerId = seedOffer(db, caldariNavy, 4318, 500_000, 0, [17_637, 1], [
    [17_244, 1],
    [17_639, 1]
  ]);
  const row = calculateOffer(db, offerId + SELL_VARIANT_OFFSET, sellRow);
  assert.ok(row);
  assert.equal(row.offer_name, "Raven Navy Issue Blueprint (sell)");
  assert.equal(row.input_cost, 1_399_500);
  assert.equal(row.input_lines.find((line) => line.type_id === 17_639)?.walk.total_value, 1_000_000);

  const insignia = row.flags.filter((flag) => flag.message.includes("Taisu Magdesh's Insignia"));
  // Before: LOW_VOLUME, THIN_BOOK, NO_HISTORY and OFF_HUB ("Cheapest sell order is not at Jita 4-4."),
  // about sell orders the insignia does not have.
  assert.deepEqual(insignia, [
    { code: "CONTRACT_PRICED_INPUT", severity: "warn", message: insigniaMessage },
    { code: "LOW_VOLUME", severity: "warn", message: "Required input Taisu Magdesh's Insignia: 28d average daily volume is below 100 units and 250m ISK." },
    { code: "NO_HISTORY", severity: "warn", message: "Required input Taisu Magdesh's Insignia: Market history has fewer than seven days." }
  ]);
  for (const code of ["THIN_BOOK", "OFF_HUB", "WIDE_SPREAD", "PRICE_SPIKE"]) {
    assert.equal(codes(row.flags).includes(code), false, code);
  }
  // The output's contract note is unchanged, and the tag (28.5%, a deep Jita book) raises nothing.
  assert.deepEqual(codes(row.flags), ["CONTRACT_PRICED_INPUT", "LOW_VOLUME", "NO_HISTORY", "CONTRACT_PRICED"]);
  assert.equal(row.flags[3]?.message, outputMessage);
  assert.equal(suspicious(row.flags), true);
  db.close();
});

test("a contract-priced required input under 5% of the capital raises nothing, as on the real Raven Navy Issue Blueprint offer", (t) => {
  atFixtureTime(t);
  const db = freshDb();
  const offerId = seedRealRavenOffer(db);
  const row = calculateOffer(db, offerId + SELL_VARIANT_OFFSET, sellRow);
  assert.ok(row);
  // 10 x 18,860 + 10 x 5,396 + 399,500 + 41,660,000 + 1,000,000: the insignia is 2.309%.
  assert.equal(row.input_cost, 43_302_060);
  assert.ok(1_000_000 / 43_302_060 < 0.05);
  assert.deepEqual(
    row.flags.filter((flag) => flag.message.includes("Insignia")),
    []
  );
  // Estamel Tharchon's Tag is 96% of the capital and keeps its market flags; the output keeps its note.
  assert.deepEqual(
    row.flags.map((flag) => [flag.code, flag.message]),
    [
      ["LOW_VOLUME", "Required input Estamel Tharchon's Tag: 28d average daily volume is below 100 units and 250m ISK."],
      ["WIDE_SPREAD", "Required input Estamel Tharchon's Tag: Sell/buy spread is above 50%."],
      ["NO_HISTORY", "Required input Estamel Tharchon's Tag: Market history has fewer than seven days."],
      ["CONTRACT_PRICED", outputMessage]
    ]
  );
  assert.equal(row.product_value_patient, 118_000_000);
  db.close();
});

test("each contract-priced cost leg at 5% or more gets its own CONTRACT_PRICED_INPUT, and two of them make the row suspicious", (t) => {
  atFixtureTime(t);
  const db = freshDb();
  seedIrisProbeLauncher(db);
  // 10 insignia (10M) and a launcher (20M): 33% and 67% of the capital.
  const both = seedOffer(db, caldariNavy, 9001, 500_000, 0, [17_637, 1], [
    [17_639, 10],
    [2083, 1]
  ]);
  // One insignia (1M) beside the launcher: 4.76%, under the threshold.
  const one = seedOffer(db, caldariNavy, 9002, 500_000, 0, [17_637, 1], [
    [17_639, 1],
    [2083, 1]
  ]);
  const bothRow = calculateOffer(db, both + SELL_VARIANT_OFFSET, sellRow);
  const oneRow = calculateOffer(db, one + SELL_VARIANT_OFFSET, sellRow);
  assert.ok(bothRow && oneRow);

  const launcherMessage =
    "Required input Prototype Iris Probe Launcher: No sell orders; priced from 7 public-contract asks (as of 2026-12-04), so it is bought through contracts.";
  assert.deepEqual(
    bothRow.flags.filter((flag) => flag.code === "CONTRACT_PRICED_INPUT").map((flag) => flag.message).sort(),
    [insigniaMessage, launcherMessage].sort()
  );
  // Before: one strong OFF_HUB naming both legs ("2 required inputs have cheapest sell orders
  // outside Jita 4-4"), which hid the row on its own.
  assert.equal(codes(bothRow.flags).includes("OFF_HUB"), false);
  assert.equal(codes(bothRow.flags).includes("THIN_BOOK"), false);
  assert.equal(bothRow.flags.some((flag) => flag.severity === "strong"), false);
  assert.equal(suspicious(bothRow.flags), true);

  assert.deepEqual(
    oneRow.flags.filter((flag) => flag.code === "CONTRACT_PRICED_INPUT").map((flag) => flag.message),
    [launcherMessage]
  );
  assert.equal(oneRow.flags.some((flag) => flag.message.includes("Insignia")), false);
  db.close();
});

test("a market cost leg with one sell order outside Jita 4-4 keeps THIN_BOOK and OFF_HUB", (t) => {
  atFixtureTime(t);
  const db = freshDb();
  seedType(db, 15_829, "Federation Navy Ion Blaster Cannon", [74, "Hybrid Weapon"], [7, "Module"], 20);
  seedType(db, 575, "Ion Blaster Cannon I", [74, "Hybrid Weapon"], [7, "Module"], 50);
  seedPrices(db, 15_829, { sellMin: 64_000_000, buyMax: 11_050_000, sellOrders: 5, buyOrders: 9, sellTopQtyShare: 0.1, sellMinAtJita44: 1 });
  seedBook(db, 15_829, "sell", [[7_478_871_699, 64_000_000, 1, ...jita], [7_178_646_072, 64_320_000, 2, ...jita]]);
  seedBook(db, 15_829, "buy", [[7_463_043_093, 11_050_000, 1, ...jita], [7_470_970_583, 11_040_000, 12, ...jita]]);
  seedHistory(db, 15_829, 0.25, 63_210_833.335, 64_320_000, 2);
  seedPrices(db, 575, { sellMin: 850_000, buyMax: 503_700, sellOrders: 1, buyOrders: 3, sellTopQtyShare: 1, sellMinAtJita44: 0 });
  seedBook(db, 575, "sell", [[7_429_309_881, 850_000, 1, 60_001_624, 30_000_197, 0]]);
  seedBook(db, 575, "buy", [[7_432_607_397, 503_700, 287, 1_044_752_365_771, 30_000_144, 0]]);
  seedHistory(db, 575, 1.21428571428571, 657_171.665, 980_240, 6);
  // The real offer with its other three legs left out: the cannon is 850,000 of 12,850,000 ISK, 6.6%.
  const offerId = seedOffer(db, transStellar, 3646, 30_000, 12_000_000, [15_829, 1], [[575, 1]]);
  const row = calculateOffer(db, offerId, allRows);
  assert.ok(row);
  const leg = row.flags.filter((flag) => flag.message.includes("Ion Blaster Cannon I:"));
  assert.deepEqual(
    leg.map((flag) => [flag.code, flag.severity, flag.message]),
    [
      ["LOW_VOLUME", "warn", "Required input Ion Blaster Cannon I: 28d average daily volume is below 100 units and 250m ISK."],
      ["THIN_BOOK", "warn", "Required input Ion Blaster Cannon I: Sell book is concentrated in very few orders."],
      ["WIDE_SPREAD", "warn", "Required input Ion Blaster Cannon I: Sell/buy spread is above 50%."],
      ["NO_HISTORY", "warn", "Required input Ion Blaster Cannon I: Market history has fewer than seven days."],
      ["OFF_HUB", "warn", "Required input Ion Blaster Cannon I: Cheapest sell order is not at Jita 4-4."]
    ]
  );
  assert.equal(codes(row.flags).includes("CONTRACT_PRICED_INPUT"), false);
  db.close();
});

test("the stored row carries CONTRACT_PRICED_INPUT, and Hide suspicious hides it on the cached and live paths", (t) => {
  atFixtureTime(t);
  const db = freshDb();
  const offerId = seedOffer(db, caldariNavy, 4318, 500_000, 0, [17_637, 1], [
    [17_244, 1],
    [17_639, 1]
  ]);
  recomputeAndPersist(db);
  const stored = db.prepare("SELECT warn_flag_count, strong_flag_count, is_suspicious, flags_json FROM calc WHERE offer_id=?").get(offerId + SELL_VARIANT_OFFSET) as
    | { warn_flag_count: number; strong_flag_count: number; is_suspicious: number; flags_json: string }
    | undefined;
  assert.ok(stored, "the (sell) row was not stored");
  // Before: 5 warnings (LOW_VOLUME, THIN_BOOK, NO_HISTORY, OFF_HUB, CONTRACT_PRICED).
  assert.deepEqual(
    { ...stored, flags_json: (JSON.parse(stored.flags_json) as QualityFlag[]).map((flag) => flag.code) },
    { warn_flag_count: 4, strong_flag_count: 0, is_suspicious: 1, flags_json: ["CONTRACT_PRICED_INPUT", "LOW_VOLUME", "NO_HISTORY", "CONTRACT_PRICED"] }
  );
  for (const extra of [{}, { runs: 1 }]) {
    const query = { ...sellRow, ...extra, hideSuspicious: true };
    assert.deepEqual(listOfferCalcs(db, query).map((row) => row.offer_id), []);
    const shown = listOfferCalcs(db, { ...query, hideSuspicious: false }).find((row) => row.offer_id === offerId + SELL_VARIANT_OFFSET);
    assert.ok(shown, JSON.stringify(extra));
    assert.equal(shown.flags.find((flag) => flag.code === "CONTRACT_PRICED_INPUT")?.message, insigniaMessage);
  }
  db.close();
});

// The insignia's own inputs, as lineQualityFlags builds them on the copy.
const insigniaInputs: FlagInputs = {
  productQty: 1,
  avgDailyVolume28d: null,
  historyDays: 0,
  medianPrice28d: null,
  sellMin: null,
  buyMax: null,
  sellOrderCount: 0,
  sellTopQtyShare: null,
  sellMinAtJita44: false,
  queueAheadQty: null
};

test("qualityFlags without sell orders drops the sell-order rules and keeps the history rules, for a cost leg", () => {
  // Before the contract-priced leg was marked: the sell-order rules read its empty prices row.
  assert.deepEqual(codes(qualityFlags(insigniaInputs)), ["LOW_VOLUME", "THIN_BOOK", "OFF_HUB", "NO_HISTORY"]);
  assert.deepEqual(codes(qualityFlags({ ...insigniaInputs, hasSellOrders: false })), ["LOW_VOLUME", "NO_HISTORY"]);
  // A contract-priced leg with market history: 1.5 units a day at a 1.2M median, 12 needed. LOW_VOLUME
  // and the plain SLOW_FILL (12 / 1.5 = 8 days of volume) read the history and still apply.
  const traded: FlagInputs = {
    ...insigniaInputs,
    productQty: 12,
    avgDailyVolume28d: 1.5,
    historyDays: 28,
    medianPrice28d: 1_200_000,
    hasSellOrders: false
  };
  assert.deepEqual(
    qualityFlags(traded).map((flag) => [flag.code, flag.severity]),
    [
      ["LOW_VOLUME", "warn"],
      ["SLOW_FILL", "warn"]
    ]
  );
  // The same leg with sell orders, all at one off-hub order, before the mark: THIN_BOOK and OFF_HUB too.
  assert.deepEqual(codes(qualityFlags({ ...traded, hasSellOrders: true })), ["LOW_VOLUME", "SLOW_FILL", "THIN_BOOK", "OFF_HUB"]);
});

test("suspicious() counts CONTRACT_PRICED_INPUT as one warning", () => {
  const input = contractPricedInputFlag("Required input Taisu Magdesh's Insignia", { ask_count: 3, updated_at: "2026-12-04T13:00:33.527Z" });
  assert.deepEqual(input, { code: "CONTRACT_PRICED_INPUT", severity: "warn", message: insigniaMessage });
  const output: QualityFlag = { code: "CONTRACT_PRICED", severity: "warn", message: outputMessage };
  const niche: QualityFlag = { code: "NICHE_DEMAND", severity: "warn", message: "Output Raven Navy Issue Blueprint: niche" };
  assert.equal(suspicious([input]), false);
  // NICHE_DEMAND is not counted, so it does not pair with the input flag.
  assert.equal(suspicious([input, niche]), false);
  // A contract-priced input on a contract-priced output: two warnings.
  assert.equal(suspicious([input, output]), true);
  assert.equal(suspicious([input, { ...input, message: "Required input Prototype Iris Probe Launcher: ..." }]), true);
});
