import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Database from "better-sqlite3";
import { migrate } from "../src/db.js";
import { readImportedSdeBuild, refreshSde, SdeRefreshError } from "../src/fetchers/sde.js";
import { latestRemoteBuildNumber, pruneCachedArchives } from "../src/fetchers/sde-archive.js";
import { readSdeImportRecord, sdeImporterVersion } from "../src/lib/sde-import-record.js";

// --- Minimal store-method ZIP writer (same shape as sde-archive.test.ts) ---

interface ZipEntry {
  name: string;
  content: string;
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
    const content = Buffer.from(entry.content);
    const crc = crc32(content);
    const localHeader = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0), u16(0), u16(0), u16(0),
      u32(crc), u32(content.length), u32(content.length), u16(name.length), u16(0), name
    ]);
    localParts.push(localHeader, content);
    centralParts.push(
      Buffer.concat([
        u32(0x02014b50), u16(20), u16(20), u16(0), u16(0), u16(0), u16(0),
        u32(crc), u32(content.length), u32(content.length),
        u16(name.length), u16(0), u16(0), u16(0), u16(0), u32(0), u32(offset), name
      ])
    );
    offset += localHeader.length + content.length;
  }
  const central = Buffer.concat(centralParts);
  return Buffer.concat([
    ...localParts,
    central,
    Buffer.concat([
      u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
      u32(central.length), u32(offset), u16(0)
    ])
  ]);
}

// importSde reads every one of these members; each must exist in the archive even when empty.
const SDE_MEMBERS = [
  "categories.jsonl", "groups.jsonl", "mapSolarSystems.jsonl", "npcStations.jsonl",
  "npcCorporations.jsonl", "blueprints.jsonl", "mapRegions.jsonl", "mapConstellations.jsonl",
  "agentTypes.jsonl", "npcCorporationDivisions.jsonl", "npcCharacters.jsonl",
  "agentsInSpace.jsonl", "stationOperations.jsonl"
];

// factions.jsonl must have a row (importSde refuses an SDE without faction names): a real one
// from build 3772124, without its descriptions and logos.
const caldariStateRow = {"_key": 500001, "corporationID": 1000035, "iconID": 1439, "memberRaces": [1], "militiaCorporationID": 1000180, "name": {"de": "Caldari State", "en": "Caldari State"}, "sizeFactor": 5.0, "solarSystemID": 30000145, "uniqueName": true};

// A planet and a moon with a uniqueName, real rows of build 3772124 without coordinates,
// statistics, attributes and id lists, and with the localized names cut to "de"/"en". Every real
// build has such rows, so with them the import logs no celestial_unique_names_missing warning.
const uplingurPlanetRow = {"_key": 40002444, "celestialIndex": 4, "orbitID": 40002417, "solarSystemID": 30000037, "typeID": 12, "uniqueName": {"de": "Uplingur IV (Ndoria)", "en": "Uplingur IV (Ndoria)"}};
const uplingurMoonRow = {"_key": 40002445, "celestialIndex": 4, "orbitID": 40002444, "orbitIndex": 1, "solarSystemID": 30000037, "typeID": 14, "uniqueName": {"de": "Uplingur IV (Ndoria) - Moon 1", "en": "Uplingur IV (Ndoria) - Moon 1"}};

function archiveEntries(build: number, typeId: number, factions = `${JSON.stringify(caldariStateRow)}\n`): ZipEntry[] {
  return [
    { name: "_sde.jsonl", content: `${JSON.stringify({ buildNumber: build, releaseDate: "2026-07-07T11:24:17Z" })}\n` },
    { name: "types.jsonl", content: `${JSON.stringify({ typeID: typeId, groupID: 25, name: { en: `Type ${typeId}` }, volume: 1, packagedVolume: 1 })}\n` },
    { name: "factions.jsonl", content: factions },
    ...SDE_MEMBERS.map((name) => ({ name, content: "\n" })),
    { name: "mapPlanets.jsonl", content: `${JSON.stringify(uplingurPlanetRow)}\n` },
    { name: "mapMoons.jsonl", content: `${JSON.stringify(uplingurMoonRow)}\n` }
  ];
}

