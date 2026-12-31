import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import fastifyEtag from "@fastify/etag";
import { migrate } from "../src/db.js";
import { registerHealthRoutes } from "../src/api/health.js";
import { offerListEtagInput, registerOfferRoutes } from "../src/api/offers.js";
import { registerCorpRoutes } from "../src/api/corp.js";
import {
  bumpComputeGeneration,
  clearComputeDirtyIfUnchanged,
  computeGenerationEtag,
  currentComputeGeneration,
  markComputeDirty,
  readComputeDirty,
  responseEtag
} from "../src/lib/compute-generation.js";
import {
  applyLpPerHour,
  materializeCanonicalResponses,
  offerRowsToCsv,
  readMaterializedResponse,
  responseCacheKey
} from "../src/lib/response-materialize.js";
import type { OfferQuery, OfferSummary } from "../src/calc/ratio.js";
import { clearResponseCaches, ResponseCache } from "../src/lib/response-cache.js";
import { listOfferCalcs, recomputeAndPersist } from "../src/calc/ratio.js";
import { insertBlueprintRecipe } from "./blueprint-recipe-fixture.js";
import { ClientBudget, createLiveComputeBudget } from "../src/lib/client-budget.js";
import { canonicalOfferDetailQuery, canonicalOfferQuery } from "../src/api/query.js";

/**
 * A live-compute budget of `maxMs` on a pinned timer that makes every computation take `stepMs`
 * (spend reads the timer once before and once after the work), so a test counts computations.
 */
function steppedBudget(maxMs: number, stepMs: number): ClientBudget {
  let timer = 0;
  return new ClientBudget({
    name: "test",
    maxMs,
    windowMs: 60_000,
    timer: () => {
      timer += stepMs;
      return timer;
    }
  });
}

test("cacheable read endpoints make the browser revalidate and let the CDN hold the body", async () => {
  const db = new Database(":memory:");
  migrate(db);
  bumpComputeGeneration(db);
  const app = Fastify();
  await app.register(fastifyEtag);
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  await registerCorpRoutes(app, db, createLiveComputeBudget());

  const responses = await Promise.all([
    app.inject("/api/offers/top?n=1"),
    app.inject("/api/offers/top.csv?n=1"),
    app.inject("/api/corps")
  ]);

  await app.close();
  db.close();

  for (const response of responses) {
    // The browser revalidates every use (http-6): a reload never shows a body older than the
    // edge copy, which each compute purges. Before: max-age=60, stale-while-revalidate=1800.
    assert.equal(response.headers["cache-control"], "public, max-age=0, must-revalidate");
    assert.equal(response.headers["cdn-cache-control"], "public, s-maxage=900, stale-while-revalidate=1800");
    assert.equal(response.headers.vary, "Accept-Encoding");
    // Offers etags fingerprint the body (gen + query-shape hash); /api/corps stays
    // generation-only. Both carry the generation-tagged weak validator.
    assert.match(response.headers.etag as string, /^W\/"gen-1-v\d+(-[0-9a-f]{16})?"$/);
  }
});

test("health endpoint keeps a short origin-only cache policy", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await registerHealthRoutes(app, db);

  const response = await app.inject("/api/health");

  await app.close();
  db.close();

  assert.equal(response.headers["cache-control"], "public, max-age=5, stale-while-revalidate=10");
  assert.equal(response.headers["cdn-cache-control"], undefined);
});

test("hot read endpoints support ETag conditional requests", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await app.register(fastifyEtag);
  await registerHealthRoutes(app, db);

  const first = await app.inject("/api/health");
  const etag = first.headers.etag;
  assert.equal(first.statusCode, 200);
  assert.equal(typeof etag, "string");

  const second = await app.inject({
    method: "GET",
    url: "/api/health",
    headers: { "if-none-match": etag as string }
  });
  assert.equal(second.statusCode, 304);
  assert.equal(second.body, "");

  await app.close();
  db.close();
});

test("compute generation persists and bumps through kv storage", () => {
  const db = new Database(":memory:");
  migrate(db);

  assert.equal(currentComputeGeneration(db), 0);
  assert.equal(bumpComputeGeneration(db), 1);
  assert.equal(currentComputeGeneration(db), 1);
  assert.equal(bumpComputeGeneration(db), 2);
  assert.equal(currentComputeGeneration(db), 2);
  assert.equal(db.prepare("SELECT value FROM kv WHERE key='compute_generation'").pluck().get(), "2");

  db.close();
});

test("compute generation observes external CLI bumps without a server restart", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-compute-generation-"));
  const dbPath = path.join(dir, "lp.db");
  const serverDb = new Database(dbPath);
  migrate(serverDb);
  assert.equal(currentComputeGeneration(serverDb), 0);

  const computeDb = new Database(dbPath);
  migrate(computeDb);
  assert.equal(bumpComputeGeneration(computeDb), 1);
  computeDb.close();

  assert.equal(currentComputeGeneration(serverDb), 1);

  serverDb.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("compute dirty marker increments and clears only unchanged sequences", () => {
  const db = new Database(":memory:");
  migrate(db);
  const first = markComputeDirty(db, "esi-lp", new Date("2026-05-20T10:00:00.000Z"));
  const second = markComputeDirty(db, "esi-prices-hot", new Date("2026-05-20T10:00:01.000Z"));

  assert.equal(first.seq, 1);
  assert.deepEqual(second, { seq: 2, since: "2026-05-20T10:00:00.000Z" });
  assert.deepEqual(readComputeDirty(db), { seq: 2, since: "2026-05-20T10:00:00.000Z" });
  assert.equal(clearComputeDirtyIfUnchanged(db, 1), false);
  assert.deepEqual(readComputeDirty(db), { seq: 2, since: "2026-05-20T10:00:00.000Z" });
  assert.equal(clearComputeDirtyIfUnchanged(db, 2), true);
  assert.equal(readComputeDirty(db), null);

  db.close();
});

test("response cache stores compressed bytes and deduplicates concurrent fills", async () => {
  const cache = new ResponseCache<string>({ name: "test", maxEntries: 2, maxBytes: 1024, ttlMs: 1000 });
  let fills = 0;
  const first = cache.getOrCreate("same", async () => {
    fills += 1;
    return { body: Buffer.from("payload"), brotli: Buffer.from("br"), etag: "tag", contentType: "text/plain" };
  });
  const second = cache.getOrCreate("same", async () => {
    fills += 1;
    return { body: Buffer.from("other"), etag: "other", contentType: "text/plain" };
  });

  assert.equal((await first).body.toString(), "payload");
  assert.equal((await second).brotli?.toString(), "br");
  assert.equal(fills, 1);

  cache.clear();
  assert.equal(cache.peek("same"), undefined);
});

test("canonical offer cache key drops defaults and lpPerHour", () => {
  const explicit = responseCacheKey("/api/offers/top", {
    n: 100,
    basis: "best",
    minVolume: 0,
    minLpPerDay: 0,
    hideSuspicious: true,
    hideVanity: true,
    hideNoSecurity: false,
    standardLpOnly: false,
    bpc: "none",
    maxRiskTier: "NULLSEC",
    sortBy: "iskPerLp",
    lpPerHour: 30000
  });
  const bare = responseCacheKey("/api/offers/top", {});
  const custom = responseCacheKey("/api/offers/top", {
    n: 200,
    hideSuspicious: false,
    hideVanity: false,
    hideNoSecurity: true,
    standardLpOnly: true,
    bpc: "all",
    minVolume: 100,
    maxM3: 500,
    sortBy: "patient",
    lpPerHour: 50000
  });

  assert.equal(explicit, bare);
  assert.equal(responseCacheKey("/api/offers/top", { minLpPerDay: 5000 }), "/api/offers/top minLpPerDay=5000");
  assert.equal(custom, "/api/offers/top bpc=all&hideNoSecurity=true&hideSuspicious=false&hideVanity=false&maxM3=500&minVolume=100&n=200&sortBy=patient&standardLpOnly=true");
});

test("manufacturer-mode overrides participate in the canonical cache key", () => {
  // These params force the live calc path (custom fees / facility), so they must
  // change the response cache key — otherwise an override request short-circuits to
  // the materialized default-view body and silently serves the wrong numbers.
  const bare = responseCacheKey("/api/offers/top", {});
  assert.notEqual(responseCacheKey("/api/offers/top", { noMarketFees: true }), bare);
  assert.notEqual(responseCacheKey("/api/offers/top", { facility: "null-t2" }), bare);
  assert.notEqual(responseCacheKey("/api/offers/top", { costIndex: 10 }), bare);

  // The NPC facility and an absent/false override are the defaults — they must NOT
  // perturb the key (so default-view requests still hit the materialized body).
  assert.equal(responseCacheKey("/api/offers/top", { facility: "npc", noMarketFees: false }), bare);

  // Distinct overrides yield distinct keys (no in-memory cache collision).
  assert.notEqual(
    responseCacheKey("/api/offers/top", { bpc: "manufacture" }),
    responseCacheKey("/api/offers/top", { bpc: "manufacture", noMarketFees: true, facility: "null-t2", costIndex: 10 })
  );
});

test("applyLpPerHour scales from the active valuation basis", () => {
  const body = Buffer.from(
    JSON.stringify({
      rows: [{ isk_per_lp: 26447.11, isk_per_lp_instant: -12958.28, isk_per_lp_patient: 26447.11, sellable_lp_per_day: 1_000_000 }]
    })
  );

  const buy = JSON.parse(applyLpPerHour(body, 30000, "instantSell").body.toString("utf8"));
  const highest = JSON.parse(applyLpPerHour(body, 30000, "best").body.toString("utf8"));

  assert.equal(buy.rows[0].isk_per_hour, -388748400);
  assert.equal(highest.rows[0].isk_per_hour, 793413300);
});

test("applyLpPerHour leaves contract-priced rows without an hourly rate", () => {
  // A contract-priced ratio is a real one-off conversion rate, but no hourly
  // rate exists — the rewrite must not resurrect isk_per_hour for these rows.
  const body = Buffer.from(
    JSON.stringify({
      rows: [
        { isk_per_lp_patient: 96600, contract_priced: true, sellable_lp_per_day: null, isk_per_hour: null },
        { isk_per_lp_patient: 1200, sellable_lp_per_day: 80_000, isk_per_hour: 36000000 }
      ]
    })
  );

  const result = JSON.parse(applyLpPerHour(body, 50000, "best").body.toString("utf8"));

  assert.equal(result.rows[0].isk_per_hour, null);
  assert.equal(result.rows[1].isk_per_hour, 60000000);
});

test("materializeCanonicalResponses writes default JSON, CSV, and corps blobs", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (1, 'Cache Corp', 'HIGHSEC', 'STANDARD')").run();
  db.prepare("INSERT INTO types(type_id, name) VALUES (10, 'Cache Module'), (20, 'Suspicious Module')").run();
  db.prepare(`
    INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json)
    VALUES
      (101, 1, 1000, 0, 'now', '{}'),
      (102, 1, 1000, 0, 'now', '{}')
  `).run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (101, 10, 1), (102, 20, 1)").run();
  db.prepare(`
    INSERT INTO calc(
      offer_id, corp_id, offer_name, isk_per_lp_instant, isk_per_lp_patient,
      product_value_instant, product_value_patient, input_cost, build_cost,
      net_profit_instant, net_profit_patient, capital_required, roi_instant,
      roi_patient, days_of_supply, avg_daily_volume_28d, cargo_m3, is_suspicious, computed_at
    )
    VALUES
      (101, 1, 'Cache Module', 1200, 900, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 50, 1, 0, 'now'),
      (102, 1, 'Suspicious Module', 1600, 1100, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 200, 1, 1, 'now')
  `).run();

  const keys = materializeCanonicalResponses(db, generation);
  const rows = db.prepare("SELECT cache_key, generation, content_type, body, body_brotli, etag FROM response_cache ORDER BY cache_key").all() as Array<{
    cache_key: string;
    generation: number;
    content_type: string;
    body: Buffer;
    body_brotli: Buffer | null;
    etag: string;
  }>;

  assert.ok(keys.includes("/api/offers/top "));
  assert.ok(keys.includes("/api/offers/top n=200"));
  assert.ok(keys.includes("/api/offers/top.csv "));
  assert.ok(keys.includes("/api/corps "));
  assert.ok(rows.every((row) => row.generation === generation));
  assert.ok(rows.every((row) => row.etag === computeGenerationEtag(1)));
  assert.ok(rows.every((row) => row.body.length > 0));
  assert.ok(rows.every((row) => row.body_brotli && row.body_brotli.length > 0));
  const defaultBody = rows.find((row) => row.cache_key === "/api/offers/top ")?.body.toString("utf8") ?? "";
  assert.match(defaultBody, /Cache Module/);
  assert.doesNotMatch(defaultBody, /Suspicious Module/);
  // These calc rows have no stored summary, so the body comes from the fallback row: the listing
  // value, costs and profits are unknown (null), not 0. The drawer reads a null listing value as
  // "no sell orders"; before, the fallback said 0 and the drawer blamed missing market history.
  const fallbackRow = (JSON.parse(defaultBody) as { rows: Array<Record<string, unknown>> }).rows[0]!;
  assert.equal(fallbackRow.offer_name, "Cache Module");
  assert.equal(fallbackRow.product_value_patient, null);
  assert.equal(fallbackRow.input_cost, null);
  assert.equal(fallbackRow.net_profit_patient, null);

  db.close();
});

