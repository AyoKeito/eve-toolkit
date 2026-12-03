import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { migrate, recordFetcherFailure, recordFetcherSuccess } from "../src/db.js";
import { registerHealthRoutes } from "../src/api/health.js";

test("health reports degraded before required data and fetchers are ready", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await registerHealthRoutes(app, db);

  const response = await app.inject("/api/health");
  const payload = response.json() as {
    status: string;
    issues?: string[];
  };

  assert.equal(response.statusCode, 200);
  assert.equal(payload.status, "degraded");
  assert.ok(payload.issues?.includes("missing_fetcher_status:esi-lp"));
  assert.ok(payload.issues?.includes("empty_table:calc"));

  await app.close();
  db.close();
});

test("health surfaces the last Cloudflare purge result and flags failures", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await registerHealthRoutes(app, db);

  const before = await app.inject("/api/health");
  assert.equal(before.json().cloudflare_purge, null);

  db.prepare("INSERT INTO kv(key, value) VALUES('cloudflare_purge_last', ?)").run(
    JSON.stringify({
      status: "error",
      status_code: 400,
      error: "Invalid API Token",
      reason: null,
      at: "2026-06-07T12:00:00.000Z"
    })
  );

  const response = await app.inject("/api/health");
  const payload = response.json() as {
    issues?: string[];
    cloudflare_purge?: { status: string; status_code: number | null; error: string | null };
  };

  assert.equal(response.statusCode, 200);
  assert.ok(payload.issues?.includes("cloudflare_purge_failed"));
  assert.equal(payload.cloudflare_purge?.status, "error");
  assert.equal(payload.cloudflare_purge?.status_code, 400);
  assert.equal(payload.cloudflare_purge?.error, "Invalid API Token");

  await app.close();
  db.close();
});

test("health exposes imported SDE metadata when available", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare(`
    INSERT INTO source_imports(source, build_number, release_date, archive_url, imported_at, metadata_json)
    VALUES ('ccp-jsonl-sde', 3346029, '2026-05-13T11:51:25Z', 'file://fixture.zip', '2026-05-13T12:00:00Z', '{}')
  `).run();
  const app = Fastify();
  await registerHealthRoutes(app, db);

  const response = await app.inject("/api/health");
  const payload = response.json() as {
    sde?: {
      source: string;
      build_number: number;
      release_date: string;
      imported_at: string;
    };
  };

  assert.equal(response.statusCode, 200);
  assert.deepEqual(payload.sde, {
    source: "ccp-jsonl-sde",
    build_number: 3346029,
    release_date: "2026-05-13T11:51:25Z",
    imported_at: "2026-05-13T12:00:00Z"
  });

  await app.close();
  db.close();
});

test("health flags a fetcher whose latest successful run skipped items", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await registerHealthRoutes(app, db);
  const warning = "1 of 500 market order types got an empty ESI body and kept their previous rows (ids 34)";
  recordFetcherSuccess(db, "esi-prices-hot", warning);
  recordFetcherSuccess(db, "esi-prices-cold");

  const partial = (await app.inject("/api/health")).json() as {
    issues: string[];
    fetcher_status: Array<{ name: string; last_warning_msg: string | null }>;
  };
  assert.ok(partial.issues.includes("fetcher_partial:esi-prices-hot"));
  assert.ok(!partial.issues.includes("fetcher_partial:esi-prices-cold"));
  assert.equal(partial.fetcher_status.find((row) => row.name === "esi-prices-hot")?.last_warning_msg, warning);

  // A later failed run is the latest outcome: report it as failed, not partial.
  recordFetcherFailure(db, "esi-prices-hot", new Error("ESI 504 Gateway Timeout"));
  const failed = (await app.inject("/api/health")).json() as { issues: string[] };
  assert.ok(failed.issues.includes("fetcher_failed:esi-prices-hot"));
  assert.ok(!failed.issues.includes("fetcher_partial:esi-prices-hot"));

  await app.close();
  db.close();
});

test("health reports the daily backup and flags a failed or stale one", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await registerHealthRoutes(app, db);
  type BackupPayload = {
    issues: string[];
    backup: {
      last_success_at: string | null;
      last_error: string | null;
      file: string | null;
      bytes: number | null;
      rotation_error: string | null;
    } | null;
  };
  const health = async (): Promise<BackupPayload> => (await app.inject("/api/health")).json() as BackupPayload;
  const setStatus = (status: Record<string, unknown>): void => {
    db.prepare("INSERT INTO kv(key, value) VALUES('backup_status', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
      JSON.stringify(status)
    );
  };
  const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();

  // Before the first attempt: nothing to report yet.
  const none = await health();
  assert.equal(none.backup, null);
  assert.ok(!none.issues.some((issue) => issue.includes("backup")));

  const good = {
    last_attempt_at: hoursAgo(3),
    last_success_at: hoursAgo(3),
    last_error_at: null,
    last_error: null,
    path: "/app/backups/lp-2026-12-03.db",
    bytes: 698_351_616,
    duration_ms: 2650,
    rotation_error: null
  };
  setStatus(good);
  const ok = await health();
  assert.ok(!ok.issues.some((issue) => issue.includes("backup")));
  assert.equal(ok.backup?.file, "lp-2026-12-03.db", "the public payload names the file, not the server path");
  assert.equal(ok.backup?.bytes, 698_351_616);
  assert.ok(!JSON.stringify(ok.backup).includes("/app/backups"));

  setStatus({
    ...good,
    last_attempt_at: hoursAgo(1),
    last_error_at: hoursAgo(1),
    last_error: "backup of /app/data/lp.db failed: database or disk is full (SQLITE_FULL)"
  });
  const failed = await health();
  assert.ok(failed.issues.includes("backup_failed"));
  assert.ok(!failed.issues.includes("stale_backup"));
  assert.equal(failed.backup?.last_error, "backup of lp.db failed: database or disk is full (SQLITE_FULL)");

  setStatus({ ...good, last_attempt_at: hoursAgo(30), last_success_at: hoursAgo(30) });
  const stale = await health();
  assert.ok(stale.issues.includes("stale_backup"));
  assert.ok(!stale.issues.includes("backup_failed"));

  // Written and checked, but old backups could not be deleted: its own issue, not a failed backup.
  setStatus({ ...good, rotation_error: "EACCES: permission denied, unlink '/app/backups/lp-2026-11-03.db'" });
  const rotation = await health();
  assert.ok(rotation.issues.includes("backup_rotation_failed"));
  assert.ok(!rotation.issues.includes("backup_failed") && !rotation.issues.includes("stale_backup"));
  assert.equal(rotation.backup?.rotation_error, "EACCES: permission denied, unlink 'lp-2026-11-03.db'");
  assert.equal(ok.backup?.rotation_error, null);

  await app.close();
  db.close();
});

test("health: the methodology page explains the backup_rotation_failed issue", () => {
  const about = fs.readFileSync("web/lp/about.html", "utf8");
  assert.match(about, /<code>backup_rotation_failed<\/code> means the backup was written but old backups could not be deleted/);
});
