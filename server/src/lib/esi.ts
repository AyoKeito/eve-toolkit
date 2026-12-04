import { Db, nowIso } from "../db.js";
import {
  buildUserAgent,
  esiCacheMaxRows,
  esiFetchConcurrency,
  esiFetchAgentConnections,
  esiFetchAgentPipelining,
  esiRequestTimeoutMs,
  loadConfig
} from "../config.js";
import { Agent, fetch as undiciFetch } from "undici";
import { errorMessage } from "./parse.js";
import { sleep } from "./timers.js";

const esiBaseUrl = "https://esi.evetech.net";
const fallbackCacheTtlMs = 5 * 60 * 1000;

// ESI 5xx (mostly the 504s CCP emits under load) are retried up to three times, after 2, 4 and
// 8 s (the owner's decision of 2026-12-04, over a single retry).
// Every 5xx also counts against ESI's error limit of 100 per window: with 15 requests in flight,
// one wave that fails all four attempts spends 60 of them. What keeps that from running the
// budget out is errorLimitFloor below: a 5xx retry, like every other request, waits for the
// error-limit window to reset once a response says the budget is under the floor.
const serverErrorRetryLimit = 3;
const defaultServerErrorBackoffMs = 2000;

// 429 Too Many Requests is ESI's rate limit on routes such as market history, not an error the
// request caused. It carries Retry-After, and the client waits that long (shared by every
// request in flight) before retrying, up to this many times.
const rateLimitRetryLimit = 3;

// A transport failure (undici "fetch failed": connect timeout, reset, DNS) or our own request
// timeout leaves no ESI response, so there is no status and no error-limit header to act on.
// The client only sends GETs, which are idempotent, so the request is retried once after the
// first backoff step. This budget is separate from the HTTP-status retries above: a transport
// retry does not use up a 5xx retry and is counted in transport_retries, not retry_count.
const transportRetryLimit = 1;

/**
 * Remaining error-limit budget below which the client pauses until the window resets. The pause
 * stops new requests, not the ones already in flight, and each of those can still come back as
 * an error. So the floor is the fetch concurrency plus 5 (20 at the default of 15): a full wave
 * of failures arriving after the pause is set still leaves the budget above zero. A fixed floor
 * of 10 under 15 concurrent requests could be overrun into a 420.
 */
export function errorLimitFloor(): number {
  return Math.max(10, esiFetchConcurrency() + 5);
}

/** Retries one request has made so far, per cause; each cause has its own limit above. */
interface RetryCounts {
  /** After a 420 (error limit exceeded). */
  errorLimit: number;
  /** After a 429. */
  rateLimit: number;
  /** After a 5xx. */
  serverError: number;
  /** After a transport failure or timeout. */
  transport: number;
}

const noRetries: RetryCounts = { errorLimit: 0, rateLimit: 0, serverError: 0, transport: 0 };

export interface EsiClient {
  getJson<T>(pathOrUrl: string, options?: EsiRequestOptions): Promise<T>;
  getJsonWithMeta<T>(pathOrUrl: string, options?: EsiRequestOptions): Promise<EsiResponse<T>>;
  getStats(): EsiClientStats;
}

export interface EsiRequestOptions {
  /**
   * How the response is cached.
   * - true (default): body and Expires go to esi_cache; a request before Expires is answered
   *   from the stored body.
   * - "expires-only": only Expires is kept (esi_expires). A request for the same URL before it
   *   waits until it has passed and then asks ESI, so Expires is still honoured without storing
   *   a body nothing reads again. For large pages read far less often than they expire: the
   *   hourly bulk order book (about 350 pages, 81 MB, Expires 5 minutes).
   * - false: bypass the cache entirely (no read, no write). For one-shot endpoints (e.g.
   *   contract items, fetched once per contract ever) whose bodies would otherwise evict the
   *   hot market pages out of the bounded cache.
   */
  store?: boolean | "expires-only";
}

/**
 * Longest an "expires-only" request waits for a recorded Expires. ESI market orders expire
 * within 5 minutes; an expiry further away than this is not waited out but fails the request.
 */
export const maxExpiresWaitMs = 15 * 60 * 1000;

export interface EsiResponse<T> {
  data: T;
  xPages: number | null;
}

