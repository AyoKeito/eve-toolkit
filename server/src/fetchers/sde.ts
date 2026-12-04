import fs from "node:fs";
import type { Db } from "../db.js";
import {
  hasEarnableLpSource,
  hasLevel4Or5SecurityBasicAgent,
  hasLevel5BasicAgent
} from "../reference/level5-agent-corps.js";
import { nowIso, recordSourceImport as recordSourceImportDb, syncAgentDerivedCorpFlags } from "../db.js";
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

interface SdeImportSummary {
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
  // Required like every member here: a missing file throws "SDE archive member not found".
  const factionRows = await readRows(reader, "factions.jsonl");
  const blueprintRows = await readRows(reader, "blueprints.jsonl");
  const regionRows = await readRows(reader, "mapRegions.jsonl");
  const constellationRows = await readRows(reader, "mapConstellations.jsonl");
  const agentTypeRows = await readRows(reader, "agentTypes.jsonl");
  const corpDivisionRows = await readRows(reader, "npcCorporationDivisions.jsonl");
  const npcCharacterRows = await readRows(reader, "npcCharacters.jsonl");
  const agentsInSpaceRows = await readRows(reader, "agentsInSpace.jsonl");
  const stationOperationRows = await readRows(reader, "stationOperations.jsonl");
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
    stationOperationRows
  };
}

// The official JSONL SDE ships npcStations.jsonl WITHOUT station names; the in-game name is
// constructed as "<System> <Planet roman> [- Moon <n>] - <Owner corp> <Operation>"
// (e.g. "Aeschee X - Moon 20 - Sisters of EVE Academy"). These helpers rebuild it from
// celestialIndex/orbitIndex/ownerID/operationID so the UI never shows raw station ids.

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
  operationNames: Map<number, string>
): string {
  const celestialIndex = integerValue(row, ["celestialIndex", "celestial_index"]);
  const orbitIndex = integerValue(row, ["orbitIndex", "orbit_index"]);
  const operationId = integerValue(row, ["operationID", "operation_id"]);
  const corpName = ownerCorpId === null ? undefined : corpNames.get(ownerCorpId);
  const operationName = operationId === null ? undefined : operationNames.get(operationId);
  if (!corpName && !operationName) return `Station ${stationId} (${systemName})`;

  let place = systemName;
  if (celestialIndex !== null && celestialIndex > 0) place += ` ${romanNumeral(celestialIndex)}`;
  if (orbitIndex !== null && orbitIndex > 0) place += ` - Moon ${orbitIndex}`;
  return `${place} - ${[corpName, operationName].filter(Boolean).join(" ")}`;
}

// -- Synchronous write functions (called inside the single outer transaction) --

function writeTypes(
  appDb: Db,
  categoryRows: Array<Record<string, unknown>>,
  groupRows: Array<Record<string, unknown>>,
  typeRows: Array<Record<string, unknown>>
): number {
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

  const insert = appDb.prepare(`
    INSERT INTO types(type_id, name, group_id, group_name, category_id, category_name, volume, packaged_volume)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(type_id) DO UPDATE SET
      name=excluded.name,
      group_id=excluded.group_id,
      group_name=excluded.group_name,
      category_id=excluded.category_id,
      category_name=excluded.category_name,
      volume=excluded.volume,
      packaged_volume=excluded.packaged_volume
  `);

  let count = 0;
  for (const row of typeRows) {
    const typeId = integerValue(row, ["typeID", "type_id", "_key"]);
    if (typeId === null) continue;
    const groupId = integerValue(row, ["groupID", "group_id"]);
    const group = groupId === null ? null : groups.get(groupId);
    const volume = numberValue(row, ["volume"]);
    insert.run(
      typeId,
      rowName(row, ["name", "typeName", "type_name"], `Type ${typeId}`),
      groupId,
      group?.name ?? null,
      group?.categoryId ?? null,
      group?.categoryName ?? null,
      volume,
      numberValue(row, ["packagedVolume", "packaged_volume"]) ?? volume
    );
    count += 1;
  }
  return count;
}

