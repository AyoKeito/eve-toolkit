import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { countRows, type Db } from "../db.js";
import { loadConfig } from "../config.js";
import { apiReadRateLimit } from "../lib/cors.js";
import { setHealthCacheHeaders } from "../lib/api-cache-headers.js";
import { readLastCloudflarePurge } from "../lib/cloudflare-purge.js";
import { readBackupStatus } from "../jobs/snapshot.js";

/**
 * The daily backup runs at 11:51 UTC and the hourly catch-up reruns a missed or failed one, so
 * the newest successful backup is normally under 25 hours old.
 */
export const backupMaxAgeMs = 26 * 60 * 60 * 1000;

/** Absolute paths in an error message reduced to their file name: /api/health is public. */
function withoutDirectories(message: string | null): string | null {
  return message === null ? null : message.replace(/(?:\/[^\s/:;,'"()]+)+\/([^\s/:;,'"()]+)/g, "$1");
}

const requiredFetchers = [
  { name: "esi-lp", maxAgeMs: 48 * 60 * 60 * 1000 },
  { name: "esi-prices-hot", maxAgeMs: 30 * 60 * 1000 },
  { name: "esi-prices-cold", maxAgeMs: 2 * 60 * 60 * 1000 },
  { name: "esi-history", maxAgeMs: 48 * 60 * 60 * 1000 }
];
const requiredTables = ["corporations", "offers", "prices", "prices_book", "history", "calc"] as const;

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

export async function registerHealthRoutes(app: FastifyInstance, db: Db): Promise<void> {
  app.get("/api/health", apiReadRateLimit, async (_request, reply) => {
    setHealthCacheHeaders(reply);
    const config = loadConfig();
    const fetchers = db.prepare("SELECT * FROM fetcher_status ORDER BY name").all() as FetcherStatus[];
    const lastFullCompute = db.prepare("SELECT MAX(computed_at) AS computed_at FROM calc").get() as { computed_at: string | null };
    const sde = db
      .prepare(
        "SELECT source, build_number, release_date, imported_at FROM source_imports WHERE source='ccp-jsonl-sde'"
      )
      .get() as SdeStatus | undefined;
    const dbSizeMb = fs.existsSync(config.dbPath) ? fs.statSync(config.dbPath).size / 1024 / 1024 : 0;
    const now = Date.now();
    const issues: string[] = [];
    const fetcherByName = new Map(fetchers.map((fetcher) => [fetcher.name, fetcher]));

    for (const fetcher of requiredFetchers) {
      const status = fetcherByName.get(fetcher.name);
      if (!status) {
        issues.push(`missing_fetcher_status:${fetcher.name}`);
        continue;
      }
      if (status.last_error_at) issues.push(`fetcher_failed:${fetcher.name}`);
      // The last successful run kept old rows for some items (empty ESI bodies). Reported only
      // while that run is the latest outcome; a later failed run shows as fetcher_failed instead.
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
      if (countRows(db, table) <= 0) issues.push(`empty_table:${table}`);
    }

    const cloudflarePurge = readLastCloudflarePurge(db);
    if (cloudflarePurge?.status === "error") issues.push("cloudflare_purge_failed");

    // null until the first backup attempt (the hourly catch-up makes one within the hour).
    const backup = readBackupStatus(db);
    if (backup) {
      const lastSuccessMs = backup.last_success_at === null ? null : Date.parse(backup.last_success_at);
      const lastErrorMs = backup.last_error_at === null ? null : Date.parse(backup.last_error_at);
      if (lastErrorMs !== null && (lastSuccessMs === null || lastErrorMs > lastSuccessMs)) issues.push("backup_failed");
      if (lastSuccessMs !== null && (!Number.isFinite(lastSuccessMs) || now - lastSuccessMs > backupMaxAgeMs)) {
        issues.push("stale_backup");
      }
      // The backup was written, but old ones could not be deleted: backups/ grows until fixed.
      if (backup.rotation_error !== null) issues.push("backup_rotation_failed");
    }

    return {
      status: issues.length > 0 ? "degraded" : "ok",
      issues,
      fetcher_status: fetchers,
      db_size_mb: Number(dbSizeMb.toFixed(2)),
      last_full_compute: lastFullCompute.computed_at,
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
      sde: sde ?? null
    };
  });
}
