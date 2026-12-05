import "dotenv/config";
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { bulkOrderPageCacheKeyPrefix, migrate } from "../src/db.js";
import { hotTierTypeBudget } from "../src/calc/hot-tier.js";
import {
  fetchPrices,
  fitMarketTypeIds,
  referencedTypeIds,
  regionBulkOrdersPath,
  regionBulkWriteBatchTypes
} from "../src/fetchers/esi-prices.js";
import { runScheduledFetcher } from "../src/jobs/scheduler.js";
import { readComputeDirty, snapshotDataVersion } from "../src/lib/compute-generation.js";
import { captureConsole } from "./test-output.js";

const testAppUrl = process.env.APP_URL?.trim() || "https://app.example.test";

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

test("referencedTypeIds excludes referenced ids missing from the local types table", () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");

  const insertType = db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)");
  insertType.run(100, "Known offer product");
  insertType.run(200, "Known required item");
  insertType.run(300, "Known manufactured product");
  insertType.run(400, "Known material");

  const insertDependency = db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (?, ?, ?)");
  insertDependency.run(1, 100, "PRODUCT");
  insertDependency.run(2, 999, "PRODUCT");
  insertDependency.run(1, 200, "REQUIRED_ITEM");
  insertDependency.run(3, 300, "BUILD_PRODUCT");
  insertDependency.run(3, 400, "BUILD_MATERIAL");

  assert.deepEqual(referencedTypeIds(db), [100, 200, 300, 400]);
  db.close();
});

test("referencedTypeIds reads indexed offer market dependencies", () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");

  const insertType = db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)");
  insertType.run(100, "Offer product");
  insertType.run(200, "Required item");
  insertType.run(300, "Manufactured product");
  insertType.run(400, "Build material");

  const insertDependency = db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (1, ?, ?)");
  insertDependency.run(100, "PRODUCT");
  insertDependency.run(200, "REQUIRED_ITEM");
  insertDependency.run(300, "BUILD_PRODUCT");
  insertDependency.run(400, "BUILD_MATERIAL");
  insertDependency.run(999, "PRODUCT");

  assert.deepEqual(referencedTypeIds(db), [100, 200, 300, 400]);
  db.close();
});

test("fetchPrices stops market order pagination at the ESI X-Pages count", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)").run(100, "Busy market item");
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (?, ?, ?)").run(1, 100, "PRODUCT");

  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  const pages: number[] = [];
  const orders = Array.from({ length: 1000 }, (_, index) => ({
    is_buy_order: index % 2 === 0,
    location_id: 60003760,
    order_id: index + 1,
    price: 100 + index,
    system_id: 30000142,
    type_id: 100,
    volume_remain: 1
  }));

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
    pages.push(page);
    if (page !== 1) throw new Error(`unexpected page ${page}`);
    return new Response(JSON.stringify(orders), {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 60_000).toUTCString(),
        "x-pages": "1"
      }
    });
  };

  try {
    assert.equal(await fetchPrices(db, "cold"), 1);
    assert.deepEqual(pages, [1]);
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

test("fetchPrices persists source order metadata in ranked book rows", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)").run(100, "Metadata market item");
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (?, ?, ?)").run(1, 100, "PRODUCT");

  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify([
        {
          is_buy_order: false,
          location_id: 60003760,
          order_id: 10,
          price: 100,
          system_id: 30000142,
          type_id: 100,
          volume_remain: 3
        },
        {
          is_buy_order: true,
          location_id: 60008494,
          order_id: 20,
          price: 90,
          system_id: 30000144,
          type_id: 100,
          volume_remain: 2
        }
      ]),
      {
        status: 200,
        headers: {
          expires: new Date(Date.now() + 60_000).toUTCString(),
          "x-pages": "1"
        }
      }
    );

  try {
    assert.equal(await fetchPrices(db, "cold"), 1);
    const rows = db
      .prepare("SELECT side, rank, order_id, location_id, system_id, is_jita44 FROM prices_book ORDER BY side, rank")
      .all();

    assert.deepEqual(rows, [
      { side: "buy", rank: 0, order_id: 20, location_id: 60008494, system_id: 30000144, is_jita44: 0 },
      { side: "sell", rank: 0, order_id: 10, location_id: 60003760, system_id: 30000142, is_jita44: 1 }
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

test("fetchPrices counts only buy orders that reach Jita 4-4", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)").run(100, "Range-filtered market item");
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (?, ?, ?)").run(1, 100, "PRODUCT");

  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify([
        // Sell at Jita 4-4.
        { is_buy_order: false, location_id: 60003760, order_id: 10, price: 500, range: "region", system_id: 30000142, type_id: 100, volume_remain: 5 },
        // Highest bid, but a remote STATION-range order — a Jita 4-4 seller cannot fill it → excluded.
        { is_buy_order: true, location_id: 60008494, order_id: 22, price: 200, range: "station", system_id: 30000144, type_id: 100, volume_remain: 5 },
        // Remote SOLARSYSTEM-range order (not Jita's system) → excluded.
        { is_buy_order: true, location_id: 60011866, order_id: 25, price: 150, range: "solarsystem", system_id: 30000144, type_id: 100, volume_remain: 5 },
        // STATION-range order AT Jita 4-4 → kept.
        { is_buy_order: true, location_id: 60003760, order_id: 21, price: 100, range: "station", system_id: 30000142, type_id: 100, volume_remain: 5 },
        // REGION-range order anywhere in The Forge → reaches Jita 4-4 → kept.
        { is_buy_order: true, location_id: 60011866, order_id: 24, price: 90, range: "region", system_id: 30000144, type_id: 100, volume_remain: 5 }
      ]),
      { status: 200, headers: { expires: new Date(Date.now() + 60_000).toUTCString(), "x-pages": "1" } }
    );

  try {
    assert.equal(await fetchPrices(db, "cold"), 1);
    // buy_max must be the highest bid a Jita 4-4 seller can actually hit — 100, not the remote 200.
    assert.equal(db.prepare("SELECT buy_max FROM prices WHERE type_id=100").pluck().get(), 100);
    const buyOrderIds = db
      .prepare("SELECT order_id FROM prices_book WHERE type_id=100 AND side='buy' ORDER BY rank")
      .pluck()
      .all();
    assert.deepEqual(buyOrderIds, [21, 24]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    db.close();
  }
});

test("fetchPrices bounds per-type concurrency by ESI_FETCH_CONCURRENCY", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  const insertType = db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)");
  const insertDependency = db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (?, ?, 'PRODUCT')");
  for (const typeId of [100, 200, 300]) {
    insertType.run(typeId, `Market item ${typeId}`);
    insertDependency.run(typeId, typeId);
  }

  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  const originalConcurrency = process.env.ESI_FETCH_CONCURRENCY;
  let inFlight = 0;
  let maxInFlight = 0;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  process.env.ESI_FETCH_CONCURRENCY = "2";
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const typeId = Number.parseInt(url.searchParams.get("type_id") ?? "0", 10);
    assert.ok(typeId > 0);
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, typeId === 100 ? 30 : 10));
    inFlight -= 1;
    return new Response(
      JSON.stringify([
        {
          is_buy_order: false,
          location_id: 60003760,
          order_id: typeId,
          price: typeId,
          system_id: 30000142,
          type_id: typeId,
          volume_remain: 1
        }
      ]),
      {
        status: 200,
        headers: {
          expires: new Date(Date.now() + 60_000).toUTCString(),
          "x-pages": "1"
        }
      }
    );
  };

  try {
    assert.equal(await fetchPrices(db, "cold", 3), 3);
    assert.equal(maxInFlight, 2);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    restoreEnv("ESI_FETCH_CONCURRENCY", originalConcurrency);
    db.close();
  }
});

