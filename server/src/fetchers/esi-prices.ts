import { setImmediate as nextTurn } from "node:timers/promises";
import type { Db } from "../db.js";
import { nowIso } from "../db.js";
import { esiFetchConcurrency } from "../config.js";
import { hotTierTypeBudget } from "../calc/hot-tier.js";
import { createEsiClient, EsiEmptyBodyError, isEsiClientError, type EsiClient, type EsiClientStats } from "../lib/esi.js";
import { runFetcher, settleEmptyBodySkips, type FetcherRun } from "../lib/fetcher.js";
import { mapWithConcurrency } from "../lib/concurrency.js";
import { errorMessage } from "../lib/parse.js";
import { prepareCached } from "../lib/prepare-cache.js";
import { recordPriceDay, utcDayOf } from "../lib/price-days.js";
import { chunk, sqlPlaceholders } from "../lib/sql.js";

const jita44 = 60003760;
const jitaSystemId = 30000142;

interface EsiOrder {
  is_buy_order?: boolean;
  location_id: number;
  order_id: number;
  price: number;
  range?: string;
  system_id: number;
  type_id: number;
  volume_remain: number;
}

// Instant-sale valuation cashes a product out into Jita buy orders, so only buy orders a seller
// standing at Jita 4-4 can actually fill may count. We fetch The Forge (region 10000002) only, so a
// region-range order always reaches Jita 4-4; station-/solarsystem-range orders reach it only when
// co-located with Jita 4-4 / the Jita system. Numeric jump ranges ("1".."40") can't be verified
// without a system jump-distance map, so they're kept (best-effort). Accepting every order
// regardless of range let a remote station-range order inflate the instant-sale price above the
// real Jita buy. (ESI per-order min_volume is not enforced here — that needs the sale quantity,
// known only at walk time — so an order demanding a larger minimum fill than the sold quantity can
// still be counted.)
function buyReachesJita44(order: EsiOrder): boolean {
  switch (order.range) {
    case "station":
      return order.location_id === jita44;
    case "solarsystem":
      return order.system_id === jitaSystemId;
    default:
      // "region" reaches the whole (Jita-containing) region; numeric ranges kept best-effort.
      return true;
  }
}

type Tier = "hot" | "cold";
type FetchStrategy = "per-type" | "region-bulk";

type FetchOrderPagesResult =
  | { status: "ok"; orders: EsiOrder[]; pages: number }
  /**
   * The type's order book is unknown: a page came back as a 204 / empty-bodied 200, or a page
   * before the last X-Pages page was empty or gone (404), which means the book changed while it
   * was being read. Keeping only the pages already read would store a truncated book.
   */
  | { status: "empty-body"; pages: number };

interface FetchPricesResult {
  /** Types whose prices were written this run. */
  count: number;
  dbMs: number;
  pagesTotal: number;
  strategy: FetchStrategy;
  /** Types that got an empty ESI body and kept their previous prices. */
  skippedTypeIds: number[];
}

function filterKnownTypeIds(db: Db, typeIds: number[]): number[] {
  const known = new Set<number>();
  for (const batch of chunk(typeIds, 900)) {
    const placeholders = sqlPlaceholders(batch.length);
    const rows = db.prepare(`SELECT type_id FROM types WHERE type_id IN (${placeholders})`).all(...batch) as Array<{
      type_id: number;
    }>;
    for (const row of rows) {
      known.add(row.type_id);
    }
  }
  return typeIds.filter((typeId) => known.has(typeId));
}

function collectTypeIds(db: Db, tier: Tier): number[] {
  if (tier === "hot") {
    const hot = db
      .prepare("SELECT type_id FROM prices WHERE rank_hot IS NOT NULL ORDER BY rank_hot, type_id LIMIT ?")
      .all(hotTierTypeBudget) as { type_id: number }[];
    // Before the first compute nothing is ranked. Falling back to the whole offer universe here
    // (as this once did) sent ~7,000 per-type requests every 15 minutes.
    if (hot.length === 0) {
      throw new Error("no hot-tier types are ranked yet (prices.rank_hot is empty); run compute first");
    }
    return hot.map((row) => row.type_id);
  }

  const rows = db.prepare("SELECT DISTINCT type_id FROM offer_market_types ORDER BY type_id").all() as Array<{
    type_id: number;
  }>;
  return filterKnownTypeIds(
    db,
    rows.map((row) => row.type_id)
  );
}

