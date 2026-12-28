import path from "node:path";
import cron, { type ScheduledTask as CronTask, type TaskContext, type TaskOptions } from "node-cron";
import { computeDebounceMs, dataDir, loadConfig } from "../config.js";
import { countRows, type Db } from "../db.js";
import { recomputeAndPersist } from "../calc/ratio.js";
import { fetchAdjustedPrices } from "../fetchers/esi-adjusted-prices.js";
import { fetchContracts } from "../fetchers/esi-contracts.js";
import { fetchHistory } from "../fetchers/esi-history.js";
import { countOutstandingKillmailDays, fetchKillmails } from "../fetchers/killmails.js";
import { fetchLpOffers } from "../fetchers/esi-lp.js";
import { fetchPrices } from "../fetchers/esi-prices.js";
import { calcNeedsRefresh, clearComputeDirtyIfUnchanged, markComputeDirty, readComputeDirty, readKvString } from "../lib/compute-generation.js";
import { RefreshLockLostError, tryAcquireRefreshLock, withRefreshLock, type RefreshLockOwner } from "../lib/refresh-lock.js";
import { errorMessage } from "../lib/parse.js";
import {
  importSde,
  refreshSde,
  runRecordedSdeRefresh,
  type SdeImportRunOptions,
  type SdeImportSummary,
  type SdeRefreshResult
} from "../fetchers/sde.js";
import type { OpenSdeArchiveOptions } from "../fetchers/sde-archive.js";
import { sdeImportWorkerPreparer } from "../fetchers/sde-import-worker.js";
import { readSdeRefreshStatus, type SdeRefreshStatus } from "../lib/sde-refresh-status.js";
import { purgeMissionsAgentsEdge } from "../lib/cloudflare-purge.js";
import { createSchedulerLogger, runLoggedJob, type SchedulerLogger } from "./scheduler-log.js";
import {
  catchUpDecision,
  cronMissedExecutionToleranceMs,
  fetcherSchedule,
  lateStartLogThresholdMs,
  maintenanceSchedule,
  sdeRefreshCatchUp,
  snapshotCatchUp,
  type CatchUpDecision,
  type FetcherRunState,
  type MaintenanceJob,
  type ScheduledFetcher
} from "./schedule.js";
import { pruneOldKillmails, type KillmailRetentionOptions, type KillmailRetentionResult } from "./killmail-retention.js";
import { computeLockDir, type RecomputeContext } from "./recompute.js";
import { readBackupStatus, runSnapshot } from "./snapshot.js";

interface ScheduledTask {
  stop(): void;
  destroy?(): void;
}

interface SchedulerHandle {
  stop(): void;
  waitForIdle(): Promise<void>;
}

interface SafeCronOptions {
  lock?: {
    lockDir?: string;
    /** Heartbeat interval of the job's lock (refresh-lock.ts default 30 s); tests shorten it. */
    heartbeatMs?: number;
  };
}

type PriceTier = "hot" | "cold";

/**
 * A recompute run by the scheduler: the app's runs it on a worker thread (RecomputeRunner.run),
 * so the returned promise is pending while the HTTP thread keeps serving. Resolves to the
 * number of calc rows. The caller holds the compute lock (`context.lock`).
 */
export type SchedulerRecompute = (db: Db, context: RecomputeContext) => number | Promise<number>;

/** In-process recompute (tests and tools without a runner): blocks the calling thread for the whole run. */
const inProcessRecompute: SchedulerRecompute = (db, context) => recomputeAndPersist(db, { trigger: context.trigger });

interface StartupWarmupDeps {
  importSde(db: Db): Promise<unknown>;
  fetchLpOffers(db: Db): Promise<number>;
  fetchPrices(db: Db, tier: PriceTier): Promise<number>;
  fetchAdjustedPrices(db: Db): Promise<number>;
  fetchHistory(db: Db): Promise<number>;
  recomputeAndPersist: SchedulerRecompute;
}

interface StartupWarmupOptions {
  /**
   * Directory holding the per-job scheduler locks (dataDir in production). Each warmup fetch
   * takes the same lock as that fetcher's scheduled run and the catch-up, so the three never
   * run the same fetcher at once.
   */
  lockRoot: string;
  deps?: StartupWarmupDeps;
  nowMs?: number;
  logger?: SchedulerLogger;
  /** Heartbeat interval of the fetcher locks (refresh-lock.ts default 30 s); tests shorten it. */
  lockHeartbeatMs?: number;
}

interface StartupWarmupResult {
  ran: string[];
  /** Warmup fetches, and the warmup compute, left to the run that held their lock. */
  skipped: string[];
  recomputedRows: number | null;
}

interface DebouncedComputeOptions {
  debounceMs?: number;
  lockDir?: string;
  nowMs?: number;
  /** The recompute: startScheduler passes the worker runner's; without one it runs in-process. */
  recomputeAndPersist?: SchedulerRecompute;
  /** Heartbeat interval of the compute lock (refresh-lock.ts default 30 s); tests shorten it. */
  lockHeartbeatMs?: number;
}

const fetcherFreshnessMs = {
  "esi-lp": 48 * 60 * 60 * 1000,
  "esi-prices-hot": 30 * 60 * 1000,
  "esi-prices-cold": 2 * 60 * 60 * 1000,
  // CCP recalculates adjusted prices roughly daily; a 48h window tolerates one
  // missed run before health/warmup treats the job-cost basis as stale.
  "esi-adjusted-prices": 48 * 60 * 60 * 1000,
  "esi-history": 48 * 60 * 60 * 1000
} as const;

