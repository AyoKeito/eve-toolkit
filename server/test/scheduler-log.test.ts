import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import * as scheduler from "../src/jobs/scheduler.js";
import { runFetcherCatchUp } from "../src/jobs/scheduler.js";
import { killmailsWindowDays } from "../src/config.js";
import { killmailWindowDays } from "../src/fetchers/killmails.js";
import { migrate } from "../src/db.js";
import { markComputeDirty, readComputeDirty } from "../src/lib/compute-generation.js";
import { createSchedulerLogger, runLoggedJob } from "../src/jobs/scheduler-log.js";

type StartupWarmupDeps = {
  importSde(db: Database.Database): Promise<unknown>;
  fetchLpOffers(db: Database.Database): Promise<number>;
  fetchPrices(db: Database.Database, tier: "hot" | "cold"): Promise<number>;
  fetchAdjustedPrices(db: Database.Database): Promise<number>;
  fetchHistory(db: Database.Database): Promise<number>;
  recomputeAndPersist(db: Database.Database): number;
};

type RunStartupWarmup = (
  db: Database.Database,
  options: { lockRoot: string; nowMs: number; deps: StartupWarmupDeps; logger?: { write(entry: Record<string, unknown>): void } }
) => Promise<{ ran: string[]; skipped: string[] }>;

type RunDebouncedCompute = (
  db: Database.Database,
  options: {
    debounceMs: number;
    lockDir: string;
    nowMs: number;
    recomputeAndPersist(db: Database.Database): number;
  }
) => Promise<number | null>;

function memoryDb(): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  return db;
}

function insertSdeReadyRows(db: Database.Database, now: string): void {
  db.prepare(`
    INSERT INTO source_imports(source, build_number, release_date, archive_url, imported_at, metadata_json)
    VALUES ('ccp-jsonl-sde', 1, '2026-05-18T00:00:00Z', 'file://fixture.zip', ?, '{}')
  `).run(now);
  db.prepare("INSERT INTO corporations(corp_id, name, has_lp_store) VALUES (1, 'Test Corp', 1)").run();
  db.prepare("INSERT INTO types(type_id, name) VALUES (10, 'Test Item')").run();
}

function insertOfferReadyRows(db: Database.Database, now: string): void {
  db.prepare("INSERT INTO offers(offer_id, corp_id, lp_cost, isk_cost, fetched_at, raw_json) VALUES (1, 1, 100, 0, ?, '{}')").run(
    now
  );
  db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (1, 10, 'PRODUCT')").run();
}

function insertPriceReadyRows(db: Database.Database, now: string, rankHot: number | null = 1): void {
  db.prepare(`
    INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, rank_hot, updated_at)
    VALUES (10, 100, 90, 1, 1, ?, ?)
    ON CONFLICT(type_id) DO UPDATE SET
      sell_min=excluded.sell_min,
      buy_max=excluded.buy_max,
      sell_order_count=excluded.sell_order_count,
      buy_order_count=excluded.buy_order_count,
      rank_hot=excluded.rank_hot,
      updated_at=excluded.updated_at
  `).run(rankHot, now);
  db.prepare(`
    INSERT OR REPLACE INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
    VALUES (10, 'sell', 0, 1, 100, 10, 60003760, 30000142, 1)
  `).run();
}

function insertHistoryReadyRows(db: Database.Database, now: string): void {
  db.prepare("INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at) VALUES (10, 100, 100, 100, 28, ?)").run(
    now
  );
}

function insertAdjustedPriceReadyRows(db: Database.Database, now: string): void {
  db.prepare("INSERT INTO adjusted_prices(type_id, adjusted_price, average_price, updated_at) VALUES (10, 100, 100, ?)").run(now);
}

function insertCalcReadyRows(db: Database.Database, now: string): void {
  db.prepare(`
    INSERT INTO calc(offer_id, corp_id, computed_at)
    VALUES (1, 1, ?)
    ON CONFLICT(offer_id) DO UPDATE SET computed_at=excluded.computed_at
  `).run(now);
}

function insertFetcherSuccess(db: Database.Database, name: string, now: string): void {
  db.prepare("INSERT INTO fetcher_status(name, last_success, last_error_at, last_error_msg) VALUES (?, ?, NULL, NULL)").run(
    name,
    now
  );
}

