import Database from "better-sqlite3";
import type { Db } from "../db.js";
import { snapshotDataVersion } from "../lib/compute-generation.js";
import type { ContractPriceRow } from "./contract-prices.js";
import type { OrderLevel } from "./depth.js";
import { buildRecipe } from "./manufacture.js";
import type { BlueprintRecipe, MaterialLine } from "./manufacture.js";
import type { OfferBase, HistoryRow, PriceRow } from "./offer-calc.js";
import type { OfferItem } from "./offer-types.js";

// Process-wide in-memory mirror of every table the per-offer calc hot loop reads,
// so a non-cacheEligible /lp query runs pure-JS with zero SQL in the loop. Bulk
// loaded with a handful of statements; single-threaded runtime means no locking.

export interface SnapshotTypeRow {
  type_id: number;
  name: string;
  group_id: number | null;
  group_name: string | null;
  category_id: number | null;
  category_name: string | null;
  packaged_volume: number | null;
  volume: number | null;
}

export interface MarketSnapshot {
  /** Validity token — a change forces a rebuild (see snapshotToken). */
  token: string;
  prices: Map<number, PriceRow>;
  /** Raw order-book levels (pre-fallback) keyed `${type_id}:${side}`. */
  books: Map<string, OrderLevel[]>;
  history: Map<number, HistoryRow>;
  adjustedPrice: Map<number, number | null>;
  contractPrice: Map<number, ContractPriceRow>;
  recipe: Map<number, BlueprintRecipe>;
  types: Map<number, SnapshotTypeRow>;
  offerBase: Map<number, OfferBase>;
  offerProducts: Map<number, OfferItem[]>;
  offerRequiredItems: Map<number, OfferItem[]>;
}

// Per-connection so distinct DBs (tests) never collide on an identical token;
// prod runs a single connection, so this is the intended process-wide singleton.
const snapshots = new WeakMap<Db, MarketSnapshot>();

// The snapshot mirrors market/offer/type data, which at runtime changes only via
// ingest jobs — every one of which bumps snapshotDataVersion (markComputeDirty). So
// this single monotonic counter is the exact staleness signal: it does NOT move on
// recompute, dirty-marker clears, Cloudflare purge records, or esi_cache/fetcher_status
// writes, so a snapshot stays valid across a recompute instead of being rebuilt on the
// next unrelated write. The invariant this relies on: any write to a snapshot-mirrored
// table goes through markComputeDirty or bumpSnapshotDataVersion (runFetcher, importSde).
function snapshotToken(db: Db): string {
  return String(snapshotDataVersion(db));
}

/** Whether `db`'s snapshot matches its current data version (getMarketSnapshot would not rebuild). */
export function marketSnapshotIsFresh(db: Db): boolean {
  return snapshots.get(db)?.token === snapshotToken(db);
}

/**
 * The snapshot of `db`, built synchronously when its data version moved. On the HTTP thread a
 * build takes about 1 s on a production copy (2026-12-03); the routes take theirs from
 * ensureMarketSnapshot instead, which builds it in slices on a second connection.
 */
export function getMarketSnapshot(db: Db): MarketSnapshot {
  const token = snapshotToken(db);
  const existing = snapshots.get(db);
  if (existing && existing.token === token) return existing;
  const built = runToEnd(buildSnapshotSteps(db, token));
  snapshots.set(db, built);
  return built;
}

/** Rows read between two pauses of buildSnapshotSteps. */
const rowsPerStep = 1000;

/** Run a step generator to its end without pausing. */
function runToEnd<T>(steps: Generator<void, T, void>): T {
  for (;;) {
    const next = steps.next();
    if (next.done) return next.value;
  }
}

/**
 * Fill `map` from `rows`, pausing every rowsPerStep rows and after the last one. `add` stores one
 * row. The open statement iterator stays open across a pause, so a sliced build must run on a
 * connection nothing else uses meanwhile (MarketSnapshotWarmer's own read-only connection).
 */
