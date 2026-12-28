import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import * as scheduler from "../src/jobs/scheduler.js";
import { runFetcherCatchUp, runHourlyCatchUp, runSdeRefreshCatchUp, runSnapshotCatchUp } from "../src/jobs/scheduler.js";
import { refreshSde, SdeRefreshError, type SdeRefreshResult } from "../src/fetchers/sde.js";
import { readSdeRefreshStatus, type SdeRefreshStatus } from "../src/lib/sde-refresh-status.js";
import { sdeImporterVersion } from "../src/lib/sde-import-record.js";
import { acquireRefreshLock, RefreshLockBusyError, RefreshLockLostError } from "../src/lib/refresh-lock.js";
import { killmailsWindowDays } from "../src/config.js";
import { killmailWindowDays } from "../src/fetchers/killmails.js";
import { migrate } from "../src/db.js";
import { bumpComputeGeneration, markComputeDirty, readComputeDirty } from "../src/lib/compute-generation.js";
import { createSchedulerLogger, runLoggedJob } from "../src/jobs/scheduler-log.js";
import { fetcherSchedule } from "../src/jobs/schedule.js";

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

/**
 * Run `body` with console.error captured, and give it a helper that waits until a lock heartbeat
 * has logged lock_lost (another process took the lock over while the job ran).
 */
