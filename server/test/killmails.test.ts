import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { Response as UndiciResponse, type fetch as undiciFetch } from "undici";
import { migrate } from "../src/db.js";
import {
  computeFitHash,
  countOutstandingKillmailDays,
  fetchKillmails,
  isFittedModuleFlag,
  killmailDayAfterFailedRead,
  killmailDayDue,
  killmailErrorRetryDelayMs,
  killmailWindowDays,
  maxKillmailDaysPerRun,
  newestFinalKillmailDay,
  outstandingKillmailDays
} from "../src/fetchers/killmails.js";

// Charge type ids used across tests; isCharge mimics the types.category_id=8 lookup.
const CHARGE_IDS = new Set<number>([1000, 1001]);
const isCharge = (typeId: number): boolean => CHARGE_IDS.has(typeId);

function item(flag: number, typeId: number, destroyed = 1, dropped = 0): {
  item_type_id: number;
  flag: number;
  quantity_destroyed: number;
  quantity_dropped: number;
} {
  return { item_type_id: typeId, flag, quantity_destroyed: destroyed, quantity_dropped: dropped };
}

test("isFittedModuleFlag covers fitted slots and excludes cargo/drones", () => {
  // low/mid/high (11-34), rigs (92-99), subsystems (125-132)
  for (const flag of [11, 18, 19, 26, 27, 34, 92, 99, 125, 132]) {
    assert.equal(isFittedModuleFlag(flag), true, `flag ${flag} should be fitted`);
  }
  // cargo (5), drone bay (87), out-of-range boundaries
  for (const flag of [5, 10, 35, 87, 91, 100, 124, 133]) {
    assert.equal(isFittedModuleFlag(flag), false, `flag ${flag} should not be fitted`);
  }
});

test("same modules with different loaded ammo hash identically", () => {
  const ship = 11377; // Tristan
  const base = [item(27, 2000), item(19, 2001), item(11, 2002), item(92, 2003)];
  const withAmmoA = computeFitHash(ship, [...base, item(27, 1000)], isCharge);
  const withAmmoB = computeFitHash(ship, [...base, item(28, 1001)], isCharge);
  assert.equal(withAmmoA.fitHash, withAmmoB.fitHash);
  // charges are excluded from the buildable module list
  assert.deepEqual(
    withAmmoA.moduleList.map((m) => m.type_id),
    [2000, 2001, 2002, 2003]
  );
});

test("different module produces a different fit hash", () => {
  const ship = 11377;
  const a = computeFitHash(ship, [item(27, 2000), item(11, 2002)], isCharge);
  const b = computeFitHash(ship, [item(27, 2099), item(11, 2002)], isCharge);
  assert.notEqual(a.fitHash, b.fitHash);
});

test("same hull is irrelevant if hull differs", () => {
  const mods = [item(27, 2000), item(11, 2002)];
  assert.notEqual(computeFitHash(11377, mods, isCharge).fitHash, computeFitHash(593, mods, isCharge).fitHash);
});

test("identical modules in different slots aggregate quantity", () => {
  const fit = computeFitHash(11377, [item(27, 2000), item(28, 2000)], isCharge);
  assert.deepEqual(fit.moduleList, [{ type_id: 2000, qty: 2 }]);
  assert.equal(fit.moduleCount, 2);
});

test("cargo and drones are ignored even when not charges", () => {
  const fit = computeFitHash(11377, [item(27, 2000), item(5, 3000, 100), item(87, 3001, 5)], isCharge);
  assert.deepEqual(fit.moduleList, [{ type_id: 2000, qty: 1 }]);
});

test("naked hull yields a stable empty-fit hash", () => {
  const a = computeFitHash(11377, [], isCharge);
  const b = computeFitHash(11377, [item(5, 3000)], isCharge);
  assert.equal(a.fitHash, b.fitHash);
  assert.deepEqual(a.moduleList, []);
  assert.equal(a.moduleCount, 0);
});

