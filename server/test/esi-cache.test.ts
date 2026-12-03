import "dotenv/config";
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { cleanupExpiredEsiCache, createEsiClient } from "../src/lib/esi.js";

const testAppUrl = process.env.APP_URL?.trim() || "https://app.example.test";

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

test("ESI cache uses a short fallback TTL when Expires is unparseable", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  const started = Date.now();

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        expires: "not a date",
        "x-pages": "1"
      }
    });

  try {
    const result = await createEsiClient(db).getJson<{ ok: boolean }>("/latest/status/");
    assert.deepEqual(result, { ok: true });
    const cached = db.prepare("SELECT expires_at FROM esi_cache LIMIT 1").get() as { expires_at: string } | undefined;
    assert.ok(cached);
    const fallbackTtlMs = Date.parse(cached.expires_at) - started;
    assert.ok(fallbackTtlMs >= 240_000);
    assert.ok(fallbackTtlMs <= 360_000);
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

test("ESI client with store:false bypasses the cache for both reads and writes", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  let networkCalls = 0;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async () => {
    networkCalls += 1;
    return new Response(JSON.stringify({ n: networkCalls }), {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 3_600_000).toUTCString(),
        "x-pages": "1"
      }
    });
  };

  try {
    const client = createEsiClient(db);
    const first = await client.getJson<{ n: number }>("/latest/contracts/public/items/1/", { store: false });
    const second = await client.getJson<{ n: number }>("/latest/contracts/public/items/1/", { store: false });
    assert.equal(first.n, 1);
    assert.equal(second.n, 2, "store:false must not serve from cache");
    const cachedRows = db.prepare("SELECT COUNT(*) AS n FROM esi_cache").get() as { n: number };
    assert.equal(cachedRows.n, 0, "store:false must not write to cache");

    // A cached entry from a normal request must not be served to a store:false request.
    await client.getJson("/latest/contracts/public/items/1/");
    assert.equal(networkCalls, 3);
    await client.getJson("/latest/contracts/public/items/1/", { store: false });
    assert.equal(networkCalls, 4);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    db.close();
  }
});

test("ESI client returns null for 204 No Content and empty 200 bodies without caching", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  let status = 204;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async () => new Response(status === 204 ? null : "", { status });

  try {
    const client = createEsiClient(db);
    const noContent = await client.getJson<unknown[] | null>("/latest/contracts/public/items/1/");
    assert.equal(noContent, null);

    // ESI also serves 200 OK with Content-Length: 0 on this endpoint.
    status = 200;
    const emptyOk = await client.getJson<unknown[] | null>("/latest/contracts/public/items/2/");
    assert.equal(emptyOk, null);

    const cachedRows = db.prepare("SELECT COUNT(*) AS n FROM esi_cache").get() as { n: number };
    assert.equal(cachedRows.n, 0);
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    db.close();
  }
});

