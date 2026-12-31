export interface OfferViewFilters {
  bpc: "all" | "none" | "manufacture" | "sell";
  hideSuspicious: boolean;
  standardLpOnly: boolean;
  hideNoSecurity: boolean;
}

export function createOfferFilterViews(): (
  search: string,
  manufacturer: boolean,
  previous?: OfferViewFilters
) => { defaults: OfferViewFilters; values: OfferViewFilters } | null;

export interface OfferFlag {
  code?: string;
  severity?: string;
  message?: string;
}

export interface OfferRow {
  offer_id?: number;
  corp_id?: number;
  corp_name?: string;
  store_count?: number;
  store_options?: StoreOption[];
  offer_name?: string;
  isk_per_lp?: number | null;
  isk_per_lp_instant?: number | null;
  isk_per_lp_patient?: number | null;
  roi_instant?: number | null;
  rank?: number;
  roi_patient?: number | null;
  lp_cost?: number;
  isk_cost?: number;
  runs?: number;
  required_standing?: number | null;
  is_fw?: boolean;
  is_vanity?: boolean;
  product_value_instant?: number;
  product_value_patient?: number | null;
  input_cost?: number | null;
  capital_required?: number | null;
  build_cost?: number | null;
  job_cost?: number;
  /** Absent on a body from before the server sent the fee amounts, null on a row the server
   * rebuilt without them: neither has a profit sum to show. */
  sale_fees_instant?: number | null;
  sale_fees_patient?: number | null;
  patient_adjustment?: number;
  net_profit_instant?: number | null;
  net_profit_patient?: number | null;
  isk_per_hour?: number | null;
  /** LP a day whose primary output the market takes; null without 28-day volume. Absent on a
   * body from before the server sent it. */
  sellable_lp_per_day?: number | null;
  /** Measured share of the primary output's daily volume bought from sell orders; null when assumed half. */
  sell_order_share?: number | null;
  /** Share of the daily volume the row's way of selling can take (behind sellable_lp_per_day). */
  sellable_volume_share?: number | null;
  contract_priced?: boolean;
  cargo_m3?: number;
  days_of_supply?: number;
  days_to_fill?: number | null;
  fill_queue_ahead?: number | null;
  avg_daily_volume_28d?: number | null;
  risk_tier?: string;
  access_risk_tier?: string;
  corp_station?: string;
  corp_system?: string;
  corp_security?: number;
  computed_at?: string;
  fetched_at?: string;
  flags?: OfferFlag[];
  sales_targets?: OfferLine[];
  input_lines?: OfferLine[];
  build_lines?: OfferLine[];
}

export interface StoreOption {
  corp_id?: number;
  corp_name: string;
  risk_tier?: string;
  access_risk_tier?: string;
  corp_system?: string | null;
  corp_station?: string | null;
  corp_security?: number | null;
}

export interface OfferLine {
  name?: string;
  type_name?: string;
  quantity?: number;
  walk?: {
    filled_qty?: number;
    total_value?: number | null;
    avg_price?: number | null;
    insufficient_depth?: boolean;
    /** Buy-order sale and cost legs: the orders the walk consumed. */
    orders?: Array<{
      consumed_qty?: number;
      qty?: number;
      price?: number;
      location_id?: number;
    }>;
    /** Sell-order listing: the cheapest ask every unit is valued at; null when there is none. */
    ask?: {
      price?: number;
      location_id?: number | null;
    } | null;
  };
}

export interface HealthPayload {
  /** Every issue counted; the header chip reads this with the owner view on (owner-view.js). */
  status?: string;
  issues?: string[];
  /** Data problems only (server api/health.ts operatorOnlyIssues are left out); the header chip reads this by default. */
  visitor_status?: string;
  /** The issues visitor_status counts, in the order of `issues`. */
  visitor_issues?: string[];
  cloudflare_purge?: CloudflarePurgeRecord | null;
}

export interface CloudflarePurgeRecord {
  status: "ok" | "skipped" | "error";
  status_code?: number | null;
  error?: string | null;
  reason?: string | null;
  at?: string | null;
}

export interface CloudflarePurgeClassification {
  label: "Edge purged" | "Edge purge stale" | "Edge purge failing" | "Edge purge off" | "Edge purge -";
  tone: "good" | "warn" | "bad" | "muted";
  detail: string;
}