const defaultStartupWarmupDeps: StartupWarmupDeps = {
  importSde,
  fetchLpOffers,
  fetchPrices,
  fetchAdjustedPrices,
  fetchHistory,
  recomputeAndPersist: inProcessRecompute
};

function hasRankedHotTypes(db: Db): boolean {
  const row = db.prepare("SELECT COUNT(*) AS count FROM prices WHERE rank_hot IS NOT NULL").get() as { count: number };
  return row.count > 0;
}

function hasSdeImport(db: Db): boolean {
  const row = db.prepare("SELECT 1 FROM source_imports WHERE source='ccp-jsonl-sde'").get();
  return row !== undefined;
}

function fetcherNeedsWarmup(db: Db, name: keyof typeof fetcherFreshnessMs, nowMs: number): boolean {
  const row = db.prepare("SELECT last_success FROM fetcher_status WHERE name=?").get(name) as
    | { last_success: string | null }
    | undefined;
  if (!row?.last_success) return true;
  const lastSuccessMs = Date.parse(row.last_success);
  return !Number.isFinite(lastSuccessMs) || nowMs - lastSuccessMs > fetcherFreshnessMs[name];
}

/** How the scheduler runs each fetcher it owns. */
const fetcherRunners: Record<ScheduledFetcher, (db: Db) => Promise<unknown>> = {
  "esi-prices-hot": (db) => fetchPrices(db, "hot"),
  "esi-prices-cold": (db) => fetchPrices(db, "cold"),
  "esi-lp": (db) => fetchLpOffers(db),
  "esi-adjusted-prices": (db) => fetchAdjustedPrices(db),
  "esi-history": (db) => fetchHistory(db),
  killmails: (db) => fetchKillmails(db),
  "esi-contracts": (db) => fetchContracts(db)
};

function parseTimestampMs(value: string | null | undefined, column: string, name: string): number | null {
  if (value === null || value === undefined) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`fetcher_status.${column} for ${name} is not a timestamp: ${value}`);
  return ms;
}

function readFetcherRunState(db: Db, name: ScheduledFetcher, nowMs: number) {
  const row = db.prepare("SELECT last_success, last_error_at FROM fetcher_status WHERE name=?").get(name) as
    | { last_success: string | null; last_error_at: string | null }
    | undefined;
  return {
    lastSuccessMs: parseTimestampMs(row?.last_success, "last_success", name),
    lastErrorMs: parseTimestampMs(row?.last_error_at, "last_error_at", name),
    outstandingWork: name === "killmails" ? countOutstandingKillmailDays(db, nowMs) : 0
  };
}

export interface FetcherCatchUpOptions {
  /** Directory holding the per-job scheduler locks (dataDir in production). */
  lockRoot: string;
  /** Clock for the catch-up decision; tests pin it. */
  nowMs?: number;
  /** Replaces the real fetchers (tests). A due fetcher without a runner here uses the real one. */
  runners?: Partial<Record<ScheduledFetcher, (db: Db) => Promise<unknown>>>;
  logger?: SchedulerLogger;
  /** Heartbeat interval of the fetcher locks (refresh-lock.ts default 30 s); tests shorten it. */
  lockHeartbeatMs?: number;
  /** Called after each fetcher that ran successfully (startScheduler: refresh trending fits). */
  onFetcherRan?: (fetcher: ScheduledFetcher) => void;
}

export interface FetcherCatchUpRun {
  fetcher: ScheduledFetcher;
  decision: CatchUpDecision;
  outcome: "ran" | "failed" | "skipped-lock-busy";
}

/**
 * Log a catch-up that found the lock of a due `job` held. When the holder is the job's own
 * scheduled run (lock job `scheduler:<job>`, runScheduledJob), that run is still going and will
 * settle what the catch-up found due: the line reads reason scheduled_run_in_progress, without
 * `due`, so it does not read as a missed slot or a failure. The 12:25 catch-up meets the 12:17
 * history run every day (schedule.ts). Any other holder (the startup warmup, a manual command) is
 * logged as refresh_lock_busy with the due reason.
 */
function logCatchUpLockBusy(
  logger: SchedulerLogger | undefined,
  job: string,
  decision: CatchUpDecision,
  owner: RefreshLockOwner | null
): void {
  const scheduledRunInProgress = owner?.job === `scheduler:${job}`;
  logger?.write({
    component: "scheduler",
    job: "fetcher-catch-up",
    event: "catch_up_skip",
    fetcher: job,
    ...(scheduledRunInProgress ? { reason: "scheduled_run_in_progress" } : { reason: "refresh_lock_busy", due: decision.reason }),
    lock_owner: publicLockOwner(owner)
  });
}

/**
 * Hourly catch-up for the fetchers that run once a day (see schedule.ts for the rules). A due
 * fetcher runs under the same per-job lock as its scheduled run, so the two never overlap: if
 * the scheduled run is still going, the catch-up skips it. One fetcher failing does not stop
 * the others; the first error is rethrown at the end so the scheduler log records the catch-up
 * as failed (each fetcher has already recorded its own failure in fetcher_status).
 */
