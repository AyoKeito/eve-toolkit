import type { Db } from "../db.js";
import { nowIso } from "../db.js";
import { effectiveRuns } from "./budget.js";
import { freshContractPrice, getContractPrice } from "./contract-prices.js";
import { listingValue, walkCost, walkOrders, type OrderLevel } from "./depth.js";
import type { MarketSnapshot } from "./market-snapshot.js";
import { feeRates } from "./fees.js";
import { isPositiveFinite } from "./num.js";
import {
  effectivePatientNet,
  emptyFillEstimate,
  estimateDaysToFill,
  expectedRelists,
  relistDiscount,
  sellOrderShareOrPrior,
  type FillEstimate
} from "./fill.js";
import {
  contractPricedInputFlag,
  insufficientDepthFlag,
  lowLpPerDayFlag,
  noSellOrdersFlag,
  qualityFlags,
  unpricedInputFlag,
  type QualityFlag
} from "./flags.js";
import { jobInstallationCost, resolveFacility, type Facility } from "./job-cost.js";
import { getBlueprintRecipe, type BlueprintRecipe, type MaterialLine } from "./manufacture.js";
import { leastRiskTier, normalizeRiskTier, type RiskTier } from "./risk.js";
import { isVanityType, type VanityTypeInput } from "./vanity.js";
import {
  iskPerHour,
  sellableLpPerDay,
  ratioForBasis,
  saleSideForBasis,
  sideVolumeShare,
  storeOption,
  valuationBasis,
  type Basis,
  type BreakdownLine,
  type ListingTarget,
  type LpSourceTier,
  type OfferCalc,
  type OfferItem,
  type OfferQuery,
  type OfferSummary,
  type SalesTarget,
  type StoreOption,
  type SummaryLine,
  type SummaryGroup
} from "./offer-types.js";
import { uniqueStoreOptionsByCorpId } from "../lib/offer-grouping.js";
import { prepareCached } from "../lib/prepare-cache.js";

// ---------------------------------------------------------------------------
// Private interfaces
// ---------------------------------------------------------------------------

export interface OfferBase {
  offer_id: number;
  corp_id: number;
  corp_name: string;
  lp_cost: number;
  isk_cost: number;
  fetched_at: string;
  risk_tier: RiskTier;
  access_risk_tier: RiskTier;
  hq_station_name: string | null;
  hq_system_name: string | null;
  hq_security_status: number | null;
  lp_source_tier: LpSourceTier;
  has_level5_agent: number;
  required_standing: number | null;
  is_fw: number;
}

// Exported so OfferCalcMemo (also exported) can reference them without
// triggering declaration-emit errors. Consumers should treat them as opaque.
export interface PriceRow {
  type_id: number;
  sell_min: number | null;
  buy_max: number | null;
  sell_order_count: number;
  buy_order_count: number;
  sell_top_qty_share: number | null;
  sell_min_at_jita_44: number;
  updated_at: string | null;
}

export interface HistoryRow {
  type_id: number;
  avg_daily_volume_28d: number | null;
  median_price_28d: number | null;
  max_price_28d: number | null;
  days: number;
  updated_at: string | null;
  /** Measured share of the 28-day volume bought from sell orders; null when not measured
   * (fetchers/esi-history.ts measureSellOrderShare). */
  sell_order_share_28d: number | null;
  /** Days of the window the share was measured over. */
  sell_share_days: number;
}

interface RatioStatements {
  offerBase: ReturnType<Db["prepare"]>;
  offerProducts: ReturnType<Db["prepare"]>;
  offerRequiredItems: ReturnType<Db["prepare"]>;
  typeName: ReturnType<Db["prepare"]>;
  vanityType: ReturnType<Db["prepare"]>;
  packagedVolume: ReturnType<Db["prepare"]>;
  price: ReturnType<Db["prepare"]>;
  history: ReturnType<Db["prepare"]>;
  adjustedPrice: ReturnType<Db["prepare"]>;
  book: ReturnType<Db["prepare"]>;
  calcRowsExist: ReturnType<Db["prepare"]>;
}

type SellQuote = Pick<PriceRow, "sell_min" | "sell_order_count" | "sell_top_qty_share" | "sell_min_at_jita_44">;

interface BuildBook {
  levels: OrderLevel[];
  /** A separate quality assessment for minerals sourced entirely from the hub. */
  jita?: SellQuote;
}

export interface OfferCalcMemo {
  price: Map<number, PriceRow | null>;
  history: Map<number, HistoryRow | null>;
  packagedVolume: Map<number, number>;
  vanityType: Map<number, VanityTypeInput>;
  contractPrice: Map<number, ContractPriceHit | null>;
  /** CCP daily reference price per type (job-cost EIV basis); null when unpriced. */
  adjustedPrice: Map<number, number | null>;
  /** Order-book levels keyed by `${type_id}:${side}` (post-fallback). */
  book: Map<string, OrderLevel[]>;
  buildBooks: Map<number, BuildBook>;
  /** Blueprint recipe per blueprint type_id; null caches the no-recipe result. */
  recipe: Map<number, BlueprintRecipe | null>;
  /** Types whose sell book actually came from the contract-ask fallback. */
  contractPricedBooks: Set<number>;
  /** Process-wide in-memory mirror; when set, per-offer getters read it instead
   * of issuing SQL. Absent for standalone calculateOffer callers (falls back to SQL). */
  snapshot?: MarketSnapshot;
}

type ContractPriceHit = NonNullable<ReturnType<typeof getContractPrice>>;

/** "sell" = the synthetic direct-contract-sale row for blueprint offers;
 * "base" = the normal row (manufacture conversion when a recipe exists). */
type OfferVariant = "base" | "sell";

/**
 * Sell-variant rows live at offer_id + this offset, far above the corpId*1e6
 * namespace (max ~2e12) and well within safe-integer range. calculateOffer
 * decodes the offset natively, so the calc table, FTS rowids, candidate-id
 * scans, and the /api/offers/:id detail route all handle variant rows with no
 * special cases.
 */
export const SELL_VARIANT_OFFSET = 500_000_000_000_000;

// ---------------------------------------------------------------------------
// Statements cache
// ---------------------------------------------------------------------------

const ratioStatements = new WeakMap<Db, RatioStatements>();

function prepareOfferItemStmt(db: Db, table: string): ReturnType<Db["prepare"]> {
  return db.prepare(`
    SELECT
      oi.type_id,
      COALESCE(t.name, 'Type ' || oi.type_id) AS type_name,
      oi.quantity,
      t.group_id,
      t.group_name,
      t.category_id,
      t.category_name,
      t.packaged_volume
    FROM ${table} oi
    LEFT JOIN types t ON t.type_id=oi.type_id
    WHERE oi.offer_id=?
    ORDER BY oi.type_id
  `);
}

