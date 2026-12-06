import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import type { Db } from "../db.js";
import { inReadTransaction, offerSearchFtsSql, schemaObjectExists } from "../db.js";
import { loadConfig } from "../config.js";
import { bumpComputeGeneration, currentComputeGeneration, readKvString, writeKv } from "../lib/compute-generation.js";
import { recordComputeFailure, writeComputeStatus } from "../lib/compute-status.js";
import {
  canonicalPurgePrefixes,
  purgeCloudflareWithRetries,
  recordCloudflarePurge,
  type CloudflarePurgeResult
} from "../lib/cloudflare-purge.js";
import { errorMessage } from "../lib/parse.js";
import { clearResponseCaches } from "../lib/response-cache.js";
import { buildCanonicalResponses, readStoredResponseBodies, writeResponseRecords } from "../lib/response-materialize.js";
import { assertSdeImportCurrent } from "../lib/sde-import-record.js";
import { countFlags, suspicious } from "./flags.js";
import { rankHotTier, storeHotTierRanks, type MaterializedList } from "./hot-tier.js";
import { lineSignature, targetSignature, type OfferCalc } from "./offer-types.js";
import { offerProductNames } from "./offer-search.js";
import { stationNameLookup, summarizeOfferCalc, type StationNameLookup } from "./offer-calc.js";
import { listOfferCalcs } from "./offer-list.js";
import { getMarketSnapshot } from "./market-snapshot.js";

/*
 * The leaderboard recompute: price every offer, store the rows in calc, rebuild the offer search
 * index and the materialized responses, and publish them under a new compute generation.
 *
 * One function (runRecompute) does it for every caller. The app runs it on a worker thread with
 * its own connection (jobs/recompute-worker.ts), so the HTTP thread keeps serving; the CLI and
 * the tests run it in-process (recomputeAndPersist). It runs in three steps:
 *
 * 1. Read, in one read transaction: compute every row, hash it, and compare with the stored
 *    hashes (calc.content_hash), the stored search documents (kv offer_search_docs_hash) and the
 *    stored response bodies. Nothing is written.
 * 2. Write calc: only the rows whose hash changed, and delete the rows of offers that are gone,
 *    in transactions of at most writeBudgetMs with a pause between them, so another connection
 *    waiting for the write lock gets it within about one transaction. A changed search index is
 *    built the same way into offer_search_fts_next. Until step 3 commits, readers see some rows
 *    new and some old (each row whole), as they already do while a price fetch commits type by
 *    type; the materialized lists still show the previous generation's. A list the HTTP thread
 *    computes from calc meanwhile (an uncached list, CSV or /api/corp) can hold rows of both
 *    prices. It carries the old generation in its in-memory cache key and its ETag, so once step 3
 *    commits no request is answered from it; when the runner sees the published result it empties
 *    the in-memory response caches and purges the LP API prefix at Cloudflare
 *    (afterRecomputePublished). Such a list lives until the end of the run, or at the edge until
 *    that purge succeeds (/api/health shows cloudflare_purge_failed when it does not).
 * 3. Build the response bodies from the stored rows (one read transaction; the manufacturer
 *    preset, computed live, is priced from step 1's market snapshot), then publish in one short
 *    write transaction: swap in the new search index, write the bodies that changed, move the
 *    unchanged ones to the new generation, store the hot-tier ranks, bump the generation and
 *    record the success in kv compute_status.
 *
 * A run that changes no value writes no calc row and no body and still publishes a new
 * generation and a success record: it counts as a compute for /api/health, the scheduler and
 * the response caches. calc.computed_at is when a row's values last changed.
 *
 * A run stopped before step 3 (lost lock, shutdown, error) publishes nothing; the calc rows it
 * already wrote stay, each consistent and carrying its own hash, and the next run rewrites
 * whatever differs.
 */

let pendingCloudflarePurge: Promise<void> = Promise.resolve();

export function waitForPendingCloudflarePurge(): Promise<void> {
  return pendingCloudflarePurge;
}

