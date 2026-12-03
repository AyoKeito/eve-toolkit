import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { registerCorpRoutes } from "../src/api/corp.js";
import { createLiveComputeBudget } from "../src/lib/client-budget.js";
import { bumpComputeGeneration } from "../src/lib/compute-generation.js";

test("corp autocomplete endpoint returns sorted earnable corporation options", async () => {
  const db = new Database(":memory:");
  migrate(db);

  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_lp_store) VALUES (?, ?, ?, ?, 1)").run(
    2,
    "Beta Freight",
    "LOWSEC",
    "STANDARD"
  );
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_lp_store) VALUES (?, ?, ?, ?, 1)").run(
    1,
    "Alpha Freight",
    "HIGHSEC",
    "SPECIAL"
  );
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_lp_store, has_earnable_lp_source) VALUES (?, ?, ?, ?, 1, ?)").run(
    3,
    "Frostline Laboratories",
    "NULLSEC",
    "STANDARD",
    0
  );

  const app = Fastify();
  await registerCorpRoutes(app, db, createLiveComputeBudget());
  const response = await app.inject("/api/corps");

  assert.equal(response.statusCode, 200);
  assert.deepEqual(JSON.parse(response.body).rows, [
    { corp_id: 1, name: "Alpha Freight", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "SPECIAL" },
    { corp_id: 2, name: "Beta Freight", risk_tier: "LOWSEC", access_risk_tier: "LOWSEC", lp_source_tier: "STANDARD" }
  ]);

  await app.close();
  db.close();
});

