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
 * | snapshot            | 11:51                       | -                                         |
 * | sde-refresh         | 12:03                       | next day's run                            |
 * | esi-lp              | 12:09                       | daily slot                                |
 * | esi-adjusted-prices | 12:13                       | daily slot                                |
 * | esi-history         | 12:17                       | daily slot                                |
 * | killmails           | 12:37                       | daily slot, plus outstanding archive days |
 * | esi-contracts       | 13:07                       | daily slot                                |
 * | vacuum              | 03:13 on the 1st            | -                                         |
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

export const maintenanceJobs = ["compute-debounced", "fetcher-catch-up", "snapshot", "sde-refresh", "vacuum"] as const;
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
 *   missed: the app was down, or node-cron dropped it).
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
  // ESI publishes the previous day's history at 11:05 UTC (esi-history.ts), so this runs after it.
  daily("esi-history", 12, 17, true),
  // Killmails do not feed offer economics, so no compute-dirty mark.
  daily("killmails", 12, 37, false),
  // One job feeds both the BPC/contract-only price rollup and the /fits/ competition signal.
  daily("esi-contracts", 13, 7, true)
];

export const maintenanceSchedule: readonly MaintenanceScheduleEntry[] = [
  { job: "compute-debounced", cron: "*/2 * * * *" },
  // Not during downtime: a daily fetcher that failed yesterday would be retried while ESI is down.
  { job: "fetcher-catch-up", cron: "25 0-10,12-23 * * *" },
  { job: "snapshot", cron: "51 11 * * *" },
  // CCP publishes a new SDE most weekdays after downtime, landing by about 11:25.
  { job: "sde-refresh", cron: "3 12 * * *" },
  { job: "vacuum", cron: "13 3 1 * *" }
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
}

export type CatchUpDecision =
  | { due: false; reason: "own-cadence" | "up-to-date" }
  | { due: true; reason: "never-succeeded" | "last-run-failed" | "missed-slot" | "outstanding-work"; slot?: string };

/** Whether the catch-up should run a fetcher now. Pure: the clock is `nowMs`. */
export function catchUpDecision(rule: CatchUpRule, state: FetcherRunState, nowMs: number): CatchUpDecision {
  if (rule.kind === "own-cadence") return { due: false, reason: "own-cadence" };
  if (state.lastErrorMs !== null && (state.lastSuccessMs === null || state.lastErrorMs > state.lastSuccessMs)) {
    return { due: true, reason: "last-run-failed" };
  }
  if (state.lastSuccessMs === null) return { due: true, reason: "never-succeeded" };
  const slotMs = mostRecentDailySlotMs(rule.slot, nowMs);
  if (state.lastSuccessMs < slotMs) return { due: true, reason: "missed-slot", slot: new Date(slotMs).toISOString() };
  if (state.outstandingWork > 0) return { due: true, reason: "outstanding-work" };
  return { due: false, reason: "up-to-date" };
}

/**
 * node-cron runs a slot whose timer fires late only within this tolerance and otherwise drops
 * it. Its default is 1 second, and this process blocks the event loop for seconds at a time
 * (recompute, snapshot, VACUUM), so slots were dropped without a trace. Ten minutes covers any
 * of those; the late start is logged (event "late"), and a slot dropped beyond it is logged
 * (event "missed") and left to the catch-up.
 */
export const cronMissedExecutionToleranceMs = 10 * 60 * 1000;

/** A cron start later than this after its slot is logged as late. */
export const lateStartLogThresholdMs = 1000;