/** How a run paces its writes and when it stops. */
export interface RecomputeControl {
  /** Called after every read, before the first write; throws to stop the run with nothing written. */
  beforeWrite(): void;
  /** Called once the bodies are built, before the publishing transaction; throws to stop the run. */
  beforePublish(): void;
  /**
   * Called before each write transaction (the publishing one included), every 1000 rows while
   * the rows are compared and after each materialized list; throws to stop the run.
   */
  checkContinue(): void;
  /** Called between two write transactions: give other connections the write lock. */
  pauseBetweenWrites(): void;
  /** A calc or search write transaction commits once it has run this long. */
  writeBudgetMs: number;
  /**
   * How long a write transaction may wait for the write lock in all. 0: one BEGIN IMMEDIATE,
   * which waits the connection's busy_timeout. Above 0, BEGIN IMMEDIATE is retried after each
   * busy_timeout until this much time has passed, with checkContinue between attempts, so a stop
   * reaches a run that waits behind another process's long write (the worker; see
   * recompute-worker.ts).
   */
  lockWaitMs: number;
}

/** No pauses and no limit: each write step is one transaction (tests, and runs nothing else writes during). */
export const unpacedRecomputeControl: RecomputeControl = {
  beforeWrite() {},
  beforePublish() {},
  checkContinue() {},
  pauseBetweenWrites() {},
  writeBudgetMs: Number.POSITIVE_INFINITY,
  lockWaitMs: 0
};

/** Write pacing the worker and the CLI use (measured on a production copy, 2026-12-04). */
export const pacedWriteBudgetMs = 40;
/**
 * The pause after each paced write transaction. SQLite's busy handler, which the HTTP thread's
 * connection waits in, retries after sleeps of up to 25 ms by the time it has waited 40 ms, and
 * up to 100 ms later on; a pause of at least the transaction's length let a waiting write in
 * every time in the measurements (wait at most the hold time plus 3 ms).
 */
export const pacedWritePauseMs = 80;