test("fetchPrices cold bulk filters unknown types and persists known types without orders as empty", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO types(type_id, name) VALUES (100, 'Bulk item'), (200, 'Market-dead item')").run();
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (1, 100, 'PRODUCT'), (2, 200, 'PRODUCT')").run();
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, updated_at)
    VALUES (200, 999, 888, 1, 1, 'stale')
  `).run();
  db.prepare(`
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (200, 'sell', 0, 20, 999, 1, 60003760, 30000142, 1)
  `).run();

  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  const requestedPages: number[] = [];

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.has("type_id"), false);
    const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
    requestedPages.push(page);
    const rows =
      page === 1
        ? [
            {
              is_buy_order: false,
              location_id: 60003760,
              order_id: 10,
              price: 123,
              system_id: 30000142,
              type_id: 100,
              volume_remain: 2
            },
            {
              is_buy_order: false,
              location_id: 60003760,
              order_id: 999,
              price: 456,
              system_id: 30000142,
              type_id: 999,
              volume_remain: 2
            }
          ]
        : [];
    return new Response(JSON.stringify(rows), {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 60_000).toUTCString(),
        "x-pages": "2"
      }
    });
  };

  try {
    assert.equal(await fetchPrices(db, "cold"), 2);
    assert.deepEqual(requestedPages.sort((a, b) => a - b), [1, 2]);
    const rows = db.prepare("SELECT type_id, sell_min, sell_order_count, buy_order_count FROM prices ORDER BY type_id").all();
    assert.deepEqual(rows, [
      { type_id: 100, sell_min: 123, sell_order_count: 1, buy_order_count: 0 },
      { type_id: 200, sell_min: null, sell_order_count: 0, buy_order_count: 0 }
    ]);
    assert.equal(db.prepare("SELECT COUNT(*) FROM prices_book WHERE type_id=200").pluck().get(), 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    db.close();
  }
});

test("fetchPrices cold limit keeps using per-type fetching", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO types(type_id, name) VALUES (100, 'Limited item'), (200, 'Skipped item')").run();
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (1, 100, 'PRODUCT'), (2, 200, 'PRODUCT')").run();

  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  const requestedTypeIds: number[] = [];

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const typeId = Number.parseInt(url.searchParams.get("type_id") ?? "0", 10);
    requestedTypeIds.push(typeId);
    return new Response(JSON.stringify([]), {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 60_000).toUTCString(),
        "x-pages": "1"
      }
    });
  };

  try {
    assert.equal(await fetchPrices(db, "cold", 1), 1);
    assert.deepEqual(requestedTypeIds, [100]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    db.close();
  }
});

test("fetchPrices per-type handles empty order array without error", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO types(type_id, name) VALUES (100, 'Empty market item')").run();
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (1, 100, 'PRODUCT')").run();

  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async () =>
    new Response(JSON.stringify([]), {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 60_000).toUTCString(),
        "x-pages": "1"
      }
    });

  try {
    assert.equal(await fetchPrices(db, "cold", 1), 1);
    const row = db.prepare("SELECT sell_min, buy_max, sell_order_count, buy_order_count FROM prices WHERE type_id=100").get() as
      | { sell_min: number | null; buy_max: number | null; sell_order_count: number; buy_order_count: number }
      | undefined;
    assert.ok(row, "prices row should exist");
    assert.equal(row.sell_min, null);
    assert.equal(row.buy_max, null);
    assert.equal(row.sell_order_count, 0);
    assert.equal(row.buy_order_count, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    db.close();
  }
});

test("fetchPrices per-type terminates after exactly-1000-row page with no x-pages header", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO types(type_id, name) VALUES (100, 'Full page item')").run();
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (1, 100, 'PRODUCT')").run();

  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  const requestedPages: number[] = [];
  const fullPageOrders = Array.from({ length: 1000 }, (_, index) => ({
    is_buy_order: false,
    location_id: 60003760,
    order_id: index + 1,
    price: 100 + index,
    system_id: 30000142,
    type_id: 100,
    volume_remain: 1
  }));

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const page = Number.parseInt(url.searchParams.get("page") ?? "1", 10);
    requestedPages.push(page);
    // Page 1: full 1000 rows, no x-pages; page 2: empty, signals end-of-data
    const orders = page === 1 ? fullPageOrders : [];
    return new Response(JSON.stringify(orders), {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 60_000).toUTCString()
        // deliberately omitting x-pages on all pages
      }
    });
  };

  try {
    assert.equal(await fetchPrices(db, "cold", 1), 1);
    // Must request exactly pages [1, 2]: page 1 full → advance; page 2 empty → break
    assert.deepEqual(requestedPages, [1, 2]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    db.close();
  }
});

// ---------------------------------------------------------------------------
// Empty ESI bodies (204 / empty 200, surfaced by the client as data=null)
// ---------------------------------------------------------------------------

function jitaOrder(typeId: number, orderId: number, price: number, isBuy: boolean) {
  return {
    is_buy_order: isBuy,
    location_id: 60003760,
    order_id: orderId,
    price,
    range: "region",
    system_id: 30000142,
    type_id: typeId,
    volume_remain: 5
  };
}

function ordersResponse(rows: unknown[], xPages: number): Response {
  return new Response(JSON.stringify(rows), {
    status: 200,
    headers: { expires: new Date(Date.now() + 60_000).toUTCString(), "x-pages": String(xPages) }
  });
}

/** Known types with stored prices of 999/888 marked updated_at='stale'. */
function stalePricesDb(typeIds: number[]): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  for (const typeId of typeIds) {
    db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)").run(typeId, `Item ${typeId}`);
    db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (1, ?, 'PRODUCT')").run(typeId);
    db.prepare(
      "INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, updated_at) VALUES (?, 999, 888, 1, 1, 'stale')"
    ).run(typeId);
  }
  return db;
}

function priceRow(db: Database.Database, typeId: number) {
  return db.prepare("SELECT sell_min, buy_max, updated_at FROM prices WHERE type_id=?").get(typeId) as {
    sell_min: number | null;
    buy_max: number | null;
    updated_at: string;
  };
}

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
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
  }
}

test("fetchPrices per-type keeps a type's prices when one of its pages has an empty body, and records the skip", async (t) => {
  const typeIds = Array.from({ length: 20 }, (_, index) => 101 + index);
  const db = stalePricesDb(typeIds);
  const warn = captureConsole(t, "warn");
  // Type 107 has a full first page, then ESI answers page 2 with 204: the pages already read
  // must not be persisted as if they were the whole book.
  const fullPage = Array.from({ length: 1000 }, (_, index) => jitaOrder(107, 10_000 + index, 5, false));

  try {
    const count = await withEsiFetch(
      async (input) => {
        const url = new URL(String(input));
        const typeId = Number(url.searchParams.get("type_id"));
        const page = Number(url.searchParams.get("page") ?? "1");
        if (typeId === 107) return page === 1 ? ordersResponse(fullPage, 2) : new Response(null, { status: 204 });
        return ordersResponse([jitaOrder(typeId, typeId, typeId * 10, false), jitaOrder(typeId, typeId + 1, typeId * 5, true)], 1);
      },
      () => fetchPrices(db, "cold", 20)
    );

    assert.equal(count, 19);
    assert.deepEqual(priceRow(db, 107), { sell_min: 999, buy_max: 888, updated_at: "stale" });
    assert.equal(db.prepare("SELECT COUNT(*) FROM prices_book WHERE type_id=107").pluck().get(), 0);
    const refreshed = priceRow(db, 108);
    assert.equal(refreshed.sell_min, 1080);
    assert.equal(refreshed.buy_max, 540);
    assert.notEqual(refreshed.updated_at, "stale");

    const status = db
      .prepare("SELECT last_success, last_error_at, last_warning_msg FROM fetcher_status WHERE name='esi-prices-cold'")
      .get() as { last_success: string | null; last_error_at: string | null; last_warning_msg: string | null };
    assert.ok(status.last_success);
    assert.equal(status.last_error_at, null);
    assert.match(status.last_warning_msg ?? "", /^1 of 20 market order types got an empty ESI body and kept their previous rows \(ids 107\)$/);
    // The run logs the skip once, with the message it records.
    assert.deepEqual(warn.events(), [
      {
        component: "fetcher",
        fetcher: "esi-prices-cold",
        event: "partial_run",
        message: "1 of 20 market order types got an empty ESI body and kept their previous rows (ids 107)"
      }
    ]);
  } finally {
    db.close();
  }
});

test("fetchPrices per-type fails the run when more than 5% of types get an empty body, still keeping their prices", async () => {
  const db = stalePricesDb([100, 200, 300]);
  db.prepare("UPDATE prices SET rank_hot=type_id/100").run();
  try {
    await assert.rejects(
      withEsiFetch(
        async (input) => {
          const typeId = Number(new URL(String(input)).searchParams.get("type_id"));
          if (typeId === 200) return new Response(null, { status: 204 });
          return ordersResponse([jitaOrder(typeId, typeId, typeId * 10, false), jitaOrder(typeId, typeId + 1, typeId * 5, true)], 1);
        },
        () => fetchPrices(db, "hot", 3)
      ),
      /1 of 3 market order types got an empty ESI body .*\(ids 200\); more than 5% skipped, so the run failed/
    );

    assert.deepEqual(priceRow(db, 200), { sell_min: 999, buy_max: 888, updated_at: "stale" });
    // Types that did fetch were committed before the run was marked failed.
    assert.equal(priceRow(db, 100).sell_min, 1000);
    assert.equal(priceRow(db, 300).buy_max, 1500);
    const status = db.prepare("SELECT last_error_msg FROM fetcher_status WHERE name='esi-prices-hot'").get() as {
      last_error_msg: string | null;
    };
    assert.match(status.last_error_msg ?? "", /market order types got an empty ESI body/);
    // The failed run committed types 100 and 300, so calc must pick them up.
    assert.ok(readComputeDirty(db), "a failed run that committed prices must mark compute dirty");
  } finally {
    db.close();
  }
});

test("fetchPrices cold fails the run without per-type requests when region bulk lacks X-Pages", async () => {
  const db = stalePricesDb([100]);
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (message?: unknown) => {
    errors.push(String(message));
  };
  let bulkRequests = 0;
  const perTypeIds: number[] = [];

  try {
    await assert.rejects(
      withEsiFetch(
        async (input) => {
          const url = new URL(String(input));
          const typeId = url.searchParams.get("type_id");
          if (typeId !== null) {
            perTypeIds.push(Number(typeId));
            return ordersResponse([], 1);
          }
          bulkRequests += 1;
          return new Response(JSON.stringify([]), {
            status: 200,
            headers: { expires: new Date(Date.now() + 60_000).toUTCString() }
          });
        },
        () => fetchPrices(db, "cold")
      ),
      /region bulk market orders response missing x-pages/
    );

    assert.equal(bulkRequests, 1);
    assert.deepEqual(perTypeIds, []);
    assert.deepEqual(priceRow(db, 100), { sell_min: 999, buy_max: 888, updated_at: "stale" });
    const bulkFailed = errors.find((line) => line.includes('"event":"bulk_failed"'));
    assert.ok(bulkFailed, `no bulk_failed log in ${JSON.stringify(errors)}`);
    assert.equal((JSON.parse(bulkFailed) as { kept_previous_prices_for: number }).kept_previous_prices_for, 1);
  } finally {
    console.error = originalError;
    db.close();
  }
});

test("fetchPrices cold bulk fails without per-type requests when a region page has an empty body, keeping every price", async () => {
  const db = stalePricesDb([100, 200, 300]);
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (message?: unknown) => {
    errors.push(String(message));
  };
  const perTypeIds: number[] = [];

  try {
    await assert.rejects(
      withEsiFetch(
        async (input) => {
          const url = new URL(String(input));
          const typeId = url.searchParams.get("type_id");
          const page = Number(url.searchParams.get("page") ?? "1");
          if (typeId !== null) {
            perTypeIds.push(Number(typeId));
            return ordersResponse([], 1);
          }
          // Region bulk: page 2 (which would carry type 200) answers 204.
          if (page === 2) return new Response(null, { status: 204, headers: { "x-pages": "3" } });
          const id = page === 1 ? 100 : 300;
          return ordersResponse([jitaOrder(id, id, id * 10, false)], 3);
        },
        () => fetchPrices(db, "cold")
      ),
      /ESI returned an empty body for .*page=2/
    );

    // Nothing is written until every bulk page is read, so all three keep their prices.
    assert.deepEqual(
      [100, 200, 300].map((typeId) => priceRow(db, typeId)),
      [100, 200, 300].map(() => ({ sell_min: 999, buy_max: 888, updated_at: "stale" }))
    );
    assert.deepEqual(perTypeIds, [], "a bulk failure must not fan out into per-type requests");
    assert.equal(readComputeDirty(db), null, "nothing was committed, so nothing to recompute");
    const status = db.prepare("SELECT last_error_msg FROM fetcher_status WHERE name='esi-prices-cold'").get() as {
      last_error_msg: string | null;
    };
    assert.match(status.last_error_msg ?? "", /empty body/);
    assert.ok(errors.some((line) => line.includes('"event":"bulk_failed"')));
  } finally {
    console.error = originalError;
    db.close();
  }
});

test("fetchPrices cold bulk fails when a region page before the last comes back empty, keeping every price", async () => {
  const db = stalePricesDb([100, 200, 300]);
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (message?: unknown) => {
    errors.push(String(message));
  };

  try {
    await assert.rejects(
      withEsiFetch(
        async (input) => {
          const page = Number(new URL(String(input)).searchParams.get("page") ?? "1");
          // X-Pages 3, but page 2 (which carried type 200) is now [] because the book was
          // re-paged during the read. Before: type 200 was written with no orders, nulling its prices.
          if (page === 2) return ordersResponse([], 3);
          const id = page === 1 ? 100 : 300;
          return ordersResponse([jitaOrder(id, id, id * 10, false)], 3);
        },
        () => fetchPrices(db, "cold")
      ),
      /region bulk market orders page 2 of 3 came back empty/
    );

    assert.deepEqual(
      [100, 200, 300].map((typeId) => priceRow(db, typeId)),
      [100, 200, 300].map(() => ({ sell_min: 999, buy_max: 888, updated_at: "stale" }))
    );
    assert.equal(readComputeDirty(db), null, "nothing was committed, so nothing to recompute");
    assert.ok(errors.some((line) => line.includes('"event":"bulk_failed"') && line.includes("page 2 of 3")));
  } finally {
    console.error = originalError;
    db.close();
  }
});

test("fetchPrices cold bulk accepts an empty last page", async () => {
  const db = stalePricesDb([100, 200]);
  try {
    const count = await withEsiFetch(
      async (input) => {
        const page = Number(new URL(String(input)).searchParams.get("page") ?? "1");
        return page === 1 ? ordersResponse([jitaOrder(100, 100, 1000, false)], 2) : ordersResponse([], 2);
      },
      () => fetchPrices(db, "cold")
    );
    assert.equal(count, 2);
    assert.equal(priceRow(db, 100).sell_min, 1000);
    // Type 200 has no orders anywhere in the book.
    assert.equal(priceRow(db, 200).sell_min, null);
  } finally {
    db.close();
  }
});

// -- the cold run's write, in batches of regionBulkWriteBatchTypes with a turn between them --

/** Type ids for the bulk-write fixtures, ascending, as collectTypeIds orders the universe. */
function bulkTypeIds(count: number): number[] {
  return Array.from({ length: count }, (_, index) => 20_000 + index * 7);
}

/**
 * The Forge's book for `typeIds` as ESI's bulk pages send it (every field of
 * /markets/10000002/orders/), spread over three pages with each type's orders split across pages.
 * Per type: two asks at one price (Jita 4-4 and a Perimeter structure, different quantities) and a
 * dearer Jita ask; a region bid and a smaller station bid at Jita, and a higher station-range bid
 * at Amarr that cannot reach Jita 4-4. Every tenth type has no orders. A type outside the universe
 * has an order on every page.
 */
function bulkBookPages(typeIds: number[]): unknown[][] {
  let orderId = 7_484_000_000;
  const order = (typeId: number, isBuy: boolean, price: number, volume: number, locationId: number, systemId: number, range: string) => ({
    duration: 90,
    is_buy_order: isBuy,
    issued: "2026-12-03T18:21:07Z",
    location_id: locationId,
    min_volume: 1,
    order_id: orderId++,
    price,
    range,
    system_id: systemId,
    type_id: typeId,
    volume_remain: volume,
    volume_total: volume * 2
  });
  const orders: unknown[] = [];
  typeIds.forEach((typeId, index) => {
    if (index % 10 === 9) return;
    const ask = 1000 + index * 3.5;
    orders.push(order(typeId, false, ask, 250, 60003760, 30000142, "region"));
    orders.push(order(typeId, false, ask, 1200, 1044752365771, 30000144, "region"));
    orders.push(order(typeId, false, ask * 1.02, 40, 60003760, 30000142, "region"));
    orders.push(order(typeId, true, ask * 0.9, 500, 60003760, 30000142, "region"));
    orders.push(order(typeId, true, ask * 0.88, 80, 60003760, 30000142, "station"));
    orders.push(order(typeId, true, ask * 0.95, 10, 60008494, 30002187, "station"));
  });
  const pages: unknown[][] = [[], [], []];
  orders.forEach((row, index) => pages[index % 3]!.push(row));
  for (const page of pages) page.push(order(99_999_001, false, 5, 1, 60003760, 30000142, "region"));
  return pages;
}

/** Answers the bulk page requests from `pages`; Expires is already past, so a second run reads them again. */
function bulkBookFetch(pages: unknown[][]): typeof fetch {
  return async (input) => {
    const url = new URL(String(input));
    if (url.searchParams.has("type_id")) throw new Error(`unexpected per-type request ${url}`);
    const page = Number(url.searchParams.get("page") ?? "1");
    return new Response(JSON.stringify(pages[page - 1] ?? []), {
      status: 200,
      headers: { expires: new Date(Date.now() - 1000).toUTCString(), "x-pages": String(pages.length) }
    });
  };
}

/** Calls `read` once per turn of the event loop (each setImmediate) until stop(). */
function sampleEachTurn<T>(read: () => T): { samples: T[]; stop: () => void } {
  const samples: T[] = [];
  let sampling = true;
  const tick = (): void => {
    if (!sampling) return;
    samples.push(read());
    setImmediate(tick);
  };
  setImmediate(tick);
  return { samples, stop: () => (sampling = false) };
}

test("fetchPrices cold bulk lets the event loop run between write batches and marks compute dirty once, after the last", async () => {
  assert.equal(regionBulkWriteBatchTypes, 100);
  const typeIds = bulkTypeIds(250);
  const db = stalePricesDb(typeIds);
  const written = db.prepare("SELECT COUNT(*) FROM prices WHERE updated_at <> 'stale'").pluck();
  const inputsChanged: string[] = [];
  const sampler = sampleEachTurn(() => ({
    written: written.get() as number,
    dirty: readComputeDirty(db) !== null,
    snapshotVersion: snapshotDataVersion(db)
  }));
  try {
    await withEsiFetch(bulkBookFetch(bulkBookPages(typeIds)), () =>
      runScheduledFetcher(
        db,
        { job: "esi-prices-cold", marksComputeDirty: true },
        { computeInputsChanged: (source) => inputsChanged.push(source) }
      )
    );
    sampler.stop();

    // 250 types are 3 batches; the event loop turned after the first and after the second.
    const partial = sampler.samples.filter((sample) => sample.written > 0 && sample.written < typeIds.length);
    assert.deepEqual([...new Set(partial.map((sample) => sample.written))], [100, 200]);
    // A half-written run marks nothing: the snapshot version and the dirty mark move after the last batch.
    for (const sample of partial) assert.deepEqual({ dirty: sample.dirty, snapshotVersion: sample.snapshotVersion }, { dirty: false, snapshotVersion: 0 });
    assert.equal(written.get(), 250);
    assert.equal(readComputeDirty(db)?.seq, 1, "compute is marked dirty exactly once");
    // runFetcher bumps the snapshot version once after the work, markComputeDirty once more.
    assert.equal(snapshotDataVersion(db), 2);
    assert.deepEqual(inputsChanged, ["esi-prices-cold"]);
  } finally {
    sampler.stop();
    db.close();
  }
});

test("fetchPrices cold bulk stores the same rows written in batches as in one transaction", async () => {
  const typeIds = bulkTypeIds(250);
  const pages = bulkBookPages(typeIds);
  const batched = stalePricesDb(typeIds);
  const single = stalePricesDb(typeIds);
  const stored = (db: Database.Database) => ({
    prices: (db.prepare("SELECT * FROM prices ORDER BY type_id").all() as Array<Record<string, unknown>>).map(
      ({ updated_at: _updatedAt, ...row }) => row
    ),
    book: db.prepare("SELECT * FROM prices_book ORDER BY type_id, side, rank").all()
  });
  try {
    assert.equal(await withEsiFetch(bulkBookFetch(pages), () => fetchPrices(batched, "cold")), 250);
    assert.equal(
      await withEsiFetch(bulkBookFetch(pages), () => fetchPrices(single, "cold", undefined, { writeBatchTypes: 250 })),
      250
    );
    const fromBatches = stored(batched);
    assert.deepEqual(fromBatches, stored(single));

    // The fixture reaches the parts of the write that order and filter: the Amarr station bid is
    // dropped, the larger of two equal asks ranks first, and a type with no orders is written empty.
    const first = typeIds[0]!;
    assert.deepEqual(
      fromBatches.prices.find((row) => row.type_id === first),
      {
        type_id: first,
        sell_min: 1000,
        buy_max: 900,
        sell_order_count: 3,
        buy_order_count: 2,
        sell_top_qty_share: 1200 / 1490,
        sell_min_at_jita_44: 0,
        rank_hot: null
      }
    );
    assert.deepEqual(
      batched.prepare("SELECT side, rank, qty, location_id FROM prices_book WHERE type_id=? ORDER BY side, rank").all(first),
      [
        { side: "buy", rank: 0, qty: 500, location_id: 60003760 },
        { side: "buy", rank: 1, qty: 80, location_id: 60003760 },
        { side: "sell", rank: 0, qty: 1200, location_id: 1044752365771 },
        { side: "sell", rank: 1, qty: 250, location_id: 60003760 },
        { side: "sell", rank: 2, qty: 40, location_id: 60003760 }
      ]
    );
    assert.equal(fromBatches.prices.find((row) => row.type_id === typeIds[9])?.sell_order_count, 0);
    assert.equal(fromBatches.book.length, 225 * 5);
  } finally {
    batched.close();
    single.close();
  }
});

test("fetchPrices cold bulk keeps the batches before a failing one, records the failure, and the next run repairs it", async (t) => {
  const errorLog = t.mock.method(console, "error", () => undefined);
  const typeIds = bulkTypeIds(250);
  const pages = bulkBookPages(typeIds);
  const db = stalePricesDb(typeIds);
  // A write error in the second batch (type 150 of 250), as SQLite would raise one.
  db.exec(`
    CREATE TRIGGER fail_one_price BEFORE UPDATE ON prices WHEN NEW.type_id = ${typeIds[150]}
    BEGIN SELECT RAISE(ABORT, 'injected write failure'); END
  `);
  const refreshed = () => typeIds.filter((typeId) => priceRow(db, typeId).updated_at !== "stale");
  try {
    await assert.rejects(withEsiFetch(bulkBookFetch(pages), () => fetchPrices(db, "cold")), /injected write failure/);

    // The first batch stays committed; the second rolled back as a whole and the third never ran.
    assert.deepEqual(refreshed(), typeIds.slice(0, 100));
    assert.equal(
      db.prepare("SELECT COUNT(DISTINCT type_id) FROM prices_book").pluck().get(),
      90,
      "book rows only for the first batch's 90 types that have orders"
    );
    const status = db
      .prepare("SELECT last_success, last_error_msg FROM fetcher_status WHERE name='esi-prices-cold'")
      .get() as { last_success: string | null; last_error_msg: string | null };
    assert.equal(status.last_success, null);
    assert.match(status.last_error_msg ?? "", /injected write failure/);
    // The committed batch reaches calc: the failed run marks compute dirty, once.
    assert.equal(readComputeDirty(db)?.seq, 1);
    assert.equal(errorLog.mock.calls.filter((call) => String(call.arguments[0]).includes('"event":"bulk_failed"')).length, 1);

    db.exec("DROP TRIGGER fail_one_price");
    assert.equal(await withEsiFetch(bulkBookFetch(pages), () => fetchPrices(db, "cold")), 250);
    assert.deepEqual(refreshed(), typeIds);
    assert.equal(db.prepare("SELECT COUNT(DISTINCT type_id) FROM prices_book").pluck().get(), 225);
  } finally {
    db.close();
  }
});

test("fetchPrices refuses a write batch size that is not a positive integer", async () => {
  const db = stalePricesDb([100]);
  const requests: string[] = [];
  try {
    await withEsiFetch(
      async (input) => {
        requests.push(String(input));
        throw new Error("no request expected");
      },
      async () => {
        for (const writeBatchTypes of [0, -1, 2.5, Number.NaN]) {
          await assert.rejects(fetchPrices(db, "cold", undefined, { writeBatchTypes }), /writeBatchTypes must be a positive integer/);
        }
      }
    );
    assert.deepEqual(requests, []);
    assert.equal(db.prepare("SELECT COUNT(*) FROM fetcher_status").pluck().get(), 0, "no run was started");
  } finally {
    db.close();
  }
});

/** Prices for `typeIds` via per-type reads; `pages(typeId)` answers each page. */
async function perTypeRun(
  db: Database.Database,
  typeIds: number[],
  pages: (typeId: number, page: number) => Response
): Promise<{ count: number; requested: string[]; warnings: string[] }> {
  const requested: string[] = [];
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (message?: unknown) => {
    warnings.push(String(message));
  };
  try {
    const count = await withEsiFetch(
      async (input) => {
        const url = new URL(String(input));
        const typeId = Number(url.searchParams.get("type_id"));
        const page = Number(url.searchParams.get("page") ?? "1");
        requested.push(`${typeId}:${page}`);
        return pages(typeId, page);
      },
      () => fetchPrices(db, "cold", typeIds.length)
    );
    return { count, requested, warnings };
  } finally {
    console.warn = originalWarn;
  }
}

const fullPageOf = (typeId: number, firstOrderId: number) =>
  Array.from({ length: 1000 }, (_, index) => jitaOrder(typeId, firstOrderId + index, 50 + index, index % 2 === 0));

test("fetchPrices per-type drops a type whose book has an empty page before the last X-Pages page", async () => {
  const typeIds = Array.from({ length: 20 }, (_, index) => 101 + index);
  const db = stalePricesDb(typeIds);
  try {
    const { count, requested, warnings } = await perTypeRun(db, typeIds, (typeId, page) => {
      // Type 107: X-Pages 3, page 2 comes back [] (the book shrank while it was read).
      if (typeId === 107) return ordersResponse(page === 1 ? fullPageOf(107, 50_000) : [], 3);
      return ordersResponse([jitaOrder(typeId, typeId, typeId * 10, false), jitaOrder(typeId, typeId + 1, typeId * 5, true)], 1);
    });

    assert.equal(count, 19);
    assert.deepEqual(requested.filter((entry) => entry.startsWith("107:")), ["107:1", "107:2"]);
    assert.deepEqual(priceRow(db, 107), { sell_min: 999, buy_max: 888, updated_at: "stale" });
    assert.equal(db.prepare("SELECT COUNT(*) FROM prices_book WHERE type_id=107").pluck().get(), 0);
    assert.ok(warnings.some((line) => line.includes('"reason":"empty_page_before_last"') && line.includes('"type_id":107')));
    const status = db.prepare("SELECT last_warning_msg FROM fetcher_status WHERE name='esi-prices-cold'").get() as {
      last_warning_msg: string | null;
    };
    assert.match(status.last_warning_msg ?? "", /1 of 20 market order types got an empty ESI body .*\(ids 107\)/);
  } finally {
    db.close();
  }
});

test("fetchPrices per-type drops a type whose later X-Pages page is gone (404) instead of failing the run", async () => {
  const typeIds = Array.from({ length: 20 }, (_, index) => 101 + index);
  const db = stalePricesDb(typeIds);
  try {
    const { count, warnings } = await perTypeRun(db, typeIds, (typeId, page) => {
      if (typeId === 110) {
        if (page === 1) return ordersResponse(fullPageOf(110, 60_000), 3);
        return new Response(JSON.stringify({ error: "Requested page does not exist!" }), { status: 404, statusText: "Not Found" });
      }
      return ordersResponse([jitaOrder(typeId, typeId, typeId * 10, false)], 1);
    });

    assert.equal(count, 19);
    assert.deepEqual(priceRow(db, 110), { sell_min: 999, buy_max: 888, updated_at: "stale" });
    assert.equal(priceRow(db, 111).sell_min, 1110);
    assert.ok(warnings.some((line) => line.includes('"reason":"page_404"') && line.includes('"type_id":110')));
  } finally {
    db.close();
  }
});

test("fetchPrices per-type reads every X-Pages page even when an earlier page is short", async () => {
  const db = stalePricesDb([100]);
  try {
    const { count, requested } = await perTypeRun(db, [100], (_typeId, page) =>
      page === 1
        ? ordersResponse([jitaOrder(100, 1, 120, false), jitaOrder(100, 2, 80, true)], 2)
        : ordersResponse([jitaOrder(100, 3, 110, false)], 2)
    );

    assert.equal(count, 1);
    assert.deepEqual(requested, ["100:1", "100:2"]);
    // The cheaper sell order on page 2 is part of the book.
    assert.equal(priceRow(db, 100).sell_min, 110);
    assert.equal(priceRow(db, 100).buy_max, 80);
  } finally {
    db.close();
  }
});

test("fetchPrices hot refuses to run before compute has ranked any type", async () => {
  const db = stalePricesDb([100, 200]);
  let requests = 0;
  try {
    await assert.rejects(
      withEsiFetch(
        async () => {
          requests += 1;
          return ordersResponse([], 1);
        },
        () => fetchPrices(db, "hot")
      ),
      /no hot-tier types are ranked yet/
    );
    assert.equal(requests, 0);
    const status = db.prepare("SELECT last_error_msg FROM fetcher_status WHERE name='esi-prices-hot'").get() as {
      last_error_msg: string | null;
    };
    assert.match(status.last_error_msg ?? "", /no hot-tier types are ranked yet/);
  } finally {
    db.close();
  }
});

test("fetchPrices hot reads the ranked types in rank order, at most hotTierTypeBudget of them", async () => {
  const typeIds = Array.from({ length: hotTierTypeBudget + 5 }, (_, index) => 1_000 + index);
  const db = stalePricesDb(typeIds);
  // Rank in reverse type order, so rank order differs from type order.
  const rank = db.prepare("UPDATE prices SET rank_hot=? WHERE type_id=?");
  typeIds.forEach((typeId, index) => rank.run(typeIds.length - index, typeId));
  const requested: number[] = [];
  const originalConcurrency = process.env.ESI_FETCH_CONCURRENCY;
  process.env.ESI_FETCH_CONCURRENCY = "1";
  try {
    const count = await withEsiFetch(
      async (input) => {
        const typeId = Number(new URL(String(input)).searchParams.get("type_id"));
        requested.push(typeId);
        return ordersResponse([jitaOrder(typeId, typeId, 10, false)], 1);
      },
      () => fetchPrices(db, "hot")
    );
    assert.equal(count, hotTierTypeBudget);
    assert.deepEqual(requested.slice(0, 3), [typeIds.at(-1), typeIds.at(-2), typeIds.at(-3)]);
    assert.ok(!requested.includes(typeIds[0]!), "the lowest-ranked types beyond the budget are not fetched");
  } finally {
    restoreEnv("ESI_FETCH_CONCURRENCY", originalConcurrency);
    db.close();
  }
});

test("fetchPrices cold bulk keeps no order page bodies in esi_cache, only their Expires", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  db.prepare("INSERT INTO types(type_id, name) VALUES (34, 'Tritanium')").run();
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (1, 34, 'PRODUCT')").run();
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  const expires = new Date(Date.now() + 300_000).toUTCString();
  globalThis.fetch = async (input) => {
    const page = Number.parseInt(new URL(String(input)).searchParams.get("page") ?? "1", 10);
    // Every page carries orders, as in The Forge; the last one may be empty, the others may not.
    const rows = [
      { is_buy_order: false, location_id: 60003760, order_id: 6823445932 + page, price: 4.12 + page / 100, system_id: 30000142, type_id: 34, volume_remain: 1_250_000 }
    ];
    return new Response(JSON.stringify(rows), { status: 200, headers: { expires, "x-pages": "3" } });
  };

  try {
    assert.equal(await fetchPrices(db, "cold"), 1);
    assert.equal(db.prepare("SELECT COUNT(*) FROM esi_cache").pluck().get(), 0);
    assert.deepEqual(
      db.prepare("SELECT cache_key FROM esi_expires ORDER BY cache_key").pluck().all(),
      [1, 2, 3].map((page) => `https://esi.evetech.net${regionBulkOrdersPath(page)}`)
    );
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    db.close();
  }
});

