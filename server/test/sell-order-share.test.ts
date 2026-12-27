import "dotenv/config";
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { registerOfferRoutes } from "../src/api/offers.js";
import { canonicalOfferQuery } from "../src/api/query.js";
import { estimateDaysToFill, fillTheta, queueFillDays, sellOrderShareMax, sellOrderShareMin, sellOrderShareOrPrior } from "../src/calc/fill.js";
import { qualityFlags, type FlagInputs } from "../src/calc/flags.js";
import { sortBindings, sortExpr, sortValue } from "../src/calc/offer-sort.js";
import { saleSideForBasis, sellableLpPerDay, sideVolumeShare, type Basis, type OfferQuery } from "../src/calc/offer-types.js";
import { calculateOffer, listOfferCalcs, recomputeAndPersist } from "../src/calc/ratio.js";
import { migrate } from "../src/db.js";
import {
  fetchHistory,
  historyWindowDays,
  measureSellOrderShare,
  SELL_SHARE_MIN_DAYS,
  SELL_SHARE_MIN_SPREAD,
  type HistoryDay
} from "../src/fetchers/esi-history.js";
import { fetchPrices } from "../src/fetchers/esi-prices.js";
import { createLiveComputeBudget } from "../src/lib/client-budget.js";
import { PRICE_DAYS_KEPT, priceDaysReadSql, prunePriceDays, readPriceDays, recordPriceDay, utcDayOf, type PriceDay } from "../src/lib/price-days.js";
import { clearResponseCaches } from "../src/lib/response-cache.js";
import { readMaterializedResponse, responseCacheKey } from "../src/lib/response-materialize.js";
import { captureConsole } from "./test-output.js";

// The fill estimate and the ISK/hour cap used half of an item's daily volume for either side of
// the market. ESI publishes no split, but a trade executes at the standing order's price, so where
// a day's average trade price sits between that day's buy and sell price gives one. Surgical
// Warp Disrupt Probe, 28 days to 2026-12-05: 83.5% of its units traded at the sell-price level.

type Db = Database.Database;

const WINDOW_END = "2026-12-05";
/** The 28 days of the window ending at WINDOW_END, oldest first: 2026-11-08 to 2026-12-05. */
const windowDays = historyWindowDays(WINDOW_END);

function traded(date: string, average: number, volume: number): HistoryDay {
  return { average, date, highest: average, lowest: average, order_count: 1, volume };
}

function recorded(entries: Array<[string, number | null, number | null]>): Map<string, PriceDay> {
  return new Map(entries.map(([day, sellMin, buyMax]) => [day, { sellMin, buyMax }]));
}

/** The first `count` days of the window with a buy price of 100,000 and a sell price of 150,000. */
function wideBook(count: number): Map<string, PriceDay> {
  return recorded(windowDays.slice(0, count).map((day) => [day, 150_000, 100_000]));
}

test("the window is the 28 UTC days ending at its last day", () => {
  assert.equal(windowDays.length, 28);
  assert.equal(windowDays[0], "2026-11-08");
  assert.equal(windowDays[27], WINDOW_END);
});

test("a day's average at the sell price counts all of its units, at the buy price none, weighted by units", () => {
  const history = [
    ...windowDays.slice(0, 5).map((day) => traded(day, 150_000, 100)),
    // Sold into the buy order: 300 units, none of them bought from a sell order.
    traded(windowDays[5]!, 100_000, 300),
    // Halfway between the two prices: half of the 200 units.
    traded(windowDays[6]!, 125_000, 200)
  ];
  // 500 + 0 + 100 of 1,000 units. The mean of the seven day shares would be 0.79.
  assert.deepEqual(measureSellOrderShare(history, wideBook(7), WINDOW_END), { share: 0.6, days: 7 });
});

test("an average outside the two prices counts as the nearer one", () => {
  const history = [
    // Above the cheapest sell price (a dearer sell order was bought): all units.
    ...windowDays.slice(0, 4).map((day) => traded(day, 190_000, 10)),
    // Below the Jita buy price (a low buy order elsewhere in the region was filled): none.
    ...windowDays.slice(4, 8).map((day) => traded(day, 20_000, 10))
  ];
  assert.deepEqual(measureSellOrderShare(history, wideBook(8), WINDOW_END), { share: 0.5, days: 8 });
});

