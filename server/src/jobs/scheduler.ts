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
import { clearComputeDirtyIfUnchanged, markComputeDirty, readComputeDirty } from "../lib/compute-generation.js";
import { tryAcquireRefreshLock, type RefreshLockOwner } from "../lib/refresh-lock.js";
import { importSde, refreshSde } from "../fetchers/sde.js";
import { purgeMissionsAgentsEdge } from "../lib/cloudflare-purge.js";
import { createSchedulerLogger, runLoggedJob, type SchedulerLogger } from "./scheduler-log.js";
import {
  catchUpDecision,
  cronMissedExecutionToleranceMs,
  fetcherSchedule,
  lateStartLogThresholdMs,
  maintenanceSchedule,
  type CatchUpDecision,
  type MaintenanceJob,
  type ScheduledFetcher
} from "./schedule.js";
import { runSnapshot } from "./snapshot.js";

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
  };
}

type PriceTier = "hot" | "cold";

interface StartupWarmupDeps {
  importSde(db: Db): Promise<unknown>;
  fetchLpOffers(db: Db): Promise<number>;
  fetchPrices(db: Db, tier: PriceTier): Promise<number>;
  fetchAdjustedPrices(db: Db): Promise<number>;
  fetchHistory(db: Db): Promise<number>;
  recomputeAndPersist(db: Db): number;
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
}

interface StartupWarmupResult {
  ran: string[];
  /** Warmup fetches left to a scheduled run or the catch-up that held the fetcher's lock. */
  skipped: string[];
  recomputedRows: number | null;
}

interface DebouncedComputeOptions {
  debounceMs?: number;
  lockDir?: string;
  nowMs?: number;
  recomputeAndPersist?: (db: Db) => number;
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
  recomputeAndPersist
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
}

export interface FetcherCatchUpRun {
  fetcher: ScheduledFetcher;
  decision: CatchUpDecision;
  outcome: "ran" | "failed" | "skipped-lock-busy";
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
      lockDir: jobLockDir(options.lockRoot, entry.job)
    });
    if (!lock.acquired) {
      options.logger?.write({
        component: "scheduler",
        job: "fetcher-catch-up",
        event: "catch_up_skip",
        fetcher: entry.job,
        reason: "refresh_lock_busy",
        due: decision.reason,
        lock_owner: publicLockOwner(lock.owner)
      });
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
      runs.push({ fetcher: entry.job, decision, outcome: "ran" });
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
    lockDir: jobLockDir(options.lockRoot, name)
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
    return true;
  } finally {
    lock.lock.release();
  }
}

export async function runStartupWarmup(db: Db, options: StartupWarmupOptions): Promise<StartupWarmupResult> {
  const deps = options.deps ?? defaultStartupWarmupDeps;
  const nowMs = options.nowMs ?? Date.now();
  const ran: string[] = [];
  const skipped: string[] = [];
  let recomputeNeeded = countRows(db, "calc") === 0;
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

  if (recomputeNeeded) {
    recomputedRows = deps.recomputeAndPersist(db);
    ran.push("compute");
  }

  if (hasRankedHotTypes(db) && fetcherNeedsWarmup(db, "esi-prices-hot", nowMs)) {
    if (await runWarmupFetch(options, "esi-prices-hot", () => deps.fetchPrices(db, "hot"))) {
      ran.push("esi-prices-hot");
      recomputedRows = deps.recomputeAndPersist(db);
      ran.push("compute");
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
function jobLockDir(lockRoot: string, job: string): string {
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
  const result = await tryAcquireRefreshLock({ job: `scheduler:${job}`, lockDir });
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
    return await runLoggedJob(logger, job, action);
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
    lockDir: options.lockDir ?? perJobLockDir("compute-debounced")
  });
  if (!result.acquired) return null;

  try {
    const observed = readComputeDirty(db);
    if (!observed) return null;
    const observedSinceMs = Date.parse(observed.since);
    if (!Number.isFinite(observedSinceMs) || nowMs - observedSinceMs < debounce) return null;
    const count = (options.recomputeAndPersist ?? recomputeAndPersist)(db);
    clearComputeDirtyIfUnchanged(db, observed.seq);
    return count;
  } finally {
    result.lock.release();
  }
}

export function vacuumDatabase(db: Pick<Db, "prepare">): void {
  db.prepare("VACUUM").run();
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

export function startScheduler(db: Db, dbPath: string): SchedulerHandle {
  const tasks: ScheduledTask[] = [];
  const logger = createSchedulerLogger();
  const inFlight = new Set<Promise<void>>();

  for (const { cron: expression, job, marksComputeDirty } of fetcherSchedule) {
    tasks.push(
      scheduleCron(
        logger,
        job,
        expression,
        safeCron(logger, inFlight, job, async () => {
          await fetcherRunners[job](db);
          if (marksComputeDirty) markComputeDirty(db, job);
        }, { lock: {} })
      )
    );
  }

  const maintenanceActions: Record<MaintenanceJob, { action: () => Promise<unknown> | unknown; locked: boolean }> = {
    "compute-debounced": { action: () => runDebouncedCompute(db), locked: false },
    "fetcher-catch-up": { action: () => runFetcherCatchUp(db, { lockRoot: dataDir, logger }), locked: true },
    // On import, mark the compute generation dirty so the debounced recompute picks up new
    // types/blueprints/corp data, and purge the missions/agents edge (best-effort) so SDE-driven
    // agent/mission changes go live without waiting on the 24h backstop TTL. A cheap HEAD gates
    // the ~100MB download; a missed or failed run is caught by the next day's run.
    "sde-refresh": {
      action: async () => {
        const result = await refreshSde(db);
        if (result.imported) {
          markComputeDirty(db, "sde-refresh");
          await purgeMissionsAgentsEdge(db, loadConfig().appUrl).catch(() => undefined);
        }
        return result;
      },
      locked: true
    },
    snapshot: {
      action: () => {
        runSnapshot(db, dbPath);
      },
      locked: true
    },
    vacuum: {
      action: () => {
        vacuumDatabase(db);
      },
      locked: true
    }
  };

  for (const { cron: expression, job } of maintenanceSchedule) {
    const { action, locked } = maintenanceActions[job];
    tasks.push(scheduleCron(logger, job, expression, safeCron(logger, inFlight, job, action, locked ? { lock: {} } : {})));
  }

  void safeCron(logger, inFlight, "startup-warmup", () => runStartupWarmup(db, { lockRoot: dataDir, logger }), { lock: {} })();

  return {
    stop() {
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