test("migrate deletes bulk order pages cached by older versions and keeps per-type order pages", () => {
  const db = new Database(":memory:");
  migrate(db);
  const insert = db.prepare("INSERT INTO esi_cache(cache_key, expires_at, body, headers_json, updated_at) VALUES (?, ?, ?, ?, ?)");
  const bulkKeys = [1, 2, 317].map((page) => `https://esi.evetech.net${regionBulkOrdersPath(page)}`);
  for (const key of bulkKeys) assert.ok(key.startsWith(bulkOrderPageCacheKeyPrefix), key);
  const perType = "https://esi.evetech.net/latest/markets/10000002/orders/?datasource=tranquility&order_type=all&type_id=34&page=1";
  const status = "https://esi.evetech.net/latest/status/";
  for (const key of [...bulkKeys, perType, status]) {
    insert.run(key, "2026-12-03T12:05:00.000Z", "[]", '{"xPages":317}', "2026-12-03T12:00:00.000Z");
  }

  migrate(db);

  assert.deepEqual(db.prepare("SELECT cache_key FROM esi_cache ORDER BY cache_key").pluck().all(), [perType, status].sort());
  db.close();
});

// -- fitMarketTypeIds: the cold run's read of every stored fit --

/** The read as it was before it was sliced (77dedd8), kept to prove the sliced read returns the same ids. */
function singleReadFitTypeIds(db: Database.Database): number[] {
  const rows = db.prepare("SELECT ship_type_id, module_list_json FROM fits").all() as Array<{
    ship_type_id: number;
    module_list_json: string;
  }>;
  const ids = new Set<number>();
  for (const row of rows) {
    if (Number.isInteger(row.ship_type_id)) ids.add(row.ship_type_id);
    try {
      const mods = JSON.parse(row.module_list_json) as Array<{ type_id?: number }>;
      for (const mod of mods) {
        if (mod && Number.isInteger(mod.type_id)) ids.add(mod.type_id as number);
      }
    } catch {
      // the old read skipped it without a trace
    }
  }
  const known = new Set(
    (db.prepare("SELECT type_id FROM types").all() as Array<{ type_id: number }>).map((row) => row.type_id)
  );
  return [...ids].filter((id) => known.has(id));
}

