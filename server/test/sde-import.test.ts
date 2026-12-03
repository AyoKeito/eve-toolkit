import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { getBlueprintRecipe } from "../src/calc/manufacture.js";
import { recomputeAndPersist } from "../src/calc/ratio.js";
import { importSde, reimportSdeIfImporterChanged } from "../src/fetchers/sde.js";
import { readComputeDirty, readKvString } from "../src/lib/compute-generation.js";
import { readSdeImportRecord, sdeImporterVersion } from "../src/lib/sde-import-record.js";

interface ZipEntry {
  name: string;
  rows: unknown[];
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
    const localHeader = Buffer.concat([
      u32(0x04034b50),
      u16(20),
      u16(0),
      u16(0),
      u16(0),
      u16(0),
      u32(crc),
      u32(content.length),
      u32(content.length),
      u16(name.length),
      u16(0),
      name
    ]);
    localParts.push(localHeader, content);
    centralParts.push(
      Buffer.concat([
        u32(0x02014b50),
        u16(20),
        u16(20),
        u16(0),
        u16(0),
        u16(0),
        u16(0),
        u32(crc),
        u32(content.length),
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
    offset += localHeader.length + content.length;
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
        {"_key": 3990001, "agent": {"agentTypeID": 2, "divisionID": 22, "isLocator": false, "level": 1}, "ancestryID": 12, "bloodlineID": 1, "careerID": 17, "ceo": false, "corporationID": 1000035, "gender": true, "locationID": 30002798, "name": {"de": "Space Agent", "en": "Space Agent"}, "raceID": 1, "schoolID": 19, "specialityID": 18, "startDate": "2003-05-04 00:33:00", "uniqueName": true},
        // Variant located at a planet orbit id: neither a station nor a solar system, so unplaceable.
        {"_key": 3990002, "agent": {"agentTypeID": 2, "divisionID": 22, "isLocator": false, "level": 1}, "ancestryID": 12, "bloodlineID": 1, "careerID": 17, "ceo": false, "corporationID": 1000035, "gender": true, "locationID": 40177539, "name": {"de": "Lost Agent", "en": "Lost Agent"}, "raceID": 1, "schoolID": 19, "specialityID": 18, "startDate": "2003-05-04 00:33:00", "uniqueName": true}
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

test("importSde imports real CCP JSONL SDE rows into normalized app tables", async () => {
  const archivePath = writeArchive("eve-sde-import-", realSdeEntries());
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

// Both would otherwise reach the plain INSERTs in writeBlueprints and abort on a primary-key
// conflict whose SQLite message names no blueprint.
test("importSde refuses a duplicated blueprint _key and names the blueprint", async () => {
  await assertImportRejectedUntouched(
    [realBlueprintRows[0], needlejackBlueprintRow, realBlueprintRows[1], needlejackBlueprintRow],
    /blueprint 53988 appears more than once \(duplicate _key\)/
  );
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
      { name: "stationOperations.jsonl", rows: [] }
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
  assert.throws(() => recomputeAndPersist(db), /written by importer version 1, the current importer is version 3/);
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
  assert.throws(() => recomputeAndPersist(db), /written by importer version 2, the current importer is version 3/);

  const upgrade = await reimportSdeIfImporterChanged(db, { cacheDir, fetchImpl: failingFetch });

  assert.equal(upgrade?.previousImporterVersion, 2);
  assert.equal(upgrade?.summary.factions, 4);
  assert.equal(db.prepare("SELECT name FROM factions WHERE faction_id=500001").pluck().get(), "Caldari State");
  assert.deepEqual(readSdeImportRecord(db), { buildNumber: 3772124, importerVersion: 3 });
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
