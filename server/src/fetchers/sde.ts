import fs from "node:fs";
import type { Db } from "../db.js";
import {
  hasEarnableLpSource,
  hasLevel4Or5SecurityBasicAgent,
  hasLevel5BasicAgent
} from "../reference/level5-agent-corps.js";
import { inReadTransaction, nowIso, recordSourceImport as recordSourceImportDb, syncAgentDerivedCorpFlags } from "../db.js";
import { bumpSnapshotDataVersion, markComputeDirty } from "../lib/compute-generation.js";
import { errorMessage } from "../lib/parse.js";
import { readSdeImportRecord, sdeImporterVersion, type SdeImportRecord } from "../lib/sde-import-record.js";
import { readSdeRefreshStatus, writeSdeRefreshStatus, type SdeRefreshStage } from "../lib/sde-refresh-status.js";
import { leastRiskTier, riskTierFromSecurity, type RiskTier } from "../calc/risk.js";
import { arrayValue, integerValue, localizedName, numberValue, objectValue, rowName, stringValue } from "../lib/sde-row.js";
import {
  cachedArchivePath,
  intactCachedArchive,
  latestRemoteBuildNumber,
  openSdeArchive,
  pruneCachedArchives,
  SdeArchiveMemberNotFoundError,
  SdeArchiveTransferError,
  type OpenSdeArchiveOptions,
  type SdeArchiveReader
} from "./sde-archive.js";

type LpSourceTier = "STANDARD" | "SPECIAL";

const specialLpCorpIds = new Set([1000125, 1000137]);

interface GroupInfo {
  name: string | null;
  categoryId: number | null;
  categoryName: string | null;
}

interface SystemInfo {
  name: string;
  security: number | null;
  riskTier: RiskTier;
}

interface StationInfo {
  name: string;
  systemId: number;
  ownerCorpId: number | null;
}

export interface SdeImportSummary {
  types: number;
  systems: number;
  stations: number;
  corporations: number;
  factions: number;
  blueprints: number;
  regions: number;
  constellations: number;
  agentTypes: number;
  corpDivisions: number;
  agents: number;
  source: string;
}

async function readRows(reader: SdeArchiveReader, memberName: string): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  await reader.readJsonl<Record<string, unknown>>(memberName, (row) => {
    rows.push(row);
  });
  return rows;
}

/** The rows of `memberName` that have the key `field`; lines without its name are not parsed. */
async function readRowsWithField(reader: SdeArchiveReader, memberName: string, field: string): Promise<Array<Record<string, unknown>>> {
  const rows: Array<Record<string, unknown>> = [];
  await reader.readJsonlLinesContaining<Record<string, unknown>>(memberName, JSON.stringify(field), (row) => {
    if (isPlainObject(row) && Object.hasOwn(row, field)) rows.push(row);
  });
  return rows;
}

/**
 * readRowsWithField for a member the import can do without: null when the archive has no member
 * of that name. A member that is there but cannot be read (a corrupt ZIP entry, a read error)
 * throws as in readRowsWithField, and so does every other error.
 */
async function readRowsWithFieldIfPresent(
  reader: SdeArchiveReader,
  memberName: string,
  field: string
): Promise<Array<Record<string, unknown>> | null> {
  try {
    return await readRowsWithField(reader, memberName, field);
  } catch (error) {
    if (error instanceof SdeArchiveMemberNotFoundError && error.memberName === memberName) return null;
    throw error;
  }
}

function lpSourceTier(corpId: number, name: string): LpSourceTier {
  return specialLpCorpIds.has(corpId) || name === "CONCORD" || name === "DED" ? "SPECIAL" : "STANDARD";
}

function hasLpStore(row: Record<string, unknown>): number {
  return arrayValue(row, ["lpOfferTables", "lp_offer_tables", "lpStoreOffers"]).length > 0 ? 1 : 0;
}

function accessRiskTier(
  corpId: number,
  stations: Map<number, StationInfo>,
  systems: Map<number, SystemInfo>,
  fallback: RiskTier
): RiskTier {
  const stationTiers: RiskTier[] = [];
  for (const station of stations.values()) {
    if (station.ownerCorpId !== corpId) continue;
    const tier = systems.get(station.systemId)?.riskTier;
    if (tier) stationTiers.push(tier);
  }
  return stationTiers.length > 0 ? leastRiskTier(stationTiers) : fallback;
}

// -- Blueprint recipes --
//
// A real blueprints.jsonl row (build 3772124):
//   {"_key": 681, "activities": {"copying": {"time": 480}, "manufacturing": {"materials":
//    [{"quantity": 86, "typeID": 38}], "products": [{"quantity": 1, "typeID": 165}], "time": 600},
//    ...}, "maxProductionLimit": 300}
// Parsing is strict: a row or entry that does not have this shape throws instead of being
// skipped, because a skipped blueprint loses its manufacture row and a skipped material
// understates the build cost.

interface TypedQuantity {
  typeId: number;
  quantity: number;
}