export async function runFetcherCatchUp(db: Db, options: FetcherCatchUpOptions): Promise<FetcherCatchUpRun[]> {
  const nowMs = options.nowMs ?? Date.now();
  const runs: FetcherCatchUpRun[] = [];
  const errors: unknown[] = [];

  for (const entry of fetcherSchedule) {
    const decision = catchUpDecision(entry.catchUp, readFetcherRunState(db, entry.job, nowMs), nowMs);
    if (!decision.due) continue;

    const lock = await tryAcquireRefreshLock({
      job: `scheduler:fetcher-catch-up:${entry.job}`,
      lockDir: jobLockDir(options.lockRoot, entry.job),
      ...(options.lockHeartbeatMs === undefined ? {} : { heartbeatMs: options.lockHeartbeatMs })
    });
    if (!lock.acquired) {
      logCatchUpLockBusy(options.logger, entry.job, decision, lock.owner);
      runs.push({ fetcher: entry.job, decision, outcome: "skipped-lock-busy" });
      continue;
    }

    options.logger?.write({
      component: "scheduler",
      job: "fetcher-catch-up",
      event: "catch_up_run",
      fetcher: entry.job,
      due: decision.reason,
      ...(decision.slot ? { slot: decision.slot } : {})
    });
    try {
      await (options.runners?.[entry.job] ?? fetcherRunners[entry.job])(db);
      if (entry.marksComputeDirty) markComputeDirty(db, entry.job);
      // Another process took the fetcher's lock while it ran (refresh-lock.ts logged lock_lost):
      // the run was not exclusive, so it counts as failed, as in runScheduledJob.
      if (lock.lock.lost) throw new RefreshLockLostError(`scheduler:fetcher-catch-up:${entry.job}`);
      runs.push({ fetcher: entry.job, decision, outcome: "ran" });
      options.onFetcherRan?.(entry.job);
    } catch (error) {
      errors.push(error);
      runs.push({ fetcher: entry.job, decision, outcome: "failed" });
    } finally {
      lock.lock.release();
    }
  }

  if (errors.length > 0) throw errors[0];
  return runs;
}

interface WarmupStep {
  name: keyof typeof fetcherFreshnessMs & ScheduledFetcher;
  table: string;
  run: () => Promise<unknown>;
  // Overrides the default "presence table empty || fetcher stale" check (prices guards two tables).
  needs?: () => boolean;
}

/**
 * Run one warmup fetch under the fetcher's scheduler lock. Returns false, after logging, when a
 * scheduled run or the catch-up already holds it: that run is doing the same fetch and marks
 * compute dirty when it finishes.
 */
async function runWarmupFetch(options: StartupWarmupOptions, name: ScheduledFetcher, run: () => Promise<unknown>): Promise<boolean> {
  const lock = await tryAcquireRefreshLock({
    job: `scheduler:startup-warmup:${name}`,
    lockDir: jobLockDir(options.lockRoot, name),
    ...(options.lockHeartbeatMs === undefined ? {} : { heartbeatMs: options.lockHeartbeatMs })
  });
  if (!lock.acquired) {
    options.logger?.write({
      component: "scheduler",
      job: "startup-warmup",
      event: "warmup_skip",
      fetcher: name,
      reason: "refresh_lock_busy",
      lock_owner: publicLockOwner(lock.owner)
    });
    return false;
  }
  try {
    await run();
    // A lock taken over while the fetch ran fails the warmup, as in runScheduledJob.
    if (lock.lock.lost) throw new RefreshLockLostError(`scheduler:startup-warmup:${name}`);
    return true;
  } finally {
    lock.lock.release();
  }
}

/**
 * The warmup's recompute, under the compute lock like every other. It marks compute dirty first,
 * so that if the lock is busy (a debounced run is going, which may predate the data the warmup
 * just fetched) or this run fails, the next compute-debounced tick computes. Returns the number of
 * calc rows, or null when it skipped.
 */
async function runWarmupCompute(db: Db, options: StartupWarmupOptions, recompute: SchedulerRecompute, nowMs: number): Promise<number | null> {
  markComputeDirty(db, "startup-warmup", new Date(nowMs));
  const lock = await tryAcquireRefreshLock({
    job: "scheduler:startup-warmup:compute",
    lockDir: computeLockDir(options.lockRoot),
    ...(options.lockHeartbeatMs === undefined ? {} : { heartbeatMs: options.lockHeartbeatMs })
  });
  if (!lock.acquired) {
    options.logger?.write({
      component: "scheduler",
      job: "startup-warmup",
      event: "warmup_skip",
      fetcher: "compute",
      reason: "refresh_lock_busy",
      lock_owner: publicLockOwner(lock.owner)
    });
    return null;
  }
  try {
    const observed = readComputeDirty(db);
    const rows = await recompute(db, { trigger: "startup-warmup", lock: lock.lock });
    if (lock.lock.lost) throw new RefreshLockLostError("scheduler:startup-warmup:compute");
    if (observed) clearComputeDirtyIfUnchanged(db, observed.seq);
    return rows;
  } finally {
    lock.lock.release();
  }
}

