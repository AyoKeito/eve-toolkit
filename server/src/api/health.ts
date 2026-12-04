import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { tableHasRows, type Db } from "../db.js";
import { loadConfig } from "../config.js";
import { setHealthCacheHeaders } from "../lib/api-cache-headers.js";
import { readLastCloudflarePurge } from "../lib/cloudflare-purge.js";
import { readComputeDirty } from "../lib/compute-generation.js";
import { computeFailed, computeStale, readComputeStatus } from "../lib/compute-status.js";
import { readBackupStatus } from "../jobs/snapshot.js";
import { readSdeRefreshStatus } from "../lib/sde-refresh-status.js";
import { readFitsTrendingStatus, readTrendingStamps } from "../jobs/fits-trending.js";
import { trendingWindowKeys } from "../calc/trending-fits.js";
import { responseCacheStats } from "../lib/response-cache.js";

/**
 * The daily backup runs at 11:51 UTC and the hourly catch-up reruns a missed or failed one, so
 * the newest successful backup is normally under 25 hours old.
 */
export const backupMaxAgeMs = 26 * 60 * 60 * 1000;

/**
 * An http(s) URL as it may be shown on the public /api/health: without userinfo, query string or
 * fragment, where a mirror's credentials or token would sit. Punctuation that followed the URL in
 * the message is kept.
 */
