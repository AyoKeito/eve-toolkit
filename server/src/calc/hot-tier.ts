import type { Db } from "../db.js";
import { materializedSorts100 } from "../lib/response-materialize.js";
import type { OfferCalc, SortBy } from "./offer-types.js";

/**
 * Most types the hot price tier reprices every 15 minutes (fetchPrices "hot"), in rank_hot
 * order. Each type costs at least one ESI request per run. The old ranking had the same cap.
 */
export const hotTierTypeBudget = 500;

/**
 * The list size the hot tier covers. The leaderboard page always asks for n=100
 * (web/lp/app.js buildParams), so the first 100 rows of each materialized sort are the rows
 * users see. The deeper n=200/n=500 lists are API-only and stay on the hourly cold tier.
 * Measured on a production copy (2026-12-08): the market types behind the nine n=100 lists
 * are 485 distinct types, 448 without the LP/day list.
 */
export const hotTierListSize = 100;

/** One canonical list materializeCanonicalResponses built: its sort, size and group heads. */
export interface MaterializedList {
  sortBy: SortBy;
  n: number;
  offerIds: readonly number[];
}

/** Every market type a row's numbers come from: what it sells, what it costs, what it is built from. */
export function rowPriceTypeIds(row: Pick<OfferCalc, "sales_targets" | "instant_targets" | "input_lines" | "build_lines">): number[] {
  return [...row.sales_targets, ...row.instant_targets, ...row.input_lines, ...row.build_lines].map((line) => line.type_id);
}

/**
 * The lists the hot tier is ranked from: the n=hotTierListSize list of every sort in
 * materializedSorts100, in that order. Throws when one is missing, so a change to what is
 * materialized cannot silently leave a sort without hot prices.
 */
export function hotTierLists(materialized: readonly MaterializedList[]): Array<readonly number[]> {
  return materializedSorts100.map((sortBy) => {
    const list = materialized.find((entry) => entry.sortBy === sortBy && entry.n === hotTierListSize);
    if (!list) throw new Error(`hot-tier ranking: no materialized n=${hotTierListSize} list for sort ${sortBy}`);
    return list.offerIds;
  });
}

/**
 * Order the hot tier's types from the default leaderboard lists.
 *
 * `lists` holds each sort's group heads in list order. Positions are taken breadth-first: rank 1
 * of every list, then rank 2 of every list, and so on, so if the budget runs out it runs out on
 * the deepest rows of every list rather than on a whole sort. Within a position the lists keep
 * their given order, and a row's types keep rowPriceTypeIds order. A type counts once, at its
 * first (best) position. Types not in `marketTypes` are skipped: a type with no market orders
 * gets its price from contracts, which the hot tier does not fetch. Stops at `budget` types.
 */
export function rankHotTierTypes(
  lists: ReadonlyArray<readonly number[]>,
  typesOfOffer: (offerId: number) => readonly number[],
  marketTypes: ReadonlySet<number>,
  budget: number
): number[] {
  const ranked: number[] = [];
  const seen = new Set<number>();
  const depth = Math.max(0, ...lists.map((list) => list.length));
  for (let position = 0; position < depth; position += 1) {
    for (const list of lists) {
      const offerId = list[position];
      if (offerId === undefined) continue;
      for (const typeId of typesOfOffer(offerId)) {
        if (seen.has(typeId) || !marketTypes.has(typeId)) continue;
        seen.add(typeId);
        ranked.push(typeId);
        if (ranked.length >= budget) return ranked;
      }
    }
  }
  return ranked;
}

/**
 * Rank the hot tier from the canonical default leaderboard lists (grouped, suspicious rows
 * hidden, best basis) the recompute just built: the n=100 list of every materialized sort
 * (hotTierLists), ranked by rankHotTierTypes up to hotTierTypeBudget types. `rows` are the calc
 * rows of that recompute; every list entry must be one of them. Reads prices (which types have
 * market orders); writes nothing (storeHotTierRanks does).
 */
export function rankHotTier(db: Db, rows: readonly OfferCalc[], materialized: readonly MaterializedList[]): number[] {
  const rowsById = new Map(rows.map((row) => [row.offer_id, row]));
  const lists = hotTierLists(materialized);
  const marketTypes = new Set(
    (db.prepare("SELECT type_id FROM prices WHERE sell_order_count + buy_order_count > 0").all() as Array<{ type_id: number }>).map(
      (row) => row.type_id
    )
  );
  return rankHotTierTypes(
    lists,
    (offerId) => {
      const row = rowsById.get(offerId);
      if (!row) throw new Error(`hot-tier ranking: listed offer ${offerId} is not among the calc rows just computed`);
      return rowPriceTypeIds(row);
    },
    marketTypes,
    hotTierTypeBudget
  );
}

/** Rewrite prices.rank_hot to `ranked` (rank 1 first). Call inside the caller's transaction. */
export function storeHotTierRanks(db: Db, ranked: readonly number[]): void {
  db.prepare("UPDATE prices SET rank_hot=NULL WHERE rank_hot IS NOT NULL").run();
  const updateHot = db.prepare("UPDATE prices SET rank_hot=? WHERE type_id=?");
  ranked.forEach((typeId, index) => updateHot.run(index + 1, typeId));
}