interface BlueprintRecipeRow {
  blueprintTypeId: number;
  products: TypedQuantity[];
  materials: TypedQuantity[];
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function blueprintRowError(row: Record<string, unknown>, problem: string): Error {
  return new Error(`blueprints.jsonl: ${problem} in row ${JSON.stringify(row).slice(0, 300)}`);
}

/** The manufacturing activity, or null for blueprints without one (reaction formulas etc.). */
function manufacturingActivity(row: Record<string, unknown>): Record<string, unknown> | null {
  const activities = row.activities;
  if (!isPlainObject(activities)) throw blueprintRowError(row, "no activities object");
  const manufacturing = activities.manufacturing;
  if (manufacturing === undefined) return null;
  if (!isPlainObject(manufacturing)) throw blueprintRowError(row, "activities.manufacturing is not an object");
  return manufacturing;
}

function typedQuantityRows(
  row: Record<string, unknown>,
  blueprintTypeId: number,
  manufacturing: Record<string, unknown>,
  key: "products" | "materials"
): TypedQuantity[] {
  const value = manufacturing[key];
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw blueprintRowError(row, `manufacturing.${key} is not an array`);
  const seenTypeIds = new Set<number>();
  return value.map((item: unknown) => {
    const typeId = isPlainObject(item) ? item.typeID : undefined;
    const quantity = isPlainObject(item) ? item.quantity : undefined;
    if (!isPositiveInteger(typeId) || !isPositiveInteger(quantity)) {
      throw blueprintRowError(row, `manufacturing.${key} entry without a positive integer typeID and quantity`);
    }
    // blueprint_products and blueprint_materials are keyed by (blueprint, type): a repeated
    // typeID would hit the primary key inside the write transaction with a message that
    // does not say which blueprint caused it.
    if (seenTypeIds.has(typeId)) {
      throw blueprintRowError(row, `blueprint ${blueprintTypeId} lists typeID ${typeId} more than once in manufacturing.${key}`);
    }
    seenTypeIds.add(typeId);
    return { typeId, quantity };
  });
}

/**
 * Parses every blueprints.jsonl row before anything is written. Skipped, because there is
 * nothing to build: blueprints without a manufacturing activity (reaction formulas and the
 * like), without a product, or without materials. CCP lists 17 NPC or retired hulls and
 * modules the last way (Devourer, Apotheosis, Scan Probe Launcher II, ...); as recipes they
 * would value the product at zero build cost. Throws when a non-empty file yields no recipe
 * at all, so a format change aborts the import instead of emptying blueprint_products and
 * blueprint_materials. Also throws, naming the blueprint, on a duplicate `_key` or a typeID
 * repeated within one products or materials list; build 3772124 has neither.
 */
function parseBlueprintRecipes(blueprintRows: Array<Record<string, unknown>>): BlueprintRecipeRow[] {
  const recipes: BlueprintRecipeRow[] = [];
  const seenBlueprintIds = new Set<number>();
  for (const row of blueprintRows) {
    const blueprintTypeId = row._key;
    if (!isPositiveInteger(blueprintTypeId)) throw blueprintRowError(row, "no positive integer _key");
    if (seenBlueprintIds.has(blueprintTypeId)) {
      throw blueprintRowError(row, `blueprint ${blueprintTypeId} appears more than once (duplicate _key)`);
    }
    seenBlueprintIds.add(blueprintTypeId);
    const manufacturing = manufacturingActivity(row);
    if (manufacturing === null) continue;
    const products = typedQuantityRows(row, blueprintTypeId, manufacturing, "products");
    const materials = typedQuantityRows(row, blueprintTypeId, manufacturing, "materials");
    if (products.length === 0 || materials.length === 0) continue;
    recipes.push({ blueprintTypeId, products, materials });
  }
  if (blueprintRows.length > 0 && recipes.length === 0) {
    throw new Error(
      `blueprints.jsonl has ${blueprintRows.length} rows but none parsed into a manufacturing recipe; ` +
        "refusing to replace blueprint_products and blueprint_materials"
    );
  }
  return recipes;
}

// -- Faction names --
//
// A real factions.jsonl row (build 3772124), cut to four of its keys and the English name:
// {"_key": 500001, "corporationID": 1000035, "name": {"en": "Caldari State"},
// "solarSystemID": 30000145}. The build has 27 rows, every one with an
// English name. The LP page offers a faction under this name, so parsing is strict: a row the
// importer cannot name throws instead of importing a placeholder name, and so does an empty
// file. Like blueprints.jsonl, the file is parsed before anything is written.

interface FactionNameRow {
  factionId: number;
  name: string;
}

function factionRowError(row: Record<string, unknown>, problem: string): Error {
  return new Error(`factions.jsonl: ${problem} in row ${JSON.stringify(row).slice(0, 300)}`);
}

function parseFactionNames(factionRows: Array<Record<string, unknown>>): FactionNameRow[] {
  if (factionRows.length === 0) {
    throw new Error("factions.jsonl has no rows; refusing to import an SDE without faction names");
  }
  const seenFactionIds = new Set<number>();
  return factionRows.map((row) => {
    const factionId = row._key;
    if (!isPositiveInteger(factionId)) throw factionRowError(row, "no positive integer _key");
    if (seenFactionIds.has(factionId)) {
      throw factionRowError(row, `faction ${factionId} appears more than once (duplicate _key)`);
    }
    seenFactionIds.add(factionId);
    const name = isPlainObject(row.name) ? row.name.en : undefined;
    if (typeof name !== "string" || !name.trim()) {
      throw factionRowError(row, `faction ${factionId} has no English name (name.en)`);
    }
    return { factionId, name: name.trim() };
  });
}

// -- Buffered row sets read before any DB writes --

interface SdeRowSets {
  categoryRows: Array<Record<string, unknown>>;
  groupRows: Array<Record<string, unknown>>;
  typeRows: Array<Record<string, unknown>>;
  systemRows: Array<Record<string, unknown>>;
  stationRows: Array<Record<string, unknown>>;
  corporationRows: Array<Record<string, unknown>>;
  factionRows: Array<Record<string, unknown>>;
  blueprintRows: Array<Record<string, unknown>>;
  regionRows: Array<Record<string, unknown>>;
  constellationRows: Array<Record<string, unknown>>;
  agentTypeRows: Array<Record<string, unknown>>;
  corpDivisionRows: Array<Record<string, unknown>>;
  npcCharacterRows: Array<Record<string, unknown>>;
  agentsInSpaceRows: Array<Record<string, unknown>>;
  stationOperationRows: Array<Record<string, unknown>>;
  /**
   * Only the mapPlanets.jsonl and mapMoons.jsonl rows that have a uniqueName; null when the archive
   * has no such file.
   */
  namedPlanetRows: Array<Record<string, unknown>> | null;
  namedMoonRows: Array<Record<string, unknown>> | null;
}

async function readAllRows(reader: SdeArchiveReader): Promise<SdeRowSets> {
  // Sequential reads: each readJsonl opens the ZIP independently; serialising
  // them avoids holding many concurrent file handles against the same archive.
  const categoryRows = await readRows(reader, "categories.jsonl");
  const groupRows = await readRows(reader, "groups.jsonl");
  const typeRows = await readRows(reader, "types.jsonl");
  const systemRows = await readRows(reader, "mapSolarSystems.jsonl");
  const stationRows = await readRows(reader, "npcStations.jsonl");
  const corporationRows = await readRows(reader, "npcCorporations.jsonl");
  // Required like every member here but the two map files below: a missing file throws
  // "SDE archive member not found".
  const factionRows = await readRows(reader, "factions.jsonl");
  const blueprintRows = await readRows(reader, "blueprints.jsonl");
  const regionRows = await readRows(reader, "mapRegions.jsonl");
  const constellationRows = await readRows(reader, "mapConstellations.jsonl");
  const agentTypeRows = await readRows(reader, "agentTypes.jsonl");
  const corpDivisionRows = await readRows(reader, "npcCorporationDivisions.jsonl");
  const npcCharacterRows = await readRows(reader, "npcCharacters.jsonl");
  const agentsInSpaceRows = await readRows(reader, "agentsInSpace.jsonl");
  const stationOperationRows = await readRows(reader, "stationOperations.jsonl");
  // The only members the import goes on without: a missing one gives null, and its planets' or
  // moons' stations get the built names (see the station names below). Only the lines that name the
  // field are parsed: 182 of 412,864 in build 3772124.
  const namedPlanetRows = await readRowsWithFieldIfPresent(reader, "mapPlanets.jsonl", "uniqueName");
  const namedMoonRows = await readRowsWithFieldIfPresent(reader, "mapMoons.jsonl", "uniqueName");
  return {
    categoryRows,
    groupRows,
    typeRows,
    systemRows,
    stationRows,
    corporationRows,
    factionRows,
    blueprintRows,
    regionRows,
    constellationRows,
    agentTypeRows,
    corpDivisionRows,
    npcCharacterRows,
    agentsInSpaceRows,
    stationOperationRows,
    namedPlanetRows,
    namedMoonRows
  };
}

// The official JSONL SDE ships npcStations.jsonl WITHOUT station names; the in-game name is
// constructed as "<System> <Planet roman> [- Moon <n>] - <Owner corp> [<Operation>]"
// (e.g. "Aeschee X - Moon 20 - Sisters of EVE Academy"). These helpers rebuild it from
// celestialIndex/orbitIndex/ownerID/operationID/useOperationName so the UI never shows raw
// station ids.
//
// The operation name is part of the name only where the row's useOperationName is true. Build
// 3772124 sets the field on all 5,211 rows and false on 190: 155 School, 32 Tribunal and 3
// Refinery stations, whose owner's name already says what they are. ESI names them without the
// operation ("Kanta IV - Royal Amarr Institute", "Somouh IX - Moon 1 - HZO Refinery"), and the
// same owners' stations with the field true with it ("Emrayur III - Moon 1 - Royal Amarr Institute
// School"). Checked against ESI for 13 false and 5 true rows on 2026-12-04.
//
// A station's orbitID is the planet or moon it orbits. Where that body has a uniqueName in
// mapPlanets.jsonl or mapMoons.jsonl, its English uniqueName is the place part of the name, whole:
// a moon's already names its planet ("Amarr VIII (Oris) - Moon 4 - Expert Distribution Retail
// Center", "Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum - Ishukone Corporation Factory"). Build
// 3772124 has 44 such planets and 138 such moons, orbited by 11 and 17 stations; ESI gave all 28
// these names on 2026-12-04. Every other station keeps the built place, also where its system has a
// named body ("Kor-Azor Prime II - Kor-Azor Family Bureau") and for the one station whose orbitID
// is neither a planet nor a moon ("Zarzakh - Deathless Custodians - The Fulcrum"), as ESI names
// them. A uniqueName without an English name leaves the built place, and the import logs those
// stations once per run as stations_without_english_unique_name. The sde_imported line counts the
// rows with a uniqueName (named_planets, named_moons). A map file with none at all most likely
// lost or renamed the field in a new build (CCP dropped the names from npcStations.jsonl before):
// the import goes on with the built places and logs celestial_unique_names_missing, naming the file.
// A map file missing from the archive does not stop the import either: the stations on that
// file's named bodies get the built places, the other file's names are still used, the
// sde_imported line shows null for that file's count, and the import logs
// celestial_map_files_missing, naming the file. Since a moon's uniqueName names its planet too, a
// missing mapPlanets.jsonl changes no station on a named moon.

interface CelestialUniqueNames {
  /** English uniqueName by planet or moon id. */
  names: Map<number, string>;
  /** Planets and moons whose uniqueName has no English name. */
  withoutEnglish: Set<number>;
}

function celestialUniqueNames(rows: Array<Record<string, unknown>>): CelestialUniqueNames {
  const names = new Map<number, string>();
  const withoutEnglish = new Set<number>();
  for (const row of rows) {
    const id = integerValue(row, ["_key"]);
    if (id === null) continue;
    const name = localizedName(row.uniqueName, "").trim();
    if (name) names.set(id, name);
    else withoutEnglish.add(id);
  }
  return { names, withoutEnglish };
}

const romanOnes = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX"];
const romanTens = ["", "X", "XX", "XXX", "XL", "L", "LX", "LXX", "LXXX", "XC"];

function romanNumeral(value: number): string {
  if (value <= 0 || value >= 100) return String(value);
  return romanTens[Math.floor(value / 10)] + romanOnes[value % 10];
}

function buildNameMap(rows: Array<Record<string, unknown>>, idKeys: string[], nameKeys: string[]): Map<number, string> {
  const names = new Map<number, string>();
  for (const row of rows) {
    const id = integerValue(row, idKeys);
    if (id === null) continue;
    const name = localizedName(objectValue(row, nameKeys), "");
    if (name) names.set(id, name);
  }
  return names;
}

function constructStationName(
  row: Record<string, unknown>,
  stationId: number,
  systemName: string,
  ownerCorpId: number | null,
  corpNames: Map<number, string>,
  operationNames: Map<number, string>,
  useOperationName: boolean,
  orbitUniqueName: string | undefined
): string {
  const celestialIndex = integerValue(row, ["celestialIndex", "celestial_index"]);
  const orbitIndex = integerValue(row, ["orbitIndex", "orbit_index"]);
  const operationId = integerValue(row, ["operationID", "operation_id"]);
  const corpName = ownerCorpId === null ? undefined : corpNames.get(ownerCorpId);
  const operationName = operationId === null || !useOperationName ? undefined : operationNames.get(operationId);
  if (!corpName && !operationName) return `Station ${stationId} (${systemName})`;

  let place = systemName;
  if (orbitUniqueName !== undefined) {
    place = orbitUniqueName;
  } else {
    if (celestialIndex !== null && celestialIndex > 0) place += ` ${romanNumeral(celestialIndex)}`;
    if (orbitIndex !== null && orbitIndex > 0) place += ` - Moon ${orbitIndex}`;
  }
  return `${place} - ${[corpName, operationName].filter(Boolean).join(" ")}`;
}

// -- The import plan: every row the import writes, built from the archive rows --
//
// Each builder turns archive rows into the rows of one table, in the order the importer used to
// upsert them one by one. A key listed twice keeps its last row, as the upserts did (in a blueprint
// table it aborts the import, as the plain INSERTs did). The plan is
// compared with the stored tables (diffSdeTable) and only the differences are written
// (applySdeImport), so the tables end up as a full rewrite would leave them.

type SqlValue = number | string | null;

interface SdeTableShape {
  /** Column names, the primary-key columns first. */
  columns: readonly string[];
  /** How many leading columns form the primary key. */
  keyColumns: number;
  /**
   * upsert: a stored row the archive no longer lists stays as it is (nothing deletes types,
   * systems, corporations or agents CCP removes). replace: the table ends up holding exactly the
   * archive's rows (the blueprint tables).
   */
  mode: "upsert" | "replace";
}

/**
 * Every table the import writes. The SQL is built from these static names only; applySdeImport
 * refuses a table name that is not listed here.
 */
const sdeTableShapes = {
  types: {
    columns: ["type_id", "name", "group_id", "group_name", "category_id", "category_name", "volume", "packaged_volume"],
    keyColumns: 1,
    mode: "upsert"
  },
  regions: { columns: ["region_id", "name"], keyColumns: 1, mode: "upsert" },
  constellations: { columns: ["constellation_id", "name"], keyColumns: 1, mode: "upsert" },
  systems: {
    columns: ["system_id", "name", "security_status", "risk_tier", "region_id", "constellation_id"],
    keyColumns: 1,
    mode: "upsert"
  },
  stations: {
    columns: ["station_id", "name", "system_id", "owner_corp_id", "operation_id", "type_id"],
    keyColumns: 1,
    mode: "upsert"
  },
  corporations: {
    columns: [
      "corp_id",
      "name",
      "faction_id",
      "hq_station_id",
      "hq_station_name",
      "hq_system_id",
      "hq_system_name",
      "hq_security_status",
      "risk_tier",
      "access_risk_tier",
      "lp_source_tier",
      "has_lp_store",
      "has_earnable_lp_source",
      "has_level5_agent",
      "has_l4_l5_security_agent"
    ],
    keyColumns: 1,
    mode: "upsert"
  },
  factions: { columns: ["faction_id", "name"], keyColumns: 1, mode: "upsert" },
  blueprint_products: { columns: ["blueprint_type_id", "product_type_id", "quantity"], keyColumns: 2, mode: "replace" },
  blueprint_materials: { columns: ["blueprint_type_id", "material_type_id", "quantity"], keyColumns: 2, mode: "replace" },
  npc_agent_types: { columns: ["agent_type_id", "name"], keyColumns: 1, mode: "upsert" },
  npc_corp_divisions: { columns: ["division_id", "name", "display_name", "internal_name"], keyColumns: 1, mode: "upsert" },
  npc_agents: {
    columns: ["agent_id", "name", "corp_id", "station_id", "system_id", "level", "division_id", "agent_type_id", "is_locator", "in_space"],
    keyColumns: 1,
    mode: "upsert"
  }
} as const satisfies Record<string, SdeTableShape>;

export type SdeTableName = keyof typeof sdeTableShapes;

export interface SdeTablePlan {
  table: SdeTableName;
  /** One array per row, in the column order of sdeTableShapes. */
  rows: SqlValue[][];
}

function tablePlan(table: SdeTableName, rows: SqlValue[][]): SdeTablePlan {
  return { table, rows };
}

function buildTypes(
  categoryRows: Array<Record<string, unknown>>,
  groupRows: Array<Record<string, unknown>>,
  typeRows: Array<Record<string, unknown>>
): { plan: SdeTablePlan; count: number } {
  const categories = new Map<number, string>();
  for (const row of categoryRows) {
    const categoryId = integerValue(row, ["categoryID", "category_id", "_key"]);
    if (categoryId === null) continue;
    categories.set(categoryId, rowName(row, ["name", "categoryName", "category_name"], `Category ${categoryId}`));
  }

  const groups = new Map<number, GroupInfo>();
  for (const row of groupRows) {
    const groupId = integerValue(row, ["groupID", "group_id", "_key"]);
    if (groupId === null) continue;
    const categoryId = integerValue(row, ["categoryID", "category_id"]);
    groups.set(groupId, {
      name: rowName(row, ["name", "groupName", "group_name"], `Group ${groupId}`),
      categoryId,
      categoryName: categoryId === null ? null : categories.get(categoryId) ?? `Category ${categoryId}`
    });
  }

  const rows: SqlValue[][] = [];
  for (const row of typeRows) {
    const typeId = integerValue(row, ["typeID", "type_id", "_key"]);
    if (typeId === null) continue;
    const groupId = integerValue(row, ["groupID", "group_id"]);
    const group = groupId === null ? null : groups.get(groupId);
    const volume = numberValue(row, ["volume"]);
    rows.push([
      typeId,
      rowName(row, ["name", "typeName", "type_name"], `Type ${typeId}`),
      groupId,
      group?.name ?? null,
      group?.categoryId ?? null,
      group?.categoryName ?? null,
      volume,
      numberValue(row, ["packagedVolume", "packaged_volume"]) ?? volume
    ]);
  }
  return {
    plan: tablePlan("types", rows),
    count: rows.length
  };
}

function buildSystems(systemRows: Array<Record<string, unknown>>): { plan: SdeTablePlan; systems: Map<number, SystemInfo> } {
  const systems = new Map<number, SystemInfo>();
  const rows: SqlValue[][] = [];
  for (const row of systemRows) {
    const systemId = integerValue(row, ["solarSystemID", "solar_system_id", "systemID", "system_id", "_key"]);
    if (systemId === null) continue;
    const security = numberValue(row, ["security", "securityStatus", "security_status"]);
    const riskTier = riskTierFromSecurity(security);
    const info = {
      name: rowName(row, ["name", "solarSystemName", "solar_system_name"], `System ${systemId}`),
      security,
      riskTier
    };
    systems.set(systemId, info);
    rows.push([
      systemId,
      info.name,
      security,
      riskTier,
      integerValue(row, ["regionID", "region_id"]),
      integerValue(row, ["constellationID", "constellation_id"])
    ]);
  }
  return {
    plan: tablePlan("systems", rows),
    systems
  };
}

interface IdNameTable {
  table: "regions" | "constellations" | "npc_agent_types";
  idKeys: string[];
  nameKeys: string[];
  fallbackPrefix: string;
}

// Shared id+name rows for the structurally identical region/constellation/agent-type tables:
// one integer id column + a name column, "keep the latest name". `buildCorpDivisions` stays
// separate because it carries extra display/internal name columns.
function buildIdNameRows(config: IdNameTable, rows: Array<Record<string, unknown>>): { plan: SdeTablePlan; count: number } {
  const planRows: SqlValue[][] = [];
  for (const row of rows) {
    const id = integerValue(row, config.idKeys);
    if (id === null) continue;
    planRows.push([id, rowName(row, config.nameKeys, `${config.fallbackPrefix} ${id}`)]);
  }
  return { plan: tablePlan(config.table, planRows), count: planRows.length };
}

function buildCorpDivisions(corpDivisionRows: Array<Record<string, unknown>>): { plan: SdeTablePlan; count: number } {
  const rows: SqlValue[][] = [];
  for (const row of corpDivisionRows) {
    const divisionId = integerValue(row, ["divisionID", "division_id", "_key"]);
    if (divisionId === null) continue;
    rows.push([
      divisionId,
      rowName(row, ["name"], `Division ${divisionId}`),
      stringValue(row, ["displayName", "display_name"]),
      stringValue(row, ["internalName", "internal_name"])
    ]);
  }
  return { plan: tablePlan("npc_corp_divisions", rows), count: rows.length };
}

function buildAgents(
  npcCharacterRows: Array<Record<string, unknown>>,
  agentsInSpaceRows: Array<Record<string, unknown>>,
  stations: Map<number, StationInfo>
): { plan: SdeTablePlan; count: number } {
  const inSpaceAgentIds = new Set<number>();
  for (const row of agentsInSpaceRows) {
    const agentId = integerValue(row, ["agentID", "agent_id", "_key"]);
    if (agentId !== null) inSpaceAgentIds.add(agentId);
  }

  const rows: SqlValue[][] = [];
  let skipped = 0;
  for (const row of npcCharacterRows) {
    // npcCharacters also carries non-agent NPCs; only rows with an agent block matter here.
    const agent = objectValue(row, ["agent"]);
    if (!agent || typeof agent !== "object" || Array.isArray(agent)) continue;
    const agentRecord = agent as Record<string, unknown>;

    const agentId = integerValue(row, ["characterID", "character_id", "_key"]);
    const corpId = integerValue(row, ["corporationID", "corporation_id"]);
    const locationId = integerValue(row, ["locationID", "location_id"]);
    const agentTypeId = integerValue(agentRecord, ["agentTypeID", "agent_type_id"]);
    const level = integerValue(agentRecord, ["level"]);

    // locationID is a station for nearly every agent; a handful sit directly in a solar
    // system. Anything else (or a station we never imported) cannot be placed on the map.
    let stationId: number | null = null;
    let systemId: number | null = null;
    if (locationId !== null && locationId >= 60_000_000 && locationId < 70_000_000) {
      const station = stations.get(locationId);
      if (station) {
        stationId = locationId;
        systemId = station.systemId;
      }
    } else if (locationId !== null && locationId >= 30_000_000 && locationId < 40_000_000) {
      systemId = locationId;
    }

    if (agentId === null || corpId === null || agentTypeId === null || level === null || systemId === null) {
      skipped += 1;
      continue;
    }

    rows.push([
      agentId,
      rowName(row, ["name"], `Agent ${agentId}`),
      corpId,
      stationId,
      systemId,
      level,
      integerValue(agentRecord, ["divisionID", "division_id"]),
      agentTypeId,
      agentRecord.isLocator === true ? 1 : 0,
      inSpaceAgentIds.has(agentId) ? 1 : 0
    ]);
  }
  if (skipped > 0) {
    console.warn(JSON.stringify({ component: "sde-import", event: "agents_skipped", count: skipped }));
  }
  return {
    plan: tablePlan("npc_agents", rows),
    count: rows.length
  };
}

function buildStations(
  stationRows: Array<Record<string, unknown>>,
  systems: Map<number, SystemInfo>,
  corpNames: Map<number, string>,
  operationNames: Map<number, string>,
  celestialNames: CelestialUniqueNames
): { plan: SdeTablePlan; stations: Map<number, StationInfo> } {
  const stations = new Map<number, StationInfo>();
  const rows: SqlValue[][] = [];
  const withoutUseOperationName: number[] = [];
  const withoutEnglishUniqueName: number[] = [];
  for (const row of stationRows) {
    const stationId = integerValue(row, ["stationID", "station_id", "_key"]);
    const systemId = integerValue(row, ["solarSystemID", "solar_system_id", "systemID", "system_id"]);
    if (stationId === null || systemId === null) continue;
    const systemName = systems.get(systemId)?.name ?? `System ${systemId}`;
    const ownerCorpId = integerValue(row, ["corporationID", "corporation_id", "ownerCorpID", "owner_corp_id", "ownerID"]);
    // A row without the boolean keeps the operation name, as most stations have it, and is logged below.
    const flag = row.useOperationName;
    if (typeof flag !== "boolean") withoutUseOperationName.push(stationId);
    // A station on a body whose uniqueName has no English name keeps the built place, and is logged below.
    const orbitId = integerValue(row, ["orbitID", "orbit_id"]);
    if (orbitId !== null && celestialNames.withoutEnglish.has(orbitId)) withoutEnglishUniqueName.push(stationId);
    const orbitUniqueName = orbitId === null ? undefined : celestialNames.names.get(orbitId);
    // Prefer an explicit name if CCP ever re-adds one; otherwise rebuild the in-game name.
    const name = rowName(
      row,
      ["name", "stationName", "station_name"],
      constructStationName(row, stationId, systemName, ownerCorpId, corpNames, operationNames, flag !== false, orbitUniqueName)
    );
    stations.set(stationId, { name, systemId, ownerCorpId });
    rows.push([
      stationId,
      name,
      systemId,
      ownerCorpId,
      integerValue(row, ["operationID", "operation_id"]),
      integerValue(row, ["stationTypeID", "station_type_id", "typeID", "type_id"])
    ]);
  }
  if (withoutUseOperationName.length > 0) {
    console.warn(
      JSON.stringify({
        component: "sde-import",
        event: "stations_without_use_operation_name",
        count: withoutUseOperationName.length,
        station_ids: withoutUseOperationName.slice(0, 20)
      })
    );
  }
  if (withoutEnglishUniqueName.length > 0) {
    console.warn(
      JSON.stringify({
        component: "sde-import",
        event: "stations_without_english_unique_name",
        count: withoutEnglishUniqueName.length,
        station_ids: withoutEnglishUniqueName.slice(0, 20)
      })
    );
  }
  return {
    plan: tablePlan("stations", rows),
    stations
  };
}

/**
 * The agent flags here come from the static reference lists; applySdeImport then derives them
 * from the stored npc_agents rows (syncAgentDerivedCorpFlags), in the same transaction.
 */
function buildCorporations(
  corporationRows: Array<Record<string, unknown>>,
  systems: Map<number, SystemInfo>,
  stations: Map<number, StationInfo>
): { plan: SdeTablePlan; count: number } {
  const rows: SqlValue[][] = [];
  for (const row of corporationRows) {
    const corpId = integerValue(row, ["corporationID", "corporation_id", "_key"]);
    if (corpId === null) continue;
    const name = rowName(row, ["name", "corporationName", "corporation_name"], `Corporation ${corpId}`);
    const stationId = integerValue(row, ["stationID", "station_id"]);
    const station = stationId === null ? undefined : stations.get(stationId);
    const systemId = station?.systemId ?? integerValue(row, ["solarSystemID", "solar_system_id", "systemID", "system_id"]);
    const system = systemId === null ? undefined : systems.get(systemId);
    const security = system?.security ?? null;
    const riskTier = system?.riskTier ?? riskTierFromSecurity(security);
    rows.push([
      corpId,
      name,
      integerValue(row, ["factionID", "faction_id"]),
      stationId,
      station?.name ?? null,
      systemId,
      system?.name ?? null,
      security,
      riskTier,
      accessRiskTier(corpId, stations, systems, riskTier),
      lpSourceTier(corpId, name),
      hasLpStore(row),
      hasEarnableLpSource(corpId) ? 1 : 0,
      hasLevel5BasicAgent(corpId) ? 1 : 0,
      hasLevel4Or5SecurityBasicAgent(corpId) ? 1 : 0
    ]);
  }
  return {
    plan: tablePlan("corporations", rows),
    count: rows.length
  };
}

function buildFactionNames(factions: FactionNameRow[]): SdeTablePlan {
  // Upsert, like the other id-name tables: a faction CCP drops keeps its last name, and no
  // listed corporation can point at it anyway (canonicalCorps lists factions through them).
  return tablePlan(
    "factions",
    factions.map((faction) => [faction.factionId, faction.name])
  );
}

interface CorporationWithoutFactionName {
  corp_id: number;
  faction_id: number | null;
}

/**
 * Listed corporations (the /api/corps rows: an LP store and an earnable LP source) whose
 * faction_id has no factions row, or that have no faction_id. Such a corporation stays in the
 * corporation list and its own filter works; it is only missing from every faction's list.
 * Build 3772124 has none.
 */
function corporationsWithoutFactionName(appDb: Db): CorporationWithoutFactionName[] {
  return appDb
    .prepare(`
      SELECT c.corp_id, c.faction_id
      FROM corporations c
      LEFT JOIN factions f ON f.faction_id=c.faction_id
      WHERE c.has_lp_store=1 AND c.has_earnable_lp_source=1 AND f.faction_id IS NULL
      ORDER BY c.corp_id
    `)
    .all() as CorporationWithoutFactionName[];
}

function buildBlueprintTables(recipes: BlueprintRecipeRow[]): SdeTablePlan[] {
  // Only an empty blueprints.jsonl gets here with no recipes (parseBlueprintRecipes throws for a
  // non-empty file that yields none): the stored tables are kept instead of emptied.
  if (recipes.length === 0) return [];
  const products: SqlValue[][] = [];
  const materials: SqlValue[][] = [];
  for (const recipe of recipes) {
    for (const product of recipe.products) products.push([recipe.blueprintTypeId, product.typeId, product.quantity]);
    for (const material of recipe.materials) materials.push([recipe.blueprintTypeId, material.typeId, material.quantity]);
  }
  return [tablePlan("blueprint_products", products), tablePlan("blueprint_materials", materials)];
}

type SdeImportCounts = Omit<SdeImportSummary, "source">;

interface SdeImportPlan {
  /** In write order: systems before the stations that reference them. */
  tables: SdeTablePlan[];
  counts: SdeImportCounts;
  /** blueprints.jsonl gave recipes: the blueprint tables are replaced and bp_manufacture dropped. */
  replacesBlueprints: boolean;
}

const regionTable: IdNameTable = {
  table: "regions",
  idKeys: ["regionID", "region_id", "_key"],
  nameKeys: ["name", "regionName", "region_name"],
  fallbackPrefix: "Region"
};

const constellationTable: IdNameTable = {
  table: "constellations",
  idKeys: ["constellationID", "constellation_id", "_key"],
  nameKeys: ["name", "constellationName", "constellation_name"],
  fallbackPrefix: "Constellation"
};

const agentTypeTable: IdNameTable = {
  table: "npc_agent_types",
  idKeys: ["agentTypeID", "agent_type_id", "_key"],
  nameKeys: ["name"],
  fallbackPrefix: "AgentType"
};

function buildSdeImportPlan(rowSets: SdeRowSets, recipes: BlueprintRecipeRow[], factions: FactionNameRow[]): SdeImportPlan {
  const types = buildTypes(rowSets.categoryRows, rowSets.groupRows, rowSets.typeRows);
  const regions = buildIdNameRows(regionTable, rowSets.regionRows);
  const constellations = buildIdNameRows(constellationTable, rowSets.constellationRows);
  const systems = buildSystems(rowSets.systemRows);
  const corpNames = buildNameMap(rowSets.corporationRows, ["corporationID", "corporation_id", "_key"], ["name", "corporationName", "corporation_name"]);
  const operationNames = buildNameMap(rowSets.stationOperationRows, ["operationID", "operation_id", "_key"], ["operationName", "operation_name", "name"]);
  const celestialNames = celestialUniqueNames([...(rowSets.namedPlanetRows ?? []), ...(rowSets.namedMoonRows ?? [])]);
  const stations = buildStations(rowSets.stationRows, systems.systems, corpNames, operationNames, celestialNames);
  const corporations = buildCorporations(rowSets.corporationRows, systems.systems, stations.stations);
  const blueprintTables = buildBlueprintTables(recipes);
  const agentTypes = buildIdNameRows(agentTypeTable, rowSets.agentTypeRows);
  const corpDivisions = buildCorpDivisions(rowSets.corpDivisionRows);
  const agents = buildAgents(rowSets.npcCharacterRows, rowSets.agentsInSpaceRows, stations.stations);
  return {
    tables: [
      types.plan,
      regions.plan,
      constellations.plan,
      systems.plan,
      stations.plan,
      corporations.plan,
      buildFactionNames(factions),
      ...blueprintTables,
      agentTypes.plan,
      corpDivisions.plan,
      agents.plan
    ],
    // Key order is part of source_imports.metadata_json.
    counts: {
      types: types.count,
      systems: systems.systems.size,
      stations: stations.stations.size,
      corporations: corporations.count,
      factions: factions.length,
      blueprints: recipes.length,
      regions: regions.count,
      constellations: constellations.count,
      agentTypes: agentTypes.count,
      corpDivisions: corpDivisions.count,
      agents: agents.count
    },
    replacesBlueprints: blueprintTables.length > 0
  };
}

// -- Comparing the plan with the stored tables, and writing the difference --

/** What one table needs written so that it holds what the archive gives it. */
export interface SdeTableChanges {
  table: SdeTableName;
  /** Rows the table does not have, or holds with other values: upserted. */
  upserts: SqlValue[][];
  /** Primary keys of stored rows a replace table no longer has: deleted. */
  deletes: SqlValue[][];
}

function rowKey(row: readonly unknown[], keyColumns: number): unknown {
  return keyColumns === 1 ? row[0] : JSON.stringify(row.slice(0, keyColumns));
}

/**
 * Whether a stored row already holds `planned`. better-sqlite3 returns the numbers and strings
 * SQLite stored, so an unchanged row compares equal column by column (=== also takes -0 for the 0
 * SQLite stores for it). A value SQLite converts on the way in would compare unequal, which only
 * costs rewriting that row with the same value.
 */
function sameRow(stored: readonly unknown[], planned: readonly SqlValue[]): boolean {
  for (let index = 0; index < planned.length; index += 1) {
    if (stored[index] !== planned[index]) return false;
  }
  return true;
}

/**
 * The rows of `plan` the stored table lacks or holds with other values, and for a replace table
 * the stored keys the plan no longer has. Exported for its test.
 */
export function diffSdeTable(db: Db, plan: SdeTablePlan): { changes: SdeTableChanges; storedRows: number } {
  const shape = sdeTableShapes[plan.table];
  const planned = new Map<unknown, SqlValue[]>();
  for (const row of plan.rows) {
    const key = rowKey(row, shape.keyColumns);
    // An upsert table keeps the last row of a key listed twice, as one upsert after another did.
    // A replace table (the blueprint tables) was written with plain INSERTs, where a key listed
    // twice aborted the import. parseBlueprintRecipes refuses such input with a message that names
    // the blueprint; this keeps the abort for a duplicate that gets past it.
    if (shape.mode === "replace" && planned.has(key)) {
      throw new Error(`SDE import: ${plan.table} would get the key (${row.slice(0, shape.keyColumns).join(", ")}) twice`);
    }
    planned.set(key, row);
  }
  const stored = db.prepare(`SELECT ${shape.columns.join(", ")} FROM ${plan.table}`).raw(true).all() as unknown[][];
  const storedByKey = new Map<unknown, unknown[]>();
  for (const row of stored) storedByKey.set(rowKey(row, shape.keyColumns), row);
  const upserts: SqlValue[][] = [];
  for (const [key, row] of planned) {
    const current = storedByKey.get(key);
    if (current === undefined || !sameRow(current, row)) upserts.push(row);
  }
  const deletes =
    shape.mode === "replace"
      ? stored.filter((row) => !planned.has(rowKey(row, shape.keyColumns))).map((row) => row.slice(0, shape.keyColumns) as SqlValue[])
      : [];
  return { changes: { table: plan.table, upserts, deletes }, storedRows: stored.length };
}

function readSdeImportedAt(db: Db): string | null {
  const row = db.prepare("SELECT imported_at FROM source_imports WHERE source='ccp-jsonl-sde'").get() as
    | { imported_at: string }
    | undefined;
  return row?.imported_at ?? null;
}

/** An import worked out and ready to write: what prepareSdeImport returns. */
export interface PreparedSdeImport {
  counts: SdeImportCounts;
  /** Every table's changes, in write order. */
  tables: SdeTableChanges[];
  replacesBlueprints: boolean;
  /** imported_at of the SDE import the tables were compared against; null when there was none. */
  comparedWithImportAt: string | null;
  /** Stored rows read for the comparison. */
  rowsCompared: number;
  /** Reading and parsing the archive and building the rows. */
  parseMs: number;
  /** Reading the stored rows and comparing them. */
  compareMs: number;
  /**
   * Rows of mapPlanets.jsonl and mapMoons.jsonl with a uniqueName: 44 and 138 in build 3772124.
   * null when the archive has no such file.
   */
  uniqueNameRows: { planets: number | null; moons: number | null };
  /** Set when a worker thread prepared it (sde-import-worker.ts). */
  worker?: { startMs: number; heapPeakMb: number };
}

/**
 * Prepares an import: reads, parses and compares on some thread, and resolves to what
 * applySdeImport writes. prepareSdeImport does it on the calling thread; sdeImportWorkerPreparer
 * (sde-import-worker.ts) does it on a worker thread with its own read-only connection.
 */
export type SdeImportPreparer = (reader: SdeArchiveReader) => Promise<PreparedSdeImport>;

/**
 * Reads every JSONL member the import uses, parses the blueprints and faction names (which throw
 * on a format change, naming the row), builds every row the import writes, and compares them with
 * the tables in `db`, all in one read transaction so every table is compared with the same version
 * of the database. Writes nothing.
 */
export async function prepareSdeImport(reader: SdeArchiveReader, db: Db): Promise<PreparedSdeImport> {
  const started = performance.now();
  const rowSets = await readAllRows(reader);
  const blueprintRecipes = parseBlueprintRecipes(rowSets.blueprintRows);
  const factionNames = parseFactionNames(rowSets.factionRows);
  const plan = buildSdeImportPlan(rowSets, blueprintRecipes, factionNames);
  const parsed = performance.now();
  const compared = inReadTransaction(db, () => {
    const comparedWithImportAt = readSdeImportedAt(db);
    const diffs = plan.tables.map((table) => diffSdeTable(db, table));
    return { comparedWithImportAt, diffs };
  });
  return {
    counts: plan.counts,
    tables: compared.diffs.map((diff) => diff.changes),
    replacesBlueprints: plan.replacesBlueprints,
    comparedWithImportAt: compared.comparedWithImportAt,
    rowsCompared: compared.diffs.reduce((sum, diff) => sum + diff.storedRows, 0),
    parseMs: Math.round(parsed - started),
    compareMs: Math.round(performance.now() - parsed),
    uniqueNameRows: {
      planets: rowSets.namedPlanetRows === null ? null : rowSets.namedPlanetRows.length,
      moons: rowSets.namedMoonRows === null ? null : rowSets.namedMoonRows.length
    }
  };
}

/** The map files of `prepared` that are there and had no row with a uniqueName. */
function mapFilesWithoutUniqueNames(prepared: PreparedSdeImport): string[] {
  return [
    ...(prepared.uniqueNameRows.planets === 0 ? ["mapPlanets.jsonl"] : []),
    ...(prepared.uniqueNameRows.moons === 0 ? ["mapMoons.jsonl"] : [])
  ];
}

/** The map files the archive of `prepared` does not have. */
function mapFilesMissing(prepared: PreparedSdeImport): string[] {
  return [
    ...(prepared.uniqueNameRows.planets === null ? ["mapPlanets.jsonl"] : []),
    ...(prepared.uniqueNameRows.moons === null ? ["mapMoons.jsonl"] : [])
  ];
}

function applyTableChanges(appDb: Db, changes: SdeTableChanges): void {
  if (!Object.hasOwn(sdeTableShapes, changes.table)) throw new Error(`not an SDE table: ${String(changes.table)}`);
  const shape = sdeTableShapes[changes.table];
  const keys = shape.columns.slice(0, shape.keyColumns);
  if (changes.deletes.length > 0) {
    const remove = appDb.prepare(`DELETE FROM ${changes.table} WHERE ${keys.map((column) => `${column}=?`).join(" AND ")}`);
    for (const key of changes.deletes) remove.run(...key);
  }
  if (changes.upserts.length > 0) {
    const values = shape.columns.slice(shape.keyColumns);
    const upsert = appDb.prepare(`
      INSERT INTO ${changes.table}(${shape.columns.join(", ")})
      VALUES (${shape.columns.map(() => "?").join(", ")})
      ON CONFLICT(${keys.join(", ")}) DO UPDATE SET ${values.map((column) => `${column}=excluded.${column}`).join(", ")}
    `);
    for (const row of changes.upserts) upsert.run(...row);
  }
}

/**
 * applySdeImport refused a prepared import because another SDE import was recorded after the
 * prepare compared the tables (a `npm run import-sde` in another process, for one). Nothing was
 * written; importSde prepares once more against the tables as they are now.
 */
export class SdeImportOutdatedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SdeImportOutdatedError";
  }
}

