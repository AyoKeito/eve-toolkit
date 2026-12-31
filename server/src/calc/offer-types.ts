import type { feeRates, FeeParams } from "./fees.js";
import { sellOrderShareOrPrior } from "./fill.js";
import type { ListingValue, WalkResult } from "./depth.js";
import type { QualityFlag } from "./flags.js";
import type { RiskTier } from "./risk.js";

export type Basis = "instantSell" | "patientSell" | "best";
export type LpSourceTier = "STANDARD" | "SPECIAL";
export type Level5MissionsMode = "show" | "only" | "hide";
/** Which blueprint-copy rows to show: direct contract sale rows ("sell"),
 * manufacture conversion rows ("manufacture"), both ("all"), or neither ("none"). */
export type BpcMode = "none" | "sell" | "manufacture" | "all";
export type SortBy =
  | "rank"
  | "lp"
  | "isk"
  | "iskPerLp"
  | "instant"
  | "patient"
  | "roi"
  | "iskPerHour"
  | "lpPerDay"
  | "volume"
  | "daysOfSupply";
export type SortDir = "asc" | "desc";

export interface OfferQuery extends Partial<FeeParams> {
  n?: number;
  all?: boolean;
  basis?: Basis;
  corp?: number;
  /** A faction id: the offers of every listed corporation with this corporations.faction_id.
   * corp wins over it, and it wins over corpSearch (offer-list buildCoreFilterClauses). */
  faction?: number;
  minLp?: number;
  maxRiskTier?: RiskTier;
  minVolume?: number;
  minLpPerDay?: number;
  maxM3?: number;
  jita44Only?: boolean;
  hideSuspicious?: boolean;
  hideVanity?: boolean;
  hideNoSecurity?: boolean;
  /** Item searches include both kinds of copy by default. The ordinary leaderboard hides both. */
  bpc?: BpcMode;
  standardLpOnly?: boolean;
  level5Missions?: Level5MissionsMode;
  hasLevel5Agent?: boolean;
  showDuplicateStores?: boolean;
  maxStanding?: number;
  runs?: number;
  lpBudget?: number;
  iskBudget?: number;
  lpPerHour?: number;
  /** Discount patient valuations by estimated fill time and relist fees. Default off. */
  realisticPatient?: boolean;
  /** Sell via item-exchange contract instead of the market: zeroes sales tax + broker
   * fee (the skill sliders floor at ~3.375% tax / 1% broker and can never reach 0).
   * Models the channel serious LP farmers actually use for high-value faction items. */
  noMarketFees?: boolean;
  /** Manufacturer-mode facility preset ("npc" | "highsec-t2" | "null-t2"). Drives the
   * Material Efficiency multiplier on build materials. Default/absent = "npc" (ME 0). */
  facility?: string;
  /** Manufacturing system cost index as a percent (0–100). Drives the job-installation
   * fee. Default/absent = the conservative house default. */
  costIndex?: number;
  /** Advanced Broker Relations level (0-5); discounts relist fees in realistic-patient mode. */
  advBro?: number;
  sortBy?: SortBy;
  sortDir?: SortDir;
  search?: string;
  corpSearch?: string;
}

export interface BreakdownLine {
  type_id: number;
  name: string;
  quantity: number;
  walk: WalkResult;
}

/** What a row sells: the output type and units, and the LP-store product they come from. */
export interface TargetItem {
  type_id: number;
  name: string;
  quantity: number;
  source_type_id: number;
  source_name: string;
  is_bpc: boolean;
}

/** An output sold into buy orders: the walk consumes bids. */
export interface SalesTarget extends TargetItem {
  walk: WalkResult;
}

/** An output listed on sell orders: every unit at the cheapest ask, nothing consumed. */
export interface ListingTarget extends TargetItem {
  walk: ListingValue;
}

export interface StoreOption {
  corp_id: number;
  corp_name: string;
  risk_tier: RiskTier;
  access_risk_tier: RiskTier;
  corp_system: string | null;
  corp_station: string | null;
  corp_security: number | null;
}

