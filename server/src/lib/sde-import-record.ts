import type { Db } from "../db.js";

/**
 * Version of what the SDE importer writes for a given CCP build. Bump it whenever an importer
 * change means tables already imported from the same build are wrong or incomplete. Then:
 * - the app re-imports its cached archive once at startup, before the scheduler and the HTTP
 *   server start (reimportSdeIfImporterChanged in fetchers/sde.ts, called from index.ts);
 * - refreshSde re-imports even when CCP's build number has not changed;
 * - recomputeAndPersist refuses to run against an import written by another version.
 *
 * Stored as `importerVersion` in the metadata_json of the ccp-jsonl-sde source_imports row.
 *   (absent) blueprints looked for blueprintTypeID/typeID, which CCP's JSONL does not carry, so
 *            blueprint_products and blueprint_materials stayed empty.
 *   2        blueprints read their id from `_key`.
 *   3        factions.jsonl into the factions table (faction names for the LP faction filter).
 *   4        station names leave out the operation name where npcStations.jsonl sets
 *            useOperationName false (190 of 5,211 stations in build 3772124).
 *   5        a station on a planet or moon with a uniqueName (mapPlanets.jsonl, mapMoons.jsonl)
 *            takes that name as its place (28 of 5,211 stations in build 3772124).
 */
export const sdeImporterVersion = 5;

export interface SdeImportRecord {
  buildNumber: number | null;
  /** null when the import predates the marker (importer version 1). */
  importerVersion: number | null;
}

/** The recorded CCP SDE import, or null when the database has never imported one. */
export function readSdeImportRecord(db: Db): SdeImportRecord | null {
  const row = db
    .prepare("SELECT build_number, metadata_json FROM source_imports WHERE source='ccp-jsonl-sde'")
    .get() as { build_number: number | null; metadata_json: string } | undefined;
  if (!row) return null;
  const metadata: unknown = JSON.parse(row.metadata_json);
  const version =
    metadata !== null && typeof metadata === "object" ? (metadata as Record<string, unknown>).importerVersion : undefined;
  return {
    buildNumber: row.build_number,
    importerVersion: typeof version === "number" && Number.isInteger(version) ? version : null
  };
}

/**
 * Throws when the database holds an SDE import written by a different importer version.
 * Recipes come only from the SDE blueprint tables, so computing against an older import
 * would quietly drop or misprice manufacture rows. A database with no SDE import passes:
 * the startup warmup imports one before its first recompute.
 */
export function assertSdeImportCurrent(db: Db): void {
  const record = readSdeImportRecord(db);
  if (record === null || record.importerVersion === sdeImporterVersion) return;
  throw new Error(
    `SDE import (build ${record.buildNumber ?? "unknown"}) was written by importer version ` +
      `${record.importerVersion ?? 1}, the current importer is version ${sdeImporterVersion}. ` +
      "Restart the app (it re-imports the cached SDE before serving) or run `npm run refresh-sde`, then recompute."
  );
}