interface AppliedSdeImport {
  unnamed: CorporationWithoutFactionName[];
  rowsWritten: number;
  rowsDeleted: number;
  applyMs: number;
}

/**
 * Writes a prepared import in one transaction on `appDb`: every table's changed rows, the
 * corporation agent flags derived from the stored agents, and the source_imports row. Readers see
 * the previous SDE until it commits, and a failure anywhere rolls all of it back. Throws, writing
 * nothing, when another SDE import was recorded after `prepared` compared the tables: its changes
 * were worked out against rows that may no longer be there.
 *
 * The transaction begins IMMEDIATE, taking the write lock before its first statement, which is a
 * read. While another connection holds the lock (a recompute worker's write transaction, about
 * 40 ms; a CLI command), BEGIN IMMEDIATE waits up to the connection's busy_timeout. A deferred
 * transaction that reads first does not wait: in WAL mode its first write fails at once with
 * SQLITE_BUSY, or with SQLITE_BUSY_SNAPSHOT when another connection committed after the read.
 */
export function applySdeImport(appDb: Db, prepared: PreparedSdeImport, reader: SdeArchiveReader): AppliedSdeImport {
  const started = performance.now();
  const unnamed = appDb.transaction(() => {
    const importedAt = readSdeImportedAt(appDb);
    if (importedAt !== prepared.comparedWithImportAt) {
      throw new SdeImportOutdatedError(
        `another SDE import was recorded (imported_at ${importedAt ?? "none"}) after this import compared the tables ` +
          `with the import of ${prepared.comparedWithImportAt ?? "none"}; nothing was written`
      );
    }
    for (const changes of prepared.tables) applyTableChanges(appDb, changes);
    // bp_manufacture is the frozen pre-JSONL (Fuzzwork-era) recipe table that the calculator
    // used to fall back to. Nothing reads it any more. Dropping it in the transaction that
    // fills its replacement means a failed import rolls back with the table still present, so
    // a rollback to the previous app version keeps its fallback.
    if (prepared.replacesBlueprints) appDb.exec("DROP TABLE IF EXISTS bp_manufacture");
    // Corp agent flags come from the stored agent rows (falls back to the static reference
    // lists only when there are no agent rows at all).
    syncAgentDerivedCorpFlags(appDb);
    recordSourceImport(appDb, reader, prepared.counts);
    return corporationsWithoutFactionName(appDb);
  }).immediate();
  return {
    unnamed,
    rowsWritten: prepared.tables.reduce((sum, changes) => sum + changes.upserts.length, 0),
    rowsDeleted: prepared.tables.reduce((sum, changes) => sum + changes.deletes.length, 0),
    applyMs: Math.round(performance.now() - started)
  };
}

