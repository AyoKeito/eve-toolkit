import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { migrate } from "../src/db.js";
import { registerCorpRoutes } from "../src/api/corp.js";
import { registerOfferRoutes } from "../src/api/offers.js";
import { canonicalOfferQuery } from "../src/api/query.js";
import { calculateOffer, listOfferCalcs, recomputeAndPersist } from "../src/calc/ratio.js";
import { offerOrderBySql, sortBindings, sortExpr, sortLpPerHour, sortValue } from "../src/calc/offer-sort.js";
import { iskPerHour, sellableLpPerDay, type Basis, type OfferQuery } from "../src/calc/offer-types.js";
import { createLiveComputeBudget } from "../src/lib/client-budget.js";
import { clearResponseCaches } from "../src/lib/response-cache.js";
import { applyLpPerHour, readMaterializedResponse, responseCacheKey } from "../src/lib/response-materialize.js";

// ISK/hour is the basis ratio times the LP an hour of play can sell: the LP/hour rate, or the LP
// a day whose output the market takes when that is lower. Before, it was ratio x rate on every
// row: 1,062,790,000 ISK/hour for an offer whose market takes the output of 327 LP a day.

type Db = Database.Database;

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
  /** Units in the sell book: small enough for the listing to fill within a week (no SLOW_FILL). */
  bookQty: number;
  /** 28-day average daily volume, or null for an item without market history. */
  volume: number | null;
}

// LP a day the market takes = LP cost x half the daily volume / units per run.
//   Surgical Probe   150 x 0.5 x 436.57 / 100 =     327.4275
//   Amulet Gamma  15,000 x 0.5 x 52     / 1   = 390,000
//   Steel Plates  21,600 x 0.5 x 4      / 1   =  43,200
// The probe has ten times the ISK/LP of the other two.
const items: ItemSpec[] = [
  { offerId: 1, typeId: 1001, name: "Surgical Probe", lpCost: 150, iskCost: 50_000, quantity: 100, sell: 60_000, buy: 50_000, bookQty: 200, volume: 436.57 },
  { offerId: 2, typeId: 1002, name: "Amulet Gamma", lpCost: 15_000, iskCost: 15_000_000, quantity: 1, sell: 75_000_000, buy: 70_000_000, bookQty: 20, volume: 52 },
  { offerId: 3, typeId: 1003, name: "Steel Plates", lpCost: 21_600, iskCost: 14_400_000, quantity: 1, sell: 95_000_000, buy: 90_000_000, bookQty: 5, volume: 4 },
  { offerId: 4, typeId: 1004, name: "Unlisted Module", lpCost: 1_000, iskCost: 0, quantity: 1, sell: 5_000_000, buy: 4_000_000, bookQty: 5, volume: null }
];