// A two-kill EVE-Ref day archive (tar.bz2 of verbatim ESI killmail bodies, entries named
// killmails/<id>.json). Kill 128400001: a Tristan lost in Tama (lowsec, The Citadel) with two
// modules, loaded EMP S and EMP S in cargo. Kill 128400002: a highsec Jita loss the warzone filter
// drops.
const dayArchiveBase64 =
  "QlpoOTFBWSZTWWRT8e4AAlJfgOwAUAf/8IBABBr////6CAhAApzutqgBjDQ0AAAGgAAAABKmRMmQgEyYAAIZGmABIpNRlPIjMpowTJmk0yYATRoCpIgmTSYVHiNQ0GnpGnqB6nqYxPXwbPSl4ktgSHPn/qzQzTnjYySFRKfe9rvePBPgfNT41F8b/RhJaU81Fs7Y5WS55nMidxYUhiYkDGGSmnzhJVFqTLmVcY6hywGsCcsGB0FVUETKPhJZgeDjSfNURxARUtmYiwFosniVxGHsQSRM7Q0InolJmaSqhttzily3Lq/VrvX58mbqWTT3q1dWOKXpeuKtGpsv3oleTNEmTNEnQnNquBXMqHz0vIFEy3RBlmJAaxcyy+7k1c2WebJRuxxlcNG7o5tCs29rqrdUcIIhRIFaVDWRpSjYr6Iva9kHDRQpQUCA2Uv1TPK0iMsrRG+ZNtdDtPJ753KnutdT4FH5KYVKmLBdi+WVVMqq1q2fRmeOaZIwZu8801YMnkaHRg/xY8VFH/q3SWSqkLmA2bN7wciU8H7r/ZKcEfNRTpOicIckbJ8jU9HKExNEpqdbJLSdZqLrp1vizb2R5euDtN6ejsS6dE81juGZgl12QpULKUmCcTil5Ox2Ocscimq8xO0mE0YHNvlJdsUlz2t82lzFZgzdzZoTNT0ZPY4NZZqpyTiOSXWcb1O5M0ynuYGQzJ6pzaNXq4uSkuLSib13sevCn9qA4Gc+ha9kDTq+UAf4u5IpwoSDIp+PcA==";

function killmailDb(): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO systems(system_id, name, security_status, risk_tier, region_id, constellation_id) VALUES (30002813, 'Tama', 0.3, 'LOWSEC', 10000033, 20000410)").run();
  db.prepare("INSERT INTO systems(system_id, name, security_status, risk_tier, region_id, constellation_id) VALUES (30000142, 'Jita', 0.95, 'HIGHSEC', 10000002, 20000020)").run();
  db.prepare("INSERT INTO types(type_id, name, category_id) VALUES (21894, 'Republic Fleet EMP S', 8)").run();
  return db;
}

type ArchiveReply = "archive" | 404 | 500;

/** fetch stand-in for data.everef.net: answers each requested day from `replies`, records the order. */
function everefFetch(replies: Record<string, ArchiveReply>, requested: string[]) {
  return (async (input: unknown) => {
    const url = String(input);
    const day = /killmails-(\d{4}-\d{2}-\d{2})\.tar\.bz2$/.exec(url)?.[1];
    if (!day) throw new Error(`unexpected url ${url}`);
    requested.push(day);
    const reply = replies[day];
    if (reply === undefined) throw new Error(`test did not expect a request for ${day}`);
    if (reply === 404) return new UndiciResponse("<html>Not Found</html>", { status: 404, statusText: "Not Found" });
    if (reply === 500) return new UndiciResponse("upstream error", { status: 500, statusText: "Internal Server Error" });
    return new UndiciResponse(Buffer.from(dayArchiveBase64, "base64"), { status: 200 });
  }) as unknown as typeof undiciFetch;
}