function recordSourceImport(appDb: Db, reader: SdeArchiveReader, counts: SdeImportCounts): void {
  recordSourceImportDb(
    appDb,
    "ccp-jsonl-sde",
    reader.archiveUrl,
    nowIso(),
    JSON.stringify({ ...reader.metadata.raw, importerVersion: sdeImporterVersion, counts }),
    reader.metadata.buildNumber,
    reader.metadata.releaseDate,
    { updateBuildInfo: true }
  );
}

export interface SdeImportRunOptions extends OpenSdeArchiveOptions {
  /**
   * Where the archive is read, parsed and compared with the stored tables. Default: on the calling
   * thread, against appDb (prepareSdeImport). The scheduler passes sdeImportWorkerPreparer
   * (sde-import-worker.ts) so the HTTP thread runs only the write transaction.
   */
  prepare?: SdeImportPreparer;
}

export interface ImportSdeOptions extends SdeImportRunOptions {
  /**
   * Refuse, before anything is written, an archive whose build number is lower than this or
   * missing. The re-import paths set it to the build recorded in source_imports.
   */
  minimumBuild?: number;
}

function assertBuildNotOlder(reader: SdeArchiveReader, minimumBuild: number): void {
  const build = reader.metadata.buildNumber;
  if (build === null) {
    throw new Error(
      `SDE archive ${reader.archivePath} has no build number; refusing to replace the imported build ${minimumBuild} with it`
    );
  }
  if (build < minimumBuild) {
    throw new Error(
      `SDE archive ${reader.archivePath} is build ${build}, older than the imported build ${minimumBuild}; ` +
        "refusing to move to an older SDE"
    );
  }
}