test("the manufacturer preset includes build fees and rejects v22 bodies and ETags without them", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  db.prepare(
    "INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_l4_l5_security_agent) VALUES (1, 'Build Corp', 'HIGHSEC', 'STANDARD', 1)"
  ).run();
  db.prepare("INSERT INTO types(type_id, name, category_id, category_name) VALUES (200, 'Faction BP', 9, 'Blueprint'), (300, 'Spiky BP', 9, 'Blueprint')").run();
  db.prepare("INSERT INTO types(type_id, name) VALUES (201, 'Built Module'), (301, 'Spiky Module'), (100, 'Plain Module'), (34, 'Tritanium')").run();
  insertBlueprintRecipe(db, 200, 201, [{ type_id: 34, quantity: 100 }]);
  insertBlueprintRecipe(db, 300, 301, [{ type_id: 34, quantity: 100 }]);
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_min_at_jita_44)
    VALUES (201, 5000, 4000, 5, 5, 1), (301, 5000, 4000, 5, 5, 1), (100, 1000, 900, 5, 5, 1), (34, 5, 4, 5, 5, 1)
  `).run();
  // Built Module trades healthily (clean row); Spiky Module's sell is >2x its 28d median
  // → PRICE_SPIKE (strong) → suspicious, so the suspicious build row must be excluded too.
  // Tritanium, the build material, trades billions of units a day; without history its
  // LOW_VOLUME + NO_HISTORY warnings would make the clean row suspicious as well.
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (201, 1000, 5000, 5200, 28, 'now'), (301, 1000, 1000, 5200, 28, 'now'), (34, 10000000000, 5, 5.5, 28, 'now')
  `).run();
  // Offer 2 = clean buildable blueprint; offer 1 = plain direct item (hidden — not buildable);
  // offer 3 = suspicious buildable blueprint (hidden — hideSuspicious default).
  db.prepare(`
    INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json)
    VALUES (1, 1, 1000, 0, 'now', '{}'), (2, 1, 1000, 0, 'now', '{}'), (3, 1, 1000, 0, 'now', '{}')
  `).run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (1, 100, 1), (2, 200, 1), (3, 300, 1)").run();
  // The manufacturer materialization restricts the candidate scan to manufacture rows
  // via has_manufactured_bpc, so the blueprint offers carry the flag and the plain one does not.
  db.prepare(`
    INSERT INTO calc(
      offer_id, corp_id, offer_name, has_manufactured_bpc, isk_per_lp_instant, isk_per_lp_patient,
      product_value_instant, product_value_patient, input_cost, build_cost,
      net_profit_instant, net_profit_patient, capital_required, roi_instant,
      roi_patient, days_of_supply, avg_daily_volume_28d, cargo_m3, computed_at
    )
    VALUES
      (1, 1, 'Plain Module', 0, 1000, 900, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 50, 1, 'now'),
      (2, 1, 'Faction BP (manufacture)', 1, 4, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 50, 1, 'now'),
      (3, 1, 'Spiky BP (manufacture)', 1, 4, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 50, 1, 'now')
  `).run();

  const keys = materializeCanonicalResponses(db, generation);
  const manufacturerKey = "/api/offers/top bpc=manufacture&facility=null-t2&noMarketFees=true";
  assert.ok(keys.includes(manufacturerKey), "manufacturer preset key missing");
  assert.ok(keys.includes("/api/offers/top bpc=manufacture&facility=null-t2&n=200&noMarketFees=true"));
  assert.ok(keys.includes("/api/offers/top bpc=manufacture&facility=null-t2&n=500&noMarketFees=true"));

  const body = db.prepare("SELECT body FROM response_cache WHERE cache_key=?").pluck().get(manufacturerKey) as Buffer;
  const payload = JSON.parse(body.toString("utf8")) as { rows: OfferSummary[] };
  // Blueprints only AND not suspicious: only the clean built blueprint survives — the
  // plain direct item (not buildable) and the spiky build row (suspicious) are both gone.
  assert.equal(payload.rows.length, 1);
  assert.match(payload.rows[0].offer_name, /Faction BP .*manufacture/);
  assert.ok(!payload.rows.some((row) => /Spiky/.test(row.offer_name)), "suspicious build row leaked");
  // lpPerHour is baked at the canonical 30000 rate (matching the live route), so the
  // ISK/hr column is populated rather than null for this non-contract row.
  assert.equal(payload.rows[0].contract_priced, false);
  assert.ok((payload.rows[0].isk_per_hour ?? 0) > 0, "manufacturer row served a null/zero isk_per_hour");
  assert.equal(payload.rows[0].isk_per_hour, payload.rows[0].isk_per_lp! * 30000);
  assert.equal(payload.rows[0].detail_summary.buildSaleFeeRate, 0);

  // The old preset had a fee amount but no rate. Revalidate both the server's
  // saved body and a browser holding the old list while the generation is unchanged.
  delete payload.rows[0].detail_summary.buildSaleFeeRate;
  db.prepare("UPDATE response_cache SET etag=?, body=?, body_brotli=NULL WHERE cache_key=?").run(
    `W/"gen-${generation}-v22"`, Buffer.from(JSON.stringify(payload)), manufacturerKey
  );
  assert.equal(readMaterializedResponse(db, manufacturerKey), null);
  const app = Fastify();
  try {
    await registerOfferRoutes(app, db, createLiveComputeBudget());
    const url = "/api/offers/top?bpc=manufacture&facility=null-t2&noMarketFees=true";
    const etag = responseEtag(generation, offerListEtagInput(manufacturerKey, {}));
    const response = await app.inject({ url, headers: { "if-none-match": etag.replace(/-v\d+-/, "-v22-") } });
    assert.equal(response.statusCode, 200);
    assert.equal(response.headers.etag, etag);
    assert.equal(response.json().rows[0].detail_summary.buildSaleFeeRate, 0);
    const skilled = await app.inject("/api/offers/top?bpc=manufacture&basis=instantSell&acc=5&bro=5");
    assert.ok(Math.abs(skilled.json().rows[0].detail_summary.buildSaleFeeRate - 0.04875) < 1e-12);
  } finally {
    await app.close();
    db.close();
    clearResponseCaches();
  }
});

test("materializeCanonicalResponses logs build, compression, and database timings", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  const originalLog = console.log;
  const entries: unknown[] = [];
  console.log = (message?: unknown) => {
    if (typeof message === "string" && message.includes('"component":"response_materialize"')) {
      entries.push(JSON.parse(message));
    }
  };

  try {
    materializeCanonicalResponses(db, generation);
  } finally {
    console.log = originalLog;
    db.close();
  }

  const entry = entries[0] as
    | { component?: string; keys?: number; build_ms?: number; compress_ms?: number; db_ms?: number; duration_ms?: number }
    | undefined;
  assert.equal(entry?.component, "response_materialize");
  assert.equal(typeof entry?.keys, "number");
  assert.equal(typeof entry?.build_ms, "number");
  assert.equal(typeof entry?.compress_ms, "number");
  assert.equal(typeof entry?.db_ms, "number");
  assert.equal(typeof entry?.duration_ms, "number");
});

test("materializeCanonicalResponses uses current calc flags over stale embedded summaries", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (1, 'Cache Corp', 'HIGHSEC', 'STANDARD')").run();
  db.prepare("INSERT INTO types(type_id, name) VALUES (10, 'Cache Module')").run();
  db.prepare("INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (101, 1, 1000, 0, 'now', '{}')").run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (101, 10, 1)").run();
  const staleSummary = JSON.stringify({
    offer_id: 101,
    offer_name: "Cache Module",
    flags: [{ code: "PRICE_SPIKE", severity: "strong", message: "stale embedded summary" }],
    // Every persisted summary carries the drawer block (summarizeOfferCalc); materialize
    // rewrites its store count.
    detail_summary: { store: { corpName: "Cache Corp", storeCount: 1, storeNames: "Cache Corp" } }
  });
  db.prepare(`
    INSERT INTO calc(
      offer_id, corp_id, offer_name, flags_json, api_summary_json,
      isk_per_lp_instant, isk_per_lp_patient,
      product_value_instant, product_value_patient, input_cost, build_cost,
      net_profit_instant, net_profit_patient, capital_required, roi_instant,
      roi_patient, days_of_supply, avg_daily_volume_28d, cargo_m3, is_suspicious, computed_at
    )
    VALUES (101, 1, 'Cache Module', '[]', ?, 1200, 900, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 50, 1, 0, 'now')
  `).run(staleSummary);

  materializeCanonicalResponses(db, generation);
  const defaultBody = db.prepare("SELECT body FROM response_cache WHERE cache_key=?").pluck().get("/api/offers/top ") as Buffer;
  const payload = JSON.parse(defaultBody.toString("utf8")) as { rows: Array<{ flags: unknown[] }> };
  assert.deepEqual(payload.rows[0]?.flags, []);

  db.close();
});

