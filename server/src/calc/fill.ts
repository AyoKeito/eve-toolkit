import type { OrderLevel } from "./depth.js";
import { isPositiveFinite } from "./num.js";

// theta: only taker-buys consume the sell book, and ESI daily volume mixes both trade
// directions with no public split. 0.5 is the symmetric prior, used for a type whose split has
// not been measured from its trade prices (fetchers/esi-history.ts measureSellOrderShare).
export const fillTheta = 0.5;
/**
 * A measured sell-order share is stored inside these bounds (history.sell_order_share_28d has a
 * CHECK on them), so neither side of the market is ever given none of the volume: a share of 0
 * would make the fill estimate divide by zero, and a month in which every counted trade hit buy
 * orders does not show that sell orders never fill.
 */
export const sellOrderShareMin = 0.05;
export const sellOrderShareMax = 0.95;

/** The share of a type's daily volume bought from sell orders: the measured one, or the prior. */
export function sellOrderShareOrPrior(measured: number | null | undefined): number {
  return measured ?? fillTheta;
}

/** A share of daily volume has to be above 0 and at most 1; anything else is a bug in the caller. */
function assertVolumeShare(share: number): void {
  if (!(share > 0 && share <= 1)) throw new RangeError(`a share of daily volume must be above 0 and at most 1, got ${share}`);
}

// A fill a week out keeps ~37% of the patient premium.
export const fillHorizonDays = 7;
// Assumed undercut cadence until persisted order ages justify a measured value.
export const relistIntervalDays = 2;
export const relistDiscountBase = 0.5;
export const relistDiscountPerLevel = 0.06;
export const maxAdvancedBrokerRelations = 5;

export interface FillEstimate {
  daysToFill: number | null;
  queueAhead: number;
  sellRatePerDay: number | null;
}

export const emptyFillEstimate: FillEstimate = {
  daysToFill: null,
  queueAhead: 0,
  sellRatePerDay: null
};

/**
 * Days for `qty` units plus the `queueAhead` already listed ahead of them to
 * clear at `sellShare` of `avgVol` daily volume, the share bought from sell orders
 * (sellOrderShareOrPrior). Null when there is no volume to consume the queue (mirrors the
 * callers' `> 0` guard, so a non-positive or non-numeric avgVol yields null rather than an
 * infinite fill).
 */
export function queueFillDays(queueAhead: number, qty: number, avgVol: number | null, sellShare: number): number | null {
  assertVolumeShare(sellShare);
  if (avgVol === null || !(avgVol > 0)) return null;
  return (queueAhead + qty) / (sellShare * avgVol);
}

/**
 * Days for a sell listing to fill when it goes up at `listPrice`, the cheapest
 * ask: everything already listed at or below that price was listed first and
 * fills first, and only `sellShare` of daily volume, the share bought from sell orders
 * (sellOrderShareOrPrior), consumes the queue. Null when there is no volume or no list price.
 */
export function estimateDaysToFill(
  sellBook: OrderLevel[],
  listPrice: number,
  quantity: number,
  avgDailyVolume28d: number | null,
  sellShare: number
): FillEstimate {
  assertVolumeShare(sellShare);
  // tolerate float drift between the list price and the book levels
  const priceCeiling = listPrice * (1 + 1e-9);
  let queueAhead = 0;
  for (const level of sellBook) {
    if (!isPositiveFinite(level.price) || !isPositiveFinite(level.qty)) continue;
    if (level.qty >= Number.MAX_SAFE_INTEGER) continue; // synthetic fallback level
    if (level.price <= priceCeiling) queueAhead += level.qty;
  }

  const sellRatePerDay = isPositiveFinite(avgDailyVolume28d) ? sellShare * avgDailyVolume28d : null;
  const daysToFill =
    sellRatePerDay !== null && isPositiveFinite(listPrice) && isPositiveFinite(quantity)
      ? queueFillDays(queueAhead, quantity, avgDailyVolume28d, sellShare)
      : null;

  return { daysToFill, queueAhead, sellRatePerDay };
}

/** Relist discount: 50% base, +6pp per Advanced Broker Relations level (80% at V). */
export function relistDiscount(advancedBrokerRelations: number): number {
  const level = Math.min(maxAdvancedBrokerRelations, Math.max(0, advancedBrokerRelations));
  return relistDiscountBase + relistDiscountPerLevel * level;
}

/** Relists needed to stay listed for the full fill, one per interval after the first listing. */
export function expectedRelists(daysToFill: number): number {
  if (!Number.isFinite(daysToFill) || daysToFill <= 0) return 0;
  return Math.max(0, Math.ceil(daysToFill / relistIntervalDays) - 1);
}

/**
 * Effective patient profit: exponential decay from the patient premium toward
 * the guaranteed instant cashout as the estimated fill stretches out.
 */
export function effectivePatientNet(netInstant: number, netPatientAdjusted: number, daysToFill: number): number {
  return netInstant + (netPatientAdjusted - netInstant) * Math.exp(-daysToFill / fillHorizonDays);
}