/**
 * Imports an SDE archive. Every JSONL member is read and parsed, and every row compared with the
 * stored tables, before anything is written (a corrupt member or a blueprints.jsonl format change
 * throws with the database untouched). Then one transaction writes the rows that differ and the
 * source_imports row, so readers see either the previous SDE or the new one, never a mix.
 */
export async function importSde(appDb: Db, options: ImportSdeOptions = {}): Promise<SdeImportSummary> {
  const reader = await openSdeArchive(options);
  if (options.minimumBuild !== undefined) assertBuildNotOlder(reader, options.minimumBuild);

  const prepare = options.prepare ?? ((archive: SdeArchiveReader) => prepareSdeImport(archive, appDb));
  let prepared = await prepare(reader);
  let applied: AppliedSdeImport;
  try {
    applied = applySdeImport(appDb, prepared, reader);
  } catch (error) {
    if (!(error instanceof SdeImportOutdatedError)) throw error;
    // Once: a second import recorded during the second prepare fails this one.
    console.warn(JSON.stringify({ component: "sde-import", event: "sde_import_reprepared", message: error.message }));
    prepared = await prepare(reader);
    applied = applySdeImport(appDb, prepared, reader);
  }
  const { counts } = prepared;
  const { unnamed } = applied;
  console.log(
    JSON.stringify({
      component: "sde-import",
      event: "sde_imported",
      build: reader.metadata.buildNumber,
      prepared_on: prepared.worker === undefined ? "calling_thread" : "worker",
      parse_ms: prepared.parseMs,
      compare_ms: prepared.compareMs,
      rows_compared: prepared.rowsCompared,
      rows_written: applied.rowsWritten,
      rows_deleted: applied.rowsDeleted,
      apply_ms: applied.applyMs,
      named_planets: prepared.uniqueNameRows.planets,
      named_moons: prepared.uniqueNameRows.moons,
      ...(prepared.worker === undefined
        ? {}
        : { worker_start_ms: prepared.worker.startMs, worker_heap_peak_mb: prepared.worker.heapPeakMb })
    })
  );

  // Logged once per import, after the commit, like the warnings below, from the counts the prepare
  // step returned (on a worker, too). Not a /api/health issue, like the other station name
  // warnings: the import succeeded and the names are the ones the SDE allows. The stations on the
  // planets and moons a missing file would have named got the built names.
  const filesMissing = mapFilesMissing(prepared);
  if (filesMissing.length > 0) {
    console.warn(
      JSON.stringify({
        component: "sde-import",
        event: "celestial_map_files_missing",
        files: filesMissing,
        message:
          `${filesMissing.join(" and ")} ${filesMissing.length === 1 ? "is" : "are"} not in the SDE archive ` +
          "(build 3772124 has both, with 44 named planets and 138 named moons); the import went on without " +
          `${filesMissing.length === 1 ? "it" : "them"}, and stations on the planets and moons named there ` +
          "got the names built from the system and the planet and moon numbers"
      })
    );
  }

  // The stations on those planets and moons got the names built from the system and the planet and
  // moon numbers.
  const filesWithoutUniqueNames = mapFilesWithoutUniqueNames(prepared);
  if (filesWithoutUniqueNames.length > 0) {
    console.warn(
      JSON.stringify({
        component: "sde-import",
        event: "celestial_unique_names_missing",
        files: filesWithoutUniqueNames,
        message:
          `${filesWithoutUniqueNames.join(" and ")} ${filesWithoutUniqueNames.length === 1 ? "has" : "have"} no row with a uniqueName ` +
          "(build 3772124 has 44 in mapPlanets.jsonl and 138 in mapMoons.jsonl); stations on those planets and moons " +
          "got the names built from the system and the planet and moon numbers"
      })
    );
  }

  // Logged once per import, after the commit. Not a /api/health issue: the data is CCP's, the
  // operator cannot fix it, and those corporations keep working (see corporationsWithoutFactionName).
  if (unnamed.length > 0) {
    console.warn(
      JSON.stringify({
        component: "sde-import",
        event: "corporations_without_faction_name",
        count: unnamed.length,
        corporations: unnamed,
        message:
          `${unnamed.length} listed ${unnamed.length === 1 ? "corporation has" : "corporations have"} no faction or a faction ` +
          "missing from factions.jsonl; they stay in the corporation list but are in no faction's list"
      })
    );
  }

  // SDE writes types/blueprints/corporations — all snapshot-mirrored. importSde does
  // not go through runFetcher, so invalidate the snapshot here for the CLI import-sde
  // path (warmup runs this before its first snapshot build, so it is harmless there).
  bumpSnapshotDataVersion(appDb);

  return { ...counts, source: reader.archiveUrl };
}