test("fewer than 7 counted days leaves the share unmeasured", () => {
  assert.equal(SELL_SHARE_MIN_DAYS, 7);
  const sixDays = windowDays.slice(0, 6).map((day) => traded(day, 150_000, 100));
  assert.deepEqual(measureSellOrderShare(sixDays, wideBook(6), WINDOW_END), { share: null, days: 6 });
  // Seven days of trades, six of recorded prices: the same.
  const sevenDays = windowDays.slice(0, 7).map((day) => traded(day, 150_000, 100));
  assert.deepEqual(measureSellOrderShare(sevenDays, wideBook(6), WINDOW_END), { share: null, days: 6 });
  assert.deepEqual(measureSellOrderShare(sevenDays, wideBook(7), WINDOW_END), { share: sellOrderShareMax, days: 7 });
  assert.deepEqual(measureSellOrderShare([], wideBook(28), WINDOW_END), { share: null, days: 0 });
});

test("a day counts only with trades and a buy and a sell price at least 10% apart", () => {
  assert.equal(SELL_SHARE_MIN_SPREAD, 0.1);
  const seven = windowDays.slice(0, 7).map((day) => traded(day, 150_000, 100));
  const withEighth = (day: HistoryDay, prices: [number | null, number | null]) =>
    measureSellOrderShare([...seven, day], new Map([...wideBook(7), [day.date, { sellMin: prices[0], buyMax: prices[1] }]]), WINDOW_END);
  const eighth = windowDays[7]!;

  // An eighth day at the buy price, with a gap of 11%: counted, and it pulls the share down.
  assert.deepEqual(withEighth(traded(eighth, 89_000, 700), [100_000, 89_000]), { share: 0.5, days: 8 });
  // The same day with a gap of 9%: not counted.
  assert.deepEqual(withEighth(traded(eighth, 91_000, 700), [100_000, 91_000]), { share: sellOrderShareMax, days: 7 });
  // Buy price at or above the sell price (the buy order is in another station).
  assert.deepEqual(withEighth(traded(eighth, 100_000, 700), [100_000, 100_000]), { share: sellOrderShareMax, days: 7 });
  assert.deepEqual(withEighth(traded(eighth, 100_000, 700), [100_000, 120_000]), { share: sellOrderShareMax, days: 7 });
  // One side of the book never seen that day.
  assert.deepEqual(withEighth(traded(eighth, 100_000, 700), [150_000, null]), { share: sellOrderShareMax, days: 7 });
  assert.deepEqual(withEighth(traded(eighth, 100_000, 700), [null, 100_000]), { share: sellOrderShareMax, days: 7 });
  assert.deepEqual(withEighth(traded(eighth, 100_000, 700), [150_000, 0]), { share: sellOrderShareMax, days: 7 });
  // No units, or no average price.
  assert.deepEqual(withEighth(traded(eighth, 100_000, 0), [150_000, 100_000]), { share: sellOrderShareMax, days: 7 });
  assert.deepEqual(withEighth(traded(eighth, 0, 700), [150_000, 100_000]), { share: sellOrderShareMax, days: 7 });
  // The day before the window and the day after it.
  assert.deepEqual(withEighth(traded("2026-11-07", 100_000, 700), [150_000, 100_000]), { share: sellOrderShareMax, days: 7 });
  assert.deepEqual(withEighth(traded("2026-12-06", 100_000, 700), [150_000, 100_000]), { share: sellOrderShareMax, days: 7 });
});

test("a measured share stays between 5% and 95%", () => {
  assert.equal(sellOrderShareMin, 0.05);
  assert.equal(sellOrderShareMax, 0.95);
  const allAt = (price: number) =>
    measureSellOrderShare(
      windowDays.map((day) => traded(day, price, 50)),
      wideBook(28),
      WINDOW_END
    );
  assert.deepEqual(allAt(150_000), { share: 0.95, days: 28 });
  assert.deepEqual(allAt(100_000), { share: 0.05, days: 28 });
});

test("the history table refuses a share outside those bounds", () => {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO types(type_id, name) VALUES (1, 'Item')").run();
  const store = (share: number | null) =>
    db.prepare("INSERT OR REPLACE INTO history(type_id, avg_daily_volume_28d, days, sell_order_share_28d, sell_share_days) VALUES (1, 10, 28, ?, 7)").run(share);
  for (const share of [null, 0.05, 0.5, 0.95]) assert.doesNotThrow(() => store(share), String(share));
  for (const share of [0, 0.049, 0.951, 1, -0.2, 3]) assert.throws(() => store(share), /CHECK constraint failed/, String(share));
  db.close();
});

