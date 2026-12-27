import { fillTheta } from "./fill.js";
import {
  DEFAULT_LP_PER_HOUR,
  iskPerHour,
  saleSideForBasis,
  sellableLpPerDay,
  sideVolumeShare,
  type Basis,
  type OfferCalc,
  type OfferQuery,
  type SortBy
} from "./offer-types.js";

// ---------------------------------------------------------------------------
// Single source of truth for offer ordering.
//
// Three code paths order the offer list and MUST agree, or the same query can be
// served in different orders depending on which path answers it:
//   1. the live full-compute path (offer-list.listOfferCalcs) sorts OfferCalc rows
//      in JS via `sortValue` below;
//   2. the cached candidate scan (offer-list.cachedCandidates) orders persisted
//      `calc` rows in SQL via `sortExpr`;
//   3. the materialization query (response-materialize.canonicalOfferRows) also
//      orders persisted `calc` rows in SQL via `sortExpr`.
// `sortExpr` is the one SQL builder for (2) and (3); `sortValue` is its row-level
// JS mirror for (1). Keep the two in lockstep — the SQL and JS branches below are
// deliberately parallel so a new sort key can never be added to one and not the
// other. The SQL references the persisted `calc` table (alias `calc`) joined to
// `offers` (alias `o`), matching both query sites.
// ---------------------------------------------------------------------------

/** SQL expression for the `iskPerLp` ratio under a given valuation basis. */
export function basisSortExpr(basis: Basis): string {
  switch (basis) {
    case "instantSell":
      return "calc.isk_per_lp_instant";
    case "patientSell":
      return "calc.isk_per_lp_patient";
    case "best":
      return `
        CASE
          WHEN calc.isk_per_lp_instant IS NULL THEN calc.isk_per_lp_patient
          WHEN calc.isk_per_lp_patient IS NULL THEN calc.isk_per_lp_instant
          WHEN calc.isk_per_lp_instant >= calc.isk_per_lp_patient THEN calc.isk_per_lp_instant
          ELSE calc.isk_per_lp_patient
        END
      `;
  }
}

/**
 * SQL expression for the share of the primary output's daily volume the basis ratio's way of
 * selling can take: offer-types sideVolumeShare(saleSideForBasis(...)) over the persisted row.
 * calc.sell_order_share is the measured sell-order share, NULL when it is not measured.
 */
function volumeShareSortExpr(basis: Basis): string {
  const sellOrders = `COALESCE(calc.sell_order_share, ${fillTheta})`;
  const buyOrders = `(1 - ${sellOrders})`;
  switch (basis) {
    case "instantSell":
      // Without a ratio, sideVolumeShare(null, ...) uses the sell-order share.
      return `CASE WHEN calc.isk_per_lp_instant IS NULL THEN ${sellOrders} ELSE ${buyOrders} END`;
    case "patientSell":
      return sellOrders;
    case "best":
      return `
        CASE
          WHEN calc.isk_per_lp_instant IS NULL THEN ${sellOrders}
          WHEN calc.isk_per_lp_patient IS NULL THEN ${buyOrders}
          WHEN calc.isk_per_lp_instant >= calc.isk_per_lp_patient THEN ${buyOrders}
          ELSE ${sellOrders}
        END
      `;
  }
}

/** SQL expression for ROI under a given valuation basis. Best basis picks the
 * higher of the two ROIs, mirroring `basisSortExpr`'s instant/patient selection. */
function roiSortExpr(basis: Basis): string {
  switch (basis) {
    case "instantSell":
      return "calc.roi_instant";
    case "patientSell":
      return "calc.roi_patient";
    case "best":
      return `
        CASE
          WHEN calc.roi_instant IS NULL THEN calc.roi_patient
          WHEN calc.roi_patient IS NULL THEN calc.roi_instant
          WHEN calc.roi_instant >= calc.roi_patient THEN calc.roi_instant
          ELSE calc.roi_patient
        END
      `;
  }
}

/**
 * SQL ordering expression over the persisted `calc` table for a (sortBy, basis)
 * pair. Total over `SortBy` — every sort is cache-eligible. Both SQL sites order by
 * `offerOrderBySql`, which wraps it with the null placement and tie-breaks.
 */
export function sortExpr(sortBy: SortBy, basis: Basis): string {
  switch (sortBy) {
    case "rank":
    case "instant":
      return "calc.isk_per_lp_instant";
    case "patient":
      return "calc.isk_per_lp_patient";
    case "iskPerLp":
      return basisSortExpr(basis);
    case "lp":
      return "o.lp_cost";
    case "isk":
      return "o.isk_cost";
    case "roi":
      return roiSortExpr(basis);
    case "iskPerHour":
      // offer-types iskPerHour in SQL: the basis ratio times the lower of the LP/hour rate
      // (@lpPerHour, bound with sortBindings) and the LP a day the ratio's side of the market
      // takes (sellableLpPerDay at volumeShareSortExpr; MIN is NULL when days_of_supply is). A
      // contract-priced row, a row without the ratio and a row without volume history have no
      // hourly rate; NULL sorts them last via the `(expr) IS NULL ASC` prefix in the ORDER BY.
      return `CASE WHEN calc.contract_priced=1 THEN NULL ELSE (${basisSortExpr(basis)}) * MIN(@lpPerHour, o.lp_cost * (${volumeShareSortExpr(basis)}) / calc.days_of_supply) END`;
    case "lpPerDay":
      // offer-types sellableLpPerDay in SQL, the row's sellable_lp_per_day: the LP a day the
      // basis ratio's side of the market takes. A row that costs no LP and a row without volume
      // history have none (the CASE has no ELSE, so it is NULL) and sort last.
      return `CASE WHEN o.lp_cost > 0 AND calc.days_of_supply > 0 THEN o.lp_cost * (${volumeShareSortExpr(basis)}) / calc.days_of_supply END`;
    case "volume":
      return "calc.avg_daily_volume_28d";
    case "daysOfSupply":
      return "calc.days_of_supply";
  }
}

