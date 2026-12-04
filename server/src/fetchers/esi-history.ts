import type { Db } from "../db.js";
import { nowIso } from "../db.js";
import { isEsiClientError, createEsiClient } from "../lib/esi.js";
import { runFetcher, settleEmptyBodySkips } from "../lib/fetcher.js";
import { median } from "../lib/stats.js";
import { referencedTypeIds } from "./esi-prices.js";

export interface HistoryDay {
  average: number;
  date: string;
  highest: number;
  lowest: number;
  order_count: number;
  volume: number;
}

const HISTORY_WINDOW_DAYS = 28;
const DAY_MS = 86_400_000;
/**
 * ESI publishes a day's market history after the next day's downtime: the history
 * endpoint's Expires header is 11:05 UTC every day (on 2026-12-04 the body for Tritanium had
 * Last-Modified 11:03:20 and named 2026-12-03 at 11:10). Before then the newest day it can
 * return is the day before yesterday.
 */
export const ESI_HISTORY_PUBLISH_UTC_MINUTES = 11 * 60 + 5;
/**
 * How many of the run's types that traded on every day of their stored window, highest 28-day
 * volume first, are fetched first to read the newest day ESI has published
 * (resolveHistoryWindowEnd). ESI publishes a day for every type at once.
 */
export const HISTORY_PROBE_TYPES = 5;
/**
 * A run whose newest published day is this many days or more behind the clock's is recorded with
 * a warning (fetcher_status.last_warning_msg, /api/health fetcher_partial:esi-history): ESI's
 * history has stood still. One day behind is ESI publishing late, and is only logged.
 */
export const HISTORY_STALL_WARN_DAYS = 2;

