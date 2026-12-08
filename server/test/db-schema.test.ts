import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate, calcColumnNames } from "../src/db.js";
import { readComputeStatus } from "../src/lib/compute-status.js";

function schemaObjectNames(db: Database.Database, type: "table" | "index"): Set<string> {
  const rows = db.prepare("SELECT name FROM sqlite_master WHERE type=?").all(type) as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function columnNames(db: Database.Database, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((col) => col.name));
}

test("migration creates defuzz schema objects", () => {
  const db = new Database(":memory:");
  migrate(db);

  const tables = schemaObjectNames(db, "table");
  const indexes = schemaObjectNames(db, "index");

  for (const table of [
    "source_imports",
    "systems",
    "stations",
    "blueprint_products",
    "blueprint_materials",
    "offer_market_types",
    "offer_search_fts",
    "kv",
    "response_cache",
    "mission_arcs",
    "missions",
    "mission_objective_items",
    "mission_pockets",
    "mission_groups",
    "mission_npcs",
    "regions",
    "constellations",
    "npc_agent_types",
    "npc_corp_divisions",
    "npc_agents",
    "factions",
    "contracts",
    "contract_items",
    "contract_prices",
    "adjusted_prices"
  ]) {
    assert.ok(tables.has(table), `missing table ${table}`);
  }

  assert.ok(indexes.has("idx_calc_fast_filters"));
  assert.equal(indexes.has("idx_calc_default_filter"), false);
  assert.ok(indexes.has("sqlite_autoindex_kv_1"));
  assert.ok(indexes.has("sqlite_autoindex_response_cache_1"));
  assert.ok(indexes.has("idx_esi_cache_expires"));
  assert.ok(indexes.has("idx_corporations_level5_agent"));
  assert.ok(indexes.has("idx_corporations_l4_l5_security_agent"));
  assert.ok(indexes.has("idx_corporations_earnable_lp_source"));
  assert.ok(indexes.has("idx_missions_arc_position"));
  assert.ok(indexes.has("idx_mission_npcs_group"));
  assert.ok(indexes.has("idx_npc_agents_corp"));
  assert.ok(indexes.has("idx_npc_agents_system"));
  assert.ok(indexes.has("idx_contracts_region_active"));
  assert.ok(indexes.has("idx_contracts_single_type"));
  assert.ok(indexes.has("idx_contracts_gone"));

  const systemColumns = columnNames(db, "systems");
  assert.ok(systemColumns.has("region_id"));
  assert.ok(systemColumns.has("constellation_id"));

  const corpColumns = new Set(
    (db.prepare("PRAGMA table_info(corporations)").all() as Array<{ name: string }>).map((col) => col.name)
  );
  assert.ok(corpColumns.has("has_level5_agent"));
  assert.ok(corpColumns.has("has_l4_l5_security_agent"));
  assert.ok(corpColumns.has("has_earnable_lp_source"));

  const npcColumns = new Set(
    (db.prepare("PRAGMA table_info(mission_npcs)").all() as Array<{ name: string }>).map((col) => col.name)
  );
  assert.ok(npcColumns.has("resist_shield_em"));
  assert.ok(npcColumns.has("turret_dps_therm"));
  assert.ok(npcColumns.has("ewar_json"));

  db.close();
});

