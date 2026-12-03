import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import fs from "node:fs";
import Database from "better-sqlite3";

/**
 * Writes and checks one database backup on a worker thread, so the HTTP thread is not blocked.
 *
 * The worker opens its own connection to the live database and runs `VACUUM INTO <target>`.
 * VACUUM INTO reads the database inside one read transaction, so the copy is a consistent
 * snapshot even while the app (or another process) keeps writing; unlike a file copy it never
 * mixes pages from before and after a checkpoint. It also leaves out free pages, so a backup is
 * the size of the live data, not of the file. The worker then opens the copy and runs
 * `PRAGMA quick_check`; anything but "ok" fails the backup.
 *
 * This module is its own worker entry: runSqliteBackupWorker starts a Worker on this file, and
 * the block at the bottom runs only inside that worker. It works the same from the compiled
 * dist/*.js and under tsx (tests), because the worker loads whichever file the caller was
 * loaded from.
 */

const taskKind = "eve-sqlite-backup";

interface BackupWorkerTask {
  kind: typeof taskKind;
  sourcePath: string;
  targetPath: string;
}

/** Errors are sent as text: a SqliteError thrown in the worker would arrive as a plain object. */
type WorkerMessage =
  | { ok: true; result: SqliteBackupWorkerResult }
  | { ok: false; error: string; code: string | null };

export interface SqliteBackupWorkerResult {
  bytes: number;
  page_count: number;
  /** Journal mode stored in the backup file: "delete", so the file is complete on its own. */
  journal_mode: string;
  vacuum_into_ms: number;
  quick_check_ms: number;
}

/** Write a checked copy of `sourcePath` to `targetPath`, which must not exist yet. */
export function runSqliteBackupWorker(sourcePath: string, targetPath: string): Promise<SqliteBackupWorkerResult> {
  const task: BackupWorkerTask = { kind: taskKind, sourcePath, targetPath };
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: task });
    let settled = false;
    worker.once("message", (message: WorkerMessage) => {
      settled = true;
      if (message.ok) resolve(message.result);
      else reject(new Error(`backup of ${sourcePath} failed: ${message.error}${message.code ? ` (${message.code})` : ""}`));
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      if (!settled) reject(new Error(`backup worker exited with code ${code} before reporting a result`));
    });
  });
}

function runTask(task: BackupWorkerTask): SqliteBackupWorkerResult {
  if (fs.existsSync(task.targetPath)) throw new Error(`backup target ${task.targetPath} already exists`);

  const source = new Database(task.sourcePath, { fileMustExist: true });
  const vacuumStarted = performance.now();
  try {
    source.pragma("busy_timeout = 5000");
    source.prepare("VACUUM INTO ?").run(task.targetPath);
  } finally {
    source.close();
  }
  const vacuumMs = performance.now() - vacuumStarted;

  const checkStarted = performance.now();
  const copy = new Database(task.targetPath, { fileMustExist: true });
  let pageCount: number;
  let journalMode: string;
  try {
    const problems = (copy.pragma("quick_check") as Array<{ quick_check: string }>).map((row) => row.quick_check);
    if (problems.length !== 1 || problems[0] !== "ok") {
      throw new Error(`backup ${task.targetPath} failed PRAGMA quick_check: ${problems.slice(0, 5).join("; ")}`);
    }
    pageCount = copy.pragma("page_count", { simple: true }) as number;
    journalMode = copy.pragma("journal_mode", { simple: true }) as string;
    // VACUUM INTO writes a rollback-journal file (measured with SQLite 3.4x). Should a copy ever
    // carry the WAL flag, clear it, so opening a backup never needs or leaves -wal/-shm files.
    if (journalMode !== "delete") journalMode = copy.pragma("journal_mode = DELETE", { simple: true }) as string;
  } finally {
    copy.close();
  }
  if (pageCount <= 0) throw new Error(`backup ${task.targetPath} has no pages`);
  if (journalMode !== "delete") throw new Error(`backup ${task.targetPath} kept journal mode ${journalMode}, expected delete`);

  return {
    bytes: fs.statSync(task.targetPath).size,
    page_count: pageCount,
    journal_mode: journalMode,
    vacuum_into_ms: Math.round(vacuumMs),
    quick_check_ms: Math.round(performance.now() - checkStarted)
  };
}

if (!isMainThread && (workerData as Partial<BackupWorkerTask> | null)?.kind === taskKind) {
  let message: WorkerMessage;
  try {
    message = { ok: true, result: runTask(workerData as BackupWorkerTask) };
  } catch (error) {
    message = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      code: error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : null
    };
  }
  parentPort!.postMessage(message);
}
