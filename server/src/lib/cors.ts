import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import fastifyRateLimit from "@fastify/rate-limit";
import { parseIntegerEnv } from "../config.js";
import { requestClientKey } from "./client-address.js";

export const apiReadRateLimitMax = 180;

export function readRateLimitMax(): number {
  const max = parseIntegerEnv("API_READ_RATE_LIMIT_MAX", apiReadRateLimitMax);
  return max > 0 ? max : apiReadRateLimitMax;
}

export async function registerCors(app: FastifyInstance): Promise<void> {
  app.addHook("onRequest", async (request: FastifyRequest, reply: FastifyReply) => {
    reply.header("Access-Control-Allow-Origin", "*");
    reply.header("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
    reply.header("Access-Control-Allow-Headers", "Content-Type, X-EVE-Client-Id, X-Admin-Token");
    reply.header("Access-Control-Expose-Headers", "X-Request-Id, Retry-After");

    if (request.method === "OPTIONS") {
      return reply.status(204).send();
    }
  });
}

/**
 * One request budget per client address across every API route: /api/* and /lp/api/*, GET,
 * HEAD and POST alike. Routes must not set `config.rateLimit`: @fastify/rate-limit gives each
 * route with its own config a separate store (onRoute -> store.child), so a per-route config,
 * even with a shared groupId, would hand every route, prefix and HEAD variant a budget of its
 * own. Without one, every route uses the plugin's single global store.
 *
 * The store is keyed by requestClientKey: the client's IPv4 address, or the /64 prefix of its
 * IPv6 address, which one subscriber usually controls whole. request.ip is the client address
 * only behind a proxy that overwrites X-Forwarded-For (see TRUST_PROXY in docs/PORTAINER.md and
 * deploy/nginx/eve.conf).
 */
export async function registerApiRateLimit(app: FastifyInstance): Promise<void> {
  await app.register(fastifyRateLimit, {
    global: true,
    max: readRateLimitMax(),
    timeWindow: "1 minute",
    keyGenerator: requestClientKey,
    allowList: (request) => !/^\/(?:lp\/)?api\//.test(request.url)
  });
  app.addHook("onRoute", (route) => {
    if (route.config && "rateLimit" in route.config) {
      throw new Error(
        `${route.method} ${route.url} sets config.rateLimit, which gives it a rate-limit budget of its own; ` +
          "API routes share the global per-client budget"
      );
    }
  });
}
