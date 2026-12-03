import type { Db } from "../db.js";
import { killmailRetentionDays, oldestRetainedKillmailDay } from "../fetchers/killmails.js";
import { sleep } from "../lib/timers.js";

/**
 * Daily deletion of killmails older than the 90-day retention window (killmailRetentionDays).
 *
 * The cutoff is oldestRetainedKillmailDay, the same day the killmail fetcher uses for its window
 * and for pruning killmail_days, so the fetcher never re-reads a day this job deleted. A killmail
 * belongs to the archive day of its killmail_time, which is ISO-8601 UTC
 * ("2026-05-25T00:01:07Z"), so `killmail_time < '2026-09-04'` selects exactly the days before
 * 2026-09-04.
 *
 * Each batch deletes up to `batchSize` killmails, their killmail_items rows, and every fit whose
 * last killmail was among them, in one transaction; the job then sleeps `pauseMs` so HTTP
 * requests run between batches. On a copy of the production database on 2026-12-03 the first run
 * deleted 321,406 killmails, 2.17 million item rows and 99,512 fits in 322 batches of 1,000, in
 * about 15 s; the largest batch took about 50 ms. After that a run deletes about one day of kills
 * (about 3,100).
 *
 * A run that deleted killmails changes the trending fits; the scheduler then refreshes their
 * stored result (startScheduler fitsTrendingInputsChanged). It no longer bumps
 * snapshot_data_version: killmails are not part of the market snapshot, and the bump made the
 * next request rebuild that snapshot (2.5 s) for nothing.
 */

export const killmailRetentionBatchSize = 1000;
const defaultPauseMs = 10;

export interface KillmailRetentionOptions {
  /** Clock for the cutoff; tests pin it. */
  nowMs?: number;
  batchSize?: number;
  /** Pause between batches, so the event loop serves requests while a large backlog is deleted. */
  pauseMs?: number;
  /** Stops after the current batch (scheduler shutdown). The next run carries on. */
  signal?: AbortSignal;
}

export interface KillmailRetentionResult {
  retention_days: number;
  /** Killmails before this UTC day were deleted. */
  cutoff_day: string;
  killmails_deleted: number;
  items_deleted: number;
  fits_deleted: number;
  batches: number;
  max_batch_ms: number;
  /** Time spent inside batches (the event loop is blocked only during these). */
  busy_ms: number;
  duration_ms: number;
  /** False when the run was stopped before every old killmail was deleted. */
  complete: boolean;
}

export async function pruneOldKillmails(db: Db, options: KillmailRetentionOptions = {}): Promise<KillmailRetentionResult> {
  const started = Date.now();
  const batchSize = options.batchSize ?? killmailRetentionBatchSize;
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error(`killmail retention batch size must be a positive integer, got ${batchSize}`);
  const pauseMs = options.pauseMs ?? defaultPauseMs;
  const cutoffDay = oldestRetainedKillmailDay(options.nowMs ?? Date.now());

  const pick = db.prepare("SELECT killmail_id, fit_hash FROM killmails WHERE killmail_time < ? ORDER BY killmail_time LIMIT ?");
  const deleteItems = db.prepare("DELETE FROM killmail_items WHERE killmail_id = ?");
  const deleteKillmail = db.prepare("DELETE FROM killmails WHERE killmail_id = ?");
  // A fit is dropped with its last killmail: nothing can rank it any more, and fits would
  // otherwise grow by about 1,000 rows a day for ever. Its loss_count stays a lifetime tally
  // for as long as the fit keeps appearing inside the window.
  const deleteOrphanFit = db.prepare(
    "DELETE FROM fits WHERE fit_hash = ? AND NOT EXISTS (SELECT 1 FROM killmails WHERE fit_hash = ?)"
  );

  const result: KillmailRetentionResult = {
    retention_days: killmailRetentionDays,
    cutoff_day: cutoffDay,
    killmails_deleted: 0,
    items_deleted: 0,
    fits_deleted: 0,
    batches: 0,
    max_batch_ms: 0,
    busy_ms: 0,
    duration_ms: 0,
    complete: false
  };

  const deleteBatch = db.transaction((rows: Array<{ killmail_id: number; fit_hash: string | null }>) => {
    const fitHashes = new Set<string>();
    for (const row of rows) {
      result.items_deleted += deleteItems.run(row.killmail_id).changes;
      result.killmails_deleted += deleteKillmail.run(row.killmail_id).changes;
      if (row.fit_hash !== null) fitHashes.add(row.fit_hash);
    }
    for (const fitHash of fitHashes) result.fits_deleted += deleteOrphanFit.run(fitHash, fitHash).changes;
  });

  while (!options.signal?.aborted) {
    const batchStarted = performance.now();
    const rows = pick.all(cutoffDay, batchSize) as Array<{ killmail_id: number; fit_hash: string | null }>;
    if (rows.length === 0) {
      result.complete = true;
      break;
    }
    deleteBatch(rows);
    const batchMs = performance.now() - batchStarted;
    result.batches += 1;
    result.busy_ms += batchMs;
    result.max_batch_ms = Math.max(result.max_batch_ms, batchMs);
    await sleep(pauseMs);
  }

  result.busy_ms = Math.round(result.busy_ms);
  result.max_batch_ms = Math.round(result.max_batch_ms);
  result.duration_ms = Date.now() - started;
  return result;
}
