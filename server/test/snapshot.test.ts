import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { backupSqlite, readBackupStatus, runSnapshot } from "../src/jobs/snapshot.js";
import { runSnapshotCatchUp } from "../src/jobs/scheduler.js";

const backupNamePattern = /^lp-\d{4}-\d{2}-\d{2}\.db$/;

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

/** A WAL database with the app's schema and killmails in the shape the fetcher stores them. */
function createAppDb(filePath: string, killmails = 200): Database.Database {
  const db = new Database(filePath);
  db.pragma("journal_mode = WAL");
  migrate(db);
  const insertKillmail = db.prepare(`
    INSERT INTO killmails(killmail_id, killmail_time, solar_system_id, region_id, victim_ship_type_id,
      victim_character_id, victim_corporation_id, victim_alliance_id, victim_faction_id, attacker_count,
      fit_hash, hash, ingested_at)
    VALUES (?, ?, 30002807, 10000033, 12042, 293325234, 1000181, NULL, 500004, 2,
      'ca664da195bba70336afde61aea7ca69fdd297d6', NULL, '2026-06-24T22:08:35.292Z')
  `);
  const insertItem = db.prepare("INSERT INTO killmail_items(killmail_id, flag, type_id, quantity) VALUES (?, ?, ?, ?)");
  db.transaction(() => {
    for (let index = 0; index < killmails; index += 1) {
      const id = 135741030 + index;
      insertKillmail.run(id, `2026-11-${String(1 + (index % 28)).padStart(2, "0")}T00:01:07Z`);
      insertItem.run(id, 27, 448, 1);
      insertItem.run(id, 19, 527, 1);
      insertItem.run(id, 5, 1183, 2);
    }
  })();
  return db;
}

function createBackupFixtures(dir: string, count: number): string[] {
  const files: string[] = [];
  for (let index = 0; index < count; index++) {
    const day = new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10);
    const file = `lp-${day}.db`;
    files.push(file);
    fs.writeFileSync(path.join(dir, file), `backup-${index}`);
  }
  fs.writeFileSync(path.join(dir, "notes.txt"), "do not delete");
  return files;
}

function backupFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((file) => backupNamePattern.test(file))
    .sort();
}