function seeded(specs: ItemSpec[] = items): Db {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_lp_store) VALUES (?, 'Caldari Navy', 'HIGHSEC', 'STANDARD', 1)").run(CORP);
  const book = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (?, ?, 0, ?, ?, ?, 60003760, 30000142, 1)
  `);
  for (const item of specs) {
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
    if (item.volume !== null) {
      db.prepare(`
        INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
        VALUES (?, ?, ?, ?, 28, 'now')
      `).run(item.typeId, item.volume, item.sell, item.sell);
    }
  }
  recomputeAndPersist(db);
  return db;
}

function names(rows: Array<{ offer_name: string }>): string[] {
  return rows.map((row) => row.offer_name);
}

function assertClose(actual: number | null | undefined, expected: number, label: string): void {
  assert.ok(typeof actual === "number" && Math.abs(actual - expected) <= Math.abs(expected) * 1e-9, `${label}: ${actual} vs ${expected}`);
}

const byRatio = ["Surgical Probe", "Amulet Gamma", "Steel Plates"];
const byHourAt30k = ["Amulet Gamma", "Steel Plates", "Surgical Probe"];

test("sellableLpPerDay is the LP cost of the units one side of the market trades in a day", () => {
  assertClose(sellableLpPerDay(150, 100 / 436.57, 0.5), 327.4275, "150 LP for 100 units, 436.57 units a day");
  // Ten runs cost ten times the LP and hold ten times the units: the same LP a day.
  assertClose(sellableLpPerDay(1_500, 1_000 / 436.57, 0.5), 327.4275, "ten runs");
  assert.equal(sellableLpPerDay(15_000, 1 / 52, 0.5), 390_000);
  assert.equal(sellableLpPerDay(150, null, 0.5), null, "no volume history");
  assert.equal(sellableLpPerDay(150, 0, 0.5), null);
  assert.equal(sellableLpPerDay(0, 1, 0.5), null, "an offer that costs no LP");
});

test("iskPerHour counts the LP/hour rate, or a day of sales when that is less", () => {
  // One hour of LP is more than the market takes in a day: the day of sales counts.
  assert.equal(iskPerHour(35_000, 30_000, false, 327.5), 35_000 * 327.5);
  // The market takes more in a day than one hour earns: the rate counts in full.
  assert.equal(iskPerHour(3_900, 30_000, false, 390_000), 117_000_000);
  assert.equal(iskPerHour(3_900, 30_000, false, 30_000), 117_000_000);
  // A loss is capped the same way: LP that cannot be sold loses nothing either.
  assert.equal(iskPerHour(-200, 30_000, false, 1_000), -200_000);

  assert.equal(iskPerHour(35_000, 30_000, true, 327.5), null, "contract-priced");
  assert.equal(iskPerHour(null, 30_000, false, 327.5), null, "no ratio");
  assert.equal(iskPerHour(35_000, 30_000, false, null), null, "no volume history");
  assert.equal(iskPerHour(35_000, 0, false, 327.5), null);
  assert.equal(iskPerHour(35_000, Number.NaN, false, 327.5), null);
});

test("an offer's ISK/hour stops at what its market takes in a day", () => {
  const db = seeded();
  const offer = (offerId: number, query: OfferQuery = {}) => {
    const row = calculateOffer(db, offerId, { lpPerHour: 30_000, ...query });
    assert.ok(row, `offer ${offerId}`);
    return row;
  };

  const probe = offer(1);
  assertClose(probe.sellable_lp_per_day, 327.4275, "probe LP a day");
  assert.ok((probe.isk_per_lp ?? 0) > 30_000, `the probe's ratio: ${probe.isk_per_lp}`);
  assert.equal(probe.isk_per_hour, (probe.isk_per_lp as number) * (probe.sellable_lp_per_day as number));
  // 100 LP/hour is less than the market takes in a day: counted in full.
  assert.equal(offer(1, { lpPerHour: 100 }).isk_per_hour, (probe.isk_per_lp as number) * 100);
  // Ten runs sell into the same market.
  const tenRuns = offer(1, { runs: 10 });
  assertClose(tenRuns.sellable_lp_per_day, 327.4275, "probe LP a day, ten runs");
  assertClose(tenRuns.isk_per_hour, (tenRuns.isk_per_lp as number) * 327.4275, "probe ISK/hour, ten runs");

  const implant = offer(2);
  assert.equal(implant.sellable_lp_per_day, 390_000);
  assert.equal(implant.isk_per_hour, (implant.isk_per_lp as number) * 30_000);

  // 43,200 LP a day: in full at 30,000 LP/hour, capped at 60,000.
  const plates = offer(3, { lpPerHour: 60_000 });
  assert.equal(plates.sellable_lp_per_day, 43_200);
  assert.equal(plates.isk_per_hour, (plates.isk_per_lp as number) * 43_200);

  // No volume history: a ratio, and no hourly rate.
  const unlisted = offer(4);
  assert.ok((unlisted.isk_per_lp ?? 0) > 0);
  assert.equal(unlisted.sellable_lp_per_day, null);
  assert.equal(unlisted.isk_per_hour, null);

  db.close();
});