test("migration backfills earnable LP, normal level 5, and level 4 or 5 Security agent corporation flags", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE corporations(
      corp_id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      risk_tier TEXT NOT NULL DEFAULT 'HIGHSEC'
    );
    INSERT INTO corporations(corp_id, name, risk_tier)
    VALUES
      (1000051, 'Republic Fleet', 'HIGHSEC'),
      (1000129, 'Outer Ring Excavations', 'NULLSEC'),
      (1000179, '24th Imperial Crusade', 'LOWSEC'),
      (1000277, 'Frostline Laboratories', 'NULLSEC'),
      (1000436, 'Malakim Zealots', 'NULLSEC'),
      (1000437, 'Commando Guri', 'NULLSEC'),
      (999999, 'No Security Corp', 'HIGHSEC');
  `);

  migrate(db);

  assert.deepEqual(
    db
      .prepare("SELECT corp_id, has_earnable_lp_source, has_level5_agent, has_l4_l5_security_agent FROM corporations ORDER BY corp_id")
      .all(),
    [
      { corp_id: 999999, has_earnable_lp_source: 0, has_level5_agent: 0, has_l4_l5_security_agent: 0 },
      { corp_id: 1000051, has_earnable_lp_source: 1, has_level5_agent: 1, has_l4_l5_security_agent: 1 },
      { corp_id: 1000129, has_earnable_lp_source: 1, has_level5_agent: 0, has_l4_l5_security_agent: 0 },
      { corp_id: 1000179, has_earnable_lp_source: 1, has_level5_agent: 0, has_l4_l5_security_agent: 0 },
      { corp_id: 1000277, has_earnable_lp_source: 0, has_level5_agent: 0, has_l4_l5_security_agent: 0 },
      // The pirate insurgency militias have no agents; their LP comes from insurgency sites.
      { corp_id: 1000436, has_earnable_lp_source: 1, has_level5_agent: 0, has_l4_l5_security_agent: 0 },
      { corp_id: 1000437, has_earnable_lp_source: 1, has_level5_agent: 0, has_l4_l5_security_agent: 0 }
    ]
  );

  db.close();
});

test("migration derives agent corp flags from npc_agents instead of the static lists once agents exist", () => {
  const db = new Database(":memory:");
  migrate(db);
  db.exec(`
    INSERT INTO corporations(corp_id, name) VALUES (1000051, 'Republic Fleet'), (777777, 'Data Corp');
    INSERT INTO npc_agents(agent_id, name, corp_id, station_id, system_id, level, division_id, agent_type_id, is_locator, in_space)
    VALUES
      (1, 'L5 Sec', 777777, 60000001, 30000001, 5, 24, 2, 0, 0),
      (2, 'L4 Sec In Space', 1000051, NULL, 30000001, 4, 24, 2, 0, 1);
  `);

  // Re-running migrate must now prefer the imported agent rows: corp 777777 gains both flags
  // from its L5 Security BasicAgent, while corp 1000051 — despite being on the static lists —
  // loses them because its only agent is in-space.
  migrate(db);

  assert.deepEqual(
    db.prepare("SELECT corp_id, has_level5_agent, has_l4_l5_security_agent FROM corporations ORDER BY corp_id").all(),
    [
      { corp_id: 777777, has_level5_agent: 1, has_l4_l5_security_agent: 1 },
      { corp_id: 1000051, has_level5_agent: 0, has_l4_l5_security_agent: 0 }
    ]
  );

  db.close();
});

test("migration adds 28-day volume cache column before indexing existing calc tables", () => {
  const db = new Database(":memory:");
  const legacyCalcColumns = `
    offer_id INTEGER PRIMARY KEY,
    corp_id INTEGER NOT NULL,
    offer_name TEXT NOT NULL DEFAULT '',
    product_signature TEXT NOT NULL DEFAULT '',
    required_signature TEXT NOT NULL DEFAULT '',
    primary_product_type_id INTEGER,
    risk_tier TEXT NOT NULL DEFAULT 'HIGHSEC',
    lp_source_tier TEXT NOT NULL DEFAULT 'STANDARD',
    required_standing REAL,
    is_fw INTEGER NOT NULL DEFAULT 0,
    flags_json TEXT NOT NULL DEFAULT '[]',
    warn_flag_count INTEGER NOT NULL DEFAULT 0,
    strong_flag_count INTEGER NOT NULL DEFAULT 0,
    is_suspicious INTEGER NOT NULL DEFAULT 0,
    isk_per_lp_instant REAL,
    isk_per_lp_patient REAL,
    product_value_instant REAL,
    product_value_patient REAL,
    input_cost REAL,
    build_cost REAL,
    net_profit_instant REAL,
    net_profit_patient REAL,
    capital_required REAL,
    roi_instant REAL,
    roi_patient REAL,
    days_of_supply REAL,
    cargo_m3 REAL,
    computed_at TEXT NOT NULL
  `;
  db.exec(`
    CREATE TABLE calc(${legacyCalcColumns});
    CREATE TABLE calc_prev(${legacyCalcColumns});
  `);

  migrate(db);

  const calcColumns = columnNames(db, "calc");
  assert.ok(calcColumns.has("avg_daily_volume_28d"));
  assert.equal(calcColumns.has("avg_daily_volume_30d"), false);
  assert.equal(schemaObjectNames(db, "index").has("idx_calc_volume"), false, "idx_calc_volume is retired: no query uses it");
  assert.equal(schemaObjectNames(db, "table").has("calc_prev"), false, "the legacy calc_prev table is dropped");

  db.close();
});

test("migration back-fills every calc column from the single source of truth on a legacy DB", () => {
  const db = new Database(":memory:");
  // A legacy calc/calc_prev pair holding only the original columns the pre-back-fill
  // indexes reference. The non-indexed value columns (product_value_*, *_cost,
  // net_profit_*, capital_required, roi_patient, cargo_m3) are deliberately absent —
  // those are exactly the columns the old hand-written migration list never added.
  const legacyCalc = `
    offer_id INTEGER PRIMARY KEY,
    corp_id INTEGER NOT NULL,
    isk_per_lp_instant REAL,
    isk_per_lp_patient REAL,
    roi_instant REAL,
    days_of_supply REAL,
    computed_at TEXT NOT NULL
  `;
  db.exec(`
    CREATE TABLE calc(${legacyCalc});
    CREATE TABLE calc_prev(${legacyCalc});
  `);

  migrate(db);

  const cols = columnNames(db, "calc");
  for (const name of calcColumnNames) {
    assert.ok(cols.has(name), `calc is missing ${name} after migration`);
  }
  assert.equal(schemaObjectNames(db, "table").has("calc_prev"), false);

  db.close();
});

test("migration renames 30-day history and calc columns to 28-day columns", () => {
  const db = new Database(":memory:");
  const legacyCalcColumns = `
    offer_id INTEGER PRIMARY KEY,
    corp_id INTEGER NOT NULL,
    isk_per_lp_instant REAL,
    isk_per_lp_patient REAL,
    roi_instant REAL,
    days_of_supply REAL,
    avg_daily_volume_30d REAL,
    computed_at TEXT NOT NULL
  `;
  db.exec(`
    CREATE TABLE history(
      type_id INTEGER PRIMARY KEY,
      avg_daily_volume_30d REAL,
      median_price_30d REAL,
      max_price_30d REAL,
      days INTEGER NOT NULL DEFAULT 0
    );
    INSERT INTO history(type_id, avg_daily_volume_30d, median_price_30d, max_price_30d, days)
    VALUES (10, 123, 456, 789, 30);
    CREATE TABLE calc(${legacyCalcColumns});
    CREATE TABLE calc_prev(${legacyCalcColumns});
    INSERT INTO calc(offer_id, corp_id, isk_per_lp_instant, isk_per_lp_patient, roi_instant, days_of_supply, avg_daily_volume_30d, computed_at)
    VALUES (1, 1, 100, 90, 0.1, 2, 321, 'now');
    INSERT INTO calc_prev(offer_id, corp_id, isk_per_lp_instant, isk_per_lp_patient, roi_instant, days_of_supply, avg_daily_volume_30d, computed_at)
    VALUES (2, 1, 200, 190, 0.2, 3, 654, 'then');
    CREATE INDEX idx_calc_volume ON calc(avg_daily_volume_30d DESC, offer_id);
  `);

  migrate(db);

  const historyColumns = columnNames(db, "history");
  assert.ok(historyColumns.has("avg_daily_volume_28d"));
  assert.ok(historyColumns.has("median_price_28d"));
  assert.ok(historyColumns.has("max_price_28d"));
  assert.equal(historyColumns.has("avg_daily_volume_30d"), false);
  assert.equal(historyColumns.has("median_price_30d"), false);
  assert.equal(historyColumns.has("max_price_30d"), false);

  const calcColumns = columnNames(db, "calc");
  assert.ok(calcColumns.has("avg_daily_volume_28d"));
  assert.equal(calcColumns.has("avg_daily_volume_30d"), false);
  assert.equal(schemaObjectNames(db, "table").has("calc_prev"), false);

  assert.deepEqual(db.prepare("SELECT avg_daily_volume_28d, median_price_28d, max_price_28d FROM history").get(), {
    avg_daily_volume_28d: 123,
    median_price_28d: 456,
    max_price_28d: 789
  });
  assert.equal(db.prepare("SELECT avg_daily_volume_28d FROM calc").pluck().get(), 321);
  // The legacy volume index is dropped with the other retired calc indexes, before the rename.
  assert.equal(schemaObjectNames(db, "index").has("idx_calc_volume"), false);

  db.close();
});

test("migration adds fetcher_status.last_warning_msg to an existing table and keeps its rows", () => {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE fetcher_status(
      name TEXT PRIMARY KEY,
      last_success TEXT,
      last_error_at TEXT,
      last_error_msg TEXT
    );
    INSERT INTO fetcher_status(name, last_success, last_error_at, last_error_msg)
    VALUES ('esi-lp', '2026-12-01T11:10:00.000Z', NULL, NULL);
  `);

  migrate(db);
  migrate(db);

  assert.ok(columnNames(db, "fetcher_status").has("last_warning_msg"));
  assert.deepEqual(db.prepare("SELECT name, last_success, last_warning_msg FROM fetcher_status").all(), [
    { name: "esi-lp", last_success: "2026-12-01T11:10:00.000Z", last_warning_msg: null }
  ]);

  db.close();
});

