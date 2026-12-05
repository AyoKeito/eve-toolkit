import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import zlib from "node:zlib";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { getBlueprintRecipe } from "../src/calc/manufacture.js";
import { recomputeAndPersist } from "../src/calc/ratio.js";
import {
  applySdeImport,
  diffSdeTable,
  importSde,
  prepareSdeImport,
  reimportSdeIfImporterChanged,
  SdeImportOutdatedError,
  type SdeImportPreparer
} from "../src/fetchers/sde.js";
import { openSdeArchive, SdeArchiveReader } from "../src/fetchers/sde-archive.js";
import type { ScheduledTask as CronTask, TaskContext } from "node-cron";
import { sdeImportWorkerPreparer } from "../src/fetchers/sde-import-worker.js";
import { fetcherSchedule } from "../src/jobs/schedule.js";
import { jobLockDir, schedulerSdeJobs, startScheduler, type CronScheduleFn } from "../src/jobs/scheduler.js";
import { tryAcquireRefreshLock, type RefreshLockHandle } from "../src/lib/refresh-lock.js";
import { readComputeDirty, readKvString } from "../src/lib/compute-generation.js";
import { readSdeImportRecord, sdeImporterVersion } from "../src/lib/sde-import-record.js";
import { readSdeRefreshStatus } from "../src/lib/sde-refresh-status.js";
import { captureConsole } from "./test-output.js";

interface ZipEntry {
  name: string;
  rows: unknown[];
  /**
   * Write the entry deflated (method 8) instead of stored, passing the deflated bytes through this
   * function first: an identity gives a readable entry, a cut one a corrupt entry. The sizes and
   * the CRC in the headers stay those of the rows.
   */
  deflated?: (bytes: Buffer) => Buffer;
}

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function u16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value, 0);
  return buffer;
}

function u32(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value, 0);
  return buffer;
}

function zipBuffer(entries: ZipEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const name = Buffer.from(entry.name);
    const content = Buffer.from(`${entry.rows.map((row) => JSON.stringify(row)).join("\n")}\n`);
    const crc = crc32(content);
    const method = entry.deflated === undefined ? 0 : 8;
    const data = entry.deflated === undefined ? content : entry.deflated(zlib.deflateRawSync(content));
    const localHeader = Buffer.concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(method),
      u16(0),
      u16(0),
      u32(crc),
      u32(data.length),
      u32(content.length),
      u16(name.length),
      u16(0),
      name
    ]);
    localParts.push(localHeader, data);
    centralParts.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0),
        u16(method),
        u16(0),
        u16(0),
        u32(crc),
        u32(data.length),
        u32(content.length),
        u16(name.length),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(0),
        u32(offset),
        name
      ])
    );
    offset += localHeader.length + data.length;
  }

  const central = Buffer.concat(centralParts);
  return Buffer.concat([
    ...localParts,
    central,
    Buffer.concat([
      u32(0x06054b50),
      u16(0),
      u16(0),
      u16(entries.length),
      u16(entries.length),
      u32(central.length),
      u32(offset),
      u16(0)
    ])
  ]);
}

// Rows copied from CCP's JSONL SDE, build 3772124 (eve-online-static-data-3772124-jsonl.zip).
// Trimmed of fields the importer never reads (descriptions, coordinates, id lists) and with
// localized names cut to "de"/"en"; every key the importer reads keeps its real name and
// nesting. Rows marked "variant" are a real row with one value changed to reach a branch
// the current SDE has no example of.
// LP-store blueprint whose legacy bp_manufacture recipe was stale (1000 + 1 instead of 150 + 3).
const needlejackBlueprintRow = {"_key": 53988, "activities": {"manufacturing": {"materials": [{"quantity": 3, "typeID": 53977}, {"quantity": 150, "typeID": 30305}], "products": [{"quantity": 1, "typeID": 53985}], "skills": [{"level": 4, "typeID": 3380}], "time": 900}}, "maxProductionLimit": 20};

const realBlueprintRows = [
  // Plain recipe.
  {"_key": 681, "activities": {"copying": {"time": 480}, "manufacturing": {"materials": [{"quantity": 86, "typeID": 38}], "products": [{"quantity": 1, "typeID": 165}], "time": 600}, "research_material": {"time": 210}, "research_time": {"time": 210}}, "maxProductionLimit": 300},
  // 100 units per run, plus an invention activity whose products must not leak into the recipe.
  {"_key": 803, "activities": {"copying": {"time": 720}, "invention": {"materials": [{"quantity": 1, "typeID": 20418}, {"quantity": 1, "typeID": 20420}], "products": [{"probability": 0.34, "quantity": 10, "typeID": 24536}, {"probability": 0.34, "quantity": 10, "typeID": 24540}], "skills": [{"level": 1, "typeID": 11453}, {"level": 1, "typeID": 11449}, {"level": 1, "typeID": 21790}], "time": 68100}, "manufacturing": {"materials": [{"quantity": 3084, "typeID": 34}, {"quantity": 472, "typeID": 35}, {"quantity": 68, "typeID": 36}, {"quantity": 4, "typeID": 39}], "products": [{"quantity": 100, "typeID": 202}], "skills": [{"level": 1, "typeID": 3380}], "time": 900}, "research_material": {"time": 315}, "research_time": {"time": 315}}, "maxProductionLimit": 200},
  needlejackBlueprintRow,
  // Corax Navy Issue Blueprint: an LP-store blueprint bp_manufacture never had.
  {"_key": 91860, "activities": {"copying": {"time": 9600}, "manufacturing": {"materials": [{"quantity": 5, "typeID": 57486}, {"quantity": 10, "typeID": 40}, {"quantity": 10, "typeID": 57478}, {"quantity": 20, "typeID": 39}, {"quantity": 30, "typeID": 38}, {"quantity": 1000, "typeID": 37}, {"quantity": 5000, "typeID": 36}, {"quantity": 15000, "typeID": 35}, {"quantity": 80000, "typeID": 34}], "products": [{"quantity": 1, "typeID": 91857}], "skills": [{"level": 1, "typeID": 3380}], "time": 9000}, "research_material": {"time": 4200}, "research_time": {"time": 4200}}, "maxProductionLimit": 20},
  // Skipped: reaction formula (no manufacturing activity).
  {"_key": 45732, "activities": {"reaction": {"materials": [{"quantity": 100, "typeID": 16657}, {"quantity": 100, "typeID": 16661}], "products": [{"quantity": 20, "typeID": 16672}], "skills": [{"level": 1, "typeID": 45746}], "time": 360}}, "maxProductionLimit": 1000000},
  // Skipped: manufacturing materials but no product.
  {"_key": 37011, "activities": {"copying": {"time": 57600}, "manufacturing": {"materials": [{"quantity": 45, "typeID": 2867}, {"quantity": 45, "typeID": 2868}, {"quantity": 45, "typeID": 2871}, {"quantity": 45, "typeID": 2875}, {"quantity": 45, "typeID": 2876}, {"quantity": 90, "typeID": 2869}, {"quantity": 90, "typeID": 2870}, {"quantity": 90, "typeID": 2872}, {"quantity": 3750, "typeID": 40}, {"quantity": 8750, "typeID": 39}, {"quantity": 18750, "typeID": 38}, {"quantity": 100000, "typeID": 37}, {"quantity": 875000, "typeID": 36}, {"quantity": 2500000, "typeID": 35}, {"quantity": 12500000, "typeID": 34}], "skills": [{"level": 1, "typeID": 22242}], "time": 72000}, "research_material": {"time": 25200}, "research_time": {"time": 25200}}, "maxProductionLimit": 2},
  // Skipped: a product but no materials (an NPC hull nobody can build).
  {"_key": 947, "activities": {"copying": {"time": 4800}, "manufacturing": {"products": [{"quantity": 1, "typeID": 600}], "skills": [{"level": 1, "typeID": 3380}], "time": 6000}, "research_material": {"time": 2100}, "research_time": {"time": 2100}}, "maxProductionLimit": 30}
];

// factions.jsonl rows of the fixture corporations' factions, without descriptions and logos.
// Nugoeihuvi and Caldari Navy are Caldari State, Sisters of EVE is Servant Sisters of EVE,
// Outer Ring Excavations and Frostline Laboratories are ORE; Doomheim has no faction.
const realFactionRows = [
  {"_key": 500001, "corporationID": 1000035, "iconID": 1439, "memberRaces": [1], "militiaCorporationID": 1000180, "name": {"de": "Caldari State", "en": "Caldari State"}, "sizeFactor": 5.0, "solarSystemID": 30000145, "uniqueName": true},
  {"_key": 500004, "corporationID": 1000120, "iconID": 1441, "memberRaces": [8], "militiaCorporationID": 1000181, "name": {"de": "Gallente Federation", "en": "Gallente Federation"}, "sizeFactor": 5.0, "solarSystemID": 30004993, "uniqueName": true},
  {"_key": 500014, "corporationID": 1000129, "iconID": 1720, "memberRaces": [8], "name": {"de": "ORE", "en": "ORE"}, "sizeFactor": 3.0, "solarSystemID": 30004504, "uniqueName": true},
  {"_key": 500016, "corporationID": 1000130, "iconID": 1004, "memberRaces": [1, 2, 4, 8], "name": {"de": "Servant Sisters of EVE", "en": "Servant Sisters of EVE"}, "sizeFactor": 3.0, "solarSystemID": 30001978, "uniqueName": true}
];

// The Amarr Empire row of build 3772124's factions.jsonl, cut the same way. The station-name
// fixtures add Amarr corporations (HZO Refinery, Royal Amarr Institute, Emperor Family, Kor-Azor
// Family), so they add their faction too, as every real build has it. Without it each import of
// those fixtures logged corporations_without_faction_name.
const amarrEmpireFactionRow = {"_key": 500003, "corporationID": 1000084, "iconID": 1442, "memberRaces": [4], "militiaCorporationID": 1000179, "name": {"de": "Amarr Empire", "en": "Amarr Empire"}, "sizeFactor": 5.0, "solarSystemID": 30002187, "uniqueName": true};

// A planet and a moon with a uniqueName, without coordinates, statistics, attributes and id lists,
// and with the localized names cut to "de"/"en". Every real build has such rows (44 planets and 138
// moons in build 3772124), so the fixture has one of each, and importing it logs no
// celestial_unique_names_missing warning. No fixture station orbits Uplingur IV or its Moon 1.
const uplingurPlanetRow = {"_key": 40002444, "celestialIndex": 4, "orbitID": 40002417, "solarSystemID": 30000037, "typeID": 12, "uniqueName": {"de": "Uplingur IV (Ndoria)", "en": "Uplingur IV (Ndoria)"}};
const uplingurMoonRow = {"_key": 40002445, "celestialIndex": 4, "orbitID": 40002444, "orbitIndex": 1, "solarSystemID": 30000037, "typeID": 14, "uniqueName": {"de": "Uplingur IV (Ndoria) - Moon 1", "en": "Uplingur IV (Ndoria) - Moon 1"}};

// A variant of Natakko Saijimo located at a planet orbit id: neither a station nor a solar system,
// so the import cannot place it, skips it and logs agents_skipped. No real build has such an
// agent: all 10,966 agents of build 3772124 are at a station. So the shared fixture leaves it out,
// and the one test that checks the skip adds it.
const unplaceableAgentRow = {"_key": 3990002, "agent": {"agentTypeID": 2, "divisionID": 22, "isLocator": false, "level": 1}, "ancestryID": 12, "bloodlineID": 1, "careerID": 17, "ceo": false, "corporationID": 1000035, "gender": true, "locationID": 40177539, "name": {"de": "Lost Agent", "en": "Lost Agent"}, "raceID": 1, "schoolID": 19, "specialityID": 18, "startDate": "2003-05-04 00:33:00", "uniqueName": true};