function runStartupWarmupExport(): RunStartupWarmup {
  const maybeRunStartupWarmup = (scheduler as { runStartupWarmup?: RunStartupWarmup }).runStartupWarmup;
  if (typeof maybeRunStartupWarmup !== "function") {
    assert.fail("runStartupWarmup export is missing");
  }
  return maybeRunStartupWarmup;
}

/** A scratch directory for the per-job scheduler locks; never the real data directory. */
function tempLockRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "eve-warmup-lock-"));
}

function runDebouncedComputeExport(): RunDebouncedCompute {
  const maybeRunDebouncedCompute = (scheduler as { runDebouncedCompute?: RunDebouncedCompute }).runDebouncedCompute;
  if (typeof maybeRunDebouncedCompute !== "function") {
    assert.fail("runDebouncedCompute export is missing");
  }
  return maybeRunDebouncedCompute;
}

test("runLoggedJob writes start and success events to scheduler log", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-scheduler-log-"));
  const logger = createSchedulerLogger({ logDir: tempDir, echo: false });

  await runLoggedJob(logger, "prices-hot", async () => undefined);

  const lines = fs.readFileSync(path.join(tempDir, "scheduler.log"), "utf8").trim().split("\n");
  const events = lines.map((line) => JSON.parse(line) as { job: string; event: string; duration_ms?: number });

  assert.deepEqual(
    events.map((event) => ({ job: event.job, event: event.event })),
    [
      { job: "prices-hot", event: "start" },
      { job: "prices-hot", event: "success" }
    ]
  );
  assert.equal(typeof events[1]?.duration_ms, "number");
});

test("runLoggedJob writes failure events and rethrows", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-scheduler-log-"));
  const logger = createSchedulerLogger({ logDir: tempDir, echo: false });

  await assert.rejects(
    runLoggedJob(logger, "prices-cold", async () => {
      throw new Error("ESI unavailable");
    }),
    /ESI unavailable/
  );

  const lines = fs.readFileSync(path.join(tempDir, "scheduler.log"), "utf8").trim().split("\n");
  const failure = JSON.parse(lines[1] ?? "{}") as { job: string; event: string; error: string };

  assert.deepEqual(
    { job: failure.job, event: failure.event, error: failure.error },
    { job: "prices-cold", event: "failure", error: "ESI unavailable" }
  );
});

test("safeCron logs and swallows job failures while clearing in-flight tracking", async () => {
  const events: Array<Record<string, unknown>> = [];
  const inFlight = new Set<Promise<void>>();
  const maybeSafeCron = (scheduler as {
    safeCron?: (
      logger: { write(entry: Record<string, unknown>): void },
      inFlight: Set<Promise<void>>,
      job: string,
      action: () => Promise<unknown>
    ) => () => Promise<void>;
  }).safeCron;

  if (typeof maybeSafeCron !== "function") {
    assert.fail("safeCron export is missing");
  }
  const safeCron = maybeSafeCron;

  const handler = safeCron(
    {
      write(entry: Record<string, unknown>) {
        events.push(entry);
      }
    },
    inFlight,
    "prices-hot",
    async () => {
      throw new Error("boom");
    }
  ) as () => Promise<void>;

  await assert.doesNotReject(handler);
  assert.equal(inFlight.size, 0);
  assert.equal(events.at(-1)?.event, "failure");
});

