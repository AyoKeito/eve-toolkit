import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { registerHealthRoutes } from "../src/api/health.js";
import { registerRefreshRoutes } from "../src/api/refresh.js";
import {
  ensureMarketSnapshot,
  getMarketSnapshot,
  marketSnapshotIsFresh,
  MarketSnapshotWarmer,
  registerMarketSnapshotWarmer
} from "../src/calc/market-snapshot.js";
import {
  recomputeAndPersist,
  runRecompute,
  unpacedRecomputeControl,
  waitForPendingCloudflarePurge,
  type RecomputeControl
} from "../src/calc/offer-persist.js";
import { listOfferCalcs } from "../src/calc/offer-list.js";
import type { OfferQuery } from "../src/calc/offer-types.js";
import { offerSearchFtsSql, schemaObjectExists, walAutocheckpointPages, type Db } from "../src/db.js";
import { computeLockDir, RecomputeRunner, runCliRecompute, type RecomputeRunnerOptions } from "../src/jobs/recompute.js";
import {
  RecomputeStoppedError,
  startRecomputeWorker,
  type RecomputeWorkerResult,
  type RecomputeWorkerRun,
  type StartRecomputeWorkerOptions
} from "../src/jobs/recompute-worker.js";
import { runDebouncedCompute, runStartupWarmup } from "../src/jobs/scheduler.js";
import { readLastCloudflarePurge } from "../src/lib/cloudflare-purge.js";
import {
  bumpSnapshotDataVersion,
  currentComputeGeneration,
  markComputeDirty,
  readComputeDirty,
  readKvString,
  writeKv
} from "../src/lib/compute-generation.js";
import { computeFailed, readComputeStatus } from "../src/lib/compute-status.js";
import { lockOwnerFile } from "../src/lib/lock-dir.js";
import { RefreshLockBusyError, tryAcquireRefreshLock, type RefreshLockHandle } from "../src/lib/refresh-lock.js";
import { fixtureDatabaseFile, type FixtureDatabase } from "./recompute-fixture.js";
import { captureConsole } from "./test-output.js";

/*
 * The recompute on a real worker thread (jobs/recompute-worker.ts) against the two-corporation
 * production slice in recompute-fixture-3772124.json. Each test that needs the worker part-way
 * through a run holds it at one of its two lock checks (before the first write, before
 * publishing): the worker waits there for the answer, holding no write lock.
 */

interface LogEntry {
  level: "warn" | "error" | "info";
  details: Record<string, unknown>;
  message: string;
}

function recordingLogger(): { entries: LogEntry[]; warn: RecomputeRunnerOptions["logger"]["warn"]; error: RecomputeRunnerOptions["logger"]["error"] } {
  const entries: LogEntry[] = [];
  return {
    entries,
    warn: (details, message) => entries.push({ level: "warn", details, message }),
    error: (details, message) => entries.push({ level: "error", details, message })
  };
}

async function acquireComputeLock(lockRoot: string): Promise<RefreshLockHandle> {
  const result = await tryAcquireRefreshLock({ job: "test:compute", lockDir: computeLockDir(lockRoot) });
  assert.ok(result.acquired, "the compute lock is free");
  return result.lock;
}