function realSdeEntries(blueprintRows: unknown[] = realBlueprintRows, factionRows: unknown[] = realFactionRows): ZipEntry[] {
  return [
    { name: "_sde.jsonl", rows: [{"_key": "sde", "buildNumber": 3772124, "releaseDate": "2026-12-02T11:06:48Z"}] },
    {
      name: "categories.jsonl",
      rows: [
        {"_key": 4, "iconID": 22, "name": {"de": "Material", "en": "Material"}, "published": true},
        {"_key": 5, "iconID": 33, "name": {"de": "Zubehör", "en": "Accessories"}, "published": true},
        {"_key": 9, "iconID": 21, "name": {"de": "Blueprint", "en": "Blueprint"}, "published": true},
        {"_key": 17, "iconID": 0, "name": {"de": "Bedarfsartikel", "en": "Commodity"}, "published": true}
      ]
    },
    {
      name: "groups.jsonl",
      rows: [
        {"_key": 18, "anchorable": false, "anchored": false, "categoryID": 4, "fittableNonSingleton": false, "iconID": 22, "name": {"de": "Mineralien", "en": "Mineral"}, "published": true, "useBasePrice": true},
        {"_key": 23, "anchorable": false, "anchored": false, "categoryID": 5, "fittableNonSingleton": false, "iconID": 34, "name": {"de": "Klon", "en": "Clone"}, "published": false, "useBasePrice": true},
        {"_key": 104, "anchorable": false, "anchored": false, "categoryID": 9, "fittableNonSingleton": false, "iconID": 34, "name": {"de": "Klon-Blueprint", "en": "Clone Blueprint"}, "published": true, "useBasePrice": true},
        {"_key": 4041, "anchorable": false, "anchored": false, "categoryID": 17, "fittableNonSingleton": false, "name": {"de": "Sprungfilamente", "en": "Jump Filaments"}, "published": true, "useBasePrice": false},
        {"_key": 4052, "anchorable": false, "anchored": false, "categoryID": 9, "fittableNonSingleton": false, "name": {"de": "Sprungfilament-Blaupause", "en": "Jump Filament Blueprint"}, "published": true, "useBasePrice": false}
      ]
    },
    {
      name: "types.jsonl",
      rows: [
        {"_key": 34, "basePrice": 2.0, "groupID": 18, "iconID": 22, "marketGroupID": 1857, "name": {"de": "Tritanium", "en": "Tritanium"}, "packagedVolume": 0.01, "portionSize": 1, "published": true, "volume": 0.01},
        {"_key": 165, "basePrice": 28000.0, "groupID": 23, "iconID": 34, "name": {"de": "Clone Grade Beta", "en": "Clone Grade Beta"}, "packagedVolume": 1.0, "portionSize": 1, "published": false, "volume": 1.0},
        {"_key": 681, "basePrice": 9999999.0, "groupID": 104, "iconID": 34, "name": {"de": "Clone Grade Beta Blueprint", "en": "Clone Grade Beta Blueprint"}, "packagedVolume": 0.01, "portionSize": 1, "published": false, "volume": 0.01},
        {"_key": 53985, "groupID": 4041, "iconID": 24324, "marketGroupID": 2706, "metaGroupID": 1, "metaLevel": 0, "name": {"de": "Noise-15 'Needlejack' Filament", "en": "Noise-15 'Needlejack' Filament"}, "packagedVolume": 0.1, "portionSize": 1, "published": true, "raceID": 1, "shipTreeGroupID": 4, "techLevel": 1, "volume": 0.1},
        {"_key": 53988, "groupID": 4052, "iconID": 24324, "metaGroupID": 1, "name": {"de": "Noise-15 'Needlejack' Filament Blueprint", "en": "Noise-15 'Needlejack' Filament Blueprint"}, "packagedVolume": 0.01, "portionSize": 1, "published": true, "raceID": 1, "shipTreeGroupID": 4, "techLevel": 1, "volume": 0.01}
      ]
    },
    {
      name: "mapSolarSystems.jsonl",
      rows: [
        {"_key": 30000142, "border": true, "constellationID": 20000020, "factionID": 500006, "hub": true, "luminosity": 1.692, "name": {"de": "Jita", "en": "Jita"}, "radius": 3591948992512.0, "regionID": 10000002, "regional": true, "securityClass": "B", "securityStatus": 0.945913, "starID": 40009076},
        {"_key": 30000144, "border": true, "constellationID": 20000020, "hub": true, "international": true, "luminosity": 0.04031, "name": {"de": "Perimeter", "en": "Perimeter"}, "radius": 1467665219584.0, "regionID": 10000002, "regional": true, "securityClass": "A", "securityStatus": 0.949, "starID": 40009228},
        {"_key": 30001446, "constellationID": 20000212, "hub": true, "luminosity": 0.2631, "name": {"de": "Otsasai", "en": "Otsasai"}, "radius": 2438395854848.0, "regionID": 10000016, "securityClass": "C1", "securityStatus": 0.349161, "starID": 40092073, "wormholeClassID": 8},
        {"_key": 30002798, "constellationID": 20000410, "fringe": true, "luminosity": 0.7142, "name": {"de": "Venilen", "en": "Venilen"}, "radius": 3263884689408.0, "regionID": 10000033, "securityClass": "C", "securityStatus": 0.611822, "starID": 40177500},
        {"_key": 30001978, "border": true, "constellationID": 20000291, "hub": true, "luminosity": 2.315, "name": {"de": "X-7OMU", "en": "X-7OMU"}, "radius": 8172657967104.0, "regionID": 10000023, "securityClass": "J", "securityStatus": -0.141435, "starID": 40126283},
        {"_key": 30005001, "border": true, "constellationID": 20000732, "hub": true, "international": true, "luminosity": 0.08093, "name": {"de": "Arnon", "en": "Arnon"}, "radius": 2621880401920.0, "regionID": 10000064, "regional": true, "securityClass": "D1", "securityStatus": 0.8, "starID": 40316791},
        {"_key": 30004504, "constellationID": 20000657, "hub": true, "luminosity": 0.01062, "name": {"de": "4C-B7X", "en": "4C-B7X"}, "radius": 3223033217024.0, "regionID": 10000057, "securityClass": "J", "securityStatus": -0.005732, "starID": 40285017},
        {"_key": 30000156, "border": true, "constellationID": 20000022, "hub": true, "luminosity": 0.04229, "name": {"de": "Josameto", "en": "Josameto"}, "radius": 1428516634624.0, "regionID": 10000002, "securityClass": "C", "securityStatus": 0.577656, "starID": 40009916},
        {"_key": 30000062, "constellationID": 20000009, "hub": true, "luminosity": 0.01804, "name": {"de": "Iosantin", "en": "Iosantin"}, "radius": 998212173824.0, "regionID": 10000001, "securityClass": "B1", "securityStatus": 0.450343, "starID": 40003807}
      ]
    },
    {
      name: "mapRegions.jsonl",
      rows: [
        {"_key": 10000001, "factionID": 500007, "name": {"de": "Derelik", "en": "Derelik"}, "nebulaID": 11799, "wormholeClassID": 7},
        {"_key": 10000002, "factionID": 500001, "name": {"de": "The Forge", "en": "The Forge"}, "nebulaID": 11806, "wormholeClassID": 7},
        {"_key": 10000016, "factionID": 500001, "name": {"de": "Lonetrek", "en": "Lonetrek"}, "nebulaID": 11807, "wormholeClassID": 7},
        {"_key": 10000023, "name": {"de": "Pure Blind", "en": "Pure Blind"}, "nebulaID": 11809, "wormholeClassID": 9},
        {"_key": 10000033, "factionID": 500001, "name": {"de": "The Citadel", "en": "The Citadel"}, "nebulaID": 11805, "wormholeClassID": 7},
        {"_key": 10000057, "factionID": 500014, "name": {"de": "Outer Ring", "en": "Outer Ring"}, "nebulaID": 11831, "wormholeClassID": 9},
        {"_key": 10000064, "factionID": 500004, "name": {"de": "Essence", "en": "Essence"}, "nebulaID": 11826, "wormholeClassID": 7}
      ]
    },
    {
      name: "mapConstellations.jsonl",
      rows: [{"_key": 20000020, "factionID": 500001, "name": {"de": "Kimotoro", "en": "Kimotoro"}, "regionID": 10000002, "wormholeClassID": 7}]
    },
    // The planet and moons the stations below orbit (their orbitID), without coordinates,
    // statistics, attributes and id lists; none of them has a uniqueName. Then Uplingur IV and its
    // Moon 1, which have one and which no station here orbits.
    {
      name: "mapPlanets.jsonl",
      rows: [{"_key": 40009934, "celestialIndex": 8, "orbitID": 40009916, "solarSystemID": 30000156, "typeID": 2016}, uplingurPlanetRow]
    },
    {
      name: "mapMoons.jsonl",
      rows: [
        {"_key": 40009087, "celestialIndex": 4, "orbitID": 40009082, "orbitIndex": 4, "solarSystemID": 30000142, "typeID": 52673},
        {"_key": 40009233, "celestialIndex": 2, "orbitID": 40009231, "orbitIndex": 1, "solarSystemID": 30000144, "typeID": 14},
        {"_key": 40092137, "celestialIndex": 8, "orbitID": 40092132, "orbitIndex": 3, "solarSystemID": 30001446, "typeID": 14},
        {"_key": 40126343, "celestialIndex": 4, "orbitID": 40126339, "orbitIndex": 3, "solarSystemID": 30001978, "typeID": 14},
        {"_key": 40177539, "celestialIndex": 9, "orbitID": 40177532, "orbitIndex": 7, "solarSystemID": 30002798, "typeID": 14},
        {"_key": 40285060, "celestialIndex": 8, "orbitID": 40285059, "orbitIndex": 1, "solarSystemID": 30004504, "typeID": 14},
        {"_key": 40316813, "celestialIndex": 9, "orbitID": 40316810, "orbitIndex": 3, "solarSystemID": 30005001, "typeID": 14},
        uplingurMoonRow
      ]
    },
    {
      name: "npcStations.jsonl",
      rows: [
        {"_key": 60003760, "celestialIndex": 4, "operationID": 14, "orbitID": 40009087, "orbitIndex": 4, "ownerID": 1000035, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30000142, "typeID": 52678, "useOperationName": true},
        {"_key": 60003754, "celestialIndex": 2, "operationID": 14, "orbitID": 40009233, "orbitIndex": 1, "ownerID": 1000035, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30000144, "typeID": 1529, "useOperationName": true},
        {"_key": 60003823, "celestialIndex": 8, "operationID": 14, "orbitID": 40092137, "orbitIndex": 3, "ownerID": 1000035, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30001446, "typeID": 1529, "useOperationName": true},
        {"_key": 60003853, "celestialIndex": 9, "operationID": 13, "orbitID": 40177539, "orbitIndex": 7, "ownerID": 1000035, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30002798, "typeID": 54, "useOperationName": true},
        {"_key": 60012595, "celestialIndex": 4, "operationID": 32, "orbitID": 40126343, "orbitIndex": 3, "ownerID": 1000130, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30001978, "typeID": 2502, "useOperationName": true},
        {"_key": 60012607, "celestialIndex": 9, "operationID": 33, "orbitID": 40316813, "orbitIndex": 3, "ownerID": 1000130, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30005001, "typeID": 1531, "useOperationName": true},
        {"_key": 60012583, "celestialIndex": 8, "operationID": 7, "orbitID": 40285060, "orbitIndex": 1, "ownerID": 1000129, "reprocessingEfficiency": 0.32, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30004504, "typeID": 3865, "useOperationName": true},
        {"_key": 60001825, "celestialIndex": 8, "operationID": 23, "orbitID": 40009934, "ownerID": 1000017, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30000156, "typeID": 3872, "useOperationName": true}
      ]
    },
    {
      name: "stationOperations.jsonl",
      rows: [
        {"_key": 7, "activityID": 3, "border": 0.0, "corridor": 0.1, "fringe": 0.9, "hub": 0.0, "manufacturingFactor": 0.98, "operationName": {"de": "Bergbauaußenposten", "en": "Mining Outpost"}, "ratio": 0.65, "researchFactor": 0.98},
        {"_key": 13, "activityID": 5, "border": 0.0, "corridor": 0.1, "fringe": 0.9, "hub": 0.0, "manufacturingFactor": 0.97, "operationName": {"de": "Prüfeinrichtungen", "en": "Testing Facilities"}, "ratio": 0.2, "researchFactor": 0.97},
        {"_key": 14, "activityID": 5, "border": 0.3, "corridor": 0.1, "fringe": 0.0, "hub": 0.6, "manufacturingFactor": 0.95, "operationName": {"de": "Montagewerk", "en": "Assembly Plant"}, "ratio": 0.55, "researchFactor": 0.98},
        {"_key": 23, "activityID": 8, "border": 0.1, "corridor": 0.1, "fringe": 0.0, "hub": 0.8, "manufacturingFactor": 0.98, "operationName": {"de": "Verlag", "en": "Publisher"}, "ratio": 0.2, "researchFactor": 0.98},
        {"_key": 32, "activityID": 14, "border": 0.0, "corridor": 0.5, "fringe": 0.5, "hub": 0.0, "manufacturingFactor": 0.97, "operationName": {"de": "Akademie", "en": "Academy"}, "ratio": 0.2, "researchFactor": 0.98},
        {"_key": 33, "activityID": 14, "border": 0.45, "corridor": 0.15, "fringe": 0.0, "hub": 0.4, "manufacturingFactor": 0.98, "operationName": {"de": "Amt", "en": "Bureau"}, "ratio": 0.7, "researchFactor": 0.98}
      ]
    },
    {
      name: "npcCorporations.jsonl",
      rows: [
        {"_key": 1000035, "ceoID": 3004069, "deleted": false, "enemyID": 1000120, "extent": "N", "factionID": 500001, "friendID": 1000031, "hasPlayerPersonnelManager": false, "iconID": 1613, "initialPrice": 20, "lpOfferTables": [6, 8, 57, 62, 66], "mainActivityID": 5, "memberLimit": -1, "minSecurity": 0.0, "minimumJoinStanding": 1, "name": {"de": "Caldari Navy", "en": "Caldari Navy"}, "raceID": 1, "sendCharTerminationMessage": false, "shares": 100000000, "size": "H", "sizeFactor": 1.75, "solarSystemID": 30000144, "stationID": 60003754, "taxRate": 0.0, "tickerName": "CN", "uniqueName": true},
        {"_key": 1000130, "ceoID": 3004525, "deleted": false, "enemyID": 1000161, "extent": "G", "factionID": 500016, "friendID": 1000115, "hasPlayerPersonnelManager": false, "iconID": 1546, "initialPrice": 80, "lpOfferTables": [38, 59, 62, 101, 106], "mainActivityID": 14, "memberLimit": -1, "minSecurity": 1.0, "minimumJoinStanding": 1, "name": {"de": "Sisters of EVE", "en": "Sisters of EVE"}, "raceID": 8, "sendCharTerminationMessage": false, "shares": 6184368688, "size": "M", "sizeFactor": 1.5, "solarSystemID": 30001978, "stationID": 60012595, "taxRate": 0.0, "tickerName": "SEVE", "uniqueName": true},
        {"_key": 1000129, "ceoID": 3004501, "deleted": false, "enemyID": 1000141, "extent": "R", "factionID": 500014, "friendID": 1000103, "hasPlayerPersonnelManager": false, "iconID": 1545, "initialPrice": 93, "lpOfferTables": [31, 59, 107], "mainActivityID": 3, "memberLimit": -1, "minSecurity": -1.0, "minimumJoinStanding": 1, "name": {"de": "Outer Ring Excavations", "en": "Outer Ring Excavations"}, "raceID": 8, "sendCharTerminationMessage": false, "shares": 3126463438, "size": "S", "sizeFactor": 1.25, "solarSystemID": 30004504, "stationID": 60012583, "taxRate": 0.0, "tickerName": "ORE", "uniqueName": true},
        {"_key": 1000277, "ceoID": 3019587, "deleted": false, "enemyID": 1000157, "extent": "L", "factionID": 500014, "friendID": 1000069, "hasPlayerPersonnelManager": false, "initialPrice": 0, "lpOfferTables": [31], "mainActivityID": 7, "memberLimit": -1, "minSecurity": 0.0, "minimumJoinStanding": 1, "name": {"de": "Frostline-Labore", "en": "Frostline Laboratories"}, "raceID": 8, "secondaryActivityID": 19, "sendCharTerminationMessage": false, "shares": 4235364549, "size": "T", "solarSystemID": 30004504, "stationID": 60012583, "taxRate": 0.0, "tickerName": "FRSTL", "uniqueName": true},
        {"_key": 1000017, "ceoID": 3004153, "deleted": false, "enemyID": 1000010, "extent": "G", "factionID": 500001, "friendID": 1000025, "hasPlayerPersonnelManager": false, "iconID": 1595, "initialPrice": 70, "lpOfferTables": [9, 58, 62, 6], "mainActivityID": 8, "memberLimit": -1, "minSecurity": -1.0, "minimumJoinStanding": 1, "name": {"de": "Nugoeihuvi Corporation", "en": "Nugoeihuvi Corporation"}, "raceID": 1, "sendCharTerminationMessage": false, "shares": 26978049822, "size": "L", "sizeFactor": 2.0, "solarSystemID": 30000156, "stationID": 60001825, "taxRate": 0.0, "tickerName": "NC", "uniqueName": true},
        {"_key": 1000001, "ceoID": 3000001, "deleted": false, "extent": "L", "hasPlayerPersonnelManager": false, "initialPrice": 0, "memberLimit": -1, "minSecurity": 0.0, "minimumJoinStanding": 1, "name": {"de": "Doomheim", "en": "Doomheim"}, "sendCharTerminationMessage": true, "shares": 1, "size": "T", "stationID": 60000001, "taxRate": 0.0, "tickerName": "666", "uniqueName": false}
      ]
    },
    {
      name: "npcCharacters.jsonl",
      rows: [
        // Non-agent NPC (a corporation CEO): no agent block, ignored without counting as skipped.
        {"_key": 3000001, "bloodlineID": 1, "ceo": true, "corporationID": 1000001, "gender": false, "locationID": 60000001, "name": {"de": "Dame Hel", "en": "Dame Hel"}, "raceID": 1, "startDate": "2003-03-12 20:04:00", "uniqueName": false},
        {"_key": 3018975, "agent": {"agentTypeID": 2, "divisionID": 24, "isLocator": false, "level": 5}, "ancestryID": 8, "bloodlineID": 2, "careerID": 17, "ceo": false, "corporationID": 1000035, "gender": false, "locationID": 60003823, "name": {"de": "Naan Lekspar", "en": "Naan Lekspar"}, "raceID": 1, "schoolID": 19, "specialityID": 17, "startDate": "2007-05-30 23:26:00", "uniqueName": true},
        {"_key": 3012068, "agent": {"agentTypeID": 2, "divisionID": 24, "isLocator": true, "level": 4}, "ancestryID": 12, "bloodlineID": 1, "careerID": 17, "ceo": false, "corporationID": 1000035, "gender": true, "locationID": 60003853, "name": {"de": "Natakko Saijimo", "en": "Natakko Saijimo"}, "raceID": 1, "schoolID": 19, "specialityID": 18, "startDate": "2003-05-04 00:33:00", "uniqueName": true},
        // Listed in agentsInSpace.jsonl.
        {"_key": 3018343, "agent": {"agentTypeID": 8, "divisionID": 22, "isLocator": false, "level": 1}, "ancestryID": 11, "bloodlineID": 1, "careerID": 17, "ceo": false, "corporationID": 1000017, "gender": false, "locationID": 60001825, "name": {"de": "Hansu Turu", "en": "Hansu Turu"}, "raceID": 1, "schoolID": 19, "specialityID": 17, "startDate": "2005-05-11 11:12:00", "uniqueName": true},
        // Variant of Natakko Saijimo located directly in a solar system (Venilen).
        {"_key": 3990001, "agent": {"agentTypeID": 2, "divisionID": 22, "isLocator": false, "level": 1}, "ancestryID": 12, "bloodlineID": 1, "careerID": 17, "ceo": false, "corporationID": 1000035, "gender": true, "locationID": 30002798, "name": {"de": "Space Agent", "en": "Space Agent"}, "raceID": 1, "schoolID": 19, "specialityID": 18, "startDate": "2003-05-04 00:33:00", "uniqueName": true}
      ]
    },
    {
      name: "agentsInSpace.jsonl",
      rows: [{"_key": 3018343, "dungeonID": 416, "solarSystemID": 30000165, "spawnPointID": 4239, "typeID": 20520}]
    },
    {
      name: "agentTypes.jsonl",
      rows: [
        {"_key": 2, "name": "BasicAgent"},
        {"_key": 8, "name": "EventMissionAgent"}
      ]
    },
    {
      name: "npcCorporationDivisions.jsonl",
      rows: [
        {"_key": 22, "displayName": "New distribution division", "internalName": "Distribution", "leaderTypeName": {"de": "Vertriebsleiter", "en": "Distribution Manager"}, "name": {"de": "Vertrieb", "en": "Distribution"}},
        {"_key": 24, "displayName": "New security division", "internalName": "Security", "leaderTypeName": {"de": "Kommandeur", "en": "Commander"}, "name": {"de": "Sicherheit", "en": "Security"}}
      ]
    },
    { name: "factions.jsonl", rows: factionRows },
    { name: "blueprints.jsonl", rows: blueprintRows }
  ];
}

function writeArchive(prefix: string, entries: ZipEntry[], fileName = "fixture.zip"): string {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const archivePath = path.join(tempDir, fileName);
  fs.writeFileSync(archivePath, zipBuffer(entries));
  return archivePath;
}

// The pre-JSONL recipe table as production still has it before the first fixed import,
// holding its stale Noise-15 'Needlejack' Filament Blueprint recipe.
function createLegacyBpManufacture(db: Database.Database): void {
  db.exec(`
    CREATE TABLE bp_manufacture(
      blueprint_type_id INTEGER PRIMARY KEY,
      product_type_id INTEGER NOT NULL,
      runs INTEGER NOT NULL DEFAULT 1,
      materials_json TEXT NOT NULL
    )
  `);
  db.prepare("INSERT INTO bp_manufacture VALUES (53988, 53985, 1, ?)").run(
    JSON.stringify([
      { type_id: 30305, quantity: 1000 },
      { type_id: 53977, quantity: 1 }
    ])
  );
}

