import type { Db } from "../db.js";
import { readKvString, writeKv } from "./compute-generation.js";

/**
 * Where a failed SDE refresh stopped (fetchers/sde.ts SdeRefreshError):
 * - check: the HEAD on CCP's `latest` URL named a build older than the imported one, and the
 *   refresh refuses to move back. Nothing was downloaded. CCP's answer changes when it publishes,
 *   after downtime, so the hourly catch-up leaves it to the next daily slot.
 * - download: the archive could not be fetched from CCP: a network error, an HTTP error status,
 *   or a transfer cut short. Nothing was imported. Retried hourly.
 * - import: the archive was in hand (downloaded or cached) and the importer or the database
 *   refused it, or another local step failed. A retry reads the same archive and fails the same
 *   way, so the hourly catch-up leaves it to the next daily slot.
 * See scheduler.ts sdeRefreshRunState.
 */
export type SdeRefreshStage = "check" | "download" | "import";

const sdeRefreshStages: readonly SdeRefreshStage[] = ["check", "download", "import"];

/**
 * The latest SDE refresh attempt, in kv sde_refresh_status. Written by every attempt (the
 * scheduled job, the hourly catch-up and `npm run refresh-sde`, all through
 * fetchers/sde.ts runRecordedSdeRefresh); read by /api/health (issue sde_refresh_failed) and by
 * the hourly catch-up.
 */
export interface SdeRefreshStatus {
  last_attempt_at: string;
  finished_at: string;
  /** imported: a new build or an importer change was imported; current: the check found nothing to import. */
  outcome: "imported" | "current" | "failed";
  /** The latest completed check, with or without an import. */
  last_success_at: string | null;
  /** Set while the latest attempt failed; a success clears it. */
  last_error_at: string | null;
  last_error: string | null;
  error_stage: SdeRefreshStage | null;
  /** CCP's latest build as the latest attempt's HEAD read it; null when the HEAD could not tell. */
  latest_build: number | null;
  /** The imported SDE build once the latest attempt finished. */
  imported_build: number | null;
  duration_ms: number;
}

const sdeRefreshStatusKey = "sde_refresh_status";
const outcomes: readonly SdeRefreshStatus["outcome"][] = ["imported", "current", "failed"];

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableInteger(value: unknown): value is number | null {
  return value === null || (typeof value === "number" && Number.isInteger(value));
}

/** The latest recorded SDE refresh attempt, or null before the first one. Throws on a malformed record. */
export function readSdeRefreshStatus(db: Db): SdeRefreshStatus | null {
  const raw = readKvString(db, sdeRefreshStatusKey);
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as Partial<Record<keyof SdeRefreshStatus, unknown>>;
  if (
    typeof parsed.last_attempt_at !== "string" ||
    typeof parsed.finished_at !== "string" ||
    !outcomes.includes(parsed.outcome as SdeRefreshStatus["outcome"]) ||
    !isNullableString(parsed.last_success_at) ||
    !isNullableString(parsed.last_error_at) ||
    !isNullableString(parsed.last_error) ||
    !(parsed.error_stage === null || sdeRefreshStages.includes(parsed.error_stage as SdeRefreshStage)) ||
    !isNullableInteger(parsed.latest_build) ||
    !isNullableInteger(parsed.imported_build) ||
    typeof parsed.duration_ms !== "number" ||
    (parsed.outcome === "failed") !== (parsed.error_stage !== null)
  ) {
    throw new Error(`kv ${sdeRefreshStatusKey} is not an SDE refresh status record: ${raw.slice(0, 200)}`);
  }
  return parsed as SdeRefreshStatus;
}

export function writeSdeRefreshStatus(db: Db, status: SdeRefreshStatus): void {
  writeKv(db, sdeRefreshStatusKey, JSON.stringify(status));
}