test("migration adds the share columns to an existing history table and keeps its rows unmeasured", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE types(type_id INTEGER PRIMARY KEY, name TEXT NOT NULL, group_id INTEGER, group_name TEXT, volume REAL, packaged_volume REAL);
    INSERT INTO types(type_id, name) VALUES (34, 'Tritanium');
    CREATE TABLE history(
      type_id INTEGER PRIMARY KEY,
      avg_daily_volume_28d REAL,
      median_price_28d REAL,
      max_price_28d REAL,
      days INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT,
      FOREIGN KEY(type_id) REFERENCES types(type_id)
    );
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (34, 5866071231.3, 4.085, 4.33, 28, '2026-12-06T12:17:00.014Z');
  `);

  migrate(db);
  migrate(db);

  assert.deepEqual(db.prepare("SELECT type_id, avg_daily_volume_28d, days, sell_order_share_28d, sell_share_days FROM history").all(), [
    { type_id: 34, avg_daily_volume_28d: 5866071231.3, days: 28, sell_order_share_28d: null, sell_share_days: 0 }
  ]);
  assert.throws(() => db.prepare("UPDATE history SET sell_order_share_28d=0.99").run(), /CHECK constraint failed/);
  assert.equal(db.prepare("SELECT count(*) FROM price_days").pluck().get(), 0);
  db.close();
});

function priceDaysDb(): Db {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO types(type_id, name) VALUES (10, 'Offer output'), (20, 'Killmail fit module')").run();
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (1, 10, 'PRODUCT')").run();
  return db;
}

test("a day's recorded price is the mean of that day's samples, per side", () => {
  const db = priceDaysDb();
  recordPriceDay(db, 10, "2026-12-05", 100, 80);
  recordPriceDay(db, 10, "2026-12-05", 120, 90);
  // A fetch that saw no sell order adds nothing to the sell side.
  recordPriceDay(db, 10, "2026-12-05", null, 70);
  recordPriceDay(db, 10, "2026-12-06", 200, null);
  // No order on either side: no row.
  recordPriceDay(db, 10, "2026-12-07", null, null);
  // A type with no LP-offer role (the cold run also prices killmail fit types): no row.
  recordPriceDay(db, 20, "2026-12-05", 5, 4);

  assert.deepEqual(db.prepare("SELECT * FROM price_days ORDER BY day, type_id").all(), [
    { day: "2026-12-05", type_id: 10, sell_min_sum: 220, sell_min_samples: 2, buy_max_sum: 240, buy_max_samples: 3 },
    { day: "2026-12-06", type_id: 10, sell_min_sum: 200, sell_min_samples: 1, buy_max_sum: 0, buy_max_samples: 0 }
  ]);
  assert.deepEqual(
    readPriceDays(db, 10, ["2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07"]),
    new Map<string, PriceDay>([
      ["2026-12-05", { sellMin: 110, buyMax: 80 }],
      ["2026-12-06", { sellMin: 200, buyMax: null }]
    ])
  );
  assert.deepEqual(readPriceDays(db, 10, ["2026-12-06"]), new Map([["2026-12-06", { sellMin: 200, buyMax: null }]]));
  assert.deepEqual(readPriceDays(db, 10, []), new Map());
  assert.deepEqual(readPriceDays(db, 20, ["2026-12-05"]), new Map());

  assert.equal(prunePriceDays(db, "2026-12-06"), 1);
  assert.deepEqual(db.prepare("SELECT day FROM price_days").pluck().all(), ["2026-12-06"]);

  assert.equal(utcDayOf("2026-12-06T16:53:03.382Z"), "2026-12-06");
  assert.throws(() => utcDayOf("now"), /not an ISO timestamp/);
  db.close();
});

test("reading a type's price days seeks the key once per day", () => {
  const db = priceDaysDb();
  const plan = (db.prepare(`EXPLAIN QUERY PLAN ${priceDaysReadSql(28)}`).all(10, ...windowDays) as Array<{ detail: string }>).map(
    (step) => step.detail
  );
  assert.deepEqual(plan, ["SEARCH price_days USING PRIMARY KEY (day=? AND type_id=?)"]);
  db.close();
});

const testAppUrl = process.env.APP_URL?.trim() || "https://app.example.test";

/** Runs `work` with ESI answered by `respond` and the contact settings the ESI client requires. */
async function withEsi<T>(respond: (url: URL) => Response, work: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => respond(new URL(String(input)));
  try {
    return await work();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalContactEmail === undefined) delete process.env.CONTACT_EMAIL;
    else process.env.CONTACT_EMAIL = originalContactEmail;
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
  }
}

function esiJson(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { expires: new Date(Date.now() + 60_000).toUTCString(), ...headers } });
}

test("each price run adds one sample of the type's buy and sell price to the current day", async (t) => {
  captureConsole(t, "log");
  const db = priceDaysDb();
  const order = (orderId: number, price: number, extra: Record<string, unknown>) => ({
    order_id: orderId,
    price,
    type_id: 10,
    volume_remain: 5,
    location_id: 60003760,
    system_id: 30000142,
    ...extra
  });
  const orders = [
    order(1, 150_000, {}),
    // The cheapest sell order in the region is not at Jita 4-4.
    order(2, 140_000, { location_id: 60000004, system_id: 30002780 }),
    order(3, 100_000, { is_buy_order: true, range: "station" }),
    // A higher buy order a seller at Jita 4-4 cannot fill.
    order(4, 120_000, { is_buy_order: true, range: "station", location_id: 60000004, system_id: 30002780 })
  ];

  await withEsi(
    () => esiJson(orders, { "x-pages": "1" }),
    async () => {
      assert.equal(await fetchPrices(db, "cold", 1), 1);
      const price = db.prepare("SELECT sell_min, buy_max, updated_at FROM prices WHERE type_id=10").get() as {
        sell_min: number;
        buy_max: number;
        updated_at: string;
      };
      assert.deepEqual([price.sell_min, price.buy_max], [140_000, 100_000]);
      assert.deepEqual(db.prepare("SELECT * FROM price_days").all(), [
        { day: utcDayOf(price.updated_at), type_id: 10, sell_min_sum: 140_000, sell_min_samples: 1, buy_max_sum: 100_000, buy_max_samples: 1 }
      ]);

      assert.equal(await fetchPrices(db, "cold", 1), 1);
      const samples = db.prepare("SELECT sum(sell_min_sum) AS sell, sum(sell_min_samples) AS n, sum(buy_max_sum) AS buy FROM price_days").get();
      assert.deepEqual(samples, { sell: 280_000, n: 2, buy: 200_000 });
    }
  );
  db.close();
});

test("the history run stores each type's measured share and drops price days it no longer reads", async (t) => {
  const logs = captureConsole(t, "log");
  const db = priceDaysDb();
  db.prepare("INSERT INTO types(type_id, name) VALUES (12, 'Thinly traded output')").run();
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (2, 12, 'PRODUCT')").run();

  // Type 10: nine trading days. Six at the sell price, two at the buy price, and one on a day
  // whose recorded prices are 5% apart, which does not count.
  const history10 = [
    ...windowDays.slice(0, 6).map((day) => traded(day, 150_000, 100)),
    traded(windowDays[6]!, 100_000, 150),
    traded(windowDays[7]!, 100_000, 50),
    traded(windowDays[8]!, 100_000, 4_000)
  ];
  for (const day of windowDays.slice(0, 8)) {
    recordPriceDay(db, 10, day, 149_000, 99_000);
    recordPriceDay(db, 10, day, 151_000, 101_000);
  }
  recordPriceDay(db, 10, windowDays[8]!, 100_000, 95_000);
  // Type 12: three trading days, all with prices.
  const history12 = windowDays.slice(0, 3).map((day) => traded(day, 150_000, 10));
  for (const day of windowDays.slice(0, 3)) recordPriceDay(db, 12, day, 150_000, 100_000);
  // Days before the 35 the table keeps, and the first kept day.
  assert.equal(PRICE_DAYS_KEPT, 35);
  recordPriceDay(db, 10, "2026-10-01", 1, 1);
  recordPriceDay(db, 10, "2026-10-31", 1, 1);
  recordPriceDay(db, 10, "2026-11-01", 1, 1);
  // Today's sample, after the window.
  recordPriceDay(db, 10, "2026-12-06", 150_000, 100_000);

  await withEsi(
    (url) => esiJson(url.searchParams.get("type_id") === "10" ? history10 : history12),
    async () => {
      assert.equal(await fetchHistory(db, undefined, { now: () => new Date("2026-12-06T12:17:00Z") }), 2);
    }
  );

  assert.deepEqual(db.prepare("SELECT type_id, days, sell_order_share_28d, sell_share_days FROM history ORDER BY type_id").all(), [
    // 600 of the 800 units on the eight counted days.
    { type_id: 10, days: 9, sell_order_share_28d: 0.75, sell_share_days: 8 },
    { type_id: 12, days: 3, sell_order_share_28d: null, sell_share_days: 3 }
  ]);
  assert.deepEqual(db.prepare("SELECT DISTINCT day FROM price_days WHERE day < '2026-11-08' OR day > ? ORDER BY day").pluck().all(WINDOW_END), [
    "2026-11-01",
    "2026-12-06"
  ]);
  assert.equal(db.prepare("SELECT count(*) FROM price_days WHERE day >= '2026-11-08' AND day <= ?").pluck().get(WINDOW_END), 12);

  const shares = logs.events().filter((event) => event.event === "sell_order_shares");
  assert.deepEqual(shares, [
    { component: "fetcher", fetcher: "esi-history", event: "sell_order_shares", window_end: WINDOW_END, types: 2, measured: 1, pruned_price_day_rows: 2 }
  ]);
  db.close();
});

test("the fill estimate uses the share it is given and refuses one that is not a share", () => {
  const book = [{ price: 100, qty: 321, location_id: 1 }];
  const half = estimateDaysToFill(book, 100, 100, 436.57, fillTheta);
  const measured = estimateDaysToFill(book, 100, 100, 436.57, 0.835);
  assert.equal(half.sellRatePerDay, 0.5 * 436.57);
  assert.equal(half.daysToFill, 421 / (0.5 * 436.57));
  assert.equal(measured.sellRatePerDay, 0.835 * 436.57);
  assert.equal(measured.daysToFill, 421 / (0.835 * 436.57));
  assert.equal(queueFillDays(321, 100, 436.57, 0.835), 421 / (0.835 * 436.57));

  assert.equal(sellOrderShareOrPrior(null), 0.5);
  assert.equal(sellOrderShareOrPrior(undefined), 0.5);
  assert.equal(sellOrderShareOrPrior(0.835), 0.835);

  for (const share of [0, -0.1, 1.01, Number.NaN]) {
    assert.throws(() => estimateDaysToFill(book, 100, 100, 436.57, share), RangeError, String(share));
    assert.throws(() => queueFillDays(321, 100, 436.57, share), RangeError, String(share));
    assert.throws(() => sellableLpPerDay(150, 100 / 436.57, share), RangeError, String(share));
  }
});

test("the slow-fill warning follows the measured share", () => {
  const output: FlagInputs = {
    productQty: 1_000,
    avgDailyVolume28d: 200,
    historyDays: 28,
    medianPrice28d: 5_000_000,
    sellMin: 5_000_000,
    buyMax: 4_500_000,
    sellOrderCount: 30,
    sellTopQtyShare: 0.1,
    sellMinAtJita44: true,
    queueAheadQty: 0
  };
  const slowFill = (sellOrderShare?: number | null) =>
    qualityFlags({ ...output, sellOrderShare }).find((flag) => flag.code === "SLOW_FILL")?.severity ?? null;
  // 1,000 units against half of 200 a day: 10 days.
  assert.equal(slowFill(), "warn");
  assert.equal(slowFill(null), "warn");
  // Against 90% of it: 5.6 days.
  assert.equal(slowFill(0.9), null);
  // Against 5% of it: 100 days.
  assert.equal(slowFill(0.05), "strong");
});

test("the row's way of selling decides which share of the volume it can take", () => {
  assert.equal(saleSideForBasis(10, 12, "best"), "patient");
  assert.equal(saleSideForBasis(12, 10, "best"), "instant");
  assert.equal(saleSideForBasis(10, 10, "best"), "instant");
  assert.equal(saleSideForBasis(null, 10, "best"), "patient");
  assert.equal(saleSideForBasis(10, null, "best"), "instant");
  assert.equal(saleSideForBasis(null, null, "best"), null);
  assert.equal(saleSideForBasis(12, 10, "patientSell"), "patient");
  assert.equal(saleSideForBasis(12, null, "patientSell"), null);
  assert.equal(saleSideForBasis(10, 12, "instantSell"), "instant");
  assert.equal(saleSideForBasis(null, 12, "instantSell"), null);

  assert.equal(sideVolumeShare("patient", 0.835), 0.835);
  assert.equal(sideVolumeShare("instant", 0.835), 1 - 0.835);
  assert.equal(sideVolumeShare(null, 0.835), 0.835);
  // Not measured: half on either side, as before.
  assert.equal(sideVolumeShare("patient", null), 0.5);
  assert.equal(sideVolumeShare("instant", null), 0.5);
});

const CORP = 1000035;

interface ItemSpec {
  offerId: number;
  typeId: number;
  name: string;
  lpCost: number;
  iskCost: number;
  quantity: number;
  sell: number;
  buy: number;
  /** Units in the sell book, small enough that no row gets SLOW_FILL at its share. */
  bookQty: number;
  volume: number;
  /** Measured sell-order share, or null for an item that is not measured. */
  share: number | null;
}

// Fees at the defaults are 7.5% sales tax and a 3% broker fee, so a sell-order listing nets
// 89.5% of the sell price and a sale into buy orders 92.5% of the buy price.
//   Surgical Probe      listing 35,467 ISK/LP, buy orders 30,500: best is the listing.
//   Amulet Gamma        not measured.
//   Steel Plates        listing 3,270, buy orders 3,188: best is the listing, and 20% is its share.
//   Tight Spread Module listing 8,950, buy orders 9,158: best is the sale into buy orders, 70%.
const items: ItemSpec[] = [
  { offerId: 1, typeId: 1001, name: "Surgical Probe", lpCost: 150, iskCost: 50_000, quantity: 100, sell: 60_000, buy: 50_000, bookQty: 200, volume: 436.57, share: 0.835 },
  { offerId: 2, typeId: 1002, name: "Amulet Gamma", lpCost: 15_000, iskCost: 15_000_000, quantity: 1, sell: 75_000_000, buy: 70_000_000, bookQty: 20, volume: 52, share: null },
  { offerId: 3, typeId: 1003, name: "Steel Plates", lpCost: 21_600, iskCost: 14_400_000, quantity: 1, sell: 95_000_000, buy: 90_000_000, bookQty: 2, volume: 4, share: 0.2 },
  { offerId: 4, typeId: 1004, name: "Tight Spread Module", lpCost: 10_000, iskCost: 0, quantity: 1, sell: 100_000_000, buy: 99_000_000, bookQty: 5, volume: 20, share: 0.3 }
];

function seeded(): Db {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_lp_store) VALUES (?, 'Caldari Navy', 'HIGHSEC', 'STANDARD', 1)").run(CORP);
  const book = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (?, ?, 0, ?, ?, ?, 60003760, 30000142, 1)
  `);
  for (const item of items) {
    db.prepare("INSERT INTO types(type_id, name, packaged_volume) VALUES (?, ?, 1)").run(item.typeId, item.name);
    db.prepare("INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (?, ?, ?, ?, 'now', '{}')").run(
      item.offerId,
      CORP,
      item.lpCost,
      item.iskCost
    );
    db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, ?, ?)").run(item.offerId, item.typeId, item.quantity);
    db.prepare(`
      INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
      VALUES (?, ?, ?, 30, 30, 0.1, 1)
    `).run(item.typeId, item.sell, item.buy);
    book.run(item.typeId, "sell", item.typeId * 10 + 1, item.sell, item.bookQty);
    book.run(item.typeId, "buy", item.typeId * 10 + 2, item.buy, 1_000_000);
    db.prepare(`
      INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at, sell_order_share_28d, sell_share_days)
      VALUES (?, ?, ?, ?, 28, 'now', ?, ?)
    `).run(item.typeId, item.volume, item.sell, item.sell, item.share, item.share === null ? 0 : 28);
  }
  recomputeAndPersist(db);
  return db;
}