test("safeCron skips locked refresh jobs instead of running concurrent writers", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(tempDir, "refresh.lock");
  const events: Array<Record<string, unknown>> = [];
  const inFlight = new Set<Promise<void>>();
  const refreshLock = await import("../src/lib/refresh-lock.js");
  const heldLock = await refreshLock.acquireRefreshLock({ job: "manual:fetch-history", lockDir });
  let ran = false;

  try {
    const handler = scheduler.safeCron(
      {
        write(entry: Record<string, unknown>) {
          events.push(entry);
        }
      },
      inFlight,
      "esi-prices-hot",
      async () => {
        ran = true;
      },
      { lock: { lockDir } }
    ) as () => Promise<void>;

    await assert.doesNotReject(handler);

    assert.equal(ran, false);
    assert.equal(inFlight.size, 0);
    assert.equal(events.at(-1)?.event, "skip");
    assert.equal(events.at(-1)?.reason, "refresh_lock_busy");
    assert.equal((events.at(-1)?.lock_owner as { job?: string } | undefined)?.job, "manual:fetch-history");
  } finally {
    heldLock.release();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("vacuumDatabase runs SQLite VACUUM through the scheduler helper", () => {
  const calls: string[] = [];
  const maybeVacuumDatabase = (scheduler as { vacuumDatabase?: unknown }).vacuumDatabase;

  if (typeof maybeVacuumDatabase !== "function") {
    assert.fail("vacuumDatabase export is missing");
  }

  const vacuumDatabase = maybeVacuumDatabase as (db: { prepare(sql: string): { run(): unknown } }) => void;
  vacuumDatabase({
    prepare(sql: string) {
      calls.push(sql);
      return {
        run() {
          calls.push("run");
        }
      };
    }
  });

  assert.deepEqual(calls, ["VACUUM", "run"]);
});

test("startup warmup bootstraps empty leaderboard data in dependency order", async () => {
  const db = memoryDb();
  const lockRoot = tempLockRoot();
  const calls: string[] = [];
  const now = "2026-05-18T12:00:00.000Z";
  const deps: StartupWarmupDeps = {
    async importSde(target) {
      calls.push("import-sde");
      insertSdeReadyRows(target, now);
      return {};
    },
    async fetchLpOffers(target) {
      calls.push("esi-lp");
      insertOfferReadyRows(target, now);
      return 1;
    },
    async fetchPrices(target, tier) {
      calls.push(`esi-prices-${tier}`);
      insertPriceReadyRows(target, now, tier === "hot" ? 1 : null);
      return 1;
    },
    async fetchAdjustedPrices(target) {
      calls.push("esi-adjusted-prices");
      insertAdjustedPriceReadyRows(target, now);
      return 1;
    },
    async fetchHistory(target) {
      calls.push("esi-history");
      insertHistoryReadyRows(target, now);
      return 1;
    },
    recomputeAndPersist(target) {
      calls.push("compute");
      insertCalcReadyRows(target, now);
      target.prepare("UPDATE prices SET rank_hot=1 WHERE type_id=10").run();
      return 1;
    }
  };

  try {
    await runStartupWarmupExport()(db, { lockRoot, nowMs: Date.parse(now), deps });

    assert.deepEqual(calls, [
      "import-sde",
      "esi-lp",
      "esi-prices-cold",
      "esi-adjusted-prices",
      "esi-history",
      "compute",
      "esi-prices-hot",
      "compute"
    ]);
  } finally {
    db.close();
    fs.rmSync(lockRoot, { recursive: true, force: true });
  }
});

test("startup warmup skips when leaderboard data and fetchers are current", async () => {
  const db = memoryDb();
  const lockRoot = tempLockRoot();
  const calls: string[] = [];
  const now = "2026-05-18T12:00:00.000Z";
  insertSdeReadyRows(db, now);
  insertOfferReadyRows(db, now);
  insertPriceReadyRows(db, now);
  insertHistoryReadyRows(db, now);
  insertAdjustedPriceReadyRows(db, now);
  insertCalcReadyRows(db, now);
  for (const name of ["esi-lp", "esi-prices-cold", "esi-prices-hot", "esi-history", "esi-adjusted-prices"]) {
    insertFetcherSuccess(db, name, now);
  }

  const deps: StartupWarmupDeps = {
    async importSde() {
      calls.push("import-sde");
      return {};
    },
    async fetchLpOffers() {
      calls.push("esi-lp");
      return 0;
    },
    async fetchPrices(_target, tier) {
      calls.push(`esi-prices-${tier}`);
      return 0;
    },
    async fetchAdjustedPrices() {
      calls.push("esi-adjusted-prices");
      return 0;
    },
    async fetchHistory() {
      calls.push("esi-history");
      return 0;
    },
    recomputeAndPersist() {
      calls.push("compute");
      return 1;
    }
  };

  try {
    await runStartupWarmupExport()(db, { lockRoot, nowMs: Date.parse(now), deps });

    assert.deepEqual(calls, []);
  } finally {
    db.close();
    fs.rmSync(lockRoot, { recursive: true, force: true });
  }
});

test("startup warmup leaves a fetch to the scheduled run or catch-up that holds its lock, and logs it", async () => {
  const db = memoryDb();
  const lockRoot = tempLockRoot();
  const calls: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  // Back after more than 48 h down: history and LP are stale, and the :25 catch-up (missed slot)
  // is already rerunning history under scheduler-esi-history.lock when the warmup reaches it.
  const now = "2026-12-03T14:25:30.000Z";
  insertSdeReadyRows(db, now);
  insertOfferReadyRows(db, now);
  insertPriceReadyRows(db, now);
  insertHistoryReadyRows(db, now);
  insertAdjustedPriceReadyRows(db, now);
  insertCalcReadyRows(db, now);
  for (const name of ["esi-prices-cold", "esi-prices-hot", "esi-adjusted-prices"]) insertFetcherSuccess(db, name, now);
  for (const name of ["esi-lp", "esi-history"]) insertFetcherSuccess(db, name, "2026-11-30T12:17:40.000Z");
  const deps: StartupWarmupDeps = {
    async importSde() {
      calls.push("import-sde");
      return {};
    },
    async fetchLpOffers() {
      calls.push("esi-lp");
      return 1;
    },
    async fetchPrices(_target, tier) {
      calls.push(`esi-prices-${tier}`);
      return 1;
    },
    async fetchAdjustedPrices() {
      calls.push("esi-adjusted-prices");
      return 1;
    },
    async fetchHistory() {
      calls.push("esi-history");
      return 1;
    },
    recomputeAndPersist() {
      calls.push("compute");
      return 1;
    }
  };
  const refreshLock = await import("../src/lib/refresh-lock.js");
  const held = await refreshLock.acquireRefreshLock({
    job: "scheduler:fetcher-catch-up:esi-history",
    lockDir: path.join(lockRoot, "scheduler-esi-history.lock")
  });

  try {
    const result = await runStartupWarmupExport()(db, {
      lockRoot,
      nowMs: Date.parse(now),
      deps,
      logger: { write: (entry) => events.push(entry) }
    });

    // Before: the warmup ran history a second time alongside the catch-up.
    assert.deepEqual(calls, ["esi-lp", "compute"]);
    assert.deepEqual(result.ran, ["esi-lp", "compute"]);
    assert.deepEqual(result.skipped, ["esi-history"]);
    assert.deepEqual(
      events.map((event) => [event.job, event.event, event.fetcher, event.reason]),
      [["startup-warmup", "warmup_skip", "esi-history", "refresh_lock_busy"]]
    );
    assert.equal((events[0]?.lock_owner as { job?: string } | undefined)?.job, "scheduler:fetcher-catch-up:esi-history");
    // The warmup released the LP lock it took, so the next scheduled LP run is not blocked.
    assert.deepEqual(fs.readdirSync(lockRoot), ["scheduler-esi-history.lock"]);
  } finally {
    held.release();
    db.close();
    fs.rmSync(lockRoot, { recursive: true, force: true });
  }
});

const catchUpNow = Date.parse("2026-12-03T14:25:00.000Z");

/** Every daily fetcher succeeded today after its slot, and the killmail window is fully ingested. */
function insertHealthyDailyFetchers(db: Database.Database): void {
  for (const name of ["esi-lp", "esi-adjusted-prices", "esi-history", "killmails", "esi-contracts"]) {
    insertFetcherSuccess(db, name, "2026-12-03T13:10:00.000Z");
  }
  const insertDay = db.prepare(
    "INSERT INTO killmail_days(day, status, attempts, killmails_kept, last_attempt_at, last_error, updated_at) VALUES (?, 'ingested', 1, 3120, ?, NULL, ?)"
  );
  for (const day of killmailWindowDays(catchUpNow, killmailsWindowDays())) {
    insertDay.run(day, "2026-12-03T12:37:40.000Z", "2026-12-03T12:37:40.000Z");
  }
}

function setFetcherStatus(db: Database.Database, name: string, lastSuccess: string | null, lastErrorAt: string | null): void {
  db.prepare(`
    INSERT INTO fetcher_status(name, last_success, last_error_at, last_error_msg) VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      last_success=excluded.last_success, last_error_at=excluded.last_error_at, last_error_msg=excluded.last_error_msg
  `).run(name, lastSuccess, lastErrorAt, lastErrorAt ? "ESI 504" : null);
}

/** Stand-ins for every fetcher, so no catch-up test reaches a real one. */
function recordingRunners(calls: string[], failing: Record<string, Error> = {}) {
  const runner = (name: string) => async () => {
    calls.push(name);
    if (failing[name]) throw failing[name];
    return 1;
  };
  return {
    "esi-prices-hot": runner("esi-prices-hot"),
    "esi-prices-cold": runner("esi-prices-cold"),
    "esi-lp": runner("esi-lp"),
    "esi-adjusted-prices": runner("esi-adjusted-prices"),
    "esi-history": runner("esi-history"),
    killmails: runner("killmails"),
    "esi-contracts": runner("esi-contracts")
  };
}

async function withCatchUpFixture(
  body: (fixture: { db: Database.Database; lockRoot: string; events: Array<Record<string, unknown>> }) => Promise<void>
): Promise<void> {
  const db = memoryDb();
  const lockRoot = fs.mkdtempSync(path.join(os.tmpdir(), "eve-catch-up-lock-"));
  const events: Array<Record<string, unknown>> = [];
  try {
    await body({ db, lockRoot, events });
  } finally {
    db.close();
    fs.rmSync(lockRoot, { recursive: true, force: true });
  }
}

function catchUpLogger(events: Array<Record<string, unknown>>) {
  return {
    write(entry: Record<string, unknown>) {
      events.push(entry);
    }
  };
}

test("fetcher catch-up retries a failing daily fetcher and marks compute dirty", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    const calls: string[] = [];
    insertHealthyDailyFetchers(db);
    setFetcherStatus(db, "esi-lp", "2026-12-02T12:10:00.000Z", "2026-12-03T12:09:40.000Z");

    const runs = await runFetcherCatchUp(db, {
      lockRoot,
      nowMs: catchUpNow,
      runners: recordingRunners(calls),
      logger: catchUpLogger(events)
    });

    assert.deepEqual(calls, ["esi-lp"]);
    assert.deepEqual(runs.map((run) => [run.fetcher, run.decision.reason, run.outcome]), [["esi-lp", "last-run-failed", "ran"]]);
    assert.ok(readComputeDirty(db), "compute should be marked dirty after a catch-up fetch");
    assert.deepEqual(
      events.map((event) => [event.event, event.fetcher, event.due]),
      [["catch_up_run", "esi-lp", "last-run-failed"]]
    );
  });
});

