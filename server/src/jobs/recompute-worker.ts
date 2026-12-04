import { Worker, isMainThread, parentPort, workerData, type ResourceLimits } from "node:worker_threads";
import v8 from "node:v8";
import Database from "better-sqlite3";
import type { RecomputeControl, RecomputeResult } from "../calc/offer-persist.js";

/**
 * Runs the leaderboard recompute (calc/offer-persist.ts runRecompute) on a worker thread with its
 * own read-write connection, so the HTTP thread keeps serving while it computes (5 to 8 s on a
 * production copy, 2026-12-04). One worker per run; it exits when the run ends, which returns its
 * heap to the operating system (starting one took 60 to 134 ms compiled, 250 to 320 ms under
 * tsx). RecomputeRunner (recompute.ts) starts it and owns the lock checks and what follows a run.
 *
 * The worker and the thread that started it share a small SharedArrayBuffer:
 * - stop flag: set by the starter to stop the run (compute lock lost, shutdown, the run's deadline
 *   passed). The worker reads it before every write transaction, between attempts to take the
 *   write lock, every 1000 compared rows and after each materialized list, and sleeps on it
 *   between write transactions, so a stop wakes it.
 * - verdict: before its first write and before it publishes, the worker asks the starter to check
 *   the compute lock (a "verify" message) and waits for the answer here. It never waits while it
 *   holds the write lock, so the starter's own writes never wait on it.
 *
 * This module is its own worker entry, like fits-trending-worker.ts: the block at the bottom runs
 * only inside the worker, and the calculation is imported inside runTask, after tsx is registered.
 */

const taskKind = "eve-recompute";

const stopIndex = 0;
const verdictIndex = 1;
const notStopped = 0;
const stopCodes = { "lock-lost": 1, shutdown: 2, deadline: 3 } as const;
const verdictPending = 0;
const verdictGo = 1;
const verdictStop = 2;

/**
 * The worker waits up to workerLockWaitMs for the write lock, as BEGIN IMMEDIATE attempts of
 * workerBusyTimeoutMs each with a stop check between them. A thread inside SQLite's busy wait
 * cannot be terminated until the wait returns, so one long busy_timeout would hold up shutdown
 * (and the container's stop timeout) for as long as another process held the write lock.
 */
const workerLockWaitMs = 60_000;
const workerBusyTimeoutMs = 250;

export type RecomputeStopReason = keyof typeof stopCodes;

/** The worker's two lock checks: before its first write, and before it publishes. */
export type VerifyStage = "write" | "publish";

interface RecomputeTask {
  kind: typeof taskKind;
  dbPath: string;
  trigger: string;
  control: SharedArrayBuffer;
  writeBudgetMs: number;
  pauseMs: number;
  /** Longest the worker waits for a verdict before it gives up the run. */
  verdictTimeoutMs: number;
  /** Throw this message right after the worker starts (tests of the failure path). */
  failWith?: string;
}

/** Errors are sent as text: an error thrown in the worker would arrive as a plain object. */
type WorkerMessage =
  | { type: "started" }
  | { type: "verify"; stage: VerifyStage }
  | { type: "done"; ok: true; result: RecomputeResult; heapPeakMb: number }
  | { type: "done"; ok: false; error: string; stack: string | null; stopped: RecomputeStopReason | null };

export interface RecomputeWorkerResult {
  result: RecomputeResult;
  /** From new Worker() to the worker's first message (its imports loaded). */
  workerStartMs: number;
  /** Largest V8 heap the worker used, sampled after each phase. */
  heapPeakMb: number;
}

/** The run was stopped on purpose (lost lock, shutdown, no result before its deadline); nothing was published. */
// No parameter properties in this file: a worker started from the .ts source loads it with
// Node's type stripping before tsx is registered, and that accepts only erasable syntax.
export class RecomputeStoppedError extends Error {
  readonly reason: RecomputeStopReason;

  constructor(reason: RecomputeStopReason, detail: string, options?: ErrorOptions) {
    super(`recompute stopped (${reason}): ${detail}`, options);
    this.name = "RecomputeStoppedError";
    this.reason = reason;
  }
}