/**
 * Rows of `fits` read per slice by fitMarketTypeIds. On a production copy (2026-12-04) the longest
 * block of the sliced read was 28 ms with 100,165 fits and 22 ms with the 199,633 stored before
 * killmail retention; one read of all of them blocked the HTTP thread for 274 to 341 ms and 556 ms.
 */
export const fitsReadSliceRows = 5000;

/** How many malformed module lists fitMarketTypeIds names in its log line. */
const malformedFitExamples = 5;

export interface FitMarketTypeIdsOptions {
  /** Rows per slice (fitsReadSliceRows); tests use small slices. */
  sliceRows?: number;
}

/**
 * Hull + fitted-module type_ids referenced by the killmail `fits` dictionary. The cold
 * region-bulk fetch already downloads the entire Jita order book, so adding these to the
 * kept-type universe gives the trending-fits page live sell prices at no extra ESI cost —
 * it just widens which buckets are persisted. Deliberately NOT folded into
 * `collectTypeIds`/`referencedTypeIds`, because those also drive the per-type history
 * fetcher (`esi-history`); fit modules want spot prices, not a history-call explosion.
 *
 * Reads the table in rowid order, `sliceRows` rows at a time, and yields to the event loop between
 * slices, so the HTTP thread is never blocked for the whole table. The slices are separate reads:
 * a fit stored or deleted while it runs (killmails, retention) may or may not be counted, which
 * only moves one hourly run's universe by that fit's types. A module list that is not a JSON array
 * of {type_id: integer} entries is counted and logged once per run with up to 5 fit_hash values;
 * its hull and any readable entries still count, and the price run goes on.
 */
export async function fitMarketTypeIds(db: Db, options: FitMarketTypeIdsOptions = {}): Promise<number[]> {
  const sliceRows = options.sliceRows ?? fitsReadSliceRows;
  const readSlice = db
    .prepare("SELECT rowid, fit_hash, ship_type_id, module_list_json FROM fits WHERE rowid > ? ORDER BY rowid LIMIT ?")
    .raw(true);
  const ids = new Set<number>();
  let malformed = 0;
  const examples: string[] = [];
  let lastRowid = 0;
  for (;;) {
    const rows = readSlice.all(lastRowid, sliceRows) as Array<[number, string, number, string]>;
    for (const [, fitHash, shipTypeId, moduleListJson] of rows) {
      if (Number.isInteger(shipTypeId)) ids.add(shipTypeId);
      if (!addModuleTypeIds(moduleListJson, ids)) {
        malformed += 1;
        if (examples.length < malformedFitExamples) examples.push(fitHash);
      }
    }
    if (rows.length < sliceRows) break;
    lastRowid = rows[rows.length - 1]![0];
    await nextTurn();
  }
  if (malformed > 0) {
    console.warn(
      JSON.stringify({
        component: "esi-prices",
        event: "fits_module_list_malformed",
        count: malformed,
        fit_hashes: examples,
        message: `${malformed} fits rows have a module_list_json that is not an array of {type_id: integer}; their readable types are still priced`
      })
    );
  }
  return filterKnownTypeIds(db, [...ids]);
}

/** Adds the type_ids of one fit's module list to `ids`; false when the list is malformed. */
function addModuleTypeIds(moduleListJson: string, ids: Set<number>): boolean {
  let modules: unknown;
  try {
    modules = JSON.parse(moduleListJson);
  } catch {
    return false;
  }
  if (!Array.isArray(modules)) return false;
  let wellFormed = true;
  for (const module of modules) {
    const typeId = (module as { type_id?: unknown } | null)?.type_id;
    if (typeof typeId === "number" && Number.isInteger(typeId)) ids.add(typeId);
    else wellFormed = false;
  }
  return wellFormed;
}

function mergeUniqueTypeIds(base: number[], extra: number[]): number[] {
  return [...new Set([...base, ...extra])];
}