export interface OfferCalc {
  rank?: number;
  offer_id: number;
  corp_id: number;
  corp_name: string;
  store_count?: number;
  store_options?: StoreOption[];
  risk_tier: RiskTier;
  access_risk_tier: RiskTier;
  corp_system: string | null;
  corp_station: string | null;
  corp_security: number | null;
  lp_source_tier: LpSourceTier;
  has_level5_agent: boolean;
  offer_name: string;
  lp_cost: number;
  isk_cost: number;
  runs: number;
  required_standing: number | null;
  is_fw: boolean;
  is_vanity: boolean;
  products: OfferItem[];
  required_items: OfferItem[];
  /** The sell-order (patient) listing of each output. */
  sales_targets: ListingTarget[];
  /** The buy-order (instant) sale of each output. */
  instant_targets: SalesTarget[];
  input_lines: BreakdownLine[];
  build_lines: BreakdownLine[];
  product_value_instant: number;
  /** Sum of quantity x cheapest ask over the outputs; null when an output has no ask at all. */
  product_value_patient: number | null;
  /** Null when a required input has no sell orders (its cost is unknown, not 0). */
  input_cost: number | null;
  /** Null when a build material has no sell orders. */
  build_cost: number | null;
  /** Manufacturing job installation fee (EIV-based). 0 for non-manufacture rows.
   * Real ISK the builder fronts, so it deducts from net profit AND adds to capital. */
  job_cost: number;
  /** Sales tax a sale into buy orders pays: product_value_instant x the sales tax rate. */
  sale_fees_instant: number;
  /** Sales tax and broker fee the sell-order listing pays on its market-priced outputs (a
   * contract-priced output and the noMarketFees channel pay none). Null when an output has no ask. */
  sale_fees_patient: number | null;
  /** realisticPatient only: what the expected relists and the wait for the fill take off the
   * listing's net profit. 0 otherwise. With it, on either way of selling,
   * net profit = sale value - sale fees - patient_adjustment (listing only) - isk_cost
   * - input_cost - build_cost - job_cost, which is the sum the drawer's profit block prints. */
  patient_adjustment: number;
  /** Null when no instant channel exists (contract-priced outputs have no bid book) or
   * when a cost leg has no sell orders. */
  net_profit_instant: number | null;
  /** Null when a cost leg has no sell orders or an output has no ask. */
  net_profit_patient: number | null;
  isk_per_lp: number | null;
  isk_per_lp_instant: number | null;
  isk_per_lp_patient: number | null;
  /** Null when a cost leg has no sell orders. */
  capital_required: number | null;
  roi_instant: number | null;
  roi_patient: number | null;
  days_of_supply: number | null;
  /** Estimated days for a patient listing of the primary output to fill (queue-aware). */
  days_to_fill: number | null;
  /** Sell-book units listed at or below the cheapest ask (the listing price) of the primary output. */
  fill_queue_ahead: number | null;
  avg_daily_volume_28d: number | null;
  /** The share of the primary output's 28-day volume that was bought from sell orders, measured
   * from its trade prices (history.sell_order_share_28d). Null when it is not measured: the fill
   * estimate and the ISK/hour cap then assume half (fillTheta). */
  sell_order_share: number | null;
  cargo_m3: number;
  /** True when any sales target is valued from contract asks. Such rows have no
   * sustainable sale velocity, so isk_per_hour stays null — extrapolating the
   * contract price by LP/hour would invent income the market cannot absorb. */
  contract_priced: boolean;
  /** The share of the primary output's daily volume the row's way of selling can take
   * (sideVolumeShare): sell_order_share for a sell-order listing, the rest for a sale into buy
   * orders, half on either side when the share is not measured. */
  sellable_volume_share: number;
  /** LP a day whose primary output the row's side of the market trades (sellableLpPerDay). Null
   * without 28-day volume history for the primary output. */
  sellable_lp_per_day: number | null;
  /** The basis ratio times the LP an hour of play can sell: the LP/hour rate, or
   * sellable_lp_per_day when that is lower (iskPerHour). */
  isk_per_hour: number | null;
  /** Market fee rates from the fee skills and standings: what the instant channel pays
   * (selling into buy orders always pays salesTaxRate; brokerFeeRate does not apply to it). */
  fees: ReturnType<typeof feeRates>;
  /** Rates the patient listing of a market-priced output pays: equal to `fees`, or 0 and 0
   * under noMarketFees, where the listing is an item-exchange contract. Contract-priced
   * outputs pay no percentage fee whatever these say. */
  patient_fees: ReturnType<typeof feeRates>;
  flags: QualityFlag[];
  fetched_at: string;
  computed_at: string;
}

