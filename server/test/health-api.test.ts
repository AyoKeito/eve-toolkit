import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { migrate, recordFetcherFailure, recordFetcherSuccess } from "../src/db.js";
import { fitsTrendingMissingGraceS, operatorOnlyIssues, registerHealthRoutes, visitorIssues } from "../src/api/health.js";
import { markComputeDirty } from "../src/lib/compute-generation.js";
import { computeStaleAfterMs, writeComputeStatus } from "../src/lib/compute-status.js";
import { trendingWindowKeys } from "../src/calc/trending-fits.js";
import { storeTrendingWindows } from "../src/jobs/fits-trending.js";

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

test("health reports an empty factions table until an SDE import fills the faction names", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await registerHealthRoutes(app, db);
  const issues = async (): Promise<string[]> => ((await app.inject("/api/health")).json() as { issues: string[] }).issues;

  // A database the SDE import has not rewritten since factions existed (importer version 2).
  db.prepare("INSERT INTO corporations(corp_id, name, faction_id, has_lp_store) VALUES (1000035, 'Caldari Navy', 500001, 1)").run();
  assert.ok((await issues()).includes("empty_table:factions"));
  assert.ok(!(await issues()).includes("empty_table:corporations"));

  db.prepare("INSERT INTO factions(faction_id, name) VALUES (500001, 'Caldari State')").run();
  assert.ok(!(await issues()).includes("empty_table:factions"));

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

test("health reports a failed SDE check as sde_refresh_failed until the next check succeeds", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await registerHealthRoutes(app, db);
  type SdePayload = {
    issues: string[];
    sde_refresh: { outcome: string; error_stage: string | null; last_error: string | null; latest_build: number | null } | null;
  };
  const health = async (): Promise<SdePayload> => (await app.inject("/api/health")).json() as SdePayload;
  const success = {
    last_attempt_at: "2026-12-03T12:03:00.012Z",
    finished_at: "2026-12-03T12:03:00.412Z",
    outcome: "current",
    last_success_at: "2026-12-03T12:03:00.412Z",
    last_error_at: null,
    last_error: null,
    error_stage: null,
    latest_build: 3772124,
    imported_build: 3772124,
    duration_ms: 400
  };
  const setStatus = (status: Record<string, unknown>): void => {
    db.prepare("INSERT INTO kv(key, value) VALUES('sde_refresh_status', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
      JSON.stringify(status)
    );
  };

  // Before the first attempt (the first hourly catch-up after a deploy makes one).
  const none = await health();
  assert.equal(none.sde_refresh, null);
  assert.ok(!none.issues.includes("sde_refresh_failed"));

  setStatus({
    ...success,
    last_attempt_at: "2026-12-04T12:03:00.010Z",
    finished_at: "2026-12-04T12:03:02.950Z",
    outcome: "failed",
    last_error_at: "2026-12-04T12:03:02.950Z",
    last_error: "SDE archive /app/data/sde/eve-online-static-data-3790001-jsonl.zip: factions.jsonl has no rows",
    error_stage: "import",
    latest_build: 3790001
  });
  const failed = await health();
  assert.ok(failed.issues.includes("sde_refresh_failed"));
  assert.equal(failed.sde_refresh?.error_stage, "import");
  assert.equal(failed.sde_refresh?.latest_build, 3790001);
  assert.equal(failed.sde_refresh?.last_error, "SDE archive eve-online-static-data-3790001-jsonl.zip: factions.jsonl has no rows");

  // A download failure names CCP's public URL: shown whole.
  const downloadFailure = {
    ...success,
    last_attempt_at: "2026-12-04T13:25:00.010Z",
    finished_at: "2026-12-04T13:25:31.200Z",
    outcome: "failed",
    last_error_at: "2026-12-04T13:25:31.200Z",
    last_error:
      "Failed to download SDE JSONL archive from https://developers.eveonline.com/static-data/eve-online-static-data-latest-jsonl.zip: terminated",
    error_stage: "download",
    latest_build: 3790001
  };
  setStatus(downloadFailure);
  assert.equal(
    (await health()).sde_refresh?.last_error,
    "Failed to download SDE JSONL archive from https://developers.eveonline.com/static-data/eve-online-static-data-latest-jsonl.zip: terminated"
  );

  // SDE_JSONL_URL pointed at a mirror with credentials: the public endpoint shows neither the
  // userinfo nor the query string, and keeps the text after the URL.
  setStatus({
    ...downloadFailure,
    last_error:
      "Failed to download SDE JSONL archive from https://reader:s3cret@mirror.example/sde/latest-jsonl.zip?token=abc123#part: HTTP 503 Service Unavailable"
  });
  assert.equal(
    (await health()).sde_refresh?.last_error,
    "Failed to download SDE JSONL archive from https://mirror.example/sde/latest-jsonl.zip: HTTP 503 Service Unavailable"
  );

  // A temporary file that cannot be written is a local fault (stage import): its path loses its
  // directories.
  setStatus({
    ...downloadFailure,
    last_error: "EACCES: permission denied, open '/app/data/sde/.sde-jsonl-1764854700010-9f3a1c2b7d8e.zip'",
    error_stage: "import"
  });
  assert.equal((await health()).sde_refresh?.last_error, "EACCES: permission denied, open '.sde-jsonl-1764854700010-9f3a1c2b7d8e.zip'");

  setStatus({ ...success, last_attempt_at: "2026-12-05T12:03:00.010Z", finished_at: "2026-12-05T12:03:03.000Z", outcome: "imported" });
  const cleared = await health();
  assert.ok(!cleared.issues.includes("sde_refresh_failed"));
  assert.equal(cleared.sde_refresh?.outcome, "imported");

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

test("health flags missing trending fits windows once the process has run past the grace period", async () => {
  const db = new Database(":memory:");
  migrate(db);
  let uptimeS = 0;
  const app = Fastify();
  await registerHealthRoutes(app, db, { uptimeS: () => uptimeS });
  type FitsPayload = { issues: string[]; fits_trending: { windows_stored: number; windows_expected: number } };
  const health = async (): Promise<FitsPayload> => (await app.inject("/api/health")).json() as FitsPayload;

  // No window stored and no refresh attempt recorded: a startup refresh that never finished.
  // Inside the grace period the refresh may still be running.
  uptimeS = fitsTrendingMissingGraceS - 1;
  const starting = await health();
  assert.equal(starting.fits_trending.windows_stored, 0);
  assert.ok(!starting.issues.includes("fits_trending_missing"));
  assert.ok(!starting.issues.includes("fits_trending_failed"));

  // Before: still no issue here, while /api/fits/trending answered 503 fits_trending_not_ready.
  uptimeS = fitsTrendingMissingGraceS + 1;
  assert.ok((await health()).issues.includes("fits_trending_missing"));

  // One window short is still missing.
  const windows = trendingWindowKeys.map((key) => ({ key, body: "{\"fits\":[]}" }));
  storeTrendingWindows(db, windows, "2026-12-03T12:40:00.000Z");
  db.prepare("DELETE FROM fits_trending WHERE window_key = 'all'").run();
  assert.ok((await health()).issues.includes("fits_trending_missing"));

  storeTrendingWindows(db, windows, "2026-12-03T12:40:00.000Z");
  const stored = await health();
  assert.equal(stored.fits_trending.windows_stored, stored.fits_trending.windows_expected);
  assert.ok(!stored.issues.includes("fits_trending_missing"));

  await app.close();
  db.close();
});

test("health flags compute_stale when compute has waited longer than computeStaleAfterMs for a recompute and none succeeded in that time", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const nowMs = Date.parse("2026-12-04T12:00:00.000Z");
  const app = Fastify();
  await registerHealthRoutes(app, db, { nowMs: () => nowMs });
  const stale = async (): Promise<boolean> => ((await app.inject("/api/health")).json() as { issues: string[] }).issues.includes("compute_stale");
  const minutes = 60 * 1000;
  const ago = (ms: number): Date => new Date(nowMs - ms);
  const lastSuccess = (msAgo: number): void =>
    writeComputeStatus(db, {
      last_attempt_at: ago(msAgo).toISOString(),
      last_trigger: "esi-prices-hot",
      last_success_at: ago(msAgo).toISOString(),
      last_error_at: null,
      last_error: null,
      duration_ms: 7000,
      rows: 31_023,
      rows_written: 20_762,
      max_write_tx_ms: 81
    });
  const dirtySince = (msAgo: number | null): void => {
    db.prepare("DELETE FROM kv WHERE key IN ('compute_dirty_seq', 'compute_dirty_since', 'compute_dirty_reason')").run();
    if (msAgo !== null) markComputeDirty(db, "esi-prices-hot", ago(msAgo));
  };

  // Marked longer ago than the threshold, never computed: stale.
  dirtySince(computeStaleAfterMs + 1);
  assert.equal(await stale(), true);

  // The last success is two hours old, but nothing changed since: nothing to compute.
  lastSuccess(120 * minutes);
  dirtySince(null);
  assert.equal(await stale(), false);

  // Marked two hours ago and no success for two hours: stale; exactly at the threshold not yet.
  dirtySince(120 * minutes);
  assert.equal(await stale(), true);
  dirtySince(computeStaleAfterMs);
  lastSuccess(computeStaleAfterMs);
  assert.equal(await stale(), false);
  dirtySince(computeStaleAfterMs + 1);
  lastSuccess(computeStaleAfterMs + 1);
  assert.equal(await stale(), true);

  // Fresh: an old mark (newer marks arrived while runs computed keep its time) with a success
  // 3 minutes ago, or a mark made 3 minutes ago after a quiet two hours.
  dirtySince(120 * minutes);
  lastSuccess(3 * minutes);
  assert.equal(await stale(), false);
  dirtySince(3 * minutes);
  lastSuccess(120 * minutes);
  assert.equal(await stale(), false);

  await app.close();
  db.close();
});

/**
 * Tables /api/health may read whole: one row per fetcher name, one per stored trending window.
 * Everything else (calc, prices, history, killmails, ...) grows with the data.
 */
const boundedTables = new Set(["fetcher_status", "fits_trending"]);

test("health scans no table that grows with the data: every statement finds its rows through an index or stops at one row", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const app = Fastify();
  await registerHealthRoutes(app, db);
  const prepared: string[] = [];
  const original = db.prepare;
  db.prepare = ((sql: string) => {
    prepared.push(sql);
    return original.call(db, sql);
  }) as typeof db.prepare;

  try {
    assert.equal((await app.inject("/api/health")).statusCode, 200);
  } finally {
    db.prepare = original;
  }

  assert.ok(prepared.some((sql) => /\bcalc\b/.test(sql)), "health reads calc (the empty-table probe)");
  for (const sql of prepared) {
    // COUNT(*) reads every row (66 ms warm on a production copy when health counted six tables).
    assert.doesNotMatch(sql, /\bCOUNT\s*\(/i, sql);
    const parameters = sql.match(/\?/g)?.length ?? 0;
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: parameters }, () => null)) as Array<{
      detail: string;
    }>).map((row) => row.detail);
    for (const detail of plan) {
      const scanned = /^SCAN (\w+)/.exec(detail)?.[1];
      if (scanned === undefined || boundedTables.has(scanned)) continue;
      // A probe for any row at all (tableHasRows) reads at most one.
      assert.match(sql, /\bLIMIT 1$/, `${sql}: ${detail}`);
      assert.doesNotMatch(sql, /\b(?:MAX|MIN|SUM|AVG|GROUP BY|ORDER BY)\b/i, `${sql}: ${detail}`);
    }
  }
  // The last compute time is one kv row (compute_status), not MAX(computed_at) over calc.
  assert.deepEqual(
    prepared.filter((sql) => /\bcalc\b/.test(sql) && /computed_at/.test(sql)),
    [],
    "health reads no calc.computed_at"
  );

  await app.close();
  db.close();
});