async function withLockLossCapture<T>(body: (waitForLockLost: () => Promise<void>) => Promise<T>): Promise<{ result: T; errors: string[] }> {
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (line: string) => errors.push(line);
  const waitForLockLost = async (): Promise<void> => {
    const deadline = Date.now() + 10_000;
    while (!errors.some((line) => line.includes('"event":"lock_lost"'))) {
      if (Date.now() > deadline) assert.fail("the lock heartbeat never reported lock_lost");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };
  try {
    return { result: await body(waitForLockLost), errors };
  } finally {
    console.error = originalError;
  }
}

/** Overwrite a held lock's owner.json the way another process taking it over would. */
function takeOverLockAsAnotherProcess(lockDir: string, job: string): void {
  const ownerFile = path.join(lockDir, "owner.json");
  const owner = JSON.parse(fs.readFileSync(ownerFile, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(ownerFile, JSON.stringify({ ...owner, job, pid: 4242, token: "other-process" }), "utf8");
}

test("safeCron logs a locked job as failed when another process took its lock while it ran", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-lock-lost-"));
  const logger = createSchedulerLogger({ logDir: tempDir, echo: false });
  const lockDir = path.join(tempDir, "scheduler-esi-history.lock");
  const inFlight = new Set<Promise<void>>();
  try {
    const { errors } = await withLockLossCapture(async (waitForLockLost) => {
      const handler = scheduler.safeCron(
        logger,
        inFlight,
        "esi-history",
        async () => {
          takeOverLockAsAnotherProcess(lockDir, "manual:fetch-history");
          await waitForLockLost();
        },
        { lock: { lockDir, heartbeatMs: 10 } }
      );
      await handler();
    });

    const events = fs
      .readFileSync(path.join(tempDir, "scheduler.log"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { job: string; event: string; error?: string });
    assert.deepEqual(
      events.map((event) => [event.job, event.event]),
      [
        ["esi-history", "start"],
        ["esi-history", "failure"]
      ]
    );
    assert.match(events[1]?.error ?? "", /scheduler:esi-history was taken over or removed while the job ran/);
    assert.ok(errors.some((line) => line.includes('"event":"lock_lost"') && line.includes('"reason":"taken-over"')));
    assert.equal(inFlight.size, 0);
    const onDisk = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")) as { token: string };
    assert.equal(onDisk.token, "other-process", "the other process's lock is left in place");
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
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
    bumpComputeGeneration(db);
    await runStartupWarmupExport()(db, { lockRoot, nowMs: Date.parse(now), deps });
    assert.deepEqual(calls, []);

    // An upgrade must refresh pricing, warning counts and the candidate index
    // even if all the underlying market fetchers are current.
    db.exec("DELETE FROM kv WHERE key='calc_payload_etag'");
    await runStartupWarmupExport()(db, { lockRoot, nowMs: Date.parse(now), deps });
    assert.deepEqual(calls, ["compute"]);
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

test("fetcher catch-up reports each fetcher that ran, and only those, to onFetcherRan", async () => {
  await withCatchUpFixture(async ({ db, lockRoot }) => {
    const calls: string[] = [];
    const ran: string[] = [];
    insertHealthyDailyFetchers(db);
    db.prepare("UPDATE killmail_days SET status='pending', killmails_kept=NULL WHERE day='2026-12-02'").run();
    setFetcherStatus(db, "esi-contracts", "2026-12-02T13:08:00.000Z", "2026-12-03T13:07:50.000Z");

    await assert.rejects(
      runFetcherCatchUp(db, {
        lockRoot,
        nowMs: catchUpNow,
        runners: recordingRunners(calls, { "esi-contracts": new Error("ESI 504") }),
        onFetcherRan: (fetcher) => ran.push(fetcher)
      }),
      /ESI 504/
    );

    assert.deepEqual(calls.sort(), ["esi-contracts", "killmails"]);
    assert.deepEqual(ran, ["killmails"], "a failed fetcher changed no data, so it is not reported");
  });
});

test("scheduled fetchers report a run to fitsTrendingInputsChanged only when the trending fits read their data", async () => {
  const db = memoryDb();
  const changed: string[] = [];
  const hooks = { fitsTrendingInputsChanged: (source: string) => changed.push(source) };
  try {
    for (const job of ["killmails", "esi-contracts", "esi-prices-cold", "esi-prices-hot", "esi-lp", "esi-history", "esi-adjusted-prices"] as const) {
      await scheduler.runScheduledFetcher(db, { job, marksComputeDirty: false }, hooks, async () => 1);
    }
    assert.deepEqual(changed, ["killmails", "esi-contracts", "esi-prices-cold"]);
    assert.deepEqual([...scheduler.fitsTrendingInputFetchers].sort(), ["esi-contracts", "esi-prices-cold", "killmails"]);

    await assert.rejects(
      scheduler.runScheduledFetcher(db, { job: "killmails", marksComputeDirty: false }, hooks, async () => {
        throw new Error("zKillboard archive 503");
      }),
      /503/
    );
    assert.equal(changed.length, 3, "a failed run is not reported");
  } finally {
    db.close();
  }
});

test("scheduled fetchers report a run to computeInputsChanged only when they mark compute dirty", async () => {
  const db = memoryDb();
  const changed: string[] = [];
  const hooks = { computeInputsChanged: (source: string) => changed.push(source) };
  try {
    for (const entry of fetcherSchedule) {
      await scheduler.runScheduledFetcher(db, { job: entry.job, marksComputeDirty: entry.marksComputeDirty }, hooks, async () => 1);
    }
    // The market snapshot follows every fetcher whose data the leaderboard reads; killmails is not one.
    assert.deepEqual(changed, ["esi-prices-hot", "esi-prices-cold", "esi-lp", "esi-adjusted-prices", "esi-history", "esi-contracts"]);
    assert.deepEqual(
      changed,
      fetcherSchedule.filter((entry) => entry.marksComputeDirty).map((entry) => entry.job)
    );

    await assert.rejects(
      scheduler.runScheduledFetcher(db, { job: "esi-prices-hot", marksComputeDirty: true }, hooks, async () => {
        throw new Error("ESI 504");
      }),
      /504/
    );
    assert.equal(changed.length, 6, "a failed run is not reported");
  } finally {
    db.close();
  }
});

test("the SDE refresh reports an import to computeInputsChanged and marks compute dirty; a run that imported nothing does neither", async () => {
  const db = memoryDb();
  const changed: string[] = [];
  const hooks = { computeInputsChanged: (source: string) => changed.push(source) };
  const refreshed = (imported: boolean) => async () => ({
    imported,
    build: 3772124,
    previousBuild: 3766037,
    latestBuild: 3772124,
    downloaded: imported,
    pruned: []
  });
  try {
    await scheduler.runSdeRefreshJob(db, hooks, refreshed(false));
    assert.deepEqual(changed, []);
    assert.equal(readComputeDirty(db), null);

    await scheduler.runSdeRefreshJob(db, hooks, refreshed(true));
    assert.deepEqual(changed, ["sde-refresh"]);
    assert.ok(readComputeDirty(db), "the debounced recompute picks the new build up");
  } finally {
    db.close();
  }
});

test("killmail retention reports a deletion to fitsTrendingInputsChanged, and a run that deleted nothing does not", async () => {
  const db = memoryDb();
  const changed: string[] = [];
  const hooks = { fitsTrendingInputsChanged: (source: string) => changed.push(source) };
  const logger = { write: () => undefined };
  try {
    db.prepare(`
      INSERT INTO killmails(killmail_id, killmail_time, solar_system_id, region_id, victim_ship_type_id, victim_character_id,
        victim_corporation_id, attacker_count, fit_hash, ingested_at)
      VALUES (128000001, '2025-08-01T10:00:00Z', 30002807, 10000033, 12042, 293325234, 1000181, 2, NULL, '2025-08-02T12:37:40.000Z')
    `).run();
    const pruned = await scheduler.runKillmailRetentionJob(db, logger, hooks, { pauseMs: 0 });
    assert.equal(pruned.killmails_deleted, 1);
    assert.deepEqual(changed, ["killmail-retention"]);

    const again = await scheduler.runKillmailRetentionJob(db, logger, hooks, { pauseMs: 0 });
    assert.equal(again.killmails_deleted, 0);
    assert.deepEqual(changed, ["killmail-retention"]);
  } finally {
    db.close();
  }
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
      // The 12:17 run is still going at 12:25: logged as running, not as a missed slot.
      assert.equal(events[0]?.reason, "scheduled_run_in_progress");
      assert.equal("due" in (events[0] ?? {}), false);
    } finally {
      held.release();
    }
  });
});

test("fetcher catch-up logs a lock held by anything but the fetcher's scheduled run as refresh_lock_busy with the due reason", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    insertHealthyDailyFetchers(db);
    setFetcherStatus(db, "esi-history", "2026-12-02T12:31:00.000Z", null);
    const refreshLock = await import("../src/lib/refresh-lock.js");
    const held = await refreshLock.acquireRefreshLock({
      job: "scheduler:startup-warmup:esi-history",
      lockDir: path.join(lockRoot, "scheduler-esi-history.lock")
    });
    try {
      await runFetcherCatchUp(db, { lockRoot, nowMs: catchUpNow, runners: recordingRunners([]), logger: catchUpLogger(events) });
      assert.deepEqual(
        events.map((event) => [event.event, event.fetcher, event.reason, event.due]),
        [["catch_up_skip", "esi-history", "refresh_lock_busy", "missed-slot"]]
      );
    } finally {
      held.release();
    }
  });
});