test("materializeCanonicalResponses writes hot sort variants for default filters", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (1, 'Sort Corp', 'HIGHSEC', 'STANDARD')").run();
  db.prepare("INSERT INTO types(type_id, name) VALUES (10, 'Instant Module'), (20, 'Volume Module')").run();
  db.prepare(`
    INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json)
    VALUES
      (101, 1, 1000, 100, 'now', '{}'),
      (102, 1, 500, 5000, 'now', '{}')
  `).run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (101, 10, 1), (102, 20, 1)").run();
  db.prepare(`
    INSERT INTO calc(
      offer_id, corp_id, offer_name, isk_per_lp_instant, isk_per_lp_patient,
      product_value_instant, product_value_patient, input_cost, build_cost,
      net_profit_instant, net_profit_patient, capital_required, roi_instant,
      roi_patient, days_of_supply, avg_daily_volume_28d, cargo_m3, computed_at
    )
    VALUES
      (101, 1, 'Instant Module', 2000, 800, 0, 0, 0, 0, 0, 0, 0, 1.2, 0, NULL, 100, 1, 'now'),
      (102, 1, 'Volume Module', 1000, 700, 0, 0, 0, 0, 0, 0, 0, 0.6, 0, NULL, 2000, 1, 'now')
  `).run();

  materializeCanonicalResponses(db, generation);
  const keys = db.prepare("SELECT cache_key FROM response_cache ORDER BY cache_key").pluck().all() as string[];
  for (const sortBy of ["instant", "patient", "lp", "isk", "roi", "iskPerHour", "volume", "lpPerDay"]) {
    assert.ok(keys.includes(`/api/offers/top sortBy=${sortBy}`), sortBy);
  }
  // The LP/day list is a first page only: the page asks for 100 rows and nothing else sorts by it.
  assert.ok(!keys.some((key) => /n=\d+&sortBy=lpPerDay/.test(key)));
  for (const sortBy of ["instant", "patient", "volume"]) {
    assert.ok(keys.includes(`/api/offers/top n=200&sortBy=${sortBy}`), sortBy);
    assert.ok(keys.includes(`/api/offers/top n=500&sortBy=${sortBy}`), sortBy);
  }
  assert.ok(!keys.includes("/api/offers/top sortBy=rank"));

  const defaultBody = db.prepare("SELECT body FROM response_cache WHERE cache_key=?").pluck().get("/api/offers/top ") as Buffer;
  const volumeBody = db.prepare("SELECT body FROM response_cache WHERE cache_key=?").pluck().get("/api/offers/top sortBy=volume") as Buffer;
  const defaultRows = JSON.parse(defaultBody.toString("utf8")) as { rows: Array<{ offer_name: string }> };
  const volumeRows = JSON.parse(volumeBody.toString("utf8")) as { rows: Array<{ offer_name: string }> };
  assert.equal(defaultRows.rows[0].offer_name, "Instant Module");
  assert.equal(volumeRows.rows[0].offer_name, "Volume Module");

  db.close();
});

test("offers route serves pre-rendered response_cache blobs with generation 304 support", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  const etag = computeGenerationEtag(generation);
  const body = Buffer.from(JSON.stringify({ rows: [{ offer_id: 42, isk_per_hour: 36_000_000 }] }));
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, 'now')
  `).run("/api/offers/top ", generation, "application/json; charset=utf-8", body, Buffer.from("brotli-body"), etag);

  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());

  const hit = await app.inject("/api/offers/top?n=100&minVolume=0&hideVanity=true&lpPerHour=30000");
  const brotliHit = await app.inject({
    url: "/api/offers/top?n=100&lpPerHour=30000",
    headers: { "accept-encoding": "br" }
  });
  // The client ETag now fingerprints the body, not just the generation; the default
  // (lpPerHour 30000) and absent-lpPerHour requests share it. Revalidate with it.
  const clientEtag = hit.headers.etag as string;
  const notModified = await app.inject({ url: "/api/offers/top", headers: { "if-none-match": clientEtag } });

  await app.close();
  db.close();

  assert.equal(hit.statusCode, 200);
  assert.match(clientEtag, /^W\/"gen-1-v\d+-[0-9a-f]{16}"$/);
  assert.notEqual(clientEtag, etag, "client etag is body-fingerprinted, not the stored generation etag");
  assert.deepEqual(JSON.parse(hit.body), { rows: [{ offer_id: 42, isk_per_hour: 36_000_000 }] });
  assert.equal(brotliHit.headers["content-encoding"], "br");
  assert.equal(notModified.statusCode, 304);
  assert.equal(notModified.body, "");
});

test("ETag distinguishes lpPerHour variants so a replayed If-None-Match cannot 304 the wrong body", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  const stored = computeGenerationEtag(generation);
  const body = Buffer.from(JSON.stringify({ rows: [{ offer_id: 42, isk_per_lp_instant: 1000, isk_per_hour: 30_000_000 }] }));
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES ('/api/offers/top ', ?, 'application/json; charset=utf-8', ?, ?, ?, 'now')
  `).run(generation, body, Buffer.from("br"), stored);

  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());

  const def = await app.inject("/api/offers/top?lpPerHour=30000");
  const doubled = await app.inject("/api/offers/top?lpPerHour=60000");
  // Replay the default request's ETag against the 60000 request — must NOT 304 onto
  // the (differently-rewritten) body; it must serve 200 with the correct etag.
  const crossReplay = await app.inject({ url: "/api/offers/top?lpPerHour=60000", headers: { "if-none-match": def.headers.etag as string } });

  await app.close();
  db.close();

  assert.notEqual(def.headers.etag, doubled.headers.etag, "different lpPerHour must yield different etags");
  assert.equal(crossReplay.statusCode, 200, "an etag from a different lpPerHour must not produce a 304");
  assert.equal(crossReplay.headers.etag, doubled.headers.etag);
});

test("materialized response_cache ignores blobs from older response schemas", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, 'now')
  `).run(
    "/api/offers/top ",
    generation,
    "application/json; charset=utf-8",
    Buffer.from(JSON.stringify({ rows: [{ avg_daily_volume_30d: 10 }] })),
    null,
    'W/"gen-1"'
  );

  assert.equal(readMaterializedResponse(db, "/api/offers/top "), null);

  db.close();
});

test("materialized response_cache ignores same-generation blobs from prior payload versions", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, 'now')
  `).run(
    "/api/offers/top ",
    generation,
    "application/json; charset=utf-8",
    Buffer.from(JSON.stringify({ rows: [{ corp_name: "Outer Ring Excavations" }] })),
    null,
    'W/"gen-1-v2"'
  );

  assert.equal(readMaterializedResponse(db, "/api/offers/top "), null);

  db.close();
});

test("materialized response_cache ignores v5 blobs computed from the legacy bp_manufacture recipes", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  // A v5 body baked before the SDE blueprint import worked: no manufacture rows for
  // blueprints missing from bp_manufacture, stale materials for the rest.
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, 'now')
  `).run(
    "/api/offers/top ",
    generation,
    "application/json; charset=utf-8",
    Buffer.from(JSON.stringify({ rows: [{ offer_name: "Noise-15 'Needlejack' Filament Blueprint (manufacture)" }] })),
    null,
    `W/"gen-${generation}-v5"`
  );

  assert.equal(readMaterializedResponse(db, "/api/offers/top "), null);
  assert.notEqual(computeGenerationEtag(generation), `W/"gen-${generation}-v5"`);

  db.close();
});

test("materialized response_cache ignores v6 blobs with truncated store counts and quoted CSV negatives", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  const insert = db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, ?, ?, NULL, ?, 'now')
  `);
  // v6 bodies: the page's last grouped row reports store_count 1 when more stores share it, and
  // the CSV apostrophe-prefixes negative metrics.
  insert.run(
    "/api/offers/top ",
    generation,
    "application/json; charset=utf-8",
    Buffer.from(JSON.stringify({ rows: [{ offer_name: "Zainou 'Deadeye' Sharpshooter ST-903", store_count: 1 }] })),
    `W/"gen-${generation}-v6"`
  );
  insert.run(
    "/api/offers/top.csv ",
    generation,
    "text/csv; charset=utf-8",
    Buffer.from("rank,isk_per_lp_instant\n1,\"'-883.471264367816\"\n"),
    `W/"gen-${generation}-v6"`
  );

  assert.equal(readMaterializedResponse(db, "/api/offers/top "), null);
  assert.equal(readMaterializedResponse(db, "/api/offers/top.csv "), null);
  assert.notEqual(computeGenerationEtag(generation), `W/"gen-${generation}-v6"`);

  db.close();
});

test("materialized response_cache ignores v7 blobs that price unsold inputs at 0 ISK", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  const insert = db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, ?, ?, NULL, ?, 'now')
  `);
  // v7 bodies: a Navy hull whose State Military Stockpile Supply Package has no sell orders shows
  // input_cost 0 and a ratio without UNPRICED_INPUT, and sortBy=lp pages hold fewer than n rows.
  insert.run(
    "/api/offers/top ",
    generation,
    "application/json; charset=utf-8",
    Buffer.from(JSON.stringify({ rows: [{ offer_name: "Federation Navy Comet", input_cost: 0, isk_per_lp: 6480, flags: [] }] })),
    `W/"gen-${generation}-v7"`
  );
  insert.run(
    "/api/offers/top sortBy=lp",
    generation,
    "application/json; charset=utf-8",
    Buffer.from(JSON.stringify({ rows: Array.from({ length: 85 }, (_, index) => ({ rank: index + 1 })) })),
    `W/"gen-${generation}-v7"`
  );

  assert.equal(readMaterializedResponse(db, "/api/offers/top "), null);
  assert.equal(readMaterializedResponse(db, "/api/offers/top sortBy=lp"), null);
  assert.notEqual(computeGenerationEtag(generation), `W/"gen-${generation}-v7"`);

  db.close();
});

test("materialized response_cache ignores v8 blobs and v8 ETags keyed by raw query values", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  // v8 keyed every spelling of a query separately: n=1000 and n=99999 were two keys, two
  // computations and two ETags for one body, and a browser holding the n=99999 ETag could never
  // revalidate against the n=1000 one.
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES ('/api/offers/top ', ?, 'application/json; charset=utf-8', ?, NULL, ?, 'now')
  `).run(generation, Buffer.from(JSON.stringify({ rows: [{ offer_name: "Federation Navy Comet", isk_per_lp: 1290 }] })), `W/"gen-${generation}-v8"`);

  assert.equal(readMaterializedResponse(db, "/api/offers/top "), null);
  assert.notEqual(computeGenerationEtag(generation), `W/"gen-${generation}-v8"`);
  // The canonical key is what changed: these were three keys in v8 and are one now.
  const keys = new Set(
    [{ n: 1000 }, { n: 99_999 }, { n: 1000, sortBy: "iskPerLp" as const, acc: 0 }].map((query) =>
      responseCacheKey("/api/offers/top", canonicalOfferQuery(query))
    )
  );
  assert.deepEqual([...keys], ["/api/offers/top n=1000"]);

  db.close();
});