const bases: Basis[] = ["best", "instantSell", "patientSell"];

test("a row is computed with its output's measured share, and with half when there is none", () => {
  const db = seeded();
  const offer = (offerId: number, query: OfferQuery = {}) => {
    const row = calculateOffer(db, offerId, { lpPerHour: 30_000, ...query });
    assert.ok(row, `offer ${offerId}`);
    return row;
  };

  // The probe: 200 units listed ahead of 100, bought at 83.5% of 436.57 a day.
  const probe = offer(1);
  assert.equal(probe.sell_order_share, 0.835);
  assert.equal(probe.days_to_fill, (200 + 100) / (0.835 * 436.57));
  assert.ok((probe.isk_per_lp_patient ?? 0) > (probe.isk_per_lp_instant ?? 0), "the probe's best ratio is the listing");
  assert.equal(probe.sellable_volume_share, 0.835);
  assert.equal(probe.sellable_lp_per_day, (150 * 0.835) / (100 / 436.57));
  assert.equal(probe.isk_per_hour, (probe.isk_per_lp as number) * (probe.sellable_lp_per_day as number));
  assert.equal(offer(1, { basis: "patientSell" }).sellable_volume_share, 0.835);
  // Sold into buy orders it gets the rest of the volume.
  const probeInstant = offer(1, { basis: "instantSell" });
  assert.equal(probeInstant.sell_order_share, 0.835);
  assert.equal(probeInstant.sellable_volume_share, 1 - 0.835);
  assert.equal(probeInstant.sellable_lp_per_day, (150 * (1 - 0.835)) / (100 / 436.57));
  assert.equal(probeInstant.days_to_fill, probe.days_to_fill, "the fill estimate is the listing's on every basis");

  // Not measured: half on every basis, the figures of before.
  for (const basis of bases) {
    const implant = offer(2, { basis });
    assert.equal(implant.sell_order_share, null, basis);
    assert.equal(implant.sellable_volume_share, 0.5, basis);
    assert.equal(implant.sellable_lp_per_day, 390_000, basis);
    assert.equal(implant.days_to_fill, (20 + 1) / (0.5 * 52), basis);
  }

  // Best is the sale into buy orders: 70% of 20 a day at 10,000 LP each.
  const tight = offer(4);
  assert.ok((tight.isk_per_lp_instant ?? 0) > (tight.isk_per_lp_patient ?? 0), "the tight module's best ratio is the buy-order sale");
  assert.equal(tight.sellable_volume_share, 1 - 0.3);
  assert.equal(tight.sellable_lp_per_day, (10_000 * (1 - 0.3)) / (1 / 20));
  assert.equal(offer(4, { basis: "patientSell" }).sellable_volume_share, 0.3);
  assert.equal(offer(4, { basis: "patientSell" }).sellable_lp_per_day, (10_000 * 0.3) / (1 / 20));

  // Realistic patient discounts the listing by its fill time: a faster fill keeps more of it.
  const realistic = offer(1, { realisticPatient: true });
  db.prepare("UPDATE history SET sell_order_share_28d=NULL WHERE type_id=1001").run();
  const realisticAtHalf = calculateOffer(db, 1, { lpPerHour: 30_000, realisticPatient: true });
  assert.ok(realisticAtHalf);
  assert.equal(realisticAtHalf.days_to_fill, (200 + 100) / (0.5 * 436.57));
  assert.ok(
    (realistic.isk_per_lp_patient as number) > (realisticAtHalf.isk_per_lp_patient as number),
    `${realistic.isk_per_lp_patient} at 83.5% vs ${realisticAtHalf.isk_per_lp_patient} at half`
  );

  db.close();
});