export interface StartRecomputeWorkerOptions {
  trigger: string;
  /**
   * Asked before the first write (`stage` "write") and before publishing ("publish"): true when
   * this process still holds the compute lock. The worker waits for the answer, holding no write
   * lock and no read transaction (RecomputeRunner rebuilds the HTTP thread's market snapshot
   * before it answers "publish"; tests hold the answer back with a pending promise).
   */
  verify(stage: VerifyStage): boolean | Promise<boolean>;
  writeBudgetMs: number;
  pauseMs: number;
  verdictTimeoutMs?: number;
  resourceLimits?: ResourceLimits;
  failWith?: string;
}

/** A started run: `result` settles once. */
export interface RecomputeWorkerRun {
  result: Promise<RecomputeWorkerResult>;
  /** Ask the worker to stop at its next write transaction or pause; it publishes nothing after this. */
  stop(reason: RecomputeStopReason): void;
  /** Stop the worker thread at once. An open write transaction is rolled back when its connection closes. */
  terminate(): Promise<void>;
}

export function startRecomputeWorker(dbPath: string, options: StartRecomputeWorkerOptions): RecomputeWorkerRun {
  const control = new SharedArrayBuffer(2 * Int32Array.BYTES_PER_ELEMENT);
  const flags = new Int32Array(control);
  const task: RecomputeTask = {
    kind: taskKind,
    dbPath,
    trigger: options.trigger,
    control,
    writeBudgetMs: options.writeBudgetMs,
    pauseMs: options.pauseMs,
    verdictTimeoutMs: options.verdictTimeoutMs ?? 120_000,
    ...(options.failWith === undefined ? {} : { failWith: options.failWith })
  };
  const created = performance.now();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: task,
    ...(options.resourceLimits ? { resourceLimits: options.resourceLimits } : {})
  });
  let workerStartMs: number | null = null;
  let verifyError: unknown = null;
  let settled = false;

  const answer = (go: boolean): void => {
    Atomics.store(flags, verdictIndex, go ? verdictGo : verdictStop);
    Atomics.notify(flags, verdictIndex);
  };

  const result = new Promise<RecomputeWorkerResult>((resolve, reject) => {
    worker.on("message", (message: WorkerMessage) => {
      if (message.type === "started") {
        workerStartMs = Math.round(performance.now() - created);
        return;
      }
      if (message.type === "verify") {
        Promise.resolve()
          .then(() => Atomics.load(flags, stopIndex) === notStopped && options.verify(message.stage))
          .then(
            (go) => answer(go && Atomics.load(flags, stopIndex) === notStopped),
            (error: unknown) => {
              verifyError = error;
              answer(false);
            }
          );
        return;
      }
      settled = true;
      if (message.ok) {
        resolve({ result: message.result, workerStartMs: workerStartMs ?? 0, heapPeakMb: message.heapPeakMb });
        return;
      }
      if (verifyError !== null) {
        reject(new Error(`recompute on ${dbPath}: checking the compute lock failed`, { cause: verifyError }));
        return;
      }
      const error = message.stopped ? new RecomputeStoppedError(message.stopped, message.error) : new Error(`recompute on ${dbPath} failed: ${message.error}`);
      if (message.stack) error.stack = `${error.name}: ${error.message}\n--- in the recompute worker ---\n${message.stack}`;
      reject(error);
    });
    worker.once("error", (error) => {
      settled = true;
      reject(error);
    });
    worker.once("exit", (code) => {
      if (settled) return;
      const stopReason = stopReasonOf(flags);
      if (stopReason) {
        reject(new RecomputeStoppedError(stopReason, `worker terminated (exit code ${code})`));
      } else {
        reject(new Error(`recompute worker exited with code ${code} before reporting a result`));
      }
    });
  });

  return {
    result,
    stop(reason) {
      Atomics.store(flags, stopIndex, stopCodes[reason]);
      Atomics.notify(flags, stopIndex);
      // A worker waiting for a verdict wakes and stops too.
      answer(false);
    },
    async terminate() {
      await worker.terminate();
    }
  };
}

function stopReasonOf(flags: Int32Array): RecomputeStopReason | null {
  const code = Atomics.load(flags, stopIndex);
  if (code === stopCodes.shutdown) return "shutdown";
  if (code === stopCodes["lock-lost"]) return "lock-lost";
  if (code === stopCodes.deadline) return "deadline";
  return null;
}

class StopSignal extends Error {
  readonly reason: RecomputeStopReason;

  constructor(reason: RecomputeStopReason, detail: string) {
    super(detail);
    this.reason = reason;
  }
}

