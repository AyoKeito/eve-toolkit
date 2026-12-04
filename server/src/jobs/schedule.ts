/**
 * The scheduler's timetable and the catch-up decision. Pure data and pure functions, so the
 * timetable itself is under test (server/test/schedule.test.ts): no two jobs share a minute
 * except the compute poll and the hot tier, every fetcher has a catch-up rule, and no daily ESI
 * job starts inside EVE downtime or before ESI publishes market history.
 *
 * All times are UTC; scheduler.ts passes timezone "Etc/UTC" to node-cron.
 *
 * | job                 | when (UTC)                  | catch-up                                  |
 * |---------------------|-----------------------------|-------------------------------------------|
 * | esi-prices-hot      | every 15 min (:00 :15 :30 :45) | own cadence                            |
 * | esi-prices-cold     | hourly at :53               | own cadence                               |
 * | compute-debounced   | every 2 min (even minutes)  | -                                         |
 * | fetcher-catch-up    | hourly at :25, not 11:25    | -                                         |
 * | killmail-retention  | 04:41                       | next day's run                            |
 * | snapshot            | 11:51                       | daily slot                                |
 * | sde-refresh         | 12:03                       | daily slot, import/check fail: next slot  |
 * | esi-lp              | 12:09                       | daily slot                                |
 * | esi-adjusted-prices | 12:13                       | daily slot                                |
 * | esi-history         | 12:17                       | daily slot                                |
 * | killmails           | 12:37                       | daily slot, plus outstanding archive days |
 * | esi-contracts       | 13:07                       | daily slot                                |
 *
 * "daily slot": the hourly fetcher-catch-up reruns the job when its last run failed, it never
 * succeeded, or its most recent slot passed without a success. For the snapshot (the daily
 * backup) "success" is kv backup_status.last_success_at. For sde-refresh it is kv
 * sde_refresh_status.last_success_at (lib/sde-refresh-status.ts): a completed check, with or
 * without an import. A refresh that could not reach CCP or download the archive is retried
 * hourly. One whose archive was in hand but refused by the importer or the database, or that
 * found CCP naming a build older than the imported one, would fail the same way every hour, so it
 * waits for the next 12:03 slot (and is caught up only if that slot is missed). A retry of a build
 * already downloaded imports the cached archive. `npm run refresh-sde` takes the same lock.
 *
 * When the catch-up finds a due job's lock held by that job's own scheduled run, it logs
 * catch_up_skip with reason scheduled_run_in_progress and no `due`: the run is still going, not
 * missed. Production's scheduler.log has 182 successful history runs of 791 to 1,103 s; they
 * started at 11:20 under the previous release, which requested about 2,650 types (2,653 on
 * 2026-12-03). This version requests about 3,900 types, so a run started at 12:17 is still going
 * at 12:25 every day. Any other holder is logged with reason refresh_lock_busy.
 *
 * killmail-retention needs no catch-up: each run deletes everything before the cutoff, so a
 * missed run only keeps one more day of killmails until the next one. There is no VACUUM: freed
 * pages are reused by later writes and the backup (VACUUM INTO) leaves them out, while an
 * in-place VACUUM blocked the HTTP thread for 40-70 s on production.
 *
 * compute-debounced recomputes the leaderboard on a worker thread (jobs/recompute.ts) when
 * compute was first marked dirty at least COMPUTE_DEBOUNCE_MS ago and no other recompute holds
 * the compute lock. A run that fails or is stopped leaves the mark, so the next tick retries; a
 * mark made while a run computes survives that run, so the next tick computes again.
 *
 * EVE's daily downtime starts at 11:00 UTC. ESI answers 5xx through it and is unreliable until
 * about 11:45 (scheduler.log: hot runs at 11:00 and 11:15 failed ~11% of the time, at 11:30 and
 * 11:45 ~4-5%, at 12:00 and later 1-2%). The cold tier moved from :07 to :53: its 11:07 run failed
 * 30% of the time, and its slot in that hour is now 11:53, after the worst of it. Skipping the
 * hour instead would leave a two-hour gap, exactly the cold staleness threshold in /api/health.
 * The daily ESI jobs start from 12:00. The hot tier keeps its quarter-hour slots through
 * downtime: the market does not trade then, a failed hot run is retried 15 minutes later, and
 * skipping slots would push hot prices past the 30-minute staleness threshold every day.
 */