test("migration drops calc_prev and the duplicate indexes, keeping the rows of the tables they were on", () => {
  const db = new Database(":memory:");
  migrate(db);
  // The state of production before this change: calc_prev holding yesterday's calc, and two
  // indexes that duplicated a primary key.
  const calcColumns = (db.prepare("PRAGMA table_info(calc)").all() as Array<{ name: string; type: string }>)
    .map((column) => `${column.name} ${column.type}`)
    .join(", ");
  db.exec(`
    CREATE TABLE calc_prev(${calcColumns});
    CREATE INDEX idx_killmail_items_km ON killmail_items(killmail_id);
    CREATE INDEX idx_prices_book_type_side_rank ON prices_book(type_id, side, rank);
    CREATE INDEX idx_calc_default_filter ON calc(risk_tier, isk_per_lp_instant DESC);
    INSERT INTO killmails(killmail_id, killmail_time, fit_hash, ingested_at)
      VALUES (135741030, '2026-11-25T00:01:07Z', 'ca664da195bba70336afde61aea7ca69fdd297d6', '2026-11-26T12:37:40.000Z');
    INSERT INTO killmail_items(killmail_id, flag, type_id, quantity) VALUES (135741030, 27, 448, 1), (135741030, 19, 527, 1);
    INSERT INTO prices_book(type_id, side, rank, order_id, price, qty, location_id, system_id, is_jita44)
      VALUES (34, 'sell', 0, 6823445932, 4.12, 1250000, 60003760, 30000142, 1);
  `);
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (line: string) => logs.push(line);
  try {
    migrate(db);
  } finally {
    console.log = originalLog;
  }

  assert.equal(schemaObjectNames(db, "table").has("calc_prev"), false);
  const indexes = schemaObjectNames(db, "index");
  for (const name of ["idx_killmail_items_km", "idx_prices_book_type_side_rank", "idx_calc_default_filter"]) {
    assert.equal(indexes.has(name), false, `${name} must be dropped`);
  }
  assert.equal(db.prepare("SELECT COUNT(*) FROM killmail_items").pluck().get(), 2);
  assert.equal(db.prepare("SELECT COUNT(*) FROM prices_book").pluck().get(), 1);
  const event = logs.map((line) => JSON.parse(line) as { event?: string; objects?: string[] }).find((entry) => entry.event === "retired_schema_dropped");
  assert.deepEqual(event?.objects?.sort(), ["calc_prev", "idx_calc_default_filter", "idx_killmail_items_km", "idx_prices_book_type_side_rank"]);
  db.close();
});