function workerControl(task: RecomputeTask, post: (message: WorkerMessage) => void, sampleHeap: () => void): RecomputeControl {
  const flags = new Int32Array(task.control);
  const checkContinue = (): void => {
    const reason = stopReasonOf(flags);
    if (reason) throw new StopSignal(reason, "stopped before publishing; nothing was published");
  };
  const askVerdict = (stage: VerifyStage): void => {
    sampleHeap();
    checkContinue();
    Atomics.store(flags, verdictIndex, verdictPending);
    post({ type: "verify", stage });
    const waited = Atomics.wait(flags, verdictIndex, verdictPending, task.verdictTimeoutMs);
    if (waited === "timed-out") throw new Error(`no answer to the compute lock check within ${task.verdictTimeoutMs} ms`);
    if (Atomics.load(flags, verdictIndex) !== verdictGo) {
      const before = stage === "write" ? "the first write" : "publishing";
      const stopped = stopReasonOf(flags);
      throw new StopSignal(
        stopped ?? "lock-lost",
        stopped
          ? `stopped while waiting for the compute lock check before ${before}; nothing was published`
          : `the compute lock check before ${before} failed; nothing was published`
      );
    }
  };
  return {
    beforeWrite: () => askVerdict("write"),
    beforePublish: () => askVerdict("publish"),
    checkContinue,
    pauseBetweenWrites() {
      // Wakes early when stop() notifies the flag.
      Atomics.wait(flags, stopIndex, notStopped, task.pauseMs);
    },
    writeBudgetMs: task.writeBudgetMs,
    lockWaitMs: workerLockWaitMs
  };
}

async function runTask(task: RecomputeTask, post: (message: WorkerMessage) => void): Promise<{ result: RecomputeResult; heapPeakMb: number }> {
  // Under tsx (npm test, npm run dev) this file is TypeScript, and a worker thread does not get
  // tsx's resolver for the ".js" names of .ts files, so the worker registers it itself. The
  // compiled dist/*.js never takes this branch and needs no tsx.
  if (import.meta.url.endsWith(".ts")) {
    const { register } = await import("tsx/esm/api");
    register();
  }
  const { runRecompute } = await import("../calc/offer-persist.js");
  const { configureConnection } = await import("../db.js");
  post({ type: "started" });
  if (task.failWith !== undefined) throw new Error(task.failWith);

  let heapPeak = 0;
  const sampleHeap = (): void => {
    heapPeak = Math.max(heapPeak, v8.getHeapStatistics().used_heap_size);
  };
  const db = new Database(task.dbPath, { fileMustExist: true });
  try {
    configureConnection(db);
    // runRecompute checkpoints after each write transaction itself, outside the transaction; an
    // automatic one would run inside COMMIT and hold up the next write of the HTTP thread.
    db.pragma("wal_autocheckpoint = 0");
    // Waiting for the write lock blocks only this worker. The longest write transaction of the
    // HTTP thread and the CLI on a production copy (2026-12-04) is an SDE import that changes every
    // row, at about 260 ms. The cold price write commits 100 types at a time (10 to 27 ms, up to
    // 139 ms with a WAL checkpoint, which the HTTP thread skips while this worker runs) and the
    // contracts write 5,000 contracts at a time (17 to 64 ms); before they were split, the
    // contracts upsert of The Forge took up to 452 ms. A run should wait these out rather than
    // fail. It waits in steps of workerBusyTimeoutMs (see workerLockWaitMs).
    db.pragma(`busy_timeout = ${workerBusyTimeoutMs}`);
    const result = runRecompute(db, { trigger: task.trigger, control: workerControl(task, post, sampleHeap) });
    sampleHeap();
    return { result, heapPeakMb: Math.round(heapPeak / 1024 / 1024) };
  } finally {
    db.close();
  }
}

if (!isMainThread && (workerData as Partial<RecomputeTask> | null)?.kind === taskKind) {
  const task = workerData as RecomputeTask;
  const post = (message: WorkerMessage) => parentPort!.postMessage(message);
  runTask(task, post).then(
    ({ result, heapPeakMb }) => post({ type: "done", ok: true, result, heapPeakMb }),
    (error: unknown) => {
      const flags = new Int32Array(task.control);
      post({
        type: "done",
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? (error.stack ?? null) : null,
        stopped: error instanceof StopSignal ? error.reason : stopReasonOf(flags)
      });
    }
  );
}