test("a list sorted by ISK/hour follows the capped figure at the request's rate, cached and live", () => {
  const db = seeded();
  const order = (query: OfferQuery): string[] => names(listOfferCalcs(db, { hideSuspicious: true, sortBy: "iskPerHour", ...query }));

  // The three offers with history are in the default view (none is hidden as suspicious).
  assert.deepEqual(names(listOfferCalcs(db, { hideSuspicious: true })), byRatio);

  // runs=1 computes live with the default economics; without it the persisted calc rows are read.
  for (const path of [{}, { runs: 1 }]) {
    const label = "runs" in path ? "live" : "cached";
    assert.deepEqual(order({ ...path, lpPerHour: 30_000 }), byHourAt30k, label);
    assert.deepEqual(order({ ...path }), byHourAt30k, `${label}: no rate is the 30,000 default`);
    // At 100 LP/hour no market is too small, and the order is the ratio's.
    assert.deepEqual(order({ ...path, lpPerHour: 100 }), byRatio, label);
    // A row without an hourly rate closes the list at any rate.
    assert.deepEqual(order({ ...path, hideSuspicious: false, lpPerHour: 100 }), [...byRatio, "Unlisted Module"], label);
    assert.deepEqual(order({ ...path, hideSuspicious: false, lpPerHour: 30_000 }), [...byHourAt30k, "Unlisted Module"], label);

    for (const lpPerHour of [100, 30_000, 60_000]) {
      const hourly = listOfferCalcs(db, { hideSuspicious: false, sortBy: "iskPerHour", lpPerHour, ...path }).map((row) => row.isk_per_hour);
      assert.equal(hourly.length, 4);
      for (let index = 1; index < hourly.length; index += 1) {
        const previous = hourly[index - 1] ?? null;
        const current = hourly[index] ?? null;
        if (current !== null) assert.ok(previous !== null && current <= previous, `${label} ${lpPerHour}: ${current} listed below ${previous}`);
      }
    }
  }

  db.close();
});

test("the SQL ISK/hour sort value is the figure the rows carry", () => {
  const db = seeded();
  const bases: Basis[] = ["best", "instantSell", "patientSell"];
  for (const basis of bases) {
    for (const lpPerHour of [100, 30_000, 60_000]) {
      const sqlValues = new Map(
        (
          db
            .prepare(`SELECT calc.offer_id, (${sortExpr("iskPerHour", basis)}) AS value FROM calc JOIN offers o ON o.offer_id=calc.offer_id`)
            .all(...sortBindings("iskPerHour", lpPerHour)) as Array<{ offer_id: number; value: number | null }>
        ).map((entry) => [entry.offer_id, entry.value])
      );
      const rows = listOfferCalcs(db, { hideSuspicious: false, basis, lpPerHour, runs: 1 });
      assert.equal(rows.length, 4);
      for (const row of rows) {
        const label = `${row.offer_name} ${basis} ${lpPerHour}`;
        assert.equal(sqlValues.get(row.offer_id), row.isk_per_hour, `${label}: SQL sort value vs the row`);
        assert.equal(sortValue(row, "iskPerHour", basis, lpPerHour), row.isk_per_hour, `${label}: JS sort value vs the row`);
      }
    }
  }

  // The rate is a bound parameter: only the ISK/hour sort has one, and its statement fails without it.
  assert.deepEqual(sortBindings("iskPerHour", 45_000), [{ lpPerHour: 45_000 }]);
  assert.deepEqual(sortBindings("lp", 45_000), []);
  assert.throws(
    () => db.prepare(`SELECT calc.offer_id FROM calc JOIN offers o ON o.offer_id=calc.offer_id ORDER BY ${offerOrderBySql("iskPerHour", "best")}`).all(),
    /named parameter/i
  );
  assert.equal(sortLpPerHour({}), 30_000);
  assert.equal(sortLpPerHour({ lpPerHour: 0 }), 30_000);
  assert.equal(sortLpPerHour({ lpPerHour: 45_000 }), 45_000);

  db.close();
});

test("the response cache key carries the LP/hour rate under the ISK/hour sort only", () => {
  const key = (query: OfferQuery): string => responseCacheKey("/api/offers/top", canonicalOfferQuery(query));
  assert.equal(key({ sortBy: "iskPerHour", lpPerHour: 100 }), "/api/offers/top lpPerHour=100&sortBy=iskPerHour");
  assert.equal(key({ sortBy: "iskPerHour", lpPerHour: 30_000 }), "/api/offers/top sortBy=iskPerHour");
  assert.equal(key({ sortBy: "iskPerHour" }), "/api/offers/top sortBy=iskPerHour");
  // Under any other sort the rate changes no order: one key, one stored body.
  assert.equal(key({ sortBy: "lp", lpPerHour: 100 }), "/api/offers/top sortBy=lp");
  assert.equal(key({ lpPerHour: 100 }), "/api/offers/top ");
});

