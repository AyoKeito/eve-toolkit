import type { Db } from "../db.js";
import { inReadTransaction, nowIso } from "../db.js";
import { compressBrotli } from "./compress.js";
import { type Basis, type OfferQuery, type OfferSummary, type SortBy } from "../calc/ratio.js";
// Value imports come from the leaf modules, not the ratio.js barrel: the barrel
// re-exports offer-persist, which value-imports this module, so routing a value
// through it would create a partial-export init cycle. (The ratio.js imports above
// are type-only and erased at runtime, so they carry no such edge.)
import { listOfferCalcs } from "../calc/offer-list.js";
import type { MarketSnapshot } from "../calc/market-snapshot.js";
import { SELL_VARIANT_OFFSET, stationNameLookup, summarizeOfferCalc } from "../calc/offer-calc.js";
// Value imports from the leaf modules (not the ratio.js barrel — see note above).
import {
  DEFAULT_LP_PER_HOUR,
  iskPerHour,
  ratioForBasis,
  saleSideForBasis,
  sellableLpPerDay,
  sideVolumeShare
} from "../calc/offer-types.js";
import { offerOrderBySql, sortBindings } from "../calc/offer-sort.js";
import { leastRiskTier, normalizeRiskTier, type RiskTier } from "../calc/risk.js";
import { namesGroupBefore, uniqueStoreOptionsByCorpId } from "./offer-grouping.js";
import { computeGenerationEtag, currentComputeGeneration } from "./compute-generation.js";
import type { CachedResponse } from "./response-cache.js";

type ResponseCacheRow = {
  generation: number;
  content_type: string;
  body: Buffer;
  body_brotli: Buffer | null;
  etag: string;
};

/** One response_cache row as built: its body, brotli copy and generation ETag. */
export interface BuiltResponseCacheRecord {
  cacheKey: string;
  generation: number;
  contentType: string;
  body: Buffer;
  bodyBrotli: Buffer;
  etag: string;
  computedAt: string;
}

type SummaryCacheRow = {
  offer_id: number;
  corp_id: number;
  corp_name: string;
  corp_system: string | null;
  corp_station: string | null;
  corp_security: number | null;
  risk_tier: string;
  access_risk_tier: string;
  lp_source_tier: string;
  offer_name: string;
  product_signature: string;
  required_signature: string;
  required_standing: number | null;
  is_fw: number;
  lp_cost: number;
  isk_cost: number;
  isk_per_lp_instant: number | null;
  isk_per_lp_patient: number | null;
  roi_instant: number | null;
  avg_daily_volume_28d: number | null;
  days_of_supply: number | null;
  days_to_fill: number | null;
  /** Measured sell-order share of the primary output; null when it is not measured. */
  sell_order_share: number | null;
  cargo_m3: number | null;
  flags_json: string;
};

/**
 * The response cache key fields of an offer query: every value that equals its default left out.
 * Pass a canonical query (api/query.ts: canonicalOfferQuery for a list, canonicalOfferDetailQuery
 * for one offer), so equivalent requests share a key; the routes do.
 *
 * The LP/hour rate is in the key under the ISK/hour sort only. That order depends on the rate
 * (a row is capped where one hour of LP is more than its market takes in a day), so two rates
 * give two lists. Under every other sort the rate changes isk_per_hour and nothing else, and
 * sendCachedResponse rewrites that figure per request (applyLpPerHour).
 */