test("a v9 /api/corps body without factions is not served after the deploy, and its ETag does not revalidate", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  db.prepare("INSERT INTO factions(faction_id, name) VALUES (500001, 'Caldari State')").run();
  db.prepare(
    "INSERT INTO corporations(corp_id, name, faction_id, risk_tier, lp_source_tier, has_lp_store) VALUES (1000035, 'Caldari Navy', 500001, 'HIGHSEC', 'STANDARD', 1)"
  ).run();
  // What the last v9 compute materialized: the same generation, rows only.
  const v9Etag = `W/"gen-${generation}-v9"`;
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, 'application/json; charset=utf-8', ?, NULL, ?, 'now')
  `).run(
    responseCacheKey("/api/corps", {}),
    generation,
    Buffer.from(JSON.stringify({ rows: [{ corp_id: 1000035, name: "Caldari Navy", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" }] })),
    v9Etag
  );

  assert.equal(readMaterializedResponse(db, responseCacheKey("/api/corps", {})), null);
  assert.notEqual(computeGenerationEtag(generation), v9Etag);
  const app = Fastify();
  await registerCorpRoutes(app, db, createLiveComputeBudget());
  const response = await app.inject({ url: "/api/corps", headers: { "if-none-match": v9Etag } });
  assert.equal(response.statusCode, 200, "a browser holding the v9 body gets the new one");
  assert.equal(response.headers.etag, computeGenerationEtag(generation));
  assert.deepEqual(response.json().factions, [{ faction_id: 500001, name: "Caldari State", corp_count: 1, corp_ids: [1000035] }]);

  await app.close();
  db.close();
});

test("v10 bodies that walk sell-order listings up the asks are not served after the deploy, and their ETags do not revalidate", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  // What the last v10 compute materialized for the default list: the Zainou 'Gypsy' SA-705 listing
  // walked up 3 asks at 132M, 1 at 132.9M and 1 at 290.1M, with the source orders shown as consumed.
  const v10Etag = `W/"gen-${generation}-v10"`;
  const insert = db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, ?, ?, NULL, ?, 'now')
  `);
  insert.run(
    responseCacheKey("/api/offers/top", {}),
    generation,
    "application/json; charset=utf-8",
    Buffer.from(
      JSON.stringify({
        rows: [
          {
            offer_name: "Zainou 'Gypsy' Signature Analysis SA-705",
            product_value_patient: 954_900_000,
            detail_summary: { sourceOrders: { items: [{ quantity: 1, avgPrice: 290_100_000, insufficientDepth: false }] } }
          }
        ]
      })
    ),
    v10Etag
  );
  insert.run(responseCacheKey("/api/offers/top.csv", {}), generation, "text/csv; charset=utf-8", Buffer.from("rank,isk_per_lp_patient\n1,668.4\n"), v10Etag);

  assert.equal(readMaterializedResponse(db, responseCacheKey("/api/offers/top", {})), null);
  assert.equal(readMaterializedResponse(db, responseCacheKey("/api/offers/top.csv", {})), null);
  assert.doesNotMatch(computeGenerationEtag(generation), /-v10"$/);

  // A browser revalidating the v10 list with its list ETag gets the new body, not a 304.
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  const listEtag = responseEtag(generation, offerListEtagInput(responseCacheKey("/api/offers/top", canonicalOfferQuery({})), {}));
  const v10ListEtag = listEtag.replace(/-v\d+-/, "-v10-");
  assert.notEqual(v10ListEtag, listEtag);
  const response = await app.inject({ url: "/api/offers/top", headers: { "if-none-match": v10ListEtag } });
  assert.equal(response.statusCode, 200, "a browser holding the v10 body gets the new one");
  assert.equal(response.headers.etag, listEtag);
  assert.deepEqual(response.json(), { rows: [] });

  await app.close();
  db.close();
});

test("v11 bodies that name a grouped row by its lowest offer id are not served after the deploy, and their ETags do not revalidate", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  // What the last v11 compute materialized for the default list (production copy, 2026-12-04): rank 1
  // names Syndicate Bank, the store with the lowest offer id, while its store list starts with
  // State Syndicate; its drawer shows Syndicate Bank's HQ station.
  const v11Etag = `W/"gen-${generation}-v11"`;
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, 'application/json; charset=utf-8', ?, NULL, ?, 'now')
  `).run(
    responseCacheKey("/api/offers/top", {}),
    generation,
    Buffer.from(
      JSON.stringify({
        rows: [
          {
            rank: 1,
            offer_id: 1000144016106,
            corp_id: 1000144,
            corp_name: "Syndicate Bank",
            offer_name: "Surgical Warp Disrupt Probe",
            store_count: 3,
            store_options: [
              { corp_id: 1000147, corp_name: "State Syndicate" },
              { corp_id: 1000144, corp_name: "Syndicate Bank" },
              { corp_id: 1000146, corp_name: "Syndicate Space Police" }
            ],
            detail_summary: { store: { corpName: "Syndicate Bank", station: "X-BV98 VIII - Moon 5 - Syndicate Bank Depository", storeCount: 3 } }
          }
        ]
      })
    ),
    v11Etag
  );

  assert.equal(readMaterializedResponse(db, responseCacheKey("/api/offers/top", {})), null);
  assert.notEqual(computeGenerationEtag(generation), v11Etag);

  // A browser revalidating the v11 list with its list ETag gets the new body, not a 304.
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  const listEtag = responseEtag(generation, offerListEtagInput(responseCacheKey("/api/offers/top", canonicalOfferQuery({})), {}));
  const v11ListEtag = listEtag.replace(/-v\d+-/, "-v11-");
  assert.notEqual(v11ListEtag, listEtag);
  const response = await app.inject({ url: "/api/offers/top", headers: { "if-none-match": v11ListEtag } });
  assert.equal(response.statusCode, 200, "a browser holding the v11 body gets the new one");
  assert.equal(response.headers.etag, listEtag);
  assert.deepEqual(response.json(), { rows: [] });

  await app.close();
  db.close();
});

test("v12 bodies that flag a row with no sell orders THIN_BOOK and OFF_HUB are not served after the deploy, and their ETags do not revalidate", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  // Republic Fleet 220mm Autocannon, the live Jita book of 2026-12-04: bids, not one sell order.
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_lp_store) VALUES (1000046, 'Republic Fleet', 'HIGHSEC', 'STANDARD', 1)").run();
  db.prepare("INSERT INTO types(type_id, name, packaged_volume) VALUES (16051, 'Republic Fleet 220mm Autocannon', 10)").run();
  db.prepare(
    "INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (1000046003709, 3709, 1000046, 21000, 8400000, 'now', '{}')"
  ).run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (1000046003709, 16051, 1)").run();
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (16051, NULL, 55300000, 0, 11, NULL, 0)
  `).run();
  db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (16051, 'buy', 0, 7470979799, 55300000, 1, 60003760, 30000142, 1)
  `).run();
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (16051, 3.82142857142857, 96500000, 118800000, 12, 'now')
  `).run();
  recomputeAndPersist(db);
  const generation = bumpComputeGeneration(db);
  const query = { hideSuspicious: false, hideNoSecurity: false };
  const key = responseCacheKey("/api/offers/top", canonicalOfferQuery({ ...query }));
  // What a v12 server sent for this list: the row carried THIN_BOOK and OFF_HUB ("Cheapest sell
  // order is not at Jita 4-4", about an order that does not exist).
  const v12Etag = `W/"gen-${generation}-v12"`;
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, 'application/json; charset=utf-8', ?, NULL, ?, 'now')
  `).run(
    key,
    generation,
    Buffer.from(
      JSON.stringify({
        rows: [
          {
            rank: 1,
            offer_id: 1000046003709,
            offer_name: "Republic Fleet 220mm Autocannon",
            product_value_patient: null,
            is_suspicious: true,
            flags: [
              { code: "THIN_BOOK", severity: "warn", message: "Output Republic Fleet 220mm Autocannon: Sell book is concentrated in very few orders." },
              { code: "OFF_HUB", severity: "warn", message: "Output Republic Fleet 220mm Autocannon: Cheapest sell order is not at Jita 4-4." }
            ]
          }
        ]
      })
    ),
    v12Etag
  );

  assert.equal(readMaterializedResponse(db, key), null);
  assert.notEqual(computeGenerationEtag(generation), v12Etag);

  // A browser revalidating the v12 list with its list ETag gets the new body, not a 304.
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  const url = "/api/offers/top?hideSuspicious=false&hideNoSecurity=false";
  const listEtag = (await app.inject(url)).headers.etag;
  assert.equal(typeof listEtag, "string");
  const v12ListEtag = String(listEtag).replace(/-v\d+-/, "-v12-");
  assert.notEqual(v12ListEtag, listEtag);
  const response = await app.inject({ url, headers: { "if-none-match": v12ListEtag } });
  assert.equal(response.statusCode, 200, "a browser holding the v12 body gets the new one");
  assert.equal(response.headers.etag, listEtag);
  const rows = (response.json() as { rows: Array<{ offer_name: string; flags: Array<{ code: string; severity: string }> }> }).rows;
  assert.deepEqual(
    rows.map((row) => [row.offer_name, row.flags.map((flag) => `${flag.code}:${flag.severity}`)]),
    [["Republic Fleet 220mm Autocannon", ["NO_SELL_ORDERS:strong"]]]
  );

  await app.close();
  db.close();
});

test("v13 bodies that name an HQ station on a named planet without its name are not served after the deploy, and their ETags do not revalidate", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  // Emperor Family and its HQ, the Amarr trade hub, as importer version 5 writes them; ESI names the
  // station "Amarr VIII (Oris) - Emperor Family Academy" (2026-12-04). The offer, its product and
  // the Jita book of the product are production rows of 2026-12-04.
  db.prepare(`
    INSERT INTO corporations(corp_id, name, faction_id, hq_station_id, hq_station_name, hq_system_id, hq_system_name,
      hq_security_status, risk_tier, access_risk_tier, lp_source_tier, has_lp_store, has_earnable_lp_source, has_l4_l5_security_agent)
    VALUES (1000086, 'Emperor Family', 500003, 60008494, 'Amarr VIII (Oris) - Emperor Family Academy', 30002187, 'Amarr',
      0.949, 'HIGHSEC', 'HIGHSEC', 'STANDARD', 1, 1, 1)
  `).run();
  db.prepare("INSERT INTO types(type_id, name, packaged_volume) VALUES (13287, 'Limited Cybernetic Subprocessor', 1)").run();
  db.prepare(
    "INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (1000086003417, 3417, 1000086, 750, 750000, 'now', '{}')"
  ).run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (1000086003417, 13287, 1)").run();
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
    VALUES (13287, 600000, 400000, 28, 10, 0.00263157894736842, 1)
  `).run();
  const book = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (13287, ?, ?, ?, ?, ?, 60003760, 30000142, 1)
  `);
  book.run("buy", 0, 7484867087, 400000, 19);
  book.run("sell", 0, 7483220715, 600000, 1);
  book.run("sell", 1, 7474359985, 611900, 34);
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (13287, 30.7142857142857, 422532.32, 624234.69, 28, 'now')
  `).run();
  recomputeAndPersist(db);
  const generation = bumpComputeGeneration(db);
  const key = responseCacheKey("/api/offers/top", canonicalOfferQuery({ hideSuspicious: false, hideNoSecurity: false }));
  // What a v13 server sent: the HQ station built from the system and the planet number.
  const v13Etag = `W/"gen-${generation}-v13"`;
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, 'application/json; charset=utf-8', ?, NULL, ?, 'now')
  `).run(
    key,
    generation,
    Buffer.from(
      JSON.stringify({
        rows: [
          {
            rank: 1,
            offer_id: 1000086003417,
            offer_name: "Limited Cybernetic Subprocessor",
            corp_id: 1000086,
            corp_name: "Emperor Family",
            corp_station: "Amarr VIII - Emperor Family Academy",
            detail_summary: { store: { corpName: "Emperor Family", station: "Amarr VIII - Emperor Family Academy", storeCount: 1 } }
          }
        ]
      })
    ),
    v13Etag
  );

  assert.equal(readMaterializedResponse(db, key), null);
  assert.notEqual(computeGenerationEtag(generation), v13Etag);

  // A browser revalidating the v13 list with its list ETag gets the new body, not a 304.
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  const url = "/api/offers/top?hideSuspicious=false&hideNoSecurity=false";
  const listEtag = (await app.inject(url)).headers.etag;
  assert.equal(typeof listEtag, "string");
  const v13ListEtag = String(listEtag).replace(/-v\d+-/, "-v13-");
  assert.notEqual(v13ListEtag, listEtag);
  const response = await app.inject({ url, headers: { "if-none-match": v13ListEtag } });
  assert.equal(response.statusCode, 200, "a browser holding the v13 body gets the new one");
  assert.equal(response.headers.etag, listEtag);
  const rows = (response.json() as { rows: Array<{ offer_id: number; corp_station: string }> }).rows;
  assert.deepEqual(
    rows.map((row) => [row.offer_id, row.corp_station]),
    [[1000086003417, "Amarr VIII (Oris) - Emperor Family Academy"]]
  );

  await app.close();
  db.close();
});

test("v14 bodies that flag a contract-priced required input THIN_BOOK and OFF_HUB are not served after the deploy, and their ETags do not revalidate", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  // The Caldari Navy Raven Navy Issue Blueprint offer (1000035004318) with two of its five legs, from
  // the production copy of 2026-12-05: Taisu Magdesh's Insignia has no order and 3 contract asks
  // from 1M, so it is 1,000,000 of the 1,399,500 ISK capital.
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_lp_store) VALUES (1000035, 'Caldari Navy', 'HIGHSEC', 'STANDARD', 1)").run();
  db.prepare(`
    INSERT INTO types(type_id, name, category_id, category_name, packaged_volume) VALUES
      (17637, 'Raven Navy Issue Blueprint', 9, 'Blueprint', 0.01),
      (17636, 'Raven Navy Issue', 6, 'Ship', 50000),
      (17244, 'Dread Guristas Crystal Tag', 17, 'Commodity', 0.1),
      (17639, 'Taisu Magdesh''s Insignia', 17, 'Commodity', 0.1)
  `).run();
  insertBlueprintRecipe(db, 17637, 17636, [{ type_id: 34, quantity: 8_000_000 }]);
  db.prepare(
    "INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (1000035004318, 4318, 1000035, 500000, 0, 'now', '{}')"
  ).run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (1000035004318, 17637, 1)").run();
  db.prepare("INSERT INTO offer_required_items(offer_id, type_id, quantity) VALUES (1000035004318, 17244, 1), (1000035004318, 17639, 1)").run();
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44) VALUES
      (17637, NULL, NULL, 0, 0, NULL, 0),
      (17244, 399500, 291100, 84, 6, 0.010852469329978, 1),
      (17639, NULL, NULL, 0, 0, NULL, 0)
  `).run();
  db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (17244, 'sell', 0, 7485447639, 399500, 69, 60003760, 30000142, 1)
  `).run();
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (17244, 352.5, 294100, 435700, 28, 'now')
  `).run();
  // Contract prices count for 30 days from their rollup, so the rollup is stamped now.
  const contractPrice = db.prepare(
    "INSERT INTO contract_prices(type_id, ask_count, ask_min, ask_median, is_bpc, runs_modal, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  contractPrice.run(17637, 21, 118_000_000, 120_000_000, 1, 1, new Date().toISOString());
  contractPrice.run(17639, 3, 1_000_000, 2_500_000, 0, null, new Date().toISOString());
  recomputeAndPersist(db);
  const generation = bumpComputeGeneration(db);
  const query = { hideSuspicious: false, hideNoSecurity: false, bpc: "sell" } as const;
  const key = responseCacheKey("/api/offers/top", canonicalOfferQuery({ ...query }));
  // What a v14 server sent for this list: the insignia carried THIN_BOOK and OFF_HUB, about sell
  // orders it does not have.
  const v14Etag = `W/"gen-${generation}-v14"`;
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, 'application/json; charset=utf-8', ?, NULL, ?, 'now')
  `).run(
    key,
    generation,
    Buffer.from(
      JSON.stringify({
        rows: [
          {
            rank: 1,
            offer_id: 1000035004318 + 500_000_000_000_000,
            offer_name: "Raven Navy Issue Blueprint (sell)",
            is_suspicious: true,
            flags: [
              { code: "LOW_VOLUME", severity: "warn", message: "Required input Taisu Magdesh's Insignia: 28d average daily volume is below 100 units and 250m ISK." },
              { code: "THIN_BOOK", severity: "warn", message: "Required input Taisu Magdesh's Insignia: Sell book is concentrated in very few orders." },
              { code: "NO_HISTORY", severity: "warn", message: "Required input Taisu Magdesh's Insignia: Market history has fewer than seven days." },
              { code: "OFF_HUB", severity: "warn", message: "Required input Taisu Magdesh's Insignia: Cheapest sell order is not at Jita 4-4." },
              { code: "CONTRACT_PRICED", severity: "warn", message: "Output Raven Navy Issue Blueprint: Valued from 21 public-contract asks (as of 2026-12-04); sells via contracts only, no instant-sell channel." }
            ]
          }
        ]
      })
    ),
    v14Etag
  );

  assert.equal(readMaterializedResponse(db, key), null);
  assert.notEqual(computeGenerationEtag(generation), v14Etag);

  // A browser revalidating the v14 list with its list ETag gets the new body, not a 304.
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  const url = "/api/offers/top?hideSuspicious=false&hideNoSecurity=false&bpc=sell";
  const listEtag = (await app.inject(url)).headers.etag;
  assert.equal(typeof listEtag, "string");
  const v14ListEtag = String(listEtag).replace(/-v\d+-/, "-v14-");
  assert.notEqual(v14ListEtag, listEtag);
  const response = await app.inject({ url, headers: { "if-none-match": v14ListEtag } });
  assert.equal(response.statusCode, 200, "a browser holding the v14 body gets the new one");
  assert.equal(response.headers.etag, listEtag);
  const rows = (response.json() as { rows: Array<{ offer_name: string; flags: Array<{ code: string; severity: string }> }> }).rows;
  assert.deepEqual(
    rows.map((row) => [row.offer_name, row.flags.map((flag) => `${flag.code}:${flag.severity}`)]),
    [["Raven Navy Issue Blueprint (sell)", ["CONTRACT_PRICED_INPUT:warn", "LOW_VOLUME:warn", "NO_HISTORY:warn", "CONTRACT_PRICED:warn"]]]
  );

  await app.close();
  db.close();
});

test("v16 bodies that count LP the market cannot take in ISK/hour are not served after the deploy, and their ETags do not revalidate", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  // What the last v16 compute materialized for the default list and for the ISK/hour list: the
  // probe at ratio x 30,000 LP/hour, against a market that takes the output of 327 LP a day, and
  // no sellable_lp_per_day for the per-request rewrite to cap with.
  const v16Etag = `W/"gen-${generation}-v16"`;
  const insert = db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, 'application/json; charset=utf-8', ?, NULL, ?, 'now')
  `);
  const v16Body = Buffer.from(
    JSON.stringify({
      rows: [
        {
          offer_name: "Surgical Warp Disrupt Probe",
          lp_cost: 150,
          isk_per_lp: 35426.33,
          isk_per_lp_patient: 35426.33,
          avg_daily_volume_28d: 436.57,
          isk_per_hour: 1_062_790_000
        }
      ]
    })
  );
  const lists: Array<[string, OfferQuery]> = [
    ["/api/offers/top", {}],
    ["/api/offers/top?sortBy=iskPerHour", { sortBy: "iskPerHour" }]
  ];
  for (const [, query] of lists) {
    const key = responseCacheKey("/api/offers/top", canonicalOfferQuery(query));
    insert.run(key, generation, v16Body, v16Etag);
    assert.equal(readMaterializedResponse(db, key), null);
  }
  assert.doesNotMatch(computeGenerationEtag(generation), /-v16"$/);

  // A browser revalidating a v16 list with its list ETag gets the new body, not a 304.
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  for (const [url, query] of lists) {
    const listEtag = responseEtag(generation, offerListEtagInput(responseCacheKey("/api/offers/top", canonicalOfferQuery(query)), {}));
    const v16ListEtag = listEtag.replace(/-v\d+-/, "-v16-");
    assert.notEqual(v16ListEtag, listEtag);
    const response = await app.inject({ url, headers: { "if-none-match": v16ListEtag } });
    assert.equal(response.statusCode, 200, `${url}: a browser holding the v16 body gets the new one`);
    assert.equal(response.headers.etag, listEtag);
    assert.deepEqual(response.json(), { rows: [] });
  }

  await app.close();
  db.close();
});

