import type { Db } from "../db.js";
import { recordFetcherFailureBestEffort, recordFetcherSuccess } from "../db.js";
import { bumpSnapshotDataVersion } from "./compute-generation.js";
import { cleanupExpiredEsiCache } from "./esi.js";

/** Handed to a fetcher's work function so it can report what it skipped. */
export interface FetcherRun {
  /**
   * Note that part of the run was skipped and the previous rows were kept. If the run then
   * succeeds, the notes land in fetcher_status.last_warning_msg (and /api/health reports a
   * fetcher_partial issue) instead of the run reading as clean.
   */
  warn(message: string): void;
}

/**
 * Standard try/cleanup/record shell shared by ESI fetchers.
 *
 * Runs `work`, then on success calls cleanupExpiredEsiCache + recordFetcherSuccess (with any
 * warnings the work reported through `run.warn`). On failure calls
 * recordFetcherFailureBestEffort and re-throws.
 *
 * Every ESI fetcher writes a snapshot-mirrored table, so bump the snapshot version
 * on success — synchronously, after work() has committed — so the in-process market
 * snapshot is invalidated regardless of caller (scheduler, startup warmup, or CLI).
 * Without this, warmup's hot-price fetch and any write CLI would leave the live /lp
 * path serving a stale snapshot until the next markComputeDirty.
 */
export async function runFetcher<T>(db: Db, name: string, work: (run: FetcherRun) => Promise<T>): Promise<T> {
  const warnings: string[] = [];
  const run: FetcherRun = {
    warn(message) {
      warnings.push(message);
      console.warn(JSON.stringify({ component: "fetcher", fetcher: name, event: "partial_run", message }));
    }
  };
  try {
    const result = await work(run);
    cleanupExpiredEsiCache(db);
    recordFetcherSuccess(db, name, warnings.length > 0 ? warnings.join("; ") : null);
    bumpSnapshotDataVersion(db);
    return result;
  } catch (error) {
    recordFetcherFailureBestEffort(db, name, error);
    throw error;
  }
}

/**
 * Share of a per-item run (market types, LP stores, history types) allowed to come back as an
 * empty ESI body before the whole run is recorded as failed. Each skipped item keeps its
 * previous rows, which are as old as that item's last clean fetch: an item that ESI keeps
 * answering with an empty body stays stale for as long as that lasts, and fetcher_partial stays
 * raised in /api/health for the whole time. A few such items are ESI noise and the run still
 * counts as a success with a warning. Above 5% the gaps are no longer noise: ESI is serving
 * empty bodies for a whole class of requests, so the run is recorded as failed. That shows as
 * fetcher_failed in /api/health and makes the hourly catch-up retry the daily LP and history
 * fetchers. The items that did fetch are already committed either way, but a failed run does
 * not bump the snapshot version or mark compute dirty, so those rows reach calc only after the
 * next successful run.
 */
export const maxEmptyBodyShare = 0.05;

/**
 * Settle the items a per-item run skipped because ESI returned an empty body. Records a warning
 * when the share is at or under maxEmptyBodyShare and throws (failing the run) above it.
 * `what` names the items in the message, e.g. "market order types".
 */
export function settleEmptyBodySkips(run: FetcherRun, what: string, attempted: number, skippedIds: number[]): void {
  if (skippedIds.length === 0) return;
  const shown = skippedIds.slice(0, 20).join(", ");
  const more = skippedIds.length > 20 ? ` and ${skippedIds.length - 20} more` : "";
  const message =
    `${skippedIds.length} of ${attempted} ${what} got an empty ESI body and kept their previous rows ` +
    `(ids ${shown}${more})`;
  if (attempted <= 0 || skippedIds.length / attempted > maxEmptyBodyShare) {
    throw new Error(`${message}; more than ${maxEmptyBodyShare * 100}% skipped, so the run failed`);
  }
  run.warn(message);
}