function tableExists(db: Database.Database, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;
}

function blueprintTableRows(db: Database.Database): unknown {
  return {
    products: db.prepare("SELECT * FROM blueprint_products ORDER BY blueprint_type_id, product_type_id").all(),
    materials: db.prepare("SELECT * FROM blueprint_materials ORDER BY blueprint_type_id, material_type_id").all()
  };
}

const needlejackRecipe = {
  blueprint_type_id: 53988,
  product_type_id: 53985,
  runs: 1,
  materials: [
    { type_id: 30305, quantity: 150 },
    { type_id: 53977, quantity: 3 }
  ]
};

test("importSde imports real CCP JSONL SDE rows into normalized app tables", async (t) => {
  const warn = captureConsole(t, "warn");
  const archivePath = writeArchive(
    "eve-sde-import-",
    replaceEntryRows(realSdeEntries(), "npcCharacters.jsonl", (rows) => [...rows, unplaceableAgentRow])
  );
  const db = new Database(":memory:");
  migrate(db);
  createLegacyBpManufacture(db);

  const summary = await importSde(db, { archivePath, archiveUrl: "file://fixture.zip" });

  assert.deepEqual(summary, {
    types: 5,
    systems: 9,
    stations: 8,
    corporations: 6,
    factions: 4,
    blueprints: 4,
    regions: 7,
    constellations: 1,
    agentTypes: 2,
    corpDivisions: 2,
    agents: 4,
    source: "file://fixture.zip"
  });

  assert.deepEqual(
    db.prepare("SELECT name, group_name, category_name, volume, packaged_volume FROM types WHERE type_id=34").get(),
    { name: "Tritanium", group_name: "Mineral", category_name: "Material", volume: 0.01, packaged_volume: 0.01 }
  );
  assert.deepEqual(db.prepare("SELECT group_name, category_name FROM types WHERE type_id=53988").get(), {
    group_name: "Jump Filament Blueprint",
    category_name: "Blueprint"
  });
  assert.deepEqual(db.prepare("SELECT name, risk_tier, region_id, constellation_id FROM systems WHERE system_id=30000142").get(), {
    name: "Jita",
    risk_tier: "HIGHSEC",
    region_id: 10000002,
    constellation_id: 20000020
  });
  assert.deepEqual(
    db.prepare("SELECT system_id, risk_tier FROM systems WHERE system_id IN (30000062, 30001446, 30001978) ORDER BY system_id").all(),
    [
      { system_id: 30000062, risk_tier: "HIGHSEC" },
      { system_id: 30001446, risk_tier: "LOWSEC" },
      { system_id: 30001978, risk_tier: "NULLSEC" }
    ],
    "Iosantin's true sec 0.450343 rounds to 0.5 in-game and must classify as highsec"
  );
  assert.deepEqual(db.prepare("SELECT name FROM regions WHERE region_id=10000002").get(), { name: "The Forge" });
  assert.deepEqual(db.prepare("SELECT name FROM constellations WHERE constellation_id=20000020").get(), { name: "Kimotoro" });
  assert.deepEqual(
    db.prepare("SELECT name, system_id, owner_corp_id, operation_id, type_id FROM stations WHERE station_id=60003760").get(),
    {
      name: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
      system_id: 30000142,
      owner_corp_id: 1000035,
      operation_id: 14,
      type_id: 52678
    },
    "the JSONL SDE has no station names; the in-game name is rebuilt from celestial/orbit index, owner and operation"
  );
  assert.deepEqual(db.prepare("SELECT name FROM stations WHERE station_id=60001825").get(), {
    name: "Josameto VIII - Nugoeihuvi Corporation Publisher"
  });
  assert.deepEqual(db.prepare("SELECT name, display_name, internal_name FROM npc_corp_divisions WHERE division_id=24").get(), {
    name: "Security",
    display_name: "New security division",
    internal_name: "Security"
  });
  assert.deepEqual(db.prepare("SELECT name FROM npc_agent_types WHERE agent_type_id=2").get(), { name: "BasicAgent" });
  assert.deepEqual(
    db
      .prepare(
        "SELECT name, corp_id, station_id, system_id, level, division_id, agent_type_id, is_locator, in_space FROM npc_agents WHERE agent_id=3018975"
      )
      .get(),
    {
      name: "Naan Lekspar",
      corp_id: 1000035,
      station_id: 60003823,
      system_id: 30001446,
      level: 5,
      division_id: 24,
      agent_type_id: 2,
      is_locator: 0,
      in_space: 0
    }
  );
  assert.deepEqual(
    db.prepare("SELECT station_id, system_id, agent_type_id, in_space FROM npc_agents WHERE agent_id=3018343").get(),
    { station_id: 60001825, system_id: 30000156, agent_type_id: 8, in_space: 1 },
    "agentsInSpace membership flags the agent as in-space"
  );
  assert.deepEqual(
    db.prepare("SELECT station_id, system_id FROM npc_agents WHERE agent_id=3990001").get(),
    { station_id: null, system_id: 30002798 },
    "a system-located agent keeps a NULL station"
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM npc_agents WHERE agent_id IN (3000001, 3990002)").pluck().get(),
    0,
    "non-agent NPCs and agents with unplaceable locations must not be imported"
  );
  // The unplaceable agent is counted once; the non-agent NPC is not counted.
  assert.deepEqual(warn.events(), [{ component: "sde-import", event: "agents_skipped", count: 1 }]);
  assert.deepEqual(
    db
      .prepare(
        "SELECT has_lp_store, has_level5_agent, has_l4_l5_security_agent, hq_station_id, hq_station_name, hq_system_name, risk_tier, access_risk_tier FROM corporations WHERE corp_id=1000035"
      )
      .get(),
    {
      has_lp_store: 1,
      has_level5_agent: 1,
      has_l4_l5_security_agent: 1,
      hq_station_id: 60003754,
      hq_station_name: "Perimeter II - Moon 1 - Caldari Navy Assembly Plant",
      hq_system_name: "Perimeter",
      risk_tier: "HIGHSEC",
      access_risk_tier: "HIGHSEC"
    }
  );
  assert.deepEqual(
    db.prepare("SELECT hq_system_name, risk_tier, access_risk_tier FROM corporations WHERE corp_id=1000130").get(),
    { hq_system_name: "X-7OMU", risk_tier: "NULLSEC", access_risk_tier: "HIGHSEC" },
    "Sisters of EVE: nullsec HQ, but it owns a highsec station (Arnon)"
  );
  assert.deepEqual(
    db
      .prepare(
        "SELECT has_lp_store, has_earnable_lp_source, has_level5_agent, has_l4_l5_security_agent, hq_system_name, risk_tier FROM corporations WHERE corp_id=1000129"
      )
      .get(),
    {
      has_lp_store: 1,
      has_earnable_lp_source: 1,
      has_level5_agent: 0,
      has_l4_l5_security_agent: 0,
      hq_system_name: "4C-B7X",
      risk_tier: "NULLSEC"
    }
  );
  assert.deepEqual(
    db
      .prepare("SELECT has_lp_store, has_earnable_lp_source, has_level5_agent, has_l4_l5_security_agent FROM corporations WHERE corp_id=1000277")
      .get(),
    { has_lp_store: 1, has_earnable_lp_source: 0, has_level5_agent: 0, has_l4_l5_security_agent: 0 }
  );
  assert.deepEqual(db.prepare("SELECT has_lp_store FROM corporations WHERE corp_id=1000001").get(), { has_lp_store: 0 });

  // Blueprints: four recipes; the reaction formula, the product-less and the material-less
  // blueprints are skipped; invention products never leak into the manufacturing recipe.
  assert.deepEqual(db.prepare("SELECT * FROM blueprint_products ORDER BY blueprint_type_id").all(), [
    { blueprint_type_id: 681, product_type_id: 165, quantity: 1 },
    { blueprint_type_id: 803, product_type_id: 202, quantity: 100 },
    { blueprint_type_id: 53988, product_type_id: 53985, quantity: 1 },
    { blueprint_type_id: 91860, product_type_id: 91857, quantity: 1 }
  ]);
  assert.equal(db.prepare("SELECT COUNT(*) FROM blueprint_materials").pluck().get(), 16);
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM blueprint_materials WHERE blueprint_type_id IN (45732, 37011, 947)").pluck().get(),
    0
  );
  assert.deepEqual(getBlueprintRecipe(db, 53988), needlejackRecipe);
  assert.equal(getBlueprintRecipe(db, 91860)?.materials.length, 9);
  assert.equal(tableExists(db, "bp_manufacture"), false, "the import that fills the SDE tables drops the legacy table");

  assert.deepEqual(db.prepare("SELECT source, build_number, release_date FROM source_imports").get(), {
    source: "ccp-jsonl-sde",
    build_number: 3772124,
    release_date: "2026-12-02T11:06:48Z"
  });
  const metadata = JSON.parse(db.prepare("SELECT metadata_json FROM source_imports").pluck().get() as string) as {
    importerVersion: number;
    counts: { blueprints: number };
  };
  assert.equal(metadata.importerVersion, sdeImporterVersion);
  assert.equal(metadata.counts.blueprints, 4);

  // Faction names from factions.jsonl, in the same import as the corporations' faction ids.
  assert.deepEqual(db.prepare("SELECT faction_id, name FROM factions ORDER BY faction_id").all(), [
    { faction_id: 500001, name: "Caldari State" },
    { faction_id: 500004, name: "Gallente Federation" },
    { faction_id: 500014, name: "ORE" },
    { faction_id: 500016, name: "Servant Sisters of EVE" }
  ]);
  assert.deepEqual(
    db.prepare("SELECT corp_id, faction_id FROM corporations WHERE corp_id IN (1000035, 1000017, 1000130, 1000129, 1000001) ORDER BY corp_id").all(),
    [
      { corp_id: 1000001, faction_id: null },
      { corp_id: 1000017, faction_id: 500001 },
      { corp_id: 1000035, faction_id: 500001 },
      { corp_id: 1000129, faction_id: 500014 },
      { corp_id: 1000130, faction_id: 500016 }
    ]
  );

  db.close();
});

test("importSde refuses an SDE without factions.jsonl, or with an empty one, and names the file", async () => {
  await assertEntriesRejectedUntouched(
    realSdeEntries().filter((entry) => entry.name !== "factions.jsonl"),
    /SDE archive member not found: factions\.jsonl/
  );
  await assertEntriesRejectedUntouched(realSdeEntries(realBlueprintRows, []), /factions\.jsonl has no rows/);
});

test("importSde refuses a faction it cannot name instead of importing a placeholder", async () => {
  const [caldariState, ...others] = realFactionRows;
  // The English name moved: the row still has a name object, without "en".
  const withoutEnglish = { ...caldariState, name: { de: caldariState.name.de } };
  await assertEntriesRejectedUntouched(
    realSdeEntries(realBlueprintRows, [withoutEnglish, ...others]),
    /factions\.jsonl: faction 500001 has no English name \(name\.en\)/
  );
  await assertEntriesRejectedUntouched(
    realSdeEntries(realBlueprintRows, [{ ...caldariState, _key: "500001" }, ...others]),
    /factions\.jsonl: no positive integer _key/
  );
  await assertEntriesRejectedUntouched(
    realSdeEntries(realBlueprintRows, [caldariState, ...others, caldariState]),
    /factions\.jsonl: faction 500001 appears more than once/
  );
});

test("importSde keeps a listed corporation whose faction has no name and logs it once", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  // Servant Sisters of EVE (500016) missing from factions.jsonl: Sisters of EVE points at it.
  const archivePath = writeArchive(
    "eve-sde-import-unnamed-faction-",
    realSdeEntries(realBlueprintRows, realFactionRows.filter((row) => row._key !== 500016))
  );
  const db = new Database(":memory:");
  migrate(db);

  const summary = await importSde(db, { archivePath, archiveUrl: "file://fixture.zip" });

  assert.equal(summary.factions, 3);
  const unnamed = warnings
    .filter((line) => line.includes('"corporations_without_faction_name"'))
    .map((line) => JSON.parse(line) as { count: number; corporations: unknown[] });
  assert.equal(unnamed.length, 1, "one log line per import");
  assert.deepEqual(unnamed[0].corporations, [{ corp_id: 1000130, faction_id: 500016 }]);
  assert.deepEqual(
    db.prepare("SELECT has_lp_store, has_earnable_lp_source, faction_id FROM corporations WHERE corp_id=1000130").get(),
    { has_lp_store: 1, has_earnable_lp_source: 1, faction_id: 500016 },
    "the corporation is still listed"
  );
  db.close();
});

// Real build 3772124 rows for four stations, their systems, owners and operations. Three set
// useOperationName false; ESI (2026-12-04) names them without the operation name:
//   60003454 "Maurasi VIII - Moon 14 - Caldari Business Tribunal" (Tribunal, on a moon)
//   60015211 "Kanta IV - Royal Amarr Institute" (School, on a planet)
//   60006922 "Somouh IX - Moon 1 - HZO Refinery" (Refinery)
// 60007702 sets it true and ESI keeps the operation: "Emrayur III - Moon 1 - Royal Amarr Institute School".
const useOperationNameStations = [
  {"_key": 60003454, "celestialIndex": 8, "operationID": 40, "orbitID": 40008952, "orbitIndex": 14, "ownerID": 1000033, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30000140, "typeID": 1530, "useOperationName": false},
  {"_key": 60006922, "celestialIndex": 9, "operationID": 8, "orbitID": 40222869, "orbitIndex": 1, "ownerID": 1000070, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30003511, "typeID": 1928, "useOperationName": false},
  {"_key": 60007702, "celestialIndex": 3, "operationID": 37, "orbitID": 40106644, "orbitIndex": 1, "ownerID": 1000077, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30001672, "typeID": 1931, "useOperationName": true},
  {"_key": 60015211, "celestialIndex": 4, "operationID": 37, "orbitID": 40509306, "ownerID": 1000077, "reprocessingEfficiency": 0.4, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30100080, "typeID": 1931, "useOperationName": false}
];

function useOperationNameEntries(stations: unknown[] = useOperationNameStations): ZipEntry[] {
  let entries = realSdeEntries();
  entries = replaceEntryRows(entries, "npcStations.jsonl", (rows) => [...rows, ...stations]);
  entries = replaceEntryRows(entries, "mapSolarSystems.jsonl", (rows) => [
    ...rows,
    {"_key": 30000140, "border": true, "constellationID": 20000020, "corridor": true, "luminosity": 0.1636, "name": {"de": "Maurasi", "en": "Maurasi"}, "radius": 3419516436480.0, "regionID": 10000002, "securityClass": "B", "securityStatus": 0.912748, "starID": 40008920},
    {"_key": 30001672, "border": true, "constellationID": 20000247, "hub": true, "luminosity": 0.04738, "name": {"de": "Emrayur", "en": "Emrayur"}, "radius": 1317534826496.0, "regionID": 10000020, "securityClass": "A", "securityStatus": 0.949, "starID": 40106640},
    {"_key": 30003511, "constellationID": 20000512, "hub": true, "luminosity": 0.02897, "name": {"de": "Somouh", "en": "Somouh"}, "radius": 2729383297024.0, "regionID": 10000043, "securityClass": "B", "securityStatus": 0.869185, "starID": 40222799},
    {"_key": 30100080, "constellationID": 20010009, "factionID": 500003, "hub": true, "luminosity": 1.889, "name": {"de": "Kanta", "en": "Kanta"}, "radius": 6570650894336.0, "regionID": 10001004, "securityClass": "A", "securityStatus": 1.0, "starID": 40509357}
  ]);
  entries = replaceEntryRows(entries, "npcCorporations.jsonl", (rows) => [
    ...rows,
    {"_key": 1000033, "allowedMemberRaces": [1], "ceoID": 3004057, "deleted": false, "enemyID": 1000031, "extent": "G", "factionID": 500001, "friendID": 1000030, "hasPlayerPersonnelManager": false, "iconID": 1611, "initialPrice": 20, "lpOfferTables": [6, 9, 58, 62], "mainActivityID": 15, "memberLimit": -1, "minSecurity": 1.0, "minimumJoinStanding": 1, "name": {"de": "Caldari Business Tribunal", "en": "Caldari Business Tribunal"}, "raceID": 1, "secondaryActivityID": 13, "sendCharTerminationMessage": false, "shares": 100000000, "size": "H", "sizeFactor": 1.75, "solarSystemID": 30000140, "stationID": 60003454, "taxRate": 0.0, "tickerName": "CBT", "uniqueName": true},
    {"_key": 1000070, "allowedMemberRaces": [4], "ceoID": 3003917, "deleted": false, "enemyID": 1000081, "extent": "R", "factionID": 500003, "friendID": 1000123, "hasPlayerPersonnelManager": false, "iconID": 1486, "initialPrice": 25, "lpOfferTables": [3, 59, 61, 62], "mainActivityID": 3, "memberLimit": -1, "minSecurity": 0.0, "minimumJoinStanding": 1, "name": {"de": "HZO Refinery", "en": "HZO Refinery"}, "raceID": 4, "sendCharTerminationMessage": false, "shares": 2701869530, "size": "M", "sizeFactor": 1.25, "solarSystemID": 30003525, "stationID": 60006907, "taxRate": 0.0, "tickerName": "HZOR", "uniqueName": true},
    {"_key": 1000077, "allowedMemberRaces": [4], "ceoID": 3003977, "deleted": false, "extent": "N", "factionID": 500003, "friendID": 1000064, "hasPlayerPersonnelManager": false, "iconID": 1449, "initialPrice": 200, "lpOfferTables": [3, 59, 61, 62], "mainActivityID": 18, "memberLimit": -1, "minSecurity": 1.0, "minimumJoinStanding": 1, "name": {"de": "Royal Amarr Institute", "en": "Royal Amarr Institute"}, "raceID": 4, "sendCharTerminationMessage": false, "shares": 100000000, "size": "T", "sizeFactor": 1.75, "solarSystemID": 30001672, "stationID": 60007702, "taxRate": 0.11, "tickerName": "RIN", "uniqueName": true}
  ]);
  entries = replaceEntryRows(entries, "factions.jsonl", (rows) => [...rows, amarrEmpireFactionRow]);
  return replaceEntryRows(entries, "stationOperations.jsonl", (rows) => [
    ...rows,
    {"_key": 8, "activityID": 3, "border": 0.45, "corridor": 0.1, "fringe": 0.0, "hub": 0.45, "manufacturingFactor": 0.98, "operationName": {"de": "Raffinerie", "en": "Refinery"}, "ratio": 0.15, "researchFactor": 0.98},
    {"_key": 37, "activityID": 18, "border": 0.5, "corridor": 0.0, "fringe": 0.0, "hub": 0.5, "manufacturingFactor": 0.97, "operationName": {"de": "Schule", "en": "School"}, "ratio": 1.0, "researchFactor": 0.98},
    {"_key": 40, "activityID": 15, "border": 0.5, "corridor": 0.0, "fringe": 0.0, "hub": 0.5, "manufacturingFactor": 0.98, "operationName": {"de": "Gericht", "en": "Tribunal"}, "ratio": 0.4, "researchFactor": 0.98}
  ]);
}