function setBackupStatus(db: Database.Database, lastSuccessAt: string | null, lastErrorAt: string | null): void {
  db.prepare("INSERT INTO kv(key, value) VALUES('backup_status', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
    JSON.stringify({
      last_attempt_at: lastErrorAt ?? lastSuccessAt,
      last_success_at: lastSuccessAt,
      last_error_at: lastErrorAt,
      last_error: lastErrorAt ? "database or disk is full (SQLITE_FULL)" : null,
      path: lastSuccessAt ? "/app/backups/lp-2026-12-02.db" : null,
      bytes: lastSuccessAt ? 698_351_616 : null,
      duration_ms: lastSuccessAt ? 2650 : null,
      rotation_error: null
    })
  );
}

test("snapshot catch-up reruns a failed, missed or never-taken backup and leaves a current one alone", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    let backups = 0;
    const run = async (): Promise<void> => {
      backups += 1;
    };
    const catchUp = () => runSnapshotCatchUp(db, "/unused/lp.db", { lockRoot, nowMs: catchUpNow, logger: catchUpLogger(events), run });

    // No backup recorded yet (first start after the upgrade): take one within the hour.
    assert.deepEqual([(await catchUp()).decision.reason, backups], ["never-succeeded", 1]);

    // Today's 11:51 backup succeeded: nothing to do.
    setBackupStatus(db, "2026-12-03T11:51:03.000Z", null);
    assert.deepEqual([(await catchUp()).outcome, backups], ["not-due", 1]);

    // The app was down at 11:51: yesterday's backup is the newest.
    setBackupStatus(db, "2026-12-02T11:51:03.000Z", null);
    const missed = await catchUp();
    assert.deepEqual([missed.decision.reason, missed.outcome, backups], ["missed-slot", "ran", 2]);

    // Today's backup failed (disk full): retried every hour until one succeeds.
    setBackupStatus(db, "2026-12-02T11:51:03.000Z", "2026-12-03T11:51:04.000Z");
    assert.deepEqual([(await catchUp()).decision.reason, backups], ["last-run-failed", 3]);

    assert.deepEqual(
      events.map((event) => [event.event, event.fetcher, event.due]),
      [
        ["catch_up_run", "snapshot", "never-succeeded"],
        ["catch_up_run", "snapshot", "missed-slot"],
        ["catch_up_run", "snapshot", "last-run-failed"]
      ]
    );
  });
});