/**
 * Fits shaped like production rows (fit_hash is a 40-character hex digest, module_list_json the
 * killmail fetcher's [{"type_id":…,"qty":…}] list, an empty list for a hull lost with nothing
 * fitted), plus `extra` rows such as malformed lists.
 */
function fitsFixtureDb(extra: Array<[string, number, string]> = []): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare(`
    INSERT INTO types(type_id, name) VALUES
      (587, 'Rifter'), (588, 'Reaper'), (670, 'Capsule'), (448, 'Warp Scrambler II'),
      (2364, 'Heat Sink II'), (3831, 'Medium Shield Extender II'), (1541, 'Power Diagnostic System II')
  `).run();
  const insert = db.prepare(`
    INSERT INTO fits(fit_hash, ship_type_id, module_list_json, module_count, loss_count, first_seen, last_seen)
    VALUES (?, ?, ?, ?, 1, '2026-12-01T22:07:08Z', '2026-12-01T22:07:08Z')
  `);
  const rows: Array<[string, number, string]> = [
    ["3fa39e990af5b79f95b225abeb9670a57800a409", 587, '[{"type_id":448,"qty":1},{"type_id":2364,"qty":2}]'],
    ["775a0af3a5885da6683a5a5fbab350060029492e", 670, "[]"],
    // 999999 is not in types: dropped, as are unknown hulls.
    ["9eb64ebfb29abdcf3b82f07cc2742d9e6e874f49", 587, '[{"type_id":3831,"qty":1},{"type_id":999999,"qty":1}]'],
    ["0c1d2e3f405162738495a6b7c8d9eaf00112233a", 32880, '[{"type_id":1541,"qty":1}]'],
    ...extra
  ];
  for (const [hash, ship, list] of rows) insert.run(hash, ship, list, list.split("type_id").length - 1);
  return db;
}