function stationNames(db: Database.Database, ids: number[]): Record<number, string> {
  const rows = db
    .prepare(`SELECT station_id, name FROM stations WHERE station_id IN (${ids.map(() => "?").join(",")})`)
    .all(...ids) as Array<{ station_id: number; name: string }>;
  return Object.fromEntries(rows.map((row) => [row.station_id, row.name]));
}

function stationWarnings(warnings: string[]): Array<{ count: number; station_ids: number[] }> {
  return warnings
    .filter((line) => line.includes('"stations_without_use_operation_name"'))
    .map((line) => JSON.parse(line) as { count: number; station_ids: number[] });
}

test("importSde names a station without its operation where useOperationName is false, as ESI does", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  const archivePath = writeArchive("eve-sde-import-station-names-", useOperationNameEntries());
  const db = new Database(":memory:");
  migrate(db);

  await importSde(db, { archivePath, archiveUrl: "file://fixture.zip" });

  // Before: every name ended in the operation ("... Caldari Business Tribunal Tribunal").
  assert.deepEqual(stationNames(db, [60003454, 60006922, 60007702, 60015211, 60003760]), {
    60003454: "Maurasi VIII - Moon 14 - Caldari Business Tribunal",
    60006922: "Somouh IX - Moon 1 - HZO Refinery",
    60007702: "Emrayur III - Moon 1 - Royal Amarr Institute School",
    60015211: "Kanta IV - Royal Amarr Institute",
    60003760: "Jita IV - Moon 4 - Caldari Navy Assembly Plant"
  });
  // The corporation's HQ station name, which the LP list and drawer show, follows.
  assert.equal(
    db.prepare("SELECT hq_station_name FROM corporations WHERE corp_id=1000033").pluck().get(),
    "Maurasi VIII - Moon 14 - Caldari Business Tribunal"
  );
  assert.deepEqual(stationWarnings(warnings), [], "every station row of build 3772124 has the flag");
  db.close();
});

test("importSde keeps the operation name of a station row without a boolean useOperationName and logs the rows once", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  // Variants: Kanta's row without the field, Maurasi's with a string.
  const stations = useOperationNameStations.map((row) => {
    if (row._key === 60015211) {
      const { useOperationName: _dropped, ...rest } = row;
      return rest;
    }
    return row._key === 60003454 ? { ...row, useOperationName: "false" } : row;
  });
  const archivePath = writeArchive("eve-sde-import-station-flag-", useOperationNameEntries(stations));
  const db = new Database(":memory:");
  migrate(db);

  await importSde(db, { archivePath, archiveUrl: "file://fixture.zip" });

  assert.deepEqual(stationNames(db, [60003454, 60006922, 60015211]), {
    60003454: "Maurasi VIII - Moon 14 - Caldari Business Tribunal Tribunal",
    60006922: "Somouh IX - Moon 1 - HZO Refinery",
    60015211: "Kanta IV - Royal Amarr Institute School"
  });
  assert.deepEqual(stationWarnings(warnings), [{ component: "sde-import", event: "stations_without_use_operation_name", count: 2, station_ids: [60003454, 60015211] }]);
  db.close();
});

// Real build 3772124 rows for four more stations and what they orbit. ESI (2026-12-04) names them:
//   60008494 "Amarr VIII (Oris) - Emperor Family Academy" (planet 40139403 has a uniqueName)
//   60002212 "Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum - Ishukone Corporation Factory" (moon
//            40319255 has one; its orbitIndex is 1)
//   60008692 "Kor-Azor Prime II - Kor-Azor Family Bureau" (planet 40319247 has none, in the same system)
//   60015187 "Zarzakh - Deathless Custodians - The Fulcrum" (orbits the star 40488503, neither a planet
//            nor a moon, and has no celestialIndex)
const uniqueNameStations = [
  {"_key": 60008494, "celestialIndex": 8, "operationID": 32, "orbitID": 40139403, "ownerID": 1000086, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30002187, "typeID": 1932, "useOperationName": true},
  {"_key": 60002212, "celestialIndex": 4, "operationID": 20, "orbitID": 40319255, "orbitIndex": 1, "ownerID": 1000019, "reprocessingEfficiency": 0.3, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30005038, "typeID": 1529, "useOperationName": true},
  {"_key": 60008692, "celestialIndex": 2, "operationID": 33, "orbitID": 40319247, "ownerID": 1000089, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.05, "solarSystemID": 30005038, "typeID": 1932, "useOperationName": true},
  {"_key": 60015187, "operationID": 121, "orbitID": 40488503, "ownerID": 1000438, "reprocessingEfficiency": 0.5, "reprocessingHangarFlag": 4, "reprocessingStationsTake": 0.025, "solarSystemID": 30100000, "typeID": 78334, "useOperationName": true}
];
const uniqueNamePlanets = [
  {"_key": 40139403, "celestialIndex": 8, "orbitID": 40139383, "solarSystemID": 30002187, "typeID": 11, "uniqueName": {"de": "Amarr VIII (Oris)", "en": "Amarr VIII (Oris)"}},
  {"_key": 40319247, "celestialIndex": 2, "orbitID": 40319244, "solarSystemID": 30005038, "typeID": 2014},
  {"_key": 40319254, "celestialIndex": 4, "orbitID": 40319244, "solarSystemID": 30005038, "typeID": 11, "uniqueName": {"de": "Kor-Azor Prime IV (Eclipticum)", "en": "Kor-Azor Prime IV (Eclipticum)"}}
];
const uniqueNameMoons = [
  {"_key": 40319255, "celestialIndex": 4, "orbitID": 40319254, "orbitIndex": 1, "solarSystemID": 30005038, "typeID": 14, "uniqueName": {"de": "Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum", "en": "Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum"}}
];

function uniqueNameEntries(planets: unknown[] = uniqueNamePlanets, moons: unknown[] = uniqueNameMoons): ZipEntry[] {
  let entries = realSdeEntries();
  entries = replaceEntryRows(entries, "npcStations.jsonl", (rows) => [...rows, ...uniqueNameStations]);
  entries = replaceEntryRows(entries, "mapPlanets.jsonl", (rows) => [...rows, ...planets]);
  entries = replaceEntryRows(entries, "mapMoons.jsonl", (rows) => [...rows, ...moons]);
  entries = replaceEntryRows(entries, "mapSolarSystems.jsonl", (rows) => [
    ...rows,
    {"_key": 30002187, "border": true, "constellationID": 20000322, "hub": true, "luminosity": 0.08442, "name": {"de": "Amarr", "en": "Amarr"}, "regionID": 10000043, "regional": true, "securityClass": "A", "securityStatus": 0.949, "starID": 40139383},
    {"_key": 30005038, "border": true, "constellationID": 20000737, "hub": true, "luminosity": 0.05937, "name": {"de": "Kor-Azor Prime", "en": "Kor-Azor Prime"}, "regionID": 10000065, "regional": true, "securityClass": "B1", "securityStatus": 0.913908, "starID": 40319244},
    {"_key": 30100000, "constellationID": 20010000, "factionID": 500029, "name": {"de": "Zarzakh", "en": "Zarzakh"}, "regionID": 10001000, "securityStatus": -1.0, "starID": 40488503}
  ]);
  entries = replaceEntryRows(entries, "npcCorporations.jsonl", (rows) => [
    ...rows,
    {"_key": 1000019, "ceoID": 3004125, "deleted": false, "enemyID": 1000020, "extent": "G", "factionID": 500001, "friendID": 1000005, "hasPlayerPersonnelManager": false, "iconID": 1597, "initialPrice": 78, "lpOfferTables": [6, 7, 59, 62], "mainActivityID": 7, "memberLimit": -1, "minSecurity": 0.0, "minimumJoinStanding": 1, "name": {"de": "Ishukone Corporation", "en": "Ishukone Corporation"}, "raceID": 1, "sendCharTerminationMessage": false, "shares": 19893328259, "size": "L", "sizeFactor": 2.0, "solarSystemID": 30001393, "stationID": 60002065, "taxRate": 0.0, "tickerName": "ISH", "uniqueName": true},
    {"_key": 1000086, "ceoID": 3003985, "deleted": false, "enemyID": 1000093, "extent": "N", "factionID": 500003, "friendID": 1000281, "hasPlayerPersonnelManager": false, "iconID": 1502, "initialPrice": 20, "lpOfferTables": [5, 58, 61, 62], "mainActivityID": 14, "memberLimit": -1, "minSecurity": 2.0, "minimumJoinStanding": 1, "name": {"de": "Emperor Family", "en": "Emperor Family"}, "raceID": 4, "sendCharTerminationMessage": false, "shares": 100000000, "size": "L", "sizeFactor": 1.5, "solarSystemID": 30002187, "stationID": 60008494, "taxRate": 0.0, "tickerName": "EF", "uniqueName": true},
    {"_key": 1000089, "ceoID": 3019598, "deleted": false, "enemyID": 1000281, "extent": "R", "factionID": 500003, "friendID": 1000085, "hasPlayerPersonnelManager": false, "iconID": 1505, "initialPrice": 20, "lpOfferTables": [5, 58, 61, 62], "mainActivityID": 14, "memberLimit": -1, "minSecurity": 1.0, "minimumJoinStanding": 1, "name": {"de": "Kor-Azor Family", "en": "Kor-Azor Family"}, "raceID": 4, "sendCharTerminationMessage": false, "shares": 100000000, "size": "M", "sizeFactor": 1.25, "solarSystemID": 30005038, "stationID": 60008686, "taxRate": 0.0, "tickerName": "KAF", "uniqueName": true},
    {"_key": 1000438, "deleted": false, "enemyID": 1000297, "extent": "G", "factionID": 500029, "friendID": 1000441, "hasPlayerPersonnelManager": false, "iconID": 20996, "initialPrice": 0, "mainActivityID": 9, "memberLimit": -1, "minSecurity": -10.0, "minimumJoinStanding": 1, "name": {"de": "Deathless Custodians", "en": "Deathless Custodians"}, "secondaryActivityID": 2, "sendCharTerminationMessage": false, "shares": 0, "size": "S", "solarSystemID": 30100000, "stationID": 60015187, "taxRate": 0.0, "tickerName": "DTH-C", "uniqueName": true}
  ]);
  entries = replaceEntryRows(entries, "factions.jsonl", (rows) => [...rows, amarrEmpireFactionRow]);
  return replaceEntryRows(entries, "stationOperations.jsonl", (rows) => [
    ...rows,
    {"_key": 20, "activityID": 7, "border": 0.4, "corridor": 0.1, "fringe": 0.0, "hub": 0.5, "manufacturingFactor": 0.95, "operationName": {"de": "Fabrik", "en": "Factory"}, "ratio": 0.8, "researchFactor": 0.98},
    {"_key": 121, "activityID": 14, "border": 0.0, "corridor": 0.0, "fringe": 0.0, "hub": 0.0, "manufacturingFactor": 0.98, "operationName": {"de": "– Der Stützpunkt", "en": "- The Fulcrum"}, "ratio": 0.0, "researchFactor": 0.98}
  ]);
}

const uniqueNameStationIds = [60008494, 60002212, 60008692, 60015187, 60003760, 60001825];

function englishNameWarnings(warnings: string[]): unknown[] {
  return warnings.filter((line) => line.includes('"stations_without_english_unique_name"')).map((line) => JSON.parse(line) as unknown);
}

function uniqueNamesMissingWarnings(warnings: string[]): Array<{ files: string[]; message: string }> {
  return warnings
    .filter((line) => line.includes('"celestial_unique_names_missing"'))
    .map((line) => JSON.parse(line) as { files: string[]; message: string });
}

function mapFilesMissingWarnings(warnings: string[]): Array<{ files: string[]; message: string }> {
  return warnings
    .filter((line) => line.includes('"celestial_map_files_missing"'))
    .map((line) => JSON.parse(line) as { files: string[]; message: string });
}

test("importSde names a station on a planet or moon with a uniqueName by that name, as ESI does, and no other station", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  const archivePath = writeArchive("eve-sde-import-unique-names-", uniqueNameEntries());
  const db = new Database(":memory:");
  migrate(db);

  const lines = await importLogLines(() => importSde(db, { archivePath, archiveUrl: "file://fixture.zip" }));

  // The fixture's map files have 3 planets (Uplingur IV, Amarr VIII, Kor-Azor Prime IV) and 2 moons
  // (Uplingur IV - Moon 1, Griklaeum) with a uniqueName.
  assert.deepEqual(
    lines.map((line) => [line.named_planets, line.named_moons]),
    [[3, 2]]
  );
  assert.deepEqual(uniqueNamesMissingWarnings(warnings), []);
  assert.deepEqual(mapFilesMissingWarnings(warnings), []);

  // Before: "Amarr VIII - Emperor Family Academy" and "Kor-Azor Prime IV - Moon 1 - Ishukone Corporation Factory".
  assert.deepEqual(stationNames(db, uniqueNameStationIds), {
    60008494: "Amarr VIII (Oris) - Emperor Family Academy",
    60002212: "Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum - Ishukone Corporation Factory",
    60008692: "Kor-Azor Prime II - Kor-Azor Family Bureau",
    60015187: "Zarzakh - Deathless Custodians - The Fulcrum",
    60003760: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
    60001825: "Josameto VIII - Nugoeihuvi Corporation Publisher"
  });
  // The HQ station name of the corporation, which the LP list and drawer show, follows.
  assert.equal(
    db.prepare("SELECT hq_station_name FROM corporations WHERE corp_id=1000086").pluck().get(),
    "Amarr VIII (Oris) - Emperor Family Academy"
  );
  assert.deepEqual(englishNameWarnings(warnings), [], "every uniqueName of build 3772124 has an English name");
  db.close();
});

test("importSde keeps the built name of a station whose planet or moon has a uniqueName without English, and logs those stations once", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  // Variants: Amarr VIII's uniqueName without "en", Griklaeum's with an empty one.
  const planets = uniqueNamePlanets.map((row) => (row._key === 40139403 ? { ...row, uniqueName: { de: "Amarr VIII (Oris)" } } : row));
  const moons = uniqueNameMoons.map((row) => ({ ...row, uniqueName: { de: row.uniqueName.de, en: " " } }));
  const archivePath = writeArchive("eve-sde-import-unique-no-en-", uniqueNameEntries(planets, moons));
  const db = new Database(":memory:");
  migrate(db);

  await importSde(db, { archivePath, archiveUrl: "file://fixture.zip" });

  assert.deepEqual(stationNames(db, [60008494, 60002212, 60008692]), {
    60008494: "Amarr VIII - Emperor Family Academy",
    60002212: "Kor-Azor Prime IV - Moon 1 - Ishukone Corporation Factory",
    60008692: "Kor-Azor Prime II - Kor-Azor Family Bureau"
  });
  assert.deepEqual(englishNameWarnings(warnings), [
    { component: "sde-import", event: "stations_without_english_unique_name", count: 2, station_ids: [60008494, 60002212] }
  ]);
  db.close();
});