/** Another process takes the compute lock over (its owner.json names another token). */
function takeOverComputeLock(lockRoot: string): void {
  const ownerPath = path.join(computeLockDir(lockRoot), lockOwnerFile);
  const owner = JSON.parse(fs.readFileSync(ownerPath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(ownerPath, `${JSON.stringify({ ...owner, token: "another-process", job: "manual:compute" })}\n`);
}

type Stage = "write" | "publish";

/**
 * startRecomputeWorker with its two lock checks held until the test lets them through. `atStage`
 * runs when the worker asks (it is then waiting, between transactions); its result is the check's
 * answer when it returns a boolean, otherwise the real check runs.
 */
function gatedWorker(atStage: (stage: Stage, run: RecomputeWorkerRun) => Promise<boolean | void> | boolean | void): {
  startWorker: NonNullable<RecomputeRunnerOptions["startWorker"]>;
  starts: () => number;
} {
  let starts = 0;
  return {
    starts: () => starts,
    startWorker: (dbPath: string, options: StartRecomputeWorkerOptions) => {
      starts += 1;
      const run: RecomputeWorkerRun = startRecomputeWorker(dbPath, {
        ...options,
        verify: async (stage) => {
          const answer = await atStage(stage, run);
          return typeof answer === "boolean" ? answer : options.verify(stage);
        }
      });
      return run;
    }
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/**
 * Every entry of the offer search index: each term with the document (offer_id), column and
 * position it occurs at. The index is contentless (content=''), so selecting its columns returns
 * NULL; fts5vocab reads the index itself.
 */
function searchIndexEntries(db: Db): unknown[] {
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.offer_search_terms USING fts5vocab(main, offer_search_fts, instance)");
  return db.prepare("SELECT term, doc, col, offset FROM temp.offer_search_terms ORDER BY term, doc, col, offset").all();
}

/** Everything a recompute publishes, without the times it ran at. */
function publishedState(db: Db) {
  return {
    generation: currentComputeGeneration(db),
    calc: (db.prepare("SELECT * FROM calc ORDER BY offer_id").all() as Array<Record<string, unknown>>).map(({ computed_at: _computedAt, ...row }) => row),
    search: searchIndexEntries(db),
    responses: db.prepare("SELECT cache_key, generation, content_type, body, body_brotli, etag FROM response_cache ORDER BY cache_key").all(),
    hot: db.prepare("SELECT type_id, rank_hot FROM prices WHERE rank_hot IS NOT NULL ORDER BY type_id").all()
  };
}

async function healthOf(db: Db): Promise<{ issues: string[]; last_full_compute: string | null; compute: Record<string, unknown> | null }> {
  const app = Fastify();
  await registerHealthRoutes(app, db);
  try {
    return (await app.inject("/api/health")).json();
  } finally {
    await app.close();
  }
}

/**
 * WAL frames not yet copied into the database file: mxFrame of the WAL-index header minus
 * nBackfill of its checkpoint info (the -shm file; https://www.sqlite.org/walformat.html). The
 * next commit that checkpoints has to copy these.
 */
function walFramesNotCheckpointed(dbPath: string): number {
  const header = Buffer.alloc(136);
  const fd = fs.openSync(`${dbPath}-shm`, "r");
  try {
    fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return header.readUInt32LE(16) - header.readUInt32LE(96);
}

function withFixture(body: (fixture: FixtureDatabase, t: TestContext) => Promise<void>): (t: TestContext) => Promise<void> {
  return async (t) => {
    const fixture = fixtureDatabaseFile();
    try {
      await body(fixture, t);
    } finally {
      fixture.cleanup();
    }
  };
}

const longAgo = new Date(Date.now() - 10 * 60_000);

test("a recompute on the worker publishes exactly what the in-process recompute publishes from the same data", async () => {
  const inProcess = fixtureDatabaseFile();
  const onWorker = fixtureDatabaseFile();
  try {
    recomputeAndPersist(inProcess.db, { trigger: "test" });
    const lock = await acquireComputeLock(onWorker.dir);
    const runner = new RecomputeRunner({ db: onWorker.db, dbPath: onWorker.dbPath, logger: recordingLogger() });
    try {
      await runner.run({ trigger: "test", lock });
    } finally {
      lock.release();
    }
    const expected = publishedState(inProcess.db);
    assert.ok(expected.calc.length >= 60, "every fixture offer has a calc row");
    assert.ok(expected.responses.length > 0 && expected.hot.length > 0);
    // Every calc row is a document of the index, with its offer, corporation and product names.
    const documents = new Set(expected.search.map((entry) => (entry as { doc: number }).doc));
    assert.deepEqual([...documents].sort((a, b) => a - b), expected.calc.map((row) => row.offer_id));
    assert.deepEqual(new Set(expected.search.map((entry) => (entry as { col: string }).col)), new Set(["offer_name", "corp_name", "product_names"]));
    assert.deepEqual(publishedState(onWorker.db), expected);
  } finally {
    inProcess.cleanup();
    onWorker.cleanup();
  }
});

test(
  "the HTTP thread answers requests and commits its writes while the worker computes, at both of the worker's lock checks",
  withFixture(async ({ db, dbPath, dir }) => {
    const app = Fastify();
    await registerHealthRoutes(app, db);
    const seen: Array<{ stage: Stage; status: number; wrote: boolean; pending: boolean; autocheckpoint: number }> = [];
    let settled = false;
    const { startWorker } = gatedWorker(async (stage) => {
      const response = await app.inject("/api/health");
      // A write of the HTTP thread's own (a fetcher's commit) goes through at once.
      db.prepare("UPDATE prices SET updated_at = updated_at WHERE type_id = (SELECT MIN(type_id) FROM prices)").run();
      seen.push({ stage, status: response.statusCode, wrote: true, pending: !settled, autocheckpoint: db.pragma("wal_autocheckpoint", { simple: true }) as number });
    });
    const lock = await acquireComputeLock(dir);
    const runner = new RecomputeRunner({ db, dbPath, logger: recordingLogger(), startWorker });
    try {
      const run = runner.run({ trigger: "test", lock }).finally(() => {
        settled = true;
      });
      assert.equal(runner.running, true);
      await run;
    } finally {
      lock.release();
      await app.close();
    }
    // While the worker writes, the HTTP thread's commits do not checkpoint (copy the worker's
    // frames and fsync on this thread); afterwards they do again.
    assert.deepEqual(seen, [
      { stage: "write", status: 200, wrote: true, pending: true, autocheckpoint: 0 },
      { stage: "publish", status: 200, wrote: true, pending: true, autocheckpoint: 0 }
    ]);
    assert.equal(currentComputeGeneration(db), 1);
    assert.equal(runner.running, false);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), walAutocheckpointPages);
  })
);

test(
  "a mark of compute dirty during a run survives it, and the next compute-debounced tick computes again",
  withFixture(async ({ db, dbPath, dir }) => {
    markComputeDirty(db, "esi-lp", longAgo);
    let runs = 0;
    const { startWorker } = gatedWorker((stage) => {
      if (stage === "write") runs += 1;
      // A fetcher finishes while the first run computes.
      if (stage === "write" && runs === 1) markComputeDirty(db, "esi-prices-hot", longAgo);
    });
    const runner = new RecomputeRunner({ db, dbPath, logger: recordingLogger(), startWorker });
    const tick = () =>
      runDebouncedCompute(db, { debounceMs: 0, lockDir: computeLockDir(dir), recomputeAndPersist: async (_db, context) => (await runner.run(context)).rows });

    assert.ok((await tick()) !== null);
    assert.equal(currentComputeGeneration(db), 1);
    assert.equal(readKvString(db, "compute_dirty_reason"), "esi-prices-hot", "the in-flight run did not clear the newer mark");

    assert.ok((await tick()) !== null, "the next tick computes");
    assert.equal(currentComputeGeneration(db), 2);
    assert.equal(readComputeStatus(db)?.last_trigger, "esi-prices-hot");
    assert.equal(readComputeDirty(db), null);
  })
);

for (const stage of ["write", "publish"] as const) {
  test(
    `a compute lock lost before the ${stage === "write" ? "first write" : "publish"} publishes nothing, is recorded as failed and leaves compute dirty`,
    withFixture(async ({ db, dbPath, dir }, t) => {
      const errors = captureConsole(t, "error");
      markComputeDirty(db, "esi-lp", longAgo);
      const { startWorker } = gatedWorker((at) => {
        if (at === stage) takeOverComputeLock(dir);
      });
      const logger = recordingLogger();
      const runner = new RecomputeRunner({ db, dbPath, logger, startWorker });
      await assert.rejects(
        runDebouncedCompute(db, { debounceMs: 0, lockDir: computeLockDir(dir), recomputeAndPersist: async (_db, context) => (await runner.run(context)).rows }),
        (error: unknown) => error instanceof RecomputeStoppedError && error.reason === "lock-lost"
      );

      assert.equal(currentComputeGeneration(db), 0, "nothing published");
      assert.equal((db.prepare("SELECT COUNT(*) FROM response_cache").pluck().get() as number), 0);
      // Stopped before the first write: no calc row. Stopped before publishing: the calc rows it
      // wrote stay (each whole); the materialized lists, the generation and the status do not move.
      const calcRows = db.prepare("SELECT COUNT(*) FROM calc").pluck().get() as number;
      if (stage === "write") assert.equal(calcRows, 0);
      else assert.ok(calcRows > 0);
      assert.equal(readKvString(db, "compute_dirty_reason"), "esi-lp", "compute stays dirty");
      const status = readComputeStatus(db);
      assert.equal(status?.last_success_at, null);
      assert.match(status?.last_error ?? "", /lock-lost/);
      assert.equal(logger.entries.length, 1);
      assert.equal(logger.entries[0]?.level, "error");
      assert.ok(logger.entries[0]?.details.err instanceof RecomputeStoppedError);
      assert.ok((await healthOf(db)).issues.includes("compute_failed"));
      // The compute lock logs the takeover once, naming the job that took it.
      assert.deepEqual(errors.events(), [
        {
          component: "refresh-lock",
          event: "lock_lost",
          reason: "taken-over",
          job: "scheduler:compute-debounced",
          lock_dir: computeLockDir(dir),
          current_owner: { job: "manual:compute", pid: process.pid, hostname: os.hostname() }
        }
      ]);
    })
  );
}

test(
  "a worker that throws is logged under err, shows in /api/health and leaves compute dirty; nothing retries until the next tick, which succeeds",
  withFixture(async ({ db, dbPath, dir }) => {
    markComputeDirty(db, "esi-lp", longAgo);
    const logger = recordingLogger();
    const failing = gatedWorker(() => undefined);
    const tick = (runner: RecomputeRunner) =>
      runDebouncedCompute(db, { debounceMs: 0, lockDir: computeLockDir(dir), recomputeAndPersist: async (_db, context) => (await runner.run(context)).rows });

    await assert.rejects(tick(new RecomputeRunner({ db, dbPath, logger, startWorker: failing.startWorker, failWith: "calc exploded" })), /calc exploded/);
    assert.equal(failing.starts(), 1, "the runner does not retry by itself");
    assert.equal(logger.entries.length, 1);
    assert.match(String((logger.entries[0]?.details.err as Error).message), /calc exploded/);
    assert.equal(readKvString(db, "compute_dirty_reason"), "esi-lp");
    const failed = await healthOf(db);
    assert.ok(failed.issues.includes("compute_failed"));
    assert.match(String(failed.compute?.last_error), /calc exploded/);
    assert.equal(failed.last_full_compute, null);

    // The next tick, with a worker that does not fail.
    assert.ok((await tick(new RecomputeRunner({ db, dbPath, logger: recordingLogger() }))) !== null);
    const recovered = await healthOf(db);
    assert.equal(recovered.issues.includes("compute_failed"), false);
    assert.equal(recovered.compute?.last_error, null);
    assert.equal(typeof recovered.last_full_compute, "string");
    assert.equal(readComputeDirty(db), null);
  })
);

test(
  "a worker killed mid-run is recorded as a failed recompute with nothing published",
  withFixture(async ({ db, dbPath, dir }) => {
    const { startWorker } = gatedWorker(async (stage, run) => {
      if (stage === "publish") await run.terminate();
    });
    const logger = recordingLogger();
    const runner = new RecomputeRunner({ db, dbPath, logger, startWorker });
    const lock = await acquireComputeLock(dir);
    try {
      await assert.rejects(runner.run({ trigger: "test", lock }), /recompute worker exited with code 1 before reporting a result/);
    } finally {
      lock.release();
    }
    assert.equal(currentComputeGeneration(db), 0);
    assert.match(readComputeStatus(db)?.last_error ?? "", /exited with code 1/);
    assert.equal(logger.entries[0]?.level, "error");
    assert.equal(db.prepare("PRAGMA quick_check").pluck().get(), "ok");
  })
);

test(
  "shutdown stops a worker that waits for the write lock behind another process, leaves the database consistent and records no failure",
  { timeout: 30_000 },
  withFixture(async ({ db, dbPath, dir }) => {
    markComputeDirty(db, "esi-lp", longAgo);
    // Another process (a CLI import) holds the write lock for the whole test.
    const otherProcess = new Database(dbPath);
    otherProcess.exec("BEGIN IMMEDIATE");
    const passedWriteCheck = deferred();
    const { startWorker } = gatedWorker((stage) => {
      if (stage === "write") passedWriteCheck.resolve();
    });
    const logger = recordingLogger();
    const runner = new RecomputeRunner({ db, dbPath, logger, startWorker });
    const lock = await acquireComputeLock(dir);
    try {
      const run = runner.run({ trigger: "test", lock });
      await passedWriteCheck.promise;
      // The worker now waits for the write lock, which the other connection never gives up.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await runner.close();
      // close() returned while the other process still holds the lock: the worker was not stuck
      // in a 60-second busy wait.
      assert.equal(otherProcess.inTransaction, true);
      await assert.rejects(run, (error: unknown) => error instanceof RecomputeStoppedError && error.reason === "shutdown");
    } finally {
      otherProcess.exec("ROLLBACK");
      otherProcess.close();
      lock.release();
    }
    assert.equal(currentComputeGeneration(db), 0);
    assert.equal(db.prepare("SELECT COUNT(*) FROM calc").pluck().get(), 0);
    assert.equal(db.prepare("PRAGMA quick_check").pluck().get(), "ok");
    assert.equal(readComputeStatus(db), null, "a shutdown is not a failed recompute");
    assert.equal(readKvString(db, "compute_dirty_reason"), "esi-lp");
    assert.deepEqual(
      logger.entries.map((entry) => entry.level),
      ["warn"]
    );
    await assert.rejects(runner.run({ trigger: "test", lock }), /runner is closed/);
  })
);

test(
  "paced writes give the write lock back between transactions",
  withFixture(async ({ db, dbPath }) => {
    const probe = new Database(dbPath);
    probe.pragma("busy_timeout = 0");
    let pauses = 0;
    const control: RecomputeControl = {
      ...unpacedRecomputeControl,
      writeBudgetMs: 0,
      pauseBetweenWrites() {
        pauses += 1;
        // Throws SQLITE_BUSY if the run still held the write lock.
        probe.exec("BEGIN IMMEDIATE");
        probe.exec("ROLLBACK");
      }
    };
    try {
      const result = runRecompute(db, { trigger: "test", control });
      assert.ok(result.rowsWritten > 0);
      // One calc row per transaction, the search index one document per transaction, then the
      // publish. A pause (and a successful probe) between every two of the paced ones.
      assert.ok(result.writeTransactions > result.rowsWritten);
      assert.ok(pauses >= result.writeTransactions - 2, `${pauses} pauses, ${result.writeTransactions} transactions`);
    } finally {
      probe.close();
    }
  })
);

test(
  "a recompute that changes no value writes no calc row and no body but still counts as a compute everywhere",
  withFixture(async ({ db }) => {
    const first = runRecompute(db, { trigger: "first", now: () => new Date("2026-12-04T10:00:00.000Z") });
    assert.equal(first.rowsWritten, first.rows);
    assert.equal(first.searchRebuilt, true);
    const stamps = db.prepare("SELECT offer_id, computed_at FROM calc ORDER BY offer_id").all();

    const second = runRecompute(db, { trigger: "second", now: () => new Date("2026-12-04T10:02:00.000Z") });
    assert.equal(second.rowsWritten, 0);
    assert.equal(second.responsesWritten, 0);
    assert.equal(second.searchRebuilt, false);
    assert.equal(second.writeTransactions, 1, "only the publishing transaction");
    assert.equal(second.generation, 2);
    // calc.computed_at is when a row's values last changed.
    assert.deepEqual(db.prepare("SELECT offer_id, computed_at FROM calc ORDER BY offer_id").all(), stamps);
    // Every materialized body moved to the new generation, so it is still served.
    assert.deepEqual(db.prepare("SELECT DISTINCT generation FROM response_cache").pluck().all(), [2]);
    const health = await healthOf(db);
    assert.equal(health.last_full_compute, "2026-12-04T10:02:00.000Z");
    assert.equal(health.compute?.last_trigger, "second");
    assert.equal(health.compute?.rows_written, 0);
  })
);

test(
  "a price change rewrites only the rows it moves, and a name change rebuilds the search index",
  withFixture(async ({ db }) => {
    const first = runRecompute(db, { trigger: "first" });
    const priced = db
      .prepare(
        `SELECT p.type_id FROM prices p JOIN offer_required_items r ON r.type_id = p.type_id
         WHERE p.sell_min IS NOT NULL GROUP BY p.type_id ORDER BY COUNT(*) ASC, p.type_id LIMIT 1`
      )
      .pluck()
      .get() as number;
    db.prepare("UPDATE prices SET sell_min = sell_min * 1.5 WHERE type_id = ?").run(priced);
    db.prepare("UPDATE prices_book SET price = price * 1.5 WHERE type_id = ?").run(priced);
    bumpSnapshotDataVersion(db);
    const repriced = runRecompute(db, { trigger: "esi-prices-hot" });
    assert.ok(repriced.rowsWritten > 0 && repriced.rowsWritten < first.rows, `${repriced.rowsWritten} of ${first.rows} rows rewritten`);
    assert.equal(repriced.searchRebuilt, false);

    const offerId = db.prepare("SELECT offer_id FROM calc ORDER BY offer_id LIMIT 1").pluck().get() as number;
    const product = db.prepare("SELECT type_id FROM offer_products WHERE offer_id = ? LIMIT 1").pluck().get(offerId) as number;
    db.prepare("UPDATE types SET name = 'Zyxwv Renamed Product' WHERE type_id = ?").run(product);
    bumpSnapshotDataVersion(db);
    const renamed = runRecompute(db, { trigger: "sde-refresh" });
    assert.equal(renamed.searchRebuilt, true);
    assert.ok((db.prepare("SELECT COUNT(*) FROM offer_search_fts WHERE offer_search_fts MATCH 'zyxwv'").pluck().get() as number) >= 1);
    assert.equal(schemaObjectExists(db, "table", "offer_search_fts_next"), false);
  })
);

test(
  "a search index left half built by a stopped run is dropped by the next run",
  withFixture(async ({ db }) => {
    runRecompute(db, { trigger: "first" });
    db.exec(offerSearchFtsSql("offer_search_fts_next"));
    db.prepare("INSERT INTO offer_search_fts_next(rowid, offer_name, corp_name, product_names) VALUES (1, 'partial', 'partial', 'partial')").run();
    const searchRows = db.prepare("SELECT COUNT(*) FROM offer_search_fts").pluck().get();

    const next = runRecompute(db, { trigger: "second" });
    assert.equal(next.searchRebuilt, false);
    assert.equal(schemaObjectExists(db, "table", "offer_search_fts_next"), false);
    assert.equal(db.prepare("SELECT COUNT(*) FROM offer_search_fts").pluck().get(), searchRows);
  })
);

test(
  "the market snapshot is built in slices on its own connection, equal to the synchronous build",
  withFixture(async ({ db, dbPath }) => {
    const info: Array<Record<string, unknown>> = [];
    const warmer = new MarketSnapshotWarmer({
      db,
      dbPath,
      sliceMs: 0,
      logger: { info: (details) => info.push(details), error: (details) => assert.fail(String(details.err)) }
    });
    // Without a warmer (CLI, tests) it is getMarketSnapshot: built synchronously, on the spot.
    assert.equal(await ensureMarketSnapshot(db), getMarketSnapshot(db));
    assert.equal(info.length, 0);
    // A fetcher committed: the snapshot is stale again.
    bumpSnapshotDataVersion(db);
    assert.equal(marketSnapshotIsFresh(db), false);

    registerMarketSnapshotWarmer(db, warmer);
    let turns = 0;
    let ticking = true;
    const tick = () => {
      turns += 1;
      if (ticking) setImmediate(tick);
    };
    setImmediate(tick);
    try {
      await ensureMarketSnapshot(db);
    } finally {
      ticking = false;
      warmer.close();
    }
    assert.equal(marketSnapshotIsFresh(db), true);
    assert.ok(turns > 5, `the event loop turned ${turns} times during the build`);
    assert.ok(Number(info[0]?.slices) > 5);

    const reader = new Database(dbPath, { readonly: true });
    try {
      assert.deepEqual(getMarketSnapshot(db), getMarketSnapshot(reader));
    } finally {
      reader.close();
    }
  })
);

test(
  "requests that waited for a snapshot build resume one per event-loop turn",
  withFixture(async ({ db, dbPath }) => {
    const warmer = new MarketSnapshotWarmer({ db, dbPath, logger: { info: () => undefined, error: (details) => assert.fail(String(details.err)) } });
    registerMarketSnapshotWarmer(db, warmer);
    // Counts event-loop turns: it runs once per turn.
    let turns = 0;
    let ticking = true;
    const tick = () => {
      turns += 1;
      if (ticking) setImmediate(tick);
    };
    setImmediate(tick);
    const resumedAtTurn: number[] = [];
    try {
      // Each waiter then runs its own computation (about 100 ms for an uncached list); the event
      // loop turns (timers, other requests' I/O) between two of them.
      await Promise.all([
        ensureMarketSnapshot(db).then(() => resumedAtTurn.push(turns)),
        ensureMarketSnapshot(db).then(() => resumedAtTurn.push(turns))
      ]);
    } finally {
      ticking = false;
      warmer.close();
    }
    assert.equal(resumedAtTurn.length, 2);
    assert.ok(resumedAtTurn[1]! > resumedAtTurn[0]!, `resumed at turns ${resumedAtTurn.join(", ")}`);
  })
);

test(
  "POST /api/refresh answers 409 while a recompute holds the compute lock, and recomputes once it is free",
  withFixture(async ({ db, dir }) => {
    const originalAdminToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = "correct-token";
    const app = Fastify();
    await registerRefreshRoutes(app, db, { lockRoot: dir });
    const refresh = () => app.inject({ method: "POST", url: "/api/refresh", headers: { "x-admin-token": "correct-token" } });
    try {
      const held = await acquireComputeLock(dir);
      try {
        const busy = await refresh();
        assert.equal(busy.statusCode, 409);
        assert.equal(busy.json().error, "refresh_busy");
        assert.equal(busy.json().lock_owner.job, "test:compute");
      } finally {
        held.release();
      }
      const ok = await refresh();
      assert.equal(ok.statusCode, 200);
      assert.ok(ok.json().rows >= 60);
      assert.equal(readComputeStatus(db)?.last_trigger, "api:refresh");
    } finally {
      await app.close();
      if (originalAdminToken === undefined) delete process.env.ADMIN_TOKEN;
      else process.env.ADMIN_TOKEN = originalAdminToken;
    }
  })
);

test(
  "the startup warmup skips its recompute while another holds the compute lock and leaves compute dirty for the next tick",
  withFixture(async ({ db, dir }) => {
    const events: Array<Record<string, unknown>> = [];
    let computes = 0;
    const held = await acquireComputeLock(dir);
    try {
      const result = await runStartupWarmup(db, {
        lockRoot: dir,
        logger: { write: (entry) => events.push(entry) },
        deps: {
          importSde: async () => ({}),
          fetchLpOffers: async () => 0,
          fetchPrices: async () => 0,
          fetchAdjustedPrices: async () => 0,
          fetchHistory: async () => 0,
          recomputeAndPersist: () => {
            computes += 1;
            return 0;
          }
        }
      });
      assert.equal(computes, 0);
      assert.ok(result.skipped.includes("compute"));
      assert.equal(result.recomputedRows, null);
    } finally {
      held.release();
    }
    const skip = events.find((event) => event.event === "warmup_skip" && event.fetcher === "compute");
    assert.equal((skip?.lock_owner as { job?: string } | undefined)?.job, "test:compute");
    assert.equal(readKvString(db, "compute_dirty_reason"), "startup-warmup");
  })
);

test(
  "the HTTP thread's market snapshot is rebuilt before the worker publishes: the run resolves with it fresh, autocheckpoint back on and every WAL frame copied",
  withFixture(async ({ db, dbPath, dir }) => {
    // sliceMs 0: the build lets the event loop turn after every step, as a production-sized one does.
    const warmer = new MarketSnapshotWarmer({
      db,
      dbPath,
      sliceMs: 0,
      logger: { info: () => undefined, error: (details) => assert.fail(String(details.err)) }
    });
    bumpSnapshotDataVersion(db);
    const atPublish: boolean[] = [];
    const { startWorker } = gatedWorker((stage) => {
      if (stage !== "publish") return;
      atPublish.push(marketSnapshotIsFresh(db));
      // A commit of the HTTP thread while the worker waits to publish (autocheckpoint is off).
      db.prepare("UPDATE prices SET updated_at = updated_at WHERE type_id = (SELECT MIN(type_id) FROM prices)").run();
    });
    const runner = new RecomputeRunner({ db, dbPath, logger: recordingLogger(), startWorker, snapshotWarmer: warmer });
    const lock = await acquireComputeLock(dir);
    try {
      const result = await runner.run({ trigger: "test", lock });
      // As the run resolves, before this thread does anything else: the build that held a read
      // transaction is over, and the worker's checkpoint after it copied this thread's commit,
      // so this thread's next commit has nothing of the run's to copy.
      assert.equal(marketSnapshotIsFresh(db), true, "rebuilt before the run published");
      assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), walAutocheckpointPages);
      assert.equal(result.walCheckpointed, true);
      assert.equal(walFramesNotCheckpointed(dbPath), 0);
    } finally {
      lock.release();
      warmer.close();
    }
    assert.deepEqual(atPublish, [false], "stale when the worker asked to publish");
  })
);

test(
  "a failure after the run published (the Cloudflare purge step) is logged under err; the run still counts and autocheckpoint is back on",
  withFixture(async ({ db, dbPath, dir }) => {
    markComputeDirty(db, "esi-lp", longAgo);
    const logger = recordingLogger();
    const runner = new RecomputeRunner({
      db,
      dbPath,
      logger,
      afterPublished: () => {
        throw new Error("APP_URL is required to build Cloudflare purge URLs");
      }
    });
    const rows = await runDebouncedCompute(db, {
      debounceMs: 0,
      lockDir: computeLockDir(dir),
      recomputeAndPersist: async (_db, context) => (await runner.run(context)).rows
    });
    assert.ok(rows !== null && rows >= 60);
    assert.equal(currentComputeGeneration(db), 1);
    assert.equal(readComputeDirty(db), null, "the published run cleared the mark, so the next tick does not recompute");
    assert.equal(computeFailed(readComputeStatus(db)), false);
    assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), walAutocheckpointPages);
    assert.equal(logger.entries.length, 1);
    assert.equal(logger.entries[0]?.level, "error");
    assert.match(logger.entries[0]?.message ?? "", /was published/);
    assert.match(String((logger.entries[0]?.details.err as Error).message), /APP_URL is required/);
  })
);