export function normalizeOfferQuery(query: OfferQuery): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  if (query.n !== undefined && query.n !== 100) out.n = query.n;
  if (query.basis !== undefined && query.basis !== "best") out.basis = query.basis;
  if (query.corp !== undefined) out.corp = query.corp;
  if (query.faction !== undefined) out.faction = query.faction;
  if (query.minLp !== undefined) out.minLp = query.minLp;
  if (query.maxRiskTier !== undefined && query.maxRiskTier !== "NULLSEC") out.maxRiskTier = query.maxRiskTier;
  if (query.minVolume !== undefined && query.minVolume !== 0) out.minVolume = query.minVolume;
  if (query.minLpPerDay !== undefined && query.minLpPerDay > 0) out.minLpPerDay = query.minLpPerDay;
  if (query.maxM3 !== undefined) out.maxM3 = query.maxM3;
  if (query.jita44Only) out.jita44Only = true;
  // The same switch can tighten an item search or relax the ordinary leaderboard.
  const searching = Boolean(query.search);
  if (query.hideSuspicious !== undefined && query.hideSuspicious === searching) out.hideSuspicious = query.hideSuspicious;
  if (query.hideVanity === false) out.hideVanity = false;
  if (query.hideNoSecurity) out.hideNoSecurity = true;
  if (query.bpc !== undefined && query.bpc !== (searching ? "all" : "none")) out.bpc = query.bpc;
  if (query.standardLpOnly) out.standardLpOnly = true;
  if (query.level5Missions !== undefined && query.level5Missions !== "show") out.level5Missions = query.level5Missions;
  if (query.showDuplicateStores) out.showDuplicateStores = true;
  if (query.acc !== undefined && query.acc !== 0) out.acc = query.acc;
  if (query.bro !== undefined && query.bro !== 0) out.bro = query.bro;
  if (query.realisticPatient) out.realisticPatient = true;
  // Manufacturer-mode overrides change the live-computed economics (fees, ME,
  // job cost) away from the persisted/materialized default-view rows, so they MUST
  // participate in the response cache key or an override request short-circuits to
  // the materialized default body before the live-path guards in offer-list run.
  if (query.noMarketFees) out.noMarketFees = true;
  if (query.facility !== undefined && query.facility !== "npc") out.facility = query.facility;
  if (query.costIndex !== undefined) out.costIndex = query.costIndex;
  if (query.advBro !== undefined && query.advBro !== 0) out.advBro = query.advBro;
  if (query.factionStand !== undefined && query.factionStand !== 0) out.factionStand = query.factionStand;
  if (query.corpStand !== undefined && query.corpStand !== 0) out.corpStand = query.corpStand;
  if (query.maxStanding !== undefined && query.maxStanding !== 0) out.maxStanding = query.maxStanding;
  if (query.runs !== undefined) out.runs = query.runs;
  if (query.lpBudget !== undefined) out.lpBudget = query.lpBudget;
  if (query.iskBudget !== undefined) out.iskBudget = query.iskBudget;
  if (query.sortBy !== undefined && query.sortBy !== "iskPerLp") out.sortBy = query.sortBy;
  if (query.sortBy === "iskPerHour" && query.lpPerHour !== undefined && query.lpPerHour !== DEFAULT_LP_PER_HOUR) {
    out.lpPerHour = query.lpPerHour;
  }
  if (query.search?.trim()) out.search = query.search.trim();
  if (query.corpSearch?.trim()) out.corpSearch = query.corpSearch.trim();
  return out;
}

export function responseCacheKey(path: string, query: OfferQuery | Record<string, unknown>): string {
  const normalized = normalizeOfferQuery(query as OfferQuery);
  const keys = Object.keys(normalized).sort();
  // encodeURIComponent both sides so a free-text value containing "&" or "=" (only search /
  // corpSearch can) cannot merge into an adjacent pair. Without this, {corpSearch:"x&search=y"}
  // and {corpSearch:"x", search:"y"} produced the identical key and served one query's cached
  // body + ETag for the other. Numeric/enum/boolean values encode to themselves, so the common
  // materialized keys stay byte-identical (no cache migration).
  return `${path} ${keys
    .map((key) => `${encodeURIComponent(key)}=${encodeURIComponent(String(normalized[key]))}`)
    .join("&")}`;
}

export function readMaterializedResponse(db: Db, key: string): CachedResponse | null {
  const row = db
    .prepare("SELECT generation, content_type, body, body_brotli, etag FROM response_cache WHERE cache_key=?")
    .get(key) as ResponseCacheRow | undefined;
  if (!row) return null;
  if (row.generation !== currentComputeGeneration(db)) return null;
  if (row.etag !== computeGenerationEtag(row.generation)) return null;
  return {
    body: row.body,
    brotli: row.body_brotli ?? undefined,
    etag: row.etag,
    contentType: row.content_type
  };
}