function withTempDir(action: (dir: string) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-snapshot-"));
  return action(dir).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test("backupSqlite writes a checked, self-contained copy while other connections read and write", () =>
  withTempDir(async (tempDir) => {
    const source = path.join(tempDir, "lp.db");
    const backups = path.join(tempDir, "backups");
    const db = createAppDb(source);
    // Committed rows that exist only in the WAL: a plain file copy of lp.db would miss them.
    db.pragma("wal_autocheckpoint = 0");
    db.prepare("INSERT INTO kv(key, value) VALUES ('committed_in_wal', 'yes')").run();
    // A long read (a recompute) on one connection and an uncommitted write on another: the old
    // checkpoint-then-copy backup refused to run while a reader held the WAL.
    const reader = new Database(source, { readonly: true });
    reader.prepare("BEGIN").run();
    reader.prepare("SELECT COUNT(*) FROM killmails").get();
    const writer = new Database(source);
    writer.prepare("BEGIN IMMEDIATE").run();
    writer.prepare("INSERT INTO kv(key, value) VALUES ('uncommitted', 'no')").run();

    try {
      const result = await backupSqlite(source, { backupDir: backups, now: new Date("2026-12-03T11:51:00Z") });

      assert.equal(result.path, path.join(backups, "lp-2026-12-03.db"));
      assert.deepEqual(fs.readdirSync(backups), ["lp-2026-12-03.db"], "no temporary, -wal or -shm file is left");
      assert.equal(result.bytes, fs.statSync(result.path).size);
      assert.ok(result.duration_ms >= 0 && result.vacuum_into_ms >= 0 && result.quick_check_ms >= 0);

      const copy = new Database(result.path, { readonly: true, fileMustExist: true });
      try {
        assert.equal(copy.pragma("journal_mode", { simple: true }), "delete");
        assert.equal(copy.pragma("quick_check", { simple: true }), "ok");
        assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM killmails").get() as { n: number }).n, 200);
        assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM killmail_items").get() as { n: number }).n, 600);
        assert.equal(copy.prepare("SELECT value FROM kv WHERE key = 'committed_in_wal'").pluck().get(), "yes");
        assert.equal(copy.prepare("SELECT value FROM kv WHERE key = 'uncommitted'").pluck().get(), undefined);
      } finally {
        copy.close();
      }
      assert.deepEqual(
        fs.readdirSync(backups),
        ["lp-2026-12-03.db"],
        "opening the backup read-only creates no side files (it is not in WAL mode)"
      );
    } finally {
      writer.prepare("ROLLBACK").run();
      writer.close();
      reader.prepare("COMMIT").run();
      reader.close();
      db.close();
    }
  }));

test("backupSqlite keeps the configured number of newest dated backups and removes their side files", () =>
  withTempDir(async (tempDir) => {
    const source = path.join(tempDir, "lp.db");
    const backups = path.join(tempDir, "backups");
    const originalRetention = process.env.BACKUP_RETENTION_DAYS;
    fs.mkdirSync(backups);
    createAppDb(source, 5).close();
    const fixtureFiles = createBackupFixtures(backups, 50);
    // Left by someone opening old backups in WAL mode, one of them for a backup that rotates out.
    fs.writeFileSync(path.join(backups, "lp-2026-01-01.db-shm"), "");
    fs.writeFileSync(path.join(backups, "lp-2026-01-01.db-wal"), "");
    fs.writeFileSync(path.join(backups, "lp-2026-02-19.db-shm"), "");
    fs.writeFileSync(path.join(backups, "lp-2025-12-01.db-journal"), "");
    process.env.BACKUP_RETENTION_DAYS = "30";

    try {
      const result = await backupSqlite(source, { backupDir: backups, now: new Date("2026-03-01T00:00:00Z") });

      assert.equal(result.path, path.join(backups, "lp-2026-03-01.db"));
      const expected = [...fixtureFiles, "lp-2026-03-01.db"].sort().slice(-30);
      assert.deepEqual(backupFiles(backups), expected);
      assert.equal(result.rotated.length, 21);
      const files = fs.readdirSync(backups);
      assert.ok(files.includes("notes.txt"));
      assert.ok(files.includes("lp-2026-02-19.db-shm"), "side files of kept backups stay");
      assert.ok(!files.includes("lp-2026-01-01.db-shm") && !files.includes("lp-2026-01-01.db-wal"));
      assert.ok(!files.includes("lp-2025-12-01.db-journal"));
    } finally {
      restoreEnv("BACKUP_RETENTION_DAYS", originalRetention);
    }
  }));

test("backupSqlite honors smaller backup retention overrides", () =>
  withTempDir(async (tempDir) => {
    const source = path.join(tempDir, "lp.db");
    const backups = path.join(tempDir, "backups");
    const originalRetention = process.env.BACKUP_RETENTION_DAYS;
    fs.mkdirSync(backups);
    createAppDb(source, 5).close();
    const fixtureFiles = createBackupFixtures(backups, 50);
    process.env.BACKUP_RETENTION_DAYS = "7";

    try {
      await backupSqlite(source, { backupDir: backups, now: new Date("2026-03-01T00:00:00Z") });
      assert.deepEqual(backupFiles(backups), [...fixtureFiles, "lp-2026-03-01.db"].sort().slice(-7));
    } finally {
      restoreEnv("BACKUP_RETENTION_DAYS", originalRetention);
    }
  }));

test("a failed backup deletes no backup, rotates nothing and leaves no temporary file", () =>
  withTempDir(async (tempDir) => {
    const source = path.join(tempDir, "lp.db");
    const backups = path.join(tempDir, "backups");
    const originalRetention = process.env.BACKUP_RETENTION_DAYS;
    fs.mkdirSync(backups);
    // Not a database: VACUUM INTO fails on it.
    fs.writeFileSync(source, "this is not an SQLite database, it is a truncated download\n".repeat(200));
    const fixtureFiles = createBackupFixtures(backups, 50);
    // An earlier backup of the same day must survive a failed rerun.
    fs.writeFileSync(path.join(backups, "lp-2026-03-01.db"), "this morning's good backup");
    process.env.BACKUP_RETENTION_DAYS = "30";

    try {
      await assert.rejects(backupSqlite(source, { backupDir: backups, now: new Date("2026-03-01T00:00:00Z") }), /not a database/);
      assert.deepEqual(backupFiles(backups), [...fixtureFiles, "lp-2026-03-01.db"].sort());
      assert.equal(fs.readFileSync(path.join(backups, "lp-2026-03-01.db"), "utf8"), "this morning's good backup");
      assert.deepEqual(
        fs.readdirSync(backups).filter((name) => name.startsWith(".")),
        [],
        "the temporary file of the failed attempt is removed"
      );
    } finally {
      restoreEnv("BACKUP_RETENTION_DAYS", originalRetention);
    }
  }));

test("backupSqlite refuses a missing database instead of writing an empty backup", () =>
  withTempDir(async (tempDir) => {
    const backups = path.join(tempDir, "backups");
    await assert.rejects(backupSqlite(path.join(tempDir, "missing.db"), { backupDir: backups }), /does not exist/);
    assert.equal(fs.existsSync(path.join(tempDir, "missing.db")), false, "the backup must not create the database");
  }));

test("backupSqlite replaces a same-day backup, drops a journal left beside it, and clears dead temporary files", () =>
  withTempDir(async (tempDir) => {
    const source = path.join(tempDir, "lp.db");
    const backups = path.join(tempDir, "backups");
    fs.mkdirSync(backups);
    createAppDb(source, 5).close();
    fs.writeFileSync(path.join(backups, "lp-2026-03-01.db"), "older backup of the same day");
    // A hot journal beside the target would be rolled back into the new backup when it is opened.
    fs.writeFileSync(path.join(backups, "lp-2026-03-01.db-journal"), "stale journal");
    const deadTemp = path.join(backups, ".lp-2026-02-28.db.4242.0c5d.tmp");
    const liveTemp = path.join(backups, ".lp-2026-03-01.db.4343.9e1f.tmp");
    fs.writeFileSync(deadTemp, "half-written by a process that died");
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(deadTemp, twoHoursAgo, twoHoursAgo);
    fs.writeFileSync(liveTemp, "another backup still being written");

    const result = await backupSqlite(source, { backupDir: backups, now: new Date("2026-03-01T00:00:00Z") });

    const copy = new Database(result.path, { readonly: true, fileMustExist: true });
    assert.equal((copy.prepare("SELECT COUNT(*) AS n FROM killmails").get() as { n: number }).n, 5);
    copy.close();
    const files = fs.readdirSync(backups).sort();
    assert.deepEqual(files, [path.basename(liveTemp), "lp-2026-03-01.db"].sort());
  }));

test("runSnapshot records each outcome in kv backup_status and rethrows a failure", () =>
  withTempDir(async (tempDir) => {
    const source = path.join(tempDir, "lp.db");
    const backups = path.join(tempDir, "backups");
    const db = createAppDb(source, 5);
    const originalError = console.error;
    const originalLog = console.log;
    const errors: string[] = [];
    console.error = (line: string) => errors.push(line);
    console.log = () => undefined;
    try {
      assert.equal(readBackupStatus(db), null);

      const result = await runSnapshot(db, source, { backupDir: backups, now: new Date("2026-03-01T00:00:00Z") });
      const success = readBackupStatus(db);
      assert.ok(success?.last_success_at);
      assert.equal(success?.last_error, null);
      assert.equal(success?.path, result.path);
      assert.equal(success?.bytes, result.bytes);
      assert.equal(success?.rotation_error, null);

      await assert.rejects(runSnapshot(db, path.join(tempDir, "gone.db"), { backupDir: backups }), /does not exist/);
      const failure = readBackupStatus(db);
      assert.ok(failure?.last_error?.includes("does not exist"));
      assert.ok(failure?.last_error_at);
      assert.equal(failure?.last_success_at, success?.last_success_at, "the last good backup is still reported");
      assert.equal(failure?.path, result.path);
      assert.ok(fs.existsSync(result.path), "the good backup is still on disk");
      assert.ok(errors.some((line) => line.includes('"event":"failed"')));
    } finally {
      console.error = originalError;
      console.log = originalLog;
      db.close();
    }
  }));

test("a rotation failure after the backup is in place is recorded, not reported as a failed backup", () =>
  withTempDir(async (tempDir) => {
    const source = path.join(tempDir, "lp.db");
    const backups = path.join(tempDir, "backups");
    const locks = path.join(tempDir, "locks");
    const originalRetention = process.env.BACKUP_RETENTION_DAYS;
    fs.mkdirSync(backups);
    fs.mkdirSync(locks);
    const db = createAppDb(source, 5);
    const fixtureFiles = createBackupFixtures(backups, 32);
    // One of the three backups that rotate out is something rotation cannot delete (here a
    // directory with a backup's name; on a server, for example a file marked immutable).
    fs.rmSync(path.join(backups, "lp-2026-01-03.db"));
    fs.mkdirSync(path.join(backups, "lp-2026-01-03.db"));
    fs.writeFileSync(path.join(backups, "lp-2026-01-03.db", "restored-by-hand.db"), "keep");
    process.env.BACKUP_RETENTION_DAYS = "30";
    const originalError = console.error;
    const originalLog = console.log;
    const errors: string[] = [];
    console.error = (line: string) => errors.push(line);
    console.log = () => undefined;

    try {
      const result = await runSnapshot(db, source, { backupDir: backups, now: new Date("2026-03-01T00:00:00Z") });

      assert.equal(result.path, path.join(backups, "lp-2026-03-01.db"));
      assert.match(result.rotation_error ?? "", /^1 file\(s\) not deleted: lp-2026-01-03\.db: /);
      assert.deepEqual(result.rotated, ["lp-2026-01-02.db", "lp-2026-01-01.db"], "the other old backups are still deleted");
      assert.deepEqual(backupFiles(backups), [...fixtureFiles.slice(2), "lp-2026-03-01.db"]);
      const copy = new Database(result.path, { readonly: true, fileMustExist: true });
      assert.equal(copy.pragma("quick_check", { simple: true }), "ok");
      copy.close();
      assert.ok(errors.some((line) => line.includes('"event":"rotation_failed"')));
      assert.ok(!errors.some((line) => line.includes('"event":"failed"')), "the backup itself did not fail");

      const status = readBackupStatus(db);
      assert.ok(status?.last_success_at, "the backup is recorded as written");
      assert.equal(status?.last_error, null);
      assert.equal(status?.path, result.path);
      assert.equal(status?.rotation_error, result.rotation_error);

      // The hourly catch-up does not write another full backup because of it.
      let reruns = 0;
      const catchUp = await runSnapshotCatchUp(db, source, {
        lockRoot: locks,
        run: async () => {
          reruns += 1;
        }
      });
      assert.equal(catchUp.outcome, "not-due");
      assert.equal(reruns, 0);

      // Once rotation works again, the next backup clears the error.
      fs.rmSync(path.join(backups, "lp-2026-01-03.db"), { recursive: true });
      const next = await runSnapshot(db, source, { backupDir: backups, now: new Date("2026-03-02T00:00:00Z") });
      assert.equal(next.rotation_error, null);
      assert.equal(readBackupStatus(db)?.rotation_error, null);
      assert.equal(backupFiles(backups).length, 30);
    } finally {
      console.error = originalError;
      console.log = originalLog;
      restoreEnv("BACKUP_RETENTION_DAYS", originalRetention);
      db.close();
    }
  }));

test("readBackupStatus rejects a malformed record instead of reporting it as healthy", () => {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO kv(key, value) VALUES ('backup_status', ?)").run(JSON.stringify({ last_success_at: 5 }));
  assert.throws(() => readBackupStatus(db), /not a backup status record/);
  db.close();
});
