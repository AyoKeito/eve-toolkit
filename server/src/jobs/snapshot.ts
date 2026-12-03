import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { nowIso, type Db } from "../db.js";
import { backupDir as defaultBackupDir, backupRetentionDays } from "../config.js";
import { readKvString, writeKv } from "../lib/compute-generation.js";
import { errorMessage } from "../lib/parse.js";
import { runSqliteBackupWorker } from "./sqlite-backup-worker.js";

/**
 * The daily snapshot job (scheduler "snapshot", 11:51 UTC, and `npm run snapshot`). It writes one
 * checked backup of lp.db to backups/lp-YYYY-MM-DD.db and rotates old ones; that is all it does.
 * (It used to copy calc into a calc_prev table first. Nothing read that table; it is dropped.)
 *
 * 1. sqlite-backup-worker.ts writes a consistent copy with VACUUM INTO on a worker thread, to a
 *    hidden temporary name, and runs PRAGMA quick_check on it.
 * 2. Only a copy that passed is renamed to lp-YYYY-MM-DD.db (replacing an earlier backup of the
 *    same day).
 * 3. Only then are backups beyond BACKUP_RETENTION_DAYS deleted, with temporary files of dead
 *    runs. A failed backup deletes nothing but its own temporary file. A failure in this cleanup
 *    does not fail the backup, which is already in place: it is recorded as rotation_error and
 *    reported by /api/health as backup_rotation_failed, and the catch-up does not rewrite a good
 *    backup every hour because of it.
 *
 * Every attempt is recorded in kv backup_status, which /api/health reports and the hourly
 * catch-up reads to rerun a failed or missed backup.
 *
 * On a production copy (1.17 GB file, 666 MB of live data after this change's deletes) the
 * worker took about 2 s for VACUUM INTO and 0.6 s for quick_check, and the backup is 666 MB.
 */

export interface BackupResult {
  path: string;
  bytes: number;
  duration_ms: number;
  vacuum_into_ms: number;
  quick_check_ms: number;
  /** Older backups deleted by rotation after this one was in place. */
  rotated: string[];
  /** Why deleting old backups or dead temporary files failed after this backup was in place; null when it worked. */
  rotation_error: string | null;
}

export interface BackupStatus {
  last_attempt_at: string;
  last_success_at: string | null;
  last_error_at: string | null;
  last_error: string | null;
  /** The newest successful backup. */
  path: string | null;
  bytes: number | null;
  duration_ms: number | null;
  /** The newest attempt's rotation failure (see BackupResult.rotation_error). */
  rotation_error: string | null;
}

export interface BackupSqliteOptions {
  backupDir?: string;
  /** Date of the backup file name (lp-YYYY-MM-DD.db, UTC); tests pin it. */
  now?: Date;
}

const backupStatusKey = "backup_status";
const backupFilePattern = /^lp-\d{4}-\d{2}-\d{2}\.db$/;
const backupSideFilePattern = /^(lp-\d{4}-\d{2}-\d{2}\.db)-(wal|shm|journal)$/;
const tempFilePattern = /^\.lp-\d{4}-\d{2}-\d{2}\.db\..+\.tmp$/;
/** A temporary backup file this old belongs to a run that died (a backup takes seconds). */
const staleTempAgeMs = 60 * 60 * 1000;
const sqliteSideSuffixes = ["-journal", "-wal", "-shm"] as const;

function removeWithSideFiles(file: string): void {
  fs.rmSync(file, { force: true });
  for (const suffix of sqliteSideSuffixes) fs.rmSync(`${file}${suffix}`, { force: true });
}

/** Run one deletion of the cleanup; a failure is collected in `failures` and the cleanup goes on. */
function tryRemove(failures: string[], name: string, remove: () => void): boolean {
  try {
    remove();
    return true;
  } catch (error) {
    failures.push(`${name}: ${errorMessage(error)}`);
    return false;
  }
}

function removeStaleTempFiles(dir: string, nowMs: number, failures: string[]): void {
  for (const name of fs.readdirSync(dir)) {
    if (!tempFilePattern.test(name)) continue;
    const file = path.join(dir, name);
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch (error) {
      // Renamed into place by a backup that finished between readdir and stat.
      if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
      throw error;
    }
    if (nowMs - mtimeMs > staleTempAgeMs) tryRemove(failures, name, () => removeWithSideFiles(file));
  }
}

/**
 * Keep the newest `keep` backups, deleting older ones with their -wal/-shm/-journal files, and
 * delete side files whose backup is already gone (opening a backup in WAL mode read-only leaves
 * them behind). A file that cannot be deleted is listed in `failures` and the rest are still
 * deleted. Returns the backups deleted.
 */
function rotateBackups(dir: string, keep: number, failures: string[]): string[] {
  const names = fs.readdirSync(dir);
  const backups = names.filter((name) => backupFilePattern.test(name)).sort().reverse();
  const removed = backups.slice(keep).filter((name) => tryRemove(failures, name, () => removeWithSideFiles(path.join(dir, name))));
  const kept = new Set(backups.slice(0, keep));
  for (const name of names) {
    const match = backupSideFilePattern.exec(name);
    if (match && !kept.has(match[1]!)) tryRemove(failures, name, () => fs.rmSync(path.join(dir, name), { force: true }));
  }
  return removed;
}