function logIncompleteBook(typeId: number, page: number, totalPages: number, reason: string): void {
  console.warn(
    JSON.stringify({
      component: "fetch_prices",
      event: "incomplete_order_book",
      type_id: typeId,
      page,
      x_pages: totalPages,
      reason
    })
  );
}

async function fetchAllOrderPages(esi: EsiClient, typeId: number): Promise<FetchOrderPagesResult> {
  const orders: EsiOrder[] = [];
  let page = 1;
  let totalPages: number | null = null;
  let pages = 0;

  while (true) {
    const url = `/latest/markets/10000002/orders/?datasource=tranquility&order_type=all&type_id=${typeId}&page=${page}`;
    let rows: EsiOrder[] | null;
    let xPages: number | null;
    try {
      ({ data: rows, xPages } = await esi.getJsonWithMeta<EsiOrder[] | null>(url));
    } catch (error) {
      pages += 1;
      // Page 1 said there were more pages. A 404 for one of them means the book was re-paged
      // (ESI's cache turned over) while it was being read.
      if (page > 1 && totalPages !== null && isEsiClientError(error, 404)) {
        logIncompleteBook(typeId, page, totalPages, "page_404");
        return { status: "empty-body", pages };
      }
      throw error;
    }
    pages += 1;
    // A type with no orders comes back as `[]`. A null body (204 / empty 200) is a failed
    // fetch, never "no orders": writing it would null out the type's prices. The whole type
    // is abandoned, including pages already read, so a partial book is never persisted.
    if (rows === null) return { status: "empty-body", pages };
    if (xPages !== null) totalPages = xPages;
    if (totalPages !== null) {
      // X-Pages known: read exactly that many pages. An empty page before the last means the
      // book changed under the read; stopping there would store the pages read so far as the
      // whole book.
      if (rows.length === 0 && page < totalPages) {
        logIncompleteBook(typeId, page, totalPages, "empty_page_before_last");
        return { status: "empty-body", pages };
      }
      orders.push(...rows);
      if (page >= totalPages) break;
    } else {
      // No X-Pages header: a short page is the last one.
      orders.push(...rows);
      if (rows.length < 1000) break;
    }
    page += 1;
  }
  return { status: "ok", orders, pages };
}