export interface EsiClientStats {
  cache_hits: number;
  network_requests: number;
  network_ms: number;
  backoff_ms: number;
  /** Retries after an ESI status answer (420, 429, 5xx). */
  retry_count: number;
  /** Retries after a transport failure or request timeout, which got no ESI answer at all. */
  transport_retries: number;
  /** Time spent waiting for a recorded Expires before re-requesting an "expires-only" URL. */
  expires_wait_ms: number;
}

export interface EsiClientOptions {
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  /**
   * Base wait before a 5xx or transport retry; each wait is base * 2**retries so far. A 5xx is
   * retried up to three times (base, 2x base, 4x base), a transport failure once (base). Tests
   * override it to keep retries instant.
   */
  serverErrorBackoffMs?: number;
}

let esiAgent: Agent | null = null;
let sharedBackoff: { untilMs: number; promise: Promise<void> } | null = null;
const nativeFetch = globalThis.fetch;

function getEsiAgent(): Agent {
  if (!esiAgent) {
    esiAgent = new Agent({
      connections: esiFetchAgentConnections(),
      pipelining: esiFetchAgentPipelining()
    });
  }
  return esiAgent;
}

/**
 * Returns true if `error` is an ESI client error whose HTTP status matches
 * one of the given numeric status codes.
 *
 * ESI errors are thrown as `Error` objects with messages of the form
 * `"ESI <status> <statusText> for <url>"`.  The regex anchors on the `ESI `
 * prefix so it cannot false-match unrelated messages.
 *
 * Example: isEsiClientError(error, 400, 404)
 */
export function isEsiClientError(error: unknown, ...statuses: number[]): boolean {
  if (!(error instanceof Error)) return false;
  const pattern = new RegExp(`^ESI (${statuses.join("|")})\\b`);
  return pattern.test(error.message);
}

export function cleanupExpiredEsiCache(db: Db, now = new Date()): number {
  let removed = db.prepare("DELETE FROM esi_cache WHERE expires_at<=?").run(now.toISOString()).changes;
  removed += db.prepare("DELETE FROM esi_expires WHERE expires_at<=?").run(now.toISOString()).changes;
  const count = (db.prepare("SELECT COUNT(*) AS n FROM esi_cache").get() as { n: number }).n;
  const maxRows = esiCacheMaxRows();
  if (count > maxRows) {
    removed += db
      .prepare(
        `
        DELETE FROM esi_cache WHERE rowid IN (
          SELECT rowid FROM esi_cache ORDER BY expires_at ASC LIMIT ?
        )
      `
      )
      .run(count - maxRows).changes;
  }
  return removed;
}

async function trackedSleep(ms: number, stats: EsiClientStats): Promise<void> {
  const start = Date.now();
  await sleep(ms);
  stats.backoff_ms += Date.now() - start;
}

function setSharedBackoff(ms: number): Promise<void> {
  const duration = Math.max(0, ms);
  const untilMs = Date.now() + duration;
  if (sharedBackoff && sharedBackoff.untilMs >= untilMs) return sharedBackoff.promise;
  const promise = sleep(duration).finally(() => {
    if (sharedBackoff?.promise === promise) sharedBackoff = null;
  });
  sharedBackoff = { untilMs, promise };
  return promise;
}

async function waitForSharedBackoff(stats: EsiClientStats): Promise<void> {
  const pending = sharedBackoff;
  if (!pending) return;
  const start = Date.now();
  await pending.promise;
  stats.backoff_ms += Date.now() - start;
}

function absoluteUrl(pathOrUrl: string): string {
  if (pathOrUrl.startsWith("http://") || pathOrUrl.startsWith("https://")) return pathOrUrl;
  return `${esiBaseUrl}${pathOrUrl.startsWith("/") ? "" : "/"}${pathOrUrl}`;
}