function* eachRow<R>(rows: IterableIterator<unknown>, add: (row: R) => void): Generator<void, void, void> {
  let count = 0;
  for (const row of rows) {
    add(row as R);
    count += 1;
    if (count % rowsPerStep === 0) yield;
  }
  yield;
}

function* loadRecipes(db: Db): Generator<void, Map<number, BlueprintRecipe>, void> {
  const recipes = new Map<number, BlueprintRecipe>();

  const materialsByBlueprint = new Map<number, MaterialLine[]>();
  yield* eachRow<{ blueprint_type_id: number; type_id: number; quantity: number }>(
    db
      .prepare(
        "SELECT blueprint_type_id, material_type_id AS type_id, quantity FROM blueprint_materials ORDER BY blueprint_type_id, material_type_id"
      )
      .iterate(),
    (row) => {
      let list = materialsByBlueprint.get(row.blueprint_type_id);
      if (!list) materialsByBlueprint.set(row.blueprint_type_id, (list = []));
      list.push({ type_id: row.type_id, quantity: row.quantity });
    }
  );

  // Mirrors getBlueprintRecipe: the SDE blueprint tables are the only recipe source, and
  // ORDER BY + first-seen keeps its ORDER BY product_type_id LIMIT 1 semantics.
  yield* eachRow<{ blueprint_type_id: number; product_type_id: number; runs: number }>(
    db
      .prepare(
        "SELECT blueprint_type_id, product_type_id, quantity AS runs FROM blueprint_products ORDER BY blueprint_type_id, product_type_id"
      )
      .iterate(),
    (row) => {
      if (recipes.has(row.blueprint_type_id)) return;
      recipes.set(
        row.blueprint_type_id,
        buildRecipe(row.blueprint_type_id, row.product_type_id, row.runs, materialsByBlueprint.get(row.blueprint_type_id) ?? [])
      );
    }
  );

  return recipes;
}

type BookRow = {
  type_id: number;
  side: string;
  price: number;
  qty: number;
  order_id: number | null;
  location_id: number | null;
  system_id: number | null;
  is_jita44: number | null;
};

function* loadBooks(db: Db): Generator<void, Map<string, OrderLevel[]>, void> {
  const books = new Map<string, OrderLevel[]>();
  yield* eachRow<BookRow>(
    db
      .prepare(
        "SELECT type_id, side, price, qty, order_id, location_id, system_id, is_jita44 FROM prices_book ORDER BY type_id, side, rank"
      )
      .iterate(),
    (row) => {
      const key = `${row.type_id}:${row.side}`;
      let list = books.get(key);
      if (!list) books.set(key, (list = []));
      list.push({
        price: row.price,
        qty: row.qty,
        order_id: row.order_id,
        location_id: row.location_id,
        system_id: row.system_id,
        is_jita44: row.is_jita44
      });
    }
  );
  return books;
}

function* loadOfferItems(db: Db, table: "offer_products" | "offer_required_items"): Generator<void, Map<number, OfferItem[]>, void> {
  const byOffer = new Map<number, OfferItem[]>();
  yield* eachRow<OfferItem & { offer_id: number }>(
    db
      .prepare(
        `
      SELECT
        oi.offer_id,
        oi.type_id,
        COALESCE(t.name, 'Type ' || oi.type_id) AS type_name,
        oi.quantity,
        t.group_id,
        t.group_name,
        t.category_id,
        t.category_name,
        t.packaged_volume
      FROM ${table} oi
      LEFT JOIN types t ON t.type_id=oi.type_id
      ORDER BY oi.offer_id, oi.type_id
    `
      )
      .iterate(),
    (row) => {
      let list = byOffer.get(row.offer_id);
      if (!list) byOffer.set(row.offer_id, (list = []));
      list.push({
        type_id: row.type_id,
        type_name: row.type_name,
        quantity: row.quantity,
        group_id: row.group_id,
        group_name: row.group_name,
        category_id: row.category_id,
        category_name: row.category_name,
        packaged_volume: row.packaged_volume
      });
    }
  );
  return byOffer;
}

