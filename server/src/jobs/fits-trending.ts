import type { Db } from "../db.js";
import { nowIso } from "../db.js";
import { trendingWindowKeys, type TrendingWindowKey, type TrendingWindowResult } from "../calc/trending-fits.js";
import { readKvString, writeKv } from "../lib/compute-generation.js";
import { errorMessage } from "../lib/parse.js";
import { startFitsTrendingWorker, type FitsTrendingWorkerRun } from "./fits-trending-worker.js";

/**
 * The stored /api/fits/trending results (table fits_trending) and the refresh that rewrites them.
 *
 * Every window is computed off the request path, on a worker thread, after the data it reads
 * changes: a killmail, contract or cold price run, a killmail retention run that deleted rows,
 * and at startup when a window has no stored result. The route serves the stored result and its
 * computed_at. A failed refresh is logged, recorded in kv fits_trending_status (reported by
 * /api/health) and leaves the previous result in place.
 */

/** Bump when the stored body's shape changes: rows of another version are recomputed, never served. */
export const fitsTrendingPayloadVersion = 1;
const statusKey = "fits_trending_status";

export interface StoredTrendingWindow {
  window_key: TrendingWindowKey;
  computed_at: string;
  body: string;
}

/** When the stored result of `window` was computed, or null when there is none. Reads no body. */
export function readTrendingComputedAt(db: Db, window: TrendingWindowKey): string | null {
  const row = db
    .prepare("SELECT computed_at FROM fits_trending WHERE window_key=? AND payload_version=?")
    .get(window, fitsTrendingPayloadVersion) as { computed_at: string } | undefined;
  return row?.computed_at ?? null;
}

export function readTrendingWindow(db: Db, window: TrendingWindowKey): StoredTrendingWindow | null {
  const row = db
    .prepare("SELECT window_key, computed_at, body FROM fits_trending WHERE window_key=? AND payload_version=?")
    .get(window, fitsTrendingPayloadVersion) as StoredTrendingWindow | undefined;
  return row ?? null;
}

/** computed_at of every window with a current stored result, by window. Reads no body. */
export function readTrendingStamps(db: Db): Map<TrendingWindowKey, string> {
  const rows = db
    .prepare("SELECT window_key, computed_at FROM fits_trending WHERE payload_version=?")
    .all(fitsTrendingPayloadVersion) as Array<{ window_key: string; computed_at: string }>;
  const stamps = new Map<TrendingWindowKey, string>();
  for (const row of rows) {
    if ((trendingWindowKeys as readonly string[]).includes(row.window_key)) stamps.set(row.window_key as TrendingWindowKey, row.computed_at);
  }
  return stamps;
}

export function missingTrendingWindows(db: Db): TrendingWindowKey[] {
  const stamps = readTrendingStamps(db);
  return trendingWindowKeys.filter((key) => !stamps.has(key));
}

/** Replace every window's stored result in one transaction. Throws unless `windows` is exactly the window set. */
export function storeTrendingWindows(db: Db, windows: readonly TrendingWindowResult[], computedAt: string): void {
  const keys = windows.map((window) => window.key).sort();
  const expected = [...trendingWindowKeys].sort();
  if (keys.length !== expected.length || keys.some((key, index) => key !== expected[index])) {
    throw new Error(`trending fits result has windows [${keys.join(", ")}], expected [${expected.join(", ")}]`);
  }
  const upsert = db.prepare(`
    INSERT INTO fits_trending(window_key, payload_version, computed_at, body) VALUES (?, ?, ?, ?)
    ON CONFLICT(window_key) DO UPDATE SET
      payload_version=excluded.payload_version, computed_at=excluded.computed_at, body=excluded.body
  `);
  db.transaction(() => {
    for (const window of windows) upsert.run(window.key, fitsTrendingPayloadVersion, computedAt, window.body);
    // Windows no longer served (an older window set) would otherwise stay on disk for ever.
    db.prepare(`DELETE FROM fits_trending WHERE window_key NOT IN (${expected.map(() => "?").join(", ")})`).run(...expected);
  })();
}

