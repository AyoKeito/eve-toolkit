import "dotenv/config";
import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import {
  fetchHistory,
  historyProbeTypeIds,
  latestPublishedHistoryDay,
  resolveHistoryWindowEnd,
  summarizeHistory,
  type HistoryDay
} from "../src/fetchers/esi-history.js";
import { captureConsole } from "./test-output.js";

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

test("fetchHistory keeps a type's history row on an empty ESI body, fetches the rest, and records the skip", async (t) => {
  const warn = captureConsole(t, "warn");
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
    // The only stored row (1005, 20 days) is no probe type, so the window ends at the clock's day
    // and the run says so; then it logs the skip once, with the message it records.
    assert.deepEqual(warn.events(), [
      { component: "fetcher", fetcher: "esi-history", event: "history_no_probe_types", clock_day: "2026-05-04", window_end: "2026-05-04" },
      {
        component: "fetcher",
        fetcher: "esi-history",
        event: "partial_run",
        message: "1 of 20 market history types got an empty ESI body and kept their previous rows (ids 1005)"
      }
    ]);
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
  assert.deepEqual(summarizeHistory(days, latestPublishedHistoryDay(new Date("2026-12-03T11:20:00Z"))), {
    avgDailyVolume28d: 0,
    medianPrice28d: null,
    maxPrice28d: null,
    days: 0
  });
  // Seen from inside the trading period, the same records do count.
  const live = summarizeHistory(days, latestPublishedHistoryDay(new Date("2026-10-13T11:20:00Z")));
  assert.equal(live.days, 10);
  assert.equal(live.avgDailyVolume28d, (10 * 13_000) / 28);
  assert.equal(live.medianPrice28d, 1816);
});