test("fetcher catch-up reruns adjusted prices when today's slot passed without a run", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    const calls: string[] = [];
    insertHealthyDailyFetchers(db);
    // No error recorded: the 12:13 slot never fired (app restarting, or node-cron dropped it).
    setFetcherStatus(db, "esi-adjusted-prices", "2026-12-02T12:13:20.000Z", null);

    const runs = await runFetcherCatchUp(db, {
      lockRoot,
      nowMs: catchUpNow,
      runners: recordingRunners(calls),
      logger: catchUpLogger(events)
    });

    assert.deepEqual(calls, ["esi-adjusted-prices"]);
    assert.deepEqual(runs[0]?.decision, { due: true, reason: "missed-slot", slot: "2026-12-03T12:13:00.000Z" });
    assert.ok(readComputeDirty(db), "adjusted prices feed job costs, so compute must be marked dirty");
    assert.equal(events[0]?.slot, "2026-12-03T12:13:00.000Z");
  });
});

test("fetcher catch-up retries a failing contract scan and marks compute dirty", async () => {
  await withCatchUpFixture(async ({ db, lockRoot }) => {
    const calls: string[] = [];
    insertHealthyDailyFetchers(db);
    setFetcherStatus(db, "esi-contracts", "2026-12-02T13:08:00.000Z", "2026-12-03T13:07:50.000Z");

    await runFetcherCatchUp(db, { lockRoot, nowMs: catchUpNow, runners: recordingRunners(calls) });

    assert.deepEqual(calls, ["esi-contracts"]);
    assert.ok(readComputeDirty(db), "compute should be marked dirty after a contract catch-up");
  });
});