export function createEsiClient(db: Db, options: EsiClientOptions = {}): EsiClient {
  const config = loadConfig({ requireEsiIdentity: true });
  const userAgent = buildUserAgent(config);
  const fetchImpl = options.fetchImpl ?? (globalThis.fetch !== nativeFetch ? globalThis.fetch : (undiciFetch as unknown as typeof fetch));
  const usePackageFetch = options.fetchImpl === undefined && globalThis.fetch === nativeFetch;
  const requestTimeout = options.requestTimeoutMs ?? esiRequestTimeoutMs();
  const serverErrorBackoffMs = options.serverErrorBackoffMs ?? defaultServerErrorBackoffMs;
  const errorFloor = errorLimitFloor();
  const stats: EsiClientStats = {
    cache_hits: 0,
    network_requests: 0,
    network_ms: 0,
    backoff_ms: 0,
    retry_count: 0,
    transport_retries: 0,
    expires_wait_ms: 0
  };

  function timeoutError(url: string, cause: unknown): Error {
    return new Error(`ESI request timed out after ${requestTimeout}ms for ${url}`, { cause });
  }

  /**
   * Log and wait before retrying a request that failed in transport. Returns false when the
   * transport retry budget is spent and the caller must throw.
   */
  async function backOffForTransportRetry(url: string, error: unknown, transportAttempt: number): Promise<boolean> {
    if (transportAttempt >= transportRetryLimit) return false;
    stats.transport_retries += 1;
    const cause = error instanceof Error && error.cause instanceof Error ? errorMessage(error.cause) : null;
    console.warn(
      JSON.stringify({
        component: "esi",
        event: "transport_retry",
        url,
        retry: transportAttempt + 1,
        of: transportRetryLimit,
        error: errorMessage(error),
        cause
      })
    );
    await trackedSleep(serverErrorBackoffMs * 2 ** transportAttempt, stats);
    return true;
  }

  interface TimedFetch {
    response: Response;
    controller: AbortController;
    /**
     * Disarms the request-timeout timer. Must be called once the response body has been fully
     * read or cancelled — the timer stays armed until then so a stalled BODY read is aborted too.
     * Clearing it at header-arrival time (the old behaviour) left body consumption unbounded, so a
     * response whose headers arrived but whose body never finished streamed past the timeout.
     * Idempotent.
     */
    done: () => void;
  }

  async function fetchWithTimeout(url: string): Promise<TimedFetch> {
    await waitForSharedBackoff(stats);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeout);
    const done = (): void => clearTimeout(timer);
    const init: RequestInit = {
      headers: {
        Accept: "application/json",
        "User-Agent": userAgent
      },
      signal: controller.signal
    };
    if (usePackageFetch) {
      (init as Record<string, unknown>).dispatcher = getEsiAgent();
    }
    const start = Date.now();
    stats.network_requests += 1;
    try {
      const response = await fetchImpl(url, init);
      stats.network_ms += Date.now() - start;
      return { response, controller, done };
    } catch (error) {
      stats.network_ms += Date.now() - start;
      done();
      if (controller.signal.aborted) throw timeoutError(url, error);
      throw error;
    }
  }

  function cachedHeaders(headersJson: string | null | undefined): Pick<EsiResponse<unknown>, "xPages"> {
    if (!headersJson) return { xPages: null };
    try {
      const parsed = JSON.parse(headersJson) as { xPages?: unknown };
      return { xPages: typeof parsed.xPages === "number" && Number.isFinite(parsed.xPages) ? parsed.xPages : null };
    } catch {
      return { xPages: null };
    }
  }

  function responseHeaders(response: Response): Pick<EsiResponse<unknown>, "xPages"> {
    const xPages = Number.parseInt(response.headers.get("x-pages") ?? "", 10);
    return { xPages: Number.isFinite(xPages) && xPages > 0 ? xPages : null };
  }

  function expiresAtIso(expires: string | null): string {
    const timestamp = expires ? Date.parse(expires) : NaN;
    return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : new Date(Date.now() + fallbackCacheTtlMs).toISOString();
  }

  /**
   * "expires-only" URLs: ESI's last Expires for the URL is recorded, not its body. Before it has
   * passed ESI would answer with the same data, so wait for it (a manual cold fetch right after
   * the scheduled one waits at most 5 minutes). An expiry further away than maxExpiresWaitMs
   * throws instead of stalling the run.
   */
  async function waitForRecordedExpires(url: string): Promise<void> {
    const row = db.prepare("SELECT expires_at FROM esi_expires WHERE cache_key=?").get(url) as
      | { expires_at: string }
      | undefined;
    if (!row) return;
    const expiresMs = Date.parse(row.expires_at);
    if (!Number.isFinite(expiresMs)) throw new Error(`esi_expires.expires_at for ${url} is not a timestamp: ${row.expires_at}`);
    const waitMs = expiresMs - Date.now();
    if (waitMs <= 0) return;
    if (waitMs > maxExpiresWaitMs) {
      throw new Error(
        `ESI Expires for ${url} is ${Math.round(waitMs / 1000)} s away (${row.expires_at}); not re-requesting it before then`
      );
    }
    const start = Date.now();
    await sleep(waitMs);
    stats.expires_wait_ms += Date.now() - start;
  }

  function parseEsiJson<T>(text: string, url: string): T {
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new Error(`invalid JSON from ESI for ${url}`);
    }
  }

  async function requestWithMeta<T>(
    pathOrUrl: string,
    options: EsiRequestOptions = {},
    retries: RetryCounts = noRetries
  ): Promise<EsiResponse<T>> {
    const transportAttempt = retries.transport;
    const url = absoluteUrl(pathOrUrl);
    const expiresOnly = options.store === "expires-only";
    const store = options.store === undefined || options.store === true;
    if (expiresOnly) await waitForRecordedExpires(url);
    if (store) {
      const cached = db.prepare("SELECT expires_at, body, headers_json FROM esi_cache WHERE cache_key=?").get(url) as
        | { expires_at: string; body: string; headers_json?: string | null }
        | undefined;
      if (cached && Date.parse(cached.expires_at) > Date.now()) {
        stats.cache_hits += 1;
        return { data: JSON.parse(cached.body) as T, ...cachedHeaders(cached.headers_json) };
      }
    }

    let timed: TimedFetch;
    try {
      timed = await fetchWithTimeout(url);
    } catch (error) {
      if (await backOffForTransportRetry(url, error, transportAttempt)) {
        return requestWithMeta<T>(pathOrUrl, options, { ...retries, transport: transportAttempt + 1 });
      }
      throw error;
    }
    const { response, controller, done } = timed;
    const metadata = responseHeaders(response);
    const remain = Number.parseInt(response.headers.get("x-esi-error-limit-remain") ?? "100", 10);
    const resetSeconds = Number.parseInt(response.headers.get("x-esi-error-limit-reset") ?? "0", 10);
    const retryAfter = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
    const errorBudgetLow = remain < errorFloor && resetSeconds > 0;

    if (response.status === 420 && retries.errorLimit < 1) {
      done();
      stats.retry_count += 1;
      await response.body?.cancel();
      await trackedSleep(Math.max(resetSeconds, 1) * 1000, stats);
      return requestWithMeta<T>(pathOrUrl, options, { ...retries, errorLimit: retries.errorLimit + 1 });
    }

    // 429 Too Many Requests — ESI's rate-limited routes (e.g. market history) return this with a
    // Retry-After header. Honor it (falling back to the error-limit reset, then 1s) via the shared
    // backoff so every in-flight request slows, then retry. Left unhandled, a 429 threw
    // immediately and hammered the endpoint straight through the limit.
    if (response.status === 429 && retries.rateLimit < rateLimitRetryLimit) {
      done();
      stats.retry_count += 1;
      await response.body?.cancel();
      const waitSeconds = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : Math.max(resetSeconds, 1);
      const start = Date.now();
      await setSharedBackoff(waitSeconds * 1000);
      stats.backoff_ms += Date.now() - start;
      return requestWithMeta<T>(pathOrUrl, options, { ...retries, rateLimit: retries.rateLimit + 1 });
    }

    if (response.status >= 500 && retries.serverError < serverErrorRetryLimit) {
      done();
      stats.retry_count += 1;
      await response.body?.cancel();
      const backoffMs = serverErrorBackoffMs * 2 ** retries.serverError;
      if (errorBudgetLow) {
        // This 5xx counted against the error limit and the window is nearly spent: every request
        // in flight waits for the reset before this one is retried.
        const start = Date.now();
        await setSharedBackoff(Math.max(resetSeconds * 1000, backoffMs));
        stats.backoff_ms += Date.now() - start;
      } else {
        await trackedSleep(backoffMs, stats);
      }
      return requestWithMeta<T>(pathOrUrl, options, { ...retries, serverError: retries.serverError + 1 });
    }

    if (!response.ok) {
      done();
      await response.body?.cancel();
      // A 4xx (or a 429/5xx that exhausted its retries) still decremented the ESI error-limit
      // budget, so apply the same near-empty-budget slowdown the success path applies below —
      // otherwise a burst of client errors races past the budget without ever backing off.
      // Fire-and-forget so the caller sees the failure immediately while later requests wait.
      if (errorBudgetLow) void setSharedBackoff(resetSeconds * 1000);
      throw new Error(`ESI ${response.status} ${response.statusText} for ${url}`);
    }

    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      done();
      // The status line arrived but the body did not (stalled past the timeout, or the socket
      // dropped mid-body): a transport failure like the ones above, retried the same way.
      const failure = controller.signal.aborted ? timeoutError(url, error) : error;
      if (await backOffForTransportRetry(url, failure, transportAttempt)) {
        return requestWithMeta<T>(pathOrUrl, options, { ...retries, transport: transportAttempt + 1 });
      }
      throw failure;
    }
    done();

    // 204 No Content — or ESI's occasional 200 with Content-Length: 0 (seen on
    // public contract items): nothing to parse or cache, surface as null data.
    if (response.status === 204 || text.trim() === "") {
      return { data: null as T, ...metadata };
    }
    const data = parseEsiJson<T>(text, url);
    if (store) {
      const expiresAt = expiresAtIso(response.headers.get("expires"));
      db.prepare(`
        INSERT INTO esi_cache(cache_key, expires_at, body, headers_json, updated_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET
          expires_at=excluded.expires_at,
          body=excluded.body,
          headers_json=excluded.headers_json,
          updated_at=excluded.updated_at
      `).run(url, expiresAt, text, JSON.stringify(metadata), nowIso());
    } else if (expiresOnly) {
      db.prepare(`
        INSERT INTO esi_expires(cache_key, expires_at) VALUES (?, ?)
        ON CONFLICT(cache_key) DO UPDATE SET expires_at=excluded.expires_at
      `).run(url, expiresAtIso(response.headers.get("expires")));
    }

    if (errorBudgetLow) {
      const start = Date.now();
      await setSharedBackoff(resetSeconds * 1000);
      stats.backoff_ms += Date.now() - start;
    }

    return { data, ...metadata };
  }

  async function request<T>(pathOrUrl: string, options: EsiRequestOptions = {}): Promise<T> {
    return (await requestWithMeta<T>(pathOrUrl, options)).data;
  }

  function getStats(): EsiClientStats {
    return { ...stats };
  }

  return { getJson: request, getJsonWithMeta: requestWithMeta, getStats };
}

