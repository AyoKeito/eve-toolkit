import { createHash } from "node:crypto";
import type { Db } from "../db.js";
import { prepareCached } from "./prepare-cache.js";

// Bumped 4 -> 5 when the materialized/cached sort ordering was unified (roi best
// basis, volume): changing this invalidates every stored response_cache body and
// client ETag, so a deploy immediately stops serving the old-ordering bodies even
// before the next recompute re-materializes them.
// Bumped 5 -> 6 when recipes moved from the legacy bp_manufacture table to the SDE
// blueprint tables: v5 bodies lack the manufacture rows of 38 LP blueprints and carry
// stale recipes (Needlejack filaments, Mekubal, Mamba).
// Bumped 6 -> 7: v6 bodies show store_count 1 on a page's last grouped row when 2 to 41
// stores share it, cap (sell) rows under an ISK budget against build costs they never pay,
// and apostrophe-prefix every negative number in the CSV export.
// Bumped 7 -> 8: v7 bodies price a required input or build material with no sell orders at
// 0 ISK (no UNPRICED_INPUT flag, so such rows were not hidden as suspicious), miss
// INSUFFICIENT_DEPTH on short cost legs and patient walks, list lp/isk/volume/n=500 pages
// with rows and stores missing (fixed raw-row LIMIT), and order ties differently from the
// live path.
// Bumped 8 -> 9 when the response cache key became canonical (api/query.ts
// canonicalOfferQuery): equivalent queries (n=1000 and n=99999, acc=6 and acc=5, a facility
// outside the manufacture modes, rank and instant, a search in another case) now share one key
// and one ETag. v8 ETags were computed from the raw values, so none of them can match a v9 body.
// Bumped 9 -> 10 for the faction filter: /api/corps gained `factions`, and the offers key gained
// `faction` (corp wins over it, it wins over corpSearch). A v9 /api/corps body has no factions,
// and its generation-only ETag would otherwise stay valid after the deploy.
// Bumped 10 -> 11: a sell-order listing is valued at the cheapest ask for every unit instead of
// walking up the asks. v10 bodies carry the walked patient values (up to several times quantity x
// cheapest ask at runs=10), INSUFFICIENT_DEPTH on short sell-order listings, and drawer source
// orders that present listed units as consumed sell orders.
// Bumped 11 -> 12: store_options are ordered least risk first (access tier, HQ tier, then
// corporation name; lib/offer-grouping.ts) instead of by name, and a grouped row is named by the
// first of them instead of by the store with the lowest offer id, so the row's offer_id, corp_*
// and drawer store fields change on 19 of the 72 grouped rows of the default first page
// (production copy, 2026-12-04). The same deploy re-imports the SDE (importer version 4), which
// drops the operation name from 190 station names, among them the HQ stations of 10 LP-store
// corporations that rows carry as corp_station and the drawer shows as the HQ station.
// Bumped 12 -> 13: an output with no sell order and no contract ask carries one strong
// NO_SELL_ORDERS flag instead of THIN_BOOK and OFF_HUB ("Cheapest sell order is not at Jita 4-4",
// about an order that does not exist), and no queue-aware SLOW_FILL. v12 bodies of lists and CSVs
// with hideSuspicious=false and of /api/offers/:id carry the old flags on those rows (547 rows of
// the default filters with hideSuspicious=false, production copy, 2026-12-04).
// Bumped 13 -> 14: the deploy re-imports the SDE at startup (importer version 5), which names 28
// stations on a planet or moon with a uniqueName by that name ("Amarr VIII (Oris) - Emperor Family
// Academy" instead of "Amarr VIII - Emperor Family Academy"), among them the HQ stations of 9
// LP-store corporations that rows carry as corp_station and the drawer shows as the HQ station.
// Bumped 14 -> 15: a required input or build material priced from public-contract asks (it has no
// sell order) and worth 5% or more of the priced capital carries one CONTRACT_PRICED_INPUT warning
// instead of THIN_BOOK and OFF_HUB about sell orders it does not have. No row of the production copy
// changes (2026-12-05: the one such leg, Taisu Magdesh's Insignia, is at most 2.3% of a row's
// capital), but the set of flags a body can carry changed, so v14 bodies are not served.
// Bumped 15 -> 16: rows carry the fee amounts behind their two net profits (sale_fees_instant,
// sale_fees_patient, patient_adjustment), the drawer summary lists every required item instead
// of the first three, and its source orders name their station (locationName). The page's profit
// block, its "Copy for Multibuy" and its station names need those, and a v15 body has none of them.
// Bumped 16 -> 17: isk_per_hour counts at most the LP a day whose primary output one side of the
// market trades (rows carry it as sellable_lp_per_day), is null without volume history, and the
// iskPerHour order follows that figure at the request's LP/hour rate. v16 bodies carry ratio x
// rate on every row (1,062,790,000 ISK/hour for Surgical Warp Disrupt Probe, whose market takes
// the output of 327 LP a day; production, 2026-12-06) and list iskPerHour in ratio order.
// Bumped 17 -> 18: rows carry the measured sell-order share of their primary output
// (sell_order_share, null when not measured) and the share of daily volume their way of selling
// can take (sellable_volume_share). days_to_fill, the queue-aware SLOW_FILL and
// sellable_lp_per_day use them where a v17 body used half the volume on either side, and the page
// reads both fields to say whether a rate was measured or assumed.
// Bumped 18 -> 19: the CSV export carries isk_per_hour and sellable_lp_per_day as two columns
// after flags, and its ETag carries the LP/hour rate isk_per_hour is priced at. A v18 CSV body
// has 17 columns, and a v18 CSV ETag is the same at every rate.
// Bumped 19 -> 20: list and CSV keys include a positive minLpPerDay. A v19 response
// ignored that filter and could include offers below the requested minimum.
// Bumped 20 -> 21: v20 rows lack LOW_LP_PER_DAY and can pass No warns despite
// having another warning alongside daily demand below 30,000 LP.
// v22 includes every LP store by default, broadens item searches and revises demand flags,
// copy-contract valuations and manufacturing mineral costs.
// v23 carries the sell fee rate for the build drawer, including products with no ask.
const responsePayloadVersion = 23;