test("importSde warns once, naming the file, when mapPlanets.jsonl or mapMoons.jsonl has no row with a uniqueName", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  // A build that dropped the field: the same rows without uniqueName, in every row of the file,
  // also the shared fixture's Uplingur IV rows.
  const withoutUniqueNames = (entries: ZipEntry[], ...files: string[]) =>
    files.reduce(
      (current, file) => replaceEntryRows(current, file, (rows) => (rows as SdeRow[]).map(({ uniqueName: _dropped, ...rest }) => rest)),
      entries
    );

  // Both files: every station gets the built name.
  const both = writeArchive("eve-sde-import-unique-none-", withoutUniqueNames(uniqueNameEntries(), "mapPlanets.jsonl", "mapMoons.jsonl"));
  const db = new Database(":memory:");
  migrate(db);
  const bothLines = await importLogLines(() => importSde(db, { archivePath: both, archiveUrl: "file://fixture.zip" }));
  assert.deepEqual(
    bothLines.map((line) => [line.named_planets, line.named_moons]),
    [[0, 0]]
  );
  assert.deepEqual(stationNames(db, [60008494, 60002212]), {
    60008494: "Amarr VIII - Emperor Family Academy",
    60002212: "Kor-Azor Prime IV - Moon 1 - Ishukone Corporation Factory"
  });
  const bothWarnings = uniqueNamesMissingWarnings(warnings);
  assert.deepEqual(
    bothWarnings.map((warning) => warning.files),
    [["mapPlanets.jsonl", "mapMoons.jsonl"]]
  );
  assert.match(bothWarnings[0].message, /^mapPlanets\.jsonl and mapMoons\.jsonl have no row with a uniqueName/);
  assert.deepEqual(mapFilesMissingWarnings(warnings), [], "both files are there");
  db.close();

  // Only mapMoons.jsonl, prepared on the worker as the scheduler does: the count crosses to the
  // thread that writes and logs, and the planet's station keeps its uniqueName.
  warnings.length = 0;
  const moonsOnly = writeArchive("eve-sde-import-unique-no-moons-", withoutUniqueNames(uniqueNameEntries(), "mapMoons.jsonl"));
  const file = fileDb("eve-sde-import-unique-no-moons-");
  const moonLines = await importLogLines(() =>
    importSde(file.db, { archivePath: moonsOnly, archiveUrl: "file://fixture.zip", prepare: sdeImportWorkerPreparer(file.dbPath) })
  );
  assert.deepEqual(
    moonLines.map((line) => [line.prepared_on, line.named_planets, line.named_moons]),
    [["worker", 3, 0]]
  );
  assert.deepEqual(stationNames(file.db, [60008494, 60002212]), {
    60008494: "Amarr VIII (Oris) - Emperor Family Academy",
    60002212: "Kor-Azor Prime IV - Moon 1 - Ishukone Corporation Factory"
  });
  const moonWarnings = uniqueNamesMissingWarnings(warnings);
  assert.deepEqual(
    moonWarnings.map((warning) => warning.files),
    [["mapMoons.jsonl"]]
  );
  assert.match(moonWarnings[0].message, /^mapMoons\.jsonl has no row with a uniqueName/);
  assert.deepEqual(mapFilesMissingWarnings(warnings), [], "both files are there");
  file.db.close();
});

// An archive without one or both map files, imported over the complete one. The stations of the
// fixture that change are the two on named bodies: Amarr VIII (Oris)'s (a planet) and Griklaeum's
// (a moon). Griklaeum's uniqueName names its planet too, so without mapPlanets.jsonl that station
// keeps its whole name. Of the corporations, only Emperor Family's HQ station name (Amarr VIII
// (Oris)'s) changes.
const namedPlanetStation = "Amarr VIII (Oris) - Emperor Family Academy";
const builtPlanetStation = "Amarr VIII - Emperor Family Academy";
const namedMoonStation = "Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum - Ishukone Corporation Factory";
const builtMoonStation = "Kor-Azor Prime IV - Moon 1 - Ishukone Corporation Factory";
const missingMapFileCases = [
  {
    missing: ["mapPlanets.jsonl", "mapMoons.jsonl"],
    counts: [null, null],
    names: { 60008494: builtPlanetStation, 60002212: builtMoonStation },
    changedStations: [60002212, 60008494],
    changedCorporations: [1000086]
  },
  {
    missing: ["mapPlanets.jsonl"],
    counts: [null, 2],
    names: { 60008494: builtPlanetStation, 60002212: namedMoonStation },
    changedStations: [60008494],
    changedCorporations: [1000086]
  },
  {
    missing: ["mapMoons.jsonl"],
    counts: [3, null],
    names: { 60008494: namedPlanetStation, 60002212: builtMoonStation },
    changedStations: [60002212],
    changedCorporations: []
  }
];

function changedRowKeys(before: SdeDump, after: SdeDump, table: string, key: string): number[] {
  const stored = new Map(before[table]!.map((row) => [row[key] as number, JSON.stringify(row)]));
  return after[table]!.filter((row) => stored.get(row[key] as number) !== JSON.stringify(row)).map((row) => row[key] as number);
}

// The shared fixture carries one named planet and one named moon, as real SDE data always does.
// Without them every test that imports it printed celestial_unique_names_missing: 32 lines per
// test run before they were added.
test("importSde of the shared fixture logs no warning about planet or moon names", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  const db = new Database(":memory:");
  migrate(db);

  const lines = await importLogLines(() =>
    importSde(db, { archivePath: writeArchive("eve-sde-import-quiet-", realSdeEntries()), archiveUrl: "file://fixture.zip" })
  );

  assert.deepEqual(
    lines.map((line) => [line.named_planets, line.named_moons]),
    [[1, 1]]
  );
  assert.deepEqual(uniqueNamesMissingWarnings(warnings), []);
  assert.deepEqual(mapFilesMissingWarnings(warnings), []);
  assert.deepEqual(englishNameWarnings(warnings), []);
  db.close();
});

test("importSde logs both warnings once when one map file is absent and the other has no row with a uniqueName", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  const entries = replaceEntryRows(
    uniqueNameEntries().filter((entry) => entry.name !== "mapPlanets.jsonl"),
    "mapMoons.jsonl",
    (rows) => (rows as SdeRow[]).map(({ uniqueName: _dropped, ...rest }) => rest)
  );
  const db = new Database(":memory:");
  migrate(db);

  const lines = await importLogLines(() =>
    importSde(db, { archivePath: writeArchive("eve-sde-import-absent-and-unnamed-", entries), archiveUrl: "file://fixture.zip" })
  );

  assert.deepEqual(
    lines.map((line) => [line.named_planets, line.named_moons]),
    [[null, 0]]
  );
  assert.deepEqual(
    mapFilesMissingWarnings(warnings).map((warning) => warning.files),
    [["mapPlanets.jsonl"]]
  );
  assert.deepEqual(
    uniqueNamesMissingWarnings(warnings).map((warning) => warning.files),
    [["mapMoons.jsonl"]]
  );
  assert.deepEqual(stationNames(db, [60008494, 60002212]), {
    60008494: "Amarr VIII - Emperor Family Academy",
    60002212: "Kor-Azor Prime IV - Moon 1 - Ishukone Corporation Factory"
  });
  db.close();
});

test("importSde goes on without mapPlanets.jsonl or mapMoons.jsonl, builds the names that file gave, and warns once, naming it", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  const complete = writeArchive("eve-sde-import-map-complete-", uniqueNameEntries());
  // What an import of the complete archive writes over itself: the corporations whose agent flags
  // from the static lists differ from the stored ones (see the same-build test below). An import
  // without a map file writes those rows, the changed station rows, and the corporations whose HQ
  // station name changed (Emperor Family is among the former already).
  const sameBuild = new Database(":memory:");
  migrate(sameBuild);
  await importLogLines(() => importSde(sameBuild, { archivePath: complete, archiveUrl: "file://complete.zip" }));
  const sameBuildPrepared = await prepareSdeImport(await openSdeArchive({ archivePath: complete, archiveUrl: "file://complete.zip" }), sameBuild);
  const sameBuildChanges = sameBuildPrepared.tables.filter((table) => table.upserts.length > 0 || table.deletes.length > 0);
  assert.deepEqual(
    sameBuildChanges.map((table) => table.table),
    ["corporations"]
  );
  const sameBuildCorporations = sameBuildChanges[0]!.upserts.map((row) => row[0] as number);
  sameBuild.close();
  for (const kase of missingMapFileCases) {
    const archivePath = writeArchive(
      "eve-sde-import-map-missing-",
      uniqueNameEntries().filter((entry) => !kase.missing.includes(entry.name))
    );
    for (const onWorker of [false, true]) {
      const what = `without ${kase.missing.join(" and ")}, prepared on the ${onWorker ? "worker" : "calling thread"}`;
      const { db, dbPath } = fileDb("eve-sde-import-map-missing-");
      await importLogLines(() => importSde(db, { archivePath: complete, archiveUrl: "file://complete.zip" }));
      const before = sdeDump(db);
      warnings.length = 0;

      const lines = await importLogLines(() =>
        importSde(db, { archivePath, archiveUrl: "file://fixture.zip", ...(onWorker ? { prepare: sdeImportWorkerPreparer(dbPath) } : {}) })
      );

      assert.deepEqual(
        lines.map((line) => [line.prepared_on, line.named_planets, line.named_moons, line.rows_written, line.rows_deleted]),
        [[onWorker ? "worker" : "calling_thread", ...kase.counts, kase.changedStations.length + new Set([...sameBuildCorporations, ...kase.changedCorporations]).size, 0]],
        what
      );
      assert.deepEqual(
        stationNames(db, uniqueNameStationIds),
        {
          ...kase.names,
          60008692: "Kor-Azor Prime II - Kor-Azor Family Bureau",
          60015187: "Zarzakh - Deathless Custodians - The Fulcrum",
          60003760: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
          60001825: "Josameto VIII - Nugoeihuvi Corporation Publisher"
        },
        what
      );
      // Only those stations, and Emperor Family's HQ station name with Amarr VIII (Oris)'s, change.
      const after = sdeDump(db);
      assert.deepEqual(changedRowKeys(before, after, "stations", "station_id").sort((a, b) => a - b), kase.changedStations, what);
      assert.deepEqual(changedRowKeys(before, after, "corporations", "corp_id"), kase.changedCorporations, what);
      assert.equal(db.prepare("SELECT hq_station_name FROM corporations WHERE corp_id=1000086").pluck().get(), kase.names[60008494], what);
      // The rest of the import ran and is recorded.
      assert.equal(db.prepare("SELECT COUNT(*) FROM stations").pluck().get(), 12, what);
      assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772124, importerVersion: sdeImporterVersion }, what);

      const missingWarnings = mapFilesMissingWarnings(warnings);
      assert.deepEqual(
        missingWarnings.map((warning) => warning.files),
        [kase.missing],
        `${what}: one warning per import, on the thread that writes`
      );
      assert.match(missingWarnings[0].message, new RegExp(`^${kase.missing.join(" and ").replaceAll(".", "\\.")} (is|are) not in the SDE archive`));
      assert.deepEqual(uniqueNamesMissingWarnings(warnings), [], `${what}: the file that is there has its names`);
      db.close();
    }
  }
});

test("importSde still refuses an SDE without any other member it reads, names the member and writes nothing", async () => {
  const required = realSdeEntries()
    .map((entry) => entry.name)
    .filter((name) => !["_sde.jsonl", "mapPlanets.jsonl", "mapMoons.jsonl"].includes(name));
  assert.equal(required.length, 15);
  for (const member of required) {
    await assertEntriesRejectedUntouched(
      realSdeEntries().filter((entry) => entry.name !== member),
      new RegExp(`SDE archive member not found: ${member.replace(".", "\\.")}`)
    );
  }
  // Prepared on the worker, the refusal crosses to the thread that writes, which writes nothing.
  const archivePath = writeArchive("eve-sde-import-no-stations-", realSdeEntries().filter((entry) => entry.name !== "npcStations.jsonl"));
  const { db, dbPath } = fileDb("eve-sde-import-no-stations-");
  await assert.rejects(
    importSde(db, { archivePath, archiveUrl: "file://fixture.zip", prepare: sdeImportWorkerPreparer(dbPath) }),
    /SDE archive member not found: npcStations\.jsonl/
  );
  assert.equal(db.prepare("SELECT COUNT(*) FROM types").pluck().get(), 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM source_imports").pluck().get(), 0);
  db.close();
});

// Only a member the archive does not have is passed over. One it has but cannot read fails the
// import as before: here mapPlanets.jsonl deflated and cut short, which the ZIP reader reports as
// "unexpected end of file". (A malformed JSON line that names uniqueName is skipped and logged, as
// in every member: sde-archive.test.ts.)
test("importSde refuses a mapPlanets.jsonl it cannot read and writes nothing, also on the worker", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  const deflate = (cut: boolean) =>
    uniqueNameEntries().map((entry) =>
      entry.name === "mapPlanets.jsonl" ? { ...entry, deflated: (bytes: Buffer) => (cut ? bytes.subarray(0, Math.floor(bytes.length / 2)) : bytes) } : entry
    );
  // The same entry deflated whole is read: the failure below is the cut, not the deflating.
  const readable = writeArchive("eve-sde-import-map-deflated-", deflate(false));
  const db = new Database(":memory:");
  migrate(db);
  await importLogLines(() => importSde(db, { archivePath: readable, archiveUrl: "file://fixture.zip" }));
  assert.deepEqual(stationNames(db, [60008494]), { 60008494: namedPlanetStation });
  assert.deepEqual(mapFilesMissingWarnings(warnings), []);
  db.close();

  const corrupt = deflate(true);
  await assertEntriesRejectedUntouched(corrupt, /unexpected end of file/);
  const archivePath = writeArchive("eve-sde-import-map-corrupt-", corrupt);
  const file = fileDb("eve-sde-import-map-corrupt-");
  await assert.rejects(
    importSde(file.db, { archivePath, archiveUrl: "file://fixture.zip", prepare: sdeImportWorkerPreparer(file.dbPath) }),
    /^Error: SDE import preparation of .*eve-sde-import-map-corrupt-.*fixture\.zip failed: unexpected end of file$/
  );
  assert.equal(file.db.prepare("SELECT COUNT(*) FROM stations").pluck().get(), 0);
  assert.equal(file.db.prepare("SELECT COUNT(*) FROM source_imports").pluck().get(), 0);
  file.db.close();
});

// The two map files hold 412,864 rows (275 MB unpacked) on build 3772124 and 182 of them carry a
// uniqueName. readJsonl parses every row, so the import must reach them only through the line
// filter (readJsonlLinesContaining).
test("importSde never reads mapPlanets.jsonl or mapMoons.jsonl with the reader that parses every row", async (t) => {
  const parsedInFull: string[] = [];
  const filtered: string[] = [];
  const readJsonl = SdeArchiveReader.prototype.readJsonl;
  const readJsonlLinesContaining = SdeArchiveReader.prototype.readJsonlLinesContaining;
  t.mock.method(SdeArchiveReader.prototype, "readJsonl", function (this: SdeArchiveReader, memberName: string, onRow: (row: unknown) => void) {
    parsedInFull.push(memberName);
    return readJsonl.call(this, memberName, onRow);
  });
  t.mock.method(
    SdeArchiveReader.prototype,
    "readJsonlLinesContaining",
    function (this: SdeArchiveReader, memberName: string, needle: string, onRow: (row: unknown) => void) {
      filtered.push(`${memberName} ${needle}`);
      return readJsonlLinesContaining.call(this, memberName, needle, onRow);
    }
  );
  const archivePath = writeArchive("eve-sde-import-map-readers-", uniqueNameEntries());
  const db = new Database(":memory:");
  migrate(db);

  await importSde(db, { archivePath, archiveUrl: "file://fixture.zip" });

  assert.ok(parsedInFull.includes("npcStations.jsonl"), "the spy sees the members the import parses in full");
  assert.deepEqual(
    parsedInFull.filter((member) => member === "mapPlanets.jsonl" || member === "mapMoons.jsonl"),
    []
  );
  assert.deepEqual(filtered.sort(), ['mapMoons.jsonl "uniqueName"', 'mapPlanets.jsonl "uniqueName"']);
  assert.deepEqual(stationNames(db, [60008494]), { 60008494: "Amarr VIII (Oris) - Emperor Family Academy" });
  db.close();
});

