import type { FastifyInstance, FastifyReply } from "fastify";
import type { Db } from "../db.js";
import {
  calculateOffer,
  createOfferCalcMemo,
  DEFAULT_LP_PER_HOUR,
  ensureMarketSnapshot,
  listOfferCalcs,
  stationNameLookup,
  summarizeOfferCalc,
  type OfferQuery,
  type OfferSummary
} from "../calc/ratio.js";
import type { MarketSnapshot } from "../calc/market-snapshot.js";
import { currentComputeGeneration, responseEtag } from "../lib/compute-generation.js";
import { sendCachedResponse, sendNotModifiedIfFresh, setApiCacheHeaders } from "../lib/api-cache-headers.js";
import type { ClientBudget } from "../lib/client-budget.js";
import { requestClientKey } from "../lib/client-address.js";
import { readMaterializedResponse, responseCacheKey, offerRowsToCsv } from "../lib/response-materialize.js";
import { buildCachedResponse, registerResponseCache, ResponseCache } from "../lib/response-cache.js";
import { offerDetailQueryFromRequest, offerQueryFromRequest } from "./query.js";
import { parseNonNegativeInteger } from "../lib/parse.js";

const MiB = 1024 * 1024;

// Byte caps measured on a production copy (2026-12-03): a 100-row list is 0.27-0.68 MB of JSON
// plus 9-28 KB of brotli, a 1,000-row list 3.55 MB plus 90 KB; an offer detail 3-38 KB plus
// 1-6 KB. 64 MiB holds about 170 100-row lists or 17 full catalogs (before: 200 full catalogs,
// about 728 MB); 8 MiB holds every one of 500 typical details and 190 of the largest.
const listResponseCache = new ResponseCache<string>({ name: "offers-list", maxEntries: 200, maxBytes: 64 * MiB, ttlMs: 15 * 60 * 1000 });
const detailResponseCache = new ResponseCache<string>({ name: "offers-detail", maxEntries: 500, maxBytes: 8 * MiB, ttlMs: 15 * 60 * 1000 });
registerResponseCache(listResponseCache);
registerResponseCache(detailResponseCache);

/** 429 for a client that spent its budget of live computation time this minute. */
export function sendLiveComputeLimited(reply: FastifyReply, budget: ClientBudget, retryAfterS: number): FastifyReply {
  reply.header("Retry-After", String(retryAfterS));
  reply.header("Cache-Control", "no-store");
  return reply.status(429).send({
    error: "live_compute_rate_limited",
    message:
      `This client spent its ${budget.maxMs / 1000} s of uncached leaderboard computation for this minute; ` +
      `try again in ${retryAfterS} s.`,
    budget_ms_per_minute: budget.maxMs,
    retry_after_s: retryAfterS
  });
}

/**
 * The ETag input of an offer list body (/api/offers/top, /api/corp/:id): `key`, the
 * responseCacheKey of the query, plus the LP/hour rate. Every row's isk_per_hour depends on the
 * rate and responseCacheKey leaves it out (except under the ISK/hour sort), so without it
 * ?lpPerHour=30000 and ?lpPerHour=60000 share an ETag and a revalidation with one answers 304
 * for the other. The rate part is empty for the default (absent or 30000), so both spellings of
 * the default body share one ETag.
 */
export function offerListEtagInput(key: string, query: Pick<OfferQuery, "lpPerHour">): string {
  const lph = query.lpPerHour === undefined || query.lpPerHour === DEFAULT_LP_PER_HOUR ? "" : String(query.lpPerHour);
  return `${key}|lph=${lph}`;
}

/**
 * `liveComputes` limits how much HTTP-thread time one client's uncached list computations may
 * take per minute: a client is admitted while it has time left, and each computation is charged
 * what it took. Pass the same budget to every registration of these routes (index.ts mounts them
 * at / and /lp).
 */
/** The rows of a listing as the API serves them, with the stations of their source orders named. */
function summarizedRows(db: Db, query: OfferQuery, snapshot: MarketSnapshot | undefined): OfferSummary[] {
  const stationName = stationNameLookup(db);
  return listOfferCalcs(db, query, snapshot).map((row) => summarizeOfferCalc(row, query.basis, stationName));
}

