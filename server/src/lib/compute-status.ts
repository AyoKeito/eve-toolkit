import type { Db } from "../db.js";
import { readKvString, writeKv } from "./compute-generation.js";
import { errorMessage } from "./parse.js";

/**
 * The record of the leaderboard recompute (calc/offer-persist.ts), in kv compute_status: when
 * the last one was attempted and finished, and what the last failure was. /api/health reports
 * it (last_full_compute and the compute block) and raises compute_failed while the latest
 * attempt failed.
 *
 * A successful run writes it in the same transaction that publishes its result (the new compute
 * generation), so a recorded success always means the result is served. A failed run records
 * the failure afterwards from whichever thread ran it, keeping the last success.
 */

const statusKey = "compute_status";

export interface ComputeStatus {
  last_attempt_at: string;
  /** What started the last attempt: the dirty reason, startup-warmup, api:refresh or cli. */
  last_trigger: string;
  last_success_at: string | null;
  /** Set when the last attempt failed; null after a success. */
  last_error_at: string | null;
  last_error: string | null;
  /** Wall time of the last successful run, from its start to its commit. */
  duration_ms: number | null;
  /** calc rows of the last successful run, and how many of them it rewrote. */
  rows: number | null;
  rows_written: number | null;
  /** Longest single write transaction of the last successful run: how long it held the write lock at once. */
  max_write_tx_ms: number | null;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

/** The recorded status, or null before the first run. Throws on a malformed record. */
export function readComputeStatus(db: Db): ComputeStatus | null {
  const raw = readKvString(db, statusKey);
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as Partial<Record<keyof ComputeStatus, unknown>>;
  if (
    typeof parsed.last_attempt_at !== "string" ||
    typeof parsed.last_trigger !== "string" ||
    !isNullableString(parsed.last_success_at) ||
    !isNullableString(parsed.last_error_at) ||
    !isNullableString(parsed.last_error) ||
    !isNullableNumber(parsed.duration_ms) ||
    !isNullableNumber(parsed.rows) ||
    !isNullableNumber(parsed.rows_written) ||
    !isNullableNumber(parsed.max_write_tx_ms)
  ) {
    throw new Error(`kv ${statusKey} is not a compute status record: ${raw.slice(0, 200)}`);
  }
  return parsed as ComputeStatus;
}

export function writeComputeStatus(db: Db, status: ComputeStatus): void {
  writeKv(db, statusKey, JSON.stringify(status));
}

/** Record a failed attempt that started at `attemptAt`, keeping the last success. */
export function recordComputeFailure(db: Db, attemptAt: string, trigger: string, error: unknown, now = new Date()): void {
  const previous = readComputeStatus(db);
  writeComputeStatus(db, {
    last_attempt_at: attemptAt,
    last_trigger: trigger,
    last_success_at: previous?.last_success_at ?? null,
    last_error_at: now.toISOString(),
    last_error: errorMessage(error).slice(0, 1000),
    duration_ms: previous?.duration_ms ?? null,
    rows: previous?.rows ?? null,
    rows_written: previous?.rows_written ?? null,
    max_write_tx_ms: previous?.max_write_tx_ms ?? null
  });
}

/** Whether the latest recorded attempt failed. */
export function computeFailed(status: ComputeStatus | null): boolean {
  return Boolean(status?.last_error_at);
}

/**
 * /api/health raises compute_stale when compute has been marked dirty for longer than this and
 * no recompute has succeeded for as long. In normal operation a mark is computed within about
 * 10 minutes: compute-debounced runs every 2 minutes once the first mark is COMPUTE_DEBOUNCE_MS
 * old (default 30 s, at most 5 minutes), a run takes under 10 s, a mark made during a run is
 * computed at the next tick, and a run that waits for the write lock gives up after 60 s. A hung
 * run is stopped at 10 minutes (jobs/recompute.ts recomputeDeadlineMs) and shows as
 * compute_failed. 30 minutes is three times the normal worst case, so this fires only when
 * recomputes stop happening: the scheduler stopped ticking, the compute lock stays held, or
 * every run fails or hangs.
 */
export const computeStaleAfterMs = 30 * 60 * 1000;

/**
 * Whether a recompute is overdue: compute was first marked dirty at `dirtySince` (null when it is
 * not dirty), more than computeStaleAfterMs before `nowMs`, and the last successful recompute is
 * older than that too or never happened. A run that succeeded while newer marks arrived leaves
 * the mark with its first time, so the mark's age alone would not do.
 */
export function computeStale(status: ComputeStatus | null, dirtySince: string | null, nowMs: number): boolean {
  if (dirtySince === null) return false;
  const dirtyMs = Date.parse(dirtySince);
  if (!Number.isFinite(dirtyMs) || nowMs - dirtyMs <= computeStaleAfterMs) return false;
  const successMs = status?.last_success_at ? Date.parse(status.last_success_at) : Number.NaN;
  return !Number.isFinite(successMs) || nowMs - successMs > computeStaleAfterMs;
}

function tableExists(db: Db, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}

/**
 * Migration step (db.ts migrate): a database computed by an older version has no compute_status,
 * and /api/health read the last compute time from MAX(calc.computed_at). Seed the record from
 * that once, so health keeps reporting the last compute until the first run of this version.
 * Writes nothing when the record exists or calc is empty.
 */
export function seedComputeStatusFromCalc(db: Db): void {
  if (!tableExists(db, "kv") || !tableExists(db, "calc")) return;
  if (readKvString(db, statusKey) !== null) return;
  const last = db.prepare("SELECT MAX(computed_at) FROM calc").pluck().get() as string | null;
  if (last === null) return;
  writeComputeStatus(db, {
    last_attempt_at: last,
    last_trigger: "seeded-from-calc",
    last_success_at: last,
    last_error_at: null,
    last_error: null,
    duration_ms: null,
    rows: null,
    rows_written: null,
    max_write_tx_ms: null
  });
}
