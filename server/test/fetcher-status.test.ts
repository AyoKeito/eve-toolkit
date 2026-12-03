import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import type { Db } from "../src/db.js";
import { migrate, recordFetcherFailureBestEffort } from "../src/db.js";
import { runFetcher, settleEmptyBodySkips } from "../src/lib/fetcher.js";

test("best-effort fetcher failure recording does not mask the original fetch failure", () => {
  const db = {
    prepare() {
      throw new Error("database is locked");
    }
  } as unknown as Db;

  assert.doesNotThrow(() => {
    recordFetcherFailureBestEffort(db, "esi-prices-cold", new Error("ESI 504 Gateway Timeout"));
  });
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
      await runFetcher(db, "esi-history", async (run) => {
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

    await runFetcher(db, "esi-history", async () => 20);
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