test("health: the methodology page explains the backup_rotation_failed issue", () => {
  const about = fs.readFileSync("web/lp/about.html", "utf8");
  assert.match(about, /<code>backup_rotation_failed<\/code> means the backup was written but old backups could not be deleted/);
});

test("the operator-only issues are exactly the backup and SDE check issues; any other issue, a new one included, is a data problem", () => {
  assert.deepEqual(operatorOnlyIssues, ["backup_failed", "stale_backup", "backup_rotation_failed", "sde_refresh_failed"]);
  assert.deepEqual(
    visitorIssues(["fetcher_failed:esi-prices-hot", "backup_failed", "issue_added_later", "stale_backup", "backup_rotation_failed", "sde_refresh_failed"]),
    ["fetcher_failed:esi-prices-hot", "issue_added_later"]
  );
});

/**
 * A database /api/health reports nothing for: the four required fetchers ran just now and every
 * required table has a row (shapes of the production copy, 2026-12-04).
 */
function healthyDb(): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  for (const name of ["esi-history", "esi-lp", "esi-prices-cold", "esi-prices-hot"]) recordFetcherSuccess(db, name);
  db.prepare("INSERT INTO factions(faction_id, name) VALUES (500001, 'Caldari State')").run();
  db.prepare("INSERT INTO corporations(corp_id, name, faction_id, has_lp_store) VALUES (1000035, 'Caldari Navy', 500001, 1)").run();
  db.prepare(
    "INSERT INTO offers(offer_id, esi_offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (1000035003709, 3709, 1000035, 21000, 8400000, '2026-12-04T12:09:00.000Z', '{}')"
  ).run();
  db.prepare("INSERT INTO types(type_id, name, packaged_volume) VALUES (16051, 'Republic Fleet 220mm Autocannon', 10)").run();
  db.prepare(
    "INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, sell_top_qty_share, sell_min_at_jita_44) VALUES (16051, NULL, 55300000, 0, 11, NULL, 0)"
  ).run();
  db.prepare(
    "INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44) VALUES (16051, 'buy', 0, 7470979799, 55300000, 1, 60003760, 30000142, 1)"
  ).run();
  db.prepare(
    "INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at) VALUES (16051, 3.82142857142857, 96500000, 118800000, 12, '2026-12-04T11:20:00.013Z')"
  ).run();
  db.prepare("INSERT INTO calc(offer_id, corp_id, offer_name, computed_at) VALUES (1000035003709, 1000035, 'Republic Fleet 220mm Autocannon', '2026-12-04T12:30:00.000Z')").run();
  return db;
}

