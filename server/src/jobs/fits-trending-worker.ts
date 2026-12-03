import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import Database from "better-sqlite3";
import type { TrendingWindowResult } from "../calc/trending-fits.js";

/**
 * Computes every /api/fits/trending window on a worker thread, so the 4.2 s of queries
 * (production copy, 2026-12-03) never block the HTTP thread. The worker opens its own read-only
 * connection; in WAL mode it reads one consistent snapshot while the app keeps writing.
 *
 * This module is its own worker entry, like sqlite-backup-worker.ts: startFitsTrendingWorker
 * starts a Worker on this file, and the block at the bottom runs only inside that worker. The
 * calculation is imported inside runTask rather than at the top: a static import would be
 * resolved before runTask could register tsx (see there).
 */

const taskKind = "eve-fits-trending";

interface FitsTrendingTask {
  kind: typeof taskKind;
  dbPath: string;
}

/** Errors are sent as text: an error thrown in the worker would arrive as a plain object. */
type WorkerMessage = { ok: true; result: FitsTrendingWorkerResult } | { ok: false; error: string };

export interface FitsTrendingWorkerResult {
  windows: TrendingWindowResult[];
  compute_ms: number;
}

/** A started computation: `result` settles once; `terminate` stops the worker (shutdown). */
export interface FitsTrendingWorkerRun {
  result: Promise<FitsTrendingWorkerResult>;
  terminate(): Promise<void>;
}

export function startFitsTrendingWorker(dbPath: string): FitsTrendingWorkerRun {
  const task: FitsTrendingTask = { kind: taskKind, dbPath };
  const worker = new Worker(new URL(import.meta.url), { workerData: task });
  let settled = false;
  const result = new Promise<FitsTrendingWorkerResult>((resolve, reject) => {
    worker.once("message", (message: WorkerMessage) => {
      settled = true;
      if (message.ok) resolve(message.result);
      else reject(new Error(`trending fits computation on ${dbPath} failed: ${message.error}`));
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      if (!settled) reject(new Error(`trending fits worker exited with code ${code} before reporting a result`));
    });
  });
  return {
    result,
    async terminate() {
      await worker.terminate();
    }
  };
}

async function runTask(task: FitsTrendingTask): Promise<FitsTrendingWorkerResult> {
  // Under tsx (npm test, npm run dev) this file is TypeScript, and a worker thread does not get
  // tsx's resolver for the ".js" names of .ts files, so the worker registers it itself. The
  // compiled dist/*.js never takes this branch and needs no tsx.
  if (import.meta.url.endsWith(".ts")) {
    const { register } = await import("tsx/esm/api");
    register();
  }
  const { computeTrendingWindows } = await import("../calc/trending-fits.js");
  const started = performance.now();
  const db = new Database(task.dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma("busy_timeout = 5000");
    return { windows: computeTrendingWindows(db), compute_ms: Math.round(performance.now() - started) };
  } finally {
    db.close();
  }
}

if (!isMainThread && (workerData as Partial<FitsTrendingTask> | null)?.kind === taskKind) {
  const post = (message: WorkerMessage) => parentPort!.postMessage(message);
  runTask(workerData as FitsTrendingTask).then(
    (result) => post({ ok: true, result }),
    (error: unknown) => post({ ok: false, error: error instanceof Error ? error.message : String(error) })
  );
}
