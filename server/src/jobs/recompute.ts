import path from "node:path";
import type { ResourceLimits } from "node:worker_threads";
import { walAutocheckpointPages, type Db } from "../db.js";
import {
  afterRecomputePublished,
  pacedRecomputeControl,
  pacedWriteBudgetMs,
  pacedWritePauseMs,
  recomputeAndPersist,
  recomputeLogLine,
  type RecomputeResult
} from "../calc/offer-persist.js";
import { clearComputeDirtyIfUnchanged, readComputeDirty } from "../lib/compute-generation.js";
import { recordComputeFailure } from "../lib/compute-status.js";
import { RefreshLockLostError, withRefreshLock, type RefreshLockHandle } from "../lib/refresh-lock.js";
import {
  RecomputeStoppedError,
  startRecomputeWorker,
  type RecomputeWorkerResult,
  type RecomputeWorkerRun,
  type StartRecomputeWorkerOptions,
  type VerifyStage
} from "./recompute-worker.js";

/**
 * The compute lock: every recompute holds it (the debounced scheduler job, the startup warmup,
 * POST /api/refresh and `npm run compute`), so two never run at once. It is the debounced job's
 * scheduler lock, a directory under `lockRoot` (dataDir in production).
 */
export function computeLockDir(lockRoot: string): string {
  return path.join(lockRoot, "scheduler-compute-debounced.lock");
}

export interface CliRecomputeOptions {
  /** Directory holding the compute lock (computeLockDir): dataDir for `npm run compute`. */
  lockRoot: string;
  /** How long to wait for a recompute that holds the compute lock before giving up. */
  waitMs: number;
  /** How often to retry the lock while waiting (refresh-lock.ts default otherwise). */
  pollMs?: number;
}

/**
 * `npm run compute`: recompute in this process, not on a worker (the CLI serves no requests),
 * under the compute lock. It waits up to `waitMs` for a scheduled, startup or API recompute to
 * finish, then fails with RefreshLockBusyError. Its writes are paced like the app's worker
 * (pacedRecomputeControl), so a running app's own writes wait at most about one transaction, and
 * it checks the lock before its first write and before publishing, so a run whose lock was taken
 * over publishes nothing. Clears the compute-dirty mark it saw before running, unless a newer
 * one arrived meanwhile.
 */
export async function runCliRecompute(db: Db, options: CliRecomputeOptions): Promise<{ calc: number }> {
  const job = "manual:compute";
  return withRefreshLock(
    { job, lockDir: computeLockDir(options.lockRoot), waitMs: options.waitMs, ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }) },
    (lock) => {
      const lockCheck = (): void => {
        if (!lock.verify()) throw new RefreshLockLostError(job);
      };
      const observedDirty = readComputeDirty(db);
      const rows = recomputeAndPersist(db, {
        trigger: "cli",
        control: { ...pacedRecomputeControl, beforeWrite: lockCheck, beforePublish: lockCheck }
      });
      if (observedDirty) clearComputeDirtyIfUnchanged(db, observedDirty.seq);
      return { calc: rows };
    }
  );
}

/** What a recompute caller passes: why it runs, and the compute lock it holds. */
export interface RecomputeContext {
  /** Recorded in kv compute_status: the dirty reason, startup-warmup, api:refresh. */
  trigger: string;
  lock: RefreshLockHandle;
}

/** The pino methods the runner logs with (Fastify's app.log in production). */
export interface RecomputeRunnerLogger {
  warn(details: Record<string, unknown>, message: string): void;
  error(details: Record<string, unknown>, message: string): void;
}

export interface RecomputeRunnerOptions {
  /** The HTTP thread's connection: failures are recorded through it. */
  db: Db;
  /** The database file the worker opens its own connection to. */
  dbPath: string;
  logger: RecomputeRunnerLogger;
  /**
   * The HTTP thread's market snapshot (market-snapshot.ts MarketSnapshotWarmer), rebuilt off the
   * request path before the worker publishes. Never rejects.
   */
  snapshotWarmer?: { refreshInBackground(trigger: string): Promise<void> } | null;
  /** What follows a published run on this thread; default afterRecomputePublished (tests replace it). */
  afterPublished?: (db: Db) => void;
  /** How often a running recompute checks whether its lock's heartbeat found it lost, and its deadline. Default 250 ms. */
  lostLockPollMs?: number;
  /** Longest a run may go without a result before it is stopped and recorded as failed. Default recomputeDeadlineMs. */
  deadlineMs?: number;
  /** Millisecond clock the deadline is measured on. Default performance.now; tests drive it. */
  clock?: () => number;
  /** Replaces startRecomputeWorker (tests). */
  startWorker?: (dbPath: string, options: StartRecomputeWorkerOptions) => RecomputeWorkerRun;
  /** Write pacing; default pacedWriteBudgetMs and pacedWritePauseMs. Tests shorten it. */
  pacing?: { writeBudgetMs: number; pauseMs: number };
  /** Passed to the worker (tests make it fail at start). */
  failWith?: string;
  /** How long close() waits for a stopped worker to exit before terminating it. Default recomputeStopGraceMs. */
  stopGraceMs?: number;
}