test("v17 bodies that give either side half of the volume are not served after the deploy, and their ETags do not revalidate", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  // What the last v17 compute materialized: the probe's fill time and its LP a day at half of
  // 436.57 units a day, and neither sell_order_share nor sellable_volume_share, which the page
  // reads to say whether a rate was measured or assumed.
  const v17Etag = `W/"gen-${generation}-v17"`;
  const insert = db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, 'application/json; charset=utf-8', ?, NULL, ?, 'now')
  `);
  const v17Body = Buffer.from(
    JSON.stringify({
      rows: [
        {
          offer_name: "Surgical Warp Disrupt Probe",
          lp_cost: 150,
          isk_per_lp: 35426.33,
          isk_per_lp_patient: 35426.33,
          avg_daily_volume_28d: 436.57,
          days_to_fill: 1.93,
          sellable_lp_per_day: 327.4275,
          isk_per_hour: 11_599_594
        }
      ]
    })
  );
  const lists: Array<[string, OfferQuery]> = [
    ["/api/offers/top", {}],
    ["/api/offers/top?sortBy=iskPerHour", { sortBy: "iskPerHour" }]
  ];
  for (const [, query] of lists) {
    const key = responseCacheKey("/api/offers/top", canonicalOfferQuery(query));
    insert.run(key, generation, v17Body, v17Etag);
    assert.equal(readMaterializedResponse(db, key), null);
  }
  assert.doesNotMatch(computeGenerationEtag(generation), /-v17"$/);

  // A browser revalidating a v17 list with its list ETag gets the new body, not a 304.
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  for (const [url, query] of lists) {
    const listEtag = responseEtag(generation, offerListEtagInput(responseCacheKey("/api/offers/top", canonicalOfferQuery(query)), {}));
    const v17ListEtag = listEtag.replace(/-v\d+-/, "-v17-");
    assert.notEqual(v17ListEtag, listEtag);
    const response = await app.inject({ url, headers: { "if-none-match": v17ListEtag } });
    assert.equal(response.statusCode, 200, `${url}: a browser holding the v17 body gets the new one`);
    assert.equal(response.headers.etag, listEtag);
    assert.deepEqual(response.json(), { rows: [] });
  }

  await app.close();
  db.close();
});

test("v18 CSV bodies without the ISK/hour and LP/day columns are not served after the deploy, and their ETags do not revalidate", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  // What the last v18 compute materialized for the export: 17 columns, flags last.
  const v18Etag = `W/"gen-${generation}-v18"`;
  const v18Header =
    "rank,offer_id,corp,stores,risk_tier,access_risk_tier,offer,lp_cost,isk_cost,isk_per_lp,isk_per_lp_instant,isk_per_lp_patient,roi_instant,avg_daily_volume_28d,days_to_fill,cargo_m3,flags";
  const key = responseCacheKey("/api/offers/top.csv", canonicalOfferQuery({}));
  db.prepare(`
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, 'text/csv; charset=utf-8', ?, NULL, ?, 'now')
  `).run(
    key,
    generation,
    Buffer.from(`${v18Header}\n1,1000035000001,Caldari Navy,1,HIGHSEC,HIGHSEC,Surgical Warp Disrupt Probe,150,50000,35426.33,,35426.33,10.6,436.57,1.93,100,\n`),
    v18Etag
  );
  assert.equal(readMaterializedResponse(db, key), null);
  assert.doesNotMatch(computeGenerationEtag(generation), /-v18"$/);

  // A browser revalidating the v18 export gets the new one: the old columns, then the two new.
  // A v18 CSV ETag was made from the key alone; a v19 one also carries the LP/hour rate.
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  const csvEtag = responseEtag(generation, offerListEtagInput(key, {}));
  const v18CsvEtag = responseEtag(generation, key).replace(/-v\d+-/, "-v18-");
  assert.notEqual(v18CsvEtag, csvEtag);
  const response = await app.inject({ url: "/api/offers/top.csv", headers: { "if-none-match": v18CsvEtag } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers.etag, csvEtag);
  assert.equal(response.body, `${v18Header},isk_per_hour,sellable_lp_per_day\n`);

  await app.close();
  db.close();
});

test("minimum LP/day ignores v19 cached lists and separates filtered JSON and CSV from the defaults", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  seedDetailOffer(db);
  db.prepare("INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, days) VALUES (15681, 100, 3000000, 28)").run();
  recomputeAndPersist(db);
  const generation = currentComputeGeneration(db);
  const key = responseCacheKey("/api/offers/top", {});
  assert.ok(readMaterializedResponse(db, key));
  db.prepare("UPDATE response_cache SET etag=? WHERE cache_key=?").run(`W/"gen-${generation}-v19"`, key);
  assert.equal(readMaterializedResponse(db, key), null);
  assert.doesNotMatch(computeGenerationEtag(generation), /-v19"$/);

  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  for (const url of ["/api/offers/top", "/api/offers/top.csv"]) {
    const all = await app.inject(url);
    assert.match(all.body, /Federation Navy Stasis Webifier/);
    assert.equal((await app.inject(`${url}?minLpPerDay=0`)).headers.etag, all.headers.etag);
    const included = await app.inject(`${url}?minLpPerDay=50000`);
    assert.match(included.body, /Federation Navy Stasis Webifier/);
    const excluded = await app.inject({
      url: `${url}?minLpPerDay=50000.1`,
      headers: { "if-none-match": String(included.headers.etag) }
    });
    assert.equal(excluded.statusCode, 200);
    assert.doesNotMatch(excluded.body, /Federation Navy Stasis Webifier/);
  }
  await app.close();
  db.close();
});

test("one LP/day warning stays visible in lists, details and CSV, and previous bodies and ETags expire", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  seedDetailOffer(db);
  // Two offers for the same item. Sell orders take 25 units a day, worth 25,000 and exactly 30,000 LP.
  db.exec(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, days, sell_order_share_28d, sell_share_days)
    VALUES (15681, 100, 3000000, 28, 0.25, 28);
    INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json)
    VALUES (2, 1000120, 1200, 1000000, 'now', '{}');
    INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (2, 15681, 1);
  `);
  recomputeAndPersist(db);
  const key = responseCacheKey("/api/offers/top", {});
  const stored = readMaterializedResponse(db, key);
  assert.ok(stored);
  const warnings = (rows: Pick<OfferSummary, "sellable_lp_per_day" | "flags">[]) =>
    rows.map((row) => [row.sellable_lp_per_day, row.flags.map((flag) => `${flag.code}:${flag.severity}`)]);
  const expected = [[25_000, ["LOW_LP_PER_DAY:warn"]], [30_000, []]];
  assert.deepEqual(warnings(JSON.parse(stored.body.toString("utf8")).rows), expected);
  for (const path of [{}, { runs: 1 }]) {
    const rows = listOfferCalcs(db, { ...path, hideSuspicious: true, minLpPerDay: 25_000, lpPerHour: 100 });
    assert.deepEqual(warnings(rows), expected);
  }

  const generation = currentComputeGeneration(db);
  assert.doesNotMatch(computeGenerationEtag(generation), /-v21"$/);
  const stale = JSON.parse(stored.body.toString("utf8")) as { rows: OfferSummary[] };
  stale.rows[0].flags = [];
  db.prepare("UPDATE response_cache SET etag=?, body=?, body_brotli=NULL WHERE cache_key=?").run(
    `W/"gen-${generation}-v21"`, Buffer.from(JSON.stringify(stale)), key
  );
  assert.equal(readMaterializedResponse(db, key), null);
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  const etag = responseEtag(generation, offerListEtagInput(key, {}));
  const response = await app.inject({ url: "/api/offers/top", headers: { "if-none-match": etag.replace(/-v\d+-/, "-v21-") } });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers.etag, etag);
  assert.deepEqual(warnings(response.json().rows), expected);
  const detail = await app.inject("/api/offers/1000120003046");
  assert.equal(detail.statusCode, 200);
  assert.deepEqual(warnings([detail.json()]), [expected[0]]);
  const instant = await app.inject("/api/offers/1000120003046?basis=instantSell");
  assert.equal(instant.statusCode, 200);
  assert.deepEqual(warnings([instant.json()]), [[75_000, []]]);
  const csv = await app.inject("/api/offers/top.csv");
  assert.equal(csv.statusCode, 200);
  assert.equal(csv.body.match(/LOW_LP_PER_DAY/g)?.length, 1);
  await app.close();
  db.close();
});