function buildArchive(dir: string, build: number, typeId: number): string {
  const archivePath = path.join(dir, `fixture-${build}.zip`);
  fs.writeFileSync(archivePath, zipBuffer(archiveEntries(build, typeId)));
  return archivePath;
}

// A HEAD mock whose final response URL embeds the given build number (as CCP's redirect does).
function headFetch(build: number): typeof fetch {
  return (async () => ({ url: `https://x/eve-online-static-data-${build}-jsonl.zip`, ok: true })) as unknown as typeof fetch;
}

test("refreshSde imports on first run, skips an unchanged build, and re-imports a new build", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-refresh-"));
  const cacheDir = path.join(tempDir, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const db = new Database(":memory:");
  migrate(db);

  // First run: nothing imported yet -> import build 111.
  const archiveA = buildArchive(tempDir, 111, 6001);
  const first = await refreshSde(db, { archivePath: archiveA, archiveUrl: "file://a", fetchImpl: headFetch(111), cacheDir });
  assert.equal(first.imported, true);
  assert.equal(first.build, 111);
  assert.equal(first.previousBuild, null);
  assert.equal(readImportedSdeBuild(db), 111);
  assert.equal((db.prepare("SELECT type_id FROM types WHERE type_id=6001").get() as { type_id: number } | undefined)?.type_id, 6001);

  // Unchanged: HEAD reports the already-imported build 111 -> skip without downloading/importing.
  // No archivePath is supplied, so a wrongful import attempt would fail loudly instead of silently.
  const second = await refreshSde(db, { fetchImpl: headFetch(111), cacheDir });
  assert.equal(second.imported, false);
  assert.equal(second.latestBuild, 111);
  assert.equal(second.build, 111);
  assert.equal(readImportedSdeBuild(db), 111);

  // New build: HEAD reports 222 -> import build 222 over the top.
  const archiveB = buildArchive(tempDir, 222, 6002);
  const third = await refreshSde(db, { archivePath: archiveB, archiveUrl: "file://b", fetchImpl: headFetch(222), cacheDir });
  assert.equal(third.imported, true);
  assert.equal(third.build, 222);
  assert.equal(third.previousBuild, 111);
  assert.equal(readImportedSdeBuild(db), 222);
  assert.equal((db.prepare("SELECT type_id FROM types WHERE type_id=6002").get() as { type_id: number } | undefined)?.type_id, 6002);
});

test("refreshSde re-imports the recorded build's cached archive when the build is unchanged but the importer is newer", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-refresh-importer-"));
  const cacheDir = path.join(tempDir, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  // The cached archive under the name downloadArchive gives it.
  fs.renameSync(buildArchive(tempDir, 333, 6003), path.join(cacheDir, "eve-online-static-data-333-jsonl.zip"));
  // Another build with a newer mtime: the re-import must pick the recorded build by number.
  const newerFile = path.join(cacheDir, "eve-online-static-data-334-jsonl.zip");
  fs.renameSync(buildArchive(tempDir, 334, 6004), newerFile);
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(newerFile, later, later);
  const db = new Database(":memory:");
  migrate(db);
  // An import of build 333 recorded by the v1 importer: same metadata, no importerVersion.
  db.prepare(`
    INSERT INTO source_imports(source, build_number, release_date, archive_url, imported_at, metadata_json)
    VALUES ('ccp-jsonl-sde', 333, '2026-07-07T11:24:17Z', 'https://x/eve-online-static-data-333-jsonl.zip', '2026-07-07T11:35:00Z', ?)
  `).run(JSON.stringify({ buildNumber: 333, releaseDate: "2026-07-07T11:24:17Z", counts: { blueprints: 0 } }));

  const methods: string[] = [];
  const headOnly = (async (_url: string, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    if (init?.method !== "HEAD") throw new Error("test: the re-import must not download");
    return { url: "https://x/eve-online-static-data-333-jsonl.zip", ok: true };
  }) as unknown as typeof fetch;

  const result = await refreshSde(db, { fetchImpl: headOnly, cacheDir });
  assert.equal(result.imported, true);
  assert.equal(result.build, 333);
  assert.equal(result.latestBuild, 333);
  assert.deepEqual(methods, ["HEAD"]);
  assert.equal((db.prepare("SELECT type_id FROM types WHERE type_id=6003").get() as { type_id: number } | undefined)?.type_id, 6003);
  assert.equal(db.prepare("SELECT COUNT(*) FROM types WHERE type_id=6004").pluck().get(), 0, "build 334 is not imported");
  assert.deepEqual(readSdeImportRecord(db), { buildNumber: 333, importerVersion: sdeImporterVersion });

  // Now current: the same HEAD result skips.
  const again = await refreshSde(db, { fetchImpl: headOnly, cacheDir });
  assert.equal(again.imported, false);
  db.close();
});

