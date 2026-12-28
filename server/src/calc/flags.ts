import { queueFillDays, sellOrderShareOrPrior } from "./fill.js";

export type FlagSeverity = "warn" | "strong";

/**
 * Every code a row's persisted flags can carry. QualityFlag["code"] is derived from this list, so a
 * new code is added here; frontend-ui.test.ts reads it to require a label and icon in
 * web/lp/flags.js and a row with the code's id in the flag table of web/lp/about.html.
 */
export const qualityFlagCodes = [
  "LOW_VOLUME",
  "LOW_LP_PER_DAY",
  "SLOW_FILL",
  "THIN_BOOK",
  "WIDE_SPREAD",
  "PRICE_SPIKE",
  "BUY_SPIKE",
  "OFF_HUB",
  "NO_HISTORY",
  "INSUFFICIENT_DEPTH",
  "UNPRICED_INPUT",
  "NO_SELL_ORDERS",
  "CONTRACT_PRICED",
  "CONTRACT_PRICED_INPUT",
  "NICHE_DEMAND"
] as const;

export type QualityFlagCode = (typeof qualityFlagCodes)[number];

export interface QualityFlag {
  code: QualityFlagCode;
  severity: FlagSeverity;
  message: string;
  /** Signals for the same risk stay visible but count once toward No warns. */
  warningGroup?: "outputDemand";
}

export interface FlagInputs {
  productQty: number;
  avgDailyVolume28d: number | null;
  historyDays: number;
  medianPrice28d: number | null;
  sellMin: number | null;
  buyMax: number | null;
  sellOrderCount: number;
  sellTopQtyShare: number | null;
  sellMinAtJita44: boolean;
  /**
   * Sell-book units listed at or below the output's listing price, the cheapest
   * ask. Set only for the output leg, where SLOW_FILL becomes queue-aware: the
   * queue plus the own quantity fills at the sell-order share of daily volume
   * (sellOrderShare). Cost legs leave it unset and keep the plain quantity-vs-volume rule.
   */
  queueAheadQty?: number | null;
  /**
   * The measured share of the leg's daily volume bought from sell orders, read by the
   * queue-aware SLOW_FILL. Unset or null means not measured: half (fill.ts fillTheta).
   */
  sellOrderShare?: number | null;
  /**
   * False when the leg has no market sell order for the sell-order rules to describe. offer-calc
   * sets it for two legs:
   * - the output, when its sell-order listing has no price because the output has no sell order
   *   and no contract ask (the result that makes the listing value null); the row's NO_SELL_ORDERS
   *   flag (noSellOrdersFlag) says why;
   * - a required input or build material priced from public-contract asks because it has no sell
   *   order (offer-calc memo.contractPricedBooks, the set that marks a contract-priced output);
   *   its CONTRACT_PRICED_INPUT flag (contractPricedInputFlag) says so.
   * THIN_BOOK, WIDE_SPREAD, PRICE_SPIKE and OFF_HUB then stay off, and so does the queue-aware
   * SLOW_FILL, whose queue is the sell book. LOW_VOLUME, NO_HISTORY and the plain SLOW_FILL
   * (quantity against history volume) read the market history, BUY_SPIKE reads the buy side, and
   * they still apply. Unset means the leg has sell orders.
   */
  hasSellOrders?: boolean;
}

// liquidity floor: a unit threshold alone misflags expensive items (20 implants/day
// at 500m each is liquid) and passes cheap junk, so an ISK-denominated floor gates it
const lowVolumeUnitThreshold = 100;
const lowVolumeIskThreshold = 250_000_000;
const lowLpPerDayThreshold = 30_000;
const slowFillWarnDays = 7;
const slowFillStrongDays = 28;
const buySpikeMedianMultiple = 1.5;

/** Once per offer, using the unrounded LP/day on the selected side of the market. */
export function lowLpPerDayFlag(lpPerDay: number | null): QualityFlag | null {
  if (lpPerDay === null || lpPerDay >= lowLpPerDayThreshold) return null;
  return {
    code: "LOW_LP_PER_DAY",
    severity: "warn",
    warningGroup: "outputDemand",
    message: "Estimated demand on this side of the market is below 30,000 LP/day."
  };
}