test("snapshot catch-up waits for a scheduled snapshot that holds the lock, and a failed rerun throws", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    const refreshLock = await import("../src/lib/refresh-lock.js");
    const held = await refreshLock.acquireRefreshLock({
      job: "scheduler:snapshot",
      lockDir: path.join(lockRoot, "scheduler-snapshot.lock"),
      heartbeatMs: 0
    });
    let backups = 0;
    try {
      const skipped = await runSnapshotCatchUp(db, "/unused/lp.db", {
        lockRoot,
        nowMs: catchUpNow,
        logger: catchUpLogger(events),
        run: async () => {
          backups += 1;
        }
      });
      assert.equal(skipped.outcome, "skipped-lock-busy");
      assert.equal(backups, 0);
      assert.equal(events[0]?.event, "catch_up_skip");
      assert.equal(events[0]?.reason, "scheduled_run_in_progress");
      assert.equal((events[0]?.lock_owner as { job?: string } | undefined)?.job, "scheduler:snapshot");
    } finally {
      held.release();
    }

    await assert.rejects(
      runSnapshotCatchUp(db, "/unused/lp.db", {
        lockRoot,
        nowMs: catchUpNow,
        run: async () => {
          throw new Error("backup of /app/data/lp.db failed: database or disk is full (SQLITE_FULL)");
        }
      }),
      /SQLITE_FULL/
    );
    assert.equal(fs.existsSync(path.join(lockRoot, "scheduler-snapshot.lock")), false, "the lock is released after a failure");
  });
});

test("snapshot catch-up reports a backup whose lock another process took over while it ran as failed", async () => {
  await withCatchUpFixture(async ({ db, lockRoot }) => {
    const lockDir = path.join(lockRoot, "scheduler-snapshot.lock");
    let backups = 0;
    await withLockLossCapture(async (waitForLockLost) => {
      await assert.rejects(
        runSnapshotCatchUp(db, "/unused/lp.db", {
          lockRoot,
          nowMs: catchUpNow,
          lockHeartbeatMs: 10,
          run: async () => {
            backups += 1;
            takeOverLockAsAnotherProcess(lockDir, "manual:snapshot");
            await waitForLockLost();
          }
        }),
        RefreshLockLostError
      );
    });
    assert.equal(backups, 1);
    const onDisk = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")) as { token: string };
    assert.equal(onDisk.token, "other-process");
  });
});