/** The LP/hour rate the ISK/hour sort orders at: the request's, or the default when it names none. */
export function sortLpPerHour(query: Pick<OfferQuery, "lpPerHour">): number {
  const rate = query.lpPerHour;
  return rate !== undefined && Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_LP_PER_HOUR;
}

/**
 * The named parameters `sortExpr` reads for `sortBy`, to pass to the statement after its
 * positional ones: the ISK/hour sort reads the LP/hour rate, the other sorts read none. A
 * statement ordered by ISK/hour and run without them throws ("Missing named parameter").
 */
export function sortBindings(sortBy: SortBy, lpPerHour: number): Array<{ lpPerHour: number }> {
  return sortBy === "iskPerHour" ? [{ lpPerHour }] : [];
}

/** The sort a list uses when the request names none: the ratio of the valuation basis. */
export function defaultSortByForBasis(basis: Basis): SortBy {
  switch (basis) {
    case "instantSell":
      return "instant";
    case "patientSell":
      return "patient";
    case "best":
      return "iskPerLp";
  }
}

/**
 * One name per distinct order, for the response cache key. Two names give the same list when
 * `sortExpr` and `sortValue` read the same value for them under `basis`: "rank" is the instant
 * ratio, and "iskPerLp" under a one-sided basis is that side's ratio. An absent sort is the
 * basis default.
 */
export function canonicalSortBy(sortBy: SortBy | undefined, basis: Basis): SortBy {
  const resolved = sortBy ?? defaultSortByForBasis(basis);
  if (resolved === "rank") return "instant";
  if (resolved === "iskPerLp" && basis !== "best") return defaultSortByForBasis(basis);
  return resolved;
}

/**
 * The complete SQL ORDER BY body for the offer list: the sort value descending with
 * NULLs last, then the instant ratio descending with NULLs last, then offer_id
 * ascending. `compareOfferRows` is its JS twin; both define one total order, so the
 * live and cached paths can only differ if the persisted values differ. Run the statement
 * with `sortBindings`.
 */
export function offerOrderBySql(sortBy: SortBy, basis: Basis): string {
  const expr = sortExpr(sortBy, basis);
  return (
    `(${expr}) IS NULL ASC, ${expr} DESC, ` +
    "calc.isk_per_lp_instant IS NULL ASC, calc.isk_per_lp_instant DESC, calc.offer_id ASC"
  );
}

export type SortValue = number | null;

/**
 * The LP a day the basis ratio's side of the market takes for `row`: what the row carries as
 * sellable_lp_per_day, computed here from the fields the SQL side reads so both sorts that use
 * it (iskPerHour, lpPerDay) order by one value.
 */
function rowLpPerDay(row: OfferCalc, basis: Basis): number | null {
  return sellableLpPerDay(
    row.lp_cost,
    row.days_of_supply,
    sideVolumeShare(saleSideForBasis(row.isk_per_lp_instant, row.isk_per_lp_patient, basis), row.sell_order_share)
  );
}

/**
 * Row-level JS mirror of `sortExpr`: the value used to order a fully-computed
 * OfferCalc in the live path. Every branch here matches the corresponding SQL
 * branch above (roi best = higher of instant/patient; volume = bare column; lpPerDay = the
 * LP a day of the basis ratio's side). `lpPerHour` is the rate the ISK/hour sort orders at
 * (sortLpPerHour).
 */
export function sortValue(row: OfferCalc, sortBy: SortBy, basis: Basis, lpPerHour: number): SortValue {
  switch (sortBy) {
    case "lp":
      return row.lp_cost;
    case "isk":
      return row.isk_cost;
    case "iskPerLp":
      return row.isk_per_lp;
    case "patient":
      return row.isk_per_lp_patient;
    case "roi":
      if (basis === "patientSell") return row.roi_patient;
      if (basis === "best") {
        const i = row.roi_instant, p = row.roi_patient;
        if (i === null) return p;
        if (p === null) return i;
        return Math.max(i, p);
      }
      return row.roi_instant;
    case "iskPerHour":
      // Computed at the rate the list is ordered at, not read from row.isk_per_hour: that is
      // null on a row computed without a rate, and the SQL side always has one (sortBindings).
      return iskPerHour(row.isk_per_lp, lpPerHour, row.contract_priced, rowLpPerDay(row, basis));
    case "lpPerDay":
      return rowLpPerDay(row, basis);
    case "volume":
      return row.avg_daily_volume_28d;
    case "daysOfSupply":
      return row.days_of_supply;
    case "rank":
    case "instant":
    default:
      return row.isk_per_lp_instant;
  }
}

/** Descending with nulls last, the order `X IS NULL ASC, X DESC` gives in SQL. */
function compareDescNullsLast(a: number | null, b: number | null): number {
  if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
  return a === b ? 0 : a > b ? -1 : 1;
}

/** JS twin of `offerOrderBySql` for the live path, at the rate `sortBindings` binds. */
export function compareOfferRows(a: OfferCalc, b: OfferCalc, sortBy: SortBy, basis: Basis, lpPerHour: number): number {
  return (
    compareDescNullsLast(sortValue(a, sortBy, basis, lpPerHour), sortValue(b, sortBy, basis, lpPerHour)) ||
    compareDescNullsLast(a.isk_per_lp_instant, b.isk_per_lp_instant) ||
    a.offer_id - b.offer_id
  );
}