/** Every job that has a fetcher_status row and is started by the scheduler. */
export const scheduledFetchers = [
  "esi-prices-hot",
  "esi-prices-cold",
  "esi-lp",
  "esi-adjusted-prices",
  "esi-history",
  "killmails",
  "esi-contracts"
] as const;
export type ScheduledFetcher = (typeof scheduledFetchers)[number];

export const maintenanceJobs = ["compute-debounced", "fetcher-catch-up", "killmail-retention", "snapshot", "sde-refresh"] as const;
export type MaintenanceJob = (typeof maintenanceJobs)[number];

export type ScheduledJob = ScheduledFetcher | MaintenanceJob;

export interface DailySlot {
  hour: number;
  minute: number;
}

/**
 * How the hourly catch-up treats a fetcher.
 * - own-cadence: the fetcher's own schedule runs it at least every `everyMinutes`, no less often
 *   than the catch-up would; a missed or failed run is retried by its next slot.
 * - daily: runs once a day at `slot`. The catch-up runs it when its latest attempt failed, when
 *   it never succeeded, or when it has not succeeded since its most recent slot (the slot was
 *   missed: the app was down, or node-cron dropped it). A failure marked lastErrorWaitsForSlot
 *   is not retried hourly: only when a slot has passed since it without another attempt.
 */
export type CatchUpRule = { kind: "own-cadence"; everyMinutes: number } | { kind: "daily"; slot: DailySlot };

export interface FetcherScheduleEntry {
  job: ScheduledFetcher;
  /** node-cron expression, UTC. */
  cron: string;
  catchUp: CatchUpRule;
  /** Writes calc inputs: mark compute dirty after a successful run. */
  marksComputeDirty: boolean;
}

export interface MaintenanceScheduleEntry {
  job: MaintenanceJob;
  /** node-cron expression, UTC. */
  cron: string;
  /** Rerun by the hourly catch-up under this rule; absent when the job's next run covers a missed one. */
  catchUp?: CatchUpRule;
}

function dailyCron(slot: DailySlot): string {
  return `${slot.minute} ${slot.hour} * * *`;
}

function daily(job: ScheduledFetcher, hour: number, minute: number, marksComputeDirty: boolean): FetcherScheduleEntry {
  const slot = { hour, minute };
  return { job, cron: dailyCron(slot), catchUp: { kind: "daily", slot }, marksComputeDirty };
}

export const fetcherSchedule: readonly FetcherScheduleEntry[] = [
  { job: "esi-prices-hot", cron: "*/15 * * * *", catchUp: { kind: "own-cadence", everyMinutes: 15 }, marksComputeDirty: true },
  { job: "esi-prices-cold", cron: "53 * * * *", catchUp: { kind: "own-cadence", everyMinutes: 60 }, marksComputeDirty: true },
  daily("esi-lp", 12, 9, true),
  daily("esi-adjusted-prices", 12, 13, true),
  // ESI publishes the previous day's history by 11:05 UTC (its Expires header), so this runs
  // after it. If ESI is late, the run's window ends at the newest day ESI has published, read from
  // the most-traded types (esi-history.ts resolveHistoryWindowEnd), not at a day it has not.
  daily("esi-history", 12, 17, true),
  // Killmails do not feed offer economics, so no compute-dirty mark.
  daily("killmails", 12, 37, false),
  // One job feeds both the BPC/contract-only price rollup and the /fits/ competition signal.
  daily("esi-contracts", 13, 7, true)
];

const snapshotSlot: DailySlot = { hour: 11, minute: 51 };

/** The daily backup's catch-up rule (scheduler.ts runSnapshotCatchUp). */
export const snapshotCatchUp: CatchUpRule = { kind: "daily", slot: snapshotSlot };

const sdeRefreshSlot: DailySlot = { hour: 12, minute: 3 };

/** The daily SDE check's catch-up rule (scheduler.ts runSdeRefreshCatchUp). */
export const sdeRefreshCatchUp: CatchUpRule = { kind: "daily", slot: sdeRefreshSlot };