test("every query on the tables that lost an index still finds its rows through an index", () => {
  const db = new Database(":memory:");
  migrate(db);
  // The queries the code runs (market-snapshot.ts, offer-calc.ts, esi-prices.ts, killmails.ts,
  // killmail-retention.ts). Each plan step must use an index: no full scan, no sort.
  const queries: Array<[string, string, number]> = [
    ["market snapshot book", "SELECT type_id, side, price, qty, order_id, location_id, system_id, is_jita44 FROM prices_book ORDER BY type_id, side, rank", 0],
    ["offer calc book", "SELECT price, qty, order_id, location_id, system_id, is_jita44 FROM prices_book WHERE type_id=? AND side=? ORDER BY rank", 2],
    ["price fetch delete", "DELETE FROM prices_book WHERE type_id=?", 1],
    ["killmail items by killmail", "SELECT * FROM killmail_items WHERE killmail_id = ?", 1],
    ["retention item delete", "DELETE FROM killmail_items WHERE killmail_id = ?", 1],
    ["retention killmail delete (with the cascade check)", "DELETE FROM killmails WHERE killmail_id = ?", 1],
    ["retention batch pick", "SELECT killmail_id, fit_hash FROM killmails WHERE killmail_time < ? ORDER BY killmail_time LIMIT ?", 2],
    ["retention orphan fit", "DELETE FROM fits WHERE fit_hash = ? AND NOT EXISTS (SELECT 1 FROM killmails WHERE fit_hash = ?)", 2]
  ];
  for (const [name, sql, parameters] of queries) {
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: parameters }, () => 1)) as Array<{ detail: string }>)
      .map((row) => row.detail)
      .filter((detail) => /^(SCAN|SEARCH|USE TEMP)/.test(detail));
    assert.ok(plan.length > 0, name);
    for (const detail of plan) {
      assert.match(detail, /USING (COVERING )?INDEX|USING INTEGER PRIMARY KEY/, `${name}: ${detail}`);
      assert.doesNotMatch(detail, /TEMP B-TREE/, `${name}: ${detail}`);
    }
  }
  db.close();
});