test("visitor_status counts data problems only: each backup or SDE check issue alone leaves it ok while status is degraded", async () => {
  const db = healthyDb();
  const app = Fastify();
  // Inside the trending-fits grace period, so a missing window is not reported.
  await registerHealthRoutes(app, db, { uptimeS: () => 0 });
  type Payload = { status: string; issues: string[]; visitor_status: string; visitor_issues: string[] };
  const health = async (): Promise<Pick<Payload, keyof Payload>> => {
    const { status, issues, visitor_status, visitor_issues } = (await app.inject("/api/health")).json() as Payload;
    return { status, issues, visitor_status, visitor_issues };
  };
  const setKv = (key: string, value: Record<string, unknown>): void => {
    db.prepare("INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
  };
  const reset = (): void => {
    db.prepare("DELETE FROM kv WHERE key IN ('backup_status', 'sde_refresh_status', 'cloudflare_purge_last')").run();
  };
  const hoursAgo = (hours: number): string => new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
  const goodBackup = {
    last_attempt_at: hoursAgo(3),
    last_success_at: hoursAgo(3),
    last_error_at: null,
    last_error: null,
    path: "/app/backups/lp-2026-12-04.db",
    bytes: 698_351_616,
    duration_ms: 2650,
    rotation_error: null
  };
  const failedSdeCheck = {
    last_attempt_at: hoursAgo(1),
    finished_at: hoursAgo(1),
    outcome: "failed",
    last_success_at: hoursAgo(25),
    last_error_at: hoursAgo(1),
    last_error: "Failed to download SDE JSONL archive from https://developers.eveonline.com/static-data/eve-online-static-data-latest-jsonl.zip: terminated",
    error_stage: "download",
    latest_build: 3772124,
    imported_build: 3772124,
    duration_ms: 31_200
  };
  const failedPurge = { status: "error", status_code: 400, error: "Invalid API Token", reason: null, at: hoursAgo(1) };

  assert.deepEqual(await health(), { status: "ok", issues: [], visitor_status: "ok", visitor_issues: [] });

  const operatorOnly: Array<[string, () => void]> = [
    ["backup_failed", () => setKv("backup_status", { ...goodBackup, last_attempt_at: hoursAgo(1), last_error_at: hoursAgo(1), last_error: "database or disk is full" })],
    ["stale_backup", () => setKv("backup_status", { ...goodBackup, last_attempt_at: hoursAgo(30), last_success_at: hoursAgo(30) })],
    ["backup_rotation_failed", () => setKv("backup_status", { ...goodBackup, rotation_error: "EACCES: permission denied" })],
    ["sde_refresh_failed", () => setKv("sde_refresh_status", failedSdeCheck)]
  ];
  for (const [issue, raise] of operatorOnly) {
    reset();
    raise();
    // Before: no visitor_status; the page read status and showed Needs attention.
    assert.deepEqual(await health(), { status: "degraded", issues: [issue], visitor_status: "ok", visitor_issues: [] }, issue);
  }

  // A data problem alone.
  reset();
  setKv("cloudflare_purge_last", failedPurge);
  assert.deepEqual(await health(), {
    status: "degraded",
    issues: ["cloudflare_purge_failed"],
    visitor_status: "degraded",
    visitor_issues: ["cloudflare_purge_failed"]
  });

  // Both: the data problem decides, and only it is listed for the page.
  setKv("backup_status", { ...goodBackup, last_attempt_at: hoursAgo(1), last_error_at: hoursAgo(1), last_error: "database or disk is full" });
  setKv("sde_refresh_status", failedSdeCheck);
  recordFetcherFailure(db, "esi-prices-hot", new Error("ESI 504 Gateway Timeout"));
  assert.deepEqual(await health(), {
    status: "degraded",
    issues: ["fetcher_failed:esi-prices-hot", "cloudflare_purge_failed", "backup_failed", "sde_refresh_failed"],
    visitor_status: "degraded",
    visitor_issues: ["fetcher_failed:esi-prices-hot", "cloudflare_purge_failed"]
  });

  await app.close();
  db.close();
});