function csvCell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  // Formula-injection guard. A plain negative number ("-0.53", "-1.5e+21") is data, not a
  // formula, and apostrophe-prefixing it turned every losing offer's metrics into text.
  const formulaRisk = /^[=+\-@\t\r]/.test(text) && !/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(text);
  const safeText = formulaRisk ? `'${text}` : text;
  return /[",\n\r]/.test(text) || formulaRisk ? `"${safeText.replaceAll('"', '""')}"` : safeText;
}

export function offerRowsToCsv(rows: OfferSummary[]): string {
  const headers = [
    "rank",
    "offer_id",
    "corp",
    "stores",
    "risk_tier",
    "access_risk_tier",
    "offer",
    "lp_cost",
    "isk_cost",
    "isk_per_lp",
    "isk_per_lp_instant",
    "isk_per_lp_patient",
    "roi_instant",
    "avg_daily_volume_28d",
    "days_to_fill",
    "cargo_m3",
    "flags",
    // Added after flags so every earlier column keeps its position: a spreadsheet that reads
    // the export by column letter still reads the same figures.
    "isk_per_hour",
    "sellable_lp_per_day"
  ];
  return `${[
    headers.join(","),
    ...rows.map((row) =>
      [
        row.rank,
        row.offer_id,
        row.corp_name,
        row.store_count ?? 1,
        row.risk_tier,
        row.access_risk_tier,
        row.offer_name,
        row.lp_cost,
        row.isk_cost,
        row.isk_per_lp,
        row.isk_per_lp_instant,
        row.isk_per_lp_patient,
        row.roi_instant,
        row.avg_daily_volume_28d,
        row.days_to_fill,
        row.cargo_m3,
        row.flags.map((flag) => flag.code).join("|"),
        row.isk_per_hour,
        row.sellable_lp_per_day
      ]
        .map(csvCell)
        .join(",")
    )
  ].join("\n")}\n`;
}

function fallbackSummary(row: SummaryCacheRow, basis: Basis = "best"): OfferSummary {
  const flags = currentFlags(row);
  const selectedRatio = ratioForBasis(row.isk_per_lp_instant, row.isk_per_lp_patient, basis);
  const volumeShare = sideVolumeShare(saleSideForBasis(row.isk_per_lp_instant, row.isk_per_lp_patient, basis), row.sell_order_share);
  const lpPerDay = sellableLpPerDay(row.lp_cost, row.days_of_supply, volumeShare);
  return {
    rank: undefined,
    offer_id: row.offer_id,
    corp_id: row.corp_id,
    corp_name: row.corp_name,
    risk_tier: normalizeRiskTier(row.risk_tier as RiskTier) as OfferSummary["risk_tier"],
    access_risk_tier: normalizeRiskTier(row.access_risk_tier as RiskTier) as OfferSummary["access_risk_tier"],
    corp_system: null,
    corp_station: null,
    corp_security: null,
    lp_source_tier: row.lp_source_tier as OfferSummary["lp_source_tier"],
    has_level5_agent: false,
    offer_name: row.offer_name,
    lp_cost: row.lp_cost,
    isk_cost: row.isk_cost,
    runs: 1,
    required_standing: row.required_standing,
    is_fw: row.is_fw === 1,
    is_vanity: false,
    product_value_instant: 0,
    // No persisted summary means the listing value, costs and profits are unknown, not 0.
    // persistCalcs writes a summary for every row, so this only runs for a calc row inserted
    // some other way. product_value_instant has no unknown state in OfferSummary and stays 0.
    product_value_patient: null,
    input_cost: null,
    build_cost: null,
    job_cost: 0,
    // Null, not 0: the page prints the profit sum only for a row that has this amount.
    sale_fees_instant: null,
    sale_fees_patient: null,
    patient_adjustment: 0,
    net_profit_instant: null,
    net_profit_patient: null,
    isk_per_lp: selectedRatio,
    isk_per_lp_instant: row.isk_per_lp_instant,
    isk_per_lp_patient: row.isk_per_lp_patient,
    capital_required: null,
    roi_instant: row.roi_instant,
    roi_patient: null,
    days_of_supply: row.days_of_supply,
    days_to_fill: row.days_to_fill,
    fill_queue_ahead: null,
    avg_daily_volume_28d: row.avg_daily_volume_28d,
    sell_order_share: row.sell_order_share,
    cargo_m3: row.cargo_m3 ?? 0,
    contract_priced: false,
    sellable_volume_share: volumeShare,
    sellable_lp_per_day: lpPerDay,
    isk_per_hour: iskPerHour(selectedRatio, DEFAULT_LP_PER_HOUR, false, lpPerDay),
    flags,
    fetched_at: "",
    detail_summary: {
      store: {
        corpName: row.corp_name,
        station: "Unknown station",
        system: "unknown system",
        security: null,
        runs: 1,
        capitalRequired: 0,
        buildCost: 0,
        jobCost: 0,
        storeCount: 1,
        storeNames: row.corp_name
      },
      products: { items: [], remaining: 0, total: 0, names: row.offer_name, totalCost: 0 },
      requiredItems: { items: [], remaining: 0, total: 0, names: "", totalCost: 0 },
      buildMaterials: { items: [], remaining: 0, total: 0, names: "", totalCost: 0 },
      sourceOrders: { items: [], remaining: 0, total: 0, names: "", totalCost: 0 }
    }
  };
}