function statements(db: Db): RatioStatements {
  const cached = ratioStatements.get(db);
  if (cached) return cached;

  const prepared = {
    offerBase: db.prepare(`
      SELECT
        o.offer_id,
        o.corp_id,
        c.name AS corp_name,
        o.lp_cost,
        o.isk_cost,
        o.fetched_at,
        c.risk_tier,
        COALESCE(NULLIF(c.access_risk_tier, ''), c.risk_tier) AS access_risk_tier,
        c.hq_station_name,
        c.hq_system_name,
        c.hq_security_status,
        c.lp_source_tier,
        c.has_level5_agent,
        om.required_standing,
        COALESCE(om.is_fw, 0) AS is_fw
      FROM offers o
      JOIN corporations c ON c.corp_id=o.corp_id
      LEFT JOIN offer_meta om ON om.offer_id=o.offer_id
      WHERE o.offer_id=?
        AND c.has_earnable_lp_source=1
    `),
    offerProducts: prepareOfferItemStmt(db, "offer_products"),
    offerRequiredItems: prepareOfferItemStmt(db, "offer_required_items"),
    typeName: db.prepare("SELECT name FROM types WHERE type_id=?"),
    vanityType: db.prepare(`
      SELECT type_id, name, group_id, group_name, category_id, category_name
      FROM types
      WHERE type_id=?
    `),
    packagedVolume: db.prepare("SELECT packaged_volume, volume FROM types WHERE type_id=?"),
    price: db.prepare("SELECT * FROM prices WHERE type_id=?"),
    history: db.prepare("SELECT * FROM history WHERE type_id=?"),
    adjustedPrice: db.prepare("SELECT adjusted_price FROM adjusted_prices WHERE type_id=?"),
    book: db.prepare(`
      SELECT price, qty, order_id, location_id, system_id, is_jita44
      FROM prices_book
      WHERE type_id=? AND side=?
      ORDER BY rank
    `),
    calcRowsExist: db.prepare("SELECT 1 FROM calc LIMIT 1")
  };
  ratioStatements.set(db, prepared);
  return prepared;
}

export function createOfferCalcMemo(snapshot?: MarketSnapshot): OfferCalcMemo {
  return {
    price: new Map(),
    history: new Map(),
    packagedVolume: new Map(),
    vanityType: new Map(),
    contractPrice: new Map(),
    adjustedPrice: new Map(),
    book: new Map(),
    buildBooks: new Map(),
    recipe: new Map(),
    contractPricedBooks: new Set(),
    snapshot
  };
}

// ---------------------------------------------------------------------------
// Private data-access helpers
// ---------------------------------------------------------------------------

// Snapshot rows/arrays are shared read-only across offers (nothing here mutates
// them), matching the getBook convention — no defensive copy.
function getOfferBase(db: Db, offerId: number, memo: OfferCalcMemo): OfferBase | null {
  if (memo.snapshot) return memo.snapshot.offerBase.get(offerId) ?? null;
  return (statements(db).offerBase.get(offerId) as OfferBase | undefined) ?? null;
}

function getOfferItems(
  db: Db,
  table: "offer_products" | "offer_required_items",
  offerId: number,
  memo: OfferCalcMemo
): OfferItem[] {
  if (memo.snapshot) {
    const src = table === "offer_products" ? memo.snapshot.offerProducts : memo.snapshot.offerRequiredItems;
    return src.get(offerId) ?? [];
  }
  const stmt = table === "offer_products" ? statements(db).offerProducts : statements(db).offerRequiredItems;
  return stmt.all(offerId) as OfferItem[];
}

function getTypeName(db: Db, typeId: number, memo: OfferCalcMemo): string {
  if (memo.snapshot) return memo.snapshot.types.get(typeId)?.name ?? `Type ${typeId}`;
  const row = statements(db).typeName.get(typeId) as { name: string } | undefined;
  return row?.name ?? `Type ${typeId}`;
}

function getTypeInfo(db: Db, typeId: number, fallbackName: string, memo: OfferCalcMemo): VanityTypeInput {
  const cached = memo.vanityType.get(typeId);
  if (cached) return cached;
  let row: VanityTypeInput | undefined;
  if (memo.snapshot) {
    const t = memo.snapshot.types.get(typeId);
    row = t
      ? {
          type_id: t.type_id,
          name: t.name,
          group_id: t.group_id,
          group_name: t.group_name,
          category_id: t.category_id,
          category_name: t.category_name
        }
      : undefined;
  } else {
    row = statements(db).vanityType.get(typeId) as VanityTypeInput | undefined;
  }
  const value = row ?? { type_id: typeId, name: fallbackName };
  memo.vanityType.set(typeId, value);
  return value;
}

function getPackagedVolume(db: Db, typeId: number, memo: OfferCalcMemo): number {
  const cached = memo.packagedVolume.get(typeId);
  if (cached !== undefined) return cached;
  const row = memo.snapshot
    ? memo.snapshot.types.get(typeId)
    : (statements(db).packagedVolume.get(typeId) as { packaged_volume: number | null; volume: number | null } | undefined);
  const value = asNumber(row?.packaged_volume ?? row?.volume, 0);
  memo.packagedVolume.set(typeId, value);
  return value;
}

export function getPrice(db: Db, typeId: number, memo: OfferCalcMemo): PriceRow | null {
  if (memo.price.has(typeId)) return memo.price.get(typeId) ?? null;
  const value = memo.snapshot
    ? memo.snapshot.prices.get(typeId) ?? null
    : (statements(db).price.get(typeId) as PriceRow | undefined) ?? null;
  memo.price.set(typeId, value);
  return value;
}

export function getHistory(db: Db, typeId: number, memo: OfferCalcMemo): HistoryRow | null {
  if (memo.history.has(typeId)) return memo.history.get(typeId) ?? null;
  const value = memo.snapshot
    ? memo.snapshot.history.get(typeId) ?? null
    : (statements(db).history.get(typeId) as HistoryRow | undefined) ?? null;
  memo.history.set(typeId, value);
  return value;
}

/** CCP daily reference price for a type (job-cost EIV basis), or null when CCP
 * does not publish one — callers skip the material's EIV contribution. */
function getAdjustedPrice(db: Db, typeId: number, memo: OfferCalcMemo): number | null {
  if (memo.adjustedPrice.has(typeId)) return memo.adjustedPrice.get(typeId) ?? null;
  let value: number | null;
  if (memo.snapshot) {
    value = memo.snapshot.adjustedPrice.get(typeId) ?? null;
  } else {
    const row = statements(db).adjustedPrice.get(typeId) as { adjusted_price: number | null } | undefined;
    value = row?.adjusted_price ?? null;
  }
  memo.adjustedPrice.set(typeId, value);
  return value;
}

function getContractPriceMemo(db: Db, typeId: number, memo: OfferCalcMemo): ContractPriceHit | null {
  if (memo.contractPrice.has(typeId)) return memo.contractPrice.get(typeId) ?? null;
  const value = memo.snapshot
    ? freshContractPrice(memo.snapshot.contractPrice.get(typeId) ?? null)
    : getContractPrice(db, typeId);
  memo.contractPrice.set(typeId, value);
  return value;
}

// Callers (walkOrders, listingValue, estimateDaysToFill) only read the returned rows — none
// mutates the array or its row objects — so a single memoized array is shared
// safely across the ~8-9 getBook calls per offer without a defensive copy.
function getBook(db: Db, typeId: number, side: "sell" | "buy", memo: OfferCalcMemo): OrderLevel[] {
  const key = `${typeId}:${side}`;
  const cached = memo.book.get(key);
  if (cached !== undefined) return cached;
  const value = computeBook(db, typeId, side, memo);
  memo.book.set(key, value);
  return value;
}