const truncatedList: [string, number, string] = ["5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7", 588, '[{"type_id":1541,"qty":1'];

test("fitMarketTypeIds returns the same hulls and modules as the single read, in any slice size", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const db = fitsFixtureDb([truncatedList]);
  try {
    const expected = singleReadFitTypeIds(db);
    assert.deepEqual(expected, [587, 448, 2364, 670, 3831, 1541, 588]);
    for (const sliceRows of [1, 2, 4, 5, 5000]) {
      assert.deepEqual(await fitMarketTypeIds(db, { sliceRows }), expected, `sliceRows ${sliceRows}`);
    }
    db.prepare("DELETE FROM fits").run();
    assert.deepEqual(await fitMarketTypeIds(db), []);
    assert.equal(warn.mock.callCount(), 5, "one malformed-list line per read that met the truncated list");
  } finally {
    db.close();
  }
});

test("fitMarketTypeIds yields to the event loop between slices instead of reading every fit at once", async () => {
  const db = fitsFixtureDb();
  try {
    let turns = 0;
    let spinning = true;
    const spin = () => {
      if (!spinning) return;
      turns += 1;
      setImmediate(spin);
    };
    setImmediate(spin);
    // 4 fits in slices of 1: 4 full slices and an empty one, with a yield after each full slice.
    await fitMarketTypeIds(db, { sliceRows: 1 });
    spinning = false;
    assert.ok(turns >= 4, `expected the read to yield 4 times, the event loop turned ${turns} times`);
  } finally {
    db.close();
  }
});