export interface HealthClassification {
  label: "Healthy" | "Needs attention" | "Unavailable";
  tone: "good" | "bad" | "muted";
}

export interface FetcherStatus {
  name: string;
  last_success?: string | null;
  last_error_at?: string | null;
  last_error_msg?: string | null;
}

export interface FetcherFreshnessClassification {
  tone: "good" | "bad";
  issue: string | null;
}

export interface DetailDrawerSummary {
  buildSaleFeeRate?: number;
  store: {
    corpName: string;
    station: string;
    system: string;
    security: number | null;
    runs: number | null;
    capitalRequired: number | null;
    buildCost: number | null;
    storeCount: number;
  };
  products: DetailLineGroup;
  requiredItems: DetailLineGroup;
  buildMaterials: DetailLineGroup;
  sourceOrders: DetailLineGroup;
}

export interface DetailLineGroup {
  items: Array<{
    name: string;
    quantity: number | null;
    totalValue?: number | null;
    avgPrice?: number | null;
    locationId?: number | null;
    /** The NPC station of a source line by name; null or absent for a player structure and for an older body. */
    locationName?: string | null;
    insufficientDepth?: boolean;
    unpriced?: boolean;
    /** A sell-order listing source line: quantity units valued at the cheapest ask avgPrice. */
    listing?: boolean;
  }>;
  remaining: number;
  total: number;
  names: string;
  totalCost: number | null;
  /** A line in the group has no sell orders: totalCost is unknown, not absent. */
  unpriced?: boolean;
}

export interface CorpOption {
  corp_id: number;
  name: string;
  risk_tier?: string;
  lp_source_tier?: string;
}

/** A /api/corps faction entry (server/src/lib/response-materialize.ts CorpPickerFaction). */
export interface FactionOption {
  faction_id: number;
  name: string;
  corp_count: number;
  corp_ids: number[];
}

export type ValuationBasis = "instantSell" | "patientSell" | "best";

/** At most one of corp and faction is set, and only when state is "resolved". */
export interface OwnerSearchMatch {
  state: "empty" | "resolved" | "none" | "several";
  text: string;
  corp: CorpOption | null;
  faction: FactionOption | null;
  corpMatches: CorpOption[];
  factionMatches: FactionOption[];
  /** False when no faction list was given (null): the text was matched against corporations only. */
  factionsSearched: boolean;
}

export type CorpListState = "loaded" | "loading" | "failed";

/** "warn": the corporation text or link applies no filter, or one that cannot be checked.
 * "info": a filter is applied and the note names it. */
export interface CorpSearchStatus {
  tone: "warn" | "info";
  text: string;
}

export interface LinkedCorp {
  /** The corp id to apply ("" for none). */
  corpId: string;
  /** The corporation box text ("" leaves the box empty). */
  text: string;
  status: CorpSearchStatus | null;
}

export interface LinkedFaction {
  /** The faction id to apply ("" for none). */
  factionId: string;
  /** The corporation box text ("" leaves the box empty). */
  text: string;
  status: CorpSearchStatus | null;
}

/** At most one of corpId and factionId is set. */
export interface LinkedOwner extends LinkedCorp {
  factionId: string;
}

export interface CorpList {
  corps: CorpOption[];
  /** null when the /api/corps body has no factions field. */
  factions: FactionOption[] | null;
}

export interface HealthRefreshInput {
  hidden: boolean;
  inFlight: boolean;
  nowMs: number;
  lastAttemptMs: number;
  intervalMs: number;
}

export const DEFAULT_LP_PER_HOUR: number;
export function effectiveLpPerHour(value: string | number | null | undefined): number;
export type IskPerHourState = "contract" | "noVolume" | "none" | "capped" | "full";
export function iskPerHourState(row: OfferRow | null | undefined, lpPerHour: number): IskPerHourState;
export const SMALL_SELLER_SHARE: number;
export type LpPerDayState =
  | { kind: "value"; lpPerDay: number; smallShare: number }
  | { kind: "noLp" | "noVolume"; lpPerDay: null; smallShare: null };