function writeSystems(
  appDb: Db,
  systemRows: Array<Record<string, unknown>>
): Map<number, SystemInfo> {
  const systems = new Map<number, SystemInfo>();
  const insert = appDb.prepare(`
    INSERT INTO systems(system_id, name, security_status, risk_tier, region_id, constellation_id)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(system_id) DO UPDATE SET
      name=excluded.name,
      security_status=excluded.security_status,
      risk_tier=excluded.risk_tier,
      region_id=excluded.region_id,
      constellation_id=excluded.constellation_id
  `);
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
    insert.run(
      systemId,
      info.name,
      security,
      riskTier,
      integerValue(row, ["regionID", "region_id"]),
      integerValue(row, ["constellationID", "constellation_id"])
    );
  }
  return systems;
}

interface IdNameTable {
  table: string;
  idColumn: string;
  idKeys: string[];
  nameKeys: string[];
  fallbackPrefix: string;
}

// Shared id+name upsert for the structurally identical region/constellation/agent-type
// tables: one integer id column + a name column, "keep the latest name" on conflict. The
// `idColumn` is interpolated into both the insert column list and the ON CONFLICT target;
// it comes from this module's static table config (never user input). `writeCorpDivisions`
// stays separate because it carries extra display/internal name columns.
function writeIdNameRows(appDb: Db, config: IdNameTable, rows: Array<Record<string, unknown>>): number {
  const insert = appDb.prepare(`
    INSERT INTO ${config.table}(${config.idColumn}, name)
    VALUES (?, ?)
    ON CONFLICT(${config.idColumn}) DO UPDATE SET name=excluded.name
  `);
  let count = 0;
  for (const row of rows) {
    const id = integerValue(row, config.idKeys);
    if (id === null) continue;
    insert.run(id, rowName(row, config.nameKeys, `${config.fallbackPrefix} ${id}`));
    count += 1;
  }
  return count;
}

function writeCorpDivisions(appDb: Db, corpDivisionRows: Array<Record<string, unknown>>): number {
  const insert = appDb.prepare(`
    INSERT INTO npc_corp_divisions(division_id, name, display_name, internal_name)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(division_id) DO UPDATE SET
      name=excluded.name,
      display_name=excluded.display_name,
      internal_name=excluded.internal_name
  `);
  let count = 0;
  for (const row of corpDivisionRows) {
    const divisionId = integerValue(row, ["divisionID", "division_id", "_key"]);
    if (divisionId === null) continue;
    insert.run(
      divisionId,
      rowName(row, ["name"], `Division ${divisionId}`),
      stringValue(row, ["displayName", "display_name"]),
      stringValue(row, ["internalName", "internal_name"])
    );
    count += 1;
  }
  return count;
}

function writeAgents(
  appDb: Db,
  npcCharacterRows: Array<Record<string, unknown>>,
  agentsInSpaceRows: Array<Record<string, unknown>>,
  stations: Map<number, StationInfo>
): number {
  const inSpaceAgentIds = new Set<number>();
  for (const row of agentsInSpaceRows) {
    const agentId = integerValue(row, ["agentID", "agent_id", "_key"]);
    if (agentId !== null) inSpaceAgentIds.add(agentId);
  }

  const insert = appDb.prepare(`
    INSERT INTO npc_agents(
      agent_id, name, corp_id, station_id, system_id,
      level, division_id, agent_type_id, is_locator, in_space
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET
      name=excluded.name,
      corp_id=excluded.corp_id,
      station_id=excluded.station_id,
      system_id=excluded.system_id,
      level=excluded.level,
      division_id=excluded.division_id,
      agent_type_id=excluded.agent_type_id,
      is_locator=excluded.is_locator,
      in_space=excluded.in_space
  `);

  let count = 0;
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

    insert.run(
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
    );
    count += 1;
  }
  if (skipped > 0) {
    console.warn(JSON.stringify({ component: "sde-import", event: "agents_skipped", count: skipped }));
  }
  return count;
}

