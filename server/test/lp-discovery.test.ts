import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { migrate, type Db } from "../src/db.js";
import { registerOfferRoutes } from "../src/api/offers.js";
import { createLiveComputeBudget } from "../src/lib/client-budget.js";
import { calcNeedsRefresh } from "../src/lib/compute-generation.js";
import { clearResponseCaches } from "../src/lib/response-cache.js";
import { readMaterializedResponse, responseCacheKey } from "../src/lib/response-materialize.js";
import { listOfferCalcs, runRecompute, SELL_VARIANT_OFFSET, type OfferSummary } from "../src/calc/ratio.js";
import { insertBlueprintRecipe } from "./blueprint-recipe-fixture.js";

// Special and no-security stores are separate dimensions. Include a real FW flag, a
// blueprint with two valid ways to sell, and a second one whose output has a price spike.
function seedDiscovery(db: Db): void {
  db.exec(`
    INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_l4_l5_security_agent) VALUES
      (1, 'CONCORD', 'HIGHSEC', 'SPECIAL', 1), (2, 'Sisters of EVE', 'HIGHSEC', 'STANDARD', 1),
      (3, 'ORE', 'NULLSEC', 'STANDARD', 0), (4, 'DED', 'HIGHSEC', 'SPECIAL', 1),
      (5, 'State Protectorate', 'HIGHSEC', 'STANDARD', 0);
    INSERT INTO types(type_id, name) VALUES
      (100, 'CONCORD Capital Shield Booster Blueprint'), (101, 'CONCORD Capital Shield Booster'),
      (200, 'Sisters Capital Emergency Hull Energizer Blueprint'), (201, 'Sisters Capital Emergency Hull Energizer'),
      (300, 'ORE Mining Laser'), (400, 'DED Module'), (500, 'Militia Module'), (34, 'Tritanium');
    INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES
      (1, 1, 1000, 0, 'now', '{}'), (2, 2, 1000, 0, 'now', '{}'), (3, 3, 1000, 0, 'now', '{}'),
      (4, 4, 1000, 0, 'now', '{}'), (5, 5, 1000, 0, 'now', '{}');
    INSERT INTO offer_products(offer_id, type_id, quantity) VALUES
      (1, 100, 5), (2, 200, 1), (3, 300, 1), (4, 400, 1), (5, 500, 1);
    INSERT INTO offer_meta(offer_id, is_fw) VALUES (5, 1);
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_min_at_jita_44)
      SELECT type_id, 5000, 4500, 20, 20, 1 FROM types WHERE type_id NOT IN (100, 200);
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, days)
      SELECT type_id, 10000, CASE WHEN type_id=201 THEN 1000 ELSE 5000 END, 28 FROM prices;
  `);
  db.prepare("INSERT INTO contract_prices(type_id, ask_count, ask_min, ask_median, is_bpc, updated_at) VALUES (100, 3, 400, 420, 1, ?)")
    .run(new Date().toISOString());
  for (const id of [100, 200]) insertBlueprintRecipe(db, id, id + 1, [{ type_id: 34, quantity: 1 }]);
}

const ids = (rows: { offer_id: number }[]) => rows.map((row) => row.offer_id).sort((a, b) => a - b);

test("the leaderboard, item search, original manufacturer link and CSV share the new defaults", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  seedDiscovery(db);
  runRecompute(db, { trigger: "test" });
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  const rows = async (query: string): Promise<OfferSummary[]> => {
    const response = await app.inject(`/api/offers/top?${query}`);
    assert.equal(response.statusCode, 200, response.body.slice(0, 240));
    return response.json().rows;
  };
  try {
    assert.deepEqual(ids(await rows("")), [3, 4, 5]);
    assert.deepEqual(ids(await rows("standardLpOnly=true")), [3, 5]);
    assert.deepEqual(ids(await rows("hideNoSecurity=true")), [4]);
    assert.deepEqual(ids(await rows("includeFW=false&includeSpecial=true")), [3, 4, 5]);
    assert.deepEqual(ids(await rows("standardLpOnly=true&hideNoSecurity=true")), []);
    const preset = "bpc=manufacture&mode=manufacturer&facility=null-t2&noMarketFees=true";
    assert.deepEqual(ids(await rows(preset)), [1]);
    assert.deepEqual(ids(await rows("search=capital&sortBy=iskPerLp&hideSuspicious=false&hideVanity=false&hideNoSecurity=false&bpc=manufacture&noMarketFees=true&facility=null-t2&mode=manufacturer&n=100")), [1, 2]);
    assert.deepEqual(ids(await rows("mode=manufacturer&search=capital")), [1, 2]);
    const search = await rows("search=capital");
    assert.deepEqual(ids(search), [1, 2, 1 + SELL_VARIANT_OFFSET]);
    assert.ok(search.find((row) => row.offer_id === 2)?.flags.some((flag) => flag.code === "PRICE_SPIKE"));
    assert.deepEqual(ids(await rows("search=capital&hideSuspicious=true")), [1, 1 + SELL_VARIANT_OFFSET]);
    assert.deepEqual(ids(await rows("search=capital&bpc=none")), []);
    assert.deepEqual(ids(await rows("search=capital&bpc=sell")), [1 + SELL_VARIANT_OFFSET]);
    assert.deepEqual(ids(await rows("search=capital&standardLpOnly=true")), [2]);
    assert.deepEqual(ids(await rows("search=capital&runs=2")), ids(search));
    const csv = await app.inject("/api/offers/top.csv?search=capital");
    assert.equal(csv.statusCode, 200);
    assert.match(csv.body, /CONCORD Capital Shield Booster Blueprint \(sell\)/);
    assert.match(csv.body, /Sisters Capital Emergency Hull Energizer Blueprint \(manufacture\)/);
    assert.match(csv.body, /PRICE_SPIKE/);
    const stored = readMaterializedResponse(db, responseCacheKey("/api/offers/top", {}));
    assert.ok(stored);
    assert.deepEqual(ids(JSON.parse(stored.body.toString("utf8")).rows), [3, 4, 5]);
  } finally {
    await app.close();
    db.close();
    clearResponseCaches();
  }
});

test("old candidate rows cannot hide copies before startup finishes rebuilding them", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedDiscovery(db);
  runRecompute(db, { trigger: "test" });
  assert.equal(calcNeedsRefresh(db), false);
  db.exec("DELETE FROM kv WHERE key='calc_payload_etag'");
  db.prepare("DELETE FROM calc WHERE offer_id=?").run(1 + SELL_VARIANT_OFFSET);
  db.exec("UPDATE calc SET has_manufactured_bpc=0, content_hash=NULL WHERE offer_id=1");
  const checkSearch = () => {
    assert.deepEqual(ids(listOfferCalcs(db, { search: "capital" })), [1, 2, 1 + SELL_VARIANT_OFFSET]);
    assert.deepEqual(ids(listOfferCalcs(db, { search: "capital", bpc: "manufacture", facility: "null-t2" })), [1, 2]);
  };
  assert.equal(calcNeedsRefresh(db), true);
  checkSearch();
  runRecompute(db, { trigger: "test" });
  assert.equal(calcNeedsRefresh(db), false);
  checkSearch();
  db.close();
});