export async function runStartupWarmup(db: Db, options: StartupWarmupOptions): Promise<StartupWarmupResult> {
  const deps = options.deps ?? defaultStartupWarmupDeps;
  const nowMs = options.nowMs ?? Date.now();
  const ran: string[] = [];
  const skipped: string[] = [];
  let recomputeNeeded = countRows(db, "calc") === 0 || calcNeedsRefresh(db);
  let recomputedRows: number | null = null;

  if (!hasSdeImport(db) || countRows(db, "corporations") === 0 || countRows(db, "types") === 0) {
    await deps.importSde(db);
    ran.push("import-sde");
    recomputeNeeded = true;
  }

  const warmupSteps: WarmupStep[] = [
    { name: "esi-lp", table: "offers", run: () => deps.fetchLpOffers(db) },
    {
      name: "esi-prices-cold",
      table: "prices",
      run: () => deps.fetchPrices(db, "cold"),
      needs: () =>
        countRows(db, "prices") === 0 ||
        countRows(db, "prices_book") === 0 ||
        fetcherNeedsWarmup(db, "esi-prices-cold", nowMs)
    },
    { name: "esi-adjusted-prices", table: "adjusted_prices", run: () => deps.fetchAdjustedPrices(db) },
    { name: "esi-history", table: "history", run: () => deps.fetchHistory(db) }
  ];

  for (const step of warmupSteps) {
    const needs = step.needs ?? (() => countRows(db, step.table) === 0 || fetcherNeedsWarmup(db, step.name, nowMs));
    if (!needs()) continue;
    if (await runWarmupFetch(options, step.name, step.run)) {
      ran.push(step.name);
      recomputeNeeded = true;
    } else {
      skipped.push(step.name);
    }
  }

  const compute = async (): Promise<void> => {
    const rows = await runWarmupCompute(db, options, deps.recomputeAndPersist, nowMs);
    if (rows === null) {
      skipped.push("compute");
      return;
    }
    recomputedRows = rows;
    ran.push("compute");
  };

  if (recomputeNeeded) await compute();

  if (hasRankedHotTypes(db) && fetcherNeedsWarmup(db, "esi-prices-hot", nowMs)) {
    if (await runWarmupFetch(options, "esi-prices-hot", () => deps.fetchPrices(db, "hot"))) {
      ran.push("esi-prices-hot");
      await compute();
    } else {
      skipped.push("esi-prices-hot");
    }
  }

  return { ran, skipped, recomputedRows };
}

export function safeCron(
  logger: SchedulerLogger,
  inFlight: Set<Promise<void>>,
  job: string,
  action: () => Promise<unknown> | unknown,
  options: SafeCronOptions = {}
): () => Promise<void> {
  return async () => {
    let run: Promise<void>;
    run = runScheduledJob(logger, job, action, options)
      .then(() => undefined)
      .catch(() => undefined)
      .finally(() => {
        inFlight.delete(run);
      });
    inFlight.add(run);
    await run;
  };
}

/** The lock directory a scheduled job and the catch-up share for `job`. */
export function jobLockDir(lockRoot: string, job: string): string {
  return path.join(lockRoot, `scheduler-${job.replace(/[^a-z0-9_-]/gi, "_")}.lock`);
}

function perJobLockDir(job: string, explicitLockDir?: string): string {
  // If the caller provided an explicit path, honour it; otherwise derive a
  // per-job lock directory under dataDir so concurrent jobs never block each
  // other on a single shared lock.
  return explicitLockDir ?? jobLockDir(dataDir, job);
}

async function runScheduledJob(
  logger: SchedulerLogger,
  job: string,
  action: () => Promise<unknown> | unknown,
  options: SafeCronOptions
): Promise<unknown> {
  if (!options.lock) return runLoggedJob(logger, job, action);

  const lockDir = perJobLockDir(job, options.lock.lockDir);
  const result = await tryAcquireRefreshLock({
    job: `scheduler:${job}`,
    lockDir,
    ...(options.lock.heartbeatMs === undefined ? {} : { heartbeatMs: options.lock.heartbeatMs })
  });
  if (!result.acquired) {
    logger.write({
      component: "scheduler",
      job,
      event: "skip",
      reason: "refresh_lock_busy",
      lock_owner: publicLockOwner(result.owner)
    });
    return undefined;
  }

  try {
    return await runLoggedJob(logger, job, async () => {
      const value = await action();
      // Another process took the job's lock while it ran (refresh-lock.ts logged lock_lost):
      // the run was not exclusive, so it is logged as failed.
      if (result.lock.lost) throw new RefreshLockLostError(`scheduler:${job}`);
      return value;
    });
  } finally {
    result.lock.release();
  }
}

function publicLockOwner(owner: RefreshLockOwner | null): Omit<RefreshLockOwner, "token"> | null {
  if (!owner) return null;
  const { token: _token, ...publicOwner } = owner;
  return publicOwner;
}

export async function runDebouncedCompute(db: Db, options: DebouncedComputeOptions = {}): Promise<number | null> {
  const debounce = options.debounceMs ?? computeDebounceMs();
  const nowMs = options.nowMs ?? Date.now();
  const dirty = readComputeDirty(db);
  if (!dirty) return null;
  const dirtySinceMs = Date.parse(dirty.since);
  if (!Number.isFinite(dirtySinceMs) || nowMs - dirtySinceMs < debounce) return null;

  const result = await tryAcquireRefreshLock({
    job: "scheduler:compute-debounced",
    lockDir: options.lockDir ?? computeLockDir(dataDir),
    ...(options.lockHeartbeatMs === undefined ? {} : { heartbeatMs: options.lockHeartbeatMs })
  });
  if (!result.acquired) return null;

  try {
    // Read before the run starts: a markComputeDirty during the run (a fetcher finishing) moves the
    // seq past this one, so the clear below keeps the mark and the next tick computes again.
    const observed = readComputeDirty(db);
    if (!observed) return null;
    const observedSinceMs = Date.parse(observed.since);
    if (!Number.isFinite(observedSinceMs) || nowMs - observedSinceMs < debounce) return null;
    // The last dirty reason (the fetcher that ran), recorded in kv compute_status.
    const trigger = readKvString(db, "compute_dirty_reason") ?? "compute-debounced";
    const count = await (options.recomputeAndPersist ?? inProcessRecompute)(db, { trigger, lock: result.lock });
    // A lock taken over while the compute ran fails the run, as in runScheduledJob, and leaves
    // compute marked dirty so the next run computes again under its own lock.
    if (result.lock.lost) throw new RefreshLockLostError("scheduler:compute-debounced");
    clearComputeDirtyIfUnchanged(db, observed.seq);
    return count;
  } finally {
    result.lock.release();
  }
}