export function lpPerDayState(row: OfferRow | null | undefined): LpPerDayState;
export function accessTierLabel(tier: string | null | undefined): "Highsec" | "Lowsec" | "Nullsec" | "Unknown";
export function matchOwnerSearch(
  corps: CorpOption[] | null | undefined,
  factions: FactionOption[] | null | undefined,
  value: string | null | undefined
): OwnerSearchMatch;
export function ownerSearchStatus(match: OwnerSearchMatch | null | undefined, listState?: CorpListState): CorpSearchStatus | null;
export function ownerPickerEntries(
  corps: CorpOption[] | null | undefined,
  factions: FactionOption[] | null | undefined
): Array<{ corp: CorpOption; faction?: undefined } | { corp?: undefined; faction: FactionOption }>;
export function factionSelectionNote(faction: FactionOption): string;
export function factionOptionLabel(faction: FactionOption): string;
export function resolveLinkedCorp(
  options: CorpOption[] | null | undefined,
  corpId: string | number | null | undefined,
  listState?: CorpListState
): LinkedCorp;
export function resolveLinkedFaction(
  factions: FactionOption[] | null | undefined,
  factionId: string | number | null | undefined,
  listState?: CorpListState
): LinkedFaction;
export function resolveLinkedOwner(
  corps: CorpOption[] | null | undefined,
  factions: FactionOption[] | null | undefined,
  corpId: string | number | null | undefined,
  factionId: string | number | null | undefined,
  listState?: CorpListState
): LinkedOwner;
export function duplicateStoresDisabledReason(corpId: string | number | null | undefined): string | null;
export function corpListFromResponse(data: unknown): CorpList;
export function offerRowKey(row: { offer_id?: number | string }): string;
export function initiallyExpandedKey(rows: OfferRow[] | null | undefined, userKey: string | null | undefined): string | null;
export const tableColumnKeys: string[];
export const optionalColumnKeys: string[];
export const defaultHiddenColumns: string[];
export function parseHiddenColumns(stored: unknown): string[] | null;
export function visibleColumnCount(hiddenColumns: string[]): number;
export function resultsSummaryText(count: number, limit: number): string;
export function healthRefreshAction(input: HealthRefreshInput): "skip" | "fetch" | "rerender";

export function isNoValue(value: unknown): boolean;
export function compactMagnitude(value: number, format: (value: number) => string, suffix?: string): string;
export function formatDailyVolume(value: number | null | undefined): string;
export function offerIskPerLp(row: OfferRow | null | undefined, basisValue?: ValuationBasis): number | null;
export function offerRoi(row: OfferRow | null | undefined, basisValue?: ValuationBasis): number | null;
export function cargoFlag(row: OfferRow | null | undefined): OfferFlag | null;
export function summarizeDetailDrawer(row: OfferRow | null | undefined): DetailDrawerSummary | null;

/** A figure of the profit block: an amount, a figure that does not exist (value null), or one that is unknown. */
export interface LedgerCell {
  value: number | null;
  unknown: boolean;
}
export interface LedgerLine {
  key: "sale" | "fees" | "wait" | "store" | "required" | "materials" | "job" | "net" | "ratio";
  label: string;
  instant: LedgerCell;
  patient: LedgerCell;
}
export interface ProfitLedger {
  lpCost: number | null;
  lines: LedgerLine[];
}
export type ManualBuildSale = Required<Pick<OfferRow,
  "product_value_patient" | "sale_fees_patient" | "patient_adjustment" | "net_profit_patient" | "isk_per_lp_patient" | "roi_patient"
>>;
export function manualBuildSale(row: OfferRow, summary: DetailDrawerSummary, text: string): ManualBuildSale | null;
export function profitLedger(row: OfferRow | null | undefined, summary?: DetailDrawerSummary | null): ProfitLedger | null;
export function multibuyText(group: DetailLineGroup | null | undefined): string | null;
export function resolveCorpOption(options: CorpOption[] | null | undefined, value: string | null | undefined): CorpOption | null;
/** ownerView: read `status` (every issue) instead of `visitor_status`; owner-view.js. */
export function classifyHealth(health: HealthPayload | null | undefined, options?: { ownerView?: boolean }): HealthClassification;
export function healthStatusLineClass(classified: HealthClassification): "ok" | "bad" | "unknown";
export function classifyCloudflarePurge(
  purge: CloudflarePurgeRecord | null | undefined,
  nowMs?: number
): CloudflarePurgeClassification;
export function selectLatestFetcherStatus(fetchers: FetcherStatus[] | null | undefined, names: string[]): FetcherStatus | null;
export function classifyFetcherFreshness(
  fetcher: FetcherStatus | null | undefined,
  maxAgeMs: number,
  nowMs?: number
): FetcherFreshnessClassification;