test("migration drops the calc indexes no query uses, after seeding compute_status from the last computed_at", () => {
  const db = new Database(":memory:");
  migrate(db);
  // A database an older version computed: the four sort indexes and idx_calc_computed_at, calc
  // rows stamped by its last recompute, and no kv compute_status.
  db.exec(`
    CREATE INDEX idx_calc_patient ON calc(isk_per_lp_patient DESC, offer_id);
    CREATE INDEX idx_calc_roi ON calc(roi_instant DESC, offer_id);
    CREATE INDEX idx_calc_days ON calc(days_of_supply ASC, offer_id);
    CREATE INDEX idx_calc_volume ON calc(avg_daily_volume_28d DESC, offer_id);
    CREATE INDEX idx_calc_computed_at ON calc(computed_at);
    INSERT INTO calc(offer_id, corp_id, offer_name, isk_per_lp_instant, computed_at)
      VALUES (3401, 1000180, 'Caldari Navy Antimatter Charge L', 1412.6, '2026-12-03T12:41:09.518Z'),
             (3402, 1000180, 'Caldari Navy Iron Charge L', 980.2, '2026-12-03T12:41:09.611Z');
  `);
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (line: string) => logs.push(line);
  try {
    migrate(db);
  } finally {
    console.log = originalLog;
  }

  const indexes = schemaObjectNames(db, "index");
  const retired = ["idx_calc_computed_at", "idx_calc_days", "idx_calc_patient", "idx_calc_roi", "idx_calc_volume"];
  for (const name of retired) assert.equal(indexes.has(name), false, `${name} must be dropped`);
  for (const name of ["idx_calc_instant", "idx_calc_corp_instant", "idx_calc_fast_filters"]) assert.ok(indexes.has(name), name);
  const event = logs.map((line) => JSON.parse(line) as { event?: string; objects?: string[] }).find((entry) => entry.event === "retired_schema_dropped");
  assert.deepEqual(event?.objects?.sort(), retired);

  // /api/health keeps reporting the last compute of the old version until this version's first run.
  assert.deepEqual(readComputeStatus(db), {
    last_attempt_at: "2026-12-03T12:41:09.611Z",
    last_trigger: "seeded-from-calc",
    last_success_at: "2026-12-03T12:41:09.611Z",
    last_error_at: null,
    last_error: null,
    duration_ms: null,
    rows: null,
    rows_written: null,
    max_write_tx_ms: null
  });

  // Idempotent: a recorded status is never replaced by the seed.
  db.prepare("UPDATE calc SET computed_at='2026-12-04T09:00:00.000Z'").run();
  migrate(db);
  assert.equal(readComputeStatus(db)?.last_success_at, "2026-12-03T12:41:09.611Z");
  db.close();
});