test("corp ETag distinguishes lpPerHour, so one rate's ETag never answers 304 for another", async () => {
  const db = new Database(":memory:");
  migrate(db);
  bumpComputeGeneration(db);
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_lp_store) VALUES (1000120, 'Federation Navy', 'HIGHSEC', 'STANDARD', 1)").run();
  db.prepare("INSERT INTO types(type_id, name, packaged_volume) VALUES (15681, 'Federation Navy Stasis Webifier', 5)").run();
  db.prepare("INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (1, 1000120, 1000, 1000000, 'now', '{}')").run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (1, 15681, 1)").run();
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (15681, 3000000, 2500000, 30, 30, 0.1, 1)
  `).run();
  const book = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (15681, ?, 0, ?, ?, 10000, 60003760, 30000142, 1)
  `);
  book.run("sell", 156811, 3_000_000);
  book.run("buy", 156812, 2_500_000);
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (15681, 900, 3000000, 3000000, 28, 'now')
  `).run();

  const app = Fastify();
  await registerCorpRoutes(app, db, createLiveComputeBudget());
  const iskPerHour = (body: string): unknown => (JSON.parse(body) as { rows: Array<{ isk_per_hour: unknown }> }).rows[0]?.isk_per_hour;

  const defaultRate = await app.inject("/api/corp/1000120");
  const base = await app.inject("/api/corp/1000120?lpPerHour=30000");
  const doubled = await app.inject("/api/corp/1000120?lpPerHour=60000");
  assert.equal(base.statusCode, 200);
  assert.equal(doubled.statusCode, 200);
  assert.equal(typeof iskPerHour(base.body), "number");
  assert.equal(iskPerHour(doubled.body), 2 * (iskPerHour(base.body) as number));
  assert.equal(defaultRate.headers.etag, base.headers.etag, "no rate and the default rate are the same body");
  assert.notEqual(base.headers.etag, doubled.headers.etag);

  // Before: both rates had one ETag, so this answered 304 and the browser kept the 30000 rows.
  const crossReplay = await app.inject({
    url: "/api/corp/1000120?lpPerHour=60000",
    headers: { "if-none-match": base.headers.etag as string }
  });
  assert.equal(crossReplay.statusCode, 200);
  assert.equal(crossReplay.body, doubled.body);
  assert.equal(crossReplay.headers.etag, doubled.headers.etag);

  const revalidated = await app.inject({
    url: "/api/corp/1000120?lpPerHour=60000",
    headers: { "if-none-match": doubled.headers.etag as string }
  });
  assert.equal(revalidated.statusCode, 304);
  assert.equal(revalidated.body, "");

  await app.close();
  db.close();
});

test("/api/corps lists each faction with its listed corporations, and keeps rows as they were", async () => {
  const db = new Database(":memory:");
  migrate(db);
  // Real SDE names and ids. The Servant Sisters of EVE faction has one listed corporation; ORE
  // has Outer Ring Excavations listed and Frostline Laboratories without an earnable LP source;
  // Gallente Federation has no listed corporation here; Caldari State has two.
  db.prepare(
    "INSERT INTO factions(faction_id, name) VALUES (500001, 'Caldari State'), (500004, 'Gallente Federation'), (500014, 'ORE'), (500016, 'Servant Sisters of EVE')"
  ).run();
  const insert = db.prepare(`
    INSERT INTO corporations(corp_id, name, faction_id, risk_tier, lp_source_tier, has_lp_store, has_earnable_lp_source)
    VALUES (?, ?, ?, ?, ?, 1, ?)
  `);
  insert.run(1000180, "State Protectorate", 500001, "HIGHSEC", "STANDARD", 1);
  insert.run(1000035, "Caldari Navy", 500001, "HIGHSEC", "STANDARD", 1);
  insert.run(1000129, "Outer Ring Excavations", 500014, "NULLSEC", "STANDARD", 1);
  insert.run(1000277, "Frostline Laboratories", 500014, "NULLSEC", "STANDARD", 0);
  insert.run(1000130, "Sisters of EVE", 500016, "HIGHSEC", "STANDARD", 1);
  db.prepare("INSERT INTO corporations(corp_id, name, faction_id, has_lp_store) VALUES (1000120, 'Federation Navy', 500004, 0)").run();

  const app = Fastify();
  await registerCorpRoutes(app, db, createLiveComputeBudget());
  const body = (await app.inject("/api/corps")).json() as {
    rows: Array<{ corp_id: number }>;
    factions: Array<{ faction_id: number; name: string; corp_count: number; corp_ids: number[] }>;
  };

  assert.deepEqual(Object.keys(body).sort(), ["factions", "rows"]);
  assert.deepEqual(body.rows.map((row) => row.corp_id), [1000035, 1000129, 1000130, 1000180]);
  assert.deepEqual(body.factions, [
    { faction_id: 500001, name: "Caldari State", corp_count: 2, corp_ids: [1000035, 1000180] },
    { faction_id: 500014, name: "ORE", corp_count: 1, corp_ids: [1000129] },
    { faction_id: 500016, name: "Servant Sisters of EVE", corp_count: 1, corp_ids: [1000130] }
  ]);
  assert.equal(
    body.factions.reduce((sum, faction) => sum + faction.corp_count, 0),
    body.rows.length,
    "every listed corporation counts in its faction once"
  );

  await app.close();
  db.close();
});

test("/api/corp/:id ignores a faction parameter: same body and ETag as without it", async () => {
  const db = new Database(":memory:");
  migrate(db);
  bumpComputeGeneration(db);
  db.prepare("INSERT INTO factions(faction_id, name) VALUES (500001, 'Caldari State'), (500004, 'Gallente Federation')").run();
  db.prepare(
    "INSERT INTO corporations(corp_id, name, faction_id, risk_tier, lp_source_tier, has_lp_store) VALUES (1000035, 'Caldari Navy', 500001, 'HIGHSEC', 'STANDARD', 1)"
  ).run();
  const app = Fastify();
  await registerCorpRoutes(app, db, createLiveComputeBudget());

  const plain = await app.inject("/api/corp/1000035");
  for (const faction of ["500004", "500001", "abc"]) {
    const withFaction = await app.inject(`/api/corp/1000035?faction=${faction}`);
    assert.equal(withFaction.statusCode, 200, faction);
    assert.equal(withFaction.body, plain.body, faction);
    assert.equal(withFaction.headers.etag, plain.headers.etag, faction);
  }

  await app.close();
  db.close();
});