/** ISO calendar date (YYYY-MM-DD) `days` days before `dateStr`, in UTC. */
function isoDateDaysBefore(dateStr: string, days: number): string {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole UTC days from `earlier` to `later` (both YYYY-MM-DD). */
function daysBetween(earlier: string, later: string): number {
  return Math.round((Date.parse(`${later}T00:00:00Z`) - Date.parse(`${earlier}T00:00:00Z`)) / DAY_MS);
}

export interface HistorySummary {
  avgDailyVolume28d: number;
  medianPrice28d: number | null;
  maxPrice28d: number | null;
  /** Trading days inside the window. */
  days: number;
}

/**
 * Newest UTC day ESI publishes history for as of `now` by the clock: yesterday from 11:05 UTC,
 * the day before yesterday until then. A run never ends its window later than this day.
 */
export function latestPublishedHistoryDay(now: Date): string {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString().slice(0, 10);
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return isoDateDaysBefore(today, minutes >= ESI_HISTORY_PUBLISH_UTC_MINUTES ? 1 : 2);
}

/**
 * The trailing 28-calendar-day summary of one type's ESI market history, for the window of the
 * 28 UTC days ending at `windowEnd` (YYYY-MM-DD, inclusive).
 *
 * fetchHistory passes the newest day ESI has published for the run (resolveHistoryWindowEnd),
 * one window for every type: the window is not set by the type's own newest record. ESI omits
 * zero-volume days, so an item that stopped trading would otherwise keep describing its last
 * active month as if it were current. Ending the window at a day ESI has not published yet would
 * count that day as zero for every type. Summed volume is divided by the full 28 days, so
 * avg_daily_volume_28d is a per-calendar-day rate (days with no trades count as zero); with no
 * trade in the window it is 0, and the median and max are null.
 */
export function summarizeHistory(history: HistoryDay[], windowEnd: string): HistorySummary {
  const windowStart = isoDateDaysBefore(windowEnd, HISTORY_WINDOW_DAYS - 1);
  const windowed = history.filter((day) => day.date >= windowStart && day.date <= windowEnd);
  const finiteAverages = windowed.map((day) => day.average).filter((value) => Number.isFinite(value));
  return {
    avgDailyVolume28d: windowed.reduce((sum, day) => sum + day.volume, 0) / HISTORY_WINDOW_DAYS,
    medianPrice28d: median(windowed.map((day) => day.average).filter((value) => value > 0)),
    maxPrice28d: finiteAverages.length > 0 ? Math.max(...finiteAverages) : null,
    days: windowed.length
  };
}

/**
 * Up to `count` of `typeIds` whose stored history traded on at least 27 of the 28 days of its
 * window, highest avg_daily_volume_28d first: the types resolveHistoryWindowEnd probes. One missing
 * day is allowed because a run that had to end its window at the clock's day while ESI was a day
 * late stores 27 days for every liquid type; requiring 28 would leave the next run with nothing to
 * probe. A type with a longer gap is left out, so an item that stopped trading does not stay a
 * probe, and the newest date across the probes is used, so one that stopped yesterday does not set
 * the window end while another probe still trades. Empty when no such history is stored. On a
 * production copy (2026-12-03) the first five are Tritanium, Pyerite, Mexallon, Isogen and
 * Nocxium.
 */
export function historyProbeTypeIds(db: Db, typeIds: readonly number[], count = HISTORY_PROBE_TYPES): number[] {
  const wanted = new Set(typeIds);
  const probes: number[] = [];
  const rows = db
    .prepare("SELECT type_id FROM history WHERE days >= ? AND avg_daily_volume_28d > 0 ORDER BY avg_daily_volume_28d DESC, type_id")
    .iterate(HISTORY_WINDOW_DAYS - 1) as IterableIterator<{ type_id: number }>;
  for (const row of rows) {
    if (!wanted.has(row.type_id)) continue;
    probes.push(row.type_id);
    if (probes.length >= count) break;
  }
  return probes;
}

export interface HistoryWindowEnd {
  /** The day the run's 28-day window ends at. */
  windowEnd: string;
  /** latestPublishedHistoryDay at the start of the run. */
  clockDay: string;
  /** Newest date across the probe responses; null when there was nothing to probe or every probe was empty. */
  newestProbedDay: string | null;
  probedTypeIds: number[];
}

type HistoryRequest = (typeId: number) => Promise<HistoryDay[] | null | undefined>;

/**
 * The day the run's window ends: the newest day ESI has actually published for the region, never
 * later than the clock's day. ESI publishes a day for every type at once, so the newest date across
 * the responses of a few types that trade every day (historyProbeTypeIds) is that day. When there
 * is nothing to probe or every probe comes back empty, it is the clock's day. fetchHistory logs
 * history_no_probe_types when history is stored but no type qualifies as a probe, and
 * history_probe_empty when every probe comes back empty; a first run with no stored history logs
 * neither.
 *
 * The probes are types of the run itself: their responses go to esi_cache, so the run's own
 * request for them is answered from there and the probe costs no extra request (an empty body or a
 * 400/404 is not cached and is asked again, at most HISTORY_PROBE_TYPES requests). Only the newest
 * date of each response is kept. A probe that fails for another reason fails the run, as the run's
 * own request for that type would.
 */
export async function resolveHistoryWindowEnd(
  probeTypeIds: readonly number[],
  request: HistoryRequest,
  clockDay: string
): Promise<HistoryWindowEnd> {
  let newestProbedDay: string | null = null;
  for (const typeId of probeTypeIds) {
    const history = await request(typeId);
    if (!history) continue;
    for (const day of history) {
      if (newestProbedDay === null || day.date > newestProbedDay) newestProbedDay = day.date;
    }
  }
  const windowEnd = newestProbedDay !== null && newestProbedDay < clockDay ? newestProbedDay : clockDay;
  return { windowEnd, clockDay, newestProbedDay, probedTypeIds: [...probeTypeIds] };
}

/** True when any stored history row has traded volume: the table is past its first run. */
function storedHistoryWithVolume(db: Db): boolean {
  return db.prepare("SELECT 1 FROM history WHERE avg_daily_volume_28d > 0 LIMIT 1").get() !== undefined;
}

export interface FetchHistoryOptions {
  /** Clock for the trailing window; tests pin it. */
  now?: () => Date;
}

export async function fetchHistory(db: Db, limit?: number, options: FetchHistoryOptions = {}): Promise<number> {
  const clock = options.now ?? (() => new Date());
  const esi = createEsiClient(db);
  const typeIds = referencedTypeIds(db).slice(0, limit ?? Number.POSITIVE_INFINITY);
  const upsert = db.prepare(`
    INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(type_id) DO UPDATE SET
      avg_daily_volume_28d=excluded.avg_daily_volume_28d,
      median_price_28d=excluded.median_price_28d,
      max_price_28d=excluded.max_price_28d,
      days=excluded.days,
      updated_at=excluded.updated_at
  `);
  /** One type's history; undefined when ESI does not know the type (400/404). */
  const requestHistory: HistoryRequest = async (typeId) => {
    try {
      return await esi.getJson<HistoryDay[] | null>(`/latest/markets/10000002/history/?datasource=tranquility&type_id=${typeId}`);
    } catch (error) {
      if (isEsiClientError(error, 400, 404)) return undefined;
      throw error;
    }
  };

  const nowTs = nowIso();
  let count = 0;
  return runFetcher(db, "esi-history", { feedsCalc: true }, async (run) => {
    // One window for the whole run, fixed before the first type is summarized.
    const window = await resolveHistoryWindowEnd(historyProbeTypeIds(db, typeIds), requestHistory, latestPublishedHistoryDay(clock()));
    if (window.probedTypeIds.length === 0 && storedHistoryWithVolume(db)) {
      // History is stored, yet none of the run's types traded on 27 of its 28 days: the window
      // cannot be checked against what ESI published and ends at the clock's day.
      console.warn(
        JSON.stringify({
          component: "fetcher",
          fetcher: "esi-history",
          event: "history_no_probe_types",
          clock_day: window.clockDay,
          window_end: window.windowEnd
        })
      );
    }
    if (window.probedTypeIds.length > 0 && window.newestProbedDay === null) {
      // Types that traded on nearly every day of their last window came back with no records at all:
      // ESI's answer is wrong, not the market. The window falls back to the clock's day.
      console.warn(
        JSON.stringify({
          component: "fetcher",
          fetcher: "esi-history",
          event: "history_probe_empty",
          probed_type_ids: window.probedTypeIds,
          clock_day: window.clockDay,
          window_end: window.windowEnd
        })
      );
    }
    const lagDays = daysBetween(window.windowEnd, window.clockDay);
    if (lagDays > 0) {
      console.warn(
        JSON.stringify({
          component: "fetcher",
          fetcher: "esi-history",
          event: "history_day_behind_clock",
          published_day: window.windowEnd,
          clock_day: window.clockDay,
          lag_days: lagDays,
          probed_type_ids: window.probedTypeIds
        })
      );
    }
    if (lagDays >= HISTORY_STALL_WARN_DAYS) {
      run.warn(
        `ESI market history ends at ${window.windowEnd}, ${lagDays} days before ${window.clockDay} ` +
          `(probed types ${window.probedTypeIds.join(", ")}); the 28-day window ends at ${window.windowEnd}`
      );
    }

    const emptyBodyTypeIds: number[] = [];
    for (const typeId of typeIds) {
      const history = await requestHistory(typeId);
      if (history === undefined) continue;
      // A type with no trades comes back as `[]`; a null (204 / empty 200) body carries no answer.
      // Keep the type's existing history row instead of overwriting it with "no volume".
      if (history === null) {
        emptyBodyTypeIds.push(typeId);
        continue;
      }
      // Recomputed on every run, also when the body came from esi_cache or is unchanged:
      // the window moves every day even when the records do not.
      const summary = summarizeHistory(history, window.windowEnd);
      upsert.run(typeId, summary.avgDailyVolume28d, summary.medianPrice28d, summary.maxPrice28d, summary.days, nowTs);
      run.committed();
      count += 1;
    }
    settleEmptyBodySkips(run, "market history types", typeIds.length, emptyBodyTypeIds);
    return count;
  });
}
