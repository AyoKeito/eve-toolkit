import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import yauzl, { type Entry, type ZipFile } from "yauzl";
import { dataDir } from "../config.js";
import { errorMessage } from "../lib/parse.js";
import { integerValue, stringValue } from "../lib/sde-row.js";

const officialSdeJsonlUrl = "https://developers.eveonline.com/static-data/eve-online-static-data-latest-jsonl.zip";

export interface SdeArchiveMetadata {
  buildNumber: number | null;
  releaseDate: string | null;
  archiveUrl: string;
  archivePath: string;
  raw: Record<string, unknown>;
}

export interface OpenSdeArchiveOptions {
  archivePath?: string;
  archiveUrl?: string;
  cacheDir?: string;
  fetchImpl?: typeof fetch;
  // Skip the "reuse the newest cached archive" short-circuit and download the latest
  // published archive. Used by the daily refresh when the cache holds no intact copy of the
  // build CCP's HEAD names (or the HEAD could not tell), and by a re-import whose recorded build
  // is not in the cache; ignored when archivePath is set.
  forceDownload?: boolean;
}

interface ResolvedArchive {
  archivePath: string;
  archiveUrl: string;
}

/**
 * The archive has no member of that name: the reader went through every entry of the ZIP's
 * central directory without a match. An entry that is there but cannot be read (a corrupt entry,
 * a read error) throws the reader's own error instead, never this one.
 */
export class SdeArchiveMemberNotFoundError extends Error {
  constructor(readonly memberName: string) {
    super(`SDE archive member not found: ${memberName}`);
    this.name = "SdeArchiveMemberNotFoundError";
  }
}

export class SdeArchiveReader {
  constructor(
    public readonly archivePath: string,
    public readonly archiveUrl: string,
    public readonly metadata: SdeArchiveMetadata
  ) {}

  async readJsonl<T = unknown>(memberName: string, onRow: (row: T) => void | Promise<void>): Promise<number> {
    return readJsonlMember(this.archivePath, memberName, onRow);
  }

  /**
   * Like readJsonl, but only the lines that contain `needle` are decoded and parsed; every other
   * line is passed over as bytes. For a member where few rows carry a field: build 3772124 has
   * 182 rows with "uniqueName" among the 412,864 of mapPlanets.jsonl and mapMoons.jsonl (275 MB
   * unpacked). The caller checks the parsed row, since the needle can also sit inside a value.
   */
  async readJsonlLinesContaining<T = unknown>(memberName: string, needle: string, onRow: (row: T) => void): Promise<number> {
    return readJsonlMemberLinesContaining(this.archivePath, memberName, needle, onRow);
  }
}

function configuredUrl(): string {
  return process.env.SDE_JSONL_URL?.trim() || officialSdeJsonlUrl;
}

// Both the cached filename and CCP's redirect target embed the build number as
// `eve-online-static-data-<build>-jsonl.zip`.
const archiveBuildPattern = /eve-online-static-data-(\d+)-jsonl\.zip/;

function buildNumberFromUrl(url: string): number | null {
  const match = archiveBuildPattern.exec(url);
  return match ? Number(match[1]) : null;
}

function localArchiveUrl(archivePath: string): string {
  return pathToFileURL(path.resolve(archivePath)).href;
}

function sdeCacheDir(options: OpenSdeArchiveOptions): string {
  return path.resolve(options.cacheDir ?? path.join(dataDir, "sde"));
}

/** Where the cache keeps the archive of one CCP build: the name downloadArchive gives it. */
export function cachedArchivePath(options: OpenSdeArchiveOptions, build: number): string {
  return path.join(sdeCacheDir(options), `eve-online-static-data-${build}-jsonl.zip`);
}

function cachedArchives(cacheDir: string): string[] {
  if (!fs.existsSync(cacheDir)) return [];
  function safeMtime(filePath: string): number {
    try {
      return fs.statSync(filePath).mtimeMs;
    } catch {
      return 0;
    }
  }
  return fs
    .readdirSync(cacheDir)
    .filter((name) => /^eve-online-static-data-.+-jsonl\.zip$/.test(name))
    .map((name) => path.join(cacheDir, name))
    .sort((a, b) => safeMtime(b) - safeMtime(a));
}

async function openZip(zipPath: string): Promise<ZipFile> {
  return new Promise((resolve, reject) => {
    yauzl.open(zipPath, { lazyEntries: true, autoClose: false }, (error, zipFile) => {
      if (error) {
        reject(error);
        return;
      }
      if (!zipFile) {
        reject(new Error(`Unable to open ZIP archive ${zipPath}`));
        return;
      }
      resolve(zipFile);
    });
  });
}

