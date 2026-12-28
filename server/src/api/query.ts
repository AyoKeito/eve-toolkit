import type { FastifyRequest } from "fastify";
import type { Basis, BpcMode, Level5MissionsMode, OfferQuery, SortBy } from "../calc/ratio.js";
import { MAX_RUNS } from "../calc/budget.js";
import { DEFAULT_SYSTEM_COST_INDEX_PCT } from "../calc/job-cost.js";
import { searchTokens } from "../calc/offer-search.js";
import { canonicalSortBy } from "../calc/offer-sort.js";
import { DEFAULT_LP_PER_HOUR, MAX_OFFER_LIST_SIZE } from "../calc/offer-types.js";
import type { RiskTier } from "../calc/risk.js";

/** A raw parsed query-string value (Fastify gives repeated params as arrays). */
export type QueryValue = string | string[] | undefined;
export type QueryRecord = Record<string, QueryValue>;

/**
 * Escape SQLite LIKE special characters (%, _, and the backslash escape char)
 * so that user-supplied search terms are treated as literals.
 * The corresponding SQL must use `LIKE ? ESCAPE '\'`.
 */
export function escapeLike(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
}

export function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function num(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function int(value: string | undefined): number | undefined {
  const parsed = num(value);
  return parsed === undefined ? undefined : Math.floor(parsed);
}

// LP/hour drives the isk_per_hour rewrite (offer-types iskPerHour). A non-positive or
// unparseable rate is meaningless: applyLpPerHour() no-ops on rate <= 0, which would still
// pin the canonical 30000-rate body under a personalized edge key (e.g. ?lpPerHour=0). Clamp
// anything that isn't a positive number to the default so only real rates reach the cache path.
function positiveRate(value: number | undefined, fallback: number): number {
  return value !== undefined && value > 0 ? value : fallback;
}

function boundedInt(value: string | undefined, min: number, max: number): number | undefined {
  const parsed = int(value);
  if (parsed === undefined) return undefined;
  return Math.max(min, Math.min(parsed, max));
}

function bool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const lower = value.toLowerCase();
  if (["1", "true", "yes", "on"].includes(lower)) return true;
  if (["0", "false", "no", "off"].includes(lower)) return false;
  return undefined;
}

function basis(value: string | undefined): Basis | undefined {
  if (value === "buy" || value === "instant" || value === "instantSell") return "instantSell";
  if (value === "sell" || value === "patient" || value === "patientSell") return "patientSell";
  if (value === "highest" || value === "best") return "best";
  return undefined;
}

function risk(value: string | undefined): RiskTier | undefined {
  if (value === "WORMHOLE") return "NULLSEC";
  if (value === "HIGHSEC" || value === "LOWSEC" || value === "NULLSEC") return value;
  return undefined;
}

function level5Missions(value: string | undefined): Level5MissionsMode | undefined {
  if (value === "show" || value === "only" || value === "hide") return value;
  return undefined;
}

function bpcMode(value: string | undefined): BpcMode | undefined {
  if (value === "none" || value === "sell" || value === "manufacture" || value === "all") return value;
  if (value === "build" || value === "make") return "manufacture";
  return undefined;
}

function facility(value: string | undefined): string | undefined {
  // Manufacturer-mode facility preset. "npc" is the default/no-op; aliases map onto
  // the canonical preset names the calc resolves. Unknown values fall through to
  // undefined so the default NPC facility applies.
  if (value === "npc" || value === "highsec-t2" || value === "null-t2") return value;
  if (value === "highsec" || value === "hs-t2") return "highsec-t2";
  if (value === "null" || value === "nullsec" || value === "ns-t2" || value === "wh-t2") return "null-t2";
  return undefined;
}