async function assertEntriesRejectedUntouched(entries: ZipEntry[], message: RegExp): Promise<void> {
  const archivePath = writeArchive("eve-sde-import-reject-", entries);
  const db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO blueprint_products(blueprint_type_id, product_type_id, quantity) VALUES (681, 165, 1)").run();
  db.prepare("INSERT INTO blueprint_materials(blueprint_type_id, material_type_id, quantity) VALUES (681, 38, 86)").run();
  db.prepare("INSERT INTO factions(faction_id, name) VALUES (500001, 'Caldari State')").run();
  const before = blueprintTableRows(db);

  await assert.rejects(importSde(db, { archivePath, archiveUrl: "file://fixture.zip" }), message);

  assert.deepEqual(blueprintTableRows(db), before, "blueprint tables must be untouched");
  assert.deepEqual(db.prepare("SELECT * FROM factions").all(), [{ faction_id: 500001, name: "Caldari State" }], "factions untouched");
  assert.equal(db.prepare("SELECT COUNT(*) FROM types").pluck().get(), 0, "nothing else may be written either");
  assert.equal(db.prepare("SELECT COUNT(*) FROM corporations").pluck().get(), 0);
  assert.equal(db.prepare("SELECT COUNT(*) FROM source_imports").pluck().get(), 0);
  db.close();
}

async function assertImportRejectedUntouched(blueprintRows: unknown[], message: RegExp): Promise<void> {
  await assertEntriesRejectedUntouched(realSdeEntries(blueprintRows), message);
}

test("importSde refuses a non-empty blueprints.jsonl that yields no recipe, leaving the database untouched", async () => {
  // A format change that renames the activity: every row still has a _key, none has a
  // manufacturing block. The v1 importer would have emptied both tables here.
  const renamedActivity = realBlueprintRows.map((row) => ({
    ...row,
    activities: Object.fromEntries(
      Object.entries(row.activities).map(([key, value]) => [key === "manufacturing" ? "manufacture" : key, value])
    )
  }));
  await assertImportRejectedUntouched(renamedActivity, /7 rows but none parsed into a manufacturing recipe/);
});

test("importSde refuses a blueprint row without _key (the shape the v1 importer expected)", async () => {
  await assertImportRejectedUntouched(
    [{ blueprintTypeID: 53988, activities: needlejackBlueprintRow.activities }],
    /no positive integer _key/
  );
});

test("importSde refuses a malformed manufacturing material instead of dropping it", async () => {
  const renamedMaterialKey = {
    ...needlejackBlueprintRow,
    activities: {
      manufacturing: {
        ...needlejackBlueprintRow.activities.manufacturing,
        materials: [
          { quantity: 3, type_id: 53977 },
          { quantity: 150, typeID: 30305 }
        ]
      }
    }
  };
  await assertImportRejectedUntouched(
    [realBlueprintRows[0], renamedMaterialKey],
    /manufacturing\.materials entry without a positive integer typeID and quantity/
  );
});

// Both would otherwise reach diffSdeTable, which refuses a blueprint key listed twice with a
// message that names the table and the key but no cause.
test("importSde refuses a duplicated blueprint _key and names the blueprint", async () => {
  await assertImportRejectedUntouched(
    [realBlueprintRows[0], needlejackBlueprintRow, realBlueprintRows[1], needlejackBlueprintRow],
    /blueprint 53988 appears more than once \(duplicate _key\)/
  );
});

test("a blueprint table that would get one key twice aborts; an upsert table keeps the last row", () => {
  const db = new Database(":memory:");
  migrate(db);
  try {
    // parseBlueprintRecipes refuses duplicates first. This is the abort behind it, which the plain
    // INSERTs gave before the import compared rows: a second row for a key must not be dropped.
    assert.throws(
      () => diffSdeTable(db, { table: "blueprint_materials", rows: [[53988, 34, 10], [53988, 35, 4], [53988, 34, 12]] }),
      /^Error: SDE import: blueprint_materials would get the key \(53988, 34\) twice$/
    );
    assert.throws(
      () => diffSdeTable(db, { table: "blueprint_products", rows: [[53988, 53987, 1], [53988, 53987, 1]] }),
      /blueprint_products would get the key \(53988, 53987\) twice/
    );
    // Upsert tables took one upsert after another, so the last row of a key wins.
    const regions = diffSdeTable(db, { table: "regions", rows: [[10000002, "The Forge"], [10000002, "The Forge (renamed)"]] });
    assert.deepEqual(regions.changes.upserts, [[10000002, "The Forge (renamed)"]]);
  } finally {
    db.close();
  }
});

test("importSde refuses a material listed twice in one recipe and names the blueprint", async () => {
  const repeatedMaterial = {
    ...needlejackBlueprintRow,
    activities: {
      manufacturing: {
        ...needlejackBlueprintRow.activities.manufacturing,
        materials: [...needlejackBlueprintRow.activities.manufacturing.materials, { quantity: 50, typeID: 30305 }]
      }
    }
  };
  await assertImportRejectedUntouched(
    [realBlueprintRows[0], repeatedMaterial],
    /blueprint 53988 lists typeID 30305 more than once in manufacturing\.materials/
  );
});

test("importSde with empty blueprints.jsonl does not delete existing blueprint data", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-import-empty-bp-"));
  const archivePath = path.join(tempDir, "fixture-empty-bp.zip");
  fs.writeFileSync(
    archivePath,
    zipBuffer([
      { name: "_sde.jsonl", rows: [{ buildNumber: 9999999, releaseDate: "2026-01-01T00:00:00Z" }] },
      { name: "categories.jsonl", rows: [] },
      { name: "groups.jsonl", rows: [] },
      { name: "types.jsonl", rows: [] },
      { name: "mapSolarSystems.jsonl", rows: [] },
      { name: "npcStations.jsonl", rows: [] },
      { name: "npcCorporations.jsonl", rows: [] },
      { name: "factions.jsonl", rows: realFactionRows },
      { name: "blueprints.jsonl", rows: [] },
      { name: "mapRegions.jsonl", rows: [] },
      { name: "mapConstellations.jsonl", rows: [] },
      { name: "agentTypes.jsonl", rows: [] },
      { name: "npcCorporationDivisions.jsonl", rows: [] },
      { name: "npcCharacters.jsonl", rows: [] },
      { name: "agentsInSpace.jsonl", rows: [] },
      { name: "stationOperations.jsonl", rows: [] },
      { name: "mapPlanets.jsonl", rows: [uplingurPlanetRow] },
      { name: "mapMoons.jsonl", rows: [uplingurMoonRow] }
    ])
  );

  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF");

  // Pre-populate blueprint tables with existing data
  db.prepare("INSERT INTO blueprint_products(blueprint_type_id, product_type_id, quantity) VALUES (100, 101, 1)").run();
  db.prepare("INSERT INTO blueprint_materials(blueprint_type_id, material_type_id, quantity) VALUES (100, 200, 7)").run();

  await importSde(db, { archivePath, archiveUrl: "file://fixture-empty-bp.zip" });

  // Existing data must be preserved — empty parse must not wipe the tables
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM blueprint_products").pluck().get(),
    1,
    "blueprint_products should be untouched after empty-parse import"
  );
  assert.equal(
    db.prepare("SELECT COUNT(*) FROM blueprint_materials").pluck().get(),
    1,
    "blueprint_materials should be untouched after empty-parse import"
  );

  db.close();
});

const failingFetch = (async () => {
  throw new Error("test: no network");
}) as unknown as typeof fetch;

// Production as of build 3772124: the v1 importer recorded its counts without an
// importerVersion, left the blueprint tables empty, and recipes came from bp_manufacture.
function recordV1Import(db: Database.Database): void {
  db.prepare(`
    INSERT INTO source_imports(source, build_number, release_date, archive_url, imported_at, metadata_json)
    VALUES ('ccp-jsonl-sde', 3772124, '2026-12-02T11:06:48Z',
      'https://developers.eveonline.com/static-data/tranquility/eve-online-static-data-3772124-jsonl.zip',
      '2026-12-02T11:35:03.217Z', ?)
  `).run(
    JSON.stringify({
      _key: "sde",
      buildNumber: 3772124,
      releaseDate: "2026-12-02T11:06:48Z",
      counts: { types: 53959, systems: 8490, stations: 5211, corporations: 283, blueprints: 0, regions: 114, constellations: 1184, agentTypes: 13, corpDivisions: 10, agents: 10966 }
    })
  );
}

// The same real rows published under another build number.
function sdeEntriesOfBuild(buildNumber: number): ZipEntry[] {
  return realSdeEntries().map((entry) =>
    entry.name === "_sde.jsonl" ? { name: entry.name, rows: [{ _key: "sde", buildNumber, releaseDate: "2026-12-02T11:06:48Z" }] } : entry
  );
}

// A cache entry under the name downloadArchive gives a build, with a chosen mtime.
function writeCachedArchive(cacheDir: string, build: number, entries: ZipEntry[], mtime: Date): void {
  const archivePath = path.join(cacheDir, `eve-online-static-data-${build}-jsonl.zip`);
  fs.writeFileSync(archivePath, zipBuffer(entries));
  fs.utimesSync(archivePath, mtime, mtime);
}

// Serves `entries` as the download of CCP's latest archive, recording each request's method.
function downloadFetch(entries: ZipEntry[], methods: string[] = []): typeof fetch {
  return (async (_url: string, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    return new Response(new Uint8Array(zipBuffer(entries)));
  }) as unknown as typeof fetch;
}

test("reimportSdeIfImporterChanged heals a database imported by the v1 importer, once", async () => {
  const cacheDir = path.dirname(
    writeArchive("eve-sde-upgrade-", realSdeEntries(), "eve-online-static-data-3772124-jsonl.zip")
  );
  const db = new Database(":memory:");
  migrate(db);
  createLegacyBpManufacture(db);
  recordV1Import(db);
  assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772124, importerVersion: null });
  assert.throws(() => recomputeAndPersist(db), /written by importer version 1, the current importer is version 5/);
  assert.equal(readComputeDirty(db), null);

  const upgrade = await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch });

  assert.ok(upgrade);
  assert.equal(upgrade.previousImporterVersion, null);
  assert.equal(upgrade.importerVersion, sdeImporterVersion);
  assert.equal(upgrade.summary.blueprints, 4);
  assert.deepEqual(getBlueprintRecipe(db, 53988), needlejackRecipe);
  assert.equal(tableExists(db, "bp_manufacture"), false);
  assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772124, importerVersion: sdeImporterVersion });
  assert.ok(readComputeDirty(db), "the re-import must mark the compute generation dirty");
  assert.equal(readKvString(db, "compute_dirty_reason"), "sde-importer-upgrade");
  assert.equal(recomputeAndPersist(db), 0, "recompute runs again once the import is current");

  assert.equal(await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch }), null, "only once");
  db.close();
});

test("a database imported by importer version 2 re-imports once on start and gets its faction names", async () => {
  const cacheDir = path.dirname(
    writeArchive("eve-sde-upgrade-v2-", realSdeEntries(), "eve-online-static-data-3772124-jsonl.zip")
  );
  const db = new Database(":memory:");
  migrate(db);
  // Production after the blueprint fix: importer version 2, recipes imported, no factions table rows.
  db.prepare(`
    INSERT INTO source_imports(source, build_number, release_date, archive_url, imported_at, metadata_json)
    VALUES ('ccp-jsonl-sde', 3772124, '2026-12-02T11:06:48Z',
      'https://developers.eveonline.com/static-data/tranquility/eve-online-static-data-3772124-jsonl.zip',
      '2026-12-03T17:20:11.402Z', ?)
  `).run(
    JSON.stringify({
      _key: "sde",
      buildNumber: 3772124,
      releaseDate: "2026-12-02T11:06:48Z",
      importerVersion: 2,
      counts: { types: 53959, systems: 8490, stations: 5211, corporations: 283, blueprints: 4886, regions: 114, constellations: 1184, agentTypes: 13, corpDivisions: 10, agents: 10966 }
    })
  );
  assert.equal(db.prepare("SELECT COUNT(*) FROM factions").pluck().get(), 0);
  assert.throws(() => recomputeAndPersist(db), /written by importer version 2, the current importer is version 5/);

  const upgrade = await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch });

  assert.equal(upgrade?.previousImporterVersion, 2);
  assert.equal(upgrade?.summary.factions, 4);
  assert.equal(db.prepare("SELECT name FROM factions WHERE faction_id=500001").pluck().get(), "Caldari State");
  assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772124, importerVersion: sdeImporterVersion });
  assert.equal(readKvString(db, "compute_dirty_reason"), "sde-importer-upgrade");
  assert.equal(await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch }), null, "only once");
  db.close();
});

test("a database imported by importer version 3 re-imports once on start and only the misnamed stations change", async () => {
  const archivePath = writeArchive("eve-sde-upgrade-v3-", useOperationNameEntries(), "eve-online-static-data-3772124-jsonl.zip");
  const cacheDir = path.dirname(archivePath);
  const db = new Database(":memory:");
  migrate(db);
  await importSde(db, { archivePath, archiveUrl: "file://fixture.zip" });
  // Production after the faction import: importer version 3 wrote every name with the operation.
  const v3Names: Record<number, string> = {
    60003454: "Maurasi VIII - Moon 14 - Caldari Business Tribunal Tribunal",
    60006922: "Somouh IX - Moon 1 - HZO Refinery Refinery",
    60015211: "Kanta IV - Royal Amarr Institute School"
  };
  for (const [id, name] of Object.entries(v3Names)) db.prepare("UPDATE stations SET name=? WHERE station_id=?").run(name, Number(id));
  db.prepare("UPDATE corporations SET hq_station_name=? WHERE corp_id=1000033").run(v3Names[60003454]);
  db.prepare("UPDATE source_imports SET metadata_json=json_set(metadata_json, '$.importerVersion', 3) WHERE source='ccp-jsonl-sde'").run();
  assert.throws(() => recomputeAndPersist(db), /written by importer version 3, the current importer is version 5/);

  const reader = await openSdeArchive({ archivePath, archiveUrl: "file://fixture.zip" });
  const prepared = await prepareSdeImport(reader, db);
  assert.deepEqual(prepared.tables.find((table) => table.table === "stations")?.upserts.map((row) => row[0]), [60003454, 60006922, 60015211]);
  assert.ok(prepared.tables.find((table) => table.table === "corporations")?.upserts.some((row) => row[0] === 1000033));

  const upgrade = await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch });

  assert.equal(upgrade?.previousImporterVersion, 3);
  assert.deepEqual(stationNames(db, [60003454, 60006922, 60015211]), {
    60003454: "Maurasi VIII - Moon 14 - Caldari Business Tribunal",
    60006922: "Somouh IX - Moon 1 - HZO Refinery",
    60015211: "Kanta IV - Royal Amarr Institute"
  });
  assert.equal(
    db.prepare("SELECT hq_station_name FROM corporations WHERE corp_id=1000033").pluck().get(),
    "Maurasi VIII - Moon 14 - Caldari Business Tribunal"
  );
  assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772124, importerVersion: sdeImporterVersion });
  assert.equal(readKvString(db, "compute_dirty_reason"), "sde-importer-upgrade");
  assert.equal(await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch }), null, "only once");
  db.close();
});

test("a database imported by importer version 4 re-imports once on start and only the stations on named planets and moons change", async () => {
  const archivePath = writeArchive("eve-sde-upgrade-v4-", uniqueNameEntries(), "eve-online-static-data-3772124-jsonl.zip");
  const cacheDir = path.dirname(archivePath);
  const db = new Database(":memory:");
  migrate(db);
  await importSde(db, { archivePath, archiveUrl: "file://fixture.zip" });
  // Production after importer version 4: the place built from the system and the indexes.
  const v4Names: Record<number, string> = {
    60008494: "Amarr VIII - Emperor Family Academy",
    60002212: "Kor-Azor Prime IV - Moon 1 - Ishukone Corporation Factory"
  };
  for (const [id, name] of Object.entries(v4Names)) db.prepare("UPDATE stations SET name=? WHERE station_id=?").run(name, Number(id));
  db.prepare("UPDATE corporations SET hq_station_name=? WHERE corp_id=1000086").run(v4Names[60008494]);
  db.prepare("UPDATE source_imports SET metadata_json=json_set(metadata_json, '$.importerVersion', 4) WHERE source='ccp-jsonl-sde'").run();
  assert.throws(() => recomputeAndPersist(db), /written by importer version 4, the current importer is version 5/);

  const reader = await openSdeArchive({ archivePath, archiveUrl: "file://fixture.zip" });
  const prepared = await prepareSdeImport(reader, db);
  assert.deepEqual(prepared.tables.find((table) => table.table === "stations")?.upserts.map((row) => row[0]), [60008494, 60002212]);
  assert.ok(prepared.tables.find((table) => table.table === "corporations")?.upserts.some((row) => row[0] === 1000086));

  const upgrade = await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch });

  assert.equal(upgrade?.previousImporterVersion, 4);
  assert.deepEqual(stationNames(db, uniqueNameStationIds), {
    60008494: "Amarr VIII (Oris) - Emperor Family Academy",
    60002212: "Kor-Azor Prime IV (Eclipticum) - Moon Griklaeum - Ishukone Corporation Factory",
    60008692: "Kor-Azor Prime II - Kor-Azor Family Bureau",
    60015187: "Zarzakh - Deathless Custodians - The Fulcrum",
    60003760: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
    60001825: "Josameto VIII - Nugoeihuvi Corporation Publisher"
  });
  assert.equal(
    db.prepare("SELECT hq_station_name FROM corporations WHERE corp_id=1000086").pluck().get(),
    "Amarr VIII (Oris) - Emperor Family Academy"
  );
  assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772124, importerVersion: sdeImporterVersion });
  assert.equal(readKvString(db, "compute_dirty_reason"), "sde-importer-upgrade");
  assert.equal(await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch }), null, "only once");
  db.close();
});

