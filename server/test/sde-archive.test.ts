import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { openSdeArchive } from "../src/fetchers/sde-archive.js";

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

function writeUInt16(value: number): Buffer {
  const buffer = Buffer.alloc(2);
  buffer.writeUInt16LE(value, 0);
  return buffer;
}

function writeUInt32(value: number): Buffer {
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
      writeUInt32(0x04034b50),
      writeUInt16(20),
      writeUInt16(0),
      writeUInt16(0),
      writeUInt16(0),
      writeUInt16(0),
      writeUInt32(crc),
      writeUInt32(content.length),
      writeUInt32(content.length),
      writeUInt16(name.length),
      writeUInt16(0),
      name
    ]);
    localParts.push(localHeader, content);

    centralParts.push(
      Buffer.concat([
        writeUInt32(0x02014b50),
        writeUInt16(20),
        writeUInt16(20),
        writeUInt16(0),
        writeUInt16(0),
        writeUInt16(0),
        writeUInt16(0),
        writeUInt32(crc),
        writeUInt32(content.length),
        writeUInt32(content.length),
        writeUInt16(name.length),
        writeUInt16(0),
        writeUInt16(0),
        writeUInt16(0),
        writeUInt16(0),
        writeUInt32(0),
        writeUInt32(offset),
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
      writeUInt32(0x06054b50),
      writeUInt16(0),
      writeUInt16(0),
      writeUInt16(entries.length),
      writeUInt16(entries.length),
      writeUInt32(central.length),
      writeUInt32(offset),
      writeUInt16(0)
    ])
  ]);
}

test("SDE archive reader streams requested JSONL members and metadata", async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-archive-"));
  const archivePath = path.join(tempDir, "fixture.zip");
  fs.writeFileSync(
    archivePath,
    zipBuffer([
      {
        name: "_sde.jsonl",
        content: `${JSON.stringify({ buildNumber: 3346029, releaseDate: "2026-05-13T11:51:25Z" })}\n`
      },
      {
        name: "fsd/types.jsonl",
        content: `${JSON.stringify({ typeID: 34, name: { en: "Tritanium" } })}\n${JSON.stringify({
          typeID: 35,
          name: "Pyerite"
        })}\n`
      },
      {
        name: "extra.jsonl",
        content: `${JSON.stringify({ ignored: true })}\n`
      }
    ])
  );

  const archive = await openSdeArchive({ archivePath });
  const rows: unknown[] = [];
  const count = await archive.readJsonl("types.jsonl", (row) => {
    rows.push(row);
  });

  const expectedUrl = pathToFileURL(path.resolve(archivePath)).href;
  assert.equal(archive.metadata.buildNumber, 3346029);
  assert.equal(archive.metadata.releaseDate, "2026-05-13T11:51:25Z");
  assert.equal(archive.archiveUrl, expectedUrl);
  assert.equal(archive.metadata.archiveUrl, expectedUrl);
  assert.equal(count, 2);
  assert.deepEqual(rows, [
    { typeID: 34, name: { en: "Tritanium" } },
    { typeID: 35, name: "Pyerite" }
  ]);
  assert.equal(fs.existsSync(path.join(tempDir, "types.jsonl")), false);
});

// Real mapPlanets.jsonl rows of build 3772124 without coordinates, statistics, attributes and id
// lists. Josameto VIII has no uniqueName; Uplingur IV has one in eight languages, four of them in
// characters of two or three UTF-8 bytes.
const unnamedPlanetRow = {"_key": 40009934, "celestialIndex": 8, "orbitID": 40009916, "solarSystemID": 30000156, "typeID": 2016};
const namedPlanetRow = {"_key": 40002444, "celestialIndex": 4, "orbitID": 40002417, "solarSystemID": 30000037, "typeID": 12, "uniqueName": {"de": "Uplingur IV (Ndoria)", "en": "Uplingur IV (Ndoria)", "es": "Uplingur IV (Ndoria)", "fr": "Uplingur\u00a0IV (Ndoria)", "ja": "アプリングアIV（ヌドリア）", "ko": "업링거 IV (엔도리아)", "ru": "Uplingur IV (Ndoria)", "zh": "尤普林古尔 IV (诺多黎雅)"}};

async function planetArchive(prefix: string, content: string): Promise<Awaited<ReturnType<typeof openSdeArchive>>> {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const archivePath = path.join(tempDir, "fixture.zip");
  fs.writeFileSync(
    archivePath,
    zipBuffer([
      { name: "_sde.jsonl", content: `${JSON.stringify({ _key: "sde", buildNumber: 3772124, releaseDate: "2026-12-02T11:06:48Z" })}\n` },
      { name: "mapPlanets.jsonl", content }
    ])
  );
  return openSdeArchive({ archivePath });
}

test("readJsonlLinesContaining parses only the lines that name the field, also lines split between chunks", async (t) => {
  // Variants of the two rows under other ids: every third row has the uniqueName, about 1 MB in all,
  // so the stream delivers it in several chunks and some named rows are cut between two of them.
  const lines: string[] = [];
  const namedIds: number[] = [];
  for (let index = 0; index <= 6000; index += 1) {
    if (index % 3 === 0) {
      lines.push(JSON.stringify({ ...namedPlanetRow, _key: namedPlanetRow._key + index }));
      namedIds.push(namedPlanetRow._key + index);
    } else {
      lines.push(JSON.stringify({ ...unnamedPlanetRow, _key: unnamedPlanetRow._key + index }));
    }
  }
  // A line without the field that is not JSON: never parsed, so never reported as malformed.
  lines.splice(2, 0, '{"_key": 40009936, "celestialIndex": 8, "orbitID"');
  // The last line, a named one, ends without a newline.
  const archive = await planetArchive("eve-sde-archive-filter-", lines.join("\n"));
  const warn = t.mock.method(console, "warn", () => undefined);
  const parse = t.mock.method(JSON, "parse");

  const rows: Array<Record<string, unknown>> = [];
  const count = await archive.readJsonlLinesContaining<Record<string, unknown>>("mapPlanets.jsonl", '"uniqueName"', (row) => {
    rows.push(row);
  });

  assert.equal(count, 2001);
  assert.equal(parse.mock.callCount(), 2001, "one JSON.parse per line with the field, none for the other 4,001");
  assert.deepEqual(
    rows.map((row) => row._key),
    namedIds
  );
  for (const row of rows) assert.deepEqual(row.uniqueName, namedPlanetRow.uniqueName);
  assert.equal(warn.mock.callCount(), 0);
});

test("readJsonlLinesContaining reports a malformed line that names the field, as readJsonl does", async (t) => {
  const archive = await planetArchive(
    "eve-sde-archive-filter-bad-",
    `${JSON.stringify(namedPlanetRow)}\n{"_key": 40002445, "uniqueName": {"en": \n${JSON.stringify(unnamedPlanetRow)}\n`
  );
  const warnings: string[] = [];
  t.mock.method(console, "warn", (line: unknown) => {
    warnings.push(String(line));
  });

  const rows: unknown[] = [];
  const count = await archive.readJsonlLinesContaining("mapPlanets.jsonl", '"uniqueName"', (row) => {
    rows.push(row);
  });

  assert.equal(count, 1);
  assert.deepEqual(rows, [namedPlanetRow]);
  assert.deepEqual(warnings, ["[sde-archive] skipped 1 malformed JSON line(s) in mapPlanets.jsonl"]);
});