test(
  "a worker that cannot be started is logged, recorded as a failed recompute and leaves autocheckpoint on",
  withFixture(async ({ db, dbPath, dir }) => {
    const logger = recordingLogger();
    const runner = new RecomputeRunner({
      db,
      dbPath,
      logger,
      startWorker: () => {
        throw new Error("worker options rejected");
      }
    });
    const lock = await acquireComputeLock(dir);
    try {
      await assert.rejects(runner.run({ trigger: "test", lock }), /worker options rejected/);
    } finally {
      lock.release();
    }
    assert.equal(runner.running, false);
    assert.match(readComputeStatus(db)?.last_error ?? "", /worker options rejected/);
    assert.ok((await healthOf(db)).issues.includes("compute_failed"));
    assert.equal(logger.entries[0]?.level, "error");
    assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), walAutocheckpointPages);
  })
);

test(
  "an in-process recompute whose failure cannot be recorded still throws its own error",
  withFixture(async ({ db }, t) => {
    const errors = captureConsole(t, "error");
    // recordComputeFailure reads the previous record first, and this one does not parse.
    writeKv(db, "compute_status", "not a compute status record");
    const control: RecomputeControl = {
      ...unpacedRecomputeControl,
      beforeWrite() {
        throw new Error("calc exploded before writing");
      }
    };
    assert.throws(() => recomputeAndPersist(db, { trigger: "test", control }), /calc exploded before writing/);
    assert.equal(currentComputeGeneration(db), 0);
    // The recording error is logged once beside it: the record's JSON.parse error.
    assert.equal(errors.calls.length, 1);
    const [message, recordError] = errors.calls[0] ?? [];
    assert.equal(message, "could not record the recompute failure in kv compute_status");
    // V8 words the message differently across versions; each names JSON.
    assert.ok(recordError instanceof SyntaxError, `logged ${String(recordError)}`);
    assert.match(recordError.message, /JSON/);
    assert.equal(readKvString(db, "compute_status"), "not a compute status record", "the record is left as it was");
  })
);