test("applyLpPerHour recomputes each row against its own market", () => {
  const body = Buffer.from(
    JSON.stringify({
      rows: [
        { isk_per_lp_patient: 35_000, sellable_lp_per_day: 327.5, isk_per_hour: 35_000 * 327.5 },
        { isk_per_lp_patient: 3_000, sellable_lp_per_day: 390_000, isk_per_hour: 90_000_000 },
        { isk_per_lp_patient: 5_000, sellable_lp_per_day: null, isk_per_hour: null }
      ]
    })
  );
  const at = (rate: number): Array<number | null> =>
    (JSON.parse(applyLpPerHour(body, rate, "best").body.toString("utf8")) as { rows: Array<{ isk_per_hour: number | null }> }).rows.map(
      (row) => row.isk_per_hour
    );

  assert.deepEqual(at(100), [3_500_000, 300_000, null]);
  assert.deepEqual(at(60_000), [35_000 * 327.5, 180_000_000, null]);
  assert.deepEqual(at(500_000), [35_000 * 327.5, 3_000 * 390_000, null]);
});

test("the materialized ISK/hour list is the live list at the default rate", () => {
  const db = seeded();
  const stored = readMaterializedResponse(db, responseCacheKey("/api/offers/top", canonicalOfferQuery({ sortBy: "iskPerHour" })));
  assert.ok(stored, "the recompute materializes the ISK/hour list");
  const rows = (JSON.parse(stored.body.toString("utf8")) as { rows: Array<{ offer_name: string; isk_per_hour: number | null; sellable_lp_per_day: number | null }> }).rows;
  const live = listOfferCalcs(db, { hideSuspicious: true, sortBy: "iskPerHour", lpPerHour: 30_000, runs: 1 });
  assert.deepEqual(names(rows), byHourAt30k);
  assert.deepEqual(
    rows.map((row) => [row.offer_name, row.isk_per_hour, row.sellable_lp_per_day]),
    live.map((row) => [row.offer_name, row.isk_per_hour, row.sellable_lp_per_day])
  );
  db.close();
});

test("the offers and corp routes order and price ISK/hour at the request's rate", async () => {
  clearResponseCaches();
  const db = seeded();
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  await registerCorpRoutes(app, db, createLiveComputeBudget());
  type Row = { offer_name: string; isk_per_lp: number; isk_per_hour: number; sellable_lp_per_day: number };
  const list = async (url: string): Promise<{ etag: string; rows: Row[] }> => {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200, url);
    return { etag: String(response.headers.etag), rows: (response.json() as { rows: Row[] }).rows };
  };

  // Sorted by ISK/hour, the rate picks the list.
  const byHour = await list("/api/offers/top?sortBy=iskPerHour");
  const byHourSlow = await list("/api/offers/top?sortBy=iskPerHour&lpPerHour=100");
  assert.deepEqual(names(byHour.rows), byHourAt30k);
  assert.deepEqual(names(byHourSlow.rows), byRatio);
  assert.notEqual(byHour.etag, byHourSlow.etag);
  const replay = await app.inject({ url: "/api/offers/top?sortBy=iskPerHour&lpPerHour=100", headers: { "if-none-match": byHour.etag } });
  assert.equal(replay.statusCode, 200, "the default rate's ETag does not answer for another rate's list");
  for (const row of byHourSlow.rows) assert.equal(row.isk_per_hour, row.isk_per_lp * 100, row.offer_name);

  // Under another sort the rate changes isk_per_hour and nothing else.
  const atDefault = await list("/api/offers/top");
  const atDouble = await list("/api/offers/top?lpPerHour=60000");
  assert.deepEqual(names(atDefault.rows), byRatio);
  assert.deepEqual(names(atDouble.rows), byRatio);
  const capped = (rows: Row[], rate: number): string[] => names(rows.filter((row) => row.sellable_lp_per_day < rate));
  assert.deepEqual(capped(atDefault.rows, 30_000), ["Surgical Probe"]);
  assert.deepEqual(capped(atDouble.rows, 60_000), ["Surgical Probe", "Steel Plates"]);
  for (const row of atDefault.rows) assert.equal(row.isk_per_hour, row.isk_per_lp * Math.min(30_000, row.sellable_lp_per_day), row.offer_name);
  for (const row of atDouble.rows) assert.equal(row.isk_per_hour, row.isk_per_lp * Math.min(60_000, row.sellable_lp_per_day), row.offer_name);

  // The CSV and a corporation's list are ordered the same way.
  const csvFirstRow = async (url: string): Promise<string> => (await app.inject(url)).body.split("\n")[1] ?? "";
  assert.match(await csvFirstRow("/api/offers/top.csv?sortBy=iskPerHour"), /Amulet Gamma/);
  assert.match(await csvFirstRow("/api/offers/top.csv?sortBy=iskPerHour&lpPerHour=100"), /Surgical Probe/);
  const corp = async (url: string): Promise<string[]> => names(((await app.inject(url)).json() as { rows: Row[] }).rows);
  assert.deepEqual(await corp(`/api/corp/${CORP}?sortBy=iskPerHour`), byHourAt30k);
  assert.deepEqual(await corp(`/api/corp/${CORP}?sortBy=iskPerHour&lpPerHour=100`), byRatio);

  await app.close();
  db.close();
});