test("the history window is the 28 UTC days ending yesterday, inclusive at both ends", () => {
  const day = (date: string, volume: number) => ({ average: 100, date, highest: 100, lowest: 100, order_count: 1, volume });
  // Clock 2026-06-10 11:05 UTC: ESI has published 06-09, so the window is [05-13, 06-09].
  const summary = summarizeHistory(
    [day("2026-06-10", 1000), day("2026-06-09", 28), day("2026-05-13", 28), day("2026-05-12", 1000)],
    latestPublishedHistoryDay(new Date("2026-06-10T11:05:00Z"))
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
  const morning = summarizeHistory(published, latestPublishedHistoryDay(new Date("2026-12-03T08:00:00Z")));
  // A window ending 12-02 would hold 27 trading days and understate volume by 1/28.
  assert.equal(morning.days, 28);
  assert.equal(morning.avgDailyVolume28d, 2_800);
});

test("fetchHistory recomputes a dead item's row from a cached, unchanged ESI body as the window moves", async (t) => {
  const warn = captureConsole(t, "warn");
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
    // A first run, with no stored history, has nothing to probe and logs nothing.
    assert.deepEqual(warn.events(), []);

    // Weeks later ESI (here: the cached body, no new request) still returns the same two records.
    assert.equal(await fetchHistory(db, 1, clockAt("2026-12-03T11:20:00Z")), 1);
    assert.equal(requests, 1);
    assert.deepEqual(read(), { avg_daily_volume_28d: 0, median_price_28d: null, max_price_28d: null, days: 0 });
    // The run's one type has a stored row of 2 trading days, so it is no probe: the window ends
    // at the clock's day, and the run logs that once.
    assert.deepEqual(warn.events(), [
      { component: "fetcher", fetcher: "esi-history", event: "history_no_probe_types", clock_day: "2026-12-02", window_end: "2026-12-02" }
    ]);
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

// --- The window ends at the newest day ESI has published (resolveHistoryWindowEnd) ---

/** Daily records from `from` to `to` inclusive, shaped like ESI's Tritanium history (2026-12-03). */
function dailyHistory(from: string, to: string, volumeOn: (index: number) => number): HistoryDay[] {
  const days: HistoryDay[] = [];
  for (let ms = Date.parse(`${from}T00:00:00Z`), index = 0; ms <= Date.parse(`${to}T00:00:00Z`); ms += 86_400_000, index += 1) {
    days.push({ average: 3.99, date: new Date(ms).toISOString().slice(0, 10), highest: 4.03, lowest: 3.77, order_count: 1377, volume: volumeOn(index) });
  }
  return days;
}

/**
 * The run's types: Tritanium (34) and Pyerite (35) with the history rows production stored on
 * 2026-12-03, so they are the probes; 10 stopped trading on 2026-10-12; 12 has no stored row.
 * Without `storedProbes`, no type has a stored row (a first run): there is nothing to probe.
 * `storedDays` is the trading-day count of the two stored rows.
 */
function createProbeDb(storedProbes = true, storedDays = 28): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");
  for (const [typeId, name] of [[34, "Tritanium"], [35, "Pyerite"], [10, "Stopped trading"], [12, "No stored history"]] as const) {
    db.prepare("INSERT INTO types(type_id, name) VALUES (?, ?)").run(typeId, name);
    db.prepare("INSERT INTO offer_market_types(offer_id, type_id, role) VALUES (?, ?, 'PRODUCT')").run(typeId, typeId);
  }
  if (!storedProbes) return db;
  const stored = db.prepare(
    "INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at) VALUES (?, ?, ?, ?, ?, '2026-12-03T11:20:00.012Z')"
  );
  stored.run(34, 5735467099.53571, 4.11, 4.33, storedDays);
  stored.run(35, 3069784934.28571, 16.005, 17.42, storedDays);
  return db;
}

interface ProbeRun {
  rows: Map<number, { avg_daily_volume_28d: number; days: number }>;
  status: { last_success: string | null; last_error_at: string | null; last_warning_msg: string | null };
  requests: Map<number, number>;
  /** The run's console.warn lines, parsed (the fetcher writes one JSON object per line). */
  warnings: Array<Record<string, unknown>>;
}

/** fetchHistory with the clock at `clockIso` against ESI bodies from `bodies` (type id -> records). */
async function runWithBodies(
  clockIso: string,
  bodies: (typeId: number) => HistoryDay[],
  options: { storedProbes?: boolean; storedDays?: number } = {}
): Promise<ProbeRun> {
  const db = createProbeDb(options.storedProbes ?? true, options.storedDays ?? 28);
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  const warnings: Array<Record<string, unknown>> = [];
  console.warn = (line: unknown) => {
    warnings.push(JSON.parse(String(line)) as Record<string, unknown>);
  };
  const requests = new Map<number, number>();
  globalThis.fetch = async (input) => {
    const typeId = Number(new URL(String(input)).searchParams.get("type_id"));
    requests.set(typeId, (requests.get(typeId) ?? 0) + 1);
    return new Response(JSON.stringify(bodies(typeId)), {
      status: 200,
      headers: { expires: new Date(Date.now() + 60_000).toUTCString() }
    });
  };
  try {
    await fetchHistory(db, undefined, clockAt(clockIso));
    const rows = new Map(
      (db.prepare("SELECT type_id, avg_daily_volume_28d, days FROM history").all() as Array<{ type_id: number; avg_daily_volume_28d: number; days: number }>).map(
        (row) => [row.type_id, { avg_daily_volume_28d: row.avg_daily_volume_28d, days: row.days }]
      )
    );
    const status = db
      .prepare("SELECT last_success, last_error_at, last_warning_msg FROM fetcher_status WHERE name='esi-history'")
      .get() as ProbeRun["status"];
    return { rows, status, requests, warnings };
  } finally {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
    db.close();
  }
}

/** ESI with history up to `newest`: daily trades for 34, 35 and 12; 10 stopped on 2026-10-12. */
function esiPublishedThrough(newest: string): (typeId: number) => HistoryDay[] {
  return (typeId) =>
    typeId === 10
      ? dailyHistory("2026-10-03", "2026-10-12", () => 13_000)
      : dailyHistory("2025-11-01", newest, (index) => 6_000_000_000 + index * 1_000_000 + typeId);
}

test("history published a day late: the window ends at the newest published day, as a run a day earlier would, with no zero day", async () => {
  // 12:17 on 2026-12-03: by the clock ESI has published 12-02, but its bodies still end at 12-01.
  const late = await runWithBodies("2026-12-03T12:17:00Z", esiPublishedThrough("2026-12-01"));
  // The same bodies on 2026-12-02 at 12:17, when 12-01 was the newest day by the clock too.
  const dayBefore = await runWithBodies("2026-12-02T12:17:00Z", esiPublishedThrough("2026-12-01"));

  for (const typeId of [34, 35, 12]) {
    // A window ending 12-02 would hold 27 trading days and a zero day: 27/28 of the volume.
    assert.equal(late.rows.get(typeId)?.days, 28, `type ${typeId}`);
    assert.equal(late.rows.get(typeId)?.avg_daily_volume_28d, dayBefore.rows.get(typeId)?.avg_daily_volume_28d, `type ${typeId}`);
  }
  // An item that stopped trading still decays to zero: its own newest record is not the window end.
  assert.deepEqual(late.rows.get(10), { avg_daily_volume_28d: 0, days: 0 });
  // One day behind is ESI publishing late: logged, but the run is clean.
  assert.ok(late.status.last_success);
  assert.equal(late.status.last_error_at, null);
  assert.equal(late.status.last_warning_msg, null);
  assert.deepEqual(
    late.warnings.map((line) => [line.event, line.published_day, line.clock_day, line.lag_days]),
    [["history_day_behind_clock", "2026-12-01", "2026-12-02", 1]]
  );
  // The probes are the run's own types: their bodies come from esi_cache in the loop.
  assert.deepEqual([...late.requests.values()], [1, 1, 1, 1]);
});

test("history standing still for two days is recorded as a run warning; current history is not", async () => {
  const stalled = await runWithBodies("2026-12-03T12:17:00Z", esiPublishedThrough("2026-11-30"));
  assert.ok(stalled.status.last_success, "the run still succeeds");
  assert.equal(stalled.status.last_error_at, null);
  assert.match(
    stalled.status.last_warning_msg ?? "",
    /^ESI market history ends at 2026-11-30, 2 days before 2026-12-02 \(probed types 34, 35\); the 28-day window ends at 2026-11-30$/
  );
  assert.equal(stalled.rows.get(34)?.days, 28);

  const current = await runWithBodies("2026-12-03T12:17:00Z", esiPublishedThrough("2026-12-02"));
  assert.equal(current.status.last_warning_msg, null);
  assert.equal(current.rows.get(34)?.days, 28);
  assert.deepEqual(current.rows.get(10), { avg_daily_volume_28d: 0, days: 0 });
});

test("probes that come back empty leave the window at the clock's day", async () => {
  // Tritanium and Pyerite answer `[]`; type 12, which is not a probe, trades through 12-01.
  const run = await runWithBodies("2026-12-03T12:17:00Z", (typeId) =>
    typeId === 34 || typeId === 35 ? [] : esiPublishedThrough("2026-12-01")(typeId)
  );
  // The clock's window [11-05, 12-02]: 27 of type 12's days fall in it.
  assert.equal(run.rows.get(12)?.days, 27);
  // The fallback is logged, since types that trade every day answering with nothing is an ESI
  // fault; the run's status is unchanged.
  assert.deepEqual(run.warnings, [
    {
      component: "fetcher",
      fetcher: "esi-history",
      event: "history_probe_empty",
      probed_type_ids: [34, 35],
      clock_day: "2026-12-02",
      window_end: "2026-12-02"
    }
  ]);
  assert.ok(run.status.last_success);
  assert.equal(run.status.last_error_at, null);
  assert.equal(run.status.last_warning_msg, null);

  // With no stored history there is nothing to probe: the clock's day, and nothing to log.
  const fresh = await runWithBodies("2026-12-03T12:17:00Z", esiPublishedThrough("2026-12-01"), { storedProbes: false });
  assert.equal(fresh.rows.get(12)?.days, 27);
  assert.deepEqual(fresh.warnings, []);
});

test("stored rows that missed one day are still probed; stored history with no probe type is logged", async () => {
  // The run before ended its window at the clock's day while ESI was a day late, so Tritanium and
  // Pyerite are stored with 27 days. ESI is late again: the probes still find the published day.
  const late = await runWithBodies("2026-12-03T12:17:00Z", esiPublishedThrough("2026-12-01"), { storedDays: 27 });
  assert.equal(late.rows.get(12)?.days, 28);
  assert.deepEqual(
    late.warnings.map((warning) => warning.event),
    ["history_day_behind_clock"]
  );

  // Stored history in which no type traded on 27 days: nothing to probe, so the clock's day, and
  // one line that says so. The run's status is unchanged.
  const none = await runWithBodies("2026-12-03T12:17:00Z", esiPublishedThrough("2026-12-01"), { storedDays: 26 });
  assert.equal(none.rows.get(12)?.days, 27);
  assert.deepEqual(none.warnings, [
    { component: "fetcher", fetcher: "esi-history", event: "history_no_probe_types", clock_day: "2026-12-02", window_end: "2026-12-02" }
  ]);
  assert.ok(none.status.last_success);
  assert.equal(none.status.last_error_at, null);
  assert.equal(none.status.last_warning_msg, null);
});

test("resolveHistoryWindowEnd: newest probed day, never later than the clock's, the clock's when nothing answers", async () => {
  const bodies: Record<number, HistoryDay[] | null | undefined> = {
    34: dailyHistory("2026-11-01", "2026-12-01", () => 1),
    // Stopped trading: its newest record does not hold the window back.
    36: dailyHistory("2026-10-01", "2026-10-12", () => 1),
    37: null,
    38: [],
    39: undefined
  };
  const request = async (typeId: number) => bodies[typeId];

  assert.deepEqual(await resolveHistoryWindowEnd([36, 34, 37], request, "2026-12-02"), {
    windowEnd: "2026-12-01",
    clockDay: "2026-12-02",
    newestProbedDay: "2026-12-01",
    probedTypeIds: [36, 34, 37]
  });
  // ESI published early (Last-Modified 11:03:20 on 2026-12-04): the clock's day still bounds the window.
  assert.equal((await resolveHistoryWindowEnd([34], request, "2026-11-30")).windowEnd, "2026-11-30");
  // Every probe empty (null, [] or unknown to ESI), or nothing to probe: the clock's day.
  assert.deepEqual(await resolveHistoryWindowEnd([37, 38, 39], request, "2026-12-02"), {
    windowEnd: "2026-12-02",
    clockDay: "2026-12-02",
    newestProbedDay: null,
    probedTypeIds: [37, 38, 39]
  });
  assert.equal((await resolveHistoryWindowEnd([], request, "2026-12-02")).windowEnd, "2026-12-02");
});

test("historyProbeTypeIds picks the run's types with the highest stored volume", () => {
  const db = createProbeDb();
  try {
    db.prepare(
      `INSERT INTO history(type_id, avg_daily_volume_28d, median_price_28d, max_price_28d, days, updated_at) VALUES
        (36, 644197533.464286, 56.99, 59.91, 28, '2026-12-03T11:20:00.013Z'),
        (10, 0, NULL, NULL, 0, '2026-12-03T11:20:00.013Z'),
        (12, 9000000000, 1816, 1900, 26, '2026-12-03T11:20:00.013Z')`
    ).run();
    // 36 is not one of the run's types; 10 has no volume; 12 has the most volume but did not trade
    // on two days of its window, so it may be on its way out and is not a probe.
    assert.deepEqual(historyProbeTypeIds(db, [10, 12, 34, 35]), [34, 35]);
    assert.deepEqual(historyProbeTypeIds(db, [10, 12, 34, 35], 1), [34]);
    assert.deepEqual(historyProbeTypeIds(db, [10, 12]), []);

    // A run that ended its window at the clock's day while ESI was a day late stores 27 days for
    // every liquid type. They stay probes, so the next run can still read the published day.
    db.prepare("UPDATE history SET days = 27 WHERE type_id IN (34, 35)").run();
    assert.deepEqual(historyProbeTypeIds(db, [10, 12, 34, 35]), [34, 35]);
    db.prepare("UPDATE history SET days = 26 WHERE type_id IN (34, 35)").run();
    assert.deepEqual(historyProbeTypeIds(db, [10, 12, 34, 35]), []);
  } finally {
    db.close();
  }
});