export function qualityFlags(inputs: FlagInputs): QualityFlag[] {
  const flags: QualityFlag[] = [];
  const avgVolume = inputs.avgDailyVolume28d ?? 0;
  const medianPrice = inputs.medianPrice28d ?? 0;
  // A leg with no market sell order has none for the sell-book rules to describe.
  const sellBookRules = inputs.hasSellOrders !== false;

  if (avgVolume < lowVolumeUnitThreshold && avgVolume * medianPrice < lowVolumeIskThreshold) {
    flags.push({
      code: "LOW_VOLUME",
      severity: "warn",
      message: "28d average daily volume is below 100 units and 250m ISK."
    });
  }

  const queueAware = typeof inputs.queueAheadQty === "number" && Number.isFinite(inputs.queueAheadQty);
  const fillDays = queueAware
    ? queueFillDays(inputs.queueAheadQty as number, inputs.productQty, avgVolume, sellOrderShareOrPrior(inputs.sellOrderShare))
    : avgVolume > 0
      ? inputs.productQty / avgVolume
      : null;
  // The queue-aware form counts the sell book; the plain form reads quantity and history only.
  if ((sellBookRules || !queueAware) && fillDays !== null && fillDays > slowFillWarnDays) {
    const strong = fillDays > slowFillStrongDays;
    flags.push({
      code: "SLOW_FILL",
      severity: strong ? "strong" : "warn",
      message: queueAware
        ? strong
          ? "Estimated sell-order fill exceeds 28 days (queue ahead plus quantity vs sell-side volume)."
          : "Estimated sell-order fill exceeds 7 days (queue ahead plus quantity vs sell-side volume)."
        : strong
          ? "Requested quantity exceeds 28 days of market volume."
          : "Requested quantity exceeds 7 days of market volume."
    });
  }

  if (sellBookRules && (inputs.sellOrderCount <= 2 || (inputs.sellTopQtyShare ?? 0) > 0.8)) {
    flags.push({
      code: "THIN_BOOK",
      severity: "warn",
      message: "Sell book is concentrated in very few orders."
    });
  }

  if (sellBookRules && (inputs.buyMax ?? 0) > 0 && (inputs.sellMin ?? 0) > 0) {
    const spread = ((inputs.sellMin ?? 0) - (inputs.buyMax ?? 0)) / (inputs.buyMax ?? 1);
    if (spread > 0.5) {
      flags.push({
        code: "WIDE_SPREAD",
        severity: "warn",
        message: "Sell/buy spread is above 50%."
      });
    }
  }

  if (sellBookRules && (inputs.sellMin ?? 0) > 0 && medianPrice > 0 && (inputs.sellMin ?? 0) > 2 * medianPrice) {
    flags.push({
      code: "PRICE_SPIKE",
      severity: "strong",
      message: "Current sell minimum is more than twice the 28d median."
    });
  }

  // a seeded buy wall inflates the instant (buy-order) valuation; buy maxima
  // normally sit below the recent median, so well above it reads as manipulation
  if ((inputs.buyMax ?? 0) > 0 && medianPrice > 0 && (inputs.buyMax ?? 0) > buySpikeMedianMultiple * medianPrice) {
    flags.push({
      code: "BUY_SPIKE",
      severity: "strong",
      message: "Current buy maximum is more than 1.5x the 28d median."
    });
  }

  if (sellBookRules && !inputs.sellMinAtJita44) {
    flags.push({
      code: "OFF_HUB",
      severity: "warn",
      message: "Cheapest sell order is not at Jita 4-4."
    });
  }

  if (inputs.historyDays < 7) {
    flags.push({
      code: "NO_HISTORY",
      severity: "warn",
      message: "Market history has fewer than seven days."
    });
  }

  return flags;
}

/**
 * Row-level depth flag. `shortLegs` names every priced leg whose walk ran past the
 * persisted levels (the output's buy-order sale, a required input, a build material). It is
 * a row flag, not an output-leg flag, so a short cost leg raises it even when the output's
 * buy-order walk is deep enough, and on contract-priced rows too. A sell-order listing is
 * valued at the cheapest ask and walks nothing, so it is never a short leg.
 */
