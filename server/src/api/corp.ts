import type { FastifyInstance } from "fastify";
import type { Db } from "../db.js";
import { ensureMarketSnapshot, listOfferCalcs, stationNameLookup, summarizeOfferCalc } from "../calc/ratio.js";
import { currentComputeGeneration, computeGenerationEtag, responseEtag } from "../lib/compute-generation.js";
import { sendCachedResponse, sendNotModifiedIfFresh, setApiCacheHeaders } from "../lib/api-cache-headers.js";
import type { ClientBudget } from "../lib/client-budget.js";
import { requestClientKey } from "../lib/client-address.js";
import { canonicalCorps, readMaterializedResponse, responseCacheKey } from "../lib/response-materialize.js";
import { offerListEtagInput, sendLiveComputeLimited } from "./offers.js";
import { canonicalOfferQuery, parseOfferQuery } from "./query.js";
import { parseNonNegativeInteger } from "../lib/parse.js";

/**
 * `liveComputes` is the offers routes' budget: /api/corp/:id computes its rows on every request
 * that is not a 304, and each computation is charged what it took (2-7 ms on a production copy).
 */
export async function registerCorpRoutes(app: FastifyInstance, db: Db, liveComputes: ClientBudget): Promise<void> {
  app.get("/api/corps", async (request, reply) => {
    const materialized = readMaterializedResponse(db, responseCacheKey("/api/corps", {}));
    if (materialized) return sendCachedResponse(request, reply, materialized);
    setApiCacheHeaders(reply, computeGenerationEtag(currentComputeGeneration(db)));
    return canonicalCorps(db);
  });

  app.get<{ Params: { id: string } }>("/api/corp/:id", async (request, reply) => {
    const corpId = parseNonNegativeInteger(request.params.id);
    if (corpId === null) {
      reply.status(400);
      return { error: "invalid_corp_id" };
    }
    const corp = db
      .prepare("SELECT * FROM corporations WHERE corp_id=? AND has_lp_store=1 AND has_earnable_lp_source=1")
      .get(corpId);
    if (!corp) {
      reply.status(404);
      return { error: "not_found" };
    }
    const query = canonicalOfferQuery({ ...parseOfferQuery(request), corp: corpId });
    const generation = currentComputeGeneration(db);
    // Fingerprints the body (generation, query and LP/hour rate), like the offers list; a
    // generation-only ETag would let a revalidation with another query's ETag 304 onto this body.
    const etag = responseEtag(generation, offerListEtagInput(`/api/corp/${corpId}:${responseCacheKey("", query)}`, query));
    const notModified = sendNotModifiedIfFresh(request, reply, etag);
    if (notModified) return notModified;
    const client = requestClientKey(request);
    const budget = liveComputes.admit(client);
    if (!budget.allowed) return sendLiveComputeLimited(reply, liveComputes, budget.retryAfterS);
    const snapshot = await ensureMarketSnapshot(db);
    const rows = liveComputes.spend(client, () => {
      const stationName = stationNameLookup(db);
      return listOfferCalcs(db, query, snapshot).map((row) => summarizeOfferCalc(row, query.basis, stationName));
    });
    setApiCacheHeaders(reply, etag);
    return { corp, rows };
  });
}
