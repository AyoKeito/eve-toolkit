import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { migrate } from "../src/db.js";
import { registerFitRoutes } from "../src/api/fits.js";
import { registerHealthRoutes } from "../src/api/health.js";
import { computeTrendingWindows, trendingWindowKeys, type TrendingWindowResult } from "../src/calc/trending-fits.js";
import {
  FitsTrendingRefresher,
  missingTrendingWindows,
  readFitsTrendingStatus,
  readTrendingStamps,
  readTrendingWindow,
  storeTrendingWindows,
  type FitsTrendingLogger
} from "../src/jobs/fits-trending.js";
import type { FitsTrendingWorkerResult, FitsTrendingWorkerRun } from "../src/jobs/fits-trending-worker.js";

// Shaped like production rows: a Corax (Destroyer) and a Tristan (Frigate) lost in Black Rise
// with Tech II modules, Jita sell prices, and zKillboard killmails a day apart.
const NOW = Date.now();
const iso = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString().replace(/\.\d{3}Z$/, "Z");

function seed(db: Database.Database): void {
  migrate(db);
  const type = db.prepare(
    "INSERT INTO types(type_id, name, group_id, group_name, category_id, volume, packaged_volume) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  type.run(32876, "Corax", 420, "Destroyer", 6, 52_000, 52_000);
  type.run(593, "Tristan", 25, "Frigate", 6, 27_289, 27_289);
  type.run(2873, "Light Missile Launcher II", 507, "Missile Launcher Light", 7, 5, 5);
  type.run(2048, "Damage Control II", 60, "Damage Control", 7, 5, 5);
  type.run(5973, "5MN Y-T8 Compact Microwarpdrive", 46, "Propulsion Module", 7, 10, 10);
  const price = db.prepare("INSERT INTO prices(type_id, sell_min, updated_at) VALUES (?, ?, ?)");
  for (const [typeId, sell] of [[32876, 1_389_000], [593, 389_900], [2873, 466_300], [2048, 698_000], [5973, 1_150_000]] as const) {
    price.run(typeId, sell, iso(1));
  }
  db.prepare("INSERT INTO regions(region_id, name) VALUES (10000069, 'Black Rise')").run();
  db.prepare(
    "INSERT INTO systems(system_id, name, security_status, risk_tier, region_id, constellation_id) VALUES (30045324, 'Onnamon', 0.3, 'LOWSEC', 10000069, 20000777)"
  ).run();
  const fit = db.prepare(
    "INSERT INTO fits(fit_hash, ship_type_id, module_list_json, module_count, loss_count, first_seen, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)"
  );
  fit.run(
    "ca664da195bba70336afde61aea7ca69fdd297d6",
    32876,
    JSON.stringify([{ type_id: 2873, qty: 7 }, { type_id: 2048, qty: 1 }, { type_id: 5973, qty: 1 }]),
    9,
    6,
    iso(200),
    iso(2)
  );
  fit.run("5f0c3b2e1d9a8f7e6d5c4b3a291807f6e5d4c3b2", 593, JSON.stringify([{ type_id: 2048, qty: 1 }, { type_id: 5973, qty: 2 }]), 3, 3, iso(100), iso(30));
  const killmail = db.prepare(`
    INSERT INTO killmails(killmail_id, killmail_time, solar_system_id, region_id, victim_ship_type_id, victim_character_id,
      victim_corporation_id, attacker_count, fit_hash, ingested_at)
    VALUES (?, ?, 30045324, 10000069, ?, ?, ?, 4, ?, ?)
  `);
  let id = 135741030;
  for (const hoursAgo of [2, 20, 50, 120, 190, 200]) {
    killmail.run(id++, iso(hoursAgo), 32876, 2113000000 + id, 98000001 + (id % 3), "ca664da195bba70336afde61aea7ca69fdd297d6", iso(1));
  }
  for (const hoursAgo of [30, 60, 100]) {
    killmail.run(id++, iso(hoursAgo), 593, 2114000000 + id, 98000010, "5f0c3b2e1d9a8f7e6d5c4b3a291807f6e5d4c3b2", iso(1));
  }
}

function memoryDb(): Database.Database {
  const db = new Database(":memory:");
  seed(db);
  return db;
}

interface LogLine {
  level: "info" | "error";
  details: Record<string, unknown>;
  message: string;
}

function recordingLogger(lines: LogLine[]): FitsTrendingLogger {
  return {
    info: (details, message) => lines.push({ level: "info", details, message }),
    error: (details, message) => lines.push({ level: "error", details, message })
  };
}

/** A computation the test settles by hand. */
interface ManualRun extends FitsTrendingWorkerRun {
  succeed(windows: TrendingWindowResult[]): void;
  fail(error: Error): void;
  terminated: boolean;
}

function manualStarter(runs: ManualRun[]): (dbPath: string) => FitsTrendingWorkerRun {
  return () => {
    let resolve!: (result: FitsTrendingWorkerResult) => void;
    let reject!: (error: Error) => void;
    const result = new Promise<FitsTrendingWorkerResult>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const run: ManualRun = {
      result,
      terminated: false,
      succeed: (windows) => resolve({ windows, compute_ms: 4219 }),
      fail: (error) => reject(error),
      async terminate() {
        run.terminated = true;
        reject(new Error("trending fits worker exited with code 1 before reporting a result"));
      }
    };
    runs.push(run);
    return run;
  };
}

/** Let pending promise callbacks run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("the refresh computes every window on a worker thread with its own read-only connection", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-fits-trending-"));
  const dbPath = path.join(dir, "lp.db");
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  seed(db);
  const lines: LogLine[] = [];
  try {
    const refresher = new FitsTrendingRefresher({ db, dbPath, logger: recordingLogger(lines), now: () => "2026-12-03T12:40:00.000Z" });
    assert.deepEqual(missingTrendingWindows(db), trendingWindowKeys);
    await refresher.refreshIfMissing();

    assert.deepEqual(missingTrendingWindows(db), []);
    const expected = computeTrendingWindows(db);
    for (const window of expected) {
      assert.equal(readTrendingWindow(db, window.key)?.body, window.body, `window ${window.key} matches the main-thread computation`);
    }
    const all = JSON.parse(readTrendingWindow(db, "all")!.body) as { fits: Array<{ ship_name: string; losses: number }> };
    assert.deepEqual(all.fits.map((fit) => [fit.ship_name, fit.losses]), [["Corax", 6], ["Tristan", 3]]);
    const status = readFitsTrendingStatus(db);
    assert.equal(status?.last_trigger, "startup");
    assert.equal(status?.last_error, null);
    assert.equal(typeof status?.compute_ms, "number");
    assert.equal(typeof status?.store_ms, "number");
    assert.deepEqual(lines.map((line) => [line.level, line.message]), [
      ["info", "trending fits windows missing; computing them"],
      ["info", "trending fits stored"]
    ]);

    // Nothing missing: no second computation.
    await refresher.refreshIfMissing();
    assert.equal(lines.length, 2);
    await refresher.close();
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refresh requests while one runs are coalesced into one more computation", async () => {
  const db = memoryDb();
  const runs: ManualRun[] = [];
  const refresher = new FitsTrendingRefresher({ db, dbPath: ":memory:", logger: recordingLogger([]), start: manualStarter(runs) });

  const first = refresher.refresh("killmails");
  await settle();
  assert.equal(runs.length, 1);
  const second = refresher.refresh("esi-contracts");
  const third = refresher.refresh("esi-prices-cold");
  assert.equal(second, third, "later requests join the queued refresh");
  await settle();
  assert.equal(runs.length, 1, "nothing starts while a computation runs");

  runs[0]!.succeed(computeTrendingWindows(db));
  await first;
  await settle();
  assert.equal(runs.length, 2, "the queued refresh starts after the first, so it reads the newer data");
  runs[1]!.succeed(computeTrendingWindows(db));
  await third;
  assert.equal(runs.length, 2);
  assert.equal(readFitsTrendingStatus(db)?.last_trigger, "esi-contracts");
  db.close();
});

test("a failed refresh is logged, reported by /api/health, and the previous result stays served", async () => {
  const db = memoryDb();
  const lines: LogLine[] = [];
  const runs: ManualRun[] = [];
  let clock = "2026-12-03T12:40:00.000Z";
  const refresher = new FitsTrendingRefresher({
    db,
    dbPath: ":memory:",
    logger: recordingLogger(lines),
    start: manualStarter(runs),
    now: () => clock
  });
  const app = Fastify();
  await registerFitRoutes(app, db);
  await registerHealthRoutes(app, db);

  const good = refresher.refresh("killmails");
  await settle();
  runs[0]!.succeed(computeTrendingWindows(db));
  await good;
  const before = await app.inject("/api/fits/trending");
  assert.equal(before.json().computed_at, "2026-12-03T12:40:00.000Z");

  clock = "2026-12-04T12:40:00.000Z";
  const bad = refresher.refresh("killmail-retention");
  await settle();
  runs[1]!.fail(new Error("database disk image is malformed"));
  await bad;

  const failure = lines.find((line) => line.level === "error");
  assert.ok(failure, "the failure is logged");
  assert.ok(failure.details.err instanceof Error, "logged as { err: error }");
  assert.equal(failure.details.trigger, "killmail-retention");

  const after = await app.inject("/api/fits/trending");
  assert.equal(after.statusCode, 200);
  assert.equal(after.body, before.body, "the last good result, with its computed_at, not an empty list");

  const health = (await app.inject("/api/health")).json() as {
    issues: string[];
    fits_trending: Record<string, unknown>;
  };
  assert.ok(health.issues.includes("fits_trending_failed"));
  assert.deepEqual(health.fits_trending, {
    windows_stored: 6,
    windows_expected: 6,
    oldest_computed_at: "2026-12-03T12:40:00.000Z",
    last_attempt_at: "2026-12-04T12:40:00.000Z",
    last_trigger: "killmail-retention",
    last_success_at: "2026-12-03T12:40:00.000Z",
    last_error_at: "2026-12-04T12:40:00.000Z",
    last_error: "database disk image is malformed",
    compute_ms: 4219,
    store_ms: readFitsTrendingStatus(db)?.store_ms
  });

  // The next success clears the issue.
  const recovered = refresher.refresh("killmails");
  await settle();
  runs[2]!.succeed(computeTrendingWindows(db));
  await recovered;
  assert.ok(!((await app.inject("/api/health")).json() as { issues: string[] }).issues.includes("fits_trending_failed"));

  await app.close();
  db.close();
});

test("a result whose success record cannot be written is not stored, and the failure is recorded", async () => {
  const db = memoryDb();
  const lines: LogLine[] = [];
  const runs: ManualRun[] = [];
  let clock = "2026-12-03T12:40:00.000Z";
  const refresher = new FitsTrendingRefresher({
    db,
    dbPath: ":memory:",
    logger: recordingLogger(lines),
    start: manualStarter(runs),
    now: () => clock
  });

  const good = refresher.refresh("killmails");
  await settle();
  runs[0]!.succeed(computeTrendingWindows(db));
  await good;
  const previous = trendingWindowKeys.map((key) => readTrendingWindow(db, key));
  assert.ok(previous.every((window) => window?.computed_at === "2026-12-03T12:40:00.000Z"));

  // Refuse only the success record (last_error null); the failure record still goes through.
  for (const event of ["INSERT", "UPDATE"]) {
    db.exec(`
      CREATE TRIGGER refuse_fits_trending_success_${event.toLowerCase()} BEFORE ${event} ON kv
      WHEN NEW.key = 'fits_trending_status' AND json_extract(NEW.value, '$.last_error') IS NULL
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END
    `);
  }
  clock = "2026-12-04T12:40:00.000Z";
  const newer = refresher.refresh("esi-contracts");
  await settle();
  runs[1]!.succeed(computeTrendingWindows(db).map((window) => ({ ...window, body: "{\"fits\":[]}" })));
  await newer;

  // Before: the new windows were committed on their own and the status said the previous result
  // stayed served.
  assert.deepEqual(
    trendingWindowKeys.map((key) => readTrendingWindow(db, key)),
    previous,
    "the previous result, with its computed_at, stays stored"
  );
  const status = readFitsTrendingStatus(db);
  assert.equal(status?.last_attempt_at, "2026-12-04T12:40:00.000Z");
  assert.equal(status?.last_trigger, "esi-contracts");
  assert.equal(status?.last_success_at, "2026-12-03T12:40:00.000Z");
  assert.equal(status?.last_error_at, "2026-12-04T12:40:00.000Z");
  assert.match(status?.last_error ?? "", /database or disk is full/);
  const failure = lines.find((line) => line.level === "error");
  assert.ok(failure?.details.err instanceof Error, "logged as { err: error }");
  assert.equal(failure.message, "trending fits refresh failed; the previous result stays served");
  assert.equal(lines.filter((line) => line.level === "error").length, 1, "the failure record itself was written");

  db.close();
});

test("a stored result of another payload version counts as missing and is recomputed at startup", async () => {
  const db = memoryDb();
  storeTrendingWindows(db, computeTrendingWindows(db), "2026-12-03T12:40:00.000Z");
  assert.deepEqual(missingTrendingWindows(db), []);
  db.prepare("UPDATE fits_trending SET payload_version = 0 WHERE window_key IN ('7', 'all')").run();
  assert.deepEqual(missingTrendingWindows(db), ["7", "all"]);
  assert.deepEqual([...readTrendingStamps(db).keys()].sort(), ["1", "14", "3", "30"]);

  const runs: ManualRun[] = [];
  const refresher = new FitsTrendingRefresher({ db, dbPath: ":memory:", logger: recordingLogger([]), start: manualStarter(runs) });
  const startup = refresher.refreshIfMissing();
  await settle();
  assert.equal(runs.length, 1);
  runs[0]!.succeed(computeTrendingWindows(db));
  await startup;
  assert.deepEqual(missingTrendingWindows(db), []);
  db.close();
});

test("storing refuses a result that does not cover exactly the served windows", () => {
  const db = memoryDb();
  const windows = computeTrendingWindows(db);
  assert.throws(() => storeTrendingWindows(db, windows.slice(1), "2026-12-03T12:40:00.000Z"), /expected \[1, 14, 3, 30, 7, all\]/);
  assert.throws(() => storeTrendingWindows(db, [...windows, windows[0]!], "2026-12-03T12:40:00.000Z"), /expected/);
  assert.equal(readTrendingStamps(db).size, 0, "nothing is stored from a refused result");
  db.close();
});

test("close stops a running computation and stores nothing, without recording a failure", async () => {
  const db = memoryDb();
  const lines: LogLine[] = [];
  const runs: ManualRun[] = [];
  const refresher = new FitsTrendingRefresher({ db, dbPath: ":memory:", logger: recordingLogger(lines), start: manualStarter(runs) });
  const running = refresher.refresh("killmails");
  await settle();
  await refresher.close();
  await running;
  assert.equal(runs[0]!.terminated, true);
  assert.equal(readTrendingStamps(db).size, 0);
  assert.equal(readFitsTrendingStatus(db), null);
  assert.deepEqual(lines, []);
  // After close, requests start nothing.
  await refresher.refresh("esi-contracts");
  assert.equal(runs.length, 1);
  db.close();
});