function currentFlags(row: SummaryCacheRow): OfferSummary["flags"] {
  return JSON.parse(row.flags_json || "[]") as OfferSummary["flags"];
}

type StoreOptionRow = NonNullable<OfferSummary["store_options"]>[number];

/** The store option the live path builds (offer-types storeOption) from the same corporation row. */
function storeOptionFromRow(row: SummaryCacheRow): StoreOptionRow {
  return {
    corp_id: row.corp_id,
    corp_name: row.corp_name,
    risk_tier: normalizeRiskTier(row.risk_tier as RiskTier) as OfferSummary["risk_tier"],
    access_risk_tier: normalizeRiskTier(row.access_risk_tier as RiskTier) as OfferSummary["access_risk_tier"],
    corp_system: row.corp_system,
    corp_station: row.corp_station,
    corp_security: row.corp_security
  };
}

function groupSignature(row: SummaryCacheRow): string {
  return JSON.stringify({
    lpCost: row.lp_cost,
    iskCost: row.isk_cost,
    requiredStanding: row.required_standing,
    isFw: row.is_fw,
    lpSourceTier: row.lp_source_tier,
    products: row.product_signature,
    required: row.required_signature
  });
}

function uniqueStoreOptions(options: StoreOptionRow[]): StoreOptionRow[] {
  return uniqueStoreOptionsByCorpId(options);
}

/** Sorts whose default-view first page (n=100) is materialized on every recompute. The hot price
 * tier is ranked from these lists (calc/hot-tier.ts). */
export const materializedSorts100: readonly SortBy[] = ["iskPerLp", "instant", "patient", "lp", "isk", "roi", "iskPerHour", "volume", "lpPerDay"];
/** Sorts also materialized at n=200 and n=500. */
export const materializedSortsDeep: readonly SortBy[] = ["iskPerLp", "instant", "patient", "volume"];

