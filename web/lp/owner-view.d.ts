export const ownerViewParam: "ownerView";
export const ownerViewStorageKey: "lp:ownerView";

/** The parts of Web Storage the owner view uses. */
export interface OwnerViewStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface OwnerViewSwitchOptions {
  /** A location.search string, with or without the leading "?". */
  search: string;
  /** Returns the browser's localStorage; may throw or return nothing where storage is blocked. */
  getStorage: () => OwnerViewStorage | null | undefined;
  warn: (message: string, error?: unknown) => void;
}

export interface OwnerViewSwitchResult {
  ownerView: boolean;
  /** The search string without ownerView for the address bar, or null to leave the address alone. */
  search: string | null;
}

export function applyOwnerViewSwitch(options: OwnerViewSwitchOptions): OwnerViewSwitchResult;

export interface OwnerViewWindow {
  location: { search: string; pathname: string; hash: string };
  history: { state: unknown; replaceState(state: unknown, unused: string, url: string): void };
  readonly localStorage: OwnerViewStorage | null | undefined;
}

export function initializeOwnerView(win?: OwnerViewWindow): boolean;