test("the stored rows, the SQL ISK/hour sort and the live rows agree on the share, on every basis", () => {
  const db = seeded();
  assert.deepEqual(
    db.prepare("SELECT offer_id, sell_order_share FROM calc ORDER BY offer_id").all(),
    items.map((item) => ({ offer_id: item.offerId, sell_order_share: item.share }))
  );

  for (const basis of bases) {
    for (const lpPerHour of [100, 30_000, 500_000]) {
      const sqlValues = new Map(
        (
          db
            .prepare(`SELECT calc.offer_id, (${sortExpr("iskPerHour", basis)}) AS value FROM calc JOIN offers o ON o.offer_id=calc.offer_id`)
            .all(...sortBindings("iskPerHour", lpPerHour)) as Array<{ offer_id: number; value: number | null }>
        ).map((entry) => [entry.offer_id, entry.value])
      );
      const live = listOfferCalcs(db, { hideSuspicious: false, sortBy: "iskPerHour", basis, lpPerHour, runs: 1 });
      const cached = listOfferCalcs(db, { hideSuspicious: false, sortBy: "iskPerHour", basis, lpPerHour });
      assert.equal(live.length, 4);
      assert.deepEqual(
        cached.map((row) => row.offer_name),
        live.map((row) => row.offer_name),
        `${basis} ${lpPerHour}: cached order vs live order`
      );
      for (const row of live) {
        const label = `${row.offer_name} ${basis} ${lpPerHour}`;
        assert.ok(typeof row.isk_per_hour === "number", label);
        assert.equal(sqlValues.get(row.offer_id), row.isk_per_hour, `${label}: SQL sort value vs the row`);
        assert.equal(sortValue(row, "iskPerHour", basis, lpPerHour), row.isk_per_hour, `${label}: JS sort value vs the row`);
      }
    }
  }

  // The LP/day sort reads the same share: its SQL value and its JS value are the row's figure.
  for (const basis of bases) {
    const sqlValues = new Map(
      (
        db
          .prepare(`SELECT calc.offer_id, (${sortExpr("lpPerDay", basis)}) AS value FROM calc JOIN offers o ON o.offer_id=calc.offer_id`)
          .all() as Array<{ offer_id: number; value: number | null }>
      ).map((entry) => [entry.offer_id, entry.value])
    );
    const live = listOfferCalcs(db, { hideSuspicious: false, sortBy: "lpPerDay", basis, runs: 1 });
    const cached = listOfferCalcs(db, { hideSuspicious: false, sortBy: "lpPerDay", basis });
    assert.deepEqual(
      live.map((row) => row.offer_name),
      ["Amulet Gamma", "Tight Spread Module", "Steel Plates", "Surgical Probe"],
      `${basis}: LP/day order`
    );
    assert.deepEqual(
      cached.map((row) => row.offer_name),
      live.map((row) => row.offer_name),
      `${basis}: cached LP/day order vs live`
    );
    for (const row of live) {
      const label = `${row.offer_name} ${basis} LP/day`;
      assert.ok(typeof row.sellable_lp_per_day === "number", label);
      assert.equal(sqlValues.get(row.offer_id), row.sellable_lp_per_day, `${label}: SQL sort value vs the row`);
      assert.equal(sortValue(row, "lpPerDay", basis, 30_000), row.sellable_lp_per_day, `${label}: JS sort value vs the row`);
    }
  }

  // At 500,000 LP/hour every row is capped, so the order is the order of a day of sales, and
  // the side matters: the plates take 17,280 LP a day as a listing and 69,120 into buy orders.
  const names = (basis: Basis) => listOfferCalcs(db, { hideSuspicious: false, sortBy: "iskPerHour", basis, lpPerHour: 500_000 }).map((row) => row.offer_name);
  assert.deepEqual(names("patientSell"), ["Amulet Gamma", "Tight Spread Module", "Steel Plates", "Surgical Probe"]);
  assert.deepEqual(names("instantSell"), ["Amulet Gamma", "Tight Spread Module", "Steel Plates", "Surgical Probe"]);
  const platesLpPerDay = (basis: Basis) => calculateOffer(db, 3, { basis })?.sellable_lp_per_day;
  assert.equal(platesLpPerDay("patientSell"), (21_600 * 0.2) / (1 / 4));
  assert.equal(platesLpPerDay("instantSell"), (21_600 * (1 - 0.2)) / (1 / 4));

  db.close();
});