test("fetcher catch-up, startup warmup and debounced compute report a run whose lock another process took over as failed", async () => {
  // Before, only safeCron and the snapshot catch-up checked lock.lost: these three logged the
  // loss on stderr and scheduler.log recorded the run as a success.
  await withCatchUpFixture(async ({ db, lockRoot }) => {
    const calls: string[] = [];
    insertHealthyDailyFetchers(db);
    setFetcherStatus(db, "esi-lp", "2026-12-02T12:10:00.000Z", "2026-12-03T12:09:40.000Z");
    setFetcherStatus(db, "esi-history", "2026-12-01T12:30:00.000Z", "2026-12-03T12:17:30.000Z");
    const lpLock = path.join(lockRoot, "scheduler-esi-lp.lock");
    await withLockLossCapture(async (waitForLockLost) => {
      await assert.rejects(
        runFetcherCatchUp(db, {
          lockRoot,
          nowMs: catchUpNow,
          lockHeartbeatMs: 10,
          runners: {
            ...recordingRunners(calls),
            "esi-lp": async () => {
              calls.push("esi-lp");
              takeOverLockAsAnotherProcess(lpLock, "manual:fetch-lp");
              await waitForLockLost();
              return 1;
            }
          }
        }),
        /scheduler:fetcher-catch-up:esi-lp was taken over or removed while the job ran/
      );
    });
    assert.deepEqual(calls, ["esi-lp", "esi-history"], "the other due fetchers still run");
    assert.equal((JSON.parse(fs.readFileSync(path.join(lpLock, "owner.json"), "utf8")) as { token: string }).token, "other-process");
  });

  await withCatchUpFixture(async ({ db, lockRoot }) => {
    const now = "2026-12-03T14:25:30.000Z";
    insertSdeReadyRows(db, now);
    insertPriceReadyRows(db, now);
    insertHistoryReadyRows(db, now);
    insertAdjustedPriceReadyRows(db, now);
    insertCalcReadyRows(db, now);
    for (const name of ["esi-prices-cold", "esi-prices-hot", "esi-adjusted-prices", "esi-history"]) insertFetcherSuccess(db, name, now);
    const lpLock = path.join(lockRoot, "scheduler-esi-lp.lock");
    let computes = 0;
    await withLockLossCapture(async (waitForLockLost) => {
      await assert.rejects(
        scheduler.runStartupWarmup(db, {
          lockRoot,
          nowMs: Date.parse(now),
          lockHeartbeatMs: 10,
          deps: {
            importSde: async () => ({}),
            fetchLpOffers: async () => {
              takeOverLockAsAnotherProcess(lpLock, "scheduler:esi-lp");
              await waitForLockLost();
              return 1;
            },
            fetchPrices: async () => 0,
            fetchAdjustedPrices: async () => 0,
            fetchHistory: async () => 0,
            recomputeAndPersist: () => {
              computes += 1;
              return 1;
            }
          }
        }),
        /scheduler:startup-warmup:esi-lp was taken over or removed while the job ran/
      );
    });
    assert.equal(computes, 0, "the warmup stops at the failed fetch");
  });

  await withCatchUpFixture(async ({ db, lockRoot }) => {
    const lockDir = path.join(lockRoot, "scheduler-compute-debounced.lock");
    markComputeDirty(db, "esi-lp", new Date("2026-12-03T14:00:00.000Z"));
    await withLockLossCapture(async (waitForLockLost) => {
      await assert.rejects(
        scheduler.runDebouncedCompute(db, {
          debounceMs: 30_000,
          lockDir,
          nowMs: catchUpNow,
          lockHeartbeatMs: 10,
          recomputeAndPersist: async () => {
            takeOverLockAsAnotherProcess(lockDir, "manual:compute");
            await waitForLockLost();
            return 7;
          }
        }),
        /scheduler:compute-debounced was taken over or removed while the job ran/
      );
    });
    assert.ok(readComputeDirty(db), "compute stays marked dirty, so the next run computes again");
  });
});

test("hourly catch-up still takes a due backup when a fetcher catch-up throws, and reports the first error", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    const calls: string[] = [];
    let backupAttempts = 0;
    insertHealthyDailyFetchers(db);
    // esi-lp failed at 12:09 and ESI still answers 504; no backup has been recorded yet.
    setFetcherStatus(db, "esi-lp", "2026-12-02T12:10:00.000Z", "2026-12-03T12:09:30.000Z");
    const failingLp = recordingRunners(calls, { "esi-lp": new Error("ESI 504") });
    const okBackup = async (): Promise<void> => {
      backupAttempts += 1;
    };
    const failingBackup = async (): Promise<void> => {
      backupAttempts += 1;
      throw new Error("backup of lp.db failed: database or disk is full (SQLITE_FULL)");
    };
    // Today's SDE check succeeded, so the SDE catch-up has nothing to do here.
    setSdeRefreshStatus(db, { last_success_at: "2026-12-03T12:03:00.412Z" });
    const catchUp = (runners: ReturnType<typeof recordingRunners>, snapshotRun: () => Promise<void>) =>
      runHourlyCatchUp(db, "/unused/lp.db", {
        lockRoot,
        nowMs: catchUpNow,
        logger: catchUpLogger(events),
        fetcherRunners: runners,
        snapshotRun,
        sdeRefreshRun: async () => assert.fail("the SDE check is up to date")
      });

    await assert.rejects(catchUp(failingLp, okBackup), /ESI 504/);
    assert.deepEqual(calls, ["esi-lp"]);
    assert.equal(backupAttempts, 1, "the backup catch-up ran after the fetcher catch-up threw");
    assert.deepEqual(
      events.map((event) => [event.event, event.fetcher]),
      [
        ["catch_up_run", "esi-lp"],
        ["catch_up_run", "snapshot"]
      ]
    );

    // Both fail: the fetcher's error, the first one, is the one reported; the backup's is logged.
    await assert.rejects(catchUp(failingLp, failingBackup), /ESI 504/);
    assert.equal(backupAttempts, 2);
    const backupFailure = events.find((event) => event.event === "catch_up_failed");
    assert.equal(backupFailure?.fetcher, "snapshot");
    assert.match(String(backupFailure?.error), /SQLITE_FULL/);

    // Only the backup fails: its error is reported.
    setFetcherStatus(db, "esi-lp", "2026-12-03T13:25:10.000Z", null);
    await assert.rejects(catchUp(recordingRunners(calls), failingBackup), /SQLITE_FULL/);
    assert.equal(backupAttempts, 3);

    // Nothing due: both results come back.
    setBackupStatus(db, "2026-12-03T11:51:03.000Z", null);
    const quiet = await catchUp(recordingRunners(calls), okBackup);
    assert.deepEqual(quiet.fetchers, []);
    assert.equal(quiet.snapshot.outcome, "not-due");
    assert.equal(quiet.sdeRefresh.outcome, "not-due");
    assert.equal(backupAttempts, 3);
  });
});

