import type { FastifyInstance, FastifyReply } from "fastify";
import type { Db } from "../db.js";
import { sendCachedResponse, sendNotModifiedIfFresh, setFitsCacheHeaders } from "../lib/api-cache-headers.js";
import { ResponseCache, jsonCachedResponse, reportResponseCache } from "../lib/response-cache.js";
import { responseEtag } from "../lib/compute-generation.js";
import {
  TRENDING_MAX_LIMIT,
  trendingWindowKeys,
  type TrendingResponse,
  type TrendingWindowKey
} from "../calc/trending-fits.js";
import { readTrendingComputedAt, readTrendingWindow } from "../jobs/fits-trending.js";
import { first, type QueryRecord } from "./query.js";

/**
 * GET /api/fits/trending: trending lowsec faction-warfare fits for the owner-only /fits/ page
 * (calc/trending-fits.ts). The route computes nothing: jobs/fits-trending.ts stores every window
 * at limit 200 and min_losses 1, and a request filters that stored list.
 *
 * Parameters:
 * - `window`: one of trendingWindowKeys; omitted or empty means "all" (every retained day).
 * - `limit` (default 60) and `min_losses` (default 2): whole numbers, clamped to 1..200 and
 *   1..100,000. Anything that is not a whole number ("1e3", "1.5", "abc") is a 400.
 * - `class` is refused with a 400. It used to filter on the ship group in SQL over every fit; the
 *   stored result holds only each window's 200 most-lost fits of all classes, so a class filter
 *   would silently return a short or empty list for a rarely lost class (a Battleship that is not
 *   in the overall top 200). web/fits filters on `group_name` in the browser instead.
 */

const DEFAULT_LIMIT = 60;
const DEFAULT_MIN_LOSSES = 2;
const MAX_MIN_LOSSES = 100_000;
const NOT_READY_RETRY_S = 60;

export type TrendingQuery = {
  window: TrendingWindowKey;
  limit: number;
  minLosses: number;
};

export type TrendingQueryError = { error: string; message: string; allowed?: readonly string[] };

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/**
 * A whole number written in decimal digits with an optional sign, of any size (a 30-digit value
 * reads as a huge number and is clamped like any other); null for anything else.
 */
function wholeNumber(raw: string): number | null {
  const trimmed = raw.trim();
  return /^[+-]?\d+$/.test(trimmed) ? Number(trimmed) : null;
}

/** Validate the query string (see the parameters above); anything else is a 400 naming what is allowed. */
export function parseTrendingQuery(query: QueryRecord): TrendingQuery | TrendingQueryError {
  const windowRaw = first(query.window)?.trim() ?? "";
  const window = windowRaw === "" ? "all" : windowRaw;
  if (!(trendingWindowKeys as readonly string[]).includes(window)) {
    return {
      error: "invalid_window",
      message: `window must be one of ${trendingWindowKeys.join(", ")}, or omitted for all retained killmails`,
      allowed: trendingWindowKeys
    };
  }

  if ((first(query.class)?.trim() ?? "") !== "") {
    return {
      error: "unsupported_class",
      message:
        "class is not supported: each window stores only its 200 most-lost fits of all classes, so a class filter " +
        "would miss fits of rarely lost classes; filter on group_name in the response instead"
    };
  }

  const limitRaw = first(query.limit);
  const limit = limitRaw === undefined || limitRaw.trim() === "" ? DEFAULT_LIMIT : wholeNumber(limitRaw);
  if (limit === null) {
    return { error: "invalid_limit", message: `limit must be a whole number; values outside 1 to ${TRENDING_MAX_LIMIT} are clamped` };
  }

  const minRaw = first(query.min_losses);
  const minLosses = minRaw === undefined || minRaw.trim() === "" ? DEFAULT_MIN_LOSSES : wholeNumber(minRaw);
  if (minLosses === null) {
    return { error: "invalid_min_losses", message: `min_losses must be a whole number; values outside 1 to ${MAX_MIN_LOSSES} are clamped` };
  }

  return {
    window: window as TrendingWindowKey,
    limit: clamp(limit, 1, TRENDING_MAX_LIMIT),
    minLosses: clamp(minLosses, 1, MAX_MIN_LOSSES)
  };
}

/**
 * A stored window narrowed to one request: the fits with at least `minLosses` losses, the first
 * `limit` of them, ranked from 1. The stored list is the window's top 200 at min_losses 1,
 * ordered as computeTrending orders it, so the result equals computing the window with these
 * parameters (fits-api.test.ts checks it).
 */
export function narrowTrending(stored: TrendingResponse, query: TrendingQuery): TrendingResponse {
  const fits = stored.fits
    .filter((fit) => fit.losses >= query.minLosses)
    .slice(0, query.limit)
    .map((fit, index) => ({ ...fit, rank: index + 1 }));
  return { ...stored, count: fits.length, fits };
}

function setFitsResponseHeaders(reply: FastifyReply, etag: string): void {
  // setFitsCacheHeaders already sets Cache-Control/CDN-Cache-Control/Vary; add the ETag.
  setFitsCacheHeaders(reply);
  reply.header("ETag", etag);
}

export async function registerFitRoutes(app: FastifyInstance, db: Db): Promise<void> {
  // Narrowed bodies, keyed by the stored result's computed_at, so a refresh starts new keys. One
  // body is about 0.4 MB of JSON plus 35 KB of brotli at limit 200 (2026-12-03).
  const fitsCache = new ResponseCache<string>({ name: "fits", maxEntries: 64, maxBytes: 8 * 1024 * 1024, ttlMs: 60 * 60 * 1000 });
  const unreportCache = reportResponseCache(fitsCache);
  app.addHook("onClose", async () => unreportCache());

  app.get("/api/fits/trending", async (request, reply) => {
    const query = parseTrendingQuery(request.query as QueryRecord);
    if ("error" in query) return reply.status(400).send(query);

    const computedAt = readTrendingComputedAt(db, query.window);
    if (computedAt === null) {
      reply.header("Retry-After", String(NOT_READY_RETRY_S));
      reply.header("Cache-Control", "no-store");
      return reply.status(503).send({
        error: "fits_trending_not_ready",
        message: "Trending fits have not been computed yet; /api/health reports the refresh (fits_trending).",
        retry_after_s: NOT_READY_RETRY_S
      });
    }

    const cacheKey = `${query.window}|${computedAt}|l=${query.limit}|m=${query.minLosses}`;
    const etag = responseEtag(0, `fits|${cacheKey}`);
    const notModified = sendNotModifiedIfFresh(request, reply, etag, setFitsResponseHeaders);
    if (notModified) return notModified;
    const cached = await fitsCache.getOrCreate(cacheKey, () => {
      const stored = readTrendingWindow(db, query.window);
      if (!stored) throw new Error(`stored trending fits window ${query.window} disappeared`);
      const narrowed = narrowTrending(JSON.parse(stored.body) as TrendingResponse, query);
      // computed_at: when the stored result was computed, so a reader sees its age.
      return jsonCachedResponse({ computed_at: stored.computed_at, ...narrowed }, etag);
    });
    return sendCachedResponse(request, reply, cached, { setHeaders: setFitsResponseHeaders, etag });
  });
}