/** Every calc row the canonical default view shows, in list order, without the summary JSON. */
function canonicalOfferRowsInOrder(db: Db, sortBy: SortBy, basis: Basis): SummaryCacheRow[] {
  // No LIMIT: duplicate stores of one economics group can sit anywhere among their tied
  // rows, and a group can have 100+ stores, so any raw-row cap can cut groups or stores
  // the live path keeps. The rows are small; only the kept groups' summaries are parsed.
  return db.prepare(`
    SELECT
      calc.offer_id,
      calc.corp_id,
      corp.name AS corp_name,
      corp.hq_system_name AS corp_system,
      corp.hq_station_name AS corp_station,
      corp.hq_security_status AS corp_security,
      calc.risk_tier,
      COALESCE(NULLIF(calc.access_risk_tier, ''), calc.risk_tier) AS access_risk_tier,
      calc.lp_source_tier,
      calc.offer_name,
      calc.product_signature,
      calc.required_signature,
      calc.required_standing,
      calc.is_fw,
      o.lp_cost,
      o.isk_cost,
      calc.isk_per_lp_instant,
      calc.isk_per_lp_patient,
      calc.roi_instant,
      calc.avg_daily_volume_28d,
      calc.days_of_supply,
      calc.days_to_fill,
      calc.sell_order_share,
      calc.cargo_m3,
      calc.flags_json
    FROM calc
    JOIN offers o ON o.offer_id=(CASE WHEN calc.offer_id >= ${SELL_VARIANT_OFFSET} THEN calc.offer_id - ${SELL_VARIANT_OFFSET} ELSE calc.offer_id END)
    JOIN corporations corp ON corp.corp_id=calc.corp_id
    WHERE calc.is_vanity=0
      AND calc.is_suspicious=0
      AND corp.has_earnable_lp_source=1
      AND calc.has_manufactured_bpc=0
      AND calc.offer_id < ${SELL_VARIANT_OFFSET}
      AND COALESCE(calc.avg_daily_volume_28d, 0)>=0
    ORDER BY ${offerOrderBySql(sortBy, basis)}
  `).all(...sortBindings(sortBy, DEFAULT_LP_PER_HOUR)) as SummaryCacheRow[];
}

function canonicalOfferRows(db: Db, limit: number, sortBy: SortBy = "iskPerLp", basis: Basis = "best"): OfferSummary[] {
  // Group exactly as the live path does: the first `limit` economics groups in list order,
  // each with every store that shares its economics, wherever those stores sit in the order,
  // and named by the store first in its store_options (namesGroupBefore, as offer-list's
  // addGroupedRow). `head` is that store's row: its summary and ids are the row's.
  const groups = new Map<string, { head: SummaryCacheRow; stores: StoreOptionRow[] }>();
  for (const row of canonicalOfferRowsInOrder(db, sortBy, basis)) {
    const key = groupSignature(row);
    const existing = groups.get(key);
    if (existing) {
      existing.stores.push(storeOptionFromRow(row));
      if (namesGroupBefore(row, existing.head)) existing.head = row;
    } else if (groups.size < limit) groups.set(key, { head: row, stores: [storeOptionFromRow(row)] });
  }

  const summaryStmt = db.prepare("SELECT api_summary_json FROM calc WHERE offer_id=?");
  return [...groups.values()].map(({ head, stores }, index) => {
    const json = summaryStmt.pluck().get(head.offer_id) as string | null | undefined;
    const parsed = json ? (JSON.parse(json) as OfferSummary) : fallbackSummary(head, basis);
    const selectedRatio = ratioForBasis(head.isk_per_lp_instant, head.isk_per_lp_patient, basis);
    parsed.flags = currentFlags(head);
    parsed.isk_per_lp = selectedRatio;
    parsed.isk_per_lp_instant = head.isk_per_lp_instant;
    parsed.isk_per_lp_patient = head.isk_per_lp_patient;
    // From the LP cost, days of supply and sell-order share the ORDER BY read, for the side the
    // basis ratio sells on, so the ISK/hour figures and the ISK/hour order agree whatever the
    // stored summary holds (it was computed on the best basis).
    parsed.sell_order_share = head.sell_order_share;
    parsed.sellable_volume_share = sideVolumeShare(
      saleSideForBasis(head.isk_per_lp_instant, head.isk_per_lp_patient, basis),
      head.sell_order_share
    );
    parsed.sellable_lp_per_day = sellableLpPerDay(head.lp_cost, head.days_of_supply, parsed.sellable_volume_share);
    parsed.isk_per_hour = iskPerHour(selectedRatio, DEFAULT_LP_PER_HOUR, parsed.contract_priced, parsed.sellable_lp_per_day);
    parsed.risk_tier = normalizeRiskTier(parsed.risk_tier as RiskTier) as OfferSummary["risk_tier"];
    const storeOptions = uniqueStoreOptions(stores);
    parsed.store_count = storeOptions.length;
    parsed.store_options = storeOptions;
    parsed.access_risk_tier = leastRiskTier(storeOptions.map((option) => option.access_risk_tier));
    parsed.detail_summary.store.storeCount = storeOptions.length;
    parsed.detail_summary.store.storeNames = storeOptions.map((option) => option.corp_name).join(", ");
    return { ...parsed, rank: index + 1 };
  });
}