export interface SnapshotCatchUpOptions {
  /** Directory holding the per-job scheduler locks (dataDir in production). */
  lockRoot: string;
  nowMs?: number;
  logger?: SchedulerLogger;
  /** Replaces the real backup (tests). */
  run?: () => Promise<unknown>;
  /** Heartbeat interval of the snapshot lock (refresh-lock.ts default 30 s); tests shorten it. */
  lockHeartbeatMs?: number;
}

/** What the hourly catch-up did about a daily maintenance job (the backup, the SDE check). */
export interface MaintenanceCatchUpOutcome {
  decision: CatchUpDecision;
  outcome: "not-due" | "ran" | "skipped-lock-busy";
}

export type SnapshotCatchUpOutcome = MaintenanceCatchUpOutcome;

function parseStatusTimestampMs(value: string | null, key: string, field: string): number | null {
  if (value === null) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`${key}.${field} is not a timestamp: ${value}`);
  return ms;
}

interface MaintenanceCatchUpLockOptions {
  lockRoot: string;
  logger?: SchedulerLogger;
  lockHeartbeatMs?: number;
}

/**
 * Run a due daily maintenance job from the hourly catch-up, under the job's own lock (the one its
 * scheduled run takes, scheduler-<job>.lock), so the two never overlap. A lock taken over while
 * the job ran fails it, as in runScheduledJob.
 */
async function runMaintenanceCatchUp(
  job: "snapshot" | "sde-refresh",
  decision: CatchUpDecision,
  options: MaintenanceCatchUpLockOptions,
  run: () => Promise<unknown>
): Promise<MaintenanceCatchUpOutcome> {
  if (!decision.due) return { decision, outcome: "not-due" };
  const lockJob = `scheduler:${job}-catch-up`;
  const lock = await tryAcquireRefreshLock({
    job: lockJob,
    // For sde-refresh this is sdeRefreshLockDir, which `npm run refresh-sde` also takes.
    lockDir: jobLockDir(options.lockRoot, job),
    ...(options.lockHeartbeatMs === undefined ? {} : { heartbeatMs: options.lockHeartbeatMs })
  });
  if (!lock.acquired) {
    logCatchUpLockBusy(options.logger, job, decision, lock.owner);
    return { decision, outcome: "skipped-lock-busy" };
  }
  options.logger?.write({
    component: "scheduler",
    job: "fetcher-catch-up",
    event: "catch_up_run",
    fetcher: job,
    due: decision.reason,
    ...(decision.slot ? { slot: decision.slot } : {})
  });
  try {
    await run();
    if (lock.lock.lost) throw new RefreshLockLostError(lockJob);
    return { decision, outcome: "ran" };
  } finally {
    lock.lock.release();
  }
}

/**
 * Rerun the daily backup when its last attempt failed, no backup was ever recorded, or the 11:51
 * slot passed without a successful one (app down or restarting then). Runs inside the hourly
 * fetcher-catch-up under the snapshot job's own lock, so it never overlaps the scheduled run.
 * A failing backup is retried every hour and stays reported by /api/health until one succeeds.
 */
export async function runSnapshotCatchUp(db: Db, dbPath: string, options: SnapshotCatchUpOptions): Promise<SnapshotCatchUpOutcome> {
  const nowMs = options.nowMs ?? Date.now();
  const status = readBackupStatus(db);
  const decision = catchUpDecision(
    snapshotCatchUp,
    {
      lastSuccessMs: parseStatusTimestampMs(status?.last_success_at ?? null, "backup_status", "last_success_at"),
      lastErrorMs: parseStatusTimestampMs(status?.last_error_at ?? null, "backup_status", "last_error_at"),
      outstandingWork: 0
    },
    nowMs
  );
  return runMaintenanceCatchUp("snapshot", decision, options, options.run ?? (() => runSnapshot(db, dbPath)));
}

/**
 * SDE refresh failures that an hourly retry would repeat, so the catch-up leaves them to the next
 * 12:03 slot: "import" (the archive was in hand and was refused, and a retry reads the same
 * archive) and "check" (CCP's HEAD named a build older than the imported one; CCP changes what it
 * publishes after downtime, and the 12:03 slot follows that). A "download" failure is retried
 * hourly.
 */
const sdeRefreshStagesWaitingForSlot: ReadonlySet<SdeRefreshStatus["error_stage"]> = new Set<SdeRefreshStatus["error_stage"]>([
  "import",
  "check"
]);

/** The catch-up state of the SDE check from its kv sde_refresh_status record. */
export function sdeRefreshRunState(status: SdeRefreshStatus | null): FetcherRunState {
  return {
    lastSuccessMs: parseStatusTimestampMs(status?.last_success_at ?? null, "sde_refresh_status", "last_success_at"),
    lastErrorMs: parseStatusTimestampMs(status?.last_error_at ?? null, "sde_refresh_status", "last_error_at"),
    outstandingWork: 0,
    lastErrorWaitsForSlot: status !== null && sdeRefreshStagesWaitingForSlot.has(status.error_stage)
  };
}

export interface SdeRefreshCatchUpOptions {
  /** Directory holding the per-job scheduler locks (dataDir in production). */
  lockRoot: string;
  nowMs?: number;
  logger?: SchedulerLogger;
  /**
   * The refresh to run when due: startScheduler passes runSdeRefreshJob with its hooks. It must
   * record the attempt in kv sde_refresh_status (runRecordedSdeRefresh does).
   */
  run: () => Promise<unknown>;
  /** Heartbeat interval of the sde-refresh lock (refresh-lock.ts default 30 s); tests shorten it. */
  lockHeartbeatMs?: number;
}