test(
  "a Cloudflare purge whose URLs cannot be built is recorded as a failed purge, and the recompute stays published",
  withFixture(async ({ db }, t) => {
    const warn = captureConsole(t, "warn");
    const originalAppUrl = process.env.APP_URL;
    delete process.env.APP_URL;
    try {
      assert.ok(recomputeAndPersist(db, { trigger: "test" }) >= 60);
      await waitForPendingCloudflarePurge();
    } finally {
      if (originalAppUrl === undefined) delete process.env.APP_URL;
      else process.env.APP_URL = originalAppUrl;
    }
    assert.equal(currentComputeGeneration(db), 1);
    assert.equal(computeFailed(readComputeStatus(db)), false);
    const purge = readLastCloudflarePurge(db);
    assert.equal(purge?.status, "error");
    assert.match(purge?.error ?? "", /APP_URL is required/);
    assert.ok((await healthOf(db)).issues.includes("cloudflare_purge_failed"));
    // The failed purge is logged once, as the record it stored.
    assert.deepEqual(warn.events(), [{ component: "cloudflare-purge", ...purge }]);
  })
);

test("the manufacturer preset is priced from the same market data as the calc rows when a fetcher commits during the run", async () => {
  const reference = fixtureDatabaseFile();
  const moved = fixtureDatabaseFile();
  const presetBodies = (db: Db) =>
    db.prepare("SELECT cache_key, body FROM response_cache WHERE cache_key LIKE '%bpc=manufacture%' ORDER BY cache_key").all();
  const calcRows = (db: Db) =>
    (db.prepare("SELECT * FROM calc ORDER BY offer_id").all() as Array<Record<string, unknown>>).map(({ computed_at: _computedAt, ...row }) => row);
  // Every build material doubles in price, as a price fetch would commit it.
  const repriceMaterials = (db: Db) => {
    db.prepare("UPDATE prices SET sell_min = sell_min * 2, buy_max = buy_max * 2 WHERE type_id IN (SELECT material_type_id FROM blueprint_materials)").run();
    db.prepare("UPDATE prices_book SET price = price * 2 WHERE type_id IN (SELECT material_type_id FROM blueprint_materials)").run();
    bumpSnapshotDataVersion(db);
  };
  try {
    runRecompute(reference.db, { trigger: "test" });
    // The prices move after the run priced its rows (step 1) and before it builds the bodies.
    runRecompute(moved.db, { trigger: "test", control: { ...unpacedRecomputeControl, beforeWrite: () => repriceMaterials(moved.db) } });
    assert.equal(presetBodies(reference.db).length, 3);
    assert.deepEqual(calcRows(moved.db), calcRows(reference.db));
    assert.deepEqual(presetBodies(moved.db), presetBodies(reference.db), "the preset comes from the prices the calc rows came from");

    // The next run prices both from the new data, and the preset moves with it.
    runRecompute(moved.db, { trigger: "test" });
    assert.notDeepEqual(presetBodies(moved.db), presetBodies(reference.db));
  } finally {
    reference.cleanup();
    moved.cleanup();
  }
});