test("reimportSdeIfImporterChanged re-imports the recorded build, not the cached archive with the newest mtime", async () => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-upgrade-pick-"));
  writeCachedArchive(cacheDir, 3772124, realSdeEntries(), new Date("2026-12-02T11:35:00Z"));
  // A later build, newer on disk: say a refresh downloaded it and its import failed.
  writeCachedArchive(cacheDir, 3772200, sdeEntriesOfBuild(3772200), new Date("2026-12-03T11:35:00Z"));
  const db = new Database(":memory:");
  migrate(db);
  recordV1Import(db);

  const upgrade = await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch });

  assert.ok(upgrade);
  assert.match(upgrade.summary.source, /eve-online-static-data-3772124-jsonl\.zip$/);
  assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772124, importerVersion: sdeImporterVersion });
  db.close();
});

test("reimportSdeIfImporterChanged warns and downloads the latest archive when the recorded build is not cached", async (t) => {
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-upgrade-missing-"));
  // Only an older build is cached, and it is the newest file on disk.
  writeCachedArchive(cacheDir, 3766037, sdeEntriesOfBuild(3766037), new Date());
  const db = new Database(":memory:");
  migrate(db);
  recordV1Import(db);
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  const methods: string[] = [];

  const upgrade = await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: downloadFetch(sdeEntriesOfBuild(3772200), methods) });

  assert.ok(upgrade);
  assert.deepEqual(methods, ["GET"], "one download");
  assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772200, importerVersion: sdeImporterVersion });
  assert.ok(fs.existsSync(path.join(cacheDir, "eve-online-static-data-3772200-jsonl.zip")), "the download is cached under its build");
  const missing = warnings
    .filter((line) => line.includes('"recorded_archive_missing"'))
    .map((line) => JSON.parse(line) as { build: number; message: string });
  assert.equal(missing.length, 1);
  assert.equal(missing[0].build, 3772124);
  assert.match(missing[0].message, /no cached archive for the recorded SDE build 3772124 at .*; downloading the latest archive/);
  db.close();
});

test("reimportSdeIfImporterChanged refuses an archive older than the recorded build and writes nothing", async (t) => {
  t.mock.method(console, "warn", () => {});
  const db = new Database(":memory:");
  migrate(db);
  createLegacyBpManufacture(db);
  recordV1Import(db);
  const assertUntouched = (): void => {
    assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772124, importerVersion: null });
    assert.equal(tableExists(db, "bp_manufacture"), true);
    assert.deepEqual(blueprintTableRows(db), { products: [], materials: [] });
    assert.equal(db.prepare("SELECT COUNT(*) FROM types").pluck().get(), 0);
    assert.equal(readComputeDirty(db), null);
  };

  // The recorded build is not cached and the download (CCP's latest, or an SDE_JSONL_URL
  // mirror) is an older build.
  const emptyCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-upgrade-older-"));
  await assert.rejects(
    reimportSdeIfImporterChanged(db, { cacheDir: emptyCacheDir, fetchImpl: downloadFetch(sdeEntriesOfBuild(3766037)) }),
    /is build 3766037, older than the imported build 3772124; refusing to move to an older SDE/
  );
  assertUntouched();

  // A file under the recorded build's name whose archive carries no build number.
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-upgrade-nobuild-"));
  writeCachedArchive(cacheDir, 3772124, realSdeEntries().filter((entry) => entry.name !== "_sde.jsonl"), new Date());
  await assert.rejects(
    reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch }),
    /has no build number; refusing to replace the imported build 3772124/
  );
  assertUntouched();
  db.close();
});

test("reimportSdeIfImporterChanged leaves a database without an SDE import to the startup warmup", async () => {
  const emptyCacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-upgrade-empty-"));
  const db = new Database(":memory:");
  migrate(db);
  // Any import attempt would fail: no cached archive and no network.
  assert.equal(await reimportSdeIfImporterChanged(db, { cacheDir: emptyCacheDir, fetchImpl: failingFetch }), null);
  assert.equal(readComputeDirty(db), null);
  db.close();
});

test("index.ts re-imports a stale SDE before the scheduler and the HTTP server start", () => {
  const indexTs = fs.readFileSync(path.resolve("server/src/index.ts"), "utf8");
  const reimport = indexTs.indexOf("await reimportSdeIfImporterChanged(db)");
  assert.ok(reimport > 0, "index.ts must await reimportSdeIfImporterChanged(db)");
  assert.ok(reimport < indexTs.indexOf("startScheduler(db"), "before the scheduler (startup warmup, debounced recompute)");
  assert.ok(reimport < indexTs.indexOf("app.listen("), "before the HTTP server serves live offer calculations");
});

// -- Writing only what changed: the prepared import, the worker, and the single write transaction --

/** Every table the SDE import writes, with its primary key. */
const sdeTableKeys: Record<string, string> = {
  types: "type_id",
  regions: "region_id",
  constellations: "constellation_id",
  systems: "system_id",
  stations: "station_id",
  corporations: "corp_id",
  factions: "faction_id",
  blueprint_products: "blueprint_type_id, product_type_id",
  blueprint_materials: "blueprint_type_id, material_type_id",
  npc_agent_types: "agent_type_id",
  npc_corp_divisions: "division_id",
  npc_agents: "agent_id"
};
const replacedSdeTables = new Set(["blueprint_products", "blueprint_materials"]);

type SdeDump = Record<string, Array<Record<string, unknown>>>;

function sdeDump(db: Database.Database): SdeDump {
  const dump: SdeDump = {};
  for (const [table, key] of Object.entries(sdeTableKeys)) {
    dump[table] = db.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all() as Array<Record<string, unknown>>;
  }
  return dump;
}

function sourceImportRow(db: Database.Database): Record<string, unknown> | undefined {
  return db.prepare("SELECT * FROM source_imports WHERE source='ccp-jsonl-sde'").get() as Record<string, unknown> | undefined;
}

/**
 * The tables as the importer before 2026-12-04 left them after importing `next` over `previous`:
 * it upserted every row of the archive (a row CCP dropped kept its stored values) and replaced the
 * blueprint tables. `fresh` is `next` imported into an empty database.
 */
function rewriteResult(previous: SdeDump, fresh: SdeDump): SdeDump {
  const result: SdeDump = {};
  for (const [table, key] of Object.entries(sdeTableKeys)) {
    if (replacedSdeTables.has(table)) {
      result[table] = fresh[table]!;
      continue;
    }
    const keyOf = (row: Record<string, unknown>) => key.split(", ").map((column) => String(row[column])).join("/");
    const freshKeys = new Set(fresh[table]!.map(keyOf));
    const kept = previous[table]!.filter((row) => !freshKeys.has(keyOf(row)));
    const keyColumn = key.split(", ")[0]!;
    result[table] = [...fresh[table]!, ...kept].sort((a, b) => Number(a[keyColumn]) - Number(b[keyColumn]));
  }
  return result;
}

function replaceEntryRows(entries: ZipEntry[], name: string, rows: (current: unknown[]) => unknown[]): ZipEntry[] {
  return entries.map((entry) => (entry.name === name ? { name, rows: rows(entry.rows) } : entry));
}

type SdeRow = Record<string, unknown>;

/**
 * A later build of the fixture: a type renamed and one added (Pyerite, a real row), a type CCP
 * dropped (Clone Grade Beta), Perimeter's security status changed (variant), a blueprint dropped
 * (Corax Navy Issue) and a material quantity changed (variant), and an agent moved to level 5
 * (variant). Build 3772125 does not exist; the rows otherwise are build 3772124's.
 */
function laterBuildEntries(build = 3772125): ZipEntry[] {
  let entries = sdeEntriesOfBuild(build);
  entries = replaceEntryRows(entries, "types.jsonl", (rows) => [
    ...(rows as SdeRow[])
      .filter((row) => row._key !== 165)
      .map((row) => (row._key === 34 ? { ...row, name: { de: "Tritanium", en: "Tritanium (renamed)" } } : row)),
    {"_key": 35, "basePrice": 8.0, "groupID": 18, "iconID": 400, "marketGroupID": 1857, "name": {"de": "Pyerit", "en": "Pyerite"}, "packagedVolume": 0.01, "portionSize": 1, "published": true, "volume": 0.01}
  ]);
  entries = replaceEntryRows(entries, "mapSolarSystems.jsonl", (rows) =>
    (rows as SdeRow[]).map((row) => (row._key === 30000144 ? { ...row, securityStatus: 0.449 } : row))
  );
  entries = replaceEntryRows(entries, "blueprints.jsonl", (rows) =>
    (rows as SdeRow[])
      .filter((row) => row._key !== 91860)
      .map((row) =>
        row._key === 681
          ? {"_key": 681, "activities": {"copying": {"time": 480}, "manufacturing": {"materials": [{"quantity": 87, "typeID": 38}], "products": [{"quantity": 1, "typeID": 165}], "time": 600}, "research_material": {"time": 210}, "research_time": {"time": 210}}, "maxProductionLimit": 300}
          : row
      )
  );
  entries = replaceEntryRows(entries, "npcCharacters.jsonl", (rows) =>
    (rows as SdeRow[]).map((row) =>
      row._key === 3012068 ? { ...row, agent: { agentTypeID: 2, divisionID: 24, isLocator: true, level: 5 } } : row
    )
  );
  return entries;
}

/** Captures the importer's sde_imported log lines while `body` runs. */
async function importLogLines(body: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const lines: Array<Record<string, unknown>> = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    const text = String(args[0]);
    if (text.includes('"event":"sde_imported"')) lines.push(JSON.parse(text) as Record<string, unknown>);
    else original(...args);
  };
  try {
    await body();
  } finally {
    console.log = original;
  }
  return lines;
}

test("importSde of a later build writes only the rows that changed and leaves every table as a full rewrite did", async () => {
  const buildA = writeArchive("eve-sde-diff-a-", realSdeEntries());
  const buildB = writeArchive("eve-sde-diff-b-", laterBuildEntries());
  const fresh = new Database(":memory:");
  migrate(fresh);
  await importSde(fresh, { archivePath: buildB, archiveUrl: "file://b.zip" });
  const db = new Database(":memory:");
  migrate(db);
  await importSde(db, { archivePath: buildA, archiveUrl: "file://a.zip" });
  const afterA = sdeDump(db);

  const reader = await openSdeArchive({ archivePath: buildB, archiveUrl: "file://b.zip" });
  const prepared = await prepareSdeImport(reader, db);
  const changed = Object.fromEntries(
    prepared.tables
      .filter((table) => table.upserts.length > 0 || table.deletes.length > 0)
      .map((table) => [
        table.table,
        {
          upserts: table.upserts.map((row) => row.slice(0, replacedSdeTables.has(table.table) ? 2 : 1)),
          deletes: [...table.deletes].sort((a, b) => Number(a[0]) - Number(b[0]) || Number(a[1]) - Number(b[1]))
        }
      ])
  );
  assert.deepEqual(changed, {
    types: { upserts: [[34], [35]], deletes: [] },
    systems: { upserts: [[30000144]], deletes: [] },
    // Caldari Navy's headquarters is in Perimeter. Nugoeihuvi and Sisters of EVE are written on
    // every import: their agent flags from the static lists differ from the ones the stored agents
    // give them, which applySdeImport sets back in the same transaction.
    corporations: { upserts: [[1000035], [1000130], [1000017]], deletes: [] },
    blueprint_products: { upserts: [], deletes: [[91860, 91857]] },
    blueprint_materials: {
      upserts: [[681, 38]],
      deletes: [[91860, 34], [91860, 35], [91860, 36], [91860, 37], [91860, 38], [91860, 39], [91860, 40], [91860, 57478], [91860, 57486]]
    },
    npc_agents: { upserts: [[3012068]], deletes: [] }
  });

  const [line] = await importLogLines(() => importSde(db, { archivePath: buildB, archiveUrl: "file://b.zip" }));
  assert.equal(line?.rows_written, 8);
  assert.equal(line?.rows_deleted, 10);
  assert.equal(line?.prepared_on, "calling_thread");
  assert.deepEqual(sdeDump(db), rewriteResult(afterA, sdeDump(fresh)));
  assert.equal(
    db.prepare("SELECT name FROM types WHERE type_id=165").pluck().get(),
    "Clone Grade Beta",
    "a type CCP dropped keeps its row, as it did when every row was upserted"
  );
  assert.equal(readSdeImportRecord(db)?.buildNumber, 3772125);
  fresh.close();
  db.close();
});

test("importSde of the build already imported changes no SDE row and still records the import", async () => {
  const archivePath = writeArchive("eve-sde-same-", realSdeEntries());
  const db = new Database(":memory:");
  migrate(db);
  await importSde(db, { archivePath, archiveUrl: "file://fixture.zip" });
  const before = sdeDump(db);
  const recordedBefore = sourceImportRow(db);
  await new Promise((resolve) => setTimeout(resolve, 5));

  const reader = await openSdeArchive({ archivePath, archiveUrl: "file://fixture.zip" });
  const prepared = await prepareSdeImport(reader, db);
  // Only the two corporations whose static agent flags differ from their stored, agent-derived
  // ones (see the later-build test); on production build 3772124 there are none.
  assert.deepEqual(
    prepared.tables.filter((table) => table.upserts.length > 0 || table.deletes.length > 0).map((table) => [table.table, table.upserts.map((row) => row[0])]),
    [["corporations", [1000130, 1000017]]]
  );
  const [line] = await importLogLines(() => importSde(db, { archivePath, archiveUrl: "file://fixture.zip" }));

  assert.equal(line?.rows_written, 2);
  assert.equal(line?.rows_deleted, 0);
  assert.deepEqual(sdeDump(db), before);
  const recordedAfter = sourceImportRow(db);
  assert.notEqual(recordedAfter?.imported_at, recordedBefore?.imported_at, "the import is recorded again");
  assert.equal(recordedAfter?.metadata_json, recordedBefore?.metadata_json);
  db.close();
});

function fileDb(prefix: string): { db: Database.Database; dbPath: string } {
  const dbPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), prefix)), "lp.db");
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  migrate(db);
  return { db, dbPath };
}

test("an SDE import prepared on a worker thread writes the same tables as one prepared on the calling thread", async () => {
  const buildA = writeArchive("eve-sde-worker-a-", realSdeEntries());
  const buildB = writeArchive("eve-sde-worker-b-", laterBuildEntries());
  const onWorker = fileDb("eve-sde-worker-");
  const inProcess = fileDb("eve-sde-inprocess-");
  const prepare = sdeImportWorkerPreparer(onWorker.dbPath);
  for (const archivePath of [buildA, buildB]) {
    const [line] = await importLogLines(() => importSde(onWorker.db, { archivePath, archiveUrl: "file://fixture.zip", prepare }));
    assert.equal(line?.prepared_on, "worker");
    await importSde(inProcess.db, { archivePath, archiveUrl: "file://fixture.zip" });
  }
  assert.deepEqual(sdeDump(onWorker.db), sdeDump(inProcess.db));
  const { imported_at: _workerAt, ...workerRecord } = sourceImportRow(onWorker.db)!;
  const { imported_at: _inProcessAt, ...inProcessRecord } = sourceImportRow(inProcess.db)!;
  assert.deepEqual(workerRecord, inProcessRecord);
  onWorker.db.close();
  inProcess.db.close();
});