function sortBy(value: string | undefined): SortBy | undefined {
  if (
    value === "rank" ||
    value === "lp" ||
    value === "isk" ||
    value === "iskPerLp" ||
    value === "instant" ||
    value === "patient" ||
    value === "roi" ||
    value === "iskPerHour" ||
    value === "lpPerDay" ||
    value === "volume" ||
    value === "daysOfSupply"
  ) {
    return value === "daysOfSupply" ? "volume" : value;
  }
  return undefined;
}

export function parseOfferQuery(request: FastifyRequest): OfferQuery {
  const query = request.query as QueryRecord;
  const search = first(query.search);
  const searching = search !== undefined && searchTokens(search).length > 0;
  const defaultBpc = first(query.mode) === "manufacturer" ? "manufacture" : searching ? "all" : undefined;
  return {
    n: int(first(query.n)),
    basis: basis(first(query.basis)),
    corp: int(first(query.corp)),
    // Read exactly like corp: text is ignored, a number is floored, and an id no listed
    // corporation has (0, negative, unknown) filters to no rows.
    faction: int(first(query.faction)),
    minLp: int(first(query.minLp)),
    maxRiskTier: risk(first(query.maxRiskTier)) ?? "NULLSEC",
    minVolume: num(first(query.minVolume)) ?? 0,
    minLpPerDay: num(first(query.minLpPerDay)) ?? 0,
    maxM3: num(first(query.maxM3)),
    jita44Only: bool(first(query.jita44Only)) ?? false,
    hideSuspicious: bool(first(query.hideSuspicious)) ?? !searching,
    hideVanity: bool(first(query.hideVanity)) ?? true,
    hideNoSecurity: bool(first(query.hideNoSecurity)) ?? false,
    bpc: bpcMode(first(query.bpc)) ?? defaultBpc,
    // Older links used the opposite switch. An omitted switch now includes every LP source.
    standardLpOnly: bool(first(query.standardLpOnly)) ?? (bool(first(query.includeSpecial)) === false),
    level5Missions: level5Missions(first(query.level5Missions)) ?? (bool(first(query.hasLevel5Agent)) ? "only" : "show"),
    hasLevel5Agent: bool(first(query.hasLevel5Agent)),
    showDuplicateStores: bool(first(query.showDuplicateStores)),
    acc: int(first(query.acc)),
    bro: int(first(query.bro)),
    advBro: boundedInt(first(query.advBro), 0, 5),
    realisticPatient: bool(first(query.realisticPatient)) ?? false,
    noMarketFees: bool(first(query.noMarketFees)) ?? false,
    facility: facility(first(query.facility)),
    costIndex: num(first(query.costIndex)),
    factionStand: num(first(query.factionStand)),
    corpStand: num(first(query.corpStand)),
    maxStanding: num(first(query.maxStanding)),
    runs: boundedInt(first(query.runs), 1, MAX_RUNS),
    lpBudget: num(first(query.lpBudget)),
    iskBudget: num(first(query.iskBudget)),
    lpPerHour: positiveRate(num(first(query.lpPerHour)), DEFAULT_LP_PER_HOUR),
    sortBy: sortBy(first(query.sortBy)),
    search,
    corpSearch: first(query.corpSearch)
  };
}

/**
 * The offer list query the routes compute and key on: parseOfferQuery, then canonicalOfferQuery.
 * Equivalent query strings give the same OfferQuery, so they share one response cache key
 * (responseCacheKey), one ETag and one computation.
 */
export function offerQueryFromRequest(request: FastifyRequest): OfferQuery {
  return canonicalOfferQuery(parseOfferQuery(request));
}