export function insufficientDepthFlag(shortLegs: string[]): QualityFlag | null {
  if (shortLegs.length === 0) return null;
  return {
    code: "INSUFFICIENT_DEPTH",
    severity: "strong",
    message: `Persisted order-book depth does not cover the requested fill for ${shortLegs.join(", ")}; the missing quantity is extrapolated from the listed orders.`
  };
}

/**
 * A required input or build material with no sell orders at all cannot be bought, so the
 * row's cost is unknown (the calculator shows it as unknown instead of guessing). Strong,
 * so such rows are hidden with the other suspicious rows.
 */
export function unpricedInputFlag(unpricedLegs: string[]): QualityFlag | null {
  if (unpricedLegs.length === 0) return null;
  return {
    code: "UNPRICED_INPUT",
    severity: "strong",
    message: `No sell orders for ${unpricedLegs.join(", ")}: the row's cost and profit are unknown.`
  };
}

/**
 * An output with no sell order and no contract ask has no listing price, so its sell-order value
 * and everything built on it are unknown. `unlistedOutputs` names those outputs; offer-calc builds
 * it from the same listing values that make product_value_patient null, so the flag is raised
 * exactly when that value is unknown. Strong, so such rows are hidden with the other suspicious
 * rows. It takes the place of THIN_BOOK and OFF_HUB on that output (FlagInputs.hasSellOrders).
 */
export function noSellOrdersFlag(unlistedOutputs: string[]): QualityFlag | null {
  if (unlistedOutputs.length === 0) return null;
  return {
    code: "NO_SELL_ORDERS",
    severity: "strong",
    message: `No sell orders and no contract ask for ${unlistedOutputs.join(", ")}: a sell-order listing has no price.`
  };
}

/** The public-contract asks a contract-priced leg is valued from (contract_prices). */
export interface ContractAsks {
  ask_count: number;
  /** ISO time of the contract-price rollup the asks come from. */
  updated_at: string;
}

/**
 * A required input or build material with no market sell order, priced from fresh public-contract
 * asks (offer-calc's contract-ask fallback: the cheapest credible ask, with no depth limit). `leg`
 * is the leg's label and name ("Required input Taisu Magdesh's Insignia"). Raised under the same 5%
 * share rule as the leg's market flags, in place of the sell-order rules (FlagInputs.hasSellOrders).
 * One warn flag per such leg, like the output's CONTRACT_PRICED: two contract-priced legs make
 * two warnings, which is suspicious on its own (suspicious()), so the severity stays warn.
 * A separate code from CONTRACT_PRICED, which marks an output sold through contracts.
 */
export function contractPricedInputFlag(leg: string, asks: ContractAsks): QualityFlag {
  return {
    code: "CONTRACT_PRICED_INPUT",
    severity: "warn",
    message: `${leg}: No sell orders; priced from ${asks.ask_count} public-contract asks (as of ${asks.updated_at.slice(0, 10)}), so it is bought through contracts.`
  };
}

export function countFlags(flags: QualityFlag[]): { warn: number; strong: number } {
  let warn = 0;
  let strong = 0;
  let countedOutputDemand = false;
  for (const flag of flags) {
    // NICHE_DEMAND only ever rides along with CONTRACT_PRICED, annotating the
    // same contract-only sales channel with demand math. Counting both would
    // make every such pair suspicious-by-construction and bury the rows the
    // BPC filter just opted into.
    if (flag.code === "NICHE_DEMAND") continue;
    // LP/day uses the primary output's trading volume. A scarce material or
    // required input is a separate risk even if it also has LOW_VOLUME.
    if (flag.severity === "warn" && flag.warningGroup === "outputDemand") {
      if (countedOutputDemand) continue;
      countedOutputDemand = true;
    }
    if (flag.severity === "warn") warn++;
    else if (flag.severity === "strong") strong++;
  }
  return { warn, strong };
}

export function suspicious(flags: QualityFlag[]): boolean {
  const { warn, strong } = countFlags(flags);
  return strong >= 1 || warn >= 2;
}