test("latestRemoteBuildNumber reads the build from the redirect target and null-fails safe", async () => {
  const redirecting = (async (_url: string, init?: RequestInit) => {
    assert.equal(init?.method, "HEAD");
    return { url: "https://developers.eveonline.com/static-data/tranquility/eve-online-static-data-3424810-jsonl.zip", ok: true };
  }) as unknown as typeof fetch;
  assert.equal(await latestRemoteBuildNumber({ fetchImpl: redirecting }), 3424810);

  const boom = (async () => {
    throw new Error("network down");
  }) as unknown as typeof fetch;
  assert.equal(await latestRemoteBuildNumber({ fetchImpl: boom }), null);
});

test("pruneCachedArchives keeps the newest builds and never touches non-archive files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-prune-"));
  const names = [
    "eve-online-static-data-100-jsonl.zip",
    "eve-online-static-data-200-jsonl.zip",
    "eve-online-static-data-300-jsonl.zip"
  ];
  names.forEach((name, i) => {
    const filePath = path.join(dir, name);
    fs.writeFileSync(filePath, "x");
    const when = new Date(2026, 0, 1 + i); // ascending mtime -> 300 is newest
    fs.utimesSync(filePath, when, when);
  });
  fs.writeFileSync(path.join(dir, "sqlite-latest.sqlite"), "keep me");

  const deleted = pruneCachedArchives({ cacheDir: dir }, 2);
  assert.deepEqual(deleted.map((p) => path.basename(p)), ["eve-online-static-data-100-jsonl.zip"]);
  assert.equal(fs.existsSync(path.join(dir, "eve-online-static-data-100-jsonl.zip")), false);
  assert.equal(fs.existsSync(path.join(dir, "eve-online-static-data-200-jsonl.zip")), true);
  assert.equal(fs.existsSync(path.join(dir, "eve-online-static-data-300-jsonl.zip")), true);
  assert.equal(fs.existsSync(path.join(dir, "sqlite-latest.sqlite")), true);
});