/** A /api/corps faction entry: a faction with at least one listed corporation. */
export interface CorpPickerFaction {
  faction_id: number;
  name: string;
  /** How many of the listed corporations (the body's rows) belong to the faction. */
  corp_count: number;
  /** Their corp ids, ascending: the page resolves a one-corporation faction to its corporation. */
  corp_ids: number[];
}

/**
 * The /api/corps body. `rows`: the listed corporations, those with an LP store and an earnable
 * LP source, by name. `factions`: one entry per faction of those corporations, by name; the
 * offers `faction` filter (offer-list buildCoreFilterClauses) takes the same corporations. A
 * listed corporation whose faction has no factions row (none in build 3772124) is in rows and in
 * no faction entry; the SDE import logs it.
 */
export function canonicalCorps(db: Db): { rows: unknown[]; factions: CorpPickerFaction[] } {
  const rows = db.prepare(`
    SELECT corp_id, name, risk_tier, COALESCE(NULLIF(access_risk_tier, ''), risk_tier) AS access_risk_tier, lp_source_tier
    FROM corporations
    WHERE has_lp_store=1
      AND has_earnable_lp_source=1
    ORDER BY name COLLATE NOCASE ASC, corp_id ASC
  `).all();
  const memberships = db.prepare(`
    SELECT f.faction_id, f.name, c.corp_id
    FROM corporations c
    JOIN factions f ON f.faction_id=c.faction_id
    WHERE c.has_lp_store=1
      AND c.has_earnable_lp_source=1
    ORDER BY f.name COLLATE NOCASE ASC, f.faction_id ASC, c.corp_id ASC
  `).all() as Array<{ faction_id: number; name: string; corp_id: number }>;
  const factions = new Map<number, CorpPickerFaction>();
  for (const { faction_id, name, corp_id } of memberships) {
    const entry = factions.get(faction_id) ?? { faction_id, name, corp_count: 0, corp_ids: [] };
    entry.corp_ids.push(corp_id);
    entry.corp_count = entry.corp_ids.length;
    factions.set(faction_id, entry);
  }
  return { rows, factions: [...factions.values()] };
}

function buildResponseRecord(
  cacheKey: string,
  generation: number,
  contentType: string,
  bodyText: string,
  onCompressMs: (ms: number) => void
): BuiltResponseCacheRecord {
  const body = Buffer.from(bodyText);
  const compressStart = Date.now();
  const bodyBrotli = compressBrotli(body);
  onCompressMs(Date.now() - compressStart);
  return {
    cacheKey,
    generation,
    contentType,
    body,
    bodyBrotli,
    etag: computeGenerationEtag(generation),
    computedAt: nowIso()
  };
}

function offerQueryFor(n: number, sortBy: SortBy): OfferQuery {
  return sortBy === "iskPerLp" ? { n } : { n, sortBy };
}

// The manufacturer-mode landing combo (web/lp/app.js setMfgMode): contract-sale
// fees off + null-sec T2 facility + blueprints-only build rows. These overrides force
// the live calc path, so without materialization every cold request recomputes the
// catalog; baking the landing state here serves it from response_cache like the
// default view. Other facility / cost-index / sort combos still fall through to live.
//
// hideSuspicious and lpPerHour mirror the defaults parseOfferQuery applies to the
// landing request (which sets neither explicitly): without hideSuspicious the cached
// body would keep suspicious rows the live path drops, and without lpPerHour every row
// would serve isk_per_hour=null. normalizeOfferQuery leaves both out (hideSuspicious true and
// the default rate are the defaults), so the response cache key stays identical to the live
// request's.
const MANUFACTURER_PRESET: OfferQuery = {
  bpc: "manufacture",
  noMarketFees: true,
  facility: "null-t2",
  hideSuspicious: true,
  lpPerHour: DEFAULT_LP_PER_HOUR
};

