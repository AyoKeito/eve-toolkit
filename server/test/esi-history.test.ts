import "dotenv/config";
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { fetchHistory, latestPublishedHistoryDay, summarizeHistory } from "../src/fetchers/esi-history.js";

const testAppUrl = process.env.APP_URL?.trim() || "https://app.example.test";

/** A frozen clock for the trailing window: from 11:05 UTC the window is the 28 UTC days ending yesterday. */
function clockAt(iso: string): { now: () => Date } {
  return { now: () => new Date(iso) };
}
// okHistory trades on 2026-05-03 and 2026-05-04; on 2026-05-05 both sit inside the window.
const okHistoryClock = clockAt("2026-05-05T12:00:00Z");

function createHistoryDb(): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");

  const insertType = db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)");
  insertType.run(10, "First market item");
  insertType.run(11, "Missing market history item");
  insertType.run(12, "Second market item");

  const insertDependency = db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (?, ?, 'PRODUCT')");
  insertDependency.run(1, 10);
  insertDependency.run(2, 11);
  insertDependency.run(3, 12);

  return db;
}

function okHistory(volume: number): Response {
  return new Response(
    JSON.stringify([
      { average: 100, date: "2026-05-03", highest: 120, lowest: 90, order_count: 4, volume },
      { average: 110, date: "2026-05-04", highest: 130, lowest: 95, order_count: 5, volume: volume * 2 }
    ]),
    {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 60_000).toUTCString()
      }
    }
  );
}

function historyResponse(days: Array<{ date: string; volume: number; average: number }>): Response {
  return new Response(
    JSON.stringify(
      days.map((day) => ({
        average: day.average,
        date: day.date,
        highest: day.average,
        lowest: day.average,
        order_count: 1,
        volume: day.volume
      }))
    ),
    {
      status: 200,
      headers: {
        expires: new Date(Date.now() + 60_000).toUTCString()
      }
    }
  );
}

test("fetchHistory skips missing per-type history and continues the batch", async () => {
  const db = createHistoryDb();
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("type_id=10")) return okHistory(30);
    if (url.includes("type_id=11")) return new Response("bad type", { status: 400, statusText: "Bad Request" });
    if (url.includes("type_id=12")) return okHistory(60);
    throw new Error(`unexpected url ${url}`);
  };

  try {
    assert.equal(await fetchHistory(db, undefined, okHistoryClock), 2);
    const rows = db.prepare("SELECT type_id, avg_daily_volume_28d FROM history ORDER BY type_id").all() as Array<{
      type_id: number;
      avg_daily_volume_28d: number;
    }>;
    // Each okHistory item has 2 trading days (both inside the 28-day window), so the average is
    // total volume / 28 calendar days: type 10 = (30 + 60) / 28, type 12 = (60 + 120) / 28.
    assert.deepEqual(
      rows.map((row) => [row.type_id, row.avg_daily_volume_28d]),
      [
        [10, 90 / 28],
        [12, 180 / 28]
      ]
    );
    const status = db.prepare("SELECT last_success, last_error_at FROM fetcher_status WHERE name='esi-history'").get() as
      | { last_success: string | null; last_error_at: string | null }
      | undefined;
    assert.ok(status?.last_success);
    assert.equal(status.last_error_at, null);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalContactEmail === undefined) {
      delete process.env.CONTACT_EMAIL;
    } else {
      process.env.CONTACT_EMAIL = originalContactEmail;
    }
    if (originalAppUrl === undefined) {
      delete process.env.APP_URL;
    } else {
      process.env.APP_URL = originalAppUrl;
    }
    db.close();
  }
});

test("fetchHistory averages over 28 calendar days, not 28 trading records", async () => {
  const db = createHistoryDb();
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  // A thinly-traded item: 4 trades inside the 28 calendar days ending yesterday (the clock is
  // 2026-05-31, so the window is [2026-05-03, 2026-05-30]) plus 2 far-older ones. The old code took
  // the 28 most recent RECORDS and divided by their count (6), folding in trades from months ago;
  // the window divides by the full 28 days.
  const days = [
    { date: "2026-05-30", volume: 700, average: 200 },
    { date: "2026-05-25", volume: 700, average: 200 },
    { date: "2026-05-10", volume: 700, average: 200 },
    { date: "2026-05-04", volume: 700, average: 200 },
    { date: "2026-03-01", volume: 999999, average: 999 },
    { date: "2026-01-15", volume: 888888, average: 999 }
  ];

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("type_id=10")) return historyResponse(days);
    throw new Error(`unexpected url ${url}`);
  };

  try {
    assert.equal(await fetchHistory(db, 1, clockAt("2026-05-31T12:00:00Z")), 1);
    const row = db.prepare("SELECT avg_daily_volume_28d, max_price_28d, days FROM history WHERE type_id=10").get() as {
      avg_daily_volume_28d: number;
      max_price_28d: number;
      days: number;
    };
    // 4 in-window trades × 700 = 2800, divided by the 28-day window = 100/day — NOT 2800/4 = 700,
    // and NOT (2800 + 1.9M)/6. The two ancient trades are excluded from volume, median and max.
    assert.equal(row.avg_daily_volume_28d, 100);
    assert.equal(row.max_price_28d, 200);
    assert.equal(row.days, 4);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalContactEmail === undefined) {
      delete process.env.CONTACT_EMAIL;
    } else {
      process.env.CONTACT_EMAIL = originalContactEmail;
    }
    if (originalAppUrl === undefined) {
      delete process.env.APP_URL;
    } else {
      process.env.APP_URL = originalAppUrl;
    }
    db.close();
  }
});