test("fitMarketTypeIds counts malformed module lists in one log line per read and still prices their readable types", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const db = fitsFixtureDb([
    truncatedList,
    ["6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8", 588, '{"type_id":448,"qty":1}'],
    ["7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f809", 670, '[{"qty":1},{"type_id":1541,"qty":1}]']
  ]);
  try {
    assert.deepEqual(await fitMarketTypeIds(db, { sliceRows: 2 }), [587, 448, 2364, 670, 3831, 1541, 588]);
    assert.equal(warn.mock.callCount(), 1);
    const line = JSON.parse(String(warn.mock.calls[0]!.arguments[0])) as Record<string, unknown>;
    assert.equal(line.component, "esi-prices");
    assert.equal(line.event, "fits_module_list_malformed");
    assert.equal(line.count, 3);
    assert.deepEqual(line.fit_hashes, [
      "5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7",
      "6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8",
      "7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f809"
    ]);

    warn.mock.resetCalls();
    db.prepare("DELETE FROM fits WHERE fit_hash IN (?, ?, ?)").run(
      "5a6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7",
      "6b7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f8",
      "7c8d9e0f1a2b3c4d5e6f708192a3b4c5d6e7f809"
    );
    await fitMarketTypeIds(db);
    assert.equal(warn.mock.callCount(), 0, "no line when every list is well formed");
  } finally {
    db.close();
  }
});

test("fetchPrices cold prices the types of stored fits and does not fail on a malformed module list", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const db = fitsFixtureDb([truncatedList]);
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async () =>
    new Response(
      JSON.stringify([
        { is_buy_order: false, location_id: 60003760, order_id: 10, price: 1_250_000, system_id: 30000142, type_id: 448, volume_remain: 3 }
      ]),
      { status: 200, headers: { expires: new Date(Date.now() + 60_000).toUTCString(), "x-pages": "1" } }
    );
  try {
    assert.equal(await fetchPrices(db, "cold"), 7);
    const priced = db.prepare("SELECT type_id, sell_min FROM prices ORDER BY type_id").all();
    assert.deepEqual(priced, [
      { type_id: 448, sell_min: 1_250_000 },
      { type_id: 587, sell_min: null },
      { type_id: 588, sell_min: null },
      { type_id: 670, sell_min: null },
      { type_id: 1541, sell_min: null },
      { type_id: 2364, sell_min: null },
      { type_id: 3831, sell_min: null }
    ]);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    db.close();
  }
});