/**
 * Build the snapshot of `db`'s data as of `token`, pausing (yield) every rowsPerStep rows.
 * getMarketSnapshot runs it to the end at once; MarketSnapshotWarmer runs it in time slices.
 */
function* buildSnapshotSteps(db: Db, token: string): Generator<void, MarketSnapshot, void> {
  const startedAt = Date.now();

  const prices = new Map<number, PriceRow>();
  yield* eachRow<PriceRow>(db.prepare("SELECT * FROM prices").iterate(), (row) => prices.set(row.type_id, row));

  const history = new Map<number, HistoryRow>();
  yield* eachRow<HistoryRow>(db.prepare("SELECT * FROM history").iterate(), (row) => history.set(row.type_id, row));

  const adjustedPrice = new Map<number, number | null>();
  yield* eachRow<{ type_id: number; adjusted_price: number | null }>(
    db.prepare("SELECT type_id, adjusted_price FROM adjusted_prices").iterate(),
    (row) => adjustedPrice.set(row.type_id, row.adjusted_price ?? null)
  );

  const contractPrice = new Map<number, ContractPriceRow>();
  yield* eachRow<ContractPriceRow & { type_id: number }>(
    db.prepare("SELECT type_id, is_bpc, ask_min, ask_median, ask_count, updated_at FROM contract_prices").iterate(),
    (row) =>
      contractPrice.set(row.type_id, {
        is_bpc: row.is_bpc,
        ask_min: row.ask_min,
        ask_median: row.ask_median,
        ask_count: row.ask_count,
        updated_at: row.updated_at
      })
  );

  const types = new Map<number, SnapshotTypeRow>();
  yield* eachRow<SnapshotTypeRow>(
    db.prepare("SELECT type_id, name, group_id, group_name, category_id, category_name, packaged_volume, volume FROM types").iterate(),
    (row) => types.set(row.type_id, row)
  );

  const offerBase = new Map<number, OfferBase>();
  yield* eachRow<OfferBase>(
    db
      .prepare(
        `
      SELECT
        o.offer_id,
        o.corp_id,
        c.name AS corp_name,
        o.lp_cost,
        o.isk_cost,
        o.fetched_at,
        c.risk_tier,
        COALESCE(NULLIF(c.access_risk_tier, ''), c.risk_tier) AS access_risk_tier,
        c.hq_station_name,
        c.hq_system_name,
        c.hq_security_status,
        c.lp_source_tier,
        c.has_level5_agent,
        om.required_standing,
        COALESCE(om.is_fw, 0) AS is_fw
      FROM offers o
      JOIN corporations c ON c.corp_id=o.corp_id
      LEFT JOIN offer_meta om ON om.offer_id=o.offer_id
      WHERE c.has_earnable_lp_source=1
    `
      )
      .iterate(),
    (row) => offerBase.set(row.offer_id, row)
  );

  const books = yield* loadBooks(db);
  const recipe = yield* loadRecipes(db);
  const offerProducts = yield* loadOfferItems(db, "offer_products");
  const offerRequiredItems = yield* loadOfferItems(db, "offer_required_items");

  const snapshot: MarketSnapshot = {
    token,
    prices,
    books,
    history,
    adjustedPrice,
    contractPrice,
    recipe,
    types,
    offerBase,
    offerProducts,
    offerRequiredItems
  };

  console.log(
    JSON.stringify({
      component: "snapshot",
      build_ms: Date.now() - startedAt,
      prices: prices.size,
      books: books.size,
      history: history.size,
      adjusted_prices: adjustedPrice.size,
      contract_prices: contractPrice.size,
      recipes: recipe.size,
      types: types.size,
      offers: offerBase.size,
      offer_products: offerProducts.size,
      offer_required_items: offerRequiredItems.size
    })
  );

  return snapshot;
}

