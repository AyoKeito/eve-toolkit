import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import type { Db } from "../src/db.js";
import { migrate, recordFetcherFailureBestEffort } from "../src/db.js";
import { readComputeDirty, readKvString, snapshotDataVersion } from "../src/lib/compute-generation.js";
import { runFetcher, settleEmptyBodySkips } from "../src/lib/fetcher.js";
import { captureConsole } from "./test-output.js";

test("best-effort fetcher failure recording does not mask the original fetch failure", (t) => {
  const warn = captureConsole(t, "warn");
  const db = {
    prepare() {
      throw new Error("database is locked");
    }
  } as unknown as Db;

  assert.doesNotThrow(() => {
    recordFetcherFailureBestEffort(db, "esi-prices-cold", new Error("ESI 504 Gateway Timeout"));
  });
  // The failure that could not be recorded is logged once, with both errors.
  assert.deepEqual(warn.events(), [
    {
      component: "fetcher_status",
      event: "failure_record_skipped",
      fetcher: "esi-prices-cold",
      original_error: "ESI 504 Gateway Timeout",
      record_error: "database is locked"
    }
  ]);
});

function statusRow(db: Database.Database, name: string) {
  return db.prepare("SELECT last_success, last_error_at, last_error_msg, last_warning_msg FROM fetcher_status WHERE name=?").get(name) as {
    last_success: string | null;
    last_error_at: string | null;
    last_error_msg: string | null;
    last_warning_msg: string | null;
  };
}

test("runFetcher records what a successful run skipped and clears it after a clean run", async () => {
  const db = new Database(":memory:");
  migrate(db);
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    assert.equal(
      await runFetcher(db, "esi-history", { feedsCalc: true }, async (run) => {
        run.warn("1 of 20 market history types got an empty ESI body and kept their previous rows (ids 1005)");
        return 19;
      }),
      19
    );
    const partial = statusRow(db, "esi-history");
    assert.ok(partial.last_success);
    assert.equal(partial.last_error_at, null);
    assert.equal(
      partial.last_warning_msg,
      "1 of 20 market history types got an empty ESI body and kept their previous rows (ids 1005)"
    );

    await runFetcher(db, "esi-history", { feedsCalc: true }, async () => 20);
    assert.equal(statusRow(db, "esi-history").last_warning_msg, null);
  } finally {
    console.warn = originalWarn;
    db.close();
  }
});

test("settleEmptyBodySkips warns at up to 5% skipped and fails the run above it", () => {
  const warnings: string[] = [];
  const run = { warn: (message: string) => warnings.push(message) };

  settleEmptyBodySkips(run, "market order types", 20, []);
  assert.deepEqual(warnings, []);

  settleEmptyBodySkips(run, "market order types", 20, [107]);
  assert.deepEqual(warnings, ["1 of 20 market order types got an empty ESI body and kept their previous rows (ids 107)"]);

  assert.throws(
    () => settleEmptyBodySkips(run, "market order types", 20, [107, 108]),
    /^Error: 2 of 20 market order types got an empty ESI body and kept their previous rows \(ids 107, 108\); more than 5% skipped, so the run failed$/
  );

  const many = Array.from({ length: 25 }, (_, index) => 1000 + index);
  settleEmptyBodySkips(run, "market order types", 500, many);
  assert.match(warnings[1] ?? "", /^25 of 500 market order types .*\(ids 1000, 1001, .*, 1019 and 5 more\)$/);
});

function quietly<T>(work: () => Promise<T>): Promise<T> {
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = () => {};
  console.warn = () => {};
  return work().finally(() => {
    console.error = originalError;
    console.warn = originalWarn;
  });
}

test("a run that fails after committing rows still marks compute dirty and invalidates the snapshot", async () => {
  const db = new Database(":memory:");
  migrate(db);
  try {
    db.prepare("INSERT INTO types(type_id, name) VALUES (34, 'Tritanium')").run();
    const versionBefore = snapshotDataVersion(db);
    await quietly(() =>
      assert.rejects(
        runFetcher(db, "esi-prices-cold", { feedsCalc: true }, async (run) => {
          db.prepare("INSERT INTO prices(type_id, sell_min, buy_max, sell_order_count, buy_order_count, updated_at) VALUES (34, 4.1, 3.9, 120, 80, '2026-12-03T13:53:10Z')").run();
          run.committed();
          throw new Error("2 of 20 market order types got an empty ESI body and kept their previous rows (ids 107, 108); more than 5% skipped, so the run failed");
        }),
        /more than 5% skipped/
      )
    );

    assert.equal(statusRow(db, "esi-prices-cold").last_success, null);
    assert.ok(statusRow(db, "esi-prices-cold").last_error_at);
    assert.ok(readComputeDirty(db), "the committed price row must reach calc");
    assert.equal(readKvString(db, "compute_dirty_reason"), "esi-prices-cold");
    assert.ok(snapshotDataVersion(db) > versionBefore, "the committed price row must reach the market snapshot");
  } finally {
    db.close();
  }
});

test("a failed run that feeds no calc input invalidates the snapshot without marking compute dirty", async () => {
  const db = new Database(":memory:");
  migrate(db);
  try {
    const versionBefore = snapshotDataVersion(db);
    await quietly(() =>
      assert.rejects(
        runFetcher(db, "killmails", { feedsCalc: false }, async (run) => {
          run.committed();
          throw new Error("killmail archive download failed for 2026-12-01: EVE-Ref 502 Bad Gateway");
        }),
        /EVE-Ref 502/
      )
    );
    assert.equal(readComputeDirty(db), null);
    assert.ok(snapshotDataVersion(db) > versionBefore);
  } finally {
    db.close();
  }
});

test("a run that fails before committing anything leaves compute and the snapshot alone", async () => {
  const db = new Database(":memory:");
  migrate(db);
  try {
    const versionBefore = snapshotDataVersion(db);
    await quietly(() =>
      assert.rejects(
        runFetcher(db, "esi-lp", { feedsCalc: true }, async () => {
          throw new Error("ESI 504 Gateway Timeout");
        }),
        /ESI 504/
      )
    );
    assert.equal(readComputeDirty(db), null);
    assert.equal(snapshotDataVersion(db), versionBefore);
  } finally {
    db.close();
  }
});