export interface ComputeDirtyMarker {
  seq: number;
  since: string;
}

export function currentComputeGeneration(db: Db): number {
  return readKvNumber(db, "compute_generation");
}

/** Monotonic counter bumped whenever a write touches snapshot-mirrored market/offer
 * data. The in-memory MarketSnapshot keys its validity token on this, so it rebuilds
 * exactly when that data changes — not on every unrelated write to the connection.
 * Never reset (unlike the dirty seq), so a snapshot built during recompute stays valid
 * for the post-recompute serving path. */
export function snapshotDataVersion(db: Db): number {
  return readKvNumber(db, "snapshot_data_version");
}

/** Invalidate the market snapshot: bump the version so the next getMarketSnapshot
 * rebuilds. MUST be called by every path that writes a snapshot-mirrored table
 * (prices, prices_book, history, adjusted_prices, contract_prices, blueprints, types,
 * offers/offer_products/offer_required_items, corporations). markComputeDirty calls
 * this for the scheduler path; runFetcher and importSde call it directly so the
 * warmup and CLI paths (which bypass markComputeDirty) invalidate the snapshot too. */
export function bumpSnapshotDataVersion(db: Db): void {
  writeKv(db, "snapshot_data_version", String(readKvNumber(db, "snapshot_data_version") + 1));
}

export function computeGenerationEtag(generation: number): string {
  return `W/"gen-${Math.max(0, Math.trunc(generation))}-v${responsePayloadVersion}"`;
}

