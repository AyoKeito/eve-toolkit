import type { Db } from "../db.js";
import { prepareCached } from "./prepare-cache.js";
import { sqlPlaceholders } from "./sql.js";

// price_days: what a type's order book looked like on each UTC day, kept so the history fetcher
// can tell which side of the market a day's trades were on. A trade executes at the price of the
// order that was already standing, so a day whose average trade price sits at the sell price was
// bought from sell orders, and one at the buy price was sold into buy orders
// (fetchers/esi-history.ts measureSellOrderShare). ESI publishes no such split.
//
// The price fetchers add one sample per type each time they write its prices (hourly for every
// type, every 15 minutes for the hot tier): the sums and counts below give the day's mean.

/** One UTC day of a type's recorded prices: the mean over that day's price fetches. */
export interface PriceDay {
  /** Mean cheapest sell price in The Forge; null when no fetch of the day saw a sell order. */
  sellMin: number | null;
  /** Mean highest buy price a seller at Jita 4-4 can fill; null when no fetch saw a buy order. */
  buyMax: number | null;
}

/**
 * Days of prices kept before the newest day ESI has published history for (the end of the
 * history window), that day included. The share is measured over a 28-day window; the week on
 * top keeps every day of it when the window end moves back because ESI's history stalled.
 */
export const PRICE_DAYS_KEPT = 35;

/** The UTC day (YYYY-MM-DD) of an ISO timestamp, the form nowIso() returns. */
export function utcDayOf(isoTimestamp: string): string {
  const day = isoTimestamp.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`not an ISO timestamp: ${isoTimestamp}`);
  return day;
}

/**
 * Add one sample of a type's prices to its row for `day`. A side with no order adds nothing to
 * that side's mean, and a type with neither gets no row. Only types with an LP-offer role are
 * recorded: they are the ones the history fetcher reads (esi-prices.ts referencedTypeIds), and
 * the cold price run also writes killmail-fit types nothing would read here. On a production
 * copy (2026-12-06) that is 2,678 rows a day out of 6,858 priced types, written in 13 ms.
 */
export function recordPriceDay(db: Db, typeId: number, day: string, sellMin: number | null, buyMax: number | null): void {
  if (sellMin === null && buyMax === null) return;
  prepareCached(
    db,
    `
    INSERT INTO price_days(day, type_id, sell_min_sum, sell_min_samples, buy_max_sum, buy_max_samples)
    SELECT ?, ?, ?, ?, ?, ?
    WHERE EXISTS (SELECT 1 FROM offer_market_types WHERE type_id=?)
    ON CONFLICT(day, type_id) DO UPDATE SET
      sell_min_sum=sell_min_sum + excluded.sell_min_sum,
      sell_min_samples=sell_min_samples + excluded.sell_min_samples,
      buy_max_sum=buy_max_sum + excluded.buy_max_sum,
      buy_max_samples=buy_max_samples + excluded.buy_max_samples
  `
  ).run(day, typeId, sellMin ?? 0, sellMin === null ? 0 : 1, buyMax ?? 0, buyMax === null ? 0 : 1, typeId);
}

interface PriceDayRow {
  day: string;
  sell_min_sum: number;
  sell_min_samples: number;
  buy_max_sum: number;
  buy_max_samples: number;
}

/**
 * The statement readPriceDays runs for `dayCount` days: the type id, then the days. It seeks the
 * (day, type_id) key once per day; a day range would walk every type's rows of those days.
 */
export function priceDaysReadSql(dayCount: number): string {
  return `SELECT day, sell_min_sum, sell_min_samples, buy_max_sum, buy_max_samples
     FROM price_days WHERE type_id=? AND day IN (${sqlPlaceholders(dayCount)})`;
}

/** A type's recorded prices on each of `days` that has a row, keyed by day. */
export function readPriceDays(db: Db, typeId: number, days: readonly string[]): Map<string, PriceDay> {
  const out = new Map<string, PriceDay>();
  if (days.length === 0) return out;
  const rows = prepareCached(db, priceDaysReadSql(days.length)).all(typeId, ...days) as PriceDayRow[];
  for (const row of rows) {
    out.set(row.day, {
      sellMin: row.sell_min_samples > 0 ? row.sell_min_sum / row.sell_min_samples : null,
      buyMax: row.buy_max_samples > 0 ? row.buy_max_sum / row.buy_max_samples : null
    });
  }
  return out;
}

/** Delete every row before `firstKeptDay`; returns how many went. */
export function prunePriceDays(db: Db, firstKeptDay: string): number {
  return prepareCached(db, "DELETE FROM price_days WHERE day < ?").run(firstKeptDay).changes;
}