// The page's LP/day column shows sellable_lp_per_day, and sortBy=lpPerDay orders by it.
const byLpPerDay = ["Amulet Gamma", "Steel Plates", "Surgical Probe"];

test("a list sorted by LP/day follows the LP a day the market takes at any LP/hour rate, cached and live", () => {
  const db = seeded();
  const order = (query: OfferQuery): string[] => names(listOfferCalcs(db, { hideSuspicious: true, sortBy: "lpPerDay", ...query }));

  // runs=1 computes live with the default economics; without it the persisted calc rows are read.
  for (const path of [{}, { runs: 1 }]) {
    const label = "runs" in path ? "live" : "cached";
    assert.deepEqual(order({ ...path }), byLpPerDay, label);
    // The rate moves ISK/hour and its order (the ratio's at 100 LP/hour), not the LP a day.
    for (const lpPerHour of [100, 30_000, 60_000]) assert.deepEqual(order({ ...path, lpPerHour }), byLpPerDay, `${label} ${lpPerHour}`);
    // A row without volume history has no LP a day and closes the list.
    assert.deepEqual(order({ ...path, hideSuspicious: false }), [...byLpPerDay, "Unlisted Module"], label);
  }

  db.close();
});

test("the SQL and JS LP/day sort values are the figure the rows carry, and a row without one sorts last", () => {
  // An offer that costs no LP has no LP a day, whatever its market trades.
  const freeSample: ItemSpec = { offerId: 5, typeId: 1005, name: "Free Sample", lpCost: 0, iskCost: 1_000_000, quantity: 1, sell: 5_000_000, buy: 4_000_000, bookQty: 5, volume: 40 };
  const db = seeded([...items, freeSample]);
  const bases: Basis[] = ["best", "instantSell", "patientSell"];
  for (const basis of bases) {
    const sqlValues = new Map(
      (
        db
          .prepare(`SELECT calc.offer_id, (${sortExpr("lpPerDay", basis)}) AS value FROM calc JOIN offers o ON o.offer_id=calc.offer_id`)
          .all(...sortBindings("lpPerDay", 45_000)) as Array<{ offer_id: number; value: number | null }>
      ).map((entry) => [entry.offer_id, entry.value])
    );
    const live = listOfferCalcs(db, { hideSuspicious: false, sortBy: "lpPerDay", basis, runs: 1 });
    const cached = listOfferCalcs(db, { hideSuspicious: false, sortBy: "lpPerDay", basis });
    assert.equal(live.length, 5);
    for (const row of live) {
      const label = `${row.offer_name} ${basis}`;
      assert.equal(sqlValues.get(row.offer_id), row.sellable_lp_per_day, `${label}: SQL sort value vs the row`);
      assert.equal(sortValue(row, "lpPerDay", basis, 30_000), row.sellable_lp_per_day, `${label}: JS sort value vs the row`);
    }
    // The two rows without a figure close the list: the one with an ISK/LP first (the tie-break),
    // then the offer that costs no LP and so has no ISK/LP either.
    assert.deepEqual(names(live), [...byLpPerDay, "Unlisted Module", "Free Sample"], `${basis}: live`);
    assert.deepEqual(names(cached), names(live), `${basis}: cached order vs live order`);
    const figures = new Map(live.map((row) => [row.offer_name, row.sellable_lp_per_day]));
    assertClose(figures.get("Surgical Probe"), 327.4275, "probe");
    assert.equal(figures.get("Amulet Gamma"), 390_000);
    assert.equal(figures.get("Steel Plates"), 43_200);
    assert.equal(figures.get("Unlisted Module"), null);
    assert.equal(figures.get("Free Sample"), null);
  }
  // The LP/day sort reads no LP/hour rate.
  assert.deepEqual(sortBindings("lpPerDay", 45_000), []);

  db.close();
});