test(
  "npm run compute waits while another recompute holds the compute lock, gives up after its wait, and computes once the lock is free",
  withFixture(async ({ db, dir }) => {
    markComputeDirty(db, "esi-lp", longAgo);
    const held = await acquireComputeLock(dir);
    let released = false;
    try {
      await assert.rejects(
        runCliRecompute(db, { lockRoot: dir, waitMs: 100, pollMs: 25 }),
        (error: unknown) => error instanceof RefreshLockBusyError && error.owner?.job === "test:compute"
      );
      assert.equal(currentComputeGeneration(db), 0, "nothing computed while the lock was held");

      const waiting = runCliRecompute(db, { lockRoot: dir, waitMs: 60_000, pollMs: 25 });
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(currentComputeGeneration(db), 0, "still waiting for the lock");
      held.release();
      released = true;
      const result = await waiting;
      assert.ok(result.calc >= 60);
    } finally {
      if (!released) held.release();
    }
    assert.equal(currentComputeGeneration(db), 1);
    assert.equal(readComputeStatus(db)?.last_trigger, "cli");
    assert.equal(readComputeDirty(db), null);
  })
);

test(
  "a cached-path list reads calc in one transaction: a commit from another connection between two chunks loses or repeats no candidate",
  withFixture(async ({ db, dbPath }) => {
    runRecompute(db, { trigger: "test" });
    // Cache-eligible, ungrouped, nothing filtered out: the list is every calc row in calc's order.
    const query: OfferQuery = {
      n: 1000,
      sortBy: "instant",
      maxRiskTier: "NULLSEC",
      includeFW: true,
      includeSpecial: true,
      hideNoSecurity: false,
      hideSuspicious: false,
      hideVanity: false,
      bpc: "all",
      showDuplicateStores: true
    };
    const snapshot = getMarketSnapshot(db);
    const offerIds = (paging: Parameters<typeof listOfferCalcs>[3]) => listOfferCalcs(db, query, snapshot, paging).map((row) => row.offer_id);
    const before = offerIds({ chunkSize: 5 });
    assert.equal(before.length, db.prepare("SELECT COUNT(*) FROM calc").pluck().get());
    assert.ok(before.length > 15);
    // The worker commits a calc row (another connection) after the first chunk of 5 was read: the
    // row 9th in the order moves to the top. Read chunk by chunk without one transaction, the
    // second chunk would start at the old 5th row again and the moved row would never be read.
    const moved = before[8]!;
    const worker = new Database(dbPath);
    let chunks = 0;
    let during: number[];
    try {
      during = offerIds({
        chunkSize: 5,
        afterChunk: () => {
          chunks += 1;
          if (chunks === 1) {
            worker.prepare("UPDATE calc SET isk_per_lp_instant = (SELECT MAX(isk_per_lp_instant) FROM calc) + 1 WHERE offer_id = ?").run(moved);
          }
        }
      });
    } finally {
      worker.close();
    }
    assert.ok(chunks > 3, `${chunks} chunks`);
    assert.equal(new Set(during).size, during.length, "no candidate twice");
    assert.deepEqual(during, before, "the list read the calc rows as they were when it started");
    // The commit itself went through: the next list has the moved row first.
    assert.equal(offerIds({ chunkSize: 5 })[0], moved);
  })
);

