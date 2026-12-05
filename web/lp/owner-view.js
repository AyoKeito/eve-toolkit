// The owner view: a switch stored in one browser that makes the LP header health chip read every
// /api/health issue (`status` and `issues`), including the four the visitor fields leave out
// (server/src/api/health.ts operatorOnlyIssues: backup_failed, stale_backup,
// backup_rotation_failed, sde_refresh_failed). /lp/?ownerView=on turns it on in that browser and
// /lp/?ownerView=off turns it off. It lives in localStorage only: app.js applies it and removes the
// parameter from the address bar before it reads its own query parameters, so no API request,
// request URL, cache key, permalink or CSV link carries it.

export const ownerViewParam = "ownerView";
export const ownerViewStorageKey = "lp:ownerView";
const storedOn = "on";

/**
 * Applies an ownerView parameter in `search` (a location.search string) to the storage that
 * `getStorage` returns, and says whether the owner view is on.
 * - ownerView=on stores the switch and ownerView=off removes it. `search` then comes back without
 *   the parameter, every other parameter kept as written, for the caller to put in the address bar.
 * - Any other value, or several different values, changes nothing: the stored switch is read as
 *   usual, `search` is null (the address stays as it is) and `warn` names the two accepted values.
 * - No parameter: the stored switch is read and `search` is null.
 * Storage that throws or is missing (blocked storage, some private modes) leaves the owner view
 * off, and `warn` says the switch could not be stored, removed or read.
 * @param {{ search: string, getStorage: () => Storage | null | undefined, warn: (message: string, error?: unknown) => void }} options
 * @returns {{ ownerView: boolean, search: string | null }}
 */
export function applyOwnerViewSwitch({ search, getStorage, warn }) {
  const values = new URLSearchParams(search).getAll(ownerViewParam);
  if (values.length === 0) return { ownerView: readSwitch(getStorage, warn), search: null };
  const value = values.every((each) => each === values[0]) ? values[0] : null;
  if (value !== "on" && value !== "off") {
    warn(
      `LP ${ownerViewParam}=${values.join(" and ")} is not a value the owner view knows; use ${ownerViewParam}=on or ` +
        `${ownerViewParam}=off. The owner view switch did not change.`
    );
    return { ownerView: readSwitch(getStorage, warn), search: null };
  }
  return { ownerView: writeSwitch(getStorage, value === "on", warn), search: withoutParam(search, ownerViewParam) };
}

/**
 * The page's entry point: applies the switch from the address, removes the parameter from the
 * address bar (keeping the path, every other parameter and the hash), and returns whether the
 * owner view is on. Call it before anything reads or writes the page's query parameters.
 */
export function initializeOwnerView(win = window) {
  const { ownerView, search } = applyOwnerViewSwitch({
    search: win.location.search,
    getStorage: () => win.localStorage,
    warn: (message, error) => {
      if (error === undefined) console.warn(message);
      else console.warn(message, error);
    }
  });
  if (search !== null) win.history.replaceState(win.history.state, "", `${win.location.pathname}${search}${win.location.hash}`);
  return ownerView;
}

function usableStorage(getStorage) {
  // Reading window.localStorage itself throws where storage is blocked, so this runs inside the
  // callers' try blocks.
  const storage = getStorage();
  if (!storage) throw new Error("localStorage is not available");
  return storage;
}

function readSwitch(getStorage, warn) {
  let stored;
  try {
    stored = usableStorage(getStorage).getItem(ownerViewStorageKey);
  } catch (error) {
    warn("LP owner view could not be read: browser storage is not usable, so the health chip stays in visitor mode", error);
    return false;
  }
  if (stored === null) return false;
  if (stored === storedOn) return true;
  warn(`LP owner view: localStorage ${ownerViewStorageKey} holds ${JSON.stringify(stored)}, not "${storedOn}", so the health chip stays in visitor mode`);
  return false;
}

function writeSwitch(getStorage, on, warn) {
  try {
    const storage = usableStorage(getStorage);
    if (on) storage.setItem(ownerViewStorageKey, storedOn);
    else storage.removeItem(ownerViewStorageKey);
  } catch (error) {
    warn(
      `LP owner view could not be ${on ? "stored" : "removed"}: browser storage is not usable, so the health chip stays in visitor mode`,
      error
    );
    return false;
  }
  return on;
}

// `search` without every `name` parameter; the other parameters keep their order and their
// encoding as written.
function withoutParam(search, name) {
  const query = search.startsWith("?") ? search.slice(1) : search;
  const kept = query.split("&").filter((part) => part !== "" && !new URLSearchParams(part).has(name));
  return kept.length > 0 ? `?${kept.join("&")}` : "";
}