export async function backupSqlite(dbPath: string, options: BackupSqliteOptions = {}): Promise<BackupResult> {
  if (!fs.existsSync(dbPath)) throw new Error(`database ${dbPath} does not exist; nothing to back up`);
  const started = Date.now();
  const dir = options.backupDir ?? defaultBackupDir;
  fs.mkdirSync(dir, { recursive: true });

  const name = `lp-${(options.now ?? new Date()).toISOString().slice(0, 10)}.db`;
  const target = path.join(dir, name);
  const temp = path.join(dir, `.${name}.${process.pid}.${crypto.randomUUID()}.tmp`);
  let checked: Awaited<ReturnType<typeof runSqliteBackupWorker>>;
  try {
    checked = await runSqliteBackupWorker(dbPath, temp);
    // A journal left beside an earlier backup of the same name would be rolled back into the
    // new file the first time it is opened.
    for (const suffix of sqliteSideSuffixes) fs.rmSync(`${target}${suffix}`, { force: true });
    fs.renameSync(temp, target);
  } catch (error) {
    removeWithSideFiles(temp);
    throw error;
  }

  // The new backup is in place from here on, so a failure below is reported, not thrown.
  let rotated: string[] = [];
  const failures: string[] = [];
  try {
    rotated = rotateBackups(dir, backupRetentionDays(), failures);
    removeStaleTempFiles(dir, Date.now(), failures);
  } catch (error) {
    failures.push(errorMessage(error));
  }
  const rotationError =
    failures.length === 0 ? null : `${failures.length} file(s) not deleted: ${failures.slice(0, 3).join("; ")}`.slice(0, 1000);
  if (rotationError !== null) {
    console.error(JSON.stringify({ component: "backup", event: "rotation_failed", backup: target, error: rotationError }));
  }

  return {
    path: target,
    bytes: checked.bytes,
    duration_ms: Date.now() - started,
    vacuum_into_ms: checked.vacuum_into_ms,
    quick_check_ms: checked.quick_check_ms,
    rotated,
    rotation_error: rotationError
  };
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

/** The last recorded backup attempt, or null before the first one. Throws on a malformed record. */
export function readBackupStatus(db: Db): BackupStatus | null {
  const raw = readKvString(db, backupStatusKey);
  if (raw === null) return null;
  const parsed = JSON.parse(raw) as Partial<Record<keyof BackupStatus, unknown>>;
  if (
    typeof parsed.last_attempt_at !== "string" ||
    !isNullableString(parsed.last_success_at) ||
    !isNullableString(parsed.last_error_at) ||
    !isNullableString(parsed.last_error) ||
    !isNullableString(parsed.path) ||
    !isNullableNumber(parsed.bytes) ||
    !isNullableNumber(parsed.duration_ms) ||
    !isNullableString(parsed.rotation_error)
  ) {
    throw new Error(`kv ${backupStatusKey} is not a backup status record: ${raw.slice(0, 200)}`);
  }
  return parsed as BackupStatus;
}

function writeBackupStatus(db: Db, status: BackupStatus): void {
  writeKv(db, backupStatusKey, JSON.stringify(status));
}

/** Take the backup and record the outcome in kv backup_status. Rethrows a failure after recording it. */
export async function runSnapshot(db: Db, dbPath: string, options: BackupSqliteOptions = {}): Promise<BackupResult> {
  const attemptAt = nowIso();
  let result: BackupResult;
  try {
    result = await backupSqlite(dbPath, options);
  } catch (error) {
    console.error(JSON.stringify({ component: "backup", event: "failed", db_path: dbPath, error: errorMessage(error) }));
    try {
      const previous = readBackupStatus(db);
      writeBackupStatus(db, {
        last_attempt_at: attemptAt,
        last_success_at: previous?.last_success_at ?? null,
        last_error_at: nowIso(),
        last_error: errorMessage(error).slice(0, 1000),
        path: previous?.path ?? null,
        bytes: previous?.bytes ?? null,
        duration_ms: previous?.duration_ms ?? null,
        // Rotation did not run this time; the last one's outcome still stands.
        rotation_error: previous?.rotation_error ?? null
      });
    } catch (recordError) {
      console.error(JSON.stringify({ component: "backup", event: "status_record_failed", error: errorMessage(recordError) }));
    }
    throw error;
  }
  writeBackupStatus(db, {
    last_attempt_at: attemptAt,
    last_success_at: nowIso(),
    last_error_at: null,
    last_error: null,
    path: result.path,
    bytes: result.bytes,
    duration_ms: result.duration_ms,
    rotation_error: result.rotation_error
  });
  console.log(JSON.stringify({ component: "backup", event: "written", ...result }));
  return result;
}