async function withKillmailEnv<T>(work: () => Promise<T>): Promise<T> {
  const saved = {
    CONTACT_EMAIL: process.env.CONTACT_EMAIL,
    APP_URL: process.env.APP_URL,
    KILLMAILS_ENABLED: process.env.KILLMAILS_ENABLED,
    KILLMAILS_WARZONE_REGIONS: process.env.KILLMAILS_WARZONE_REGIONS,
    KILLMAILS_BACKFILL_DAYS: process.env.KILLMAILS_BACKFILL_DAYS,
    KILLMAILS_WINDOW_DAYS: process.env.KILLMAILS_WINDOW_DAYS
  };
  process.env.CONTACT_EMAIL = "tests@example.com";
  process.env.APP_URL = "https://app.example.test";
  process.env.KILLMAILS_ENABLED = "true";
  process.env.KILLMAILS_WARZONE_REGIONS = "";
  delete process.env.KILLMAILS_BACKFILL_DAYS;
  delete process.env.KILLMAILS_WINDOW_DAYS;
  const originalWarn = console.warn;
  const originalError = console.error;
  console.warn = () => {};
  console.error = () => {};
  try {
    return await work();
  } finally {
    console.warn = originalWarn;
    console.error = originalError;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function dayRows(db: Database.Database) {
  return db
    .prepare("SELECT day, status, attempts, killmails_kept, last_error FROM killmail_days ORDER BY day")
    .all() as Array<{ day: string; status: string; attempts: number; killmails_kept: number | null; last_error: string | null }>;
}

function fetcherRow(db: Database.Database) {
  return db.prepare("SELECT last_success, last_error_at, last_error_msg, last_warning_msg FROM fetcher_status WHERE name='killmails'").get() as {
    last_success: string | null;
    last_error_at: string | null;
    last_error_msg: string | null;
    last_warning_msg: string | null;
  };
}

// 14:00 UTC on 2026-12-03: 2026-12-02 is the newest final day.
const killmailNow = Date.parse("2026-12-03T14:00:00Z");

test("killmail window: the newest final day is yesterday from 12:30 UTC, the day before until then", () => {
  assert.equal(newestFinalKillmailDay(Date.parse("2026-12-03T12:29:59Z")), "2026-12-01");
  assert.equal(newestFinalKillmailDay(Date.parse("2026-12-03T12:30:00Z")), "2026-12-02");
  assert.deepEqual(killmailWindowDays(killmailNow, 3), ["2026-11-30", "2026-12-01", "2026-12-02"]);
  assert.equal(killmailWindowDays(killmailNow, 90)[0], "2026-09-04");
});

test("fetchKillmails backfills every missing day in the window, newest first, and records each outcome", async () => {
  const db = killmailDb();
  try {
    // 2026-11-29 was ingested before killmail_days existed: it has rows but no tracking row.
    db.prepare(
      "INSERT INTO killmails(killmail_id, killmail_time, solar_system_id, region_id, victim_ship_type_id, attacker_count, fit_hash, ingested_at) VALUES (128300001, '2026-11-29T07:12:55Z', 30002813, 10000033, 587, 3, 'f0', '2026-11-30T12:30:40Z')"
    ).run();
    const requested: string[] = [];
    const fetchImpl = everefFetch(
      { "2026-12-02": 404, "2026-12-01": "archive", "2026-11-30": 500, "2026-11-28": "archive" },
      requested
    );

    await withKillmailEnv(() =>
      assert.rejects(fetchKillmails(db, { nowMs: killmailNow, backfillDays: 5, fetchImpl }), /2026-11-30: EVE-Ref 500/)
    );

    assert.deepEqual(requested, ["2026-12-02", "2026-12-01", "2026-11-30", "2026-11-28"]);
    assert.deepEqual(
      dayRows(db).map((row) => [row.day, row.status, row.attempts, row.killmails_kept]),
      [
        ["2026-11-28", "ingested", 1, 1],
        ["2026-11-29", "ingested", 0, 1],
        ["2026-11-30", "pending", 1, null],
        ["2026-12-01", "ingested", 1, 1],
        ["2026-12-02", "pending", 1, null]
      ]
    );
    assert.match(dayRows(db)[2]!.last_error ?? "", /EVE-Ref 500/);
    assert.match(dayRows(db)[4]!.last_error ?? "", /not published/);
    // Only the lowsec warzone kill is kept; re-reading 2026-11-28 and 2026-12-01 (same archive) stays idempotent.
    assert.deepEqual(db.prepare("SELECT killmail_id FROM killmails ORDER BY killmail_id").all(), [
      { killmail_id: 128300001 },
      { killmail_id: 128400001 }
    ]);
    const status = fetcherRow(db);
    assert.ok(status.last_error_at, "a failed download fails the run so the catch-up retries it");
    assert.equal(status.last_success, null);
  } finally {
    db.close();
  }
});

test("fetchKillmails retries a pending day on the next run, never reads before the window, and forgets days past 90", async () => {
  const db = killmailDb();
  try {
    const insertDay = db.prepare(
      "INSERT INTO killmail_days(day, status, attempts, killmails_kept, last_attempt_at, last_error, updated_at) VALUES (?, ?, ?, ?, NULL, NULL, '2026-12-02T12:37:00Z')"
    );
    for (const day of ["2026-11-29", "2026-11-30", "2026-12-01"]) insertDay.run(day, "ingested", 1, 3000);
    insertDay.run("2026-12-02", "pending", 1, null);
    // Outside the 5-day window ending 2026-12-02 but inside the 90-day retention: kept, not fetched.
    insertDay.run("2026-11-20", "pending", 2, null);
    // Past the 90-day retention (window starts 2026-09-04): its tracking row is dropped.
    insertDay.run("2026-09-01", "missing", 3, null);
    const requested: string[] = [];

    const summary = await withKillmailEnv(() =>
      fetchKillmails(db, {
        nowMs: killmailNow,
        backfillDays: 5,
        fetchImpl: everefFetch({ "2026-12-02": "archive", "2026-11-28": "archive" }, requested)
      })
    );

    assert.deepEqual(requested, ["2026-12-02", "2026-11-28"]);
    assert.deepEqual(summary.days_outstanding, []);
    assert.deepEqual(
      dayRows(db).map((row) => [row.day, row.status, row.attempts]),
      [
        ["2026-11-20", "pending", 2],
        ["2026-11-28", "ingested", 1],
        ["2026-11-29", "ingested", 1],
        ["2026-11-30", "ingested", 1],
        ["2026-12-01", "ingested", 1],
        ["2026-12-02", "ingested", 2]
      ]
    );
    assert.equal(fetcherRow(db).last_warning_msg, null);
  } finally {
    db.close();
  }
});

test("fetchKillmails keeps a recent unpublished day pending, gives up on one a week old, and reports it every run", async () => {
  const db = killmailDb();
  try {
    const insertDay = db.prepare(
      "INSERT INTO killmail_days(day, status, attempts, not_found_attempts, killmails_kept, last_attempt_at, last_error, updated_at) VALUES (?, ?, ?, ?, ?, NULL, ?, '2026-12-02T12:37:00Z')"
    );
    const window = killmailWindowDays(killmailNow, 10);
    assert.deepEqual([window[0], window.at(-1)], ["2026-11-23", "2026-12-02"]);
    for (const day of window) {
      if (!["2026-11-24", "2026-11-28", "2026-12-02"].includes(day)) insertDay.run(day, "ingested", 1, 0, 3000, null);
    }
    // Two 404s already and ended more than a week ago: the third 404 gives it up.
    insertDay.run("2026-11-24", "pending", 2, 2, null, "archive not published (EVE-Ref 404)");
    // Thirty 404s but ended only five days ago: EVE-Ref stalls sometimes and publishes the
    // backlog later, so the day stays pending. Before: given up after 3 404s and 3 days.
    insertDay.run("2026-11-28", "pending", 30, 30, null, "archive not published (EVE-Ref 404)");
    // Five 404s and ended yesterday.
    insertDay.run("2026-12-02", "pending", 5, 5, null, "archive not published (EVE-Ref 404)");
    const requested: string[] = [];
    const fetchImpl = everefFetch({ "2026-12-02": 404, "2026-11-28": 404, "2026-11-24": 404 }, requested);

    const first = await withKillmailEnv(() => fetchKillmails(db, { nowMs: killmailNow, backfillDays: 10, fetchImpl }));

    assert.deepEqual(requested, ["2026-12-02", "2026-11-28", "2026-11-24"]);
    assert.deepEqual(first.days_given_up, ["2026-11-24"]);
    assert.deepEqual(first.days_missing, ["2026-11-24"]);
    assert.deepEqual(first.days_outstanding, ["2026-11-28", "2026-12-02"]);
    assert.deepEqual(
      dayRows(db).filter((row) => row.status !== "ingested").map((row) => [row.day, row.status, row.attempts]),
      [
        ["2026-11-24", "missing", 3],
        ["2026-11-28", "pending", 31],
        ["2026-12-02", "pending", 6]
      ]
    );
    const firstWarning = fetcherRow(db).last_warning_msg ?? "";
    assert.match(firstWarning, /no killmail archive yet for 2026-12-02, 2026-11-28; will retry/);
    assert.match(firstWarning, /gave up on killmail day\(s\) 2026-11-24 after 3 EVE-Ref 404s and a week/);

    // An hour later (the catch-up): the missing day is not asked for again but is still reported.
    requested.length = 0;
    const second = await withKillmailEnv(() =>
      fetchKillmails(db, { nowMs: killmailNow + 60 * 60 * 1000, backfillDays: 10, fetchImpl })
    );
    assert.deepEqual(requested, ["2026-12-02", "2026-11-28"]);
    assert.deepEqual(second.days_missing, ["2026-11-24"]);
    assert.match(fetcherRow(db).last_warning_msg ?? "", /missing 1 day\(s\) EVE-Ref has not published: 2026-11-24/);

    // The next day EVE-Ref has published its backlog: the missing day's daily re-check reads it.
    requested.length = 0;
    const third = await withKillmailEnv(() =>
      fetchKillmails(db, {
        nowMs: killmailNow + 21 * 60 * 60 * 1000,
        backfillDays: 10,
        fetchImpl: everefFetch({ "2026-12-02": "archive", "2026-11-28": "archive", "2026-11-24": "archive" }, requested)
      })
    );
    assert.deepEqual(requested, ["2026-12-02", "2026-11-28", "2026-11-24"]);
    assert.deepEqual(third.days_missing, []);
    assert.deepEqual(third.days_outstanding, []);
    assert.equal(dayRows(db).find((row) => row.day === "2026-11-24")?.status, "ingested");
  } finally {
    db.close();
  }
});

test("fetchKillmails reads at most maxKillmailDaysPerRun days and leaves the rest outstanding", async () => {
  const db = killmailDb();
  try {
    const window = killmailWindowDays(killmailNow, 10);
    const replies = Object.fromEntries(window.map((day) => [day, "archive" as const]));
    const requested: string[] = [];

    const summary = await withKillmailEnv(() =>
      fetchKillmails(db, { nowMs: killmailNow, backfillDays: 10, fetchImpl: everefFetch(replies, requested) })
    );

    assert.equal(maxKillmailDaysPerRun, 7);
    assert.deepEqual(requested, window.slice(-7).reverse());
    assert.deepEqual(summary.days_outstanding, window.slice(0, 3));
    assert.equal(countOutstandingKillmailDaysFor(db, 10), 3);
    assert.match(fetcherRow(db).last_warning_msg ?? "", /3 killmail day\(s\) left for later runs/);
  } finally {
    db.close();
  }
});

function countOutstandingKillmailDaysFor(db: Database.Database, windowDays: number): number {
  const window = killmailWindowDays(killmailNow, windowDays);
  const rows = db.prepare("SELECT day, status FROM killmail_days").all() as Array<{ day: string; status: string }>;
  const status = new Map(rows.map((row) => [row.day, row.status as "ingested" | "pending" | "missing"]));
  return outstandingKillmailDays(window, status).length;
}

test("fetchKillmails refuses a window or an explicit date beyond the 90-day retention", async () => {
  const db = killmailDb();
  try {
    const requested: string[] = [];
    const fetchImpl = everefFetch({}, requested);
    await withKillmailEnv(async () => {
      await assert.rejects(
        fetchKillmails(db, { nowMs: killmailNow, backfillDays: 91, fetchImpl }),
        /backfill window must be 1\.\.90 days, got 91/
      );
      await assert.rejects(
        fetchKillmails(db, { nowMs: killmailNow, date: "2026-09-03", fetchImpl }),
        /2026-09-03 is outside the 90-day window 2026-09-04\.\.2026-12-02/
      );
      // Today's archive is still growing; reading it would record a partial day as ingested.
      await assert.rejects(fetchKillmails(db, { nowMs: killmailNow, date: "2026-12-03", fetchImpl }), /outside the 90-day window/);
    });
    assert.deepEqual(requested, []);
  } finally {
    db.close();
  }
});

test("fetchKillmails never gives up a day because downloads keep failing, and backs off between retries", async () => {
  const db = killmailDb();
  try {
    const insertDay = db.prepare(
      "INSERT INTO killmail_days(day, status, attempts, not_found_attempts, error_attempts, killmails_kept, last_attempt_at, last_error, updated_at) VALUES (?, ?, ?, 0, ?, ?, NULL, ?, '2026-12-02T12:37:00Z')"
    );
    for (const day of ["2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"]) insertDay.run(day, "ingested", 1, 0, 3000, null);
    // Ended a week ago, five failed downloads, never a 404: EVE-Ref was down or the archive is
    // corrupt, which says nothing about whether the day exists.
    insertDay.run("2026-11-28", "pending", 5, 5, null, "EVE-Ref 502 Bad Gateway");
    const requested: string[] = [];
    const failing = everefFetch({ "2026-11-28": 500, "2026-12-03": "archive" }, requested);

    await withKillmailEnv(() =>
      assert.rejects(
        fetchKillmails(db, { nowMs: killmailNow, backfillDays: 5, fetchImpl: failing }),
        /killmail archive download failed for 2026-11-28: EVE-Ref 500/
      )
    );

    assert.deepEqual(requested, ["2026-11-28"]);
    const row = db.prepare("SELECT status, attempts, error_attempts, next_attempt_at, last_error FROM killmail_days WHERE day='2026-11-28'").get() as {
      status: string;
      attempts: number;
      error_attempts: number;
      next_attempt_at: string | null;
      last_error: string | null;
    };
    // Sixth failure: next try a day later. Before: every hourly catch-up downloaded it again.
    assert.deepEqual([row.status, row.attempts, row.error_attempts, row.next_attempt_at], [
      "pending",
      6,
      6,
      "2026-12-04T14:00:00.000Z"
    ]);
    assert.match(row.last_error ?? "", /EVE-Ref 500/);

    // The hourly catch-up an hour later does not download it, and does not count it as due.
    requested.length = 0;
    await withKillmailEnv(async () => {
      process.env.KILLMAILS_WINDOW_DAYS = "5";
      assert.equal(countOutstandingKillmailDays(db, killmailNow + 60 * 60 * 1000), 0);
      const later = await fetchKillmails(db, { nowMs: killmailNow + 60 * 60 * 1000, backfillDays: 5, fetchImpl: failing });
      assert.deepEqual(later.days_retry_later, ["2026-11-28"]);
    });
    assert.deepEqual(requested, []);
    assert.match(fetcherRow(db).last_warning_msg ?? "", /download failed earlier for 2026-11-28; waiting before the next retry/);

    // A day later (12-03 is now final too) it is tried again.
    await withKillmailEnv(() =>
      assert.rejects(
        fetchKillmails(db, { nowMs: killmailNow + 24 * 60 * 60 * 1000, backfillDays: 6, fetchImpl: failing }),
        /download failed for 2026-11-28/
      )
    );
    assert.deepEqual(requested, ["2026-12-03", "2026-11-28"]);
  } finally {
    db.close();
  }
});

test("killmail day state: 404s give a day up only after a week, errors back off, missing days are re-checked daily", () => {
  const now = Date.parse("2026-12-03T14:00:00Z");
  const pending = (notFound: number, errors: number) => ({
    status: "pending" as const,
    attempts: notFound + errors,
    not_found_attempts: notFound,
    error_attempts: errors,
    next_attempt_at: null
  });

  // A day EVE-Ref has not published yet: tried again on the next run.
  assert.deepEqual(killmailDayAfterFailedRead("2026-12-02", undefined, "not-found", now), {
    status: "pending",
    attempts: 1,
    not_found_attempts: 1,
    error_attempts: 0,
    next_attempt_at: null
  });
  // Ended six days ago: still pending however many 404s.
  assert.equal(killmailDayAfterFailedRead("2026-11-26", pending(40, 0), "not-found", now).status, "pending");
  // Ended seven days ago with three 404s: missing, re-checked 20 hours later.
  assert.deepEqual(killmailDayAfterFailedRead("2026-11-25", pending(2, 0), "not-found", now), {
    status: "missing",
    attempts: 3,
    not_found_attempts: 3,
    error_attempts: 0,
    next_attempt_at: "2026-12-04T10:00:00.000Z"
  });
  // A missing day stays missing on another 404 or an error, and is asked for again a day later.
  const missing = { ...pending(5, 0), status: "missing" as const };
  assert.equal(killmailDayAfterFailedRead("2026-11-10", missing, "error", now).status, "missing");
  assert.equal(killmailDayAfterFailedRead("2026-11-10", missing, "not-found", now).next_attempt_at, "2026-12-04T10:00:00.000Z");
  // Errors never give a day up; they back off: next run, then 2, 4, 8, 16 hours, then daily.
  assert.equal(killmailDayAfterFailedRead("2026-09-10", pending(0, 40), "error", now).status, "pending");
  assert.deepEqual(
    [1, 2, 3, 4, 5, 6, 30].map((errors) => killmailErrorRetryDelayMs(errors) / 3_600_000),
    [0, 2, 4, 8, 16, 24, 24]
  );

  assert.equal(killmailDayDue("2026-12-02", undefined, now), true);
  assert.equal(killmailDayDue("2026-12-02", { ...pending(1, 0), status: "ingested" }, now), false);
  assert.equal(killmailDayDue("2026-12-02", { ...pending(0, 2), next_attempt_at: "2026-12-03T14:00:00.000Z" }, now), true);
  assert.equal(killmailDayDue("2026-12-02", { ...pending(0, 2), next_attempt_at: "2026-12-03T14:00:00.001Z" }, now), false);
  assert.throws(() => killmailDayDue("2026-12-02", { ...pending(0, 2), next_attempt_at: "soon" }, now), /not a timestamp: soon/);
});

test("fetchKillmails ignores the retired KILLMAILS_BACKFILL_DAYS and takes its window from KILLMAILS_WINDOW_DAYS", async () => {
  const db = killmailDb();
  try {
    const requested: string[] = [];
    const summary = await withKillmailEnv(async () => {
      // The value the old .env.example shipped with, when the variable meant "days back per run".
      process.env.KILLMAILS_BACKFILL_DAYS = "1";
      const replies: Record<string, ArchiveReply> = {
        "2026-12-02": "archive",
        "2026-12-01": 404,
        "2026-11-30": 404,
        "2026-11-29": 404,
        "2026-11-28": 404,
        "2026-11-27": 404,
        "2026-11-26": 404
      };
      return fetchKillmails(db, { nowMs: killmailNow, fetchImpl: everefFetch(replies, requested) });
    });
    // The leftover 1 does not shrink the window: all 90 days are tracked and the newest 7 are read.
    assert.equal(summary.window_days, 90);
    assert.deepEqual(requested, ["2026-12-02", "2026-12-01", "2026-11-30", "2026-11-29", "2026-11-28", "2026-11-27", "2026-11-26"]);
    assert.doesNotMatch(fetcherRow(db).last_warning_msg ?? "", /KILLMAILS_BACKFILL_DAYS/);

    const narrowed = killmailDb();
    try {
      const narrowedRequested: string[] = [];
      const narrowedSummary = await withKillmailEnv(async () => {
        process.env.KILLMAILS_WINDOW_DAYS = "1";
        return fetchKillmails(narrowed, { nowMs: killmailNow, fetchImpl: everefFetch({ "2026-12-02": "archive" }, narrowedRequested) });
      });
      assert.equal(narrowedSummary.window_days, 1);
      assert.deepEqual(narrowedRequested, ["2026-12-02"]);
    } finally {
      narrowed.close();
    }
  } finally {
    db.close();
  }
});