test("fetcher catch-up runs killmails while archive days are outstanding, without marking compute dirty", async () => {
  await withCatchUpFixture(async ({ db, lockRoot }) => {
    const calls: string[] = [];
    insertHealthyDailyFetchers(db);
    // Yesterday's archive was not published at 12:37, so the day is still pending.
    db.prepare("UPDATE killmail_days SET status='pending', killmails_kept=NULL WHERE day='2026-12-02'").run();

    const runs = await runFetcherCatchUp(db, { lockRoot, nowMs: catchUpNow, runners: recordingRunners(calls) });

    assert.deepEqual(calls, ["killmails"]);
    assert.equal(runs[0]?.decision.reason, "outstanding-work");
    assert.equal(readComputeDirty(db), null);
  });
});

test("fetcher catch-up does nothing when the daily fetchers are healthy", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    const calls: string[] = [];
    insertHealthyDailyFetchers(db);
    // Hot and cold failing is left to their own 15- and 60-minute slots.
    setFetcherStatus(db, "esi-prices-hot", "2026-12-03T14:00:04.000Z", "2026-12-03T14:15:30.000Z");
    setFetcherStatus(db, "esi-prices-cold", null, "2026-12-03T13:53:30.000Z");

    const runs = await runFetcherCatchUp(db, {
      lockRoot,
      nowMs: catchUpNow,
      runners: recordingRunners(calls),
      logger: catchUpLogger(events)
    });

    assert.deepEqual(runs, []);
    assert.deepEqual(calls, []);
    assert.deepEqual(events, []);
    assert.equal(readComputeDirty(db), null);
  });
});