function withoutUrlSecrets(url: string): string {
  const trailing = /[:;,.'")\]]*$/.exec(url)?.[0] ?? "";
  const bare = url.slice(0, url.length - trailing.length);
  return bare.replace(/^(https?:\/\/)[^/?#@]*@/i, "$1").replace(/[?#].*$/, "") + trailing;
}

/**
 * Absolute paths in an error message reduced to their file name: /api/health is public. An
 * http(s) URL keeps its host and path, since an SDE download error names CCP's public archive
 * URL, and loses userinfo and query (withoutUrlSecrets); a file: URL still loses its directories.
 */
function withoutDirectories(message: string | null): string | null {
  return message === null
    ? null
    : message.replace(
        /(https?:\/\/\S+)|(?:\/[^\s/:;,'"()]+)+\/([^\s/:;,'"()]+)/gi,
        (match: string, url: string | undefined, file: string | undefined) => (url !== undefined ? withoutUrlSecrets(url) : file ?? match)
      );
}

const requiredFetchers = [
  { name: "esi-lp", maxAgeMs: 48 * 60 * 60 * 1000 },
  { name: "esi-prices-hot", maxAgeMs: 30 * 60 * 1000 },
  { name: "esi-prices-cold", maxAgeMs: 2 * 60 * 60 * 1000 },
  { name: "esi-history", maxAgeMs: 48 * 60 * 60 * 1000 }
];
// factions stays empty until an SDE import by importer version 3 or later (sde-import-record.ts):
// the LP page then has no faction to offer. A listed corporation whose faction has no name is
// logged by the import, not reported here (fetchers/sde.ts corporationsWithoutFactionName).
const requiredTables = ["corporations", "factions", "offers", "prices", "prices_book", "history", "calc"] as const;

/**
 * Seconds after startup before a missing trending fits window is reported (fits_trending_missing).
 * The startup refresh computes every window in 2.3-4.2 s on a production copy (docs/PORTAINER.md),
 * so a window still missing 10 minutes after startup means the refresh never stored a result.
 */
export const fitsTrendingMissingGraceS = 10 * 60;

/**
 * Issues only the operator can act on. None of them changes a number a visitor sees: a failed or
 * late database backup, old backups that could not be deleted, and a failed SDE check (the imported
 * build stays in use). They stay in `issues` and `status`, for the owner and any monitor, and in
 * the logs. The LP page's header chip reads `visitor_status`, which leaves them out. Every other
 * issue, including one added later, is a data problem and turns the chip on.
 */
export const operatorOnlyIssues = ["backup_failed", "stale_backup", "backup_rotation_failed", "sde_refresh_failed"] as const;
export type OperatorOnlyIssue = (typeof operatorOnlyIssues)[number];

const operatorOnlyIssueSet: ReadonlySet<string> = new Set(operatorOnlyIssues);

/** The issues the LP page reports (`visitor_issues`): every issue that is not operator-only, in order. */
export function visitorIssues(issues: readonly string[]): string[] {
  return issues.filter((issue) => !operatorOnlyIssueSet.has(issue));
}

export interface HealthRouteOptions {
  /** Seconds this process has run; tests pin it. Default process.uptime. */
  uptimeS?: () => number;
  /** The current time in epoch milliseconds; tests pin it. Default Date.now. */
  nowMs?: () => number;
}

type FetcherStatus = {
  name: string;
  last_success: string | null;
  last_error_at: string | null;
  last_error_msg: string | null;
  last_warning_msg: string | null;
};

type SdeStatus = {
  source: string;
  build_number: number | null;
  release_date: string | null;
  imported_at: string;
};

function memoryCaches() {
  const caches = responseCacheStats();
  return {
    entries: caches.reduce((sum, cache) => sum + cache.entries, 0),
    bytes: caches.reduce((sum, cache) => sum + cache.bytes, 0),
    max_bytes: caches.reduce((sum, cache) => sum + cache.max_bytes, 0),
    caches
  };
}

/**
 * Every query here reads a handful of rows: no table is scanned per request (a probe of one row
 * per required table, the kv compute_status and compute-dirty rows, the 6-row fits_trending
 * stamps). 0.4 ms warm and 14 ms cold on a production copy (2026-12-03), against 66 ms warm and
 * 86 ms cold when it counted every required table and scanned calc for MAX(computed_at).
 */
export async function registerHealthRoutes(app: FastifyInstance, db: Db, options: HealthRouteOptions = {}): Promise<void> {
  const uptimeS = options.uptimeS ?? (() => process.uptime());
  const nowMs = options.nowMs ?? (() => Date.now());
  app.get("/api/health", async (_request, reply) => {
    setHealthCacheHeaders(reply);
    const config = loadConfig();
    const fetchers = db.prepare("SELECT * FROM fetcher_status ORDER BY name").all() as FetcherStatus[];
    // The last published recompute. Not MAX(calc.computed_at): a recompute that changes no value
    // writes no calc row, and still counts.
    const compute = readComputeStatus(db);
    const sde = db
      .prepare(
        "SELECT source, build_number, release_date, imported_at FROM source_imports WHERE source='ccp-jsonl-sde'"
      )
      .get() as SdeStatus | undefined;
    const dbSizeMb = fs.existsSync(config.dbPath) ? fs.statSync(config.dbPath).size / 1024 / 1024 : 0;
    const now = nowMs();
    const issues: string[] = [];
    const fetcherByName = new Map(fetchers.map((fetcher) => [fetcher.name, fetcher]));

    for (const fetcher of requiredFetchers) {
      const status = fetcherByName.get(fetcher.name);
      if (!status) {
        issues.push(`missing_fetcher_status:${fetcher.name}`);
        continue;
      }
      if (status.last_error_at) issues.push(`fetcher_failed:${fetcher.name}`);
      // The last successful run kept old rows for some items (empty ESI bodies), or, for
      // esi-history, found ESI's newest day 2 or more days behind (HISTORY_STALL_WARN_DAYS).
      // Reported only while that run is the latest outcome; a later failed run shows as
      // fetcher_failed instead.
      else if (status.last_warning_msg) issues.push(`fetcher_partial:${fetcher.name}`);
      if (!status.last_success) {
        issues.push(`missing_fetcher_success:${fetcher.name}`);
        continue;
      }
      const lastSuccessMs = Date.parse(status.last_success);
      if (!Number.isFinite(lastSuccessMs)) {
        issues.push(`invalid_fetcher_success:${fetcher.name}`);
      } else if (now - lastSuccessMs > fetcher.maxAgeMs) {
        issues.push(`stale_fetcher:${fetcher.name}`);
      }
    }

    for (const table of requiredTables) {
      if (!tableHasRows(db, table)) issues.push(`empty_table:${table}`);
    }

    // The latest recompute failed (lib/compute-status.ts); the previous result is still served.
    if (computeFailed(compute)) issues.push("compute_failed");
    // Compute was marked dirty more than 30 minutes ago and no recompute has succeeded in those 30
    // minutes (computeStaleAfterMs): recomputes stopped happening.
    if (computeStale(compute, readComputeDirty(db)?.since ?? null, now)) issues.push("compute_stale");

    const cloudflarePurge = readLastCloudflarePurge(db);
    if (cloudflarePurge?.status === "error") issues.push("cloudflare_purge_failed");

    // null until the first backup attempt (the hourly catch-up makes one within the hour).
    const backup = readBackupStatus(db);
    if (backup) {
      const lastSuccessMs = backup.last_success_at === null ? null : Date.parse(backup.last_success_at);
      const lastErrorMs = backup.last_error_at === null ? null : Date.parse(backup.last_error_at);
      if (lastErrorMs !== null && (lastSuccessMs === null || lastErrorMs > lastSuccessMs)) {
        issues.push("backup_failed" satisfies OperatorOnlyIssue);
      }
      if (lastSuccessMs !== null && (!Number.isFinite(lastSuccessMs) || now - lastSuccessMs > backupMaxAgeMs)) {
        issues.push("stale_backup" satisfies OperatorOnlyIssue);
      }
      // The backup was written, but old ones could not be deleted: backups/ grows until fixed.
      if (backup.rotation_error !== null) issues.push("backup_rotation_failed" satisfies OperatorOnlyIssue);
    }

    // The latest SDE check (12:03 UTC, the hourly catch-up, or npm run refresh-sde) failed; the
    // imported build stays in use. null until the first attempt (the catch-up makes one within the
    // hour). `sde` below is the import itself, which this does not repeat.
    const sdeRefresh = readSdeRefreshStatus(db);
    if (sdeRefresh?.outcome === "failed") issues.push("sde_refresh_failed" satisfies OperatorOnlyIssue);

    // null until the first refresh finishes. A failed refresh leaves the previous result served.
    const fitsTrending = readFitsTrendingStatus(db);
    if (fitsTrending?.last_error_at) issues.push("fits_trending_failed");
    const fitsStamps = [...readTrendingStamps(db).values()].sort();
    // A refresh that never finishes records no attempt, so fits_trending_failed stays off while
    // /api/fits/trending answers 503 fits_trending_not_ready for every missing window.
    if (fitsStamps.length < trendingWindowKeys.length && uptimeS() > fitsTrendingMissingGraceS) {
      issues.push("fits_trending_missing");
    }

    const dataIssues = visitorIssues(issues);
    return {
      status: issues.length > 0 ? "degraded" : "ok",
      // For the LP page's header chip: data problems only (operatorOnlyIssues are left out).
      visitor_status: dataIssues.length > 0 ? "degraded" : "ok",
      issues,
      visitor_issues: dataIssues,
      fetcher_status: fetchers,
      db_size_mb: Number(dbSizeMb.toFixed(2)),
      last_full_compute: compute?.last_success_at ?? null,
      compute: compute
        ? {
            last_attempt_at: compute.last_attempt_at,
            last_trigger: compute.last_trigger,
            last_success_at: compute.last_success_at,
            last_error_at: compute.last_error_at,
            last_error: withoutDirectories(compute.last_error),
            duration_ms: compute.duration_ms,
            rows: compute.rows,
            rows_written: compute.rows_written,
            max_write_tx_ms: compute.max_write_tx_ms
          }
        : null,
      cloudflare_purge: cloudflarePurge,
      // The file name only: the endpoint is public and the directory is an internal detail.
      backup: backup
        ? {
            last_attempt_at: backup.last_attempt_at,
            last_success_at: backup.last_success_at,
            last_error_at: backup.last_error_at,
            last_error: withoutDirectories(backup.last_error),
            file: backup.path === null ? null : path.basename(backup.path),
            bytes: backup.bytes,
            duration_ms: backup.duration_ms,
            rotation_error: withoutDirectories(backup.rotation_error)
          }
        : null,
      sde: sde ?? null,
      sde_refresh: sdeRefresh ? { ...sdeRefresh, last_error: withoutDirectories(sdeRefresh.last_error) } : null,
      fits_trending: {
        windows_stored: fitsStamps.length,
        windows_expected: trendingWindowKeys.length,
        // The stored result /api/fits/trending serves: its oldest window's computation time.
        oldest_computed_at: fitsStamps[0] ?? null,
        last_attempt_at: fitsTrending?.last_attempt_at ?? null,
        last_trigger: fitsTrending?.last_trigger ?? null,
        last_success_at: fitsTrending?.last_success_at ?? null,
        last_error_at: fitsTrending?.last_error_at ?? null,
        last_error: withoutDirectories(fitsTrending?.last_error ?? null),
        compute_ms: fitsTrending?.compute_ms ?? null,
        store_ms: fitsTrending?.store_ms ?? null
      },
      // In-process response caches of this runtime: entries held and their bytes (body plus
      // brotli copy) against each cache's caps.
      memory_caches: memoryCaches()
    };
  });
}