test("the LP/day list is materialized, keyed without the LP/hour rate, and served by the routes", async () => {
  clearResponseCaches();
  const db = seeded();
  const key = (query: OfferQuery): string => responseCacheKey("/api/offers/top", canonicalOfferQuery(query));
  assert.equal(key({ sortBy: "lpPerDay" }), "/api/offers/top sortBy=lpPerDay");
  assert.equal(key({ sortBy: "lpPerDay", lpPerHour: 100 }), "/api/offers/top sortBy=lpPerDay");

  type Row = { offer_name: string; isk_per_lp: number; isk_per_hour: number; sellable_lp_per_day: number };
  const stored = readMaterializedResponse(db, key({ sortBy: "lpPerDay" }));
  assert.ok(stored, "the recompute materializes the LP/day list");
  const storedRows = (JSON.parse(stored.body.toString("utf8")) as { rows: Row[] }).rows;
  const live = listOfferCalcs(db, { hideSuspicious: true, sortBy: "lpPerDay", lpPerHour: 30_000, runs: 1 });
  assert.deepEqual(names(storedRows), byLpPerDay);
  assert.deepEqual(
    storedRows.map((row) => [row.offer_name, row.isk_per_hour, row.sellable_lp_per_day]),
    live.map((row) => [row.offer_name, row.isk_per_hour, row.sellable_lp_per_day])
  );

  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  await registerCorpRoutes(app, db, createLiveComputeBudget());
  const list = async (url: string): Promise<Row[]> => {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200, url);
    return (response.json() as { rows: Row[] }).rows;
  };
  // The request parameter is read, and the rate changes isk_per_hour without changing the order.
  const atDefault = await list("/api/offers/top?sortBy=lpPerDay");
  const atSlow = await list("/api/offers/top?sortBy=lpPerDay&lpPerHour=100");
  assert.deepEqual(names(atDefault), byLpPerDay);
  assert.deepEqual(names(atSlow), byLpPerDay);
  for (const row of atSlow) assert.equal(row.isk_per_hour, row.isk_per_lp * 100, row.offer_name);
  for (let index = 1; index < atDefault.length; index += 1) {
    assert.ok(atDefault[index - 1]!.sellable_lp_per_day >= atDefault[index]!.sellable_lp_per_day, `row ${index + 1}`);
  }
  // A name the server does not know is not a sort: the list is the default one.
  assert.deepEqual(names(await list("/api/offers/top?sortBy=lpPerWeek")), byRatio);

  // The CSV and a corporation's list are ordered the same way.
  const csvFirstRow = (await app.inject("/api/offers/top.csv?sortBy=lpPerDay")).body.split("\n")[1] ?? "";
  assert.match(csvFirstRow, /Amulet Gamma/);
  assert.deepEqual(names(await list(`/api/corp/${CORP}?sortBy=lpPerDay`)), byLpPerDay);

  await app.close();
  db.close();
});