/**
 * Rerun the daily SDE check when no attempt was ever recorded (the first start of this version:
 * one check within the hour, a HEAD only when the imported build is current), when the latest
 * attempt could not reach CCP or download the archive, or when the 12:03 slot passed without a
 * completed check. An attempt whose import was refused, or that found CCP naming an older build,
 * waits for the next 12:03 slot (sdeRefreshRunState). Runs under the sde-refresh job's own lock,
 * so it never overlaps the scheduled run or `npm run refresh-sde`.
 */
export async function runSdeRefreshCatchUp(db: Db, options: SdeRefreshCatchUpOptions): Promise<MaintenanceCatchUpOutcome> {
  const nowMs = options.nowMs ?? Date.now();
  const decision = catchUpDecision(sdeRefreshCatchUp, sdeRefreshRunState(readSdeRefreshStatus(db)), nowMs);
  return runMaintenanceCatchUp("sde-refresh", decision, options, options.run);
}

export interface HourlyCatchUpOptions {
  /** Directory holding the per-job scheduler locks (dataDir in production). */
  lockRoot: string;
  logger?: SchedulerLogger;
  nowMs?: number;
  /** Replace the real fetchers (tests); see FetcherCatchUpOptions.runners. */
  fetcherRunners?: FetcherCatchUpOptions["runners"];
  /** Replaces the real backup (tests). */
  snapshotRun?: SnapshotCatchUpOptions["run"];
  /** The SDE refresh job (startScheduler: runSdeRefreshJob with its hooks); see SdeRefreshCatchUpOptions.run. */
  sdeRefreshRun: SdeRefreshCatchUpOptions["run"];
  /** See FetcherCatchUpOptions.onFetcherRan. */
  onFetcherRan?: FetcherCatchUpOptions["onFetcherRan"];
}

export interface HourlyCatchUpResult {
  fetchers: FetcherCatchUpRun[];
  snapshot: SnapshotCatchUpOutcome;
  sdeRefresh: MaintenanceCatchUpOutcome;
}

/**
 * The hourly fetcher-catch-up job: the daily fetchers, then the daily backup, then the daily SDE
 * check. Each part runs even when an earlier one threw (ESI down must not also stop backups);
 * the first error is rethrown once all have run, so scheduler.log records the run as failed, and
 * each later error is logged here as catch_up_failed so it is not lost.
 */
export async function runHourlyCatchUp(db: Db, dbPath: string, options: HourlyCatchUpOptions): Promise<HourlyCatchUpResult> {
  const shared = {
    lockRoot: options.lockRoot,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs })
  };
  const errors: unknown[] = [];
  async function part<T>(name: string, run: () => Promise<T>): Promise<T | undefined> {
    try {
      return await run();
    } catch (error) {
      errors.push(error);
      if (errors.length > 1) {
        options.logger?.write({
          component: "scheduler",
          job: "fetcher-catch-up",
          event: "catch_up_failed",
          fetcher: name,
          error: errorMessage(error)
        });
      }
      return undefined;
    }
  }
  const fetchers = await part("fetchers", () =>
    runFetcherCatchUp(db, {
      ...shared,
      ...(options.fetcherRunners ? { runners: options.fetcherRunners } : {}),
      ...(options.onFetcherRan ? { onFetcherRan: options.onFetcherRan } : {})
    })
  );
  const snapshot = await part("snapshot", () =>
    runSnapshotCatchUp(db, dbPath, { ...shared, ...(options.snapshotRun ? { run: options.snapshotRun } : {}) })
  );
  const sdeRefresh = await part("sde-refresh", () => runSdeRefreshCatchUp(db, { ...shared, run: options.sdeRefreshRun }));
  if (errors.length > 0) throw errors[0];
  // No part threw, so each returned its result.
  return { fetchers: fetchers!, snapshot: snapshot!, sdeRefresh: sdeRefresh! };
}

/** node-cron's schedule(); a parameter of scheduleCron so tests can see the options a task gets. */
export type CronScheduleFn = (expression: string, task: (context: TaskContext) => unknown, options: TaskOptions) => CronTask;

/**
 * Register one cron task. node-cron drops a slot whose timer fires more than
 * missedExecutionTolerance late (default 1 s) and only console.warns about it, so the tolerance
 * is raised and both cases are written to scheduler.log with the job name: a start more than
 * lateStartLogThresholdMs after its slot as event "late", a dropped slot as event "missed".
 */
export function scheduleCron(
  logger: SchedulerLogger,
  job: string,
  expression: string,
  handler: () => Promise<void>,
  schedule: CronScheduleFn = cron.schedule
): CronTask {
  const task = schedule(
    expression,
    (context) => {
      const lateMs = Date.now() - context.date.getTime();
      if (lateMs > lateStartLogThresholdMs) {
        logger.write({ component: "scheduler", job, event: "late", slot: context.date.toISOString(), late_ms: lateMs });
      }
      return handler();
    },
    { name: job, timezone: "Etc/UTC", missedExecutionTolerance: cronMissedExecutionToleranceMs }
  );
  task.on("execution:missed", (context) => {
    logger.write({
      component: "scheduler",
      job,
      event: "missed",
      slot: context.date.toISOString(),
      late_ms: Date.now() - context.date.getTime()
    });
  });
  return task;
}

/**
 * Fetchers whose data the trending fits read (calc/trending-fits.ts): killmails, contracts, and
 * the cold price tier, which prices every fitted module (esi-prices fitMarketTypeIds) hourly.
 */
