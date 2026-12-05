import "dotenv/config";
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { fetchLpOffers } from "../src/fetchers/esi-lp.js";
import { captureConsole } from "./test-output.js";

const testAppUrl = process.env.APP_URL?.trim() || "https://app.example.test";

test("fetchLpOffers rebuilds indexed market dependencies for persisted offers", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO corporations(corp_id, name, risk_tier, has_lp_store) VALUES (1, 'Test Navy', 'HIGHSEC', 1)").run();
  db.prepare(
    "INSERT INTO corporations(corp_id, name, risk_tier, has_lp_store, has_earnable_lp_source) VALUES (2, 'Frostline Laboratories', 'NULLSEC', 1, 0)"
  ).run();
  db.prepare("INSERT INTO blueprint_products(blueprint_type_id, product_type_id, quantity) VALUES (100, 101, 1)").run();
  db.prepare("INSERT INTO blueprint_materials(blueprint_type_id, material_type_id, quantity) VALUES (100, 300, 7)").run();

  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  const requestedUrls: string[] = [];
  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => {
    requestedUrls.push(String(input));
    return new Response(
      JSON.stringify([
        {
          offer_id: 7,
          type_id: 100,
          quantity: 2,
          lp_cost: 1000,
          isk_cost: 0,
          required_items: [{ type_id: 200, quantity: 1 }]
        }
      ]),
      {
        status: 200,
        headers: { expires: new Date(Date.now() + 60_000).toUTCString() }
      }
    );
  };

  try {
    assert.equal(await fetchLpOffers(db), 1);
    assert.equal(requestedUrls.length, 1);
    assert.match(requestedUrls[0], /\/loyalty\/stores\/1\/offers\//);
    const rows = db
      .prepare("SELECT type_id, role FROM offer_market_types WHERE offer_id=? ORDER BY role, type_id")
      .all(1_000_007);

    assert.deepEqual(rows, [
      { type_id: 300, role: "BUILD_MATERIAL" },
      { type_id: 101, role: "BUILD_PRODUCT" },
      { type_id: 100, role: "PRODUCT" },
      { type_id: 200, role: "REQUIRED_ITEM" }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalContactEmail === undefined) {
      delete process.env.CONTACT_EMAIL;
    } else {
      process.env.CONTACT_EMAIL = originalContactEmail;
    }
    if (originalAppUrl === undefined) {
      delete process.env.APP_URL;
    } else {
      process.env.APP_URL = originalAppUrl;
    }
    db.close();
  }
});

async function withEsiFetch<T>(fetchImpl: typeof fetch, run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = fetchImpl;
  try {
    return await run();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalContactEmail === undefined) delete process.env.CONTACT_EMAIL;
    else process.env.CONTACT_EMAIL = originalContactEmail;
    if (originalAppUrl === undefined) delete process.env.APP_URL;
    else process.env.APP_URL = originalAppUrl;
  }
}

/** LP-store corps (NPC corp ids) where `staleCorpId` already holds one offer fetched 'old'. */
function lpStoreDb(corpIds: number[], staleCorpId: number): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  const insertCorp = db.prepare(
    "INSERT INTO corporations(corp_id, name, risk_tier, has_lp_store, has_earnable_lp_source) VALUES (?, ?, 'HIGHSEC', 1, 1)"
  );
  for (const corpId of corpIds) insertCorp.run(corpId, `Corp ${corpId}`);
  db.prepare(
    "INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (?, 4167, ?, 1500, 1500000, 'old', '{}')"
  ).run(staleCorpId * 1_000_000 + 4167, staleCorpId);
  return db;
}

function lpOffersResponse(): Response {
  return new Response(
    JSON.stringify([{ offer_id: 4167, type_id: 10204, quantity: 1, lp_cost: 1500, isk_cost: 1500000, ak_cost: 0, required_items: [] }]),
    { status: 200, headers: { expires: new Date(Date.now() + 60_000).toUTCString() } }
  );
}

function corpFromUrl(input: unknown): number {
  const match = /\/loyalty\/stores\/(\d+)\/offers\//.exec(String(input));
  if (!match) throw new Error(`unexpected url ${String(input)}`);
  return Number(match[1]);
}

test("fetchLpOffers keeps a corp's offers on an empty ESI body, fetches the rest, and records the skip", async (t) => {
  const corpIds = Array.from({ length: 20 }, (_, index) => 1_000_030 + index);
  const db = lpStoreDb(corpIds, 1_000_037);
  const requested: number[] = [];
  const warn = captureConsole(t, "warn");

  try {
    const count = await withEsiFetch(
      async (input) => {
        const corpId = corpFromUrl(input);
        requested.push(corpId);
        return corpId === 1_000_037 ? new Response(null, { status: 204 }) : lpOffersResponse();
      },
      () => fetchLpOffers(db)
    );

    assert.equal(count, 19);
    assert.deepEqual(requested, corpIds);
    assert.deepEqual(db.prepare("SELECT fetched_at FROM offers WHERE corp_id=1000037").pluck().all(), ["old"]);
    assert.equal(db.prepare("SELECT COUNT(*) FROM offers WHERE corp_id<>1000037 AND fetched_at<>'old'").pluck().get(), 19);
    const status = db
      .prepare("SELECT last_success, last_error_at, last_warning_msg FROM fetcher_status WHERE name='esi-lp'")
      .get() as { last_success: string | null; last_error_at: string | null; last_warning_msg: string | null };
    assert.ok(status.last_success);
    assert.equal(status.last_error_at, null);
    assert.match(status.last_warning_msg ?? "", /^1 of 20 LP stores got an empty ESI body and kept their previous rows \(ids 1000037\)$/);
    // The run logs the skip once, with the message it records.
    assert.deepEqual(warn.events(), [
      {
        component: "fetcher",
        fetcher: "esi-lp",
        event: "partial_run",
        message: "1 of 20 LP stores got an empty ESI body and kept their previous rows (ids 1000037)"
      }
    ]);
  } finally {
    db.close();
  }
});

test("fetchLpOffers fails the run when more than 5% of LP stores get an empty body, after fetching the rest", async () => {
  const db = lpStoreDb([1_000_035, 1_000_036, 1_000_037], 1_000_036);
  try {
    await assert.rejects(
      withEsiFetch(
        async (input) => (corpFromUrl(input) === 1_000_036 ? new Response(null, { status: 204 }) : lpOffersResponse()),
        () => fetchLpOffers(db)
      ),
      /1 of 3 LP stores got an empty ESI body .*\(ids 1000036\); more than 5% skipped, so the run failed/
    );
    assert.deepEqual(
      db.prepare("SELECT corp_id, fetched_at='old' AS old FROM offers ORDER BY corp_id").all(),
      [
        { corp_id: 1_000_035, old: 0 },
        { corp_id: 1_000_036, old: 1 },
        { corp_id: 1_000_037, old: 0 }
      ]
    );
    assert.match(
      (db.prepare("SELECT last_error_msg FROM fetcher_status WHERE name='esi-lp'").pluck().get() as string | null) ?? "",
      /LP stores got an empty ESI body/
    );
  } finally {
    db.close();
  }
});
