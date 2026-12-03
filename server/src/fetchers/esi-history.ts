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
 * endpoint's Expires header is 11:05 UTC every day. Before then the newest day it can
 * return is the day before yesterday.
 */
export const ESI_HISTORY_PUBLISH_UTC_MINUTES = 11 * 60 + 5;

/** ISO calendar date (YYYY-MM-DD) `days` days before `dateStr`, in UTC. */
function isoDateDaysBefore(dateStr: string, days: number): string {
  return new Date(Date.parse(`${dateStr}T00:00:00Z`) - days * DAY_MS).toISOString().slice(0, 10);
}

export interface HistorySummary {
  avgDailyVolume28d: number;
  medianPrice28d: number | null;
  maxPrice28d: number | null;
  /** Trading days inside the window. */
  days: number;
}

/**
 * Newest UTC day ESI has published history for as of `now`: yesterday from 11:05 UTC,
 * the day before yesterday until then.
 */
export function latestPublishedHistoryDay(now: Date): string {
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString().slice(0, 10);
  const minutes = now.getUTCHours() * 60 + now.getUTCMinutes();
  return isoDateDaysBefore(today, minutes >= ESI_HISTORY_PUBLISH_UTC_MINUTES ? 1 : 2);
}

/**
 * The trailing 28-calendar-day summary of one type's ESI market history as of `now`.
 *
 * The window is the 28 UTC days ending at the newest day ESI has published (yesterday
 * from 11:05 UTC, the day before yesterday until then), fixed by the clock and not by the
 * newest record: ESI omits zero-volume days, so an item that stopped trading would otherwise keep
 * describing its last active month as if it were current. Ending the window at a day ESI
 * has not published yet would count that day as zero for every type. Summed volume is
 * divided by the full 28 days, so avg_daily_volume_28d is a per-calendar-day rate (days
 * with no trades count as zero); with no trade in the window it is 0, and the median and
 * max are null.
 */
export function summarizeHistory(history: HistoryDay[], now: Date): HistorySummary {
  const windowEnd = latestPublishedHistoryDay(now);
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

  const nowTs = nowIso();
  let count = 0;
  return runFetcher(db, "esi-history", { feedsCalc: true }, async (run) => {
    const emptyBodyTypeIds: number[] = [];
    for (const typeId of typeIds) {
      let history: HistoryDay[] | null;
      try {
        history = await esi.getJson<HistoryDay[] | null>(
          `/latest/markets/10000002/history/?datasource=tranquility&type_id=${typeId}`
        );
      } catch (error) {
        if (isEsiClientError(error, 400, 404)) continue;
        throw error;
      }
      // A type with no trades comes back as `[]`; a null (204 / empty 200) body carries no answer.
      // Keep the type's existing history row instead of overwriting it with "no volume".
      if (history === null) {
        emptyBodyTypeIds.push(typeId);
        continue;
      }
      // Recomputed on every run, also when the body came from esi_cache or is unchanged:
      // the window moves every day even when the records do not.
      const summary = summarizeHistory(history, clock());
      upsert.run(typeId, summary.avgDailyVolume28d, summary.medianPrice28d, summary.maxPrice28d, summary.days, nowTs);
      run.committed();
      count += 1;
    }
    settleEmptyBodySkips(run, "market history types", typeIds.length, emptyBodyTypeIds);
    return count;
  });
}