/** The pino methods the warmer logs with (Fastify's app.log in production). */
export interface MarketSnapshotWarmerLogger {
  info(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface MarketSnapshotWarmerOptions {
  /** The HTTP thread's connection: the snapshot is installed for it. */
  db: Db;
  /** The database file; the warmer reads it through its own read-only connection. */
  dbPath: string;
  logger: MarketSnapshotWarmerLogger;
  /** Longest the build runs before it lets the event loop turn. Default 15 ms. */
  sliceMs?: number;
  /** Opens the warmer's read-only connection to `dbPath`; tests wrap it to make a read fail. */
  openReader?: (dbPath: string) => Db;
}

function openReadOnly(dbPath: string): Db {
  const reader = new Database(dbPath, { readonly: true, fileMustExist: true });
  reader.pragma("busy_timeout = 5000");
  return reader;
}

/** Builds after which a warm gives up when the data version keeps moving under it. */
const maxWarmAttempts = 5;

/**
 * Keeps the HTTP thread's market snapshot current without blocking that thread for the whole
 * build. A build reads every mirrored table through its own read-only connection inside one read
 * transaction (one consistent version of the data) and hands the event loop back every sliceMs,
 * then installs the result for `db` (getMarketSnapshot returns it while the data version is
 * unchanged). The recompute runs on a worker thread with its own connection, so it no longer
 * warms this snapshot as a side effect; the runner calls refreshInBackground before the worker
 * publishes, the scheduler after each fetcher run that changes leaderboard data, and the routes
 * await it before a live computation.
 *
 * Memory: while a build runs, the previous snapshot stays in use, so two snapshots exist for
 * the build's duration (one held 87 MB of heap on a production copy, 2026-12-04; a build took
 * 0.9-1.2 s in slices of about 15 ms). The read-only connection keeps SQLite's default 2 MB
 * page cache.
 */
export class MarketSnapshotWarmer {
  private readonly db: Db;
  private readonly dbPath: string;
  private readonly logger: MarketSnapshotWarmerLogger;
  private readonly sliceMs: number;
  private readonly openConnection: (dbPath: string) => Db;
  private reader: Db | null = null;
  private inFlight: Promise<void> | null = null;
  private closed = false;

  constructor(options: MarketSnapshotWarmerOptions) {
    this.db = options.db;
    this.dbPath = options.dbPath;
    this.logger = options.logger;
    this.sliceMs = options.sliceMs ?? 15;
    this.openConnection = options.openReader ?? openReadOnly;
  }

  /**
   * Resolves once `db`'s snapshot matches its current data version: at once when it already
   * does, otherwise after a sliced build (callers arriving meanwhile share it), or after the
   * fifth build in a row that a fetcher's commit made stale (logged; the last build stays
   * installed). Rejects when the build fails (the database could not be read).
   */
  ensureFresh(): Promise<void> {
    if (this.closed || marketSnapshotIsFresh(this.db)) return Promise.resolve();
    this.inFlight ??= this.warm().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** ensureFresh that never rejects: a failure is logged under `err`. Resolves when the build ends. */
  refreshInBackground(trigger: string): Promise<void> {
    return this.ensureFresh().catch((error: unknown) => {
      this.logger.error({ err: error, trigger }, "market snapshot build failed; the next live computation retries it");
    });
  }

  /** Stop: a running build ends at its next slice and installs nothing. Closes the read connection. */
  close(): void {
    this.closed = true;
    if (!this.inFlight) this.closeReader();
  }

  private openReader(): Db {
    this.reader ??= this.openConnection(this.dbPath);
    return this.reader;
  }

  private closeReader(): void {
    this.reader?.close();
    this.reader = null;
  }

  private async warm(): Promise<void> {
    try {
      for (let attempt = 1; attempt <= maxWarmAttempts; attempt += 1) {
        const started = performance.now();
        const built = await this.buildSliced();
        if (built === null) return;
        snapshots.set(this.db, built.snapshot);
        if (marketSnapshotIsFresh(this.db)) {
          this.logger.info(
            { duration_ms: Math.round(performance.now() - started), longest_slice_ms: built.longestSliceMs, slices: built.slices, token: built.snapshot.token },
            "market snapshot built off the request path"
          );
          return;
        }
        // The data version moved while the build read (a fetcher committed): build again.
      }
      // Not thrown: the waiting requests price from the last build (ensureMarketSnapshot), one
      // consistent version of the data, a few seconds old; the next request starts another build.
      this.logger.error(
        { err: new Error(`the data version moved during each of ${maxWarmAttempts} builds`) },
        "market snapshot build gave up; live computations price from the last build until one finishes unchanged"
      );
    } finally {
      if (this.closed) this.closeReader();
    }
  }

  /**
   * One build in one read transaction on the reader. Everything after BEGIN runs inside the try:
   * a read that throws (SQLITE_BUSY, an I/O error) must not leave the reader inside a
   * transaction, or every later build would fail on BEGIN and every uncached list, CSV, offer
   * detail and /api/corp request would answer 500 until a restart.
   */
  private async buildSliced(): Promise<{ snapshot: MarketSnapshot; longestSliceMs: number; slices: number } | null> {
    const reader = this.openReader();
    reader.exec("BEGIN");
    let steps: Generator<void, MarketSnapshot, void> | null = null;
    let failed = true;
    let longestSliceMs = 0;
    let slices = 1;
    try {
      steps = buildSnapshotSteps(reader, snapshotToken(reader));
      let sliceStarted = performance.now();
      for (;;) {
        const next = steps.next();
        if (next.done) {
          longestSliceMs = Math.max(longestSliceMs, performance.now() - sliceStarted);
          failed = false;
          return { snapshot: next.value, longestSliceMs: Math.round(longestSliceMs), slices };
        }
        const elapsed = performance.now() - sliceStarted;
        if (elapsed < this.sliceMs) continue;
        longestSliceMs = Math.max(longestSliceMs, elapsed);
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (this.closed) {
          failed = false;
          return null;
        }
        slices += 1;
        sliceStarted = performance.now();
      }
    } finally {
      try {
        // Closes the open statement iterator of an abandoned build before the transaction ends.
        steps?.return(undefined as never);
      } finally {
        if (reader.inTransaction) reader.exec(failed ? "ROLLBACK" : "COMMIT");
      }
    }
  }
}

const warmers = new WeakMap<Db, MarketSnapshotWarmer>();

/** Use `warmer` for `db` in ensureMarketSnapshot (index.ts registers the HTTP thread's). */
export function registerMarketSnapshotWarmer(db: Db, warmer: MarketSnapshotWarmer): void {
  warmers.set(db, warmer);
}

/** Each request that waited for a build resumes after the previous one (see ensureMarketSnapshot). */
let resumeTurn: Promise<void> = Promise.resolve();

/**
 * The market snapshot a computation on the HTTP thread prices from (the live list, CSV, offer
 * detail and corporation routes pass it to listOfferCalcs or createOfferCalcMemo). With a
 * registered warmer a stale snapshot is first rebuilt in slices, and the computation then uses
 * the build it waited for even when a fetcher has committed again since: checking again there
 * would build the snapshot synchronously, blocking the thread for about a second. Such a request
 * prices from data one build old; the next request's wait catches up. Without a warmer (CLI,
 * tests) this is getMarketSnapshot, built synchronously when stale as it always was.
 *
 * Every request that arrived during a build resumes when it ends, and each then runs its own
 * computation (an uncached list takes about 100 ms on a production copy). Resumed together they
 * would run back to back without the event loop turning, so each waiter resumes in its own turn.
 */
export async function ensureMarketSnapshot(db: Db): Promise<MarketSnapshot> {
  const warmer = warmers.get(db);
  if (!warmer) return getMarketSnapshot(db);
  if (!marketSnapshotIsFresh(db)) {
    await warmer.ensureFresh();
    const turn = resumeTurn.then(() => new Promise<void>((resolve) => setImmediate(resolve)));
    resumeTurn = turn;
    await turn;
  }
  // None only when no build ever finished (the warmer was closed at shutdown before its first).
  return snapshots.get(db) ?? getMarketSnapshot(db);
}