// --- The SDE check: its kv sde_refresh_status record and its catch-up ---

function setSdeRefreshStatus(db: Database.Database, overrides: Partial<SdeRefreshStatus>): void {
  const status: SdeRefreshStatus = {
    last_attempt_at: "2026-12-03T12:03:00.012Z",
    finished_at: "2026-12-03T12:03:00.412Z",
    outcome: "current",
    last_success_at: "2026-12-03T12:03:00.412Z",
    last_error_at: null,
    last_error: null,
    error_stage: null,
    latest_build: 3772124,
    imported_build: 3772124,
    duration_ms: 400,
    ...overrides
  };
  db.prepare("INSERT INTO kv(key, value) VALUES('sde_refresh_status', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(
    JSON.stringify(status)
  );
}

/** The SDE import production had on 2026-12-03, recorded by the current importer. */
function insertCurrentSdeImport(db: Database.Database, build = 3772124): void {
  db.prepare(`
    INSERT INTO source_imports(source, build_number, release_date, archive_url, imported_at, metadata_json)
    VALUES ('ccp-jsonl-sde', ?, '2026-12-02T11:06:48Z', ?, '2026-12-02T11:35:03.217Z', ?)
  `).run(
    build,
    `https://developers.eveonline.com/static-data/tranquility/eve-online-static-data-${build}-jsonl.zip`,
    JSON.stringify({ _key: "sde", buildNumber: build, releaseDate: "2026-12-02T11:06:48Z", importerVersion: sdeImporterVersion })
  );
}

test("the SDE refresh job records a success and a failure in kv sde_refresh_status", async () => {
  const db = memoryDb();
  try {
    insertCurrentSdeImport(db);
    const current: SdeRefreshResult = {
      imported: false,
      build: 3772124,
      previousBuild: 3772124,
      latestBuild: 3772124,
      downloaded: false,
      pruned: []
    };
    await scheduler.runSdeRefreshJob(db, {}, async () => current);
    const success = readSdeRefreshStatus(db);
    assert.ok(success);
    assert.equal(success.outcome, "current");
    assert.equal(success.latest_build, 3772124);
    assert.equal(success.imported_build, 3772124);
    assert.equal(success.last_error_at, null);
    assert.equal(success.error_stage, null);
    assert.equal(success.last_success_at, success.finished_at);
    assert.ok(Date.parse(success.last_attempt_at) <= Date.parse(success.finished_at));

    // CCP unreachable: the refresh fails at the download stage, after the HEAD read build 3790001.
    const offline = new SdeRefreshError(
      "download",
      3790001,
      new Error("Failed to download SDE JSONL archive from https://developers.eveonline.com/static-data/eve-online-static-data-latest-jsonl.zip: fetch failed")
    );
    await assert.rejects(
      scheduler.runSdeRefreshJob(db, {}, async () => {
        throw offline;
      }),
      (error) => error === offline
    );
    const failed = readSdeRefreshStatus(db);
    assert.ok(failed);
    assert.equal(failed.outcome, "failed");
    assert.equal(failed.error_stage, "download");
    assert.equal(failed.latest_build, 3790001);
    assert.equal(failed.imported_build, 3772124, "the imported build stays in use");
    assert.match(failed.last_error ?? "", /fetch failed$/);
    assert.equal(failed.last_success_at, success.last_success_at, "a failure keeps the last success");
    assert.equal(failed.last_error_at, failed.finished_at);

    // An error refreshSde did not classify counts as local: the catch-up does not repeat it hourly.
    await assert.rejects(
      scheduler.runSdeRefreshJob(db, {}, async () => {
        throw new Error("SQLITE_FULL: database or disk is full");
      }),
      /SQLITE_FULL/
    );
    assert.equal(readSdeRefreshStatus(db)?.error_stage, "import");
    assert.equal(readSdeRefreshStatus(db)?.latest_build, null);

    // The next success clears the failure.
    await scheduler.runSdeRefreshJob(db, {}, async () => ({ ...current, imported: true, build: 3790001, latestBuild: 3790001, downloaded: true }));
    const imported = readSdeRefreshStatus(db);
    assert.equal(imported?.outcome, "imported");
    assert.equal(imported?.imported_build, 3790001);
    assert.equal(imported?.last_error, null);
  } finally {
    db.close();
  }
});