function normalizeMemberName(name: string): string {
  return name.replaceAll("\\", "/").replace(/^\/+/, "");
}

function memberMatches(actual: string, requested: string): boolean {
  const entryName = normalizeMemberName(actual);
  const wanted = normalizeMemberName(requested);
  return entryName === wanted || path.posix.basename(entryName) === wanted || entryName.endsWith(`/${wanted}`);
}

async function openEntryStream(zipFile: ZipFile, entry: Entry): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zipFile.openReadStream(entry, (error, stream) => {
      if (error) {
        reject(error);
        return;
      }
      if (!stream) {
        reject(new Error(`Unable to open ZIP member ${entry.fileName}`));
        return;
      }
      resolve(stream);
    });
  });
}

async function withEntryStream<T>(
  zipPath: string,
  memberName: string,
  readStream: (stream: Readable) => Promise<T>
): Promise<T> {
  const zipFile = await openZip(zipPath);
  return new Promise<T>((resolve, reject) => {
    let settled = false;

    function settle(error: unknown, value?: T): void {
      if (settled) return;
      settled = true;
      if (error) {
        reject(error);
      } else {
        resolve(value as T);
      }
      try {
        zipFile.close();
      } catch {
        // Closing after the target stream has ended is best-effort cleanup.
      }
    }

    zipFile.on("entry", (entry) => {
      if (/\/$/.test(entry.fileName) || !memberMatches(entry.fileName, memberName)) {
        zipFile.readEntry();
        return;
      }

      void openEntryStream(zipFile, entry)
        .then(readStream)
        .then((value) => settle(null, value))
        .catch((error: unknown) => settle(error));
    });

    zipFile.on("end", () => settle(new SdeArchiveMemberNotFoundError(memberName)));
    zipFile.on("error", (error) => settle(error));
    zipFile.readEntry();
  });
}

async function readJsonlMember<T>(
  zipPath: string,
  memberName: string,
  onRow: (row: T) => void | Promise<void>
): Promise<number> {
  return withEntryStream(zipPath, memberName, (stream) => {
    let pending = "";
    let count = 0;

    let badLines = 0;
    async function processLine(line: string): Promise<void> {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: T;
      try {
        parsed = JSON.parse(trimmed) as T;
      } catch {
        badLines += 1;
        return;
      }
      await onRow(parsed);
      count += 1;
    }

    return new Promise<number>((resolve, reject) => {
      let chain = Promise.resolve();

      function processChunk(chunk: Buffer | string): void {
        pending += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
        let newline = pending.indexOf("\n");
        while (newline >= 0) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          chain = chain.then(() => processLine(line));
          newline = pending.indexOf("\n");
        }
      }

      stream.on("data", processChunk);
      stream.on("end", () => {
        chain
          .then(() => processLine(pending))
          .then(() => {
            if (badLines > 0) console.warn(`[sde-archive] skipped ${badLines} malformed JSON line(s) in ${memberName}`);
            resolve(count);
          })
          .catch((error: unknown) => reject(error));
      });
      stream.on("error", (error) => reject(error));
    });
  });
}

const newlineByte = 0x0a;

/**
 * Streams a member as bytes and parses only the lines that contain `needle`. The bytes after a
 * chunk's last newline are kept and joined to the next chunk, so a line split between chunks is
 * read whole, and only whole lines are decoded, so a UTF-8 character split between chunks is too.
 * A matching line that is not valid JSON is counted and logged like readJsonlMember's.
 */