function materializeManufacturerPreset(
  db: Db,
  addResponse: (cacheKey: string, contentType: string, bodyText: string) => void,
  snapshot: MarketSnapshot | undefined
): void {
  // One live pass at the deepest n + landing sort; the shallower n bodies are slices
  // of the same iskPerLp-sorted, grouped, ranked list (listOfferCalcs groups before
  // the n-slice, so slicing the n=500 list yields exactly the n=100 / n=200 lists).
  // baseOfferIds restricts to manufacture rows, so this computes only buildable offers.
  const ranked = listOfferCalcs(db, { ...MANUFACTURER_PRESET, n: 500, sortBy: "iskPerLp" }, snapshot);
  const stationName = stationNameLookup(db);
  for (const n of [100, 200, 500]) {
    const rows = ranked.slice(0, n).map((row, index) => summarizeOfferCalc({ ...row, rank: index + 1 }, undefined, stationName));
    const key = responseCacheKey("/api/offers/top", { ...MANUFACTURER_PRESET, n, sortBy: "iskPerLp" });
    addResponse(key, "application/json; charset=utf-8", JSON.stringify({ rows }));
  }
}

/**
 * Called with each canonical default list materialized: the sort, the list size n, and the
 * offer_id of every row (economics group head) in list order.
 */
export type CanonicalListObserver = (sortBy: SortBy, n: number, offerIds: number[]) => void;

export interface BuiltCanonicalResponses {
  records: BuiltResponseCacheRecord[];
  /** Building the bodies, without compression. */
  buildMs: number;
  compressMs: number;
}

/**
 * Build every materialized response body (the canonical lists, CSV, /api/corps, the manufacturer
 * preset) from the stored calc rows, for `generation`. Writes nothing. The manufacturer preset is
 * computed live, priced from `snapshot` (default: `db`'s current market snapshot); the recompute
 * passes the one it priced the calc rows from.
 */
export function buildCanonicalResponses(
  db: Db,
  generation: number,
  onCanonicalList?: CanonicalListObserver,
  snapshot?: MarketSnapshot
): BuiltCanonicalResponses {
  const startedAt = Date.now();
  let compressMs = 0;
  const records: BuiltResponseCacheRecord[] = [];

  function addResponse(cacheKey: string, contentType: string, bodyText: string): void {
    records.push(
      buildResponseRecord(cacheKey, generation, contentType, bodyText, (ms) => {
        compressMs += ms;
      })
    );
  }

  for (const n of [100, 200, 500]) {
    const sorts = n === 100 ? materializedSorts100 : materializedSortsDeep;
    let iskPerLpRows: OfferSummary[] | null = null;
    for (const sortBy of sorts) {
      const rows = canonicalOfferRows(db, n, sortBy);
      onCanonicalList?.(sortBy, n, rows.map((row) => row.offer_id));
      const key = responseCacheKey("/api/offers/top", offerQueryFor(n, sortBy));
      addResponse(key, "application/json; charset=utf-8", JSON.stringify({ rows }));
      if (n === 100 && sortBy === "iskPerLp") {
        iskPerLpRows = rows;
      }
    }
    if (n === 100 && iskPerLpRows) {
      const csvKey = responseCacheKey("/api/offers/top.csv", { n });
      addResponse(csvKey, "text/csv; charset=utf-8", offerRowsToCsv(iskPerLpRows));
    }
  }
  const corpsKey = responseCacheKey("/api/corps", {});
  addResponse(corpsKey, "application/json; charset=utf-8", JSON.stringify(canonicalCorps(db)));

  materializeManufacturerPreset(db, addResponse, snapshot);

  return { records, buildMs: Math.max(0, Date.now() - startedAt - compressMs), compressMs };
}

const upsertResponseSql = `
    INSERT INTO response_cache(cache_key, generation, content_type, body, body_brotli, etag, computed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET
      generation=excluded.generation,
      content_type=excluded.content_type,
      body=excluded.body,
      body_brotli=excluded.body_brotli,
      etag=excluded.etag,
      computed_at=excluded.computed_at
  `;

/** A stored response body, for comparing with a newly built one. */
export interface StoredResponseBody {
  content_type: string;
  body: Buffer;
}