test("No warns shows both output demand signals and counts them once on either sale side, cached and live", () => {
  for (const share of [0.25, 0.75]) {
    const db = new Database(":memory:");
    migrate(db);
    seedDetailOffer(db);
    // At 80 units and 240M ISK a day LOW_VOLUME always applies. The side taking 20 units has two signals for the same demand.
    db.prepare(`
      INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, days, sell_order_share_28d, sell_share_days)
      VALUES (15681, 80, 3000000, 28, ?, 28)
    `).run(share);
    recomputeAndPersist(db);
    const stored = readMaterializedResponse(db, responseCacheKey("/api/offers/top", {}));
    assert.ok(stored);
    assert.equal(JSON.parse(stored.body.toString("utf8")).rows.length, 1);
    for (const path of [{}, { runs: 1 }]) {
      for (const basis of ["patientSell", "instantSell"] as const) {
        const low = (basis === "patientSell" ? share : 1 - share) === 0.25;
        const rows = listOfferCalcs(db, { ...path, basis, hideSuspicious: false });
        assert.deepEqual(rows[0]?.flags.map((flag) => flag.code).sort(), low ? ["LOW_LP_PER_DAY", "LOW_VOLUME"] : ["LOW_VOLUME"]);
        assert.equal(listOfferCalcs(db, { ...path, basis, hideSuspicious: true }).length, 1, `${basis} share=${share}`);
      }
    }
    db.close();
  }
});

test("the LP/day minimum follows valuation before limiting cached and live lists", () => {
  const db = new Database(":memory:");
  migrate(db);
  seedDetailOffer(db);
  // A webifier at 1,000 LP per unit trades 75,000 LP/day on sell orders and 25,000 on buy orders.
  // The five-pack costs 2,000 LP per unit. Its unpriced input leaves no ratio, so the LP/day
  // column uses the sell-order share on every basis. The last offer has no volume history.
  db.exec(`
    INSERT INTO history(type_id, avg_daily_volume_28d, days, sell_order_share_28d, sell_share_days)
    VALUES (15681, 100, 28, 0.75, 28);
    INSERT INTO types(type_id, name) VALUES (20, 'Unpriced input'), (30, 'No history');
    INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json)
    VALUES (2, 1000120, 10000, 0, 'now', '{}'), (3, 1000120, 5000, 0, 'now', '{}');
    INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (2, 15681, 5), (3, 30, 1);
    INSERT INTO offer_required_items(offer_id, type_id, quantity) VALUES (2, 20, 1);
  `);
  recomputeAndPersist(db);
  for (const path of [{}, { runs: 1 }]) {
    const list = (query: OfferQuery) => listOfferCalcs(db, { ...path, hideSuspicious: false, lpPerHour: 100, ...query });
    const unfiltered = list({ minLpPerDay: 0 });
    assert.equal(unfiltered.length, 3);
    const unknown = unfiltered.find((row) => row.offer_id === 3);
    assert.equal(unknown?.sellable_lp_per_day, null);
    assert.equal(unknown?.flags.some((flag) => flag.code === "LOW_LP_PER_DAY"), false);
    assert.equal(list({ minLpPerDay: 1 }).length, 2);
    assert.equal(list({ minLpPerDay: 75_000, basis: "patientSell" }).length, 2);
    assert.deepEqual(list({ minLpPerDay: 75_000, basis: "instantSell" }).map((row) => row.offer_id), [2]);
    assert.deepEqual(list({ minLpPerDay: 150_000, n: 1 }).map((row) => row.offer_id), [2]);
    assert.equal(list({ minLpPerDay: 75_000, minVolume: 101 }).length, 0);
  }
  db.close();
});

test("faction lists: equivalent spellings share a key and an ETag, distinct factions and duplicate stores do not", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  bumpComputeGeneration(db);
  const app = Fastify();
  await app.register(fastifyEtag);
  const budget = steppedBudget(10_000, 10);
  await registerOfferRoutes(app, db, budget);

  const etag = async (url: string): Promise<string> => {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200, url);
    return response.headers.etag as string;
  };
  const caldari = await etag("/api/offers/top?faction=500001");
  for (const url of [
    "/api/offers/top?faction=500001.7",
    "/api/offers/top?faction=500001&corpSearch=Navy&includeFW=true",
    "/api/offers/top?faction=500001&faction=500004"
  ]) {
    assert.equal(await etag(url), caldari, url);
  }
  // A faction list groups duplicate stores, so showing them is another list with its own ETag.
  const caldariStores = await etag("/api/offers/top?faction=500001&showDuplicateStores=1");
  assert.equal(await etag("/api/offers/top?faction=500001&showDuplicateStores=true&corpSearch=Navy"), caldariStores);
  const gallente = await etag("/api/offers/top?faction=500004");
  const corp = await etag("/api/offers/top?corp=500001");
  const all = await etag("/api/offers/top");
  assert.equal(new Set([caldari, caldariStores, gallente, corp, all]).size, 5);
  // corp wins over faction: the faction adds nothing to a corp's key. A corp list never groups,
  // so showDuplicateStores adds nothing either.
  const caldariNavy = await etag("/api/offers/top?corp=1000035");
  assert.equal(await etag("/api/offers/top?corp=1000035&faction=500004"), caldariNavy);
  assert.equal(await etag("/api/offers/top?corp=1000035&showDuplicateStores=1"), caldariNavy);
  // The CSV route reads the same parameters.
  const csv = await app.inject("/api/offers/top.csv?faction=500001");
  assert.equal(csv.statusCode, 200);
  assert.notEqual(csv.headers.etag, (await app.inject("/api/offers/top.csv?faction=500004")).headers.etag);
  assert.notEqual(csv.headers.etag, (await app.inject("/api/offers/top.csv?faction=500001&showDuplicateStores=1")).headers.etag);
  // A faction list is not materialized: each distinct one is charged as a live computation.
  const used = budget.usedMs("127.0.0.1");
  await app.inject("/api/offers/top?faction=500003");
  assert.equal(budget.usedMs("127.0.0.1"), used + 10);

  await app.close();
  db.close();
});

test("materialized pages hold n groups with every store when groups have more than 20 stores", () => {
  const db = new Database(":memory:");
  migrate(db);
  // 21 stores each sell the same 101 offers: 2,121 calc rows. A raw-row cap of n * 20 = 2,000
  // rows reaches only 96 of the groups, the last with 5 of its 21 stores.
  const corpIds = Array.from({ length: 21 }, (_, index) => 1_000_100 + index);
  for (const corpId of corpIds) {
    db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (?, ?, 'HIGHSEC', 'STANDARD')").run(
      corpId,
      `Navy Corp ${corpId}`
    );
  }
  const insertOffer = db.prepare(
    "INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (?, ?, ?, ?, ?, 'now', '{}')"
  );
  const insertProduct = db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, ?, 1)");
  for (let index = 0; index < 101; index += 1) {
    const typeId = 40_000 + index;
    const sell = 5_000_000 + index * 10_000;
    db.prepare("INSERT INTO types(type_id, name, packaged_volume) VALUES (?, ?, 5)").run(typeId, `Navy Module ${index}`);
    db.prepare(`
      INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44)
      VALUES (?, ?, ?, 30, 30, 0.1, 1)
    `).run(typeId, sell, sell - 200_000);
    db.prepare(`
      INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
      VALUES (?, 'sell', 0, ?, ?, 40, 60003760, 30000142, 1), (?, 'buy', 0, ?, ?, 400, 60003760, 30000142, 1)
    `).run(typeId, typeId * 10 + 1, sell, typeId, typeId * 10 + 2, sell - 200_000);
    db.prepare(`
      INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
      VALUES (?, 500, ?, ?, 28, 'now')
    `).run(typeId, sell, sell);
    const esiOfferId = 4_000 + index;
    for (const corpId of corpIds) {
      const offerId = corpId * 1_000_000 + esiOfferId;
      insertOffer.run(offerId, esiOfferId, corpId, 2_000 + index * 10, 1_000_000);
      insertProduct.run(offerId, typeId);
    }
  }
  recomputeAndPersist(db);
  assert.equal(db.prepare("SELECT COUNT(*) FROM calc").pluck().get(), 2_121);

  type PageRow = { offer_id: number; offer_name: string; store_count: number; store_options: Array<{ corp_id: number }> };
  const page = (key: string) => {
    const body = db.prepare("SELECT body FROM response_cache WHERE cache_key=?").pluck().get(key) as Buffer;
    return (JSON.parse(body.toString("utf8")) as { rows: PageRow[] }).rows;
  };
  for (const sortBy of ["lp", "isk", "iskPerLp", "volume"] as const) {
    const key = sortBy === "iskPerLp" ? "/api/offers/top " : `/api/offers/top sortBy=${sortBy}`;
    const rows = page(key);
    assert.equal(rows.length, 100, sortBy);
    for (const row of rows) {
      assert.equal(row.store_count, 21, `${sortBy}: ${row.offer_name}`);
      assert.deepEqual(row.store_options.map((option) => option.corp_id).sort(), corpIds, `${sortBy}: ${row.offer_name}`);
    }
    // The live path lists the same groups in the same order.
    const live = listOfferCalcs(db, { sortBy, runs: 1, hideSuspicious: true });
    assert.deepEqual(
      rows.map((row) => `${row.offer_id} x${row.store_count}`),
      live.map((row) => `${row.offer_id} x${row.store_count}`),
      sortBy
    );
  }
  // By LP cost the most expensive module leads; its group keeps all 21 stores.
  assert.equal(page("/api/offers/top sortBy=lp")[0]?.offer_name, "Navy Module 100");

  db.close();
});