async function readJsonlMemberLinesContaining<T>(
  zipPath: string,
  memberName: string,
  needle: string,
  onRow: (row: T) => void
): Promise<number> {
  const pattern = Buffer.from(needle, "utf8");
  if (pattern.length === 0 || pattern.includes(newlineByte)) {
    throw new Error(`readJsonlLinesContaining needs a needle of one or more characters without a newline, got ${JSON.stringify(needle)}`);
  }
  return withEntryStream(zipPath, memberName, (stream) => {
    let count = 0;
    let badLines = 0;

    function parseLine(bytes: Buffer, start: number, end: number): void {
      const text = bytes.toString("utf8", start, end).trim();
      if (!text) return;
      let parsed: T;
      try {
        parsed = JSON.parse(text) as T;
      } catch {
        badLines += 1;
        return;
      }
      onRow(parsed);
      count += 1;
    }

    /** Parses every line of bytes[0, end) that holds the pattern; `end` is a line boundary. */
    function scan(bytes: Buffer, end: number): void {
      let from = 0;
      for (;;) {
        const hit = bytes.indexOf(pattern, from);
        if (hit < 0 || hit >= end) return;
        const lineStart = bytes.lastIndexOf(newlineByte, hit) + 1;
        const newline = bytes.indexOf(newlineByte, hit);
        const lineEnd = newline < 0 || newline > end ? end : newline;
        parseLine(bytes, lineStart, lineEnd);
        from = lineEnd + 1;
      }
    }

    return new Promise<number>((resolve, reject) => {
      let carry: Buffer = Buffer.alloc(0);
      stream.on("data", (chunk: Buffer) => {
        try {
          const bytes = carry.length === 0 ? chunk : Buffer.concat([carry, chunk]);
          const lastNewline = bytes.lastIndexOf(newlineByte);
          if (lastNewline < 0) {
            carry = bytes;
            return;
          }
          scan(bytes, lastNewline);
          carry = bytes.subarray(lastNewline + 1);
        } catch (error) {
          stream.destroy();
          reject(error);
        }
      });
      stream.on("end", () => {
        try {
          scan(carry, carry.length);
          if (badLines > 0) console.warn(`[sde-archive] skipped ${badLines} malformed JSON line(s) in ${memberName}`);
          resolve(count);
        } catch (error) {
          reject(error);
        }
      });
      stream.on("error", (error) => reject(error));
    });
  });
}

async function readMetadata(archivePath: string, archiveUrl: string): Promise<SdeArchiveMetadata> {
  let raw: Record<string, unknown> = {};
  try {
    await readJsonlMember<Record<string, unknown>>(archivePath, "_sde.jsonl", (row) => {
      if (Object.keys(raw).length === 0) raw = row;
    });
  } catch {
    // _sde.jsonl absent or unreadable — proceed with empty metadata
  }

  return {
    buildNumber: integerValue(raw, ["buildNumber", "build_number", "build"]),
    releaseDate: stringValue(raw, ["releaseDate", "release_date", "date"]),
    archiveUrl,
    archivePath,
    raw
  };
}

/**
 * The archive could not be fetched from CCP: a network error, an HTTP error status, or a transfer
 * cut short. Nothing was imported, and a later attempt may succeed (the SDE refresh's "download"
 * stage). A complete download that turns out unreadable throws a plain Error instead, and so does
 * a failure to write the temporary file (no permission, disk full).
 */
export class SdeArchiveTransferError extends Error {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    this.name = "SdeArchiveTransferError";
  }
}

/** Writes all of `data` at the file's current position; a single write may be short. */
async function writeAll(file: fs.promises.FileHandle, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await file.write(data, offset, data.length - offset);
    offset += bytesWritten;
  }
}

async function downloadArchive(url: string, cacheDir: string, fetchImpl: typeof fetch): Promise<ResolvedArchive> {
  fs.mkdirSync(cacheDir, { recursive: true });
  const tempPath = path.join(cacheDir, `.sde-jsonl-${Date.now()}-${Math.random().toString(16).slice(2)}.zip`);
  const transferError = (error: unknown): SdeArchiveTransferError =>
    new SdeArchiveTransferError(`Failed to download SDE JSONL archive from ${url}: ${errorMessage(error)}`, { cause: error });
  // Only the request and the reads of its body are a transfer from CCP. The temporary file is
  // opened first and written with its own awaits, so a cache directory that cannot be written or
  // a full disk throws a plain Error: an hourly retry would fill the disk again every hour.
  const file = await fs.promises.open(tempPath, "w");
  let archiveUrl: string;
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        headers: {
          Accept: "application/zip, application/octet-stream",
          "User-Agent": "lp-calc/0.1 SDE JSONL bootstrap"
        }
      });
    } catch (error) {
      throw transferError(error);
    }
    if (!response.ok || !response.body) {
      throw transferError(new Error(`HTTP ${response.status} ${response.statusText}`));
    }
    // Read chunk by chunk: a connection dropped mid-body rejects the read, which fails the
    // download here instead of leaving it waiting with the refresh lock held.
    const reader = response.body.getReader();
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch (error) {
        throw transferError(error);
      }
      if (chunk.done) break;
      await writeAll(file, chunk.value);
    }
    await file.close();
    archiveUrl = response.url || url;
  } catch (error) {
    await file.close().catch(() => undefined);
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
  try {
    const metadata = await readMetadata(tempPath, archiveUrl);
    if (metadata.buildNumber === null) {
      throw new Error(`Downloaded SDE archive from ${url} is missing _sde.jsonl or has no buildNumber`);
    }
    const finalPath = cachedArchivePath({ cacheDir }, metadata.buildNumber);
    if (!fs.existsSync(finalPath)) {
      fs.renameSync(tempPath, finalPath);
    } else {
      fs.unlinkSync(tempPath);
    }
    return { archivePath: finalPath, archiveUrl };
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch {
      // best-effort cleanup
    }
    throw error;
  }
}