export interface FitsTrendingStatus {
  last_attempt_at: string;
  /** What started the last attempt: startup, a fetcher name, or killmail-retention. */
  last_trigger: string;
  last_success_at: string | null;
  /** Set when the last attempt failed; null after a success. */
  last_error_at: string | null;
  last_error: string | null;
  /** Worker time of the last successful computation. */
  compute_ms: number | null;
  /** HTTP-thread time spent writing the last successful result. */
  store_ms: number | null;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

/** The last recorded refresh, or null before the first. Throws on a malformed record. */
export function readFitsTrendingStatus(db: Db): FitsTrendingStatus | null {
  const raw = readKvString(db, statusKey);
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as Partial<Record<keyof FitsTrendingStatus, unknown>>;
  if (
    typeof parsed.last_attempt_at !== "string" ||
    typeof parsed.last_trigger !== "string" ||
    !isNullableString(parsed.last_success_at) ||
    !isNullableString(parsed.last_error_at) ||
    !isNullableString(parsed.last_error) ||
    !isNullableNumber(parsed.compute_ms) ||
    !isNullableNumber(parsed.store_ms)
  ) {
    throw new Error(`kv ${statusKey} is not a trending fits status record: ${raw.slice(0, 200)}`);
  }
  return parsed as FitsTrendingStatus;
}

function writeFitsTrendingStatus(db: Db, status: FitsTrendingStatus): void {
  writeKv(db, statusKey, JSON.stringify(status));
}

/** The pino methods the refresher logs with (Fastify's app.log in production). */
export interface FitsTrendingLogger {
  info(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface FitsTrendingRefresherOptions {
  db: Db;
  /** The database file the worker opens read-only. */
  dbPath: string;
  logger: FitsTrendingLogger;
  /** Starts one computation; tests replace the worker. */
  start?: (dbPath: string) => FitsTrendingWorkerRun;
  /** Clock for the stored computed_at and the status record; tests pin it. */
  now?: () => string;
}

export class FitsTrendingRefresher {
  private readonly db: Db;
  private readonly dbPath: string;
  private readonly logger: FitsTrendingLogger;
  private readonly start: (dbPath: string) => FitsTrendingWorkerRun;
  private readonly now: () => string;
  /** The refresh running or last finished; the next one starts after it. */
  private chain: Promise<void> = Promise.resolve();
  /** A refresh that has not started yet: later requests join it, since it will read their data. */
  private queued: Promise<void> | null = null;
  private current: FitsTrendingWorkerRun | null = null;
  private closed = false;

  constructor(options: FitsTrendingRefresherOptions) {
    this.db = options.db;
    this.dbPath = options.dbPath;
    this.logger = options.logger;
    this.start = options.start ?? startFitsTrendingWorker;
    this.now = options.now ?? nowIso;
  }

  /**
   * Recompute every window after the data they read changed. At most one computation runs and
   * one waits: a request while one runs queues one more, which every later request joins. The
   * promise settles once a computation started after this call has finished; it never rejects,
   * because a failure is logged and recorded in kv fits_trending_status instead.
   */
  refresh(trigger: string): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.queued) return this.queued;
    const next = this.chain.then(() => {
      this.queued = null;
      return this.runOnce(trigger);
    });
    this.queued = next;
    this.chain = next;
    return next;
  }

  /** Refresh at startup when a window has no stored result (first deploy, payload version change). */
  async refreshIfMissing(): Promise<void> {
    const missing = missingTrendingWindows(this.db);
    if (missing.length === 0) return;
    this.logger.info({ missing }, "trending fits windows missing; computing them");
    await this.refresh("startup");
  }

  /** Stop a running computation and store nothing more. Call before closing the database. */
  async close(): Promise<void> {
    this.closed = true;
    const running = this.current;
    if (running) await running.terminate();
    await this.chain;
  }

  private async runOnce(trigger: string): Promise<void> {
    if (this.closed) return;
    const attemptAt = this.now();
    try {
      const run = this.start(this.dbPath);
      this.current = run;
      let result;
      try {
        result = await run.result;
      } finally {
        this.current = null;
      }
      if (this.closed) return;
      // The windows and the success record commit together: when either write fails, both roll
      // back, so the status never reports a failure while the new result is served, nor a
      // success for a result that was not stored.
      const storeMs = this.db.transaction(() => {
        const storeStarted = performance.now();
        // computed_at is when the computation started: its read transaction saw the data as of then.
        storeTrendingWindows(this.db, result.windows, attemptAt);
        const ms = Math.round(performance.now() - storeStarted);
        writeFitsTrendingStatus(this.db, {
          last_attempt_at: attemptAt,
          last_trigger: trigger,
          last_success_at: this.now(),
          last_error_at: null,
          last_error: null,
          compute_ms: result.compute_ms,
          store_ms: ms
        });
        return ms;
      })();
      this.logger.info({ trigger, compute_ms: result.compute_ms, store_ms: storeMs }, "trending fits stored");
    } catch (error) {
      // Terminated by close(): shutting down, not a failure.
      if (this.closed) return;
      this.logger.error({ err: error, trigger }, "trending fits refresh failed; the previous result stays served");
      try {
        const previous = readFitsTrendingStatus(this.db);
        writeFitsTrendingStatus(this.db, {
          last_attempt_at: attemptAt,
          last_trigger: trigger,
          last_success_at: previous?.last_success_at ?? null,
          last_error_at: this.now(),
          last_error: errorMessage(error).slice(0, 1000),
          compute_ms: previous?.compute_ms ?? null,
          store_ms: previous?.store_ms ?? null
        });
      } catch (recordError) {
        this.logger.error({ err: recordError }, "could not record the trending fits failure in kv fits_trending_status");
      }
    }
  }
}