test("the CSV export carries ISK/hour at the request's rate and the LP a day, after the columns it had", async () => {
  clearResponseCaches();
  const db = seeded();
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());

  // No cell of this fixture holds a comma, so a line splits on commas.
  const csv = async (url: string, headers: Record<string, string> = {}) => {
    const response = await app.inject({ url, headers });
    const [header = "", ...lines] = response.body.trimEnd().split("\n");
    const columns = header.split(",");
    const rows = lines.map((line) => {
      const cells = line.split(",");
      assert.equal(cells.length, columns.length, line);
      return Object.fromEntries(columns.map((column, index) => [column, cells[index] ?? ""])) as Record<string, string>;
    });
    return { status: response.statusCode, etag: String(response.headers.etag), body: response.body, columns, rows };
  };
  type Row = { offer_name: string; isk_per_hour: number | null; sellable_lp_per_day: number | null };
  const json = async (url: string): Promise<Row[]> => ((await app.inject(url)).json() as { rows: Row[] }).rows;
  const cell = (value: number | null): string => (value === null ? "" : String(value));

  // The 17 columns of the export keep their positions; the two new ones follow flags.
  const atDefault = await csv("/api/offers/top.csv");
  assert.equal(atDefault.status, 200);
  assert.deepEqual(atDefault.columns, [
    "rank",
    "offer_id",
    "corp",
    "stores",
    "risk_tier",
    "access_risk_tier",
    "offer",
    "lp_cost",
    "isk_cost",
    "isk_per_lp",
    "isk_per_lp_instant",
    "isk_per_lp_patient",
    "roi_instant",
    "avg_daily_volume_28d",
    "days_to_fill",
    "cargo_m3",
    "flags",
    "isk_per_hour",
    "sellable_lp_per_day"
  ]);

  // Each rate's CSV holds the figures of that rate's JSON list, row for row.
  for (const rate of ["", "lpPerHour=100", "lpPerHour=60000"]) {
    const exported = await csv(`/api/offers/top.csv?${rate}`);
    const listed = await json(`/api/offers/top?${rate}`);
    assert.deepEqual(exported.rows.map((row) => row.offer), byRatio, rate);
    assert.deepEqual(
      exported.rows.map((row) => [row.offer, row.isk_per_hour, row.sellable_lp_per_day]),
      listed.map((row) => [row.offer_name, cell(row.isk_per_hour), cell(row.sellable_lp_per_day)]),
      rate
    );
  }
  // At 100 LP/hour no market is too small: ISK/LP times 100. At the default the probe is capped
  // at the 327.4275 LP a day its market takes. The LP a day is the same at every rate.
  const atSlow = await csv("/api/offers/top.csv?lpPerHour=100");
  for (const row of atSlow.rows) assert.equal(Number(row.isk_per_hour), Number(row.isk_per_lp) * 100, row.offer);
  const probe = (rows: Array<Record<string, string>>) => rows.find((row) => row.offer === "Surgical Probe")!;
  assertClose(Number(probe(atDefault.rows).isk_per_hour), Number(probe(atDefault.rows).isk_per_lp) * 327.4275, "the probe at the default rate");
  assertClose(Number(probe(atSlow.rows).sellable_lp_per_day), 327.4275, "the probe's LP a day");
  assert.deepEqual(
    atSlow.rows.map((row) => row.sellable_lp_per_day),
    atDefault.rows.map((row) => row.sellable_lp_per_day)
  );

  // The default-rate export is the materialized body; another rate has its own body and ETag,
  // and the ETag of one rate does not revalidate the other.
  const stored = readMaterializedResponse(db, responseCacheKey("/api/offers/top.csv", canonicalOfferQuery({})));
  assert.ok(stored, "the recompute materializes the CSV");
  assert.equal(atDefault.body, stored.body.toString("utf8"));
  assert.notEqual(atSlow.body, atDefault.body);
  assert.notEqual(atSlow.etag, atDefault.etag);
  assert.equal((await csv("/api/offers/top.csv?lpPerHour=100", { "if-none-match": atDefault.etag })).status, 200);
  assert.equal((await csv("/api/offers/top.csv?lpPerHour=100", { "if-none-match": atSlow.etag })).status, 304);
  assert.equal((await csv("/api/offers/top.csv", { "if-none-match": atDefault.etag })).status, 304);
  // Naming the default rate is the default request.
  const named = await csv("/api/offers/top.csv?lpPerHour=30000");
  assert.equal(named.etag, atDefault.etag);
  assert.equal(named.body, atDefault.body);

  // A row without volume history has neither figure: two empty cells.
  const all = await csv("/api/offers/top.csv?hideSuspicious=false");
  const unlisted = all.rows.find((row) => row.offer === "Unlisted Module");
  assert.ok(unlisted, "the row without history is in the unfiltered export");
  assert.equal(unlisted.isk_per_hour, "");
  assert.equal(unlisted.sellable_lp_per_day, "");

  await app.close();
  db.close();
});