// OfferItem is part of the OfferCalc public surface (OfferCalc.products / required_items).
// Kept here so OfferCalc does not need to import from offer-calc.
export interface OfferItem {
  type_id: number;
  type_name: string;
  quantity: number;
  group_id: number | null;
  group_name: string | null;
  category_id: number | null;
  category_name: string | null;
  packaged_volume: number | null;
}

// SummaryLine / SummaryGroup / OfferDetailSummary are internal to summarizeOfferCalc
// but must live here because OfferSummary (exported) references OfferDetailSummary.
// They are exported so offer-calc.ts can use them without re-declaring them.
export interface SummaryLine {
  name: string;
  quantity: number | null;
  totalValue: number | null;
  avgPrice: number | null;
  locationId?: number | null;
  /** A source line's NPC station by name, set when the summary was built with a station name
   * lookup. Null for a player structure (it is not in the SDE) and for a line with no location. */
  locationName?: string | null;
  insufficientDepth: boolean;
  /** A line with no sell orders: value and price unknown. A required input or build material
   * cannot be bought, and an output listing has no ask to be valued at. */
  unpriced?: true;
  /** A source line of a sell-order listing: `quantity` units valued at the cheapest ask
   * (avgPrice), read from the order at locationId. No order is consumed. */
  listing?: true;
}

export interface SummaryGroup {
  items: SummaryLine[];
  remaining: number;
  total: number;
  names: string;
  /** Null when a line in the group is unpriced. */
  totalCost: number | null;
  /** Set when a line in the group (shown or not) is unpriced: the total is unknown, not absent. */
  unpriced?: true;
}

export interface OfferDetailSummary {
  /** Sell-order tax plus broker fee on a single finished product, even if it has no
   * current ask. Zero for a contract sale. Only builds have a manual price field. */
  buildSaleFeeRate?: number;
  store: {
    corpName: string;
    station: string;
    system: string;
    security: number | null;
    runs: number;
    capitalRequired: number | null;
    buildCost: number | null;
    jobCost: number;
    storeCount: number;
    storeNames: string;
  };
  products: SummaryGroup;
  requiredItems: SummaryGroup;
  buildMaterials: SummaryGroup;
  sourceOrders: SummaryGroup;
}

export type OfferSummary = Omit<
  OfferCalc,
  | "products"
  | "required_items"
  | "sales_targets"
  | "instant_targets"
  | "input_lines"
  | "build_lines"
  | "fees"
  | "patient_fees"
  | "computed_at"
  | "sale_fees_instant"
> & {
  /** As in OfferCalc. Null only in a summary rebuilt without its stored row (fallbackSummary in
   * lib/response-materialize.ts): the amounts of the profit sum are not known there, and the
   * page shows no profit block for a row without this number. */
  sale_fees_instant: number | null;
  detail_summary: OfferDetailSummary;
};

// ---------------------------------------------------------------------------
// Shared pure helpers used by both offer-list and offer-persist.
// ---------------------------------------------------------------------------

export function valuationBasis(query: OfferQuery): Basis {
  return query.basis ?? "best";
}

/** Rows (economics groups) a list returns when the request names no `n`. */
export const DEFAULT_OFFER_LIST_SIZE = 100;
/** Most rows a list returns; a larger `n` is read as this. */
export const MAX_OFFER_LIST_SIZE = 1000;

/** Default LP/hour rate assumed when a request supplies none. The isk_per_hour
 * rewrite treats an absent or exactly-default rate as "no rewrite", so this value
 * is load-bearing for the response cache key / ETag (see api/offers, query). The
 * ISK/hour sort orders at it when a list names no rate (offer-sort sortLpPerHour). */
export const DEFAULT_LP_PER_HOUR = 30000;

/** Highest of the supplied finite ratios, or null when none are finite. */
export function bestRatio(...values: Array<number | null>): number | null {
  const finite = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return finite.length ? Math.max(...finite) : null;
}

/** The isk_per_lp ratio a given valuation basis selects (best = higher of the two). */
export function ratioForBasis(instant: number | null, patient: number | null, basis: Basis): number | null {
  switch (basis) {
    case "instantSell":
      return instant;
    case "patientSell":
      return patient;
    case "best":
      return bestRatio(instant, patient);
  }
}