/**
 * The worker checks for a stop before every write transaction, while it waits for the write lock
 * (every 250 ms), between materialized lists and every 1000 compared rows. Its longest stretch
 * without a check is the calculation of every row, 1.5-1.6 s on a production copy (2026-12-04).
 * Docker stops a container 10 s after SIGTERM.
 */
export const recomputeStopGraceMs = 3000;

/**
 * A run with no result after this long is stopped and recorded as failed (compute_failed), and
 * the next compute-debounced tick retries it. Runs took 6 to 9 s on a production copy
 * (2026-12-04), so this fires only on a hung run. Without it a worker that never settled kept
 * compute-debounced in flight for the life of the process, with no failure recorded.
 */
export const recomputeDeadlineMs = 10 * 60 * 1000;

/**
 * The worker's V8 heap limit. Its heap peaked at 296 to 717 MB per run on a production copy
 * (2026-12-04; 31,023 offers: the computed rows, the worker's own market snapshot and the
 * response bodies; 717 MB was the first run after the upgrade, which rewrites every row). A run
 * past 1.5 GB is a runaway: it fails with ERR_WORKER_OUT_OF_MEMORY, which is logged and reported
 * like any other failure, instead of growing the whole process. SQLite's page cache is outside
 * this limit.
 */
export const recomputeWorkerResourceLimits: ResourceLimits = { maxOldGenerationSizeMb: 1536 };

/**
 * Runs recomputes on a worker thread (recompute-worker.ts), one at a time, and does what follows
 * a run on the HTTP thread:
 * - before the worker publishes: rebuild the HTTP thread's market snapshot off the request path
 *   if its data moved, while the worker waits at its last lock check (holding no lock);
 * - success: log the `recompute` line, clear the in-memory response caches and purge Cloudflare.
 *   A failure there is logged under `err`; the run is published and still counts;
 * - failure (an error in the worker, the worker exiting or killed, a lost lock, a worker that
 *   could not start, no result within the deadline): log it under `err`, record it in kv
 *   compute_status (/api/health reports compute_failed), and reject. The caller keeps compute
 *   marked dirty, so the next 2-minute tick of compute-debounced retries; nothing retries sooner.
 *   At the deadline (recomputeDeadlineMs) the worker is asked to stop, and terminated if it is
 *   still running after stopGraceMs.
 *
 * While a run is going, the HTTP thread answers the worker's two lock checks, polls the lock, and
 * commits without checkpointing (wal_autocheckpoint 0): the worker checkpoints after each of its
 * write transactions and once more after publishing, which also copies this thread's frames. The
 * snapshot is rebuilt before that last checkpoint because the build holds a read transaction for
 * about a second, which stops any checkpoint from copying the frames written meanwhile; built
 * after the run, the first commit of this thread after it would copy them all at once.
 */
/** A started worker run, and a promise that resolves (never rejects) once its result settled. */
interface RunningWorker {
  run: RecomputeWorkerRun;
  settled: Promise<unknown>;
}