function computeBook(db: Db, typeId: number, side: "sell" | "buy", memo: OfferCalcMemo): OrderLevel[] {
  // Snapshot holds raw (pre-fallback) levels; the fallback decisions below run
  // identically against snapshot-sourced price/contract data.
  const rows = memo.snapshot
    ? memo.snapshot.books.get(`${typeId}:${side}`) ?? []
    : (statements(db).book.all([typeId, side]) as OrderLevel[]);
  if (rows.length > 0) return rows;

  const price = getPrice(db, typeId, memo);
  const fallback = side === "sell" ? price?.sell_min : price?.buy_max;
  if (fallback && fallback > 0) {
    return [{ price: fallback, qty: Number.MAX_SAFE_INTEGER, location_id: null }];
  }

  // Contract-only types (no market group => never any orders): fresh contract asks
  // stand in as the patient sell level. No bid book exists, so the buy side stays
  // empty and the instant basis remains unpriced.
  if (side === "sell") {
    const contract = getContractPriceMemo(db, typeId, memo);
    if (contract && contract.ask_min > 0) {
      memo.contractPricedBooks.add(typeId);
      return [{ price: contract.ask_min, qty: Number.MAX_SAFE_INTEGER, location_id: null }];
    }
  }
  return [];
}

const mineralGroupId = 18;

function isJitaOrder(level: OrderLevel): boolean {
  return level.is_jita44 === 1 || level.location_id === 60003760;
}

/**
 * Buy build minerals at Jita 4-4 first. Only the remainder can draw on the
 * regional book. Switching the entire purchase to cheap remote orders when Jita
 * runs short would let a larger job cost less and break the ISK budget search.
 * Neither a required input nor a sale of the same type should inherit this book.
 */
function buildMaterialBook(db: Db, typeId: number, memo: OfferCalcMemo): BuildBook {
  const cached = memo.buildBooks.get(typeId);
  if (cached) return cached;
  const levels = getBook(db, typeId, "sell", memo);
  const book: BuildBook = { levels };
  if (getTypeInfo(db, typeId, "", memo).group_id === mineralGroupId) {
    const local = levels.filter((level) => isJitaOrder(level) && isPositiveFinite(level.qty) && isPositiveFinite(level.price));
    const first = local[0];
    if (first) {
      // The persisted book is already ordered by ask price within each location.
      book.levels = [...local, ...levels.filter((level) => !isJitaOrder(level))];
      book.jita = {
        sell_min: first.price,
        sell_order_count: local.length,
        sell_top_qty_share: first.qty / local.reduce((sum, level) => sum + level.qty, 0),
        sell_min_at_jita_44: 1
      };
    }
  }
  memo.buildBooks.set(typeId, book);
  return book;
}

/** Both the Jita filter and the market flags describe the orders the build actually used. */
export function buildMaterialQuote(db: Db, line: BreakdownLine, memo: OfferCalcMemo): SellQuote | null {
  const { jita } = buildMaterialBook(db, line.type_id, memo);
  if (jita && line.walk.orders.every(isJitaOrder)) return jita;
  const regional = getPrice(db, line.type_id, memo);
  return jita && regional ? { ...regional, sell_min_at_jita_44: 0 } : regional;
}

function getRecipe(db: Db, blueprintTypeId: number, memo: OfferCalcMemo): BlueprintRecipe | null {
  if (memo.recipe.has(blueprintTypeId)) return memo.recipe.get(blueprintTypeId) ?? null;
  const value = memo.snapshot
    ? memo.snapshot.recipe.get(blueprintTypeId) ?? null
    : getBlueprintRecipe(db, blueprintTypeId);
  memo.recipe.set(blueprintTypeId, value);
  return value;
}

/** An LP copy and a market-traded original share a type ID. Keep the copy's
 * per-run ask separate from the ordinary books, even within a shared memo. */
function copySaleAsk(db: Db, typeId: number, variant: OfferVariant, memo: OfferCalcMemo): ContractPriceHit | null {
  if (variant !== "sell" || !getRecipe(db, typeId, memo)) return null;
  const ask = getContractPriceMemo(db, typeId, memo);
  return ask?.is_bpc === 1 && isPositiveFinite(ask.ask_min) ? ask : null;
}

// ---------------------------------------------------------------------------
// Private math helpers
// ---------------------------------------------------------------------------