test("migration seeds no compute status for a database that was never computed", () => {
  const db = new Database(":memory:");
  migrate(db);
  assert.equal(readComputeStatus(db), null);
  db.close();
});

test("migration rebuilds idx_calc_fast_filters only while it still has the removed column", () => {
  const db = new Database(":memory:");
  migrate(db);
  db.exec(`
    DROP INDEX idx_calc_fast_filters;
    ALTER TABLE calc ADD COLUMN all_sell_legs_jita44 INTEGER;
    CREATE INDEX idx_calc_fast_filters ON calc(access_risk_tier, all_sell_legs_jita44, isk_per_lp_instant DESC);
  `);
  migrate(db);
  const indexSql = () => db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='idx_calc_fast_filters'").pluck().get() as string;
  assert.doesNotMatch(indexSql(), /all_sell_legs_jita44/);
  assert.match(indexSql(), /has_manufactured_bpc/);

  // Current already: nothing is dropped or rebuilt.
  const schemaVersion = db.pragma("schema_version", { simple: true });
  migrate(db);
  assert.equal(db.pragma("schema_version", { simple: true }), schemaVersion);
  db.close();
});

test("opening a current database writes nothing, so it never waits for another process's write lock", () => {
  // Every CLI command and container start runs migrate. It used to drop and rebuild
  // idx_calc_fast_filters and rewrite every corporation row each time, which took the write
  // lock: a CLI started during a fetch waited for it, and the open itself cost seconds.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-migrate-"));
  const file = path.join(dir, "lp.db");
  try {
    const setup = new Database(file);
    setup.pragma("journal_mode = WAL");
    migrate(setup);
    setup.exec(`
      INSERT INTO corporations(corp_id, name, faction_id, hq_station_id, risk_tier, access_risk_tier, lp_source_tier, has_lp_store)
      VALUES (1000002, 'CBD Corporation', 500001, 60000004, 'HIGHSEC', 'HIGHSEC', 'STANDARD', 1),
             (1000125, 'CONCORD', 500006, 60012316, 'HIGHSEC', 'HIGHSEC', 'STANDARD', 1);
      INSERT INTO npc_agents(agent_id, name, corp_id, station_id, system_id, level, division_id, agent_type_id, is_locator, in_space)
      VALUES (3008416, 'Antaken Kamola', 1000002, 60000004, 30002780, 4, 24, 2, 0, 0);
    `);
    migrate(setup); // settles the derived flags once
    setup.close();

    const observer = new Database(file);
    const writer = new Database(file);
    const opener = new Database(file);
    try {
      const schemaVersion = observer.pragma("schema_version", { simple: true });
      const dataVersion = observer.pragma("data_version", { simple: true });
      // Another process mid-write (a fetcher's transaction).
      writer.prepare("BEGIN IMMEDIATE").run();
      opener.pragma("busy_timeout = 0");
      opener.pragma("foreign_keys = ON");

      migrate(opener);

      writer.prepare("ROLLBACK").run();
      assert.equal(observer.pragma("data_version", { simple: true }), dataVersion, "migrate committed a write");
      assert.equal(observer.pragma("schema_version", { simple: true }), schemaVersion);
      assert.equal(opener.prepare("SELECT lp_source_tier FROM corporations WHERE corp_id = 1000125").pluck().get(), "SPECIAL");
    } finally {
      observer.close();
      writer.close();
      opener.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