export function readImportedSdeBuild(appDb: Db): number | null {
  return readSdeImportRecord(appDb)?.buildNumber ?? null;
}

export interface SdeImporterUpgrade {
  /** null when the previous import predates the importer-version marker. */
  previousImporterVersion: number | null;
  importerVersion: number;
  summary: SdeImportSummary;
}

/**
 * Re-imports the SDE build recorded in source_imports after an importer change. The archive
 * is chosen by build number, eve-online-static-data-<build>-jsonl.zip in the cache dir, never
 * by mtime. When the cache does not hold it, warns and downloads the latest archive instead.
 * Either way an archive older than the recorded build is refused before anything is written.
 */
async function reimportRecordedBuild(
  appDb: Db,
  record: SdeImportRecord,
  options: SdeImportRunOptions
): Promise<{ summary: SdeImportSummary; downloaded: boolean }> {
  const recordedBuild = record.buildNumber;
  const minimumBuild = recordedBuild ?? undefined;
  const archivePath = recordedBuild === null ? null : cachedArchivePath(options, recordedBuild);
  if (archivePath !== null && fs.existsSync(archivePath)) {
    return { summary: await importSde(appDb, { ...options, archivePath, minimumBuild }), downloaded: false };
  }
  console.warn(
    JSON.stringify({
      component: "sde-import",
      event: "recorded_archive_missing",
      build: recordedBuild,
      expected_path: archivePath,
      message:
        `no cached archive for the recorded SDE build ${recordedBuild ?? "(none recorded)"}` +
        `${archivePath === null ? "" : ` at ${archivePath}`}; downloading the latest archive to re-import instead`
    })
  );
  return {
    summary: await importSde(appDb, { ...options, forceDownload: true, minimumBuild }),
    downloaded: options.archivePath === undefined
  };
}

