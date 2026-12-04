import { riskTierRank } from "../calc/risk.js";

/**
 * The rule for the stores of a grouped leaderboard row (offers with the same economics sold by
 * several corporations), used by calc/offer-list.ts and lib/response-materialize.ts. The generic
 * constraints are minimal so the functions work with OfferCalc rows, StoreOption objects,
 * OfferSummary["store_options"] elements and the materializer's calc rows.
 */
type NamedStore = { corp_id: number; corp_name: string; access_risk_tier: string; risk_tier: string };

/**
 * The order stores are listed in, least risk first: by access tier (the safest space the
 * corporation has a station in: highsec, lowsec, then nullsec and wormhole space), then by the
 * tier of its HQ, then by corporation name, then by corp id (two corporations can share a name).
 * Sisters of EVE, Food Relief and The Sanctuary all have their HQ in nullsec, but Sisters of EVE
 * also has highsec stations, so it comes first.
 */
export function compareStores(a: NamedStore, b: NamedStore): number {
  return (
    riskTierRank(a.access_risk_tier) - riskTierRank(b.access_risk_tier) ||
    riskTierRank(a.risk_tier) - riskTierRank(b.risk_tier) ||
    a.corp_name.localeCompare(b.corp_name) ||
    a.corp_id - b.corp_id
  );
}

/** One option per corporation (its first), in compareStores order: the row's store_options. */
export function uniqueStoreOptionsByCorpId<T extends NamedStore>(options: T[]): T[] {
  const byCorp = new Map<number, T>();
  for (const option of options) {
    if (!byCorp.has(option.corp_id)) byCorp.set(option.corp_id, option);
  }
  return [...byCorp.values()].sort(compareStores);
}

/**
 * Whether `candidate` names a grouped row instead of `current`. The row names the store that is
 * first in its store_options (compareStores), so the row, its drawer, its tooltip and the CSV name
 * the same store, and the choice does not depend on the sort: every store of a group ties on every
 * sort value, so which of them the list reaches first is an accident of offer ids. Two offers of
 * one corporation: the lower offer id. Only stores that passed the list's filters are in a group,
 * so with a faction filter the named store is one of that faction's corporations.
 */
export function namesGroupBefore(candidate: NamedStore & { offer_id: number }, current: NamedStore & { offer_id: number }): boolean {
  return (compareStores(candidate, current) || candidate.offer_id - current.offer_id) < 0;
}