test(
  "a run with no result by its deadline is stopped at the lock check it hangs in, recorded as failed and leaves compute dirty; the next tick succeeds",
  { timeout: 30_000 },
  withFixture(async ({ db, dbPath, dir }) => {
    markComputeDirty(db, "esi-lp", longAgo);
    // The clock stands still until the worker hangs at its first lock check, then jumps past the deadline.
    let hung = false;
    const { startWorker } = gatedWorker((stage) => {
      if (stage !== "write") return;
      hung = true;
      return new Promise<never>(() => undefined);
    });
    const logger = recordingLogger();
    const runner = new RecomputeRunner({
      db,
      dbPath,
      logger,
      startWorker,
      deadlineMs: 600_000,
      clock: () => (hung ? Number.POSITIVE_INFINITY : 0),
      lostLockPollMs: 10
    });
    const tick = (target: RecomputeRunner) =>
      runDebouncedCompute(db, { debounceMs: 0, lockDir: computeLockDir(dir), recomputeAndPersist: async (_db, context) => (await target.run(context)).rows });

    await assert.rejects(
      tick(runner),
      (error: unknown) =>
        error instanceof RecomputeStoppedError &&
        error.reason === "deadline" &&
        /no result within 600000 ms; the worker was asked to stop; nothing was published/.test(error.message) &&
        error.cause instanceof RecomputeStoppedError &&
        error.cause.reason === "deadline"
    );
    assert.equal(hung, true);
    assert.equal(runner.running, false);
    assert.equal(currentComputeGeneration(db), 0, "nothing published");
    assert.equal(db.prepare("SELECT COUNT(*) FROM calc").pluck().get(), 0, "stopped before its first write");
    assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), walAutocheckpointPages);
    assert.equal(readKvString(db, "compute_dirty_reason"), "esi-lp", "compute stays dirty");
    assert.match(readComputeStatus(db)?.last_error ?? "", /recompute stopped \(deadline\): no result within 600000 ms/);
    assert.ok((await healthOf(db)).issues.includes("compute_failed"));
    assert.deepEqual(
      logger.entries.map((entry) => [entry.level, entry.details.err instanceof RecomputeStoppedError]),
      [["error", true]]
    );

    assert.ok((await tick(new RecomputeRunner({ db, dbPath, logger: recordingLogger() }))) !== null);
    assert.equal(currentComputeGeneration(db), 1);
    assert.equal(readComputeDirty(db), null);
    assert.equal(computeFailed(readComputeStatus(db)), false);
  })
);