test("fetcher catch-up still retries history when the lp retry throws", async () => {
  await withCatchUpFixture(async ({ db, lockRoot }) => {
    const calls: string[] = [];
    insertHealthyDailyFetchers(db);
    setFetcherStatus(db, "esi-lp", null, "2026-12-03T12:09:30.000Z");
    setFetcherStatus(db, "esi-history", "2026-12-01T12:30:00.000Z", "2026-12-03T12:17:30.000Z");

    await assert.rejects(
      runFetcherCatchUp(db, {
        lockRoot,
        nowMs: catchUpNow,
        runners: recordingRunners(calls, { "esi-lp": new Error("ESI 504") })
      }),
      /ESI 504/
    );

    assert.deepEqual(calls, ["esi-lp", "esi-history"]);
    assert.ok(readComputeDirty(db), "history catch-up should still mark compute dirty");
  });
});

test("fetcher catch-up skips a due fetcher whose scheduled run holds its lock, and logs it", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    const calls: string[] = [];
    insertHealthyDailyFetchers(db);
    setFetcherStatus(db, "esi-history", "2026-12-02T12:31:00.000Z", null);
    // A history run takes ~15 minutes (median 925 s in scheduler.log); while one is still going it
    // holds scheduler-esi-history.lock, and the catch-up must not start a second one.
    const refreshLock = await import("../src/lib/refresh-lock.js");
    const held = await refreshLock.acquireRefreshLock({
      job: "scheduler:esi-history",
      lockDir: path.join(lockRoot, "scheduler-esi-history.lock")
    });
    try {
      const runs = await runFetcherCatchUp(db, {
        lockRoot,
        nowMs: catchUpNow,
        runners: recordingRunners(calls),
        logger: catchUpLogger(events)
      });

      assert.deepEqual(calls, []);
      assert.deepEqual(runs.map((run) => [run.fetcher, run.outcome]), [["esi-history", "skipped-lock-busy"]]);
      assert.equal(events[0]?.event, "catch_up_skip");
      assert.equal(events[0]?.fetcher, "esi-history");
      assert.equal((events[0]?.lock_owner as { job?: string } | undefined)?.job, "scheduler:esi-history");
    } finally {
      held.release();
    }
  });
});

test("startup warmup imports SDE when only non-SDE import metadata exists", async () => {
  const db = memoryDb();
  const lockRoot = tempLockRoot();
  const calls: string[] = [];
  const now = "2026-05-18T12:00:00.000Z";
  db.prepare(`
    INSERT INTO source_imports(source, build_number, release_date, archive_url, imported_at, metadata_json)
    VALUES ('missions-seed', NULL, NULL, 'file://missions.json', ?, '{}')
  `).run(now);
  db.prepare("INSERT INTO corporations(corp_id, name, has_lp_store) VALUES (1, 'Test Corp', 1)").run();
  db.prepare("INSERT INTO types(type_id, name) VALUES (10, 'Test Item')").run();
  insertOfferReadyRows(db, now);
  insertPriceReadyRows(db, now);
  insertHistoryReadyRows(db, now);
  insertAdjustedPriceReadyRows(db, now);
  insertCalcReadyRows(db, now);
  for (const name of ["esi-lp", "esi-prices-cold", "esi-prices-hot", "esi-history", "esi-adjusted-prices"]) {
    insertFetcherSuccess(db, name, now);
  }

  const deps: StartupWarmupDeps = {
    async importSde() {
      calls.push("import-sde");
      return {};
    },
    async fetchLpOffers() {
      calls.push("esi-lp");
      return 0;
    },
    async fetchPrices(_target, tier) {
      calls.push(`esi-prices-${tier}`);
      return 0;
    },
    async fetchAdjustedPrices() {
      calls.push("esi-adjusted-prices");
      return 0;
    },
    async fetchHistory() {
      calls.push("esi-history");
      return 0;
    },
    recomputeAndPersist() {
      calls.push("compute");
      return 1;
    }
  };

  try {
    await runStartupWarmupExport()(db, { lockRoot, nowMs: Date.parse(now), deps });

    assert.deepEqual(calls, ["import-sde", "compute"]);
  } finally {
    db.close();
    fs.rmSync(lockRoot, { recursive: true, force: true });
  }
});