/** Sleep the calling thread (the worker, or the CLI process) without returning to its event loop. */
export function sleepThread(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Paced writes with a plain sleep between transactions (the CLI, which owns no event loop work). */
export const pacedRecomputeControl: RecomputeControl = {
  beforeWrite() {},
  beforePublish() {},
  checkContinue() {},
  pauseBetweenWrites() {
    sleepThread(pacedWritePauseMs);
  },
  writeBudgetMs: pacedWriteBudgetMs,
  lockWaitMs: 0
};

export interface RunRecomputeOptions {
  /** What started the run, for kv compute_status: the dirty reason, startup-warmup, api:refresh, cli. */
  trigger: string;
  control?: RecomputeControl;
  now?: () => Date;
}

export interface RecomputeResult {
  rows: number;
  /** calc rows inserted or updated because their values changed. */
  rowsWritten: number;
  rowsDeleted: number;
  searchRebuilt: boolean;
  responses: number;
  /** Response bodies written whole; the others only moved to the new generation. */
  responsesWritten: number;
  hotTierTypes: number;
  generation: number;
  writeTransactions: number;
  /** Longest write transaction, from BEGIN IMMEDIATE returning to COMMIT returning. */
  maxWriteTxMs: number;
  /** All write transactions together. */
  writeTxMs: number;
  /** The publishing transaction. */
  publishTxMs: number;
  /** Longest checkpoint (after a write transaction, outside it), and all of them together. */
  maxCheckpointMs: number;
  checkpointMs: number;
  /** Whether the run ended with every WAL frame in the database file. */
  walCheckpointed: boolean;
  calcMs: number;
  materializeMs: number;
  durationMs: number;
  startedAt: string;
}

const fullCatalogQuery = {
  n: 1_000_000,
  all: true,
  maxRiskTier: "NULLSEC",
  minVolume: 0,
  includeFW: true,
  includeSpecial: true,
  bpc: "all",
  hideSuspicious: false,
  hideVanity: false,
  hideNoSecurity: false,
  runs: 1,
  sortBy: "instant"
} as const;

/** The calc columns a run writes, in the order calcRowValues returns them; content_hash and computed_at last. */
const persistedColumns = [
  "offer_id",
  "corp_id",
  "offer_name",
  "product_signature",
  "required_signature",
  "primary_product_type_id",
  "risk_tier",
  "access_risk_tier",
  "lp_source_tier",
  "required_standing",
  "is_fw",
  "flags_json",
  "warn_flag_count",
  "strong_flag_count",
  "is_suspicious",
  "is_vanity",
  "has_manufactured_bpc",
  "contract_priced",
  "api_summary_json",
  "isk_per_lp_instant",
  "isk_per_lp_patient",
  "product_value_instant",
  "product_value_patient",
  "input_cost",
  "build_cost",
  "job_cost",
  "net_profit_instant",
  "net_profit_patient",
  "capital_required",
  "roi_instant",
  "roi_patient",
  "days_of_supply",
  "days_to_fill",
  "avg_daily_volume_28d",
  "cargo_m3",
  "sell_order_share",
  "content_hash",
  "computed_at"
] as const;

const upsertCalcSql = `
  INSERT INTO calc(${persistedColumns.join(", ")})
  VALUES (${persistedColumns.map(() => "?").join(", ")})
  ON CONFLICT(offer_id) DO UPDATE SET
    ${persistedColumns
      .filter((column) => column !== "offer_id")
      .map((column) => `${column}=excluded.${column}`)
      .join(",\n    ")}
`;

type CalcValue = string | number | null;

/** The values of `row`'s calc columns before content_hash and computed_at. */
function calcRowContent(row: OfferCalc, stationName: StationNameLookup): CalcValue[] {
  const { warn: warnFlagCount, strong: strongFlagCount } = countFlags(row.flags);
  return [
    row.offer_id,
    row.corp_id,
    row.offer_name,
    targetSignature(row.sales_targets).join("|"),
    lineSignature(row.input_lines).join("|"),
    row.sales_targets[0]?.type_id ?? null,
    row.risk_tier,
    row.access_risk_tier,
    row.lp_source_tier,
    row.required_standing,
    row.is_fw ? 1 : 0,
    JSON.stringify(row.flags),
    warnFlagCount,
    strongFlagCount,
    suspicious(row.flags) ? 1 : 0,
    row.is_vanity ? 1 : 0,
    row.sales_targets.some((target) => target.is_bpc) ? 1 : 0,
    row.contract_priced ? 1 : 0,
    JSON.stringify(summarizeOfferCalc(row, undefined, stationName)),
    row.isk_per_lp_instant,
    row.isk_per_lp_patient,
    row.product_value_instant,
    row.product_value_patient,
    row.input_cost,
    row.build_cost,
    row.job_cost,
    row.net_profit_instant,
    row.net_profit_patient,
    row.capital_required,
    row.roi_instant,
    row.roi_patient,
    row.days_of_supply,
    row.days_to_fill,
    row.avg_daily_volume_28d,
    row.cargo_m3,
    row.sell_order_share
  ];
}

/** Hash of a row's stored values, computed_at excluded: equal hashes mean the stored row needs no rewrite. */
export function rowContentHash(content: readonly CalcValue[]): string {
  return createHash("sha1").update(JSON.stringify(content)).digest("base64");
}

interface SearchDocument {
  offerId: number;
  offerName: string;
  corpName: string;
  productNames: string;
}

const searchDocsHashKey = "offer_search_docs_hash";
const nextSearchTable = "offer_search_fts_next";

function searchDocsHash(docs: readonly SearchDocument[]): string {
  const hash = createHash("sha1");
  for (const doc of docs) hash.update(JSON.stringify([doc.offerId, doc.offerName, doc.corpName, doc.productNames])).update("\n");
  return hash.digest("base64");
}

class WriteStats {
  transactions = 0;
  maxMs = 0;
  totalMs = 0;
  checkpoints = 0;
  maxCheckpointMs = 0;
  checkpointMs = 0;

  record(ms: number): void {
    this.transactions += 1;
    this.totalMs += ms;
    this.maxMs = Math.max(this.maxMs, ms);
  }

  recordCheckpoint(ms: number): void {
    this.checkpoints += 1;
    this.checkpointMs += ms;
    this.maxCheckpointMs = Math.max(this.maxCheckpointMs, ms);
  }
}

interface CheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}

/**
 * Copy the WAL frames no reader still needs back into the database file (PASSIVE: never waits,
 * never blocks a writer). The run checkpoints after each of its write transactions, outside them,
 * so the copying and its fsync happen on the run's connection instead of in the next commit of
 * whichever connection crosses wal_autocheckpoint, the HTTP thread's included. Returns whether
 * every frame is in the database file.
 */
