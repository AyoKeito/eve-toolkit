import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { configureConnection, migrate, type Db } from "../src/db.js";

/**
 * Two corporations' LP stores as a production copy held them (2026-12-04, SDE build 3772124):
 * Caldari Navy and State Protectorate, 60 offers of which 16 sell manufacturable blueprints,
 * with the types, recipes, Jita order books (top four levels a side), 28-day history, adjusted
 * prices and contract asks those offers read. raw_json is empty: the calculator never reads it.
 */
const fixture = JSON.parse(fs.readFileSync(path.resolve("server/test/recompute-fixture-3772124.json"), "utf8")) as Record<
  string,
  Array<Record<string, unknown>>
> & { source: string };

/** Tables in foreign-key order. */
const tables = [
  "factions",
  "corporations",
  "types",
  "offers",
  "offer_products",
  "offer_required_items",
  "offer_meta",
  "blueprint_products",
  "blueprint_materials",
  "prices",
  "prices_book",
  "history",
  "adjusted_prices",
  "contract_prices"
] as const;

export function loadRecomputeFixture(db: Db): void {
  db.transaction(() => {
    for (const table of tables) {
      const rows = fixture[table];
      if (!rows || rows.length === 0) throw new Error(`recompute fixture has no ${table} rows`);
      const columns = Object.keys(rows[0]!);
      const insert = db.prepare(`INSERT INTO ${table}(${columns.join(", ")}) VALUES (${columns.map((column) => `@${column}`).join(", ")})`);
      for (const row of rows) insert.run(row);
    }
  })();
}

export interface FixtureDatabase {
  db: Db;
  dbPath: string;
  /** A scratch directory holding the database and, in tests, the locks. */
  dir: string;
  cleanup(): void;
}

/** The fixture in a WAL database file in a new temp directory (a worker opens it by path). */
export function fixtureDatabaseFile(): FixtureDatabase {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-recompute-"));
  const dbPath = path.join(dir, "lp.db");
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  configureConnection(db);
  migrate(db);
  loadRecomputeFixture(db);
  return {
    db,
    dbPath,
    dir,
    cleanup() {
      if (db.open) db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
}
