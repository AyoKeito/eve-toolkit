import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { killmailRetentionDays, killmailWindowDays, oldestRetainedKillmailDay } from "../src/fetchers/killmails.js";
import { snapshotDataVersion } from "../src/lib/compute-generation.js";
import { pruneOldKillmails } from "../src/jobs/killmail-retention.js";

// 13:00 UTC on 2026-12-03: the newest final archive day is 2026-12-02, so the 90-day window
// is 2026-09-04..2026-12-02.
const nowMs = Date.parse("2026-12-03T13:00:00Z");

const fitShared = "ca664da195bba70336afde61aea7ca69fdd297d6";
const fitOldOnly = "5f0c3b2e1d9a8f7e6d5c4b3a291807f6e5d4c3b2";
const fitNewOnly = "9b8a7f6e5d4c3b2a1908f7e6d5c4b3a291807f6e";

function seedDb(): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  const insertFit = db.prepare(`
    INSERT INTO fits(fit_hash, ship_type_id, module_list_json, module_count, loss_count, first_seen, last_seen)
    VALUES (?, 12042, '[{"type_id":448,"qty":1},{"type_id":527,"qty":1},{"type_id":3178,"qty":3}]', 5, ?, ?, ?)
  `);
  insertFit.run(fitShared, 2, "2026-05-25T00:01:07Z", "2026-11-28T02:27:59Z");
  insertFit.run(fitOldOnly, 1, "2026-09-03T23:59:59Z", "2026-09-03T23:59:59Z");
  insertFit.run(fitNewOnly, 1, "2026-09-04T00:00:00Z", "2026-09-04T00:00:00Z");
  return db;
}

function insertKillmail(db: Database.Database, killmailId: number, killmailTime: string, fitHash: string | null): void {
  db.prepare(`
    INSERT INTO killmails(killmail_id, killmail_time, solar_system_id, region_id, victim_ship_type_id,
      victim_character_id, victim_corporation_id, victim_alliance_id, victim_faction_id, attacker_count,
      fit_hash, hash, ingested_at)
    VALUES (?, ?, 30002807, 10000033, 12042, 293325234, 1000181, NULL, 500004, 2, ?, NULL, '2026-06-24T22:08:35.292Z')
  `).run(killmailId, killmailTime, fitHash);
  const insertItem = db.prepare("INSERT INTO killmail_items(killmail_id, flag, type_id, quantity) VALUES (?, ?, ?, ?)");
  insertItem.run(killmailId, 27, 448, 1);
  insertItem.run(killmailId, 19, 527, 1);
  insertItem.run(killmailId, 5, 3178, 3);
}

function ids(db: Database.Database, sql: string): number[] {
  return db.prepare(sql).pluck().all() as number[];
}

test("killmail retention uses the fetcher's window: the cutoff is the first of the 90 retained days", () => {
  assert.equal(killmailRetentionDays, 90);
  assert.equal(oldestRetainedKillmailDay(nowMs), "2026-09-04");
  assert.equal(oldestRetainedKillmailDay(nowMs), killmailWindowDays(nowMs, killmailRetentionDays)[0]);
  // Before 12:30 UTC the window has not moved on yet.
  assert.equal(oldestRetainedKillmailDay(Date.parse("2026-12-03T12:29:00Z")), "2026-09-03");
});