function writeStations(
  appDb: Db,
  stationRows: Array<Record<string, unknown>>,
  systems: Map<number, SystemInfo>,
  corpNames: Map<number, string>,
  operationNames: Map<number, string>
): Map<number, StationInfo> {
  const stations = new Map<number, StationInfo>();
  const insert = appDb.prepare(`
    INSERT INTO stations(station_id, name, system_id, owner_corp_id, operation_id, type_id)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(station_id) DO UPDATE SET
      name=excluded.name,
      system_id=excluded.system_id,
      owner_corp_id=excluded.owner_corp_id,
      operation_id=excluded.operation_id,
      type_id=excluded.type_id
  `);
  for (const row of stationRows) {
    const stationId = integerValue(row, ["stationID", "station_id", "_key"]);
    const systemId = integerValue(row, ["solarSystemID", "solar_system_id", "systemID", "system_id"]);
    if (stationId === null || systemId === null) continue;
    const systemName = systems.get(systemId)?.name ?? `System ${systemId}`;
    const ownerCorpId = integerValue(row, ["corporationID", "corporation_id", "ownerCorpID", "owner_corp_id", "ownerID"]);
    // Prefer an explicit name if CCP ever re-adds one; otherwise rebuild the in-game name.
    const name = rowName(
      row,
      ["name", "stationName", "station_name"],
      constructStationName(row, stationId, systemName, ownerCorpId, corpNames, operationNames)
    );
    stations.set(stationId, { name, systemId, ownerCorpId });
    insert.run(
      stationId,
      name,
      systemId,
      ownerCorpId,
      integerValue(row, ["operationID", "operation_id"]),
      integerValue(row, ["stationTypeID", "station_type_id", "typeID", "type_id"])
    );
  }
  return stations;
}

function writeCorporations(
  appDb: Db,
  corporationRows: Array<Record<string, unknown>>,
  systems: Map<number, SystemInfo>,
  stations: Map<number, StationInfo>
): number {
  const insert = appDb.prepare(`
    INSERT INTO corporations(
      corp_id, name, faction_id, hq_station_id, hq_station_name,
      hq_system_id, hq_system_name, hq_security_status, risk_tier, access_risk_tier,
      lp_source_tier, has_lp_store, has_earnable_lp_source, has_level5_agent, has_l4_l5_security_agent
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(corp_id) DO UPDATE SET
      name=excluded.name,
      faction_id=excluded.faction_id,
      hq_station_id=excluded.hq_station_id,
      hq_station_name=excluded.hq_station_name,
      hq_system_id=excluded.hq_system_id,
      hq_system_name=excluded.hq_system_name,
      hq_security_status=excluded.hq_security_status,
      risk_tier=excluded.risk_tier,
      access_risk_tier=excluded.access_risk_tier,
      lp_source_tier=excluded.lp_source_tier,
      has_lp_store=excluded.has_lp_store,
      has_earnable_lp_source=excluded.has_earnable_lp_source,
      has_level5_agent=excluded.has_level5_agent,
      has_l4_l5_security_agent=excluded.has_l4_l5_security_agent
  `);
  let count = 0;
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
    insert.run(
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
    );
    count += 1;
  }
  return count;
}