/**
 * Startup hook, run by index.ts before the scheduler and the HTTP server start. When the
 * recorded SDE import was written by an older importer (see sdeImporterVersion), re-import
 * once (reimportRecordedBuild: the cached archive of the recorded build, else a download of
 * the latest) and mark the compute generation dirty so the debounced recompute rebuilds calc
 * from the corrected tables. Recipes come only from the SDE blueprint tables, so running this
 * before anything serves or recomputes is what keeps manufacture rows from disappearing after
 * a deploy. A database with no SDE import is left to the startup warmup. Errors propagate.
 */
export async function reimportSdeIfImporterChanged(
  appDb: Db,
  options: SdeImportRunOptions = {}
): Promise<SdeImporterUpgrade | null> {
  const record = readSdeImportRecord(appDb);
  if (record === null || record.importerVersion === sdeImporterVersion) return null;
  const { summary } = await reimportRecordedBuild(appDb, record, options);
  markComputeDirty(appDb, "sde-importer-upgrade");
  return { previousImporterVersion: record.importerVersion, importerVersion: sdeImporterVersion, summary };
}

export interface SdeRefreshResult {
  imported: boolean;
  build: number | null;
  previousBuild: number | null;
  latestBuild: number | null;
  /** This refresh downloaded an archive (false: nothing to import, or the cached archive of the build was imported). */
  downloaded: boolean;
  pruned: string[];
  summary?: SdeImportSummary;
}