function checkpoint(db: Db, stats: WriteStats): boolean {
  const started = performance.now();
  const [result] = db.pragma("wal_checkpoint(PASSIVE)") as CheckpointResult[];
  stats.recordCheckpoint(performance.now() - started);
  return result !== undefined && result.busy === 0 && result.checkpointed === result.log;
}

/** Checkpoints at the end of a run, while a reader keeps the last frames in use (pauses between them). */
const finalCheckpointAttempts = 10;

function isBusyError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "SQLITE_BUSY" || error.code === "SQLITE_BUSY_SNAPSHOT");
}

/** BEGIN IMMEDIATE, retried while another connection holds the write lock (control.lockWaitMs). */
function beginImmediate(db: Db, control: RecomputeControl): void {
  const deadline = performance.now() + control.lockWaitMs;
  for (;;) {
    try {
      db.exec("BEGIN IMMEDIATE");
      return;
    } catch (error) {
      if (!isBusyError(error) || performance.now() >= deadline) throw error;
      control.checkContinue();
    }
  }
}

/** Run `body` in a BEGIN IMMEDIATE transaction; return how long it held the write lock. */
function writeTransaction(db: Db, control: RecomputeControl, body: () => void): number {
  beginImmediate(db, control);
  const lockedAt = performance.now();
  try {
    body();
    db.exec("COMMIT");
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
  return performance.now() - lockedAt;
}

/**
 * Apply `write` to every item, in transactions that each stop taking items once they have run
 * control.writeBudgetMs, with control.pauseBetweenWrites between them. `first` runs at the start
 * of the first transaction.
 */
function pacedWrites<T>(db: Db, control: RecomputeControl, stats: WriteStats, items: readonly T[], write: (item: T) => void, first?: () => void): void {
  let index = 0;
  let pending = first;
  while (index < items.length || pending) {
    if (stats.transactions > 0) control.pauseBetweenWrites();
    control.checkContinue();
    const held = writeTransaction(db, control, () => {
      const started = performance.now();
      pending?.();
      pending = undefined;
      while (index < items.length) {
        write(items[index]!);
        index += 1;
        if (performance.now() - started >= control.writeBudgetMs) break;
      }
    });
    stats.record(held);
    checkpoint(db, stats);
  }
}

/**
 * Compute and publish the leaderboard (see the comment at the top of this file). Throws on any
 * failure, with nothing published; the caller records it (recordComputeFailure).
 */
export function runRecompute(db: Db, options: RunRecomputeOptions): RecomputeResult {
  const control = options.control ?? unpacedRecomputeControl;
  const now = options.now ?? (() => new Date());
  const startedAt = now();
  const started = performance.now();
  const stats = new WriteStats();

  // Step 1: read.
  const plan = inReadTransaction(db, () => {
    // Recipes come only from the SDE blueprint tables; an import written by an older importer
    // can leave them empty or stale, and persisting calc from that would drop manufacture rows
    // from the leaderboard without any error.
    assertSdeImportCurrent(db);
    const generation = currentComputeGeneration(db);
    // Step 3 prices the manufacturer preset from this same snapshot, so a fetcher committing
    // between the steps cannot mix two versions of the market data into one generation.
    const snapshot = getMarketSnapshot(db);
    const rows = listOfferCalcs(db, fullCatalogQuery, snapshot);
    const calcMs = performance.now() - started;

    const storedHashes = new Map(
      (db.prepare("SELECT offer_id, content_hash FROM calc").all() as Array<{ offer_id: number; content_hash: string | null }>).map((row) => [
        row.offer_id,
        row.content_hash
      ])
    );
    const changed: CalcValue[][] = [];
    const currentIds = new Set<number>();
    const stationName = stationNameLookup(db);
    for (const [index, row] of rows.entries()) {
      if (index % 1000 === 0) control.checkContinue();
      currentIds.add(row.offer_id);
      const content = calcRowContent(row, stationName);
      const hash = rowContentHash(content);
      if (storedHashes.get(row.offer_id) !== hash) changed.push([...content, hash, row.computed_at]);
    }
    const removed = [...storedHashes.keys()].filter((offerId) => !currentIds.has(offerId));

    const searchDocs = rows
      .map((row) => ({ offerId: row.offer_id, offerName: row.offer_name, corpName: row.corp_name, productNames: offerProductNames(row) }))
      .sort((a, b) => a.offerId - b.offerId);
    const searchHash = searchDocsHash(searchDocs);
    const searchChanged = readKvString(db, searchDocsHashKey) !== searchHash;
    const leftoverNextSearch = schemaObjectExists(db, "table", nextSearchTable);

    return {
      generation,
      snapshot,
      rows,
      calcMs,
      changed,
      removed,
      searchDocs: searchChanged ? searchDocs : [],
      searchHash,
      searchChanged,
      leftoverNextSearch,
      storedBodies: readStoredResponseBodies(db)
    };
  });

  control.beforeWrite();

  // Step 2: calc rows, then the replacement search index.
  const upsert = db.prepare(upsertCalcSql);
  const remove = db.prepare("DELETE FROM calc WHERE offer_id=?");
  pacedWrites(db, control, stats, plan.changed, (values) => upsert.run(values));
  pacedWrites(db, control, stats, plan.removed, (offerId) => remove.run(offerId));

  if (plan.searchChanged || plan.leftoverNextSearch) {
    let insertSearch: Database.Statement | null = null;
    pacedWrites(
      db,
      control,
      stats,
      plan.searchDocs,
      (doc) => {
        insertSearch ??= db.prepare(`INSERT INTO ${nextSearchTable}(rowid, offer_name, corp_name, product_names) VALUES (?, ?, ?, ?)`);
        insertSearch.run(doc.offerId, doc.offerName, doc.corpName, doc.productNames);
      },
      () => {
        // A run stopped while it built the index leaves offer_search_fts_next behind; start over.
        db.exec(`DROP TABLE IF EXISTS ${nextSearchTable}`);
        if (plan.searchChanged) db.exec(offerSearchFtsSql(nextSearchTable));
      }
    );
  }

  // Step 3: build the bodies from the rows just stored, then publish.
  const generation = plan.generation + 1;
  const materializeStarted = performance.now();
  const built = inReadTransaction(db, () => {
    const lists: MaterializedList[] = [];
    const responses = buildCanonicalResponses(
      db,
      generation,
      (sortBy, n, offerIds) => {
        lists.push({ sortBy, n, offerIds });
        // Between two lists (about 100 ms each on a production copy), so a stop is seen promptly.
        control.checkContinue();
      },
      plan.snapshot
    );
    // The hot price tier follows the default leaderboard: rank it from the lists just built.
    return { responses, hotTypes: rankHotTier(db, plan.rows, lists) };
  });
  const materializeMs = performance.now() - materializeStarted;

  control.beforePublish();
  control.checkContinue();
  let responsesWritten = 0;
  const publishTxMs = writeTransaction(db, control, () => {
    const publishStarted = performance.now();
    const current = currentComputeGeneration(db);
    if (current !== plan.generation) {
      // Every recompute holds the compute lock, so this means one ran without it.
      throw new Error(`recompute: generation moved from ${plan.generation} to ${current} while this run computed; its result is discarded`);
    }
    if (plan.searchChanged) {
      db.exec("DROP TABLE offer_search_fts");
      db.exec(`ALTER TABLE ${nextSearchTable} RENAME TO offer_search_fts`);
      writeKv(db, searchDocsHashKey, plan.searchHash);
    }
    responsesWritten = writeResponseRecords(db, built.responses.records, plan.storedBodies);
    storeHotTierRanks(db, built.hotTypes);
    const published = bumpComputeGeneration(db);
    if (published !== generation) throw new Error(`recompute: published generation ${published}, built for ${generation}`);
    writeComputeStatus(db, {
      last_attempt_at: startedAt.toISOString(),
      last_trigger: options.trigger,
      last_success_at: now().toISOString(),
      last_error_at: null,
      last_error: null,
      duration_ms: Math.round(performance.now() - started),
      rows: plan.rows.length,
      rows_written: plan.changed.length,
      max_write_tx_ms: Math.round(Math.max(stats.maxMs, performance.now() - publishStarted))
    });
  });
  stats.record(publishTxMs);
  // Leave every frame in the database file, so the HTTP thread's next commit has nothing of this
  // run's to copy. A reader still inside the last frames (a snapshot build) delays it; give up
  // after a few pauses and leave the rest to the next checkpoint.
  let walCheckpointed = checkpoint(db, stats);
  for (let attempt = 1; !walCheckpointed && attempt < finalCheckpointAttempts; attempt += 1) {
    control.pauseBetweenWrites();
    walCheckpointed = checkpoint(db, stats);
  }

  return {
    rows: plan.rows.length,
    rowsWritten: plan.changed.length,
    rowsDeleted: plan.removed.length,
    searchRebuilt: plan.searchChanged,
    responses: built.responses.records.length,
    responsesWritten,
    hotTierTypes: built.hotTypes.length,
    generation,
    writeTransactions: stats.transactions,
    maxWriteTxMs: Math.round(stats.maxMs * 10) / 10,
    writeTxMs: Math.round(stats.totalMs),
    publishTxMs: Math.round(publishTxMs * 10) / 10,
    maxCheckpointMs: Math.round(stats.maxCheckpointMs * 10) / 10,
    checkpointMs: Math.round(stats.checkpointMs),
    walCheckpointed,
    calcMs: Math.round(plan.calcMs),
    materializeMs: Math.round(materializeMs),
    durationMs: Math.round(performance.now() - started),
    startedAt: startedAt.toISOString()
  };
}

/** The `recompute` log line of a finished run. */
export function recomputeLogLine(result: RecomputeResult, details: Record<string, unknown> = {}): string {
  return JSON.stringify({
    component: "recompute",
    rows: result.rows,
    rows_written: result.rowsWritten,
    rows_deleted: result.rowsDeleted,
    search_rebuilt: result.searchRebuilt,
    responses_written: result.responsesWritten,
    hot_tier_types: result.hotTierTypes,
    generation: result.generation,
    calc_ms: result.calcMs,
    materialize_ms: result.materializeMs,
    write_transactions: result.writeTransactions,
    max_write_tx_ms: result.maxWriteTxMs,
    publish_tx_ms: result.publishTxMs,
    max_checkpoint_ms: result.maxCheckpointMs,
    checkpoint_ms: result.checkpointMs,
    wal_checkpointed: result.walCheckpointed,
    duration_ms: result.durationMs,
    ...details
  });
}

/**
 * The Cloudflare purge after a published run. A purge whose URLs cannot be built (APP_URL unset)
 * is recorded as a failed purge, like a Cloudflare error: /api/health lists
 * cloudflare_purge_failed, and the published leaderboard stays published.
 */
async function purgeAfterRecompute(): Promise<CloudflarePurgeResult> {
  let prefixes: string[];
  try {
    prefixes = canonicalPurgePrefixes(loadConfig().appUrl);
  } catch (error) {
    return { status: "error", error: errorMessage(error) };
  }
  return purgeCloudflareWithRetries({ prefixes });
}

/**
 * What follows a published run on the thread that serves requests: drop the in-memory response
 * caches (their keys hold the old generation, so this frees memory; nothing would serve them)
 * and purge the canonical URLs from Cloudflare. waitForPendingCloudflarePurge covers the purge.
 */
export function afterRecomputePublished(db: Db): void {
  clearResponseCaches();
  const newPurge = purgeAfterRecompute()
    .then((result) => {
      recordCloudflarePurge(db, result);
    })
    .catch((error) => console.warn("cloudflare purge record failed", error));
  // Chain rather than replace so waitForPendingCloudflarePurge() covers all in-flight purges,
  // not just the latest. A rejected earlier purge is already swallowed by the .catch above, so
  // it cannot poison the chain.
  pendingCloudflarePurge = pendingCloudflarePurge.then(() => newPurge);
}

/**
 * Recompute in-process on `db` (the CLI and the tests; the app uses RecomputeRunner, which runs
 * the same runRecompute on a worker thread). Records a failure in kv compute_status and rethrows
 * it. Returns the number of calc rows.
 */
export function recomputeAndPersist(db: Db, options: Partial<RunRecomputeOptions> = {}): number {
  const attemptAt = new Date().toISOString();
  const trigger = options.trigger ?? "in-process";
  let result: RecomputeResult;
  try {
    result = runRecompute(db, { ...options, trigger });
  } catch (error) {
    try {
      recordComputeFailure(db, attemptAt, trigger, error);
    } catch (recordError) {
      // The recompute's own error is the one to report; this one is logged beside it.
      console.error("could not record the recompute failure in kv compute_status", recordError);
    }
    throw error;
  }
  console.log(recomputeLogLine(result));
  afterRecomputePublished(db);
  return result.rows;
}