test("the materialized lists and the routes carry the share fields of the live rows", async () => {
  clearResponseCaches();
  const db = seeded();
  type Row = {
    offer_name: string;
    isk_per_hour: number | null;
    sellable_lp_per_day: number | null;
    sell_order_share: number | null;
    sellable_volume_share: number;
    days_to_fill: number | null;
  };
  const fields = (rows: Row[]) =>
    rows.map((row) => [row.offer_name, row.isk_per_hour, row.sellable_lp_per_day, row.sell_order_share, row.sellable_volume_share, row.days_to_fill]);

  for (const query of [{ sortBy: "iskPerHour" }, { sortBy: "instant" }, { sortBy: "patient" }] as OfferQuery[]) {
    const stored = readMaterializedResponse(db, responseCacheKey("/api/offers/top", canonicalOfferQuery(query)));
    assert.ok(stored, `the recompute materializes ${query.sortBy}`);
    const rows = (JSON.parse(stored.body.toString("utf8")) as { rows: Row[] }).rows;
    const live = listOfferCalcs(db, { hideSuspicious: true, lpPerHour: 30_000, runs: 1, ...query }) as unknown as Row[];
    assert.equal(rows.length, 4);
    assert.deepEqual(fields(rows), fields(live), String(query.sortBy));
  }

  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  const list = async (url: string): Promise<Map<string, Row>> => {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200, url);
    return new Map((response.json() as { rows: Row[] }).rows.map((row) => [row.offer_name, row]));
  };
  const shares = (rows: Map<string, Row>, name: string) => [rows.get(name)?.sell_order_share, rows.get(name)?.sellable_volume_share];

  const best = await list("/api/offers/top");
  assert.deepEqual(shares(best, "Surgical Probe"), [0.835, 0.835]);
  assert.deepEqual(shares(best, "Amulet Gamma"), [null, 0.5]);
  assert.deepEqual(shares(best, "Steel Plates"), [0.2, 0.2]);
  assert.deepEqual(shares(best, "Tight Spread Module"), [0.3, 1 - 0.3]);
  const instant = await list("/api/offers/top?basis=instantSell");
  assert.deepEqual(shares(instant, "Surgical Probe"), [0.835, 1 - 0.835]);
  assert.deepEqual(shares(instant, "Amulet Gamma"), [null, 0.5]);
  const patient = await list("/api/offers/top?basis=patientSell");
  assert.deepEqual(shares(patient, "Tight Spread Module"), [0.3, 0.3]);
  for (const rows of [best, instant, patient]) {
    for (const row of rows.values()) {
      assert.equal(row.isk_per_hour, (row as unknown as { isk_per_lp: number }).isk_per_lp * Math.min(30_000, row.sellable_lp_per_day as number), row.offer_name);
    }
  }

  const detail = (await app.inject("/api/offers/1")).json() as Row;
  assert.equal(detail.sell_order_share, 0.835);
  assert.equal(detail.sellable_volume_share, 0.835);
  assert.equal(detail.days_to_fill, (200 + 100) / (0.835 * 436.57));

  await app.close();
  db.close();
});
