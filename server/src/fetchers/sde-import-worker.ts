import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import v8 from "node:v8";
import Database from "better-sqlite3";
import type { SdeArchiveMetadata, SdeArchiveReader } from "./sde-archive.js";
import type { PreparedSdeImport, SdeImportPreparer } from "./sde.js";

/**
 * Prepares an SDE import on a worker thread: reads and parses the archive's JSONL members, builds
 * every row the import writes and compares them with the stored tables (sde.ts prepareSdeImport).
 * The worker opens its own read-only connection, so it never takes the write lock and never makes
 * a writer wait; in WAL mode it reads one consistent version of the database while the app keeps
 * writing. The thread that started it then writes the changed rows in one transaction
 * (applySdeImport): 3 ms on a production copy moving from build 3766037 to 3772124 (2026-12-04),
 * 257 ms for a test build that changes every row.
 *
 * This module is its own worker entry, like jobs/fits-trending-worker.ts: the block at the bottom
 * runs only inside the worker, and the importer is imported inside runTask, after tsx is
 * registered.
 */

const taskKind = "eve-sde-import-prepare";

interface SdeImportPrepareTask {
  kind: typeof taskKind;
  dbPath: string;
  archivePath: string;
  archiveUrl: string;
  metadata: SdeArchiveMetadata;
  /** Epoch ms when the starter created the worker, to report how long the worker took to start. */
  createdAtMs: number;
  /** Throw this message after the archive is parsed (tests of the failure path). */
  failWith?: string;
}

/** Errors are sent as text: an error thrown in the worker would arrive as a plain object. */
type WorkerMessage = { ok: true; prepared: PreparedSdeImport } | { ok: false; error: string };

export interface SdeImportWorkerOptions {
  /** Tests only: the worker throws this message instead of returning its result. */
  failWith?: string;
}

/**
 * A preparer for importSde/refreshSde that runs prepareSdeImport on a worker thread against the
 * database file at `dbPath`. That must be the file the import then writes through its own
 * connection: applySdeImport refuses the result if another SDE import was recorded in between.
 */
export function sdeImportWorkerPreparer(dbPath: string, options: SdeImportWorkerOptions = {}): SdeImportPreparer {
  return (reader) => prepareOnWorker(dbPath, reader, options);
}

function prepareOnWorker(dbPath: string, reader: SdeArchiveReader, options: SdeImportWorkerOptions): Promise<PreparedSdeImport> {
  const task: SdeImportPrepareTask = {
    kind: taskKind,
    dbPath,
    archivePath: reader.archivePath,
    archiveUrl: reader.archiveUrl,
    metadata: reader.metadata,
    createdAtMs: Date.now(),
    ...(options.failWith === undefined ? {} : { failWith: options.failWith })
  };
  const worker = new Worker(new URL(import.meta.url), { workerData: task });
  let settled = false;
  return new Promise<PreparedSdeImport>((resolve, reject) => {
    worker.once("message", (message: WorkerMessage) => {
      settled = true;
      if (message.ok) resolve(message.prepared);
      else reject(new Error(`SDE import preparation of ${reader.archivePath} failed: ${message.error}`));
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      if (!settled) reject(new Error(`SDE import worker exited with code ${code} before reporting a result`));
    });
  });
}

async function runTask(task: SdeImportPrepareTask): Promise<PreparedSdeImport> {
  // Under tsx (npm test, npm run dev) this file is TypeScript, and a worker thread does not get
  // tsx's resolver for the ".js" names of .ts files, so the worker registers it itself. The
  // compiled dist/*.js never takes this branch and needs no tsx.
  if (import.meta.url.endsWith(".ts")) {
    const { register } = await import("tsx/esm/api");
    register();
  }
  const { SdeArchiveReader } = await import("./sde-archive.js");
  const { prepareSdeImport } = await import("./sde.js");
  const startMs = Math.max(0, Date.now() - task.createdAtMs);
  // The parse holds every member's rows at once; sampling while it runs catches that peak.
  let heapPeak = 0;
  const sampleHeap = () => {
    heapPeak = Math.max(heapPeak, v8.getHeapStatistics().used_heap_size);
  };
  const sampler = setInterval(sampleHeap, 25);
  const db = new Database(task.dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    const reader = new SdeArchiveReader(task.archivePath, task.archiveUrl, task.metadata);
    const prepared = await prepareSdeImport(reader, db);
    if (task.failWith !== undefined) throw new Error(task.failWith);
    sampleHeap();
    return { ...prepared, worker: { startMs, heapPeakMb: Math.round(heapPeak / 1024 / 1024) } };
  } finally {
    clearInterval(sampler);
    db.close();
  }
}

if (!isMainThread && (workerData as Partial<SdeImportPrepareTask> | null)?.kind === taskKind) {
  const post = (message: WorkerMessage) => parentPort!.postMessage(message);
  runTask(workerData as SdeImportPrepareTask).then(
    (prepared) => post({ ok: true, prepared }),
    (error: unknown) => post({ ok: false, error: error instanceof Error ? error.message : String(error) })
  );
}