function asNumber(value: unknown, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number.parseFloat(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function lineCost(typeId: number, name: string, quantity: number, levels: OrderLevel[]): BreakdownLine {
  const walk = walkOrders(levels, quantity, "highest");
  return { type_id: typeId, name, quantity, walk };
}

const costLegFlagShareThreshold = 0.05;

/** A required input or build material with no sell orders to buy it from: the walk filled
 * nothing, so its cost is unknown, not zero. */
export function unpricedCostLeg(line: BreakdownLine): boolean {
  return line.quantity > 0 && line.walk.filled_qty === 0;
}

/** Sum of the legs' walked cost, or null when any leg is unpriced. */
function legsCost(lines: BreakdownLine[]): number | null {
  let total = 0;
  for (const line of lines) {
    if (unpricedCostLeg(line)) return null;
    total += line.walk.total_value;
  }
  return total;
}

/** A leg's sell book, for its market-quality flags (FlagInputs). */
interface LegSellBook {
  /** Output leg only: sell-book units already listed at the listing price. Null for a cost leg. */
  queueAheadQty: number | null;
  /** False when the leg has no market sell order (FlagInputs.hasSellOrders): an output with no sell
   * order and no contract ask, or a cost leg priced from contract asks. */
  hasSellOrders: boolean;
}

type CostLegLabel = "Required input" | "Build material";

/** Market-quality flags of one leg. */
function lineQualityFlags(
  db: Db,
  line: BreakdownLine,
  label: CostLegLabel | "Output",
  memo: OfferCalcMemo,
  sellBook: LegSellBook
): QualityFlag[] {
  const price = getPrice(db, line.type_id, memo);
  const sell = label === "Build material" ? buildMaterialQuote(db, line, memo) : price;
  const history = getHistory(db, line.type_id, memo);
  return qualityFlags({
    productQty: line.quantity,
    avgDailyVolume28d: history?.avg_daily_volume_28d ?? null,
    historyDays: history?.days ?? 0,
    medianPrice28d: history?.median_price_28d ?? null,
    sellMin: sell?.sell_min ?? null,
    buyMax: price?.buy_max ?? null,
    sellOrderCount: sell?.sell_order_count ?? 0,
    sellTopQtyShare: sell?.sell_top_qty_share ?? null,
    sellMinAtJita44: sell?.sell_min_at_jita_44 === 1,
    queueAheadQty: sellBook.queueAheadQty,
    sellOrderShare: history?.sell_order_share_28d ?? null,
    hasSellOrders: sellBook.hasSellOrders
  }).map((flag) => {
    if (label === "Output" && flag.code === "LOW_VOLUME") flag.warningGroup = "outputDemand";
    flag.message = `${label} ${line.name}: ${flag.message}`;
    return flag;
  });
}

/** The contract asks a leg is priced from, or null when it has market orders or no price at all.
 * memo.contractPricedBooks is the one record of a sell book that came from contract asks (computeBook),
 * for outputs and cost legs alike. */
function contractPricedLegAsks(typeId: number, memo: OfferCalcMemo): ContractPriceHit | null {
  if (!memo.contractPricedBooks.has(typeId)) return null;
  const contract = memo.contractPrice.get(typeId);
  // computeBook records the price before it marks the book, so this cannot happen without a bug.
  if (!contract) throw new Error(`type ${typeId} has a contract-priced sell book but no contract price in the memo`);
  return contract;
}

/** Market-quality flags for the cost legs that make up a meaningful share of the priced
 * capital. Unpriced legs are skipped here: UNPRICED_INPUT covers them. A leg priced from contract
 * asks gets CONTRACT_PRICED_INPUT and none of the sell-order rules (FlagInputs.hasSellOrders). */
function materialCostLineFlags(
  db: Db,
  lines: BreakdownLine[],
  label: CostLegLabel,
  pricedCapital: number,
  memo: OfferCalcMemo
): QualityFlag[] {
  if (pricedCapital <= 0) return [];
  const flags: QualityFlag[] = [];
  const offHubNames: string[] = [];

  for (const line of lines) {
    if (unpricedCostLeg(line)) continue;
    if (line.walk.total_value / pricedCapital < costLegFlagShareThreshold) continue;
    const contractAsks = contractPricedLegAsks(line.type_id, memo);
    if (contractAsks) flags.push(contractPricedInputFlag(`${label} ${line.name}`, contractAsks));
    for (const flag of lineQualityFlags(db, line, label, memo, { queueAheadQty: null, hasSellOrders: contractAsks === null })) {
      if (flag.code === "OFF_HUB") {
        offHubNames.push(line.name);
      } else if (flag.code === "BUY_SPIKE") {
        // cost legs are bought from sell orders — a buy-side spike only distorts
        // valuations where we sell into the buy book, i.e. the output leg
        continue;
      } else {
        flags.push(flag);
      }
    }
  }

  if (offHubNames.length === 1) {
    flags.push({
      code: "OFF_HUB",
      severity: "warn",
      message: label === "Build material"
        ? `${label} ${offHubNames[0]}: The build uses sell orders outside Jita 4-4.`
        : `${label} ${offHubNames[0]}: Cheapest sell order is not at Jita 4-4.`
    });
  } else if (offHubNames.length > 1) {
    flags.push({
      code: "OFF_HUB",
      severity: "strong",
      message: `${offHubNames.length} ${costLegLabelPlural(label)} use sell orders outside Jita 4-4: ${offHubNames.join(", ")}.`
    });
  }

  return flags;
}

function costLegLabelPlural(label: CostLegLabel): string {
  return label === "Required input" ? "required inputs" : "build materials";
}

/** A sales target before its buy-order walk. */
type PlannedTarget = Omit<SalesTarget, "walk">;

interface TargetsAndMaterials<T = SalesTarget> {
  targets: T[];
  /** Material-efficiency–reduced quantities — what the builder actually consumes
   * and pays for (drives build_cost). Equals baseMaterials when meMult is 1. */
  materials: MaterialLine[];
  /** ME-0 base quantities — what CCP's job-cost EIV is computed from (job fees
   * ignore material efficiency). */
  baseMaterials: MaterialLine[];
  /** False when a requested sell variant does not exist for this offer. */
  valid: boolean;
}

/** Round to 2 decimals, then ceil — EVE's per-material ME consumption rule. */
function applyMaterialEfficiency(baseQty: number, runs: number, meMult: number): number {
  if (meMult >= 1) return baseQty;
  return Math.max(runs, Math.ceil(Math.round(baseQty * meMult * 100) / 100));
}

/** What the row sells and what it builds from at `runs` runs, without walking any book. */
function planTargetsAndMaterials(
  db: Db,
  products: OfferItem[],
  runs: number,
  memo: OfferCalcMemo,
  variant: OfferVariant,
  meMult = 1
): TargetsAndMaterials<PlannedTarget> {
  const targets: PlannedTarget[] = [];
  const materialMap = new Map<number, number>();
  const baseMaterialMap = new Map<number, number>();
  let sellableRecipeProducts = 0;

  for (const product of products) {
    const recipe = getRecipe(db, product.type_id, memo);
    const directSellable = copySaleAsk(db, product.type_id, variant, memo) !== null;

    // The "(sell)" variant flips every recipe-bearing product to a direct contract
    // sale of the blueprint itself; it only exists when all of them are sellable.
    if (variant === "sell" && recipe && !directSellable) {
      return { targets: [], materials: [], baseMaterials: [], valid: false };
    }

    if (!recipe || (variant === "sell" && directSellable)) {
      if (directSellable) sellableRecipeProducts += 1;
      targets.push({
        type_id: product.type_id,
        name: product.type_name,
        quantity: product.quantity * runs,
        source_type_id: product.type_id,
        source_name: product.type_name,
        is_bpc: false
      });
      continue;
    }

    targets.push({
      type_id: recipe.product_type_id,
      name: getTypeName(db, recipe.product_type_id, memo),
      quantity: product.quantity * recipe.runs * runs,
      source_type_id: product.type_id,
      source_name: product.type_name,
      is_bpc: true
    });

    // EVE applies the ME formula per (blueprint, material) per job, then jobs are
    // consumed independently — so transform each term before summing. The job-run
    // count for this product (the ME floor: ≥1 unit per run) is product.quantity*runs.
    const jobRuns = product.quantity * runs;
    for (const material of recipe.materials) {
      const baseTerm = material.quantity * jobRuns;
      materialMap.set(
        material.type_id,
        (materialMap.get(material.type_id) ?? 0) + applyMaterialEfficiency(baseTerm, jobRuns, meMult)
      );
      baseMaterialMap.set(material.type_id, (baseMaterialMap.get(material.type_id) ?? 0) + baseTerm);
    }
  }

  // A sell variant that flips nothing would duplicate the base row.
  const valid = variant === "sell" ? sellableRecipeProducts > 0 : true;
  return {
    targets,
    materials: [...materialMap.entries()].map(([type_id, quantity]) => ({ type_id, quantity })),
    baseMaterials: [...baseMaterialMap.entries()].map(([type_id, quantity]) => ({ type_id, quantity })),
    valid
  };
}

function buildTargetsAndMaterials(
  db: Db,
  products: OfferItem[],
  runs: number,
  memo: OfferCalcMemo,
  variant: OfferVariant,
  meMult = 1
): TargetsAndMaterials {
  const plan = planTargetsAndMaterials(db, products, runs, memo, variant, meMult);
  return {
    ...plan,
    // Field order as before the plan/walk split, so serialized rows do not change.
    targets: plan.targets.map((target) => ({
      type_id: target.type_id,
      name: target.name,
      quantity: target.quantity,
      walk: walkOrders(copySaleAsk(db, target.type_id, variant, memo) ? [] : getBook(db, target.type_id, "buy", memo), target.quantity),
      source_type_id: target.source_type_id,
      source_name: target.source_name,
      is_bpc: target.is_bpc
    }))
  };
}

/** Manufacturing job installation fee, manufacture rows only (the (sell) variant runs no
 * job, and non-BPC rows have no materials). EIV uses the ME-0 base quantities (job fees
 * ignore material efficiency) against CCP adjusted prices; materials CCP does not price
 * are skipped, so job cost is understated, never wrong. */
function manufactureJobCost(
  db: Db,
  targets: PlannedTarget[],
  baseMaterials: MaterialLine[],
  memo: OfferCalcMemo,
  facility: Facility,
  variant: OfferVariant
): number {
  const isManufacture = variant === "base" && targets.some((target) => target.is_bpc);
  if (!isManufacture) return 0;
  const eiv = baseMaterials.reduce((sum, material) => {
    const adjusted = getAdjustedPrice(db, material.type_id, memo);
    return adjusted !== null ? sum + material.quantity * adjusted : sum;
  }, 0);
  return jobInstallationCost(eiv, facility.cost);
}

interface CostLegs {
  targets: SalesTarget[];
  inputLines: BreakdownLine[];
  buildLines: BreakdownLine[];
  iskCost: number;
  /** Null when a required input has no sell orders. */
  inputCost: number | null;
  /** Null when a build material has no sell orders. */
  buildCost: number | null;
  jobCost: number;
  /** iskCost + inputCost + buildCost + jobCost; null when any cost leg is unpriced. */
  capitalRequired: number | null;
  /** False when a requested sell variant does not exist for this offer. */
  valid: boolean;
}

/**
 * Everything the row pays for at `runs` runs, with the breakdown lines. Built for the
 * row's own variant: a (sell) row never buys build materials. The consumed BPC is paid in
 * LP, not ISK, so it is not capital. capitalAtRuns must give the same capital.
 */
function costLegsForRuns(
  db: Db,
  offer: OfferBase,
  products: OfferItem[],
  requiredItems: OfferItem[],
  memo: OfferCalcMemo,
  facility: Facility,
  variant: OfferVariant,
  runs: number
): CostLegs {
  const { targets, materials, baseMaterials, valid } = buildTargetsAndMaterials(
    db,
    products,
    runs,
    memo,
    variant,
    facility.meMult
  );
  const inputLines = requiredItems.map((item) =>
    lineCost(item.type_id, item.type_name, item.quantity * runs, getBook(db, item.type_id, "sell", memo))
  );
  const buildLines = materials.map((material) =>
    lineCost(material.type_id, getTypeName(db, material.type_id, memo), material.quantity, buildMaterialBook(db, material.type_id, memo).levels)
  );
  const iskCost = offer.isk_cost * runs;
  const inputCost = legsCost(inputLines);
  const buildCost = legsCost(buildLines);
  const jobCost = manufactureJobCost(db, targets, baseMaterials, memo, facility, variant);
  return {
    targets,
    inputLines,
    buildLines,
    iskCost,
    inputCost,
    buildCost,
    jobCost,
    capitalRequired: inputCost === null || buildCost === null ? null : iskCost + inputCost + buildCost + jobCost,
    valid
  };
}

/**
 * costLegsForRuns(...).capitalRequired, priced with the same walks and additions in the
 * same order (so the two are equal to the last bit) but without walking the outputs or
 * building any breakdown. The ISK-budget search evaluates it several times per row.
 * Null when the variant does not exist or a cost leg has no sell orders.
 */
function capitalAtRuns(
  db: Db,
  offer: OfferBase,
  products: OfferItem[],
  requiredItems: OfferItem[],
  memo: OfferCalcMemo,
  facility: Facility,
  variant: OfferVariant,
  runs: number
): number | null {
  const { targets, materials, baseMaterials, valid } = planTargetsAndMaterials(
    db,
    products,
    runs,
    memo,
    variant,
    facility.meMult
  );
  if (!valid) return null;
  let inputCost = 0;
  for (const item of requiredItems) {
    const quantity = item.quantity * runs;
    const walk = walkCost(getBook(db, item.type_id, "sell", memo), quantity, "highest");
    if (quantity > 0 && walk.filled === 0) return null;
    inputCost += walk.total;
  }
  let buildCost = 0;
  for (const material of materials) {
    const walk = walkCost(buildMaterialBook(db, material.type_id, memo).levels, material.quantity, "highest");
    if (material.quantity > 0 && walk.filled === 0) return null;
    buildCost += walk.total;
  }
  const jobCost = manufactureJobCost(db, targets, baseMaterials, memo, facility, variant);
  return offer.isk_cost * runs + inputCost + buildCost + jobCost;
}

/** Walked cost of the legs, unpriced legs counting 0 (their walk filled nothing). */
function walkedCost(lines: BreakdownLine[]): number {
  let total = 0;
  for (const line of lines) total += line.walk.total_value;
  return total;
}

function offerHasVanityTarget(db: Db, products: OfferItem[], targets: SalesTarget[], memo: OfferCalcMemo): boolean {
  const candidates = new Map<number, VanityTypeInput>();
  for (const product of products) {
    candidates.set(product.type_id, {
      type_id: product.type_id,
      name: product.type_name,
      group_id: product.group_id,
      group_name: product.group_name,
      category_id: product.category_id,
      category_name: product.category_name
    });
  }
  for (const target of targets) {
    candidates.set(target.type_id, getTypeInfo(db, target.type_id, target.name, memo));
    candidates.set(target.source_type_id, getTypeInfo(db, target.source_type_id, target.source_name, memo));
  }
  return [...candidates.values()].some(isVanityType);
}

// ---------------------------------------------------------------------------
// summarizeOfferCalc helpers
// ---------------------------------------------------------------------------

function summaryLine(line: BreakdownLine): SummaryLine {
  return {
    name: line.name,
    quantity: line.quantity,
    totalValue: line.walk.total_value,
    avgPrice: line.walk.avg_price,
    insufficientDepth: line.walk.insufficient_depth
  };
}

/** An output listing line: quantity at the cheapest ask; an output with no ask shows no value instead of 0. */
function listingSummaryLine(target: ListingTarget): SummaryLine {
  const line: SummaryLine = {
    name: target.name,
    quantity: target.quantity,
    totalValue: target.walk.total_value,
    avgPrice: target.walk.avg_price,
    insufficientDepth: false
  };
  return target.walk.ask === null ? { ...line, unpriced: true } : line;
}

/** Names an order's location: an NPC station by its SDE name, anything else null. */
export type StationNameLookup = (locationId: number) => string | null;

/**
 * A station name lookup for one batch of summaries (a response, a recompute). It remembers what
 * it read, so a batch asks the database once for each station; a new batch reads again, so a
 * name the SDE import changed is not kept. A player structure is not in the SDE and has no
 * public name: null, and the drawer shows its id.
 */
export function stationNameLookup(db: Db): StationNameLookup {
  const names = new Map<number, string | null>();
  const statement = prepareCached(db, "SELECT name FROM stations WHERE station_id=?");
  return (locationId) => {
    let name = names.get(locationId);
    if (name === undefined) {
      name = (statement.get(locationId) as { name: string } | undefined)?.name ?? null;
      names.set(locationId, name);
    }
    return name;
  };
}

/** The location fields of a source line. locationName is there only when names were looked up. */
function sourceLocation(locationId: number | null | undefined, stationName: StationNameLookup | undefined): Pick<SummaryLine, "locationId" | "locationName"> {
  const id = locationId ?? null;
  if (!stationName) return { locationId: id };
  return { locationId: id, locationName: id === null ? null : stationName(id) };
}

/** The drawer's source lines: the buy orders a buy-order sale consumes, or the ask each listing is valued at. */
function sourceOrderLines(row: OfferCalc, basis: Basis, stationName: StationNameLookup | undefined): SummaryLine[] {
  const lines: SummaryLine[] = [];
  if (basis === "instantSell") {
    for (const target of row.instant_targets) {
      for (const order of target.walk.orders) {
        if (order.is_phantom) continue;
        lines.push({
          name: target.name,
          quantity: order.consumed_qty,
          totalValue: order.consumed_qty * order.price,
          avgPrice: order.price,
          ...sourceLocation(order.location_id, stationName),
          insufficientDepth: false
        });
      }
    }
    return lines;
  }
  for (const target of row.sales_targets) {
    const { ask, total_value: totalValue } = target.walk;
    if (ask === null) continue;
    lines.push({
      name: target.name,
      quantity: target.quantity,
      totalValue,
      avgPrice: ask.price,
      ...sourceLocation(ask.location_id, stationName),
      insufficientDepth: false,
      listing: true
    });
  }
  return lines;
}

/** A required input or build material line: an unpriced leg shows no value instead of 0. */
function costSummaryLine(line: BreakdownLine): SummaryLine {
  if (!unpricedCostLeg(line)) return summaryLine(line);
  return { name: line.name, quantity: line.quantity, totalValue: null, avgPrice: null, insufficientDepth: false, unpriced: true };
}

function summaryGroup(lines: SummaryLine[], limit: number): SummaryGroup {
  // An unpriced line makes the group's total unknown rather than understated.
  const unpriced = lines.some((line) => line.unpriced);
  return {
    items: lines.slice(0, limit),
    remaining: Math.max(0, lines.length - limit),
    total: lines.length,
    names: lines.map((line) => line.name).join(", "),
    totalCost: unpriced ? null : lines.reduce((sum, line) => sum + (line.totalValue ?? 0), 0),
    ...(unpriced ? { unpriced: true as const } : {})
  };
}

// ---------------------------------------------------------------------------
// Public exports
// ---------------------------------------------------------------------------

/**
 * The row as the API serves it: the economics, and the drawer's lines in detail_summary.
 * `stationName` names the stations of the source orders; every caller that serves or stores
 * summaries passes one (stationNameLookup). Without it the lines carry the location id only.
 */
export function summarizeOfferCalc(row: OfferCalc, basis: Basis = "patientSell", stationName?: StationNameLookup): OfferSummary {
  const productLines =
    basis === "instantSell" ? row.instant_targets.map(summaryLine) : row.sales_targets.map(listingSummaryLine);
  const sourceOrders = sourceOrderLines(row, basis, stationName);

  const {
    products: _products,
    required_items: _requiredItems,
    sales_targets: _salesTargets,
    instant_targets: _instantTargets,
    input_lines: _inputLines,
    build_lines: _buildLines,
    fees: _fees,
    patient_fees: _patientFees,
    computed_at: _computedAt,
    ...summary
  } = row;

  return {
    ...summary,
    detail_summary: {
      // A missing ask makes the fee amount unknown, but the player can still price
      // the build. Send the applicable rate even on a buy-order view of the drawer.
      ...(row.sales_targets.length === 1 && row.sales_targets[0].is_bpc
        ? { buildSaleFeeRate: row.contract_priced ? 0 : row.patient_fees.salesTaxRate + row.patient_fees.brokerFeeRate }
        : {}),
      store: {
        corpName: row.corp_name,
        station: row.corp_station ?? "Unknown station",
        system: row.corp_system ?? "unknown system",
        security: row.corp_security,
        runs: row.runs,
        capitalRequired: row.capital_required,
        buildCost: row.build_cost,
        jobCost: row.job_cost,
        storeCount: row.store_count ?? row.store_options?.length ?? 1,
        storeNames: (row.store_options ?? [storeOption(row)]).map((store) => store.corp_name).join(", ")
      },
      products: summaryGroup(productLines, 2),
      // Every required item and every material: the drawer is as tall as its content, and its
      // "Copy for Multibuy" needs the whole list.
      requiredItems: summaryGroup(row.input_lines.map(costSummaryLine), row.input_lines.length),
      buildMaterials: summaryGroup(row.build_lines.map(costSummaryLine), row.build_lines.length),
      sourceOrders: summaryGroup(sourceOrders, 4)
    }
  };
}

export function calculateOffer(
  db: Db,
  offerId: number,
  query: OfferQuery = {},
  memo: OfferCalcMemo = createOfferCalcMemo()
): OfferCalc | null {
  const variant: OfferVariant = offerId >= SELL_VARIANT_OFFSET ? "sell" : "base";
  const baseOfferId = variant === "sell" ? offerId - SELL_VARIANT_OFFSET : offerId;
  const offer = getOfferBase(db, baseOfferId, memo);
  if (!offer) return null;

  const products = getOfferItems(db, "offer_products", baseOfferId, memo);
  const requiredItems = getOfferItems(db, "offer_required_items", baseOfferId, memo);
  // Manufacturer-mode facility: material efficiency (build_cost) + job-cost params.
  // Default/absent resolves to the NPC, ME-0, house-default-index facility, so the
  // default-view rows are identical to the persisted calc table (no recompute needed).
  const facility = resolveFacility(query);
  // The ISK-budget search prices capital with capitalAtRuns, which equals the
  // capital_required costLegsForRuns gives at the same run count, so the runs it settles
  // on always yield a capital_required inside the budget.
  const capitalForRuns = (probeRuns: number): number | null =>
    capitalAtRuns(db, offer, products, requiredItems, memo, facility, variant, probeRuns);
  const runs = effectiveRuns(offer.lp_cost, query.iskBudget === undefined ? null : capitalForRuns, query);
  if (runs <= 0) return null;

  const { targets, inputLines, buildLines, iskCost, inputCost, buildCost, jobCost, capitalRequired, valid } =
    costLegsForRuns(db, offer, products, requiredItems, memo, facility, variant, runs);
  if (!valid) return null;
  // A seller who lists has to match the cheapest ask to be bought first, so every unit of a
  // listing is valued at the cheapest ask (owner's decision, 2026-12-04). Nothing is taken
  // from the book, so the listing has no depth to run out of.
  const patientTargets: ListingTarget[] = targets.map((target) => {
    const copy = copySaleAsk(db, target.type_id, variant, memo);
    const asks = copy ? [{ price: copy.ask_min, qty: target.quantity }] : getBook(db, target.type_id, "sell", memo);
    return { ...target, walk: listingValue(asks, target.quantity) };
  });
  const contractPriced = (target: SalesTarget | ListingTarget): boolean =>
    copySaleAsk(db, target.type_id, variant, memo) !== null || memo.contractPricedBooks.has(target.type_id);

  const productValueInstant = targets.reduce((sum, target) => sum + target.walk.total_value, 0);
  // Contract-priced value skips the percentage market fees: item-exchange contracts pay a flat
  // creation fee (~10k ISK, noise at BPC price scale) and no sales tax. Market-priced value keeps
  // the normal tax + broker model.
  let listedValue = 0;
  let contractValuePatient = 0;
  // Outputs with no sell order and no contract ask: their listing has no price. This one list makes
  // the patient value unknown and raises NO_SELL_ORDERS below, so the two cannot disagree.
  const unlistedTargets: ListingTarget[] = [];
  for (const target of patientTargets) {
    const value = target.walk.total_value;
    if (value === null) {
      unlistedTargets.push(target);
      continue;
    }
    listedValue += value;
    if (contractPriced(target)) contractValuePatient += value;
  }
  // An output with no ask at all cannot be valued as a listing: the patient value is unknown, not 0.
  const productValuePatient = unlistedTargets.length > 0 ? null : listedValue;
  const lpCost = offer.lp_cost * runs;

  // Selling into buy orders is always a market transaction and pays sales tax.
  const fees = feeRates(query);
  // Contract-sale channel (noMarketFees): the patient listing goes on an item-exchange
  // contract instead of the market, which pays neither sales tax nor broker fee. The
  // skill-driven feeRates() floor at ~3.375% tax / 1% broker, so this is the only way to
  // model the ~0-fee contract path high-value faction LP items are actually sold through.
  // A contract cannot fill a buy order, so the instant channel keeps the market fees.
  const patientFees = query.noMarketFees ? { salesTaxRate: 0, brokerFeeRate: 0 } : fees;

  // Contract-priced targets have no bid book — public contracts are ask-only.
  // When every output is contract-priced the instant channel does not exist,
  // and pretending it nets -isk_cost would just rank honest rows as losses.
  const hasInstantChannel = targets.length === 0 || targets.some((target) => !contractPriced(target));
  // The consumed BPC was paid for in LP, not ISK: it is neither deducted from net
  // profit nor counted as deployed capital. The alternative of selling it instead
  // of building is represented by the separate (sell) variant row, not here. The job
  // installation fee, by contrast, IS real ISK the builder fronts — it deducts from
  // net (above and below) and counts toward deployed capital. A cost leg with no sell
  // orders leaves the cost unknown, and so every profit figure built on it.
  const netInstant =
    hasInstantChannel && inputCost !== null && buildCost !== null
      ? productValueInstant * (1 - fees.salesTaxRate) - iskCost - inputCost - buildCost - jobCost
      : null;
  // The fee amounts behind the two nets, for the drawer's profit block (sale_fees_* in OfferCalc).
  const saleFeesInstant = productValueInstant * fees.salesTaxRate;
  const primaryTarget = targets[0];
  const primaryPatient = patientTargets[0];
  // A copy's market history and queue belong to the original. Only the built
  // product's history is relevant, for NICHE_DEMAND below.
  const primaryCopy = primaryTarget && copySaleAsk(db, primaryTarget.type_id, variant, memo);
  const primaryHistory = primaryTarget && !primaryCopy ? getHistory(db, primaryTarget.type_id, memo) : null;
  const avgDailyVolume = primaryHistory?.avg_daily_volume_28d ?? null;
  // How much of that volume is bought from sell orders: measured from the output's trade prices,
  // or null when it is not, and the estimates below then assume half.
  const sellOrderShare = primaryHistory?.sell_order_share_28d ?? null;
  // The listing goes up at the cheapest ask, so the queue ahead of it is what is already listed
  // at that price. With no ask there is nothing to queue behind and no listing price.
  const listPrice = primaryPatient?.walk.avg_price ?? null;
  const fill: FillEstimate =
    primaryPatient && !primaryCopy && listPrice !== null
      ? estimateDaysToFill(
          getBook(db, primaryPatient.type_id, "sell", memo),
          listPrice,
          primaryPatient.quantity,
          avgDailyVolume,
          sellOrderShareOrPrior(sellOrderShare)
        )
      : emptyFillEstimate;

  const marketValuePatient = listedValue - contractValuePatient;
  let netPatient =
    productValuePatient !== null && inputCost !== null && buildCost !== null
      ? marketValuePatient * (1 - patientFees.salesTaxRate - patientFees.brokerFeeRate) +
        contractValuePatient -
        iskCost -
        inputCost -
        buildCost -
        jobCost
      : null;
  const saleFeesPatient =
    productValuePatient === null ? null : marketValuePatient * (patientFees.salesTaxRate + patientFees.brokerFeeRate);
  let patientAdjustment = 0;
  if (query.realisticPatient && fill.daysToFill !== null && netInstant !== null && netPatient !== null) {
    const relistCost =
      expectedRelists(fill.daysToFill) *
      (1 - relistDiscount(query.advBro ?? 0)) *
      patientFees.brokerFeeRate *
      marketValuePatient;
    const realistic = effectivePatientNet(netInstant, netPatient - relistCost, fill.daysToFill);
    patientAdjustment = netPatient - realistic;
    netPatient = realistic;
  }

  // Contract-priced targets have no order book BY DEFINITION — an empty buy side
  // is not "insufficient depth" and zero orders are not a "thin book". Their one
  // honest signal is the CONTRACT_PRICED flag below; market-microstructure flags
  // would make every such row suspicious-by-construction and hide it. Their cost
  // legs are checked like any other row's, and a cost leg priced from contract asks
  // gets CONTRACT_PRICED_INPUT in place of the sell-order rules (materialCostLineFlags).
  // Plain loops, one pass per leg list: this runs for every row of every live listing,
  // and on the common row nothing is short or unpriced, so nothing is built. A sell-order
  // listing takes no order from the book, so it is never a short leg.
  const shortLegs: string[] = [];
  const unpricedLegs: string[] = [];
  for (const target of targets) {
    if (target.walk.insufficient_depth && !contractPriced(target)) shortLegs.push(`output ${target.name} (buy orders)`);
  }
  for (const line of inputLines) {
    if (unpricedCostLeg(line)) unpricedLegs.push(`required input ${line.name}`);
    else if (line.walk.insufficient_depth) shortLegs.push(`required input ${line.name}`);
  }
  for (const line of buildLines) {
    if (unpricedCostLeg(line)) unpricedLegs.push(`build material ${line.name}`);
    else if (line.walk.insufficient_depth) shortLegs.push(`build material ${line.name}`);
  }
  const depthFlag = insufficientDepthFlag(shortLegs);
  const unpricedFlag = unpricedInputFlag(unpricedLegs);
  // Every output whose listing has no price is named; only the primary output gets the per-leg
  // market flags, and it drops the sell-book ones when its own listing is among them.
  const noSellFlag = noSellOrdersFlag(unlistedTargets.map((target) => `output ${target.name}`));
  const primarySellBook: LegSellBook | null = primaryPatient
    ? { queueAheadQty: fill.queueAhead, hasSellOrders: !unlistedTargets.includes(primaryPatient) }
    : null;
  // Which cost legs are large enough to flag is judged against the capital that is priced:
  // with an unpriced leg that is the other legs' cost (never shown as the row's cost).
  const pricedCapital = capitalRequired ?? iskCost + jobCost + walkedCost(inputLines) + walkedCost(buildLines);

  const flags = [
    ...(noSellFlag ? [noSellFlag] : []),
    ...(primaryTarget && primarySellBook && !contractPriced(primaryTarget)
      ? lineQualityFlags(db, primaryTarget, "Output", memo, primarySellBook)
      : []),
    ...(depthFlag ? [depthFlag] : []),
    ...(unpricedFlag ? [unpricedFlag] : []),
    ...materialCostLineFlags(db, inputLines, "Required input", pricedCapital, memo),
    ...materialCostLineFlags(db, buildLines, "Build material", pricedCapital, memo)
  ];
  const contractPricedRow = patientTargets.some(contractPriced);
  for (const target of patientTargets) {
    if (!contractPriced(target)) continue;
    const contract = memo.contractPrice.get(target.type_id);
    if (!contract) continue;
    flags.push({
      code: "CONTRACT_PRICED",
      severity: "warn",
      message: `Output ${target.name}: Valued from ${contract.ask_count} public-contract asks (as of ${contract.updated_at.slice(0, 10)}); sells via contracts only, no instant-sell channel.`
    });
    // A contract-priced BPC competes for a market that consumes the BUILT product.
    // When one copy covers half a day or more of the product's entire Jita volume,
    // global demand for fresh copies is a handful per day — say so with numbers.
    const recipe = getRecipe(db, target.type_id, memo);
    const dailyVolume = recipe ? getHistory(db, recipe.product_type_id, memo)?.avg_daily_volume_28d : null;
    if (recipe && dailyVolume && dailyVolume > 0) {
      const daysOfDemand = (target.quantity * recipe.runs) / dailyVolume;
      if (daysOfDemand >= 0.5) {
        flags.push({
          code: "NICHE_DEMAND",
          severity: "warn",
          message:
            `Output ${target.name}: One ${target.quantity}-run copy ≈ ${daysOfDemand.toFixed(1)} days of total Jita demand for ` +
            `${getTypeName(db, recipe.product_type_id, memo)} (~${Math.round(dailyVolume).toLocaleString("en-US")}/day); sale velocity, not LP/hour, is the bottleneck.`
        });
      }
    }
  }

  const cargo = targets.reduce((sum, target) => sum + getPackagedVolume(db, target.type_id, memo) * target.quantity, 0);
  const daysOfSupply = primaryTarget && avgDailyVolume && avgDailyVolume > 0 ? primaryTarget.quantity / avgDailyVolume : null;
  const instantRatio = lpCost > 0 && netInstant !== null ? netInstant / lpCost : null;
  const patientRatio = lpCost > 0 && netPatient !== null ? netPatient / lpCost : null;
  const selectedRatio = ratioForBasis(instantRatio, patientRatio, valuationBasis(query));
  // The ISK/hour cap counts the volume of the side the selected ratio sells on.
  const volumeShare = sideVolumeShare(saleSideForBasis(instantRatio, patientRatio, valuationBasis(query)), sellOrderShare);
  const lpPerDay = sellableLpPerDay(lpCost, daysOfSupply, volumeShare);
  const lpPerDayFlag = lowLpPerDayFlag(lpPerDay);
  if (lpPerDayFlag) flags.push(lpPerDayFlag);
  const isVanity = offerHasVanityTarget(db, products, targets, memo);

  // (sell) rows flip the BPC to a direct contract sale: the only ISK "capital" is
  // the token LP-store fee (no materials, no build), so net / fee balloons into the
  // thousands of percent and means nothing — the row's real cost is LP, which ROI
  // can't express. Suppress it like isk_per_hour; isk_per_lp carries the signal.
  const roiInstant =
    variant === "sell" || capitalRequired === null || capitalRequired <= 0 || netInstant === null
      ? null
      : netInstant / capitalRequired;
  const roiPatient =
    variant === "sell" || capitalRequired === null || capitalRequired <= 0 || netPatient === null
      ? null
      : netPatient / capitalRequired;

  return {
    offer_id: variant === "sell" ? offer.offer_id + SELL_VARIANT_OFFSET : offer.offer_id,
    corp_id: offer.corp_id,
    corp_name: offer.corp_name,
    risk_tier: normalizeRiskTier(offer.risk_tier),
    access_risk_tier: normalizeRiskTier(offer.access_risk_tier),
    corp_system: offer.hq_system_name,
    corp_station: offer.hq_station_name,
    corp_security: offer.hq_security_status,
    lp_source_tier: offer.lp_source_tier,
    has_level5_agent: offer.has_level5_agent === 1,
    offer_name: targets
      .map((target) => {
        if (target.is_bpc) return `${target.source_name} (manufacture)`;
        if (variant === "sell") return `${target.name} (sell)`;
        return target.name;
      })
      .join(" + "),
    lp_cost: lpCost,
    isk_cost: iskCost,
    runs,
    required_standing: offer.required_standing,
    is_fw: offer.is_fw === 1,
    is_vanity: isVanity,
    products,
    required_items: requiredItems,
    sales_targets: patientTargets,
    instant_targets: targets,
    input_lines: inputLines,
    build_lines: buildLines,
    product_value_instant: productValueInstant,
    product_value_patient: productValuePatient,
    input_cost: inputCost,
    build_cost: buildCost,
    job_cost: jobCost,
    sale_fees_instant: saleFeesInstant,
    sale_fees_patient: saleFeesPatient,
    patient_adjustment: patientAdjustment,
    net_profit_instant: netInstant,
    net_profit_patient: netPatient,
    isk_per_lp: selectedRatio,
    isk_per_lp_instant: instantRatio,
    isk_per_lp_patient: patientRatio,
    capital_required: capitalRequired,
    roi_instant: roiInstant,
    roi_patient: roiPatient,
    days_of_supply: daysOfSupply,
    days_to_fill: fill.daysToFill,
    fill_queue_ahead: primaryPatient && !primaryCopy ? fill.queueAhead : null,
    avg_daily_volume_28d: avgDailyVolume,
    sell_order_share: sellOrderShare,
    cargo_m3: cargo,
    contract_priced: contractPricedRow,
    // Contract-priced rows: isk_per_lp is a real marginal rate, but no hourly
    // rate exists — demand caps at a handful of contracts per day, not LP/hour.
    // No rate on this path (persist/compute) yields null, matching the old
    // `query.lpPerHour &&` truthiness (undefined/0 rate → null). The other rows count at
    // most the LP a day whose output the market takes (lpPerDay).
    sellable_volume_share: volumeShare,
    sellable_lp_per_day: lpPerDay,
    isk_per_hour: iskPerHour(selectedRatio, query.lpPerHour ?? 0, contractPricedRow, lpPerDay),
    fees,
    patient_fees: patientFees,
    flags,
    fetched_at: offer.fetched_at,
    computed_at: nowIso()
  };
}

// ---------------------------------------------------------------------------
// calcRowsExist — used by offer-list only, exported for it
// ---------------------------------------------------------------------------

export function calcRowsExist(db: Db): boolean {
  return Boolean(statements(db).calcRowsExist.get([]));
}

// ---------------------------------------------------------------------------
// withStoreOptions — used by offer-list for store grouping
// ---------------------------------------------------------------------------

export function withStoreOptions(row: OfferCalc, options: StoreOption[]): OfferCalc {
  const storeOptions = uniqueStoreOptionsByCorpId(options);
  return {
    ...row,
    access_risk_tier: leastRiskTier(storeOptions.map((store) => store.access_risk_tier)),
    store_count: storeOptions.length,
    store_options: storeOptions
  };
}