test("SDE catch-up: the first :25 after the upgrade runs one check, a HEAD only when the build is current", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    insertCurrentSdeImport(db);
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-catch-up-cache-"));
    const methods: string[] = [];
    const headOnly = (async (_url: string, init?: RequestInit) => {
      methods.push(init?.method ?? "GET");
      if (init?.method !== "HEAD") throw new Error("test: a current build must not be downloaded");
      return { url: "https://developers.eveonline.com/static-data/tranquility/eve-online-static-data-3772124-jsonl.zip", ok: true };
    }) as unknown as typeof fetch;
    const run = () => scheduler.runSdeRefreshJob(db, {}, (target) => refreshSde(target, { fetchImpl: headOnly, cacheDir }));
    try {
      // No record yet: the deploy's first catch-up (15:25 here) checks once.
      const first = await runSdeRefreshCatchUp(db, { lockRoot, nowMs: Date.parse("2026-12-03T15:25:00.000Z"), logger: catchUpLogger(events), run });
      assert.deepEqual([first.decision.reason, first.outcome], ["never-succeeded", "ran"]);
      assert.deepEqual(methods, ["HEAD"]);
      assert.equal(readSdeRefreshStatus(db)?.outcome, "current");

      // The check is recorded: later catch-ups leave it alone until the next 12:03 slot passes.
      const second = await runSdeRefreshCatchUp(db, { lockRoot, nowMs: Date.parse("2026-12-03T16:25:00.000Z"), run });
      assert.deepEqual([second.decision.reason, second.outcome], ["up-to-date", "not-due"]);
      assert.deepEqual(methods, ["HEAD"]);
      assert.deepEqual(events.map((event) => [event.event, event.fetcher, event.due]), [["catch_up_run", "sde-refresh", "never-succeeded"]]);
    } finally {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
});

test("SDE catch-up retries a failed download hourly, leaves a refused import to the next slot, and waits for a running scheduled check", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    let runs = 0;
    const run = async (): Promise<void> => {
      runs += 1;
    };
    const catchUp = () => runSdeRefreshCatchUp(db, { lockRoot, nowMs: catchUpNow, logger: catchUpLogger(events), run });

    setSdeRefreshStatus(db, {
      outcome: "failed",
      last_success_at: "2026-12-02T12:03:00.412Z",
      last_error_at: "2026-12-03T12:03:31.000Z",
      last_error: "Failed to download SDE JSONL archive from https://developers.eveonline.com/static-data/eve-online-static-data-latest-jsonl.zip: fetch failed",
      error_stage: "download"
    });
    assert.deepEqual([(await catchUp()).decision.reason, runs], ["last-run-failed", 1]);

    setSdeRefreshStatus(db, {
      outcome: "failed",
      last_success_at: "2026-12-02T12:03:00.412Z",
      last_error_at: "2026-12-03T12:03:04.000Z",
      last_error: "factions.jsonl has no rows; refusing to import an SDE without faction names",
      error_stage: "import"
    });
    assert.deepEqual([(await catchUp()).outcome, runs], ["not-due", 1]);

    // The 12:03 run is still going (or a slot was missed and it runs now): the catch-up does not
    // start a second one, and the log reads it as running.
    setSdeRefreshStatus(db, { last_success_at: "2026-12-02T12:03:00.412Z" });
    const refreshLock = await import("../src/lib/refresh-lock.js");
    const held = await refreshLock.acquireRefreshLock({
      job: "scheduler:sde-refresh",
      lockDir: path.join(lockRoot, "scheduler-sde-refresh.lock"),
      heartbeatMs: 0
    });
    try {
      assert.deepEqual([(await catchUp()).outcome, runs], ["skipped-lock-busy", 1]);
    } finally {
      held.release();
    }
    assert.deepEqual([(await catchUp()).decision.reason, runs], ["missed-slot", 2]);

    assert.deepEqual(
      events.map((event) => [event.event, event.fetcher, event.reason ?? null, event.due ?? null]),
      [
        ["catch_up_run", "sde-refresh", null, "last-run-failed"],
        ["catch_up_skip", "sde-refresh", "scheduled_run_in_progress", null],
        ["catch_up_run", "sde-refresh", null, "missed-slot"]
      ]
    );
  });
});