test("fetchHistory summarizes the most recent 28 market-history days", async () => {
  const db = createHistoryDb();
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  const days = Array.from({ length: 30 }, (_, index) => {
    const day = index + 1;
    return {
      date: `2026-05-${String(day).padStart(2, "0")}`,
      volume: day <= 2 ? 1000 : 10,
      average: day <= 2 ? 500 : 100
    };
  });

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("type_id=10")) return historyResponse(days);
    throw new Error(`unexpected url ${url}`);
  };

  try {
    // Clock 2026-05-31: the window is [2026-05-03, 2026-05-30], the last 28 of the 30 days.
    assert.equal(await fetchHistory(db, 1, clockAt("2026-05-31T12:00:00Z")), 1);
    const row = db.prepare("SELECT avg_daily_volume_28d, median_price_28d, max_price_28d, days FROM history WHERE type_id=10").get() as {
      avg_daily_volume_28d: number;
      median_price_28d: number;
      max_price_28d: number;
      days: number;
    };
    assert.equal(row.avg_daily_volume_28d, 10);
    assert.equal(row.median_price_28d, 100);
    assert.equal(row.max_price_28d, 100);
    assert.equal(row.days, 28);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalContactEmail === undefined) {
      delete process.env.CONTACT_EMAIL;
    } else {
      process.env.CONTACT_EMAIL = originalContactEmail;
    }
    if (originalAppUrl === undefined) {
      delete process.env.APP_URL;
    } else {
      process.env.APP_URL = originalAppUrl;
    }
    db.close();
  }
});

test("fetchHistory keeps a type's history row on an empty ESI body, fetches the rest, and records the skip", async () => {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  const typeIds = Array.from({ length: 20 }, (_, index) => 1001 + index);
  for (const typeId of typeIds) {
    db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)").run(typeId, `Item ${typeId}`);
    db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (1, ?, 'PRODUCT')").run(typeId);
  }
  db.prepare(
    "INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at) VALUES (1005, 42, 7, 9, 20, 'old')"
  ).run();
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("type_id=1005")) return new Response(null, { status: 204 });
    return okHistory(30);
  };

  try {
    assert.equal(await fetchHistory(db, undefined, okHistoryClock), 19);
    assert.deepEqual(
      db.prepare("SELECT avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at FROM history WHERE type_id=1005").get(),
      { avg_daily_volume_28d: 42, median_price_28d: 7, max_price_28d: 9, days: 20, updated_at: "old" }
    );
    assert.equal(db.prepare("SELECT COUNT(*) FROM history WHERE type_id<>1005 AND days=2").pluck().get(), 19);
    const status = db
      .prepare("SELECT last_success, last_error_at, last_warning_msg FROM fetcher_status WHERE name='esi-history'")
      .get() as { last_success: string | null; last_error_at: string | null; last_warning_msg: string | null };
    assert.ok(status.last_success);
    assert.equal(status.last_error_at, null);
    assert.match(
      status.last_warning_msg ?? "",
      /^1 of 20 market history types got an empty ESI body and kept their previous rows \(ids 1005\)$/
    );
  } finally {
    globalThis.fetch = originalFetch;
    if (originalContactEmail === undefined) {
      delete process.env.CONTACT_EMAIL;
    } else {
      process.env.CONTACT_EMAIL = originalContactEmail;
    }
    if (originalAppUrl === undefined) {
      delete process.env.APP_URL;
    } else {
      process.env.APP_URL = originalAppUrl;
    }
    db.close();
  }
});