test("pruneOldKillmails deletes killmails before the window with their items and orphaned fits", async () => {
  const db = seedDb();
  insertKillmail(db, 135741030, "2026-05-25T00:01:07Z", fitShared);
  insertKillmail(db, 135741031, "2026-09-03T23:59:59Z", fitOldOnly);
  insertKillmail(db, 135741032, "2026-09-04T00:00:00Z", fitNewOnly); // first retained day
  insertKillmail(db, 135741033, "2026-11-28T02:27:59Z", fitShared);
  insertKillmail(db, 135741034, "2026-08-01T10:00:00Z", null);
  const versionBefore = snapshotDataVersion(db);

  const result = await pruneOldKillmails(db, { nowMs, pauseMs: 0 });

  assert.equal(result.cutoff_day, "2026-09-04");
  assert.equal(result.retention_days, 90);
  assert.equal(result.killmails_deleted, 3);
  assert.equal(result.items_deleted, 9);
  assert.equal(result.fits_deleted, 1);
  assert.equal(result.batches, 1);
  assert.equal(result.complete, true);
  assert.deepEqual(ids(db, "SELECT killmail_id FROM killmails ORDER BY killmail_id"), [135741032, 135741033]);
  assert.deepEqual(ids(db, "SELECT DISTINCT killmail_id FROM killmail_items ORDER BY killmail_id"), [135741032, 135741033]);
  assert.deepEqual(db.prepare("SELECT fit_hash FROM fits ORDER BY fit_hash").pluck().all(), [fitNewOnly, fitShared].sort());
  // A fit still seen inside the window keeps its lifetime tally.
  assert.equal(db.prepare("SELECT loss_count FROM fits WHERE fit_hash = ?").pluck().get(fitShared), 2);
  // Killmails are not in the market snapshot: deleting them must not force its 2.5 s rebuild.
  assert.equal(snapshotDataVersion(db), versionBefore, "the market snapshot stays valid");

  // A second run finds nothing.
  const again = await pruneOldKillmails(db, { nowMs, pauseMs: 0 });
  assert.equal(again.killmails_deleted, 0);
  assert.equal(again.batches, 0);
  assert.equal(again.complete, true);
  assert.equal(snapshotDataVersion(db), versionBefore);
  db.close();
});

test("pruneOldKillmails works through a backlog in batches of the given size", async () => {
  const db = seedDb();
  for (let index = 0; index < 25; index += 1) {
    insertKillmail(db, 135000000 + index, `2026-06-${String(1 + (index % 28)).padStart(2, "0")}T08:00:00Z`, fitShared);
  }
  insertKillmail(db, 135741033, "2026-11-28T02:27:59Z", fitShared);

  const result = await pruneOldKillmails(db, { nowMs, pauseMs: 0, batchSize: 10 });

  assert.equal(result.batches, 3);
  assert.equal(result.killmails_deleted, 25);
  assert.equal(result.items_deleted, 75);
  assert.equal(result.fits_deleted, 0);
  assert.equal(result.complete, true);
  assert.ok(result.max_batch_ms <= result.busy_ms);
  assert.deepEqual(ids(db, "SELECT killmail_id FROM killmails"), [135741033]);
  await assert.rejects(pruneOldKillmails(db, { nowMs, batchSize: 0 }), /positive integer/);
  db.close();
});

test("pruneOldKillmails stops after the current batch when the scheduler stops, and the next run finishes", async () => {
  const db = seedDb();
  for (let index = 0; index < 30; index += 1) {
    insertKillmail(db, 135000000 + index, `2026-07-${String(1 + (index % 28)).padStart(2, "0")}T08:00:00Z`, null);
  }
  const stopped = new AbortController();
  stopped.abort();
  const none = await pruneOldKillmails(db, { nowMs, signal: stopped.signal });
  assert.equal(none.killmails_deleted, 0);
  assert.equal(none.complete, false);

  const stopping = new AbortController();
  setTimeout(() => stopping.abort(), 10);
  const partial = await pruneOldKillmails(db, { nowMs, batchSize: 10, pauseMs: 200, signal: stopping.signal });
  assert.equal(partial.batches, 1);
  assert.equal(partial.killmails_deleted, 10);
  assert.equal(partial.complete, false);

  const rest = await pruneOldKillmails(db, { nowMs, batchSize: 10, pauseMs: 0 });
  assert.equal(rest.killmails_deleted, 20);
  assert.equal(rest.complete, true);
  db.close();
});