test("runDebouncedCompute waits for the debounce window before computing once", async () => {
  const db = memoryDb();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-debounce-lock-"));
  const nowMs = Date.parse("2026-05-20T12:00:30.000Z");
  let computes = 0;
  markComputeDirty(db, "esi-lp", new Date("2026-05-20T12:00:05.000Z"));
  markComputeDirty(db, "esi-prices-hot", new Date("2026-05-20T12:00:06.000Z"));

  try {
    assert.equal(
      await runDebouncedComputeExport()(db, {
        debounceMs: 30_000,
        lockDir: path.join(tempDir, "refresh.lock"),
        nowMs,
        recomputeAndPersist() {
          computes += 1;
          return 7;
        }
      }),
      null
    );
    assert.equal(computes, 0);

    assert.equal(
      await runDebouncedComputeExport()(db, {
        debounceMs: 30_000,
        lockDir: path.join(tempDir, "refresh.lock"),
        nowMs: nowMs + 10_000,
        recomputeAndPersist() {
          computes += 1;
          return 7;
        }
      }),
      7
    );
    assert.equal(computes, 1);
    assert.equal(readComputeDirty(db), null);
  } finally {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("runDebouncedCompute does not clear dirty work marked during compute", async () => {
  const db = memoryDb();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-debounce-dirty-"));
  markComputeDirty(db, "esi-prices-cold", new Date("2026-05-20T12:00:00.000Z"));

  try {
    assert.equal(
      await runDebouncedComputeExport()(db, {
        debounceMs: 30_000,
        lockDir: path.join(tempDir, "refresh.lock"),
        nowMs: Date.parse("2026-05-20T12:01:00.000Z"),
        recomputeAndPersist(target) {
          markComputeDirty(target, "esi-history", new Date("2026-05-20T12:01:00.000Z"));
          return 3;
        }
      }),
      3
    );
    assert.deepEqual(readComputeDirty(db), { seq: 2, since: "2026-05-20T12:00:00.000Z" });
  } finally {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("safeCron uses per-job lock dirs so two different jobs do not block each other", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-per-job-lock-"));
  const inFlight = new Set<Promise<void>>();
  const logger = { write(_entry: Record<string, unknown>) {} };

  // Lock the first job's dir explicitly.
  const refreshLock = await import("../src/lib/refresh-lock.js");
  const lockDirA = path.join(tempDir, "scheduler-esi-lp.lock");
  const heldLock = await refreshLock.acquireRefreshLock({ job: "manual:hold-esi-lp", lockDir: lockDirA });
  let ranB = false;

  try {
    // Job A (esi-lp) should be skipped because its lock is held.
    let ranA = false;
    const handlerA = scheduler.safeCron(logger, inFlight, "esi-lp", async () => {
      ranA = true;
    }, { lock: { lockDir: lockDirA } }) as () => Promise<void>;
    await handlerA();
    assert.equal(ranA, false, "esi-lp should be skipped while its lock is held");

    // Job B (esi-history) must use a different lock dir and should run unblocked.
    const lockDirB = path.join(tempDir, "scheduler-esi-history.lock");
    const handlerB = scheduler.safeCron(logger, inFlight, "esi-history", async () => {
      ranB = true;
    }, { lock: { lockDir: lockDirB } }) as () => Promise<void>;
    await handlerB();
    assert.equal(ranB, true, "esi-history should run independently of esi-lp lock");
  } finally {
    heldLock.release();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