/**
 * A worker run that never settles by itself and ignores stop(); terminate() ends it when
 * `exitsOnTerminate`. Like a real worker thread, it keeps the event loop alive while it runs (the
 * runner's own timers do not), until it ends or the test disposes of it.
 */
function unresponsiveWorker(exitsOnTerminate: boolean): {
  calls: string[];
  startWorker: NonNullable<RecomputeRunnerOptions["startWorker"]>;
  dispose: () => void;
} {
  const calls: string[] = [];
  let rejectResult!: (error: Error) => void;
  const result = new Promise<RecomputeWorkerResult>((_resolve, reject) => {
    rejectResult = reject;
  });
  // Bounded, so a runner that never settles this run (no deadline) fails the test by its timeout
  // and the test process still exits.
  const thread = setTimeout(() => undefined, 60_000);
  const run: RecomputeWorkerRun = {
    result,
    stop: (reason) => {
      calls.push(`stop:${reason}`);
    },
    terminate: async () => {
      calls.push("terminate");
      if (!exitsOnTerminate) return;
      clearTimeout(thread);
      rejectResult(new RecomputeStoppedError("deadline", "worker terminated (exit code 1)"));
    }
  };
  return { calls, startWorker: () => run, dispose: () => clearTimeout(thread) };
}

for (const exitsOnTerminate of [true, false]) {
  test(
    exitsOnTerminate
      ? "a worker that ignores the stop at its deadline is terminated after the grace period and the run is recorded as failed"
      : "a worker that does not exit when terminated at its deadline still fails the run instead of holding it forever",
    { timeout: 30_000 },
    withFixture(async ({ db, dbPath, dir }) => {
      const worker = unresponsiveWorker(exitsOnTerminate);
      const logger = recordingLogger();
      const runner = new RecomputeRunner({ db, dbPath, logger, startWorker: worker.startWorker, deadlineMs: 0, stopGraceMs: 0, lostLockPollMs: 5 });
      const lock = await acquireComputeLock(dir);
      try {
        await assert.rejects(
          runner.run({ trigger: "test", lock }),
          (error: unknown) =>
            error instanceof RecomputeStoppedError &&
            error.reason === "deadline" &&
            error.message.includes(
              exitsOnTerminate ? "the worker was terminated after 0 ms; nothing" : "the worker was terminated after 0 ms, and had not exited 0 ms later; nothing"
            )
        );
      } finally {
        lock.release();
        worker.dispose();
      }
      assert.deepEqual(worker.calls, ["stop:deadline", "terminate"]);
      assert.equal(runner.running, false);
      assert.match(readComputeStatus(db)?.last_error ?? "", /\(deadline\)/);
      assert.equal(logger.entries[0]?.level, "error");
      assert.equal(db.pragma("wal_autocheckpoint", { simple: true }), walAutocheckpointPages);
    })
  );
}