/** Whether `settled` resolves within `ms`. */
async function settlesWithin(settled: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([settled.then(() => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export class RecomputeRunner {
  private readonly options: RecomputeRunnerOptions;
  private current: RunningWorker | null = null;
  private closed = false;

  constructor(options: RecomputeRunnerOptions) {
    this.options = options;
  }

  get running(): boolean {
    return this.current !== null;
  }

  /** Run one recompute; resolves after it is published. Rejects when it failed or was stopped. */
  async run(context: RecomputeContext): Promise<RecomputeResult> {
    if (this.closed) throw new Error("recompute runner is closed (the app is shutting down)");
    if (this.current) throw new Error("a recompute is already running in this process; every caller must hold the compute lock");
    const attemptAt = new Date().toISOString();
    let outcome: RecomputeWorkerResult;
    try {
      outcome = await this.runWorker(context);
    } catch (error) {
      this.recordFailure(attemptAt, context.trigger, error);
      throw error;
    }
    try {
      console.log(
        recomputeLogLine(outcome.result, {
          trigger: context.trigger,
          worker_start_ms: outcome.workerStartMs,
          worker_heap_peak_mb: outcome.heapPeakMb
        })
      );
      (this.options.afterPublished ?? afterRecomputePublished)(this.options.db);
    } catch (error) {
      this.options.logger.error(
        { err: error, trigger: context.trigger },
        "the recompute was published, but clearing the in-memory response caches or starting the Cloudflare purge after it failed"
      );
    }
    // Usually a no-op (rebuilt before publishing); covers a fetcher that committed since.
    void this.options.snapshotWarmer?.refreshInBackground("recompute");
    return outcome.result;
  }

  /**
   * Start the worker and wait for its result, at most deadlineMs (stopAfterDeadline); this
   * thread's autocheckpoint is off meanwhile.
   */
  private async runWorker(context: RecomputeContext): Promise<RecomputeWorkerResult> {
    let poll: NodeJS.Timeout | undefined;
    this.options.db.pragma("wal_autocheckpoint = 0");
    try {
      const run = (this.options.startWorker ?? startRecomputeWorker)(this.options.dbPath, {
        trigger: context.trigger,
        verify: (stage) => this.verify(stage, context),
        writeBudgetMs: this.options.pacing?.writeBudgetMs ?? pacedWriteBudgetMs,
        pauseMs: this.options.pacing?.pauseMs ?? pacedWritePauseMs,
        resourceLimits: recomputeWorkerResourceLimits,
        ...(this.options.failWith === undefined ? {} : { failWith: this.options.failWith })
      });
      const current: RunningWorker = { run, settled: run.result.catch(() => undefined) };
      this.current = current;
      const clock = this.options.clock ?? (() => performance.now());
      const deadlineMs = this.options.deadlineMs ?? recomputeDeadlineMs;
      const deadlineAt = clock() + deadlineMs;
      const deadlinePassed = new Promise<true>((resolve) => {
        poll = setInterval(() => {
          if (context.lock.lost) run.stop("lock-lost");
          if (clock() >= deadlineAt) resolve(true);
        }, this.options.lostLockPollMs ?? 250);
        poll.unref();
      });
      const timedOut = await Promise.race([current.settled.then(() => false), deadlinePassed]);
      clearInterval(poll);
      return timedOut ? await this.stopAfterDeadline(current, deadlineMs) : await run.result;
    } finally {
      clearInterval(poll);
      this.current = null;
      if (this.options.db.open) this.options.db.pragma(`wal_autocheckpoint = ${walAutocheckpointPages}`);
    }
  }

  /**
   * The run had no result within its deadline: ask the worker to stop, terminate it if it is still
   * running after stopGraceMs, and reject with RecomputeStoppedError "deadline" (run() records it
   * as a failure). A worker that has not exited stopGraceMs after the termination is left behind
   * and the run still rejects: its stop flag is set, so it can publish nothing. A run that
   * published before the stop reached it resolves as usual.
   */
  private async stopAfterDeadline(current: RunningWorker, deadlineMs: number): Promise<RecomputeWorkerResult> {
    const graceMs = this.options.stopGraceMs ?? recomputeStopGraceMs;
    current.run.stop("deadline");
    let ending = "asked to stop";
    let exited = await settlesWithin(current.settled, graceMs);
    if (!exited) {
      ending = `terminated after ${graceMs} ms`;
      void current.run.terminate().catch(() => undefined);
      exited = await settlesWithin(current.settled, graceMs);
      if (!exited) ending += `, and had not exited ${graceMs} ms later`;
    }
    const detail = `no result within ${deadlineMs} ms; the worker was ${ending}; nothing was published`;
    if (!exited) throw new RecomputeStoppedError("deadline", detail);
    try {
      return await current.run.result;
    } catch (error) {
      throw new RecomputeStoppedError("deadline", detail, { cause: error });
    }
  }

  /** The worker's lock check; before publishing, the market snapshot is rebuilt first (see the class comment). */
  private async verify(stage: VerifyStage, context: RecomputeContext): Promise<boolean> {
    if (stage === "publish") await this.options.snapshotWarmer?.refreshInBackground("recompute");
    return context.lock.verify();
  }

  /**
   * Stop a running recompute (shutdown); nothing is published. The worker sees the stop at its
   * next check and exits; one still running after stopGraceMs is terminated. It is not terminated
   * at once: a worker terminated inside a SQLite call that then fails (its wait for the write
   * lock returning SQLITE_BUSY) aborts the whole process with a V8 fatal error.
   */
  async close(): Promise<void> {
    this.closed = true;
    const current = this.current;
    if (!current) return;
    current.run.stop("shutdown");
    const stoppedByItself = await settlesWithin(current.settled, this.options.stopGraceMs ?? recomputeStopGraceMs);
    if (!stoppedByItself) await current.run.terminate();
    await current.settled;
  }

  private recordFailure(attemptAt: string, trigger: string, error: unknown): void {
    if (error instanceof RecomputeStoppedError && error.reason === "shutdown") {
      this.options.logger.warn({ err: error, trigger }, "recompute stopped by shutdown; nothing was published and compute stays marked dirty");
      return;
    }
    this.options.logger.error(
      { err: error, trigger },
      "recompute failed; nothing was published, compute stays marked dirty and the next compute-debounced tick retries"
    );
    try {
      recordComputeFailure(this.options.db, attemptAt, trigger, error);
    } catch (recordError) {
      this.options.logger.error({ err: recordError, trigger }, "could not record the recompute failure in kv compute_status");
    }
  }
}