export const maintenanceSchedule: readonly MaintenanceScheduleEntry[] = [
  { job: "compute-debounced", cron: "*/2 * * * *" },
  // Not during downtime: a daily fetcher that failed yesterday would be retried while ESI is down.
  // It also reruns a failed or missed snapshot (snapshotCatchUp) and SDE check (sdeRefreshCatchUp).
  { job: "fetcher-catch-up", cron: "25 0-10,12-23 * * *" },
  // Deletes killmails older than 90 days in small batches, at a quiet hour far from the 12:30
  // UTC moment the killmail window moves on (killmails.ts newestFinalKillmailDay).
  { job: "killmail-retention", cron: "41 4 * * *" },
  { job: "snapshot", cron: dailyCron(snapshotSlot), catchUp: snapshotCatchUp },
  // CCP publishes a new SDE most weekdays after downtime, landing by about 11:25.
  { job: "sde-refresh", cron: dailyCron(sdeRefreshSlot), catchUp: sdeRefreshCatchUp }
];

/** Most recent occurrence of `slot` at or before `nowMs`. */
export function mostRecentDailySlotMs(slot: DailySlot, nowMs: number): number {
  const now = new Date(nowMs);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), slot.hour, slot.minute);
  return today <= nowMs ? today : today - 24 * 60 * 60 * 1000;
}

export interface FetcherRunState {
  /** fetcher_status.last_success, parsed; null when it never succeeded. */
  lastSuccessMs: number | null;
  /** fetcher_status.last_error_at, parsed; null when none is recorded (a success clears it). */
  lastErrorMs: number | null;
  /** Work the fetcher knows is still outstanding (killmails: archive days not ingested yet). */
  outstandingWork: number;
  /**
   * The latest failure would fail the same way on an hourly retry (sde-refresh: the importer or
   * the database refused an archive that was already in hand, or CCP named a build older than the
   * imported one). It is left to the job's next slot, and the catch-up runs it only when a slot
   * has passed since the failure (that slot was missed).
   */
  lastErrorWaitsForSlot?: boolean;
}

export type CatchUpDecision =
  | { due: false; reason: "own-cadence" | "up-to-date" | "failed-waits-for-slot" }
  | { due: true; reason: "never-succeeded" | "last-run-failed" | "missed-slot" | "outstanding-work"; slot?: string };

/** Whether the catch-up should run a fetcher now. Pure: the clock is `nowMs`. */
export function catchUpDecision(rule: CatchUpRule, state: FetcherRunState, nowMs: number): CatchUpDecision {
  if (rule.kind === "own-cadence") return { due: false, reason: "own-cadence" };
  const slotMs = mostRecentDailySlotMs(rule.slot, nowMs);
  if (state.lastErrorMs !== null && (state.lastSuccessMs === null || state.lastErrorMs > state.lastSuccessMs)) {
    if (!state.lastErrorWaitsForSlot) return { due: true, reason: "last-run-failed" };
    if (state.lastErrorMs >= slotMs) return { due: false, reason: "failed-waits-for-slot" };
    return { due: true, reason: "missed-slot", slot: new Date(slotMs).toISOString() };
  }
  if (state.lastSuccessMs === null) return { due: true, reason: "never-succeeded" };
  if (state.lastSuccessMs < slotMs) return { due: true, reason: "missed-slot", slot: new Date(slotMs).toISOString() };
  if (state.outstandingWork > 0) return { due: true, reason: "outstanding-work" };
  return { due: false, reason: "up-to-date" };
}

/**
 * node-cron runs a slot whose timer fires late only within this tolerance and otherwise drops
 * it. Its default is 1 second, and this process used to block the event loop for seconds at a
 * time (the recompute, 5-6 s, until it moved to a worker thread in December 2026; the snapshot
 * and VACUUM before the backup moved to a worker thread and the VACUUM was removed), so slots
 * were dropped without a trace. The longest measured block still on the HTTP thread is a
 * 1,000-row live list (up to 1.2 s on a production copy, 2026-12-04). The cold price run's write
 * blocked it for 0.8 to 1.2 s and the contracts write for 0.4 to 0.7 s; both now yield between
 * their transactions, and their longest blocks were 52 to 154 ms and 107 to 118 ms. A scheduled
 * SDE import reads and compares on a worker thread and blocks the HTTP thread only for the
 * transaction that writes the changed rows: 3 ms from build 3766037 to 3772124, 257 ms for a test
 * build that changes every row. Ten minutes covers those and a process paused by the host. The
 * late start is logged (event "late"), and a slot dropped beyond it is logged (event "missed")
 * and left to the catch-up.
 */
export const cronMissedExecutionToleranceMs = 10 * 60 * 1000;

/** A cron start later than this after its slot is logged as late. */
export const lateStartLogThresholdMs = 1000;