test("refreshSde never replaces the imported build with an older archive on the new-build path", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-refresh-older-"));
  const cacheDir = path.join(tempDir, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const db = new Database(":memory:");
  migrate(db);

  try {
    const current = buildArchive(tempDir, 3_271_455, 6001);
    await refreshSde(db, { archivePath: current, archiveUrl: "file://current", fetchImpl: headFetch(3_271_455), cacheDir });
    assert.equal(readImportedSdeBuild(db), 3_271_455);

    // HEAD names a newer build, but the archive that arrives is an older one (a stale mirror or
    // cache). importSde must refuse it before writing anything.
    const stale = buildArchive(tempDir, 3_198_772, 6002);
    await assert.rejects(
      refreshSde(db, { archivePath: stale, archiveUrl: "file://stale", fetchImpl: headFetch(3_300_000), cacheDir }),
      /is build 3198772, older than the imported build 3271455/
    );
    assert.equal(readImportedSdeBuild(db), 3_271_455);
    assert.equal(db.prepare("SELECT COUNT(*) FROM types WHERE type_id=6002").pluck().get(), 0);

    // HEAD itself names an older build: fail before downloading.
    await assert.rejects(
      refreshSde(db, { archivePath: stale, archiveUrl: "file://stale", fetchImpl: headFetch(3_198_772), cacheDir }),
      /latest SDE is build 3198772, older than the imported build 3271455/
    );
    assert.equal(readImportedSdeBuild(db), 3_271_455);
  } finally {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

// --- A retry after a failed refresh: stages, and no second download of the same build ---

/** A database whose recorded import is build 333 by the current importer. */
function importedDb(): Database.Database {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare(`
    INSERT INTO source_imports(source, build_number, release_date, archive_url, imported_at, metadata_json)
    VALUES ('ccp-jsonl-sde', 333, '2026-07-07T11:24:17Z', 'https://x/eve-online-static-data-333-jsonl.zip', '2026-07-07T11:35:00Z', ?)
  `).run(JSON.stringify({ buildNumber: 333, releaseDate: "2026-07-07T11:24:17Z", importerVersion: sdeImporterVersion }));
  return db;
}

/** HEAD names build 444; a GET is answered by `get` (and counted). */
function ccp(get: () => Response | Promise<Response>): { fetchImpl: typeof fetch; methods: string[] } {
  const methods: string[] = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    methods.push(init?.method ?? "GET");
    if (init?.method === "HEAD") return { url: "https://x/eve-online-static-data-444-jsonl.zip", ok: true };
    return get();
  }) as unknown as typeof fetch;
  return { fetchImpl, methods };
}

function tempCache(): { tempDir: string; cacheDir: string } {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-retry-"));
  const cacheDir = path.join(tempDir, "cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  return { tempDir, cacheDir };
}

test("refreshSde imports a new build from the cache when an earlier attempt already downloaded it", async () => {
  const { tempDir, cacheDir } = tempCache();
  const db = importedDb();
  try {
    // The archive an earlier attempt downloaded before its import failed, under downloadArchive's name.
    fs.writeFileSync(path.join(cacheDir, "eve-online-static-data-444-jsonl.zip"), zipBuffer(archiveEntries(444, 6044)));
    const { fetchImpl, methods } = ccp(() => {
      throw new Error("test: build 444 is cached and must not be downloaded again");
    });
    const result = await refreshSde(db, { fetchImpl, cacheDir });
    assert.deepEqual(methods, ["HEAD"]);
    assert.equal(result.imported, true);
    assert.equal(result.downloaded, false);
    assert.equal(result.build, 444);
    assert.equal(db.prepare("SELECT COUNT(*) FROM types WHERE type_id=6044").pluck().get(), 1);
  } finally {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("refreshSde replaces a cached archive that no longer opens as its build with a fresh download", async () => {
  const { tempDir, cacheDir } = tempCache();
  const db = importedDb();
  const warn = console.warn;
  const warnings: string[] = [];
  console.warn = (line: string) => warnings.push(line);
  try {
    const cachedPath = path.join(cacheDir, "eve-online-static-data-444-jsonl.zip");
    fs.writeFileSync(cachedPath, "not a zip");
    const { fetchImpl, methods } = ccp(() => new Response(zipBuffer(archiveEntries(444, 6044)), { status: 200 }));
    const result = await refreshSde(db, { fetchImpl, cacheDir });
    assert.deepEqual(methods, ["HEAD", "GET"]);
    assert.equal(result.downloaded, true);
    assert.equal(result.build, 444);
    assert.ok(fs.statSync(cachedPath).size > "not a zip".length, "the download took the broken file's place");
    assert.match(warnings.join("\n"), /"event":"cached_archive_unreadable"/);
  } finally {
    console.warn = warn;
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("refreshSde reports a failed download as the download stage and leaves no temporary file", async () => {
  const { tempDir, cacheDir } = tempCache();
  const db = importedDb();
  try {
    const offline = ccp(() => {
      throw new TypeError("fetch failed");
    });
    await assert.rejects(refreshSde(db, { fetchImpl: offline.fetchImpl, cacheDir }), (error) => {
      assert.ok(error instanceof SdeRefreshError);
      assert.equal(error.stage, "download");
      assert.equal(error.latestBuild, 444);
      assert.match(error.message, /^Failed to download SDE JSONL archive from .+: fetch failed$/);
      return true;
    });

    const unavailable = ccp(() => new Response("busy", { status: 503, statusText: "Service Unavailable" }));
    await assert.rejects(refreshSde(db, { fetchImpl: unavailable.fetchImpl, cacheDir }), (error) => {
      assert.ok(error instanceof SdeRefreshError);
      assert.equal(error.stage, "download");
      assert.match(error.message, /HTTP 503 Service Unavailable$/);
      return true;
    });
    assert.deepEqual(fs.readdirSync(cacheDir), []);
    assert.equal(readImportedSdeBuild(db), 333);
  } finally {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("refreshSde reports a cache directory it cannot write as the import stage, before any download", async (t) => {
  if (process.getuid?.() === 0) {
    t.skip("root can write to a read-only directory");
    return;
  }
  const { tempDir, cacheDir } = tempCache();
  const db = importedDb();
  try {
    fs.chmodSync(cacheDir, 0o500);
    const { fetchImpl, methods } = ccp(() => {
      throw new Error("test: nothing may be downloaded into a directory that cannot be written");
    });
    await assert.rejects(refreshSde(db, { fetchImpl, cacheDir }), (error) => {
      assert.ok(error instanceof SdeRefreshError);
      // Not "download": that stage is retried every hour, and a local fault is not CCP's.
      assert.equal(error.stage, "import");
      assert.match(error.message, /^EACCES: permission denied, open /);
      return true;
    });
    assert.deepEqual(methods, ["HEAD"]);
    assert.equal(readImportedSdeBuild(db), 333);
  } finally {
    fs.chmodSync(cacheDir, 0o700);
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("refreshSde fails a download whose connection drops mid-body instead of hanging", { timeout: 10_000 }, async () => {
  const { tempDir, cacheDir } = tempCache();
  const db = importedDb();
  try {
    // The body delivers its first bytes, then the connection breaks (undici: "terminated").
    const { fetchImpl } = ccp(() => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(zipBuffer(archiveEntries(444, 6044)).subarray(0, 64));
          setTimeout(() => controller.error(new TypeError("terminated")), 10);
        }
      });
      return new Response(body, { status: 200 });
    });
    await assert.rejects(refreshSde(db, { fetchImpl, cacheDir }), (error) => {
      assert.ok(error instanceof SdeRefreshError);
      assert.equal(error.stage, "download");
      assert.match(error.message, /terminated$/);
      return true;
    });
    assert.deepEqual(fs.readdirSync(cacheDir), [], "the partial file is removed");
  } finally {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test("refreshSde reports an archive the importer refuses as the import stage, and keeps the archive for the next try", async () => {
  const { tempDir, cacheDir } = tempCache();
  const db = importedDb();
  try {
    // A format change the importer refuses: factions.jsonl without rows.
    const { fetchImpl } = ccp(() => new Response(zipBuffer(archiveEntries(444, 6044, "\n")), { status: 200 }));
    await assert.rejects(refreshSde(db, { fetchImpl, cacheDir }), (error) => {
      assert.ok(error instanceof SdeRefreshError);
      assert.equal(error.stage, "import");
      assert.equal(error.latestBuild, 444);
      assert.match(error.message, /factions\.jsonl has no rows/);
      return true;
    });
    assert.equal(readImportedSdeBuild(db), 333);
    assert.deepEqual(fs.readdirSync(cacheDir), ["eve-online-static-data-444-jsonl.zip"]);

    // CCP names a build older than the imported one: the check stage, nothing downloaded.
    const older = (async (_url: string, init?: RequestInit) => {
      assert.equal(init?.method, "HEAD");
      return { url: "https://x/eve-online-static-data-222-jsonl.zip", ok: true };
    }) as unknown as typeof fetch;
    await assert.rejects(refreshSde(db, { fetchImpl: older, cacheDir }), (error) => {
      assert.ok(error instanceof SdeRefreshError);
      assert.equal(error.stage, "check");
      assert.equal(error.latestBuild, 222);
      return true;
    });
  } finally {
    db.close();
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
