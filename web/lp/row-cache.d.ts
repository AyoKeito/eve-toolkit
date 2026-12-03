export interface RowCacheStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface RowCacheOptions {
  prefix: string;
  maxEntries: number;
  maxSize: number;
  ownedPrefix?: string;
  warn?: (message: string, error: unknown) => void;
}

export interface RowCache {
  read(queryString: string): string | null;
  write(queryString: string, body: string): boolean;
  entries(): Array<{ key: string; size: number }>;
}

export interface LoadCachedThenNetworkOptions<Row> {
  cache: RowCache | null;
  queryString: string;
  fetchBody: (queryString: string) => Promise<string>;
  parse: (body: string) => Row[];
  showCached: (rows: Row[] | null) => void;
  showNetwork: (rows: Row[]) => void;
  isCurrent: () => boolean;
  warn?: (message: string, error: unknown) => void;
}

export function storedSize(key: string, value: string): number;
export function createRowCache(storage: RowCacheStorage, options: RowCacheOptions): RowCache;
export function loadCachedThenNetwork<Row>(
  options: LoadCachedThenNetworkOptions<Row>
): Promise<"network" | "unchanged" | "superseded">;