/** Every stored response body by cache key. */
export function readStoredResponseBodies(db: Db): Map<string, StoredResponseBody> {
  const rows = db.prepare("SELECT cache_key, content_type, body FROM response_cache").all() as Array<StoredResponseBody & { cache_key: string }>;
  return new Map(rows.map((row) => [row.cache_key, { content_type: row.content_type, body: row.body }]));
}

/**
 * Make response_cache hold exactly `records`. A record whose body equals the stored one (`stored`,
 * read earlier) only gets its generation and ETag moved on, which rewrites one small cell instead
 * of the body's overflow pages; others are written whole; keys not in `records` are deleted.
 * Call inside the caller's transaction. Returns the number of bodies written whole.
 */
export function writeResponseRecords(db: Db, records: readonly BuiltResponseCacheRecord[], stored: ReadonlyMap<string, StoredResponseBody>): number {
  const upsert = db.prepare(upsertResponseSql);
  const touch = db.prepare("UPDATE response_cache SET generation=?, etag=? WHERE cache_key=?");
  let written = 0;
  for (const record of records) {
    const previous = stored.get(record.cacheKey);
    if (previous && previous.content_type === record.contentType && previous.body.equals(record.body)) {
      touch.run(record.generation, record.etag, record.cacheKey);
      continue;
    }
    upsert.run(record.cacheKey, record.generation, record.contentType, record.body, record.bodyBrotli, record.etag, record.computedAt);
    written += 1;
  }
  const keys = records.map((record) => record.cacheKey);
  db.prepare(`DELETE FROM response_cache WHERE cache_key NOT IN (${keys.map(() => "?").join(", ")})`).run(...keys);
  return written;
}

/**
 * Build every materialized response from the stored calc rows, in one read transaction, and
 * replace response_cache with them, in one write transaction. The recompute calls
 * buildCanonicalResponses and writeResponseRecords itself, to publish the bodies in the
 * transaction that moves the generation (calc/offer-persist.ts); nothing in the app calls this.
 */
export function materializeCanonicalResponses(
  db: Db,
  generation = currentComputeGeneration(db),
  onCanonicalList?: CanonicalListObserver
): string[] {
  const startedAt = Date.now();
  const built = inReadTransaction(db, () => buildCanonicalResponses(db, generation, onCanonicalList));
  const dbStart = Date.now();
  db.transaction(() => {
    writeResponseRecords(db, built.records, new Map());
  })();
  const dbMs = Date.now() - dbStart;
  console.log(
    JSON.stringify({
      component: "response_materialize",
      keys: built.records.length,
      build_ms: built.buildMs,
      compress_ms: built.compressMs,
      db_ms: dbMs,
      duration_ms: Date.now() - startedAt
    })
  );
  return built.records.map((record) => record.cacheKey);
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * `body` with every row's isk_per_hour recomputed at `lpPerHour`: the list bodies are built at
 * the default rate and the rate changes no other field. The row order is kept, so this is not
 * for a list ordered by ISK/hour at another rate (that list has its own key and body,
 * normalizeOfferQuery). A row's cap is its own sellable_lp_per_day; a row without one has no
 * hourly rate and keeps the null it carries.
 */
export function applyLpPerHour(body: Buffer, lpPerHour: number | undefined, basis: Basis = "best"): { body: Buffer; changed: boolean } {
  const rate = lpPerHour ?? DEFAULT_LP_PER_HOUR;
  if (!Number.isFinite(rate) || rate <= 0) return { body, changed: false };
  try {
    const payload = JSON.parse(body.toString("utf8")) as { rows?: Array<Record<string, unknown>> };
    if (!Array.isArray(payload.rows)) return { body, changed: false };
    let changed = false;
    for (const row of payload.rows) {
      const instant = finiteOrNull(row.isk_per_lp_instant);
      const patient = finiteOrNull(row.isk_per_lp_patient);
      const hourly = iskPerHour(
        ratioForBasis(instant, patient, basis),
        rate,
        row.contract_priced === true,
        finiteOrNull(row.sellable_lp_per_day)
      );
      if (hourly !== null) {
        row.isk_per_hour = hourly;
        changed = true;
      }
    }
    return changed ? { body: Buffer.from(JSON.stringify(payload)), changed } : { body, changed: false };
  } catch {
    return { body, changed: false };
  }
}