/**
 * ESI answered a list request with 204 or an empty-bodied 200, which the client surfaces as
 * `data: null`. ESI list endpoints send an empty result as `[]` (contract items are the known
 * exception, hence getAllPages' allowEmptyPages), so a null body carries no answer at all: callers
 * keep the rows they already have instead of reading it as "no orders / no offers / no history".
 */
export class EsiEmptyBodyError extends Error {
  readonly url: string;

  constructor(url: string) {
    super(`ESI returned an empty body for ${url}`);
    this.name = "EsiEmptyBodyError";
    this.url = url;
  }
}

/**
 * Page an ESI list endpoint until its `x-pages` header is exhausted, concatenating
 * every page's rows in order. `buildUrl(page)` supplies the 1-based per-page path and
 * `options` is forwarded to each request. A null `x-pages` (header absent) stops after
 * the first page.
 *
 * Empty-body handling differs by caller, so it is explicit: by default a null body
 * (204 / empty 200) on a list page is treated as anomalous and THROWS (fail-closed) —
 * the region-contracts scan relies on this, because silently treating a null page as an
 * empty region would make it mark every live contract in that region gone. Callers that
 * legitimately receive empty bodies (the contract-items endpoint, which 204s for
 * item-less/expired contracts) pass `allowEmptyPages: true` to skip such pages instead.
 */
export async function getAllPages<T>(
  esi: EsiClient,
  buildUrl: (page: number) => string,
  options?: EsiRequestOptions,
  { allowEmptyPages = false }: { allowEmptyPages?: boolean } = {}
): Promise<T[]> {
  const rows: T[] = [];
  let page = 1;
  let totalPages: number | null = null;
  while (true) {
    const { data, xPages } = await esi.getJsonWithMeta<T[] | null>(buildUrl(page), options);
    if (data) {
      rows.push(...data);
    } else if (!allowEmptyPages) {
      throw new EsiEmptyBodyError(buildUrl(page));
    }
    if (xPages !== null) totalPages = xPages;
    if (totalPages === null || page >= totalPages) break;
    page += 1;
  }
  return rows;
}