export const fitsTrendingInputFetchers: ReadonlySet<ScheduledFetcher> = new Set<ScheduledFetcher>([
  "killmails",
  "esi-contracts",
  "esi-prices-cold"
]);

export interface SchedulerHooks {
  /**
   * The data the trending fits read changed: `source` is the fetcher that ran, or
   * killmail-retention when it deleted killmails. Must not throw (FitsTrendingRefresher.refresh
   * records its own failures).
   */
  fitsTrendingInputsChanged?: (source: string) => void;
  /**
   * The data the leaderboard reads changed (a fetcher that marks compute dirty ran, or the SDE
   * refresh imported): index.ts rebuilds the market snapshot off the request path. Must not throw.
   */
  computeInputsChanged?: (source: string) => void;
  /**
   * How the debounced job and the startup warmup recompute. index.ts passes RecomputeRunner.run,
   * which computes on a worker thread; without it the recompute runs in-process and blocks the
   * thread for its whole run (5 s on a production copy).
   */
  recompute?: SchedulerRecompute;
}

const computeDirtyFetchers: ReadonlySet<ScheduledFetcher> = new Set(
  fetcherSchedule.filter((entry) => entry.marksComputeDirty).map((entry) => entry.job)
);

/** Tell `hooks` that `fetcher` ran successfully: the trending fits and the market snapshot follow their inputs. */
function reportFetcherRan(hooks: SchedulerHooks, fetcher: ScheduledFetcher): void {
  if (fitsTrendingInputFetchers.has(fetcher)) hooks.fitsTrendingInputsChanged?.(fetcher);
  if (computeDirtyFetchers.has(fetcher)) hooks.computeInputsChanged?.(fetcher);
}

/** One scheduled fetcher run: fetch, mark compute dirty when the calc reads its data, report it. */
export async function runScheduledFetcher(
  db: Db,
  entry: { job: ScheduledFetcher; marksComputeDirty: boolean },
  hooks: SchedulerHooks,
  runner: (db: Db) => Promise<unknown> = fetcherRunners[entry.job]
): Promise<void> {
  await runner(db);
  if (entry.marksComputeDirty) markComputeDirty(db, entry.job);
  reportFetcherRan(hooks, entry.job);
}

/**
 * The sde-refresh job, run at 12:03 and by the hourly catch-up. The attempt is recorded in kv
 * sde_refresh_status (runRecordedSdeRefresh), which /api/health reports and the catch-up reads. On
 * import, mark the compute generation dirty so the debounced recompute picks up new
 * types/blueprints/corp data, report it (the market snapshot follows), and purge the
 * missions/agents edge (best-effort) so SDE-driven agent/mission changes go live without waiting
 * on the 24h backstop TTL. A cheap HEAD gates the ~100MB download.
 */
export async function runSdeRefreshJob(
  db: Db,
  hooks: SchedulerHooks,
  refresh: (db: Db) => Promise<SdeRefreshResult> = refreshSde
): Promise<SdeRefreshResult> {
  const result = await runRecordedSdeRefresh(db, refresh);
  if (result.imported) {
    markComputeDirty(db, "sde-refresh");
    hooks.computeInputsChanged?.("sde-refresh");
    await purgeMissionsAgentsEdge(db, loadConfig().appUrl).catch(() => undefined);
  }
  return result;
}

export interface SchedulerSdeJobs {
  /** The 12:03 sde-refresh job, which the hourly catch-up also runs. */
  refreshJob: () => Promise<SdeRefreshResult>;
  /** The startup warmup's import, when no SDE has been imported yet. */
  warmupImport: (db: Db) => Promise<SdeImportSummary>;
}

/**
 * The SDE jobs startScheduler runs. Both read, parse and compare the archive on a worker thread
 * (sde-import-worker.ts) against the database file at `dbPath`, so the HTTP thread runs only the
 * transaction that writes the changed rows. `archive` sets where the archive comes from (tests);
 * startScheduler passes none, so the archive is CCP's latest or the cached copy of it.
 */
export function schedulerSdeJobs(db: Db, dbPath: string, hooks: SchedulerHooks, archive: OpenSdeArchiveOptions = {}): SchedulerSdeJobs {
  const sdeImport: SdeImportRunOptions = { ...archive, prepare: sdeImportWorkerPreparer(dbPath) };
  return {
    refreshJob: () => runSdeRefreshJob(db, hooks, (database) => refreshSde(database, sdeImport)),
    warmupImport: (database) => importSde(database, sdeImport)
  };
}

/**
 * The lock the 12:03 sde-refresh run, its hourly catch-up and `npm run refresh-sde` share: the
 * job's scheduler lock, scheduler-sde-refresh.lock under `lockRoot` (dataDir in production).
 */
export function sdeRefreshLockDir(lockRoot: string): string {
  return jobLockDir(lockRoot, "sde-refresh");
}

export interface CliSdeRefreshOptions {
  /** Directory holding the sde-refresh lock (sdeRefreshLockDir): dataDir for `npm run refresh-sde`. */
  lockRoot: string;
  /** How long to wait for a scheduled or catch-up check that holds the lock before giving up. */
  waitMs: number;
  /** How often to retry the lock while waiting (refresh-lock.ts default otherwise). */
  pollMs?: number;
  /** Replaces the real refresh (tests). */
  refresh?: (db: Db) => Promise<SdeRefreshResult>;
}