test("the history window ends yesterday UTC, so an item that stopped trading has no volume", () => {
  // Plutonium Charge XL's shape on 2026-12-03: steady trades until 2026-10-12, nothing since.
  // The old window ended at the newest record and stored ~4,735/day for a dead market.
  const days = Array.from({ length: 10 }, (_, index) => ({
    average: 1816,
    date: `2026-10-${String(3 + index).padStart(2, "0")}`,
    highest: 1900,
    lowest: 1700,
    order_count: 40,
    volume: 13_000
  }));
  assert.deepEqual(summarizeHistory(days, new Date("2026-12-03T11:20:00Z")), {
    avgDailyVolume28d: 0,
    medianPrice28d: null,
    maxPrice28d: null,
    days: 0
  });
  // Seen from inside the trading period, the same records do count.
  const live = summarizeHistory(days, new Date("2026-10-13T11:20:00Z"));
  assert.equal(live.days, 10);
  assert.equal(live.avgDailyVolume28d, (10 * 13_000) / 28);
  assert.equal(live.medianPrice28d, 1816);
});

test("the history window is the 28 UTC days ending yesterday, inclusive at both ends", () => {
  const day = (date: string, volume: number) => ({ average: 100, date, highest: 100, lowest: 100, order_count: 1, volume });
  // Clock 2026-06-10 11:05 UTC: ESI has published 06-09, so the window is [05-13, 06-09].
  const summary = summarizeHistory(
    [day("2026-06-10", 1000), day("2026-06-09", 28), day("2026-05-13", 28), day("2026-05-12", 1000)],
    new Date("2026-06-10T11:05:00Z")
  );
  assert.equal(summary.days, 2);
  assert.equal(summary.avgDailyVolume28d, 2);
});

test("before ESI's 11:05 UTC publish the window ends the day before yesterday, so the unpublished day is not counted as zero", () => {
  assert.equal(latestPublishedHistoryDay(new Date("2026-12-03T00:00:00Z")), "2026-12-01");
  assert.equal(latestPublishedHistoryDay(new Date("2026-12-03T11:04:59Z")), "2026-12-01");
  assert.equal(latestPublishedHistoryDay(new Date("2026-12-03T11:05:00Z")), "2026-12-02");
  assert.equal(latestPublishedHistoryDay(new Date("2026-12-03T23:59:59Z")), "2026-12-02");

  // A liquid type that trades every day, as the cached body looks at 08:00 UTC on 12-03:
  // the newest record is 12-01 because ESI has not published 12-02 yet.
  const day = (date: string) => ({ average: 4.21, date, highest: 4.23, lowest: 4.12, order_count: 900, volume: 2_800 });
  const published = Array.from({ length: 40 }, (_, index) =>
    day(new Date(Date.parse("2026-12-01T00:00:00Z") - index * 86_400_000).toISOString().slice(0, 10))
  );
  const morning = summarizeHistory(published, new Date("2026-12-03T08:00:00Z"));
  // A window ending 12-02 would hold 27 trading days and understate volume by 1/28.
  assert.equal(morning.days, 28);
  assert.equal(morning.avgDailyVolume28d, 2_800);
});

test("fetchHistory recomputes a dead item's row from a cached, unchanged ESI body as the window moves", async () => {
  const db = createHistoryDb();
  const originalFetch = globalThis.fetch;
  const originalContactEmail = process.env.CONTACT_EMAIL;
  const originalAppUrl = process.env.APP_URL;
  let requests = 0;

  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = testAppUrl;
  globalThis.fetch = async (input) => {
    requests += 1;
    const url = String(input);
    if (!url.includes("type_id=10")) throw new Error(`unexpected url ${url}`);
    // Last trades on 2026-10-11 and 2026-10-12; the body stays cached for a day.
    return new Response(
      JSON.stringify([
        { average: 1800, date: "2026-10-11", highest: 1900, lowest: 1700, order_count: 30, volume: 70_000 },
        { average: 1816, date: "2026-10-12", highest: 1900, lowest: 1700, order_count: 40, volume: 62_577 }
      ]),
      { status: 200, headers: { expires: new Date(Date.now() + 86_400_000).toUTCString() } }
    );
  };

  try {
    const read = () =>
      db.prepare("SELECT avg_daily_volume_28d, median_price_28d, max_price_28d, days FROM history WHERE type_id=10").get();
    assert.equal(await fetchHistory(db, 1, clockAt("2026-10-13T11:20:00Z")), 1);
    assert.deepEqual(read(), { avg_daily_volume_28d: 132_577 / 28, median_price_28d: 1808, max_price_28d: 1816, days: 2 });

    // Weeks later ESI (here: the cached body, no new request) still returns the same two records.
    assert.equal(await fetchHistory(db, 1, clockAt("2026-12-03T11:20:00Z")), 1);
    assert.equal(requests, 1);
    assert.deepEqual(read(), { avg_daily_volume_28d: 0, median_price_28d: null, max_price_28d: null, days: 0 });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalContactEmail === undefined) {
      delete process.env.CONTACT_EMAIL;
    } else {
      process.env.CONTACT_EMAIL = originalContactEmail;
    }
    if (originalAppUrl === undefined) {
      delete process.env.APP_URL;
    } else {
      process.env.APP_URL = originalAppUrl;
    }
    db.close();
  }
});
