import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { migrate } from "../src/db.js";
import { registerHealthRoutes } from "../src/api/health.js";
import {
  cachedResponseBytes,
  reportResponseCache,
  ResponseCache,
  responseCacheStats,
  type CachedResponse
} from "../src/lib/response-cache.js";

/** A response of `bodyBytes` plain bytes plus `brotliBytes` compressed ones. */
function response(bodyBytes: number, brotliBytes: number): CachedResponse {
  return {
    body: Buffer.alloc(bodyBytes, "x"),
    brotli: Buffer.alloc(brotliBytes, "b"),
    etag: 'W/"gen-41-v9-5f0c3b2e1d9a8f7e"',
    contentType: "application/json; charset=utf-8"
  };
}

function cache(options: { maxEntries?: number; maxBytes?: number; ttlMs?: number } = {}): ResponseCache<string> {
  return new ResponseCache<string>({
    name: "offers-list",
    maxEntries: options.maxEntries ?? 200,
    maxBytes: options.maxBytes ?? 100,
    ttlMs: options.ttlMs ?? 60_000
  });
}

test("an entry's size is its body plus its brotli copy", () => {
  assert.equal(cachedResponseBytes(response(3_550_000, 90_000)), 3_640_000);
  assert.equal(cachedResponseBytes({ body: Buffer.alloc(7), etag: "x", contentType: "text/csv" }), 7);
});

test("over its byte cap the cache evicts the least recently used entries first", async () => {
  const lists = cache({ maxBytes: 100 });
  await lists.getOrCreate("1:/api/offers/top n=100", () => response(30, 10));
  await lists.getOrCreate("1:/api/offers/top sortBy=lp", () => response(30, 10));
  // Reading the first makes the second the least recently used.
  assert.ok(lists.peek("1:/api/offers/top n=100"));
  await lists.getOrCreate("1:/api/offers/top sortBy=volume", () => response(30, 10));

  assert.equal(lists.has("1:/api/offers/top n=100"), true);
  assert.equal(lists.has("1:/api/offers/top sortBy=lp"), false);
  assert.equal(lists.has("1:/api/offers/top sortBy=volume"), true);
  assert.deepEqual(lists.stats(), { name: "offers-list", entries: 2, bytes: 80, max_entries: 200, max_bytes: 100 });
});

test("the entry cap still applies under the byte cap", async () => {
  const lists = cache({ maxEntries: 2, maxBytes: 1_000 });
  for (const key of ["a", "b", "c"]) await lists.getOrCreate(key, () => response(10, 0));
  assert.deepEqual([lists.has("a"), lists.has("b"), lists.has("c")], [false, true, true]);
  assert.equal(lists.stats().bytes, 20);
});

test("a response larger than the whole cap is returned but not kept, and evicts nothing", async () => {
  const lists = cache({ maxBytes: 100 });
  await lists.getOrCreate("small", () => response(40, 0));
  const big = await lists.getOrCreate("1:/api/offers/top n=1000", () => response(150, 20));
  assert.equal(big.body.length, 150);
  assert.equal(lists.has("1:/api/offers/top n=1000"), false);
  assert.equal(lists.has("small"), true);
  assert.equal(lists.stats().bytes, 40);
});

test("fills in progress hold no bytes and are not evicted for bytes", async () => {
  const lists = cache({ maxBytes: 100 });
  let finish!: (value: CachedResponse) => void;
  const slow = lists.getOrCreate("slow", () => new Promise<CachedResponse>((resolve) => (finish = resolve)));
  await lists.getOrCreate("a", () => response(60, 0));
  await lists.getOrCreate("b", () => response(60, 0));
  assert.equal(lists.has("slow"), true, "the pending fill survives byte eviction");
  assert.equal(lists.has("a"), false);
  finish(response(30, 0));
  await slow;
  assert.equal(lists.has("slow"), true);
  assert.equal(lists.stats().bytes, 90);
});

test("a fill that finishes after clear() is handed back but not kept", async () => {
  const lists = cache();
  let finish!: (value: CachedResponse) => void;
  const pending = lists.getOrCreate("1:/api/offers/top ", () => new Promise<CachedResponse>((resolve) => (finish = resolve)));
  lists.clear();
  await new Promise((resolve) => setImmediate(resolve));
  finish(response(20, 5));
  assert.equal((await pending).body.length, 20);
  assert.equal(lists.has("1:/api/offers/top "), false);
  assert.equal(lists.stats().bytes, 0);
});

test("expired entries give their bytes back", async () => {
  const lists = cache({ ttlMs: 1 });
  await lists.getOrCreate("a", () => response(30, 0));
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(lists.peek("a"), undefined);
  assert.equal(lists.stats().bytes, 0);
});

test("a cache without positive integer caps is refused", () => {
  assert.throws(() => new ResponseCache({ name: "agents", maxEntries: 64, maxBytes: 0, ttlMs: 1 }), /agents: maxBytes must be a positive integer/);
  assert.throws(() => new ResponseCache({ name: "fits", maxEntries: 1.5, maxBytes: 10, ttlMs: 1 }), /maxEntries/);
});

test("/api/health reports each cache's entries and bytes against its caps", async () => {
  const agents = new ResponseCache<string>({ name: "agents", maxEntries: 64, maxBytes: 32 * 1024 * 1024, ttlMs: 60_000 });
  const unreport = reportResponseCache(agents);
  await agents.getOrCreate("v3|corp=", () => response(5_100_000, 310_000));
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await registerHealthRoutes(app, db);
  try {
    const health = (await app.inject("/api/health")).json() as {
      memory_caches: { entries: number; bytes: number; max_bytes: number; caches: Array<Record<string, unknown>> };
    };
    const reported = health.memory_caches.caches.find((entry) => entry.name === "agents");
    assert.deepEqual(reported, { name: "agents", entries: 1, bytes: 5_410_000, max_entries: 64, max_bytes: 33_554_432 });
    assert.equal(
      health.memory_caches.bytes,
      health.memory_caches.caches.reduce((sum, entry) => sum + (entry.bytes as number), 0)
    );
    assert.ok(health.memory_caches.max_bytes >= 33_554_432);

    unreport();
    assert.equal(responseCacheStats().some((entry) => entry.name === "agents"), false);
  } finally {
    await app.close();
    db.close();
  }
});