async function resolveArchive(options: OpenSdeArchiveOptions): Promise<ResolvedArchive> {
  if (options.archivePath) {
    return {
      archivePath: path.resolve(options.archivePath),
      archiveUrl: options.archiveUrl ?? localArchiveUrl(options.archivePath)
    };
  }

  const cacheDir = sdeCacheDir(options);
  if (!options.forceDownload) {
    const cached = cachedArchives(cacheDir)[0];
    if (cached) {
      return { archivePath: cached, archiveUrl: options.archiveUrl ?? configuredUrl() };
    }
  }

  return downloadArchive(options.archiveUrl ?? configuredUrl(), cacheDir, options.fetchImpl ?? fetch);
}

// Resolve the latest published build number cheaply, WITHOUT downloading the ~100MB
// archive: CCP's `latest` URL 302-redirects to a build-numbered filename, so a HEAD that
// follows the redirect exposes the build via the final response URL. Returns null when the
// build can't be determined (HEAD unsupported, a non-versioned override URL, or a network
// error) — the daily refresh then falls back to a full download rather than skipping.
export async function latestRemoteBuildNumber(options: OpenSdeArchiveOptions = {}): Promise<number | null> {
  const url = options.archiveUrl ?? configuredUrl();
  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(url, {
      method: "HEAD",
      headers: { "User-Agent": "lp-calc/0.1 SDE JSONL bootstrap" }
    });
    return buildNumberFromUrl(response.url || "") ?? buildNumberFromUrl(url);
  } catch {
    return null;
  }
}

// Keep only the `keep` most-recent build archives in the cache dir and delete the rest.
// The daily refresh downloads a fresh ~100MB zip per CCP build, so without pruning the
// cache would grow unbounded. Only ever touches `eve-online-static-data-*-jsonl.zip`
// files (never the Fuzzwork sqlite or anything else). Returns the deleted paths.
export function pruneCachedArchives(options: OpenSdeArchiveOptions = {}, keep = 2): string[] {
  const cacheDir = sdeCacheDir(options);
  const deleted: string[] = [];
  // cachedArchives is newest-first by mtime, so slice(keep) is everything but the newest few.
  for (const filePath of cachedArchives(cacheDir).slice(keep)) {
    try {
      fs.unlinkSync(filePath);
      deleted.push(filePath);
    } catch {
      // best-effort: a file we couldn't remove is re-evaluated on the next run
    }
  }
  return deleted;
}

/**
 * The cached archive of CCP build `build`, or null when the cache has no usable copy. Only a
 * complete download whose _sde.jsonl names its build is renamed to the build-numbered name
 * (downloadArchive), so a file there was intact when it arrived; this checks that it still opens
 * and still names `build`. A file that does not is deleted (and logged), so the download that
 * follows can take its place: downloadArchive keeps a file already at the final name.
 */
export async function intactCachedArchive(options: OpenSdeArchiveOptions, build: number): Promise<string | null> {
  const archivePath = cachedArchivePath(options, build);
  if (!fs.existsSync(archivePath)) return null;
  const metadata = await readMetadata(archivePath, localArchiveUrl(archivePath));
  if (metadata.buildNumber === build) return archivePath;
  console.warn(
    JSON.stringify({
      component: "sde-import",
      event: "cached_archive_unreadable",
      build,
      path: archivePath,
      read_build: metadata.buildNumber,
      message: `the cached archive of SDE build ${build} does not open as that build; deleting it so it is downloaded again`
    })
  );
  fs.rmSync(archivePath, { force: true });
  return null;
}

export async function openSdeArchive(options: OpenSdeArchiveOptions = {}): Promise<SdeArchiveReader> {
  const archive = await resolveArchive(options);
  const metadata = await readMetadata(archive.archivePath, archive.archiveUrl);
  return new SdeArchiveReader(archive.archivePath, archive.archiveUrl, metadata);
}