function writeFactionNames(appDb: Db, factions: FactionNameRow[]): number {
  // Upsert, like the other id-name tables: a faction CCP drops keeps its last name, and no
  // listed corporation can point at it anyway (canonicalCorps lists factions through them).
  const insert = appDb.prepare(`
    INSERT INTO factions(faction_id, name)
    VALUES (?, ?)
    ON CONFLICT(faction_id) DO UPDATE SET name=excluded.name
  `);
  for (const faction of factions) insert.run(faction.factionId, faction.name);
  return factions.length;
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

function writeBlueprints(appDb: Db, recipes: BlueprintRecipeRow[]): number {
  // Only an empty blueprints.jsonl gets here with no recipes (parseBlueprintRecipes throws
  // for a non-empty file that yields none): keep the existing tables instead of wiping them.
  if (recipes.length === 0) return 0;
  // Plain INSERTs: parseBlueprintRecipes already refused duplicate blueprint ids and repeated
  // types, so a primary-key conflict here would be a bug and must abort the import too.
  const insertProduct = appDb.prepare(
    "INSERT INTO blueprint_products(blueprint_type_id, product_type_id, quantity) VALUES (?, ?, ?)"
  );
  const insertMaterial = appDb.prepare(
    "INSERT INTO blueprint_materials(blueprint_type_id, material_type_id, quantity) VALUES (?, ?, ?)"
  );
  appDb.prepare("DELETE FROM blueprint_products").run();
  appDb.prepare("DELETE FROM blueprint_materials").run();
  for (const recipe of recipes) {
    for (const product of recipe.products) insertProduct.run(recipe.blueprintTypeId, product.typeId, product.quantity);
    for (const material of recipe.materials) insertMaterial.run(recipe.blueprintTypeId, material.typeId, material.quantity);
  }
  // bp_manufacture is the frozen pre-JSONL (Fuzzwork-era) recipe table that the calculator
  // used to fall back to. Nothing reads it any more. Dropping it in the transaction that
  // fills its replacement means a failed import rolls back with the table still present, so
  // a rollback to the previous app version keeps its fallback.
  appDb.exec("DROP TABLE IF EXISTS bp_manufacture");
  return recipes.length;
}

function recordSourceImport(appDb: Db, reader: SdeArchiveReader, counts: Omit<SdeImportSummary, "source">): void {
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

export interface ImportSdeOptions extends OpenSdeArchiveOptions {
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

export async function importSde(appDb: Db, options: ImportSdeOptions = {}): Promise<SdeImportSummary> {
  const reader = await openSdeArchive(options);
  if (options.minimumBuild !== undefined) assertBuildNotOlder(reader, options.minimumBuild);

  // Read all JSONL files before touching the database.
  // This ensures that a streaming failure (e.g. corrupt archive member) leaves
  // the database untouched, and that all writes commit or roll back atomically.
  const rowSets = await readAllRows(reader);
  // Same for blueprint parsing: a blueprints.jsonl format change throws here, before the
  // transaction that deletes and rewrites the blueprint tables.
  const blueprintRecipes = parseBlueprintRecipes(rowSets.blueprintRows);
  const factionNames = parseFactionNames(rowSets.factionRows);

  // All DB writes in one synchronous transaction — no partial SDE state possible.
  const tx = appDb.transaction(() => {
    const types = writeTypes(appDb, rowSets.categoryRows, rowSets.groupRows, rowSets.typeRows);
    const regions = writeIdNameRows(
      appDb,
      {
        table: "regions",
        idColumn: "region_id",
        idKeys: ["regionID", "region_id", "_key"],
        nameKeys: ["name", "regionName", "region_name"],
        fallbackPrefix: "Region"
      },
      rowSets.regionRows
    );
    const constellations = writeIdNameRows(
      appDb,
      {
        table: "constellations",
        idColumn: "constellation_id",
        idKeys: ["constellationID", "constellation_id", "_key"],
        nameKeys: ["name", "constellationName", "constellation_name"],
        fallbackPrefix: "Constellation"
      },
      rowSets.constellationRows
    );
    const systems = writeSystems(appDb, rowSets.systemRows);
    const corpNames = buildNameMap(rowSets.corporationRows, ["corporationID", "corporation_id", "_key"], ["name", "corporationName", "corporation_name"]);
    const operationNames = buildNameMap(rowSets.stationOperationRows, ["operationID", "operation_id", "_key"], ["operationName", "operation_name", "name"]);
    const stations = writeStations(appDb, rowSets.stationRows, systems, corpNames, operationNames);
    const corporations = writeCorporations(appDb, rowSets.corporationRows, systems, stations);
    const factions = writeFactionNames(appDb, factionNames);
    const blueprints = writeBlueprints(appDb, blueprintRecipes);
    const agentTypes = writeIdNameRows(
      appDb,
      {
        table: "npc_agent_types",
        idColumn: "agent_type_id",
        idKeys: ["agentTypeID", "agent_type_id", "_key"],
        nameKeys: ["name"],
        fallbackPrefix: "AgentType"
      },
      rowSets.agentTypeRows
    );
    const corpDivisions = writeCorpDivisions(appDb, rowSets.corpDivisionRows);
    const agents = writeAgents(appDb, rowSets.npcCharacterRows, rowSets.agentsInSpaceRows, stations);
    // Corp agent flags come from the freshly imported agent rows (falls back to the static
    // reference lists only when no agents were imported at all).
    syncAgentDerivedCorpFlags(appDb);
    const counts = {
      types,
      systems: systems.size,
      stations: stations.size,
      corporations,
      factions,
      blueprints,
      regions,
      constellations,
      agentTypes,
      corpDivisions,
      agents
    };
    recordSourceImport(appDb, reader, counts);
    return { counts, unnamed: corporationsWithoutFactionName(appDb) };
  });
  const { counts, unnamed } = tx();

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
  options: OpenSdeArchiveOptions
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
  options: OpenSdeArchiveOptions = {}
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
export async function refreshSde(appDb: Db, options: OpenSdeArchiveOptions = {}): Promise<SdeRefreshResult> {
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