/** The two ways a row's output is sold: into buy orders, or as a sell-order listing. */
export type SaleSide = "instant" | "patient";

/**
 * The way of selling the basis ratio (ratioForBasis) comes from: its own side under a one-sided
 * basis, and under best the side with the higher ratio, the buy-order sale on a tie. Null when
 * the basis has no ratio. offer-sort volumeShareSortExpr spells the same choice in SQL.
 */
export function saleSideForBasis(instant: number | null, patient: number | null, basis: Basis): SaleSide | null {
  switch (basis) {
    case "instantSell":
      return instant === null ? null : "instant";
    case "patientSell":
      return patient === null ? null : "patient";
    case "best":
      if (instant === null) return patient === null ? null : "patient";
      if (patient === null) return "instant";
      return instant >= patient ? "instant" : "patient";
  }
}

/**
 * The share of the primary output's daily volume one way of selling can take. A sell-order
 * listing is bought by the trades that hit sell orders: `sellOrderShare`, the measured share, or
 * half when it is not measured. A sale into buy orders gets the rest. With no side (no ratio, so
 * no hourly rate either) it is the sell-order share.
 */
export function sideVolumeShare(side: SaleSide | null, sellOrderShare: number | null): number {
  const sellOrders = sellOrderShareOrPrior(sellOrderShare);
  return side === "instant" ? 1 - sellOrders : sellOrders;
}

/**
 * LP a day whose primary output one side of the market trades: the LP an offer costs per unit
 * of its primary output, times `volumeShare` of that item's 28-day average daily volume
 * (sideVolumeShare). `daysOfSupply` is OfferCalc.days_of_supply, the primary output quantity
 * over the average daily volume, so the run count cancels out. Null without volume history or
 * without an LP cost. offer-sort sortExpr spells the same value in SQL.
 */
export function sellableLpPerDay(lpCost: number, daysOfSupply: number | null, volumeShare: number): number | null {
  if (!(volumeShare > 0 && volumeShare <= 1)) {
    throw new RangeError(`a share of daily volume must be above 0 and at most 1, got ${volumeShare}`);
  }
  if (daysOfSupply === null || !(daysOfSupply > 0) || !(lpCost > 0)) return null;
  return (lpCost * volumeShare) / daysOfSupply;
}

/**
 * ISK/hour for a row: the basis ratio times the LP an hour of play can sell, which is the
 * LP/hour rate or, when that is lower, `lpPerDay` (sellableLpPerDay). The market keeps buying
 * while the player is offline, so the limit is a day of sales and not an hour of them: the
 * figure never exceeds what the market pays for the output in a day, and a row is cut only
 * when one hour of LP is more than the market takes in a day.
 *
 * Null when the row is contract-priced (no sustainable sale velocity, so extrapolating by
 * LP/hour would invent income the market cannot absorb), when the ratio is absent, when
 * `lpPerDay` is null (no volume history, so no known sale velocity either), or when the rate
 * is non-positive/non-finite. Single source of truth for the rule otherwise duplicated across
 * the live calc, materialization, and post-hoc rewrite paths.
 */
export function iskPerHour(ratio: number | null, rate: number, contractPriced: boolean, lpPerDay: number | null): number | null {
  if (contractPriced || ratio === null || lpPerDay === null) return null;
  if (!Number.isFinite(rate) || rate <= 0) return null;
  return ratio * Math.min(rate, lpPerDay);
}

export function lineSignature(lines: BreakdownLine[]): string[] {
  return lines
    .map((line) => `${line.type_id}:${line.quantity}`)
    .sort((a, b) => a.localeCompare(b));
}

export function targetSignature(lines: TargetItem[]): string[] {
  return lines
    .map((line) => `${line.source_type_id}:${line.type_id}:${line.quantity}:${line.is_bpc ? 1 : 0}`)
    .sort((a, b) => a.localeCompare(b));
}

export function storeOption(row: OfferCalc): StoreOption {
  return {
    corp_id: row.corp_id,
    corp_name: row.corp_name,
    risk_tier: row.risk_tier,
    access_risk_tier: row.access_risk_tier,
    corp_system: row.corp_system,
    corp_station: row.corp_station,
    corp_security: row.corp_security
  };
}
