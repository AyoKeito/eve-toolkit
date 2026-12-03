import { compressBrotli } from "./compress.js";

export interface CachedResponse {
  body: Buffer;
  brotli?: Buffer;
  etag: string;
  contentType: string;
}

/**
 * Build a CachedResponse envelope: serialize `value` (strings pass through, others
 * JSON.stringify), precompress with brotli, and attach the etag/contentType. The
 * single builder for the in-process JSON/CSV caches (offers, agents, fits).
 */
export function buildCachedResponse(contentType: string, etag: string, value: unknown): CachedResponse {
  const body = Buffer.from(typeof value === "string" ? value : JSON.stringify(value));
  return { body, brotli: compressBrotli(body), etag, contentType };
}

/** buildCachedResponse specialized to `application/json; charset=utf-8`. */
export function jsonCachedResponse(value: unknown, etag: string): CachedResponse {
  return buildCachedResponse("application/json; charset=utf-8", etag, value);
}

/** Bytes an entry holds: the plain body and its brotli copy are both kept. */
export function cachedResponseBytes(value: CachedResponse): number {
  return value.body.length + (value.brotli?.length ?? 0);
}

interface CacheEntry {
  value?: CachedResponse;
  /** cachedResponseBytes(value); 0 while the fill is still running. */
  bytes: number;
  pending?: Promise<CachedResponse>;
  expiresAt: number;
}

export interface ResponseCacheOptions {
  /** Names the cache in /api/health (memory_caches). */
  name: string;
  maxEntries: number;
  /** Most bytes (plain body + brotli copy) held across all entries. */
  maxBytes: number;
  ttlMs: number;
}

export interface ResponseCacheStats {
  name: string;
  entries: number;
  bytes: number;
  max_entries: number;
  max_bytes: number;
}

/**
 * In-process response cache bounded by entry count and by bytes.
 *
 * Eviction order: least recently used first. The Map keeps insertion order and a hit moves the
 * entry to the end, so the first entries are the ones read longest ago. When the cache is over
 * maxBytes, fills still in progress are skipped (they hold no bytes yet); when it is over
 * maxEntries, they are evicted like any other entry. A single response larger than maxBytes is
 * returned to its caller but not kept. Expired entries are dropped when they are next looked up.
 */
export class ResponseCache<K = string> {
  private readonly entries = new Map<K, CacheEntry>();
  private bytes = 0;

  constructor(private readonly options: ResponseCacheOptions) {
    for (const field of ["maxEntries", "maxBytes", "ttlMs"] as const) {
      const value = options[field];
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`response cache ${options.name}: ${field} must be a positive integer, got ${value}`);
      }
    }
  }

  peek(key: K): CachedResponse | undefined {
    const entry = this.live(key);
    if (!entry?.value) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** True when `key` has a value or a fill in progress, so a request for it computes nothing. */
  has(key: K): boolean {
    return this.live(key) !== undefined;
  }

  async getOrCreate(key: K, fill: () => Promise<CachedResponse> | CachedResponse): Promise<CachedResponse> {
    const cached = this.peek(key);
    if (cached) return cached;

    const existing = this.live(key);
    if (existing?.pending) return existing.pending;

    const expiresAt = Date.now() + this.options.ttlMs;
    const pending: Promise<CachedResponse> = Promise.resolve()
      .then(fill)
      .then((value) => {
        const current = this.entries.get(key);
        // Cleared (a recompute) or evicted while the fill ran: hand the value back, keep nothing.
        if (current?.pending !== pending) return value;
        this.remove(key, current);
        const bytes = cachedResponseBytes(value);
        if (bytes <= this.options.maxBytes) {
          this.entries.set(key, { value, bytes, expiresAt });
          this.bytes += bytes;
          this.evict();
        }
        return value;
      })
      .catch((error: unknown) => {
        const current = this.entries.get(key);
        if (current?.pending === pending) this.remove(key, current);
        throw error;
      });
    this.entries.set(key, { pending, bytes: 0, expiresAt });
    this.evict();
    return pending;
  }

  clear(): void {
    this.entries.clear();
    this.bytes = 0;
  }

  stats(): ResponseCacheStats {
    let entries = 0;
    for (const entry of this.entries.values()) if (entry.value) entries += 1;
    return {
      name: this.options.name,
      entries,
      bytes: this.bytes,
      max_entries: this.options.maxEntries,
      max_bytes: this.options.maxBytes
    };
  }

  private live(key: K): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.remove(key, entry);
      return undefined;
    }
    return entry;
  }

  private remove(key: K, entry: CacheEntry): void {
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }

  private evict(): void {
    for (const [key, entry] of this.entries) {
      const overEntries = this.entries.size > this.options.maxEntries;
      if (!overEntries && this.bytes <= this.options.maxBytes) return;
      if (!overEntries && !entry.value) continue;
      this.remove(key, entry);
    }
  }
}

/** Caches emptied after every recompute (offers.ts): their keys carry the compute generation. */
const clearedOnRecompute = new Set<ResponseCache<any>>();
/** Every live cache, for the memory_caches block of /api/health. */
const reported = new Set<ResponseCache<any>>();

/** Clear `cache` after every recompute and report it in /api/health, for the process lifetime. */
export function registerResponseCache(cache: ResponseCache<any>): void {
  clearedOnRecompute.add(cache);
  reported.add(cache);
}

/** Report `cache` in /api/health until the returned function is called (the app closing). */
export function reportResponseCache(cache: ResponseCache<any>): () => void {
  reported.add(cache);
  return () => {
    reported.delete(cache);
  };
}

export function clearResponseCaches(): void {
  for (const cache of clearedOnRecompute) cache.clear();
}

export function responseCacheStats(): ResponseCacheStats[] {
  return [...reported].map((cache) => cache.stats()).sort((a, b) => a.name.localeCompare(b.name));
}