test("materializeCanonicalResponses counts every store of the page's last grouped row", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  const insertCorp = db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (?, ?, 'HIGHSEC', 'STANDARD')");
  const insertType = db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)");
  const insertOffer = db.prepare(
    "INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (?, 4167, ?, 1500, 1500000, 'now', '{}')"
  );
  const insertProduct = db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, ?, 1)");
  const insertCalc = db.prepare(`
    INSERT INTO calc(
      offer_id, corp_id, offer_name, product_signature, required_signature, risk_tier, access_risk_tier,
      lp_source_tier, isk_per_lp_instant, isk_per_lp_patient,
      product_value_instant, product_value_patient, input_cost, build_cost,
      net_profit_instant, net_profit_patient, capital_required, roi_instant,
      roi_patient, days_of_supply, avg_daily_volume_28d, cargo_m3, computed_at
    )
    VALUES (?, ?, ?, ?, '', 'HIGHSEC', 'HIGHSEC', 'STANDARD', ?, ?, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 500, 1, 'now')
  `);
  function addOffer(corpId: number, typeId: number, name: string, instant: number): void {
    const offerId = corpId * 1_000_000 + 4167;
    insertCorp.run(corpId, `Corp ${corpId}`);
    insertOffer.run(offerId, corpId);
    insertProduct.run(offerId, typeId);
    insertCalc.run(offerId, corpId, name, `${typeId}:${typeId}:1:0`, instant, instant - 50);
  }
  // 99 distinct offers rank above the 100th group, which three stores sell identically.
  for (let index = 0; index < 99; index += 1) {
    insertType.run(20_000 + index, `Distinct Module ${index}`);
    addOffer(1_000_100 + index, 20_000 + index, `Distinct Module ${index}`, 5000 - index);
  }
  insertType.run(10204, "Zainou 'Deadeye' Sharpshooter ST-903");
  for (const corpId of [1_000_035, 1_000_036, 1_000_037]) addOffer(corpId, 10204, "Zainou 'Deadeye' Sharpshooter ST-903", 1000);
  insertType.run(30_000, "Below The Page");
  addOffer(1_000_300, 30_000, "Below The Page", 900);

  materializeCanonicalResponses(db, generation);
  const body = db.prepare("SELECT body FROM response_cache WHERE cache_key=?").pluck().get("/api/offers/top ") as Buffer;
  const rows = (JSON.parse(body.toString("utf8")) as { rows: Array<{ offer_name: string; store_count: number; store_options: Array<{ corp_id: number }> }> }).rows;

  assert.equal(rows.length, 100);
  assert.equal(rows[99].offer_name, "Zainou 'Deadeye' Sharpshooter ST-903");
  assert.equal(rows[99].store_count, 3);
  assert.deepEqual(
    rows[99].store_options.map((option) => option.corp_id),
    [1_000_035, 1_000_036, 1_000_037]
  );

  db.close();
});

test("CSV export keeps negative numbers numeric while still guarding formulas", () => {
  const row = {
    rank: 1,
    offer_id: 1000035004167,
    corp_name: "-1+1",
    store_count: 1,
    risk_tier: "HIGHSEC",
    access_risk_tier: "HIGHSEC",
    offer_name: "=HYPERLINK(\"http://example.test\")",
    lp_cost: 1500,
    isk_cost: 1500000,
    isk_per_lp: -843.632183908046,
    isk_per_lp_instant: -883.471264367816,
    isk_per_lp_patient: -1.5e21,
    roi_instant: -0.53,
    avg_daily_volume_28d: 32.3928571428571,
    days_to_fill: null,
    cargo_m3: 1,
    flags: [{ code: "LOW_VOLUME", severity: "warn" }],
    isk_per_hour: -25308965.5,
    sellable_lp_per_day: 327.4275
  } as unknown as OfferSummary;
  const second = { ...row, rank: 2, corp_name: "+Formula Corp", offer_name: "@SUM(A1)", roi_instant: -12 } as OfferSummary;

  const lines = offerRowsToCsv([row, second]).split("\n");
  assert.equal(
    lines[1],
    `1,1000035004167,"'-1+1",1,HIGHSEC,HIGHSEC,"'=HYPERLINK(""http://example.test"")",1500,1500000,-843.632183908046,-883.471264367816,-1.5e+21,-0.53,32.3928571428571,,1,LOW_VOLUME,-25308965.5,327.4275`
  );
  assert.match(lines[2], /^2,1000035004167,"'\+Formula Corp",1,HIGHSEC,HIGHSEC,"'@SUM\(A1\)",.*,-12,/);
  // A row without an hourly rate or a volume history leaves both new cells empty.
  const blank = { ...row, isk_per_hour: null, sellable_lp_per_day: null } as OfferSummary;
  assert.match(offerRowsToCsv([blank]).split("\n")[1] ?? "", /,LOW_VOLUME,,$/);
  assert.equal(
    lines[0],
    "rank,offer_id,corp,stores,risk_tier,access_risk_tier,offer,lp_cost,isk_cost,isk_per_lp,isk_per_lp_instant,isk_per_lp_patient,roi_instant,avg_daily_volume_28d,days_to_fill,cargo_m3,flags,isk_per_hour,sellable_lp_per_day"
  );
});

test("server gates proxy trust and host binding behind environment variables", () => {
  const indexTs = fs.readFileSync(path.resolve("server/src/index.ts"), "utf8");
  // The TRUST_PROXY/HOST env reads live in config.ts (RuntimeConfig); index.ts wires them
  // through `config.trustProxy` / `config.host`.
  const configTs = fs.readFileSync(path.resolve("server/src/config.ts"), "utf8");
  assert.match(configTs, /trustProxy:\s*process\.env\.TRUST_PROXY\s*===\s*"1"/);
  assert.match(configTs, /host:\s*process\.env\.HOST\s*\?\?\s*"0\.0\.0\.0"/);
  assert.match(indexTs, /trustProxy:\s*config\.trustProxy/);
  assert.match(indexTs, /host:\s*config\.host/);
  assert.match(indexTs, /@fastify\/etag/);
  assert.match(indexTs, /app\.get\("\/"/);
  assert.match(indexTs, /sendLandingPage\(reply\)/);
  assert.match(indexTs, /app\.get\("\/about"/);
  assert.match(indexTs, /reply\.redirect\("\/lp\/about\.html"/);
  assert.match(indexTs, /prefix:\s*"\/lp\/"/);
  assert.match(indexTs, /prefix:\s*"\/lp"/);
  assert.match(indexTs, /process\.on\("unhandledRejection"/);
  assert.match(indexTs, /process\.on\("uncaughtException"/);
});

test("offer detail cache key includes lpPerHour so different rates get distinct entries", async () => {
  const db = new Database(":memory:");
  migrate(db);
  bumpComputeGeneration(db);
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());

  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (1, 'Detail Corp', 'HIGHSEC', 'STANDARD')").run();
  db.prepare("INSERT INTO types(type_id, name) VALUES (10, 'Detail Module')").run();
  db.prepare("INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (1, 1, 1000, 0, 'now', '{}')").run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (1, 10, 1)").run();
  // Price + depth so the offer has positive profit, and 100 units a day of volume: the market
  // takes the output of 50,000 LP a day (1,000 LP a unit, half the volume).
  db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (10, 100, 1200000, 1200000, 28, 'now')
  `).run();
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_min_at_jita_44)
    VALUES (10, 1200000, 1000000, 1, 1, 1)
  `).run();
  db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (10, 'sell', 0, 12345, 1200000, 5, 60003760, 30000142, 1)
  `).run();
  db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (10, 'buy', 0, 12346, 1000000, 5, 60003760, 30000142, 1)
  `).run();
  db.prepare(`
    INSERT INTO calc(
      offer_id, corp_id, offer_name, isk_per_lp_instant, isk_per_lp_patient,
      product_value_instant, product_value_patient, input_cost, build_cost,
      net_profit_instant, net_profit_patient, capital_required, roi_instant,
      roi_patient, days_of_supply, avg_daily_volume_28d, cargo_m3, computed_at
    )
    VALUES (1, 1, 'Detail Module', 1200, 900, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 50, 1, 'now')
  `).run();

  const r30k = await app.inject("/api/offers/1?lpPerHour=30000");
  const r60k = await app.inject("/api/offers/1?lpPerHour=60000");

  await app.close();
  db.close();

  const body30k = r30k.json() as Record<string, unknown>;
  const body60k = r60k.json() as Record<string, unknown>;
  assert.equal(r30k.statusCode, 200);
  assert.equal(r60k.statusCode, 200);
  // 30,000 LP/hour is counted in full; 60,000 LP/hour as the 50,000 LP a day the market takes.
  assert.equal(body30k.sellable_lp_per_day, 50_000);
  assert.ok(typeof body30k.isk_per_lp === "number" && body30k.isk_per_lp > 0, `isk_per_lp: ${body30k.isk_per_lp}`);
  assert.equal(body60k.isk_per_lp, body30k.isk_per_lp);
  assert.equal(body30k.isk_per_hour, (body30k.isk_per_lp as number) * 30_000);
  assert.equal(body60k.isk_per_hour, (body30k.isk_per_lp as number) * 50_000);
});

test("materialized CSV uses iskPerLp sort order matching the default JSON view", () => {
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (1, 'Sort Corp', 'HIGHSEC', 'STANDARD')").run();
  db.prepare("INSERT INTO types(type_id, name) VALUES (10, 'High ISK Module'), (20, 'High Instant Module')").run();
  db.prepare(`
    INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json)
    VALUES
      (101, 1, 1000, 0, 'now', '{}'),
      (102, 1, 1000, 0, 'now', '{}')
  `).run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (101, 10, 1), (102, 20, 1)").run();
  // offer 101: best=2000 (patient wins), instant=500
  // offer 102: best=1800 (instant wins), instant=1800
  // iskPerLp sort → 101 first (best=2000); instant sort → 102 first (instant=1800)
  db.prepare(`
    INSERT INTO calc(
      offer_id, corp_id, offer_name, isk_per_lp_instant, isk_per_lp_patient,
      product_value_instant, product_value_patient, input_cost, build_cost,
      net_profit_instant, net_profit_patient, capital_required, roi_instant,
      roi_patient, days_of_supply, avg_daily_volume_28d, cargo_m3, computed_at
    )
    VALUES
      (101, 1, 'High ISK Module', 500, 2000, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 50, 1, 'now'),
      (102, 1, 'High Instant Module', 1800, 800, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 50, 1, 'now')
  `).run();

  materializeCanonicalResponses(db, generation);

  const defaultBody = db.prepare("SELECT body FROM response_cache WHERE cache_key=?").pluck().get("/api/offers/top ") as Buffer;
  const csvBody = db.prepare("SELECT body FROM response_cache WHERE cache_key=?").pluck().get("/api/offers/top.csv ") as Buffer;
  const defaultRows = JSON.parse(defaultBody.toString("utf8")) as { rows: Array<{ offer_name: string }> };
  const csvLines = csvBody.toString("utf8").split("\n");
  const csvFirstDataRow = csvLines[1] ?? "";

  // Both default JSON and CSV should lead with the highest iskPerLp offer
  assert.equal(defaultRows.rows[0].offer_name, "High ISK Module");
  assert.ok(csvFirstDataRow.includes("High ISK Module"), `expected CSV first row to be 'High ISK Module', got: ${csvFirstDataRow}`);

  db.close();
});

test("CSV export prefixes spreadsheet formula cells", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());

  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier) VALUES (?, ?, ?)").run(1, "=Formula Corp", "HIGHSEC");
  db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)").run(100, "+Formula Module");
  db.prepare("INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (?, ?, ?, ?, ?, ?)").run(
    1,
    1,
    1000,
    0,
    "now",
    "{}"
  );
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (?, ?, ?)").run(1, 100, 1);
  db.prepare(`
    INSERT INTO calc(
      offer_id, corp_id, isk_per_lp_instant, isk_per_lp_patient, product_value_instant,
      product_value_patient, input_cost, build_cost, net_profit_instant, net_profit_patient,
      capital_required, roi_instant, roi_patient, days_of_supply, cargo_m3, computed_at
    )
    VALUES (1, 1, 1000, 900, 0, 0, 0, 0, 0, 0, 0, 0, 0, NULL, 0, 'cached')
  `).run();

  const response = await app.inject("/api/offers/top.csv?minVolume=0&jita44Only=false&hideSuspicious=false&includeFW=true");
  assert.equal(response.statusCode, 200);
  assert.match(response.body, /,"'=Formula Corp",/);
  assert.match(response.body, /,"'\+Formula Module",/);

  await app.close();
  db.close();
});