test("the SDE import worker reads without the write lock, so a writer holding it never waits for the worker", async () => {
  const archivePath = writeArchive("eve-sde-lock-", realSdeEntries());
  const { db, dbPath } = fileDb("eve-sde-lock-");
  const writer = new Database(dbPath);
  writer.exec("BEGIN IMMEDIATE");
  writer.prepare("INSERT INTO kv(key, value) VALUES ('harness', 'held')").run();
  try {
    const reader = await openSdeArchive({ archivePath, archiveUrl: "file://fixture.zip" });
    const started = Date.now();
    const prepared = await sdeImportWorkerPreparer(dbPath)(reader);
    assert.ok(Date.now() - started < 5000, "the worker never waited out a busy timeout");
    assert.equal(prepared.comparedWithImportAt, null);
    assert.ok(prepared.tables.some((table) => table.table === "types" && table.upserts.length === 5));
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
  db.close();
});

/**
 * Holds the write lock of the database at `dbPath` from a worker thread with its own connection,
 * as the recompute worker or a CLI command does: BEGIN IMMEDIATE and one write, then COMMIT
 * `holdMs` later. Resolves once the lock is held. The worker releases it on its own clock, so the
 * main thread can block meanwhile; `released` resolves once it has committed and exited.
 */
async function holdWriteLock(dbPath: string, holdMs: number): Promise<{ released: Promise<void> }> {
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     const Database = require(workerData.driver);
     const db = new Database(workerData.dbPath);
     db.exec("BEGIN IMMEDIATE");
     db.prepare("INSERT INTO kv(key, value) VALUES ('lock-holder', 'committed')").run();
     parentPort.postMessage("locked");
     Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.holdMs);
     db.exec("COMMIT");
     db.close();`,
    { eval: true, workerData: { driver: createRequire(import.meta.url).resolve("better-sqlite3"), dbPath, holdMs } }
  );
  const exited = once(worker, "exit");
  await once(worker, "message");
  return {
    released: exited.then(([code]) => {
      if (code !== 0) throw new Error(`the worker holding the write lock exited with ${String(code)}`);
    })
  };
}

test("applySdeImport waits for a write lock another connection holds instead of failing with SQLITE_BUSY", async () => {
  const buildA = writeArchive("eve-sde-wait-a-", realSdeEntries());
  const buildB = writeArchive("eve-sde-wait-b-", laterBuildEntries());
  const { db, dbPath } = fileDb("eve-sde-wait-");
  db.pragma("busy_timeout = 5000"); // the app connection's (configureConnection)
  await importSde(db, { archivePath: buildA, archiveUrl: "file://a.zip" });
  const reader = await openSdeArchive({ archivePath: buildB, archiveUrl: "file://b.zip" });
  const prepared = await prepareSdeImport(reader, db);

  // The write transaction's first statement reads source_imports. Begun deferred, it would take a
  // read snapshot there, and its first write would then fail at once with SQLITE_BUSY instead of
  // waiting in busy_timeout.
  const holder = await holdWriteLock(dbPath, 400);
  const started = performance.now();
  const applied = applySdeImport(db, prepared, reader);
  const waitedMs = performance.now() - started;
  await holder.released;

  assert.ok(waitedMs >= 100, `the write waited for the lock (${Math.round(waitedMs)} ms)`);
  assert.equal(applied.rowsWritten, 8);
  assert.equal(readSdeImportRecord(db)?.buildNumber, 3772125);
  assert.equal(db.prepare("SELECT name FROM types WHERE type_id=34").pluck().get(), "Tritanium (renamed)");
  assert.equal(db.prepare("SELECT value FROM kv WHERE key='lock-holder'").pluck().get(), "committed", "the other writer's commit stands");
  db.close();
});

test("an SDE import that fails midway through its write leaves every table and the source_imports row as they were", async () => {
  const buildA = writeArchive("eve-sde-midway-a-", realSdeEntries());
  // Build B plus a station in a solar system mapSolarSystems.jsonl lacks (variant): the types and
  // systems are written before the stations, whose foreign key then fails.
  const broken = replaceEntryRows(laterBuildEntries(), "npcStations.jsonl", (rows) =>
    (rows as SdeRow[]).map((row) => (row._key === 60003760 ? { ...row, solarSystemID: 30009999 } : row))
  );
  const buildBroken = writeArchive("eve-sde-midway-b-", broken);
  for (const onWorker of [false, true]) {
    const { db, dbPath } = fileDb("eve-sde-midway-");
    await importSde(db, { archivePath: buildA, archiveUrl: "file://a.zip" });
    const before = sdeDump(db);
    const recordedBefore = sourceImportRow(db);

    await assert.rejects(
      importSde(db, {
        archivePath: buildBroken,
        archiveUrl: "file://broken.zip",
        ...(onWorker ? { prepare: sdeImportWorkerPreparer(dbPath) } : {})
      }),
      /FOREIGN KEY constraint failed/
    );

    assert.deepEqual(sdeDump(db), before, "Tritanium keeps its name and Pyerite is not there");
    assert.deepEqual(sourceImportRow(db), recordedBefore);
    db.close();
  }
});

test("an SDE import whose worker fails writes nothing and names the archive", async () => {
  const buildA = writeArchive("eve-sde-workerfail-a-", realSdeEntries());
  const buildB = writeArchive("eve-sde-workerfail-b-", laterBuildEntries());
  const { db, dbPath } = fileDb("eve-sde-workerfail-");
  await importSde(db, { archivePath: buildA, archiveUrl: "file://a.zip" });
  const before = sdeDump(db);
  const recordedBefore = sourceImportRow(db);

  await assert.rejects(
    importSde(db, { archivePath: buildB, archiveUrl: "file://b.zip", prepare: sdeImportWorkerPreparer(dbPath, { failWith: "test: worker failed" }) }),
    (error: Error) => error.message.includes(buildB) && error.message.includes("test: worker failed")
  );
  assert.deepEqual(sdeDump(db), before);
  assert.deepEqual(sourceImportRow(db), recordedBefore);
  db.close();
});

test("applySdeImport refuses an import prepared before another SDE import was recorded, and importSde prepares again", async (t) => {
  const buildA = writeArchive("eve-sde-race-a-", realSdeEntries());
  const buildB = writeArchive("eve-sde-race-b-", laterBuildEntries());
  const buildC = writeArchive("eve-sde-race-c-", sdeEntriesOfBuild(3772126));
  const db = new Database(":memory:");
  migrate(db);
  await importSde(db, { archivePath: buildA, archiveUrl: "file://a.zip" });

  // Prepared against build A; build B is recorded before it is written.
  const readerC = await openSdeArchive({ archivePath: buildC, archiveUrl: "file://c.zip" });
  const stale = await prepareSdeImport(readerC, db);
  await importSde(db, { archivePath: buildB, archiveUrl: "file://b.zip" });
  const afterB = sdeDump(db);
  assert.throws(() => applySdeImport(db, stale, readerC), SdeImportOutdatedError);
  assert.deepEqual(sdeDump(db), afterB, "nothing was written");
  assert.equal(readSdeImportRecord(db)?.buildNumber, 3772125);

  // importSde meets the same race (another process records an import while it prepares) and
  // prepares once more against the tables as they are then.
  const warn = t.mock.method(console, "warn", () => undefined);
  let first = true;
  const racingPrepare: SdeImportPreparer = async (reader) => {
    const prepared = await prepareSdeImport(reader, db);
    if (first) {
      first = false;
      await importSde(db, { archivePath: buildB, archiveUrl: "file://b.zip" });
    }
    return prepared;
  };
  const db2Before = sdeDump(db);
  await importSde(db, { archivePath: buildC, archiveUrl: "file://c.zip", prepare: racingPrepare });
  const warnings = warn.mock.calls.map((call) => String(call.arguments[0])).filter((text) => text.includes("sde_import_reprepared"));
  assert.equal(warnings.length, 1);
  assert.equal(readSdeImportRecord(db)?.buildNumber, 3772126);
  assert.equal(
    db.prepare("SELECT name FROM types WHERE type_id=34").pluck().get(),
    "Tritanium",
    "the second prepare saw build B's rename and wrote build C's name back"
  );
  assert.notDeepEqual(sdeDump(db), db2Before);
  db.close();
});

// celestial_map_files_missing comes from the counts the prepare step returns, and importSde logs it
// after the commit from the last prepare only: an import that prepares twice logs it once.
test("importSde logs celestial_map_files_missing once when it prepares again after another import was recorded", async (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const buildA = writeArchive("eve-sde-race-map-a-", realSdeEntries());
  const buildB = writeArchive("eve-sde-race-map-b-", laterBuildEntries());
  const buildC = writeArchive("eve-sde-race-map-c-", sdeEntriesOfBuild(3772126).filter((entry) => entry.name !== "mapMoons.jsonl"));
  const db = new Database(":memory:");
  migrate(db);
  await importSde(db, { archivePath: buildA, archiveUrl: "file://a.zip" });
  warn.mock.resetCalls();

  let prepares = 0;
  const racingPrepare: SdeImportPreparer = async (reader) => {
    const prepared = await prepareSdeImport(reader, db);
    prepares += 1;
    if (prepares === 1) await importSde(db, { archivePath: buildB, archiveUrl: "file://b.zip" });
    return prepared;
  };
  const lines = await importLogLines(() => importSde(db, { archivePath: buildC, archiveUrl: "file://c.zip", prepare: racingPrepare }));

  assert.equal(prepares, 2);
  const warnings = warn.mock.calls.map((call) => String(call.arguments[0]));
  assert.equal(warnings.filter((text) => text.includes("sde_import_reprepared")).length, 1);
  assert.deepEqual(
    mapFilesMissingWarnings(warnings).map((warning) => warning.files),
    [["mapMoons.jsonl"]]
  );
  // Build B's import, run during the first prepare, then build C's.
  assert.deepEqual(
    lines.map((line) => [line.build, line.named_planets, line.named_moons]),
    [
      [3772125, 1, 1],
      [3772126, 1, null]
    ]
  );
  assert.equal(readSdeImportRecord(db)?.buildNumber, 3772126);
  db.close();
});

test("the scheduler's SDE jobs prepare on a worker thread: the 12:03 check (also run by the catch-up) and the warmup import", async () => {
  const archivePath = writeArchive("eve-sde-scheduler-", realSdeEntries());
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-scheduler-cache-"));
  // The HEAD fails, so the check cannot tell the remote build and imports the archive given.
  const archive = { archivePath, archiveUrl: "file://fixture.zip", fetchImpl: failingFetch, cacheDir };

  const warmup = fileDb("eve-sde-scheduler-warmup-");
  const warmupLines = await importLogLines(() => schedulerSdeJobs(warmup.db, warmup.dbPath, {}, archive).warmupImport(warmup.db));
  assert.deepEqual(
    warmupLines.map((line) => line.prepared_on),
    ["worker"]
  );

  const scheduled = fileDb("eve-sde-scheduler-refresh-");
  const changed: string[] = [];
  const jobs = schedulerSdeJobs(scheduled.db, scheduled.dbPath, { computeInputsChanged: (source) => changed.push(source) }, archive);
  let imported: boolean | undefined;
  const refreshLines = await importLogLines(async () => {
    imported = (await jobs.refreshJob()).imported;
  });
  assert.deepEqual(
    refreshLines.map((line) => line.prepared_on),
    ["worker"]
  );
  assert.equal(imported, true);
  assert.equal(readSdeRefreshStatus(scheduled.db)?.outcome, "imported", "the run is recorded in kv sde_refresh_status");
  assert.deepEqual(changed, ["sde-refresh"]);
  assert.deepEqual(sdeDump(scheduled.db), sdeDump(warmup.db));
  warmup.db.close();
  scheduled.db.close();
});

test("startScheduler prepares its SDE imports on a worker thread: the warmup import, the catch-up's SDE check and the 12:03 check", async () => {
  const archivePath = writeArchive("eve-sde-start-scheduler-", realSdeEntries());
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-start-scheduler-cache-"));
  const lockRoot = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-start-scheduler-locks-"));
  const { db, dbPath } = fileDb("eve-sde-start-scheduler-");
  // The cron tasks are recorded instead of scheduled: no timer starts, and the test runs a job by
  // calling what node-cron would call at its slot.
  const slots = new Map<string, () => unknown>();
  const stopped: string[] = [];
  const schedule: CronScheduleFn = (_expression, task, options) => {
    const job = String(options.name);
    slots.set(job, () => task({ date: new Date() } as TaskContext));
    return { on: () => undefined, stop: () => stopped.push(job), destroy: () => undefined } as unknown as CronTask;
  };
  // Every fetcher's lock and the backup's are held, so the warmup's fetches and the catch-up's
  // fetchers and backup skip with refresh_lock_busy instead of calling ESI or writing a backup.
  const held: RefreshLockHandle[] = [];
  for (const job of [...fetcherSchedule.map((entry) => entry.job), "snapshot"]) {
    const lock = await tryAcquireRefreshLock({ job: "test:hold", lockDir: jobLockDir(lockRoot, job), heartbeatMs: 0 });
    assert.ok(lock.acquired, `the test holds the ${job} lock`);
    held.push(lock.lock);
  }
  const events: Array<Record<string, unknown>> = [];
  const logger = {
    write(entry: Record<string, unknown>) {
      events.push(entry);
    }
  };
  // The HEAD fails, so each SDE check cannot tell CCP's build and imports the archive given.
  const sdeArchive = { archivePath, archiveUrl: "file://fixture.zip", fetchImpl: failingFetch, cacheDir };
  const changed: string[] = [];
  const hooks = { recompute: async () => 0, computeInputsChanged: (source: string) => changed.push(source) };

  let scheduler: ReturnType<typeof startScheduler> | undefined;
  try {
    // The warmup starts with the scheduler; the database has no SDE import yet.
    const warmupLines = await importLogLines(async () => {
      scheduler = startScheduler(db, dbPath, hooks, { lockRoot, logger, schedule, sdeArchive });
      await scheduler.waitForIdle();
    });
    // The hourly catch-up finds the SDE check never ran; the 12:03 job then runs it again.
    const catchUpLines = await importLogLines(async () => slots.get("fetcher-catch-up")!());
    const scheduledLines = await importLogLines(async () => slots.get("sde-refresh")!());

    assert.deepEqual(
      { warmup: warmupLines.map((line) => line.prepared_on), catchUp: catchUpLines.map((line) => line.prepared_on), scheduled: scheduledLines.map((line) => line.prepared_on) },
      { warmup: ["worker"], catchUp: ["worker"], scheduled: ["worker"] }
    );
    assert.deepEqual(events.filter((event) => event.event === "failure"), []);
    assert.deepEqual(
      events.filter((event) => event.event === "warmup_skip").map((event) => event.fetcher),
      ["esi-lp", "esi-prices-cold", "esi-adjusted-prices", "esi-history"]
    );
    assert.deepEqual(
      events.filter((event) => event.event === "catch_up_skip").map((event) => event.fetcher),
      ["esi-lp", "esi-adjusted-prices", "esi-history", "killmails", "esi-contracts", "snapshot"]
    );
    assert.deepEqual(changed, ["sde-refresh", "sde-refresh"]);
    assert.equal(readSdeRefreshStatus(db)?.outcome, "imported");
  } finally {
    scheduler?.stop();
    await scheduler?.waitForIdle();
    for (const lock of held) lock.release();
    db.close();
    fs.rmSync(lockRoot, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
  assert.deepEqual(stopped.sort(), [...slots.keys()].sort(), "stop() stops every task the scheduler registered");
});

// Before 2026-12-05 an archive that lacked a map file failed the whole import: the 12:03 check
// recorded sde_refresh_failed, and a startup re-import made the app exit.
test("the 12:03 SDE check and the startup re-import import an archive without mapPlanets.jsonl and mapMoons.jsonl", async (t) => {
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });
  const withoutMapFiles = realSdeEntries().filter((entry) => entry.name !== "mapPlanets.jsonl" && entry.name !== "mapMoons.jsonl");
  const archivePath = writeArchive("eve-sde-no-map-files-", withoutMapFiles, "eve-online-static-data-3772124-jsonl.zip");

  // The HEAD fails, so the check cannot tell the remote build and imports the archive given.
  const scheduled = fileDb("eve-sde-no-map-files-");
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-no-map-files-cache-"));
  const jobs = schedulerSdeJobs(scheduled.db, scheduled.dbPath, {}, { archivePath, archiveUrl: "file://fixture.zip", fetchImpl: failingFetch, cacheDir });
  let imported: boolean | undefined;
  const lines = await importLogLines(async () => {
    imported = (await jobs.refreshJob()).imported;
  });
  assert.equal(imported, true);
  assert.deepEqual(
    lines.map((line) => [line.prepared_on, line.named_planets, line.named_moons]),
    [["worker", null, null]]
  );
  assert.equal(readSdeRefreshStatus(scheduled.db)?.outcome, "imported", "so /api/health lists no sde_refresh_failed");
  assert.deepEqual(
    mapFilesMissingWarnings(warnings).map((warning) => warning.files),
    [["mapPlanets.jsonl", "mapMoons.jsonl"]]
  );
  scheduled.db.close();

  // The startup re-import after an importer change, which index.ts awaits and exits on if it throws.
  warnings.length = 0;
  const db = new Database(":memory:");
  migrate(db);
  recordV1Import(db);
  const reimportLines = await importLogLines(() => reimportSdeIfImporterChanged(db, { cacheDir: path.dirname(archivePath), fetchImpl: failingFetch }));
  assert.deepEqual(
    reimportLines.map((line) => [line.named_planets, line.named_moons]),
    [[null, null]]
  );
  assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772124, importerVersion: sdeImporterVersion });
  assert.deepEqual(stationNames(db, [60001825]), { 60001825: "Josameto VIII - Nugoeihuvi Corporation Publisher" });
  assert.deepEqual(
    mapFilesMissingWarnings(warnings).map((warning) => warning.files),
    [["mapPlanets.jsonl", "mapMoons.jsonl"]]
  );
  db.close();
});