export async function registerOfferRoutes(app: FastifyInstance, db: Db, liveComputes: ClientBudget): Promise<void> {
  app.get("/api/offers/top", async (request, reply) => {
    const query = offerQueryFromRequest(request);
    const key = responseCacheKey("/api/offers/top", query);
    const generation = currentComputeGeneration(db);
    // ETag fingerprints the served body: query shape (key) + the lpPerHour post-hoc
    // rewrite, so a replayed If-None-Match can never 304 onto a different-param body.
    const etag = responseEtag(generation, offerListEtagInput(key, query));
    // The ETag is known before the body: a browser revalidating what it holds costs no computation.
    const notModified = sendNotModifiedIfFresh(request, reply, etag);
    if (notModified) return notModified;
    const materialized = readMaterializedResponse(db, key);
    if (materialized) return sendCachedResponse(request, reply, materialized, { lpPerHour: query.lpPerHour, basis: query.basis, etag });

    const cacheKey = `${generation}:${key}`;
    const client = requestClientKey(request);
    let snapshot: MarketSnapshot | undefined;
    if (!listResponseCache.has(cacheKey)) {
      const budget = liveComputes.admit(client);
      if (!budget.allowed) return sendLiveComputeLimited(reply, liveComputes, budget.retryAfterS);
      // A stale market snapshot is rebuilt in slices off the request path first; the wait is not charged.
      snapshot = await ensureMarketSnapshot(db);
    }
    // The body is built at the default rate and its isk_per_hour rewritten per request
    // (sendCachedResponse). The ISK/hour sort is the exception: its order depends on the rate,
    // so its key carries the rate (normalizeOfferQuery) and its body is built at it.
    const cacheQuery = query.sortBy === "iskPerHour" ? query : { ...query, lpPerHour: DEFAULT_LP_PER_HOUR };
    // The fill runs only when no entry or fill exists, so a request that shares another's
    // computation is charged nothing.
    const cached = await listResponseCache.getOrCreate(cacheKey, () =>
      liveComputes.spend(client, () =>
        buildCachedResponse("application/json; charset=utf-8", etag, {
          rows: summarizedRows(db, cacheQuery, snapshot)
        })
      )
    );
    return sendCachedResponse(request, reply, cached, { lpPerHour: query.lpPerHour, basis: query.basis, etag });
  });

  app.get("/api/offers/top.csv", async (request, reply) => {
    const query = offerQueryFromRequest(request);
    const key = responseCacheKey("/api/offers/top.csv", query);
    const contentDisposition = "attachment; filename=lp-offers.csv";
    const generation = currentComputeGeneration(db);
    // The isk_per_hour column is priced at the request's LP/hour rate, and a CSV body is not
    // rewritten per request like a JSON one (sendCachedResponse). So the rate is part of what
    // names the body: it is in the ETag and in the cache key, and the materialized CSV, built
    // at the default rate, answers a request at that rate only.
    const rateKey = offerListEtagInput(key, query);
    const etag = responseEtag(generation, rateKey);
    const notModified = sendNotModifiedIfFresh(request, reply, etag);
    if (notModified) return notModified;
    const atDefaultRate = query.lpPerHour === undefined || query.lpPerHour === DEFAULT_LP_PER_HOUR;
    const materialized = atDefaultRate ? readMaterializedResponse(db, key) : null;
    if (materialized) return sendCachedResponse(request, reply, materialized, { contentDisposition, etag });

    const cacheKey = `${generation}:${rateKey}`;
    const client = requestClientKey(request);
    let snapshot: MarketSnapshot | undefined;
    if (!listResponseCache.has(cacheKey)) {
      const budget = liveComputes.admit(client);
      if (!budget.allowed) return sendLiveComputeLimited(reply, liveComputes, budget.retryAfterS);
      snapshot = await ensureMarketSnapshot(db);
    }
    const cached = await listResponseCache.getOrCreate(cacheKey, () =>
      liveComputes.spend(client, () => {
        return buildCachedResponse("text/csv; charset=utf-8", etag, offerRowsToCsv(summarizedRows(db, query, snapshot)));
      })
    );
    return sendCachedResponse(request, reply, cached, { contentDisposition, etag });
  });

  app.get<{ Params: { id: string } }>("/api/offers/:id", async (request, reply) => {
    const offerId = parseNonNegativeInteger(request.params.id);
    if (offerId === null) {
      reply.status(400);
      return { error: "invalid_offer_id" };
    }
    const generation = currentComputeGeneration(db);
    const query = offerDetailQueryFromRequest(request);
    const key = `${generation}:${responseCacheKey(`/api/offers/${offerId}`, query)}:lph=${query.lpPerHour}`;
    // The detail key already encodes generation + offerId + query + lpPerHour, so it
    // is the exact body signature.
    const etag = responseEtag(generation, key);
    const notModified = sendNotModifiedIfFresh(request, reply, etag);
    if (notModified) return notModified;

    const cached = detailResponseCache.peek(key);
    if (cached) return sendCachedResponse(request, reply, cached, { etag });

    const snapshot = await ensureMarketSnapshot(db);
    // Resolve the offer before populating the cache so a missing offer yields a
    // fresh 404 each time, instead of poisoning the cache with a not_found body.
    const row = calculateOffer(db, offerId, query, createOfferCalcMemo(snapshot));
    if (!row) {
      setApiCacheHeaders(reply, etag);
      reply.status(404);
      return { error: "not_found" };
    }

    const response = await detailResponseCache.getOrCreate(key, () =>
      buildCachedResponse("application/json; charset=utf-8", etag, row)
    );
    return sendCachedResponse(request, reply, response, { etag });
  });
}