function writeOrdersForType(db: Db, typeId: number, orders: EsiOrder[], updatedAt: string): void {
  const sell = orders
    .filter((order) => !order.is_buy_order)
    .sort((a, b) => a.price - b.price || b.volume_remain - a.volume_remain);
  const buy = orders
    .filter((order) => order.is_buy_order && buyReachesJita44(order))
    .sort((a, b) => b.price - a.price || b.volume_remain - a.volume_remain);
  const sellQty = sell.reduce((sum, order) => sum + order.volume_remain, 0);
  const sellTopQtyShare = sellQty > 0 ? sell[0]!.volume_remain / sellQty : null;
  const sellMin = sell[0]?.price ?? null;
  const buyMax = buy[0]?.price ?? null;
  const sellMinAtJita44 = sell[0]?.location_id === jita44 ? 1 : 0;

  // Cached on the connection: compiling these three statements for each of 6,632 types took about
  // a fifth of the cold run's write time on a production copy (2026-12-04).
  prepareCached(db, `
    INSERT INTO prices(
      type_id, sell_min, buy_max, sell_order_count, buy_order_count,
      sell_top_qty_share, sell_min_at_jita_44, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(type_id) DO UPDATE SET
      sell_min=excluded.sell_min,
      buy_max=excluded.buy_max,
      sell_order_count=excluded.sell_order_count,
      buy_order_count=excluded.buy_order_count,
      sell_top_qty_share=excluded.sell_top_qty_share,
      sell_min_at_jita_44=excluded.sell_min_at_jita_44,
      updated_at=excluded.updated_at
  `).run(typeId, sellMin, buyMax, sell.length, buy.length, sellTopQtyShare, sellMinAtJita44, updatedAt);
  // One sample of the day's buy and sell price, for the sell-order share the history fetcher
  // measures (lib/price-days.ts). In the caller's transaction, like the prices row.
  recordPriceDay(db, typeId, utcDayOf(updatedAt), sellMin, buyMax);

  prepareCached(db, "DELETE FROM prices_book WHERE type_id=?").run(typeId);
  const insertBook = prepareCached(db, `
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  sell
    .slice(0, 50)
    .forEach((order, ix) =>
      insertBook.run(
        typeId,
        "sell",
        ix,
        order.order_id,
        order.price,
        order.volume_remain,
        order.location_id,
        order.system_id,
        order.location_id === jita44 ? 1 : 0
      )
    );
  buy
    .slice(0, 50)
    .forEach((order, ix) =>
      insertBook.run(
        typeId,
        "buy",
        ix,
        order.order_id,
        order.price,
        order.volume_remain,
        order.location_id,
        order.system_id,
        order.location_id === jita44 ? 1 : 0
      )
    );
}

/**
 * Types written per transaction by the cold run's region-bulk write (fetchPricesRegionBulk), which
 * yields to the event loop before each batch. On a production copy (2026-12-04: 6,632 types, a
 * 416-page book) a batch took 10 to 27 ms, and up to 139 ms when its commit ran a WAL checkpoint
 * (about 1,000 pages, which take about 70 ms on their own on the production disk). Written back
 * to back, the 67 batches blocked the HTTP thread for 0.79 to 1.07 s.
 */
export const regionBulkWriteBatchTypes = 100;

export interface FetchPricesOptions {
  /** Types per write transaction of the cold region-bulk run (regionBulkWriteBatchTypes); tests change it. */
  writeBatchTypes?: number;
}

function persistOrdersBatch(db: Db, run: FetcherRun, entries: Array<{ typeId: number; orders: EsiOrder[] }>): void {
  const updatedAt = nowIso();
  const tx = db.transaction(() => {
    for (const entry of entries) writeOrdersForType(db, entry.typeId, entry.orders, updatedAt);
  });
  tx();
  run.committed();
}

async function fetchPricesPerType(db: Db, esi: EsiClient, run: FetcherRun, typeIds: number[]): Promise<FetchPricesResult> {
  let dbMs = 0;
  const skippedTypeIds: number[] = [];
  const results = await mapWithConcurrency(typeIds, esiFetchConcurrency(), async (typeId) => {
    const fetched = await fetchAllOrderPages(esi, typeId);
    if (fetched.status === "empty-body") {
      // Keep this type's existing prices and carry on; fetchPrices settles the count.
      skippedTypeIds.push(typeId);
      return { pages: fetched.pages };
    }
    const dbStart = Date.now();
    persistOrdersBatch(db, run, [{ typeId, orders: fetched.orders }]);
    dbMs += Date.now() - dbStart;
    return { pages: fetched.pages };
  });

  skippedTypeIds.sort((a, b) => a - b);
  return {
    count: typeIds.length - skippedTypeIds.length,
    dbMs,
    pagesTotal: results.reduce((sum, result) => sum + result.pages, 0),
    strategy: "per-type",
    skippedTypeIds
  };
}

function bucketKnownOrders(ordersByType: Map<number, EsiOrder[]>, knownTypeIds: Set<number>, rows: EsiOrder[]): void {
  for (const order of rows) {
    if (!knownTypeIds.has(order.type_id)) continue;
    let bucket = ordersByType.get(order.type_id);
    if (!bucket) {
      bucket = [];
      ordersByType.set(order.type_id, bucket);
    }
    bucket.push(order);
  }
}

/** One page of The Forge's whole order book (no type_id). db.ts bulkOrderPageCacheKeyPrefix matches these URLs. */
export function regionBulkOrdersPath(page: number): string {
  return `/latest/markets/10000002/orders/?datasource=tranquility&order_type=all&page=${page}`;
}

/**
 * Bulk pages are read once an hour and expire within 5 minutes, so a stored body would never be
 * read again: only their Expires is kept ("expires-only"), which still stops a second read
 * before ESI refreshes the book. Per-type pages (fetchAllOrderPages) keep the default cache.
 */
async function fetchRegionBulkPage(esi: EsiClient, page: number): Promise<{ rows: EsiOrder[]; xPages: number | null }> {
  const url = regionBulkOrdersPath(page);
  const { data: rows, xPages } = await esi.getJsonWithMeta<EsiOrder[] | null>(url, { store: "expires-only" });
  // A null page would silently drop every order on it, so the bulk read fails instead.
  if (rows === null) throw new EsiEmptyBodyError(url);
  return { rows, xPages };
}

/**
 * An empty page before the last X-Pages page means the book was re-paged while it was being
 * read. Every type whose orders were on that page would be written with no orders and lose its
 * prices, so the bulk read fails instead, like the per-type pager (fetchAllOrderPages).
 */
function assertBulkPageNotEmpty(rows: EsiOrder[], page: number, totalPages: number): void {
  if (rows.length > 0 || page >= totalPages) return;
  throw new Error(
    `region bulk market orders page ${page} of ${totalPages} came back empty; the order book changed during the read`
  );
}

/**
 * Read the whole Forge order book page by page and write every known type from it. Nothing is
 * written until every page has been read, so a failure at any page leaves all stored prices as
 * they were.
 *
 * The write is `writeBatchTypes` types per transaction, with a turn of the event loop before each
 * batch, so requests and timers run between batches instead of waiting for the whole write. Each
 * type's prices row and book rows are written in one transaction, so a reader never sees a type
 * half written; between batches some types carry this run's prices and the rest the previous
 * run's, for as long as the write lasts (about a second). Nothing marks compute dirty or moves the
 * snapshot data version until the whole write is done: runFetcher does that once after the work,
 * the scheduler marks compute dirty once after runFetcher, and a failed run that committed batches
 * marks it once in runFetcher. A batch that throws ends the run: the batches before it stay
 * committed, the rest keep their previous prices, and the next run writes every type again.
 *
 * A live list an HTTP handler computes between batches, from a market snapshot rebuilt in that
 * second, mixes the two runs' prices and stays in the list response cache until the recompute
 * that follows the run publishes a new generation, like any list computed just before a data
 * change.
 */
async function fetchPricesRegionBulk(
  db: Db,
  esi: EsiClient,
  run: FetcherRun,
  typeIds: number[],
  writeBatchTypes: number
): Promise<FetchPricesResult> {
  const knownTypeIds = new Set(typeIds);
  const ordersByType = new Map<number, EsiOrder[]>();
  let pagesTotal = 0;
  let dbMs = 0;

  const first = await fetchRegionBulkPage(esi, 1);
  pagesTotal += 1;
  if (!first.xPages) throw new Error("region bulk market orders response missing x-pages");
  const totalPages = first.xPages;
  assertBulkPageNotEmpty(first.rows, 1, totalPages);
  bucketKnownOrders(ordersByType, knownTypeIds, first.rows);

  const remainingPages = Array.from({ length: Math.max(0, totalPages - 1) }, (_, index) => index + 2);
  const pageResults = await mapWithConcurrency(remainingPages, esiFetchConcurrency(), async (page) => {
    const result = await fetchRegionBulkPage(esi, page);
    assertBulkPageNotEmpty(result.rows, page, totalPages);
    return result;
  });
  for (const result of pageResults) {
    pagesTotal += 1;
    bucketKnownOrders(ordersByType, knownTypeIds, result.rows);
  }

  const entries = typeIds.map((typeId) => ({ typeId, orders: ordersByType.get(typeId) ?? [] }));
  for (let index = 0; index < entries.length; index += writeBatchTypes) {
    await nextTurn();
    const dbStart = Date.now();
    persistOrdersBatch(db, run, entries.slice(index, index + writeBatchTypes));
    dbMs += Date.now() - dbStart;
  }

  return { count: typeIds.length, dbMs, pagesTotal, strategy: "region-bulk", skippedTypeIds: [] };
}

function logFetchPrices(tier: Tier, result: FetchPricesResult, stats: EsiClientStats, startedAt: number): void {
  console.log(
    JSON.stringify({
      component: "fetch_prices",
      tier,
      strategy: result.strategy,
      types_total: result.count,
      types_skipped: result.skippedTypeIds.length,
      pages_total: result.pagesTotal,
      duration_ms: Date.now() - startedAt,
      db_ms: result.dbMs,
      net_ms: stats.network_ms,
      backoff_ms: stats.backoff_ms,
      expires_wait_ms: stats.expires_wait_ms,
      cache_hits: stats.cache_hits,
      network_requests: stats.network_requests,
      retry_count: stats.retry_count,
      transport_retries: stats.transport_retries
    })
  );
}

function logBulkFailure(tier: Tier, typeCount: number, stats: EsiClientStats, startedAt: number, error: unknown): void {
  console.error(
    JSON.stringify({
      component: "fetch_prices",
      tier,
      strategy: "region-bulk",
      event: "bulk_failed",
      kept_previous_prices_for: typeCount,
      duration_ms: Date.now() - startedAt,
      network_requests: stats.network_requests,
      retry_count: stats.retry_count,
      transport_retries: stats.transport_retries,
      error: errorMessage(error)
    })
  );
}

/**
 * Reprice market types from ESI.
 *
 * Cold (no limit) reads the whole Forge order book in ~350 bulk pages. If any page fails after
 * the client's own retries, the run fails and every type keeps its previous prices: there is no
 * per-type fallback. That fallback asked ESI for each of ~7,000 types one by one exactly when
 * ESI was already failing, ran into 429s, and rarely finished. The hot tier keeps the types
 * behind the default leaderboard fresh every 15 minutes regardless, and the next hourly cold
 * slot (or the catch-up) retries the bulk read.
 *
 * Hot reads the ranked hot set (prices.rank_hot, at most hotTierTypeBudget types) one type at
 * a time. Cold with a limit (CLI) also reads per type.
 */
export async function fetchPrices(db: Db, tier: Tier = "cold", limit?: number, options: FetchPricesOptions = {}): Promise<number> {
  const name = tier === "hot" ? "esi-prices-hot" : "esi-prices-cold";
  const writeBatchTypes = options.writeBatchTypes ?? regionBulkWriteBatchTypes;
  if (!Number.isInteger(writeBatchTypes) || writeBatchTypes < 1) {
    throw new Error(`writeBatchTypes must be a positive integer, got ${writeBatchTypes}`);
  }
  return runFetcher(db, name, { feedsCalc: true }, async (run) => {
    const startedAt = Date.now();
    // Cold runs price the full offer universe plus the killmail fit hulls/modules so the
    // trending-fits valuation reads live Jita sell orders; hot stays the lean offer-hot list.
    const baseTypeIds = collectTypeIds(db, tier);
    const universe = tier === "cold" ? mergeUniqueTypeIds(baseTypeIds, await fitMarketTypeIds(db)) : baseTypeIds;
    const typeIds = universe.slice(0, limit ?? Number.POSITIVE_INFINITY);
    const bulk = tier === "cold" && limit === undefined;
    if (typeIds.length === 0) {
      logFetchPrices(
        tier,
        { count: 0, dbMs: 0, pagesTotal: 0, strategy: bulk ? "region-bulk" : "per-type", skippedTypeIds: [] },
        {
          cache_hits: 0,
          network_requests: 0,
          network_ms: 0,
          backoff_ms: 0,
          retry_count: 0,
          transport_retries: 0,
          expires_wait_ms: 0
        },
        startedAt
      );
      return 0;
    }

    const esi = createEsiClient(db);
    let result: FetchPricesResult;
    if (bulk) {
      try {
        result = await fetchPricesRegionBulk(db, esi, run, typeIds, writeBatchTypes);
      } catch (error) {
        logBulkFailure(tier, typeIds.length, esi.getStats(), startedAt, error);
        throw error;
      }
    } else {
      result = await fetchPricesPerType(db, esi, run, typeIds);
    }
    // Note: runFetcher calls cleanupExpiredEsiCache after this work function returns,
    // so cleanupDbMs is not measured separately here.
    logFetchPrices(tier, result, esi.getStats(), startedAt);
    settleEmptyBodySkips(run, "market order types", typeIds.length, result.skippedTypeIds);
    return result.count;
  });
}

export function referencedTypeIds(db: Db): number[] {
  return collectTypeIds(db, "cold");
}