/**
 * Client-facing ETag that fingerprints the actual served body, not just the compute
 * generation. `signature` must include everything that varies the body for a given
 * generation — the normalized response-cache key (query shape: n/sortBy/basis/filters)
 * plus post-hoc rewrite params like lpPerHour. A generation-only ETag collides across
 * those, so a client replaying an If-None-Match across different query params could get
 * a wrong-body 304. Weak validator (revalidation only). The stored response_cache etag
 * stays computeGenerationEtag — that is an internal row-vs-generation consistency check,
 * distinct from this per-request client ETag.
 */
export function responseEtag(generation: number, signature: string): string {
  const hash = createHash("sha1").update(signature).digest("hex").slice(0, 16);
  return `W/"gen-${Math.max(0, Math.trunc(generation))}-v${responsePayloadVersion}-${hash}"`;
}

/**
 * The candidate index carries prices, sell variants and warning counts. Invalidating
 * only the response bodies would still filter and rank against the previous rules.
 * The marker is published in the same transaction as the generation and search index.
 */
export function calcNeedsRefresh(db: Db): boolean {
  const generation = currentComputeGeneration(db);
  return generation > 0 && readKvString(db, "calc_payload_etag") !== computeGenerationEtag(generation);
}

export function bumpComputeGeneration(db: Db): number {
  const next = readKvNumber(db, "compute_generation") + 1;
  writeKv(db, "compute_generation", String(next));
  writeKv(db, "calc_payload_etag", computeGenerationEtag(next));
  return next;
}

export function readKvNumber(db: Db, key: string): number {
  const row = prepareCached(db, "SELECT value FROM kv WHERE key=?").get(key) as { value: string } | undefined;
  const value = row ? Number.parseInt(row.value, 10) : 0;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function readKvString(db: Db, key: string): string | null {
  const row = prepareCached(db, "SELECT value FROM kv WHERE key=?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

/** Upsert a single kv row. The one place the `INSERT … ON CONFLICT DO UPDATE`
 * kv-write is spelled; callers outside this module (e.g. cloudflare-purge) import it. */
export function writeKv(db: Db, key: string, value: string): void {
  prepareCached(db, `
    INSERT INTO kv(key, value) VALUES(?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `).run(key, value);
}

export function markComputeDirty(db: Db, reason: string, now = new Date()): ComputeDirtyMarker {
  const previousSeq = readKvNumber(db, "compute_dirty_seq");
  const previousSince = readKvString(db, "compute_dirty_since");
  const since =
    previousSeq > 0 && previousSince && Number.isFinite(Date.parse(previousSince))
      ? previousSince
      : now.toISOString();
  const seq = previousSeq + 1;

  const tx = db.transaction(() => {
    writeKv(db, "compute_dirty_seq", String(seq));
    writeKv(db, "compute_dirty_since", since);
    writeKv(db, "compute_dirty_reason", reason);
    // The scheduler pairs every ingest with markComputeDirty, so invalidate the
    // snapshot here too. (runFetcher/importSde also bump directly, covering the
    // warmup and CLI paths that do not reach markComputeDirty — a double bump on the
    // scheduler path is harmless since only version equality matters.)
    bumpSnapshotDataVersion(db);
  });
  tx();

  return { seq, since };
}

export function readComputeDirty(db: Db): ComputeDirtyMarker | null {
  const seq = readKvNumber(db, "compute_dirty_seq");
  if (seq <= 0) return null;
  const since = readKvString(db, "compute_dirty_since");
  if (!since || !Number.isFinite(Date.parse(since))) return null;
  return { seq, since };
}

export function clearComputeDirtyIfUnchanged(db: Db, observedSeq: number): boolean {
  const tx = db.transaction(() => {
    const current = readComputeDirty(db);
    if (!current || current.seq !== observedSeq) return false;
    db.prepare("DELETE FROM kv WHERE key IN ('compute_dirty_seq', 'compute_dirty_since', 'compute_dirty_reason')").run();
    return true;
  });
  return tx();
}
