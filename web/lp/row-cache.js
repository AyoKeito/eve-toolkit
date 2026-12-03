// Session cache of leaderboard response bodies, keyed by the request's query string, so a
// repeated filter state renders at once while the network request runs. Bounded by entry
// count and by size, evicting the least recently used entry first. Storage is injected
// (sessionStorage in the page, a fake in tests), and so are the fetch and render steps of
// loadCachedThenNetwork. No imports, no DOM.

// Size is counted in UTF-16 code units of key + value, the unit browsers apply the
// per-origin storage quota to (5,242,880 units in Chrome; other browsers can allow less,
// which the quota-error retry in write() covers).
export function storedSize(key, value) {
  return key.length + value.length;
}

function isQuotaError(error) {
  return (
    error?.name === "QuotaExceededError" ||
    error?.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    error?.code === 22 ||
    error?.code === 1014
  );
}

/**
 * @param storage a Web Storage object (getItem/setItem/removeItem/key/length)
 * @param options.prefix key prefix owned by this cache; the index lives at `${prefix}index`
 * @param options.maxEntries most bodies kept
 * @param options.maxSize most UTF-16 code units kept across all bodies and their keys
 * @param options.ownedPrefix every key under this prefix that the index does not list is
 *   deleted at start-up (bodies written by older versions of the page)
 * @param options.warn called once per failure that stops a body from being cached
 */
export function createRowCache(storage, { prefix, maxEntries, maxSize, ownedPrefix = prefix, warn = () => {} }) {
  const indexKey = `${prefix}index`;
  // Oldest first: [{ key, size }]. Mirrored to storage after every change.
  let entries = readIndex();
  removeUnlisted();

  function readIndex() {
    const raw = storage.getItem(indexKey);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed)
        ? parsed.filter((entry) => typeof entry?.key === "string" && Number.isFinite(entry?.size))
        : [];
    } catch (error) {
      warn("row cache index is not valid JSON; starting empty", error);
      return [];
    }
  }

  function removeUnlisted() {
    const listed = new Set(entries.map((entry) => entry.key));
    const stale = [];
    for (let index = 0; index < storage.length; index += 1) {
      const key = storage.key(index);
      if (key !== null && key.startsWith(ownedPrefix) && key !== indexKey && !listed.has(key)) stale.push(key);
    }
    for (const key of stale) storage.removeItem(key);
    // Drop index entries whose body is gone (removed by the browser or by hand).
    entries = entries.filter((entry) => storage.getItem(entry.key) !== null);
    writeIndex();
  }

  function writeIndex() {
    // The index is a few hundred bytes; if even that cannot be written the bodies it lists
    // are still valid, and the next start-up rebuilds from whatever index was last saved.
    try {
      storage.setItem(indexKey, JSON.stringify(entries));
    } catch (error) {
      warn("row cache index could not be saved", error);
    }
  }

  function totalSize() {
    return entries.reduce((sum, entry) => sum + entry.size, 0);
  }

  function remove(key) {
    storage.removeItem(key);
    entries = entries.filter((entry) => entry.key !== key);
  }

  function evictOldest() {
    const oldest = entries[0];
    if (!oldest) return false;
    remove(oldest.key);
    return true;
  }

  return {
    /** The cached body for this query string, or null. A hit becomes the newest entry. */
    read(queryString) {
      const key = `${prefix}${queryString}`;
      const body = storage.getItem(key);
      const position = entries.findIndex((entry) => entry.key === key);
      if (body === null) {
        if (position !== -1) {
          entries.splice(position, 1);
          writeIndex();
        }
        return null;
      }
      if (position === -1) {
        // Not ours to trust (no index entry): drop it rather than serve it.
        storage.removeItem(key);
        return null;
      }
      const [entry] = entries.splice(position, 1);
      entries.push(entry);
      writeIndex();
      return body;
    },

    /** Store a body; returns false when it was not cached (too large or storage refused). */
    write(queryString, body) {
      const key = `${prefix}${queryString}`;
      const size = storedSize(key, body);
      remove(key);
      if (size > maxSize) {
        writeIndex();
        warn("row cache skipped a response larger than the whole cache budget", { size, maxSize });
        return false;
      }
      while (entries.length >= maxEntries || totalSize() + size > maxSize) evictOldest();

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          storage.setItem(key, body);
          entries.push({ key, size });
          writeIndex();
          return true;
        } catch (error) {
          // Something else (other keys, a browser with a smaller quota) fills the storage:
          // free at least this body's size, oldest first, and retry once. Then give up on
          // this body; the page has already rendered it from the network.
          if (attempt === 0 && isQuotaError(error) && entries.length > 0) {
            let freed = 0;
            while (freed < size && entries.length > 0) {
              freed += entries[0].size;
              evictOldest();
            }
            continue;
          }
          storage.removeItem(key);
          writeIndex();
          warn("row cache could not store a response; rows still render from the network", error);
          return false;
        }
      }
      return false;
    },

    /** Keys and sizes, oldest first (for tests and debugging). */
    entries() {
      return entries.map((entry) => ({ ...entry }));
    }
  };
}

/**
 * One leaderboard load for a filter state. The cached body, when there is a usable one, is
 * shown at once; then the network body is fetched. The network body is shown and cached
 * only when its text differs from the cached text, so an identical answer leaves the table
 * on screen untouched: nothing is rebuilt and a row the user opened meanwhile stays open.
 * A load that a newer filter state superseded (isCurrent() false after the fetch) shows
 * and caches nothing and drops its error; an error of the current load is thrown.
 *
 * @param options.cache a cache from createRowCache, or null when storage is unusable
 * @param options.queryString the cache key, also passed to fetchBody
 * @param options.fetchBody resolves to the network response text, or rejects
 * @param options.parse response text to rows; throws on a malformed body
 * @param options.showCached called first, with the cached rows or null when none are cached
 * @param options.showNetwork called with the network rows when they differ from the cache
 * @param options.isCurrent false once a newer load has started
 * @param options.warn called when a cached body cannot be parsed (it is then not shown)
 * @returns "network" (network rows shown), "unchanged" (network text equals the cached
 *   text) or "superseded"
 */
export async function loadCachedThenNetwork({ cache, queryString, fetchBody, parse, showCached, showNetwork, isCurrent, warn = () => {} }) {
  const cachedBody = cache ? cache.read(queryString) : null;
  let cachedRows = null;
  if (cachedBody !== null) {
    try {
      cachedRows = parse(cachedBody);
    } catch (error) {
      warn("row cache entry is not valid JSON; loading from the network", error);
    }
  }
  showCached(cachedRows);

  let body;
  try {
    body = await fetchBody(queryString);
  } catch (error) {
    if (!isCurrent()) return "superseded";
    throw error;
  }
  if (!isCurrent()) return "superseded";
  if (cachedRows !== null && body === cachedBody) return "unchanged";
  const rows = parse(body);
  showNetwork(rows);
  cache?.write(queryString, body);
  return "network";
}