/** The offer detail fixture: one Federation Navy module with Jita depth on both sides. */
function seedDetailOffer(db: Database.Database): void {
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier) VALUES (1000120, 'Federation Navy', 'HIGHSEC', 'STANDARD')").run();
  db.prepare("INSERT INTO types(type_id, name) VALUES (15681, 'Federation Navy Stasis Webifier')").run();
  db.prepare("INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (1000120003046, 1000120, 1000, 1000000, 'now', '{}')").run();
  db.prepare("INSERT INTO offer_products(offer_id, type_id, quantity) VALUES (1000120003046, 15681, 1)").run();
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_min_at_jita_44)
    VALUES (15681, 3000000, 2500000, 30, 30, 1)
  `).run();
  const book = db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (15681, ?, 0, ?, ?, 40, 60003760, 30000142, 1)
  `);
  book.run("sell", 6912345678, 3_000_000);
  book.run("buy", 6912345679, 2_500_000);
}

test("equivalent offer list queries share one cache key, one ETag and one computation", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  bumpComputeGeneration(db);
  const app = Fastify();
  await app.register(fastifyEtag);
  // 150 ms of live computation a minute for this client, shared by both list routes; every
  // computation takes 50 ms on the pinned timer, so three spend it.
  const budget = steppedBudget(150, 50);
  await registerOfferRoutes(app, db, budget);

  const groups = [
    [
      "/api/offers/top?n=1000&acc=5",
      "/api/offers/top?acc=7&n=99999",
      "/api/offers/top?n=1e3&acc=5.0&utm_source=forum",
      "/api/offers/top?acc=5&n=1000&acc=0&n=5",
      "/api/offers/top?bro=-1&n=1000&acc=5&sortBy=iskPerLp&sortBy=lp&facility=null-t2&costIndex=12&advBro=5"
    ],
    [
      "/api/offers/top?search=Mid-Grade%20Crystal",
      "/api/offers/top?search=crystal%20mid%20grade%20CRYS",
      "/api/offers/top?sortBy=iskPerLp&search=crystal+mid-grade&basis=best"
    ],
    ["/api/offers/top?sortBy=rank&basis=instantSell", "/api/offers/top?basis=buy&sortBy=iskPerLp", "/api/offers/top?basis=instant"]
  ];
  const etags: string[] = [];
  for (const group of groups) {
    const responses = [];
    for (const url of group) responses.push(await app.inject(url));
    for (const [index, response] of responses.entries()) assert.equal(response.statusCode, 200, group[index]);
    assert.equal(new Set(responses.map((response) => response.headers.etag)).size, 1, `one ETag for ${group.join(" | ")}`);
    etags.push(responses[0]!.headers.etag as string);
  }
  assert.equal(new Set(etags).size, 3);

  // Three computations of 50 ms spent the 150 ms; every request above after the first of its
  // group was a cache hit and was charged nothing.
  assert.equal(budget.usedMs("127.0.0.1"), 150);
  const limited = await app.inject("/api/offers/top?n=999");
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error, "live_compute_rate_limited");
  assert.equal(limited.json().budget_ms_per_minute, 150);
  assert.ok(Number(limited.headers["retry-after"]) >= 1);
  assert.equal(limited.headers["cache-control"], "no-store");
  // Cached queries, and a revalidation of any body, still answer without computing.
  assert.equal((await app.inject("/api/offers/top?n=99999&acc=6")).statusCode, 200);
  const revalidated = await app.inject({ url: "/api/offers/top?n=1000&acc=5&unknown=x", headers: { "if-none-match": etags[0]! } });
  assert.equal(revalidated.statusCode, 304);
  assert.equal(budget.usedMs("127.0.0.1"), 150);
  // Another client has its own budget.
  assert.equal((await app.inject({ url: "/api/offers/top?n=999", remoteAddress: "198.51.100.7" })).statusCode, 200);
  // An IPv6 client is one client per /64: another address in the same /64 finds the budget spent.
  for (const n of [901, 902, 903]) {
    assert.equal((await app.inject({ url: `/api/offers/top?n=${n}`, remoteAddress: "2001:db8:1:2::a" })).statusCode, 200);
  }
  assert.equal(budget.usedMs("2001:db8:1:2::/64"), 150);
  assert.equal((await app.inject({ url: "/api/offers/top?n=904", remoteAddress: "2001:db8:1:2:ffff::b" })).statusCode, 429);
  assert.equal((await app.inject({ url: "/api/offers/top?n=904", remoteAddress: "2001:db8:1:3::a" })).statusCode, 200, "the next /64");

  await app.close();
  db.close();
});

test("the landing views and their equivalent spellings are served from response_cache without a live computation", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  const generation = bumpComputeGeneration(db);
  materializeCanonicalResponses(db, generation);
  // The client's budget is already spent: any request that computes gets a 429.
  const budget = steppedBudget(1, 1);
  budget.spend("127.0.0.1", () => undefined);
  assert.equal(budget.admit("127.0.0.1").allowed, false);
  const app = Fastify();
  await registerOfferRoutes(app, db, budget);
  await registerCorpRoutes(app, db, budget);

  // What web/lp sends (buildParams: n=100 plus every non-default control), and older spellings.
  for (const url of [
    "/api/offers/top?n=100",
    "/api/offers/top?n=100&sortBy=iskPerLp&basis=best&hideSuspicious=true&minVolume=0",
    "/api/offers/top?n=100&sortBy=rank",
    "/api/offers/top?n=100&sortBy=instant&acc=0&runs=1",
    "/api/offers/top?n=200&sortBy=patient&facility=null-t2",
    "/api/offers/top?noMarketFees=true&bpc=manufacture&facility=null-t2&mode=manufacturer&n=100",
    "/api/offers/top?noMarketFees=true&bpc=manufacture&facility=null&costIndex=2.5&n=100",
    "/api/offers/top.csv?n=100&sortBy=iskPerLp"
  ]) {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200, `${url} must not need a live computation`);
  }
  assert.equal((await app.inject("/api/offers/top?n=100&sortBy=lp&acc=3")).statusCode, 429, "a custom view does compute");

  // /api/corp/:id computes on every request and spends the same budget.
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_lp_store) VALUES (1000035, 'Caldari Navy', 'HIGHSEC', 'STANDARD', 1)").run();
  assert.equal((await app.inject("/api/corp/1000035")).statusCode, 429);

  await app.close();
  db.close();
});

test("/api/corp/:id charges each computation to the client's budget, and a 304 charges nothing", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  bumpComputeGeneration(db);
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, lp_source_tier, has_lp_store) VALUES (1000035, 'Caldari Navy', 'HIGHSEC', 'STANDARD', 1)").run();
  const budget = steppedBudget(100, 40);
  const app = Fastify();
  await registerCorpRoutes(app, db, budget);

  const first = await app.inject("/api/corp/1000035");
  assert.equal(first.statusCode, 200);
  assert.equal(budget.usedMs("127.0.0.1"), 40);
  const revalidated = await app.inject({ url: "/api/corp/1000035", headers: { "if-none-match": first.headers.etag as string } });
  assert.equal(revalidated.statusCode, 304);
  assert.equal(budget.usedMs("127.0.0.1"), 40);
  assert.equal((await app.inject("/api/corp/1000035?acc=1")).statusCode, 200);
  assert.equal((await app.inject("/api/corp/1000035?acc=2")).statusCode, 200);
  assert.equal(budget.usedMs("127.0.0.1"), 120);
  assert.equal((await app.inject("/api/corp/1000035?acc=3")).statusCode, 429);

  await app.close();
  db.close();
});

test("an offer detail is keyed on the values that change its numbers, facility included", async () => {
  clearResponseCaches();
  const db = new Database(":memory:");
  migrate(db);
  bumpComputeGeneration(db);
  seedDetailOffer(db);
  const app = Fastify();
  await registerOfferRoutes(app, db, createLiveComputeBudget());
  const etag = async (url: string) => {
    const response = await app.inject(url);
    assert.equal(response.statusCode, 200, url);
    return response.headers.etag as string;
  };

  const base = await etag("/api/offers/1000120003046?acc=5");
  // List-only values (filters, sort, size, search) never change one offer's numbers.
  assert.equal(await etag("/api/offers/1000120003046?acc=9&n=5&sortBy=lp&search=webifier&bpc=sell&maxRiskTier=HIGHSEC"), base);
  assert.notEqual(await etag("/api/offers/1000120003046?acc=4"), base);
  // A manufacture row reads the facility whatever the list's bpc mode: kept for a detail.
  const facility = await etag("/api/offers/1000120003046?acc=5&facility=null-t2&bpc=none");
  assert.notEqual(facility, base);
  assert.equal(canonicalOfferDetailQuery({ facility: "null-t2", bpc: "none" }).facility, "null-t2");
  assert.equal(canonicalOfferQuery({ facility: "null-t2", bpc: "none" }).facility, undefined);

  const notModified = await app.inject({ url: "/api/offers/1000120003046?acc=5&n=7", headers: { "if-none-match": base } });
  assert.equal(notModified.statusCode, 304);

  await app.close();
  db.close();
});