/**
 * A failed SDE refresh, with the stage it stopped at (lib/sde-refresh-status.ts SdeRefreshStage)
 * and CCP's latest build as its HEAD read it. The message is the underlying error's.
 */
export class SdeRefreshError extends Error {
  constructor(
    readonly stage: SdeRefreshStage,
    readonly latestBuild: number | null,
    cause: unknown
  ) {
    super(errorMessage(cause), { cause });
    this.name = "SdeRefreshError";
  }
}

/** A failure that is not a transfer from CCP happened with the archive in hand, or locally. */
function failureStage(error: unknown): SdeRefreshStage {
  return error instanceof SdeArchiveTransferError ? "download" : "import";
}

// Daily refresh: import the SDE only when CCP has published a newer build. A cheap HEAD on
// the `latest` URL reveals the remote build number (via its redirect) without pulling the
// ~100MB archive; when it matches the build we last imported we skip entirely, unless that
// import was written by an older importer, in which case that build is re-imported
// (reimportRecordedBuild). On a new build, or when the remote build can't be determined and
// we can't safely skip, we import that build and prune superseded archives: from the cache when
// an earlier attempt already downloaded it intact (a retry after a failed import downloads
// nothing), else from a fresh download.
// Neither path moves to a lower build than the one imported: a lower number from the HEAD fails
// the run before the download, and importSde refuses a downloaded archive older than the
// imported build (or without a build number) before writing anything.
// Every failure is thrown as an SdeRefreshError naming its stage: "check" for that lower
// number, "download" when the archive could not be fetched, "import" for everything else.
export async function refreshSde(appDb: Db, options: SdeImportRunOptions = {}): Promise<SdeRefreshResult> {
  let latestBuild: number | null = null;
  try {
    const record = readSdeImportRecord(appDb);
    const previousBuild = record?.buildNumber ?? null;
    latestBuild = await latestRemoteBuildNumber(options);
    if (record !== null && latestBuild !== null && record.buildNumber === latestBuild) {
      if (record.importerVersion === sdeImporterVersion) {
        return { imported: false, build: previousBuild, previousBuild, latestBuild, downloaded: false, pruned: [] };
      }
      const { summary, downloaded } = await reimportRecordedBuild(appDb, record, options);
      return { imported: true, build: readImportedSdeBuild(appDb), previousBuild, latestBuild, downloaded, pruned: [], summary };
    }
    if (previousBuild !== null && latestBuild !== null && latestBuild < previousBuild) {
      throw new SdeRefreshError(
        "check",
        latestBuild,
        new Error(
          `CCP's latest SDE is build ${latestBuild}, older than the imported build ${previousBuild}; ` +
            "refusing to move to an older SDE"
        )
      );
    }
    const minimumBuild = previousBuild ?? undefined;
    const cached = options.archivePath === undefined && latestBuild !== null ? await intactCachedArchive(options, latestBuild) : null;
    const summary = await importSde(
      appDb,
      cached === null ? { ...options, forceDownload: true, minimumBuild } : { ...options, archivePath: cached, minimumBuild }
    );
    const pruned = pruneCachedArchives(options);
    const downloaded = cached === null && options.archivePath === undefined;
    return { imported: true, build: readImportedSdeBuild(appDb), previousBuild, latestBuild, downloaded, pruned, summary };
  } catch (error) {
    if (error instanceof SdeRefreshError) throw error;
    throw new SdeRefreshError(failureStage(error), latestBuild, error);
  }
}

/**
 * Run one SDE refresh and record it in kv sde_refresh_status (lib/sde-refresh-status.ts), which
 * /api/health reports (sde_refresh_failed) and the hourly catch-up reads. The scheduled job, its
 * catch-up and `npm run refresh-sde` all run the refresh through here, so a manual run that
 * succeeds clears the issue at once. A failure is recorded with its stage and rethrown; an error
 * that is not an SdeRefreshError (only an injected `refresh` throws one) is recorded as stage
 * "import", the stage the catch-up does not repeat hourly. If recording a failure fails too, that
 * is logged and the refresh's own error is rethrown.
 */
export async function runRecordedSdeRefresh(
  appDb: Db,
  refresh: (db: Db) => Promise<SdeRefreshResult> = refreshSde
): Promise<SdeRefreshResult> {
  const startedMs = Date.now();
  const attemptAt = new Date(startedMs).toISOString();
  let result: SdeRefreshResult;
  try {
    result = await refresh(appDb);
  } catch (error) {
    try {
      const finishedMs = Date.now();
      writeSdeRefreshStatus(appDb, {
        last_attempt_at: attemptAt,
        finished_at: new Date(finishedMs).toISOString(),
        outcome: "failed",
        last_success_at: readSdeRefreshStatus(appDb)?.last_success_at ?? null,
        last_error_at: new Date(finishedMs).toISOString(),
        last_error: errorMessage(error).slice(0, 1000),
        error_stage: error instanceof SdeRefreshError ? error.stage : "import",
        latest_build: error instanceof SdeRefreshError ? error.latestBuild : null,
        imported_build: readImportedSdeBuild(appDb),
        duration_ms: finishedMs - startedMs
      });
    } catch (recordError) {
      console.error(
        JSON.stringify({
          component: "sde-refresh",
          event: "status_record_failed",
          refresh_error: errorMessage(error),
          error: errorMessage(recordError)
        })
      );
    }
    throw error;
  }
  const finishedMs = Date.now();
  writeSdeRefreshStatus(appDb, {
    last_attempt_at: attemptAt,
    finished_at: new Date(finishedMs).toISOString(),
    outcome: result.imported ? "imported" : "current",
    last_success_at: new Date(finishedMs).toISOString(),
    last_error_at: null,
    last_error: null,
    error_stage: null,
    latest_build: result.latestBuild,
    imported_build: result.build,
    duration_ms: finishedMs - startedMs
  });
  return result;
}