test("npm run refresh-sde takes the sde-refresh lock: it waits for a running check, and the catch-up skips while it runs", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    insertCurrentSdeImport(db);
    const current: SdeRefreshResult = {
      imported: false,
      build: 3772124,
      previousBuild: 3772124,
      latestBuild: 3772124,
      downloaded: false,
      pruned: []
    };
    let refreshes = 0;

    // The 12:03 run (or its catch-up) holds the lock: the CLI gives up after waitMs, naming the
    // holder, without running a second refresh or writing the record.
    const held = await acquireRefreshLock({
      job: "scheduler:sde-refresh",
      lockDir: path.join(lockRoot, "scheduler-sde-refresh.lock"),
      heartbeatMs: 0
    });
    try {
      await assert.rejects(
        scheduler.runCliSdeRefresh(db, {
          lockRoot,
          waitMs: 60,
          pollMs: 25,
          refresh: async () => {
            refreshes += 1;
            return current;
          }
        }),
        (error) => error instanceof RefreshLockBusyError && error.owner?.job === "scheduler:sde-refresh"
      );
    } finally {
      held.release();
    }
    assert.equal(refreshes, 0);
    assert.equal(readSdeRefreshStatus(db), null);

    // The lock is free: the CLI runs and records the check. A catch-up that comes due while it runs
    // (no record yet) skips instead of starting a second refresh.
    let duringCli: Awaited<ReturnType<typeof runSdeRefreshCatchUp>> | undefined;
    const result = await scheduler.runCliSdeRefresh(db, {
      lockRoot,
      waitMs: 0,
      refresh: async () => {
        refreshes += 1;
        duringCli = await runSdeRefreshCatchUp(db, {
          lockRoot,
          nowMs: catchUpNow,
          logger: catchUpLogger(events),
          run: async () => assert.fail("the catch-up must not refresh while the CLI holds the lock")
        });
        return current;
      }
    });
    assert.deepEqual(result, current);
    assert.equal(refreshes, 1);
    assert.deepEqual([duringCli?.decision.reason, duringCli?.outcome], ["never-succeeded", "skipped-lock-busy"]);
    assert.equal(readSdeRefreshStatus(db)?.outcome, "current");
    assert.deepEqual(
      events.map((event) => [event.event, event.fetcher, event.reason, event.due, (event.lock_owner as { job?: string } | null)?.job]),
      [["catch_up_skip", "sde-refresh", "refresh_lock_busy", "never-succeeded", "manual:refresh-sde"]]
    );

    // Released: the next catch-up finds today's check recorded and has nothing to do.
    const recordedMs = Date.parse(readSdeRefreshStatus(db)?.finished_at ?? "");
    const after = await runSdeRefreshCatchUp(db, { lockRoot, nowMs: recordedMs, run: async () => assert.fail("up to date") });
    assert.equal(after.outcome, "not-due");
  });
});

test("hourly catch-up runs a due SDE check after the fetchers and the backup, also when a fetcher catch-up throws", async () => {
  await withCatchUpFixture(async ({ db, lockRoot, events }) => {
    const calls: string[] = [];
    insertHealthyDailyFetchers(db);
    setFetcherStatus(db, "esi-lp", "2026-12-02T12:10:00.000Z", "2026-12-03T12:09:30.000Z");
    setBackupStatus(db, "2026-12-03T11:51:03.000Z", null);
    let checks = 0;
    await assert.rejects(
      runHourlyCatchUp(db, "/unused/lp.db", {
        lockRoot,
        nowMs: catchUpNow,
        logger: catchUpLogger(events),
        fetcherRunners: recordingRunners(calls, { "esi-lp": new Error("ESI 504") }),
        snapshotRun: async () => assert.fail("the backup is current"),
        sdeRefreshRun: async () => {
          checks += 1;
          throw new SdeRefreshError("download", null, new Error("fetch failed"));
        }
      }),
      /ESI 504/
    );
    assert.equal(checks, 1);
    assert.deepEqual(
      events.map((event) => [event.event, event.fetcher]),
      [
        ["catch_up_run", "esi-lp"],
        ["catch_up_run", "sde-refresh"],
        ["catch_up_failed", "sde-refresh"]
      ]
    );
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