/**
 * `npm run refresh-sde`: one SDE refresh, recorded in kv sde_refresh_status, under the sde-refresh
 * job's own lock. Without it a manual run could overlap the 12:03 run or the hourly catch-up: both
 * would download about 100 MB and import at once, and whichever finished last would write the kv
 * record, so the loser of the two imports could leave sde_refresh_failed raised after the other
 * one succeeded. It waits up to `waitMs` for a running check, then fails with
 * RefreshLockBusyError naming the holder. While it holds the lock, the catch-up logs catch_up_skip
 * with reason refresh_lock_busy.
 */
export async function runCliSdeRefresh(db: Db, options: CliSdeRefreshOptions): Promise<SdeRefreshResult> {
  return withRefreshLock(
    {
      job: "manual:refresh-sde",
      lockDir: sdeRefreshLockDir(options.lockRoot),
      waitMs: options.waitMs,
      ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs })
    },
    () => runRecordedSdeRefresh(db, options.refresh ?? refreshSde)
  );
}

/** The killmail-retention job: prune, log the counts, and report a deletion (trending fits change). */
export async function runKillmailRetentionJob(
  db: Db,
  logger: SchedulerLogger,
  hooks: SchedulerHooks,
  options: KillmailRetentionOptions = {}
): Promise<KillmailRetentionResult> {
  const result = await pruneOldKillmails(db, options);
  logger.write({ component: "scheduler", job: "killmail-retention", event: "pruned", ...result });
  if (result.killmails_deleted > 0) hooks.fitsTrendingInputsChanged?.("killmail-retention");
  return result;
}

/**
 * Where startScheduler keeps its locks and its log, how it registers cron tasks, and where its SDE
 * jobs get the archive. index.ts sets none of them: the locks go under dataDir, the log is
 * scheduler.log under LOG_DIR, the tasks are node-cron's, and the archive is CCP's latest or the
 * cached copy of it. A test sets them to run the scheduler's jobs without the live data directory,
 * a cron timer or the network.
 */
export interface SchedulerEnvironment {
  /** Directory of the per-job locks (jobLockDir) and the compute lock. */
  lockRoot?: string;
  logger?: SchedulerLogger;
  /** Registers each cron task (scheduleCron's `schedule`). */
  schedule?: CronScheduleFn;
  /** Where the SDE jobs read the archive (schedulerSdeJobs's `archive`). */
  sdeArchive?: OpenSdeArchiveOptions;
}

export function startScheduler(db: Db, dbPath: string, hooks: SchedulerHooks = {}, environment: SchedulerEnvironment = {}): SchedulerHandle {
  const tasks: ScheduledTask[] = [];
  const lockRoot = environment.lockRoot ?? dataDir;
  const logger = environment.logger ?? createSchedulerLogger();
  const lockedJob = (job: string): SafeCronOptions => ({ lock: { lockDir: jobLockDir(lockRoot, job) } });
  const inFlight = new Set<Promise<void>>();
  // Aborted by stop(): long batched jobs (killmail-retention) finish their current batch and return.
  const stopping = new AbortController();
  const onFetcherRan = (fetcher: ScheduledFetcher): void => reportFetcherRan(hooks, fetcher);
  // SDE imports started here read, parse and compare the archive on a worker thread; the HTTP
  // thread runs only the transaction that writes the changed rows.
  const sdeJobs = schedulerSdeJobs(db, dbPath, hooks, environment.sdeArchive);

  for (const { cron: expression, job, marksComputeDirty } of fetcherSchedule) {
    tasks.push(
      scheduleCron(
        logger,
        job,
        expression,
        safeCron(logger, inFlight, job, () => runScheduledFetcher(db, { job, marksComputeDirty }, hooks), lockedJob(job)),
        environment.schedule
      )
    );
  }

  const maintenanceActions: Record<MaintenanceJob, { action: () => Promise<unknown> | unknown; locked: boolean }> = {
    // Not locked here: runDebouncedCompute takes the compute lock itself, after its debounce check.
    "compute-debounced": {
      action: () =>
        runDebouncedCompute(db, { lockDir: computeLockDir(lockRoot), ...(hooks.recompute ? { recomputeAndPersist: hooks.recompute } : {}) }),
      locked: false
    },
    "fetcher-catch-up": {
      action: () => runHourlyCatchUp(db, dbPath, { lockRoot, logger, onFetcherRan, sdeRefreshRun: sdeJobs.refreshJob }),
      locked: true
    },
    "killmail-retention": {
      action: () => runKillmailRetentionJob(db, logger, hooks, { signal: stopping.signal }),
      locked: true
    },
    "sde-refresh": { action: sdeJobs.refreshJob, locked: true },
    snapshot: {
      action: async () => {
        const result = await runSnapshot(db, dbPath);
        logger.write({ component: "scheduler", job: "snapshot", event: "backup", ...result });
        return result;
      },
      locked: true
    }
  };

  for (const { cron: expression, job } of maintenanceSchedule) {
    const { action, locked } = maintenanceActions[job];
    tasks.push(
      scheduleCron(logger, job, expression, safeCron(logger, inFlight, job, action, locked ? lockedJob(job) : {}), environment.schedule)
    );
  }

  const warmupDeps: StartupWarmupDeps = {
    ...defaultStartupWarmupDeps,
    importSde: sdeJobs.warmupImport,
    recomputeAndPersist: hooks.recompute ?? inProcessRecompute
  };
  void safeCron(
    logger,
    inFlight,
    "startup-warmup",
    () => runStartupWarmup(db, { lockRoot, logger, deps: warmupDeps }),
    lockedJob("startup-warmup")
  )();

  return {
    stop() {
      stopping.abort();
      for (const task of tasks) {
        task.stop();
        task.destroy?.();
      }
    },
    async waitForIdle() {
      await Promise.allSettled([...inFlight]);
    }
  };
}