/** The single-offer query /api/offers/:id computes and keys on (canonicalOfferDetailQuery). */
export function offerDetailQueryFromRequest(request: FastifyRequest): OfferQuery {
  return canonicalOfferDetailQuery(parseOfferQuery(request));
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * The owner scope that relaxes the discovery filters (offer-list buildCoreFilterClauses
 * corpScoped): a corp id, a faction id, or a corporation name search. A new owner filter that
 * also relaxes them belongs here.
 */
function ownerScoped(query: OfferQuery): boolean {
  return query.corp !== undefined || query.faction !== undefined || query.corpSearch !== undefined;
}

/**
 * A search string reduced to what offerMatchesSearch and the FTS query read: its tokens
 * (searchTokens: case and diacritics folded, punctuation splits), each once, without a token
 * that is a prefix of another (every token must prefix some word of the offer, so the longer
 * one implies the shorter), sorted. No tokens means no search.
 *
 * This runs on every list request, cache hits included, so it must stay O(n log n) in the
 * number of tokens: in sorted order every token that starts with `token` comes directly after
 * it, so comparing each token with the next one finds every prefix. (Comparing every pair took
 * 49 ms for an 8 KB search of 2,000 tokens.)
 */
export function canonicalSearch(search: string | undefined): string | undefined {
  if (search === undefined) return undefined;
  const sorted = [...new Set(searchTokens(search))].sort();
  const kept = sorted.filter((token, index) => !(sorted[index + 1]?.startsWith(token) ?? false));
  return kept.length === 0 ? undefined : kept.join(" ");
}

/**
 * The economics rules shared by lists and single offers: the fields calculateOffer reads
 * (fees feeRates, job-cost resolveFacility, budget effectiveRuns, the relist discount), each
 * rewritten to the value the calc would use anyway. `facilityRead` is false when no row the
 * response can contain reads the facility.
 */
function applyEconomicsRules(out: OfferQuery, facilityRead: boolean): void {
  if (out.acc !== undefined) out.acc = clamp(out.acc, 0, 5);
  if (out.bro !== undefined) out.bro = clamp(out.bro, 0, 5);
  if (out.factionStand !== undefined) out.factionStand = clamp(out.factionStand, -10, 10);
  if (out.corpStand !== undefined) out.corpStand = clamp(out.corpStand, -10, 10);
  if (!out.realisticPatient || out.advBro === 0) out.advBro = undefined;
  if (facilityRead) {
    if (out.facility === "npc") out.facility = undefined;
    if (out.costIndex !== undefined) {
      const costIndex = clamp(out.costIndex, 0, 100);
      out.costIndex = costIndex === DEFAULT_SYSTEM_COST_INDEX_PCT ? undefined : costIndex;
    }
  } else {
    out.facility = undefined;
    out.costIndex = undefined;
  }
  if (out.runs === 1) out.runs = undefined;
  if (out.lpBudget !== undefined) out.lpBudget = Math.floor(Math.max(0, out.lpBudget));
  if (out.iskBudget !== undefined) out.iskBudget = Math.max(0, out.iskBudget);
}

/**
 * Rewrite an offer list query to the one canonical form of every query that returns the same
 * list. Each rule mirrors how the calc reads the value, so the rewritten query computes the same
 * rows (offer-list-parity.test.ts and api-cache.test.ts check the cases):
 *
 * | value                         | rule                                                                  |
 * |-------------------------------|-----------------------------------------------------------------------|
 * | n                             | clamped to 1..1000 (offer-list listSize)                              |
 * | acc, bro                      | clamped to 0..5 (fees feeRates)                                       |
 * | factionStand, corpStand       | clamped to -10..10 (feeRates)                                         |
 * | maxStanding                   | 10 or more dropped: no required standing is above 10                  |
 * | advBro                        | dropped unless realisticPatient (only the relist discount reads it)   |
 * | facility, costIndex           | dropped unless bpc is manufacture or all: only manufacture rows read  |
 * |                               | them, and the other modes hide those rows. facility npc and           |
 * |                               | costIndex 2.5 are the defaults; costIndex is clamped to 0..100        |
 * | runs                          | 1 dropped (the default)                                               |
 * | lpBudget                      | floored at 0, then to a whole number (LP costs are whole numbers)     |
 * | iskBudget, minVolume          | floored at 0                                                          |
 * | minLpPerDay                  | floored at 0 (off, including rows without an LP/day estimate)         |
 * | minLp                         | 0 or less dropped (lp_cost is never negative)                         |
 * | sortBy                        | offer-sort canonicalSortBy (basis default, rank = instant, ...)       |
 * | lpPerHour                     | kept as parsed; responseCacheKey reads it under sortBy=iskPerHour     |
 * |                               | only, the one order that depends on it                                |
 * | search                        | canonicalSearch                                                       |
 * | corp, faction, corpSearch     | one owner filter at a time, as offer-list applies them: corp wins     |
 * |                               | over faction, faction over corpSearch; the losers are dropped         |
 * | corpSearch                    | trimmed and ASCII lower-cased (SQL LIKE folds ASCII case only, and    |
 * |                               | the JS filter lower-cases both sides); empty drops it                 |
 * | showDuplicateStores           | dropped when a corp id is given (a corp list never groups); kept with |
 * |                               | a faction id, whose list groups like the full list                    |
 * | standardLpOnly,               | defaults when the query is owner-scoped (ownerScoped): an owner scope |
 * | hideNoSecurity                | shows that owner's full catalog whatever they say                     |
 *
 * Repeated parameters are already one value (parseOfferQuery reads the first), unknown ones are
 * never read, and numbers are parsed values, so "100", "100.0" and "1e2" are the same n.
 * responseCacheKey then leaves out every value that equals its default and sorts the rest.
 * A new parameter needs a row here when two of its values can give the same list.
 */
export function canonicalOfferQuery(query: OfferQuery): OfferQuery {
  const out: OfferQuery = { ...query };
  if (out.n !== undefined) out.n = clamp(out.n, 1, MAX_OFFER_LIST_SIZE);
  out.search = canonicalSearch(out.search);
  // Resolve the implicit build rows before deciding whether facility settings affect the list.
  if (out.search) {
    out.bpc ??= "all";
    out.hideSuspicious ??= false;
  }
  applyEconomicsRules(out, out.bpc === "manufacture" || out.bpc === "all");
  if (out.maxStanding !== undefined && out.maxStanding >= 10) out.maxStanding = undefined;
  if (out.minVolume !== undefined) out.minVolume = Math.max(0, out.minVolume);
  if (out.minLpPerDay !== undefined) out.minLpPerDay = Math.max(0, out.minLpPerDay);
  if (out.minLp !== undefined && out.minLp <= 0) out.minLp = undefined;

  out.sortBy = canonicalSortBy(out.sortBy, out.basis ?? "best");
  if (out.corp !== undefined) out.faction = undefined;
  const corpNeedle = out.corpSearch?.trim().replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  out.corpSearch = out.corp === undefined && out.faction === undefined && corpNeedle ? corpNeedle : undefined;
  if (out.corp !== undefined) out.showDuplicateStores = undefined;
  if (ownerScoped(out)) {
    out.standardLpOnly = false;
    out.hideNoSecurity = false;
  }
  return out;
}

/**
 * The canonical query for one offer (/api/offers/:id): only the fields calculateOffer reads, with
 * the economics rules of canonicalOfferQuery. List filters, sort and size do not change an
 * offer's numbers, so they are dropped; the facility is kept whatever bpc says, because the
 * offer asked for may be a manufacture row.
 */
export function canonicalOfferDetailQuery(query: OfferQuery): OfferQuery {
  const out: OfferQuery = {
    basis: query.basis,
    acc: query.acc,
    bro: query.bro,
    factionStand: query.factionStand,
    corpStand: query.corpStand,
    noMarketFees: query.noMarketFees,
    realisticPatient: query.realisticPatient,
    advBro: query.advBro,
    facility: query.facility,
    costIndex: query.costIndex,
    runs: query.runs,
    lpBudget: query.lpBudget,
    iskBudget: query.iskBudget,
    lpPerHour: query.lpPerHour
  };
  applyEconomicsRules(out, true);
  return out;
}