test("ESI client rejects invalid JSON without caching the bad body", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async () =>
    new Response("{", {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 60_000).toUTCString()
      }
    });

  try {
    await assert.rejects(
      createEsiClient(db).getJson("/latest/status/"),
      /invalid JSON from ESI for https:\/\/esi\.evetech\.net\/latest\/status\//
    );
    const cached = db.prepare("SELECT COUNT(*) AS count FROM esi_cache").get() as { count: number };
    assert.equal(cached.count, 0);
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

test("ESI client persists a successful response before low-error-budget backoff", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 60_000).toUTCString(),
        "x-esi-error-limit-remain": "9",
        "x-esi-error-limit-reset": "1"
      }
    });

  const pending = createEsiClient(db).getJson<{ ok: boolean }>("/latest/status/");
  try {
    await new Promise((resolve) => setTimeout(resolve, 50));
    const cached = db.prepare("SELECT body FROM esi_cache LIMIT 1").get() as { body: string } | undefined;
    assert.ok(cached);
    assert.deepEqual(JSON.parse(cached.body), { ok: true });
    assert.deepEqual(await pending, { ok: true });
  } finally {
    await pending.catch(() => undefined);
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

test("ESI client exposes per-client cache and network timing stats", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  let calls = 0;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 60_000).toUTCString(),
        "x-pages": "1"
      }
    });
  };

  try {
    const client = createEsiClient(db, { fetchImpl });
    assert.deepEqual(await client.getJson<{ ok: boolean }>("/latest/status/"), { ok: true });
    assert.deepEqual(await client.getJson<{ ok: boolean }>("/latest/status/"), { ok: true });

    const stats = client.getStats();
    assert.equal(calls, 1);
    assert.equal(stats.cache_hits, 1);
    assert.equal(stats.network_requests, 1);
    assert.equal(typeof stats.network_ms, "number");
    assert.equal(stats.retry_count, 0);
  } finally {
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

test("cleanupExpiredEsiCache deletes only expired cache rows", () => {
  const db = new Database(":memory:");
  migrate(db);
  const now = new Date("2026-05-13T12:00:00Z");
  const insert = db.prepare(`
    INSERT INTO esi_cache(cache_key, expires_at, body, updated_at)
    VALUES (?, ?, '{}', ?)
  `);
  insert.run("expired", "2026-05-13T11:59:59.000Z", now.toISOString());
  insert.run("fresh", "2026-05-13T12:00:01.000Z", now.toISOString());

  assert.equal(cleanupExpiredEsiCache(db, now), 1);
  assert.deepEqual(
    (db.prepare("SELECT cache_key FROM esi_cache ORDER BY cache_key").all() as Array<{ cache_key: string }>).map(
      (row) => row.cache_key
    ),
    ["fresh"]
  );

  db.close();
});

test("cleanupExpiredEsiCache caps rows by removing the earliest expirations first", () => {
  const db = new Database(":memory:");
  migrate(db);
  const originalMaxRows = process.env.ESI_CACHE_MAX_ROWS;
  const now = new Date("2026-05-13T12:00:00Z");
  const insert = db.prepare(`
    INSERT INTO esi_cache(cache_key, expires_at, body, updated_at)
    VALUES (?, ?, '{}', ?)
  `);

  process.env.ESI_CACHE_MAX_ROWS = "10";
  for (let index = 0; index < 12; index++) {
    insert.run(
      `cache-${String(index).padStart(2, "0")}`,
      new Date(Date.UTC(2026, 4, 14, 0, index, 0)).toISOString(),
      now.toISOString()
    );
  }

  try {
    assert.equal(cleanupExpiredEsiCache(db, now), 2);
    assert.deepEqual(
      (db.prepare("SELECT cache_key FROM esi_cache ORDER BY expires_at ASC").all() as Array<{ cache_key: string }>).map(
        (row) => row.cache_key
      ),
      [
        "cache-02",
        "cache-03",
        "cache-04",
        "cache-05",
        "cache-06",
        "cache-07",
        "cache-08",
        "cache-09",
        "cache-10",
        "cache-11"
      ]
    );
  } finally {
    restoreEnv("ESI_CACHE_MAX_ROWS", originalMaxRows);
    db.close();
  }
});

test("ESI client with store:'expires-only' keeps no body but waits for the recorded Expires before asking again", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  const page = "/latest/markets/10000002/orders/?datasource=tranquility&order_type=all&page=1";
  // HTTP dates have whole seconds: this Expires is 1-2 s away.
  const expires = new Date(Math.floor(Date.now() / 1000) * 1000 + 2000);
  const calls: number[] = [];
  const fetchImpl: typeof fetch = async () => {
    calls.push(Date.now());
    return new Response(
      JSON.stringify([{ order_id: 6823445932, type_id: 34, is_buy_order: false, price: 4.12, volume_remain: 1_250_000, location_id: 60003760, system_id: 30000142 }]),
      { status: 200, headers: { expires: expires.toUTCString(), "x-pages": "317" } }
    );
  };

  try {
    const client = createEsiClient(db, { fetchImpl });
    const first = await client.getJsonWithMeta<unknown[]>(page, { store: "expires-only" });
    assert.equal(first.data.length, 1);
    assert.equal(first.xPages, 317);
    assert.equal(db.prepare("SELECT COUNT(*) FROM esi_cache").pluck().get(), 0, "the page body is not stored");
    assert.equal(
      db.prepare("SELECT expires_at FROM esi_expires WHERE cache_key = ?").pluck().get(`https://esi.evetech.net${page}`),
      expires.toISOString()
    );

    // Asked again at once (a manual cold fetch right after the scheduled one): ESI would serve the
    // same cached data, so the request waits for Expires instead of re-downloading it early.
    await client.getJsonWithMeta<unknown[]>(page, { store: "expires-only" });
    assert.equal(calls.length, 2);
    assert.ok(calls[1]! >= expires.getTime(), `second request at ${calls[1]} came before Expires ${expires.getTime()}`);
    assert.ok(client.getStats().expires_wait_ms > 0);
    assert.equal(db.prepare("SELECT COUNT(*) FROM esi_cache").pluck().get(), 0);
  } finally {
    restoreEnv("CONTACT_EMAIL", originalContactEmail);
    restoreEnv("APP_URL", originalAppUrl);
    db.close();
  }
});

test("ESI client refuses an expires-only request whose recorded Expires is implausibly far away", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const url = "https://esi.evetech.net/latest/markets/10000002/orders/?datasource=tranquility&order_type=all&page=2";
  db.prepare("INSERT INTO esi_expires(cache_key, expires_at) VALUES (?, ?)").run(url, new Date(Date.now() + 60 * 60 * 1000).toISOString());
  let calls = 0;
  const fetchImpl: typeof fetch = async () => {
    calls += 1;
    return new Response("[]", { status: 200 });
  };
  try {
    await assert.rejects(createEsiClient(db, { fetchImpl }).getJsonWithMeta(url, { store: "expires-only" }), /not re-requesting it before then/);
    assert.equal(calls, 0);
  } finally {
    db.close();
  }
});

test("cleanupExpiredEsiCache also deletes expired Expires records", () => {
  const db = new Database(":memory:");
  migrate(db);
  const now = new Date("2026-12-03T12:00:00Z");
  const insert = db.prepare("INSERT INTO esi_expires(cache_key, expires_at) VALUES (?, ?)");
  insert.run("https://esi.evetech.net/latest/markets/10000002/orders/?datasource=tranquility&order_type=all&page=1", "2026-12-03T11:55:00.000Z");
  insert.run("https://esi.evetech.net/latest/markets/10000002/orders/?datasource=tranquility&order_type=all&page=2", "2026-12-03T12:04:00.000Z");

  assert.equal(cleanupExpiredEsiCache(db, now), 1);
  assert.deepEqual(db.prepare("SELECT cache_key FROM esi_expires").pluck().all(), [
    "https://esi.evetech.net/latest/markets/10000002/orders/?datasource=tranquility&order_type=all&page=2"
  ]);
  db.close();
});
