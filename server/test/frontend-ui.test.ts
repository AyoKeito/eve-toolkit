import assert from "node:assert/strict";
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { load as loadHtml } from "cheerio";
import * as uiModel from "../../web/lp/ui-model.js";
import type { CorpListState, CorpOption, FactionOption, OfferRow } from "../../web/lp/ui-model.js";
import {
  accessTierLabel,
  classifyCloudflarePurge,
  classifyFetcherFreshness,
  classifyHealth,
  cargoFlag,
  DEFAULT_LP_PER_HOUR as CLIENT_DEFAULT_LP_PER_HOUR,
  defaultHiddenColumns,
  duplicateStoresDisabledReason,
  effectiveLpPerHour,
  formatDailyVolume,
  healthRefreshAction,
  healthStatusLineClass,
  initiallyExpandedKey,
  iskPerHourState,
  lpPerDayState,
  SMALL_SELLER_SHARE,
  matchOwnerSearch,
  offerIskPerLp,
  offerRoi,
  offerRowKey,
  optionalColumnKeys,
  ownerSearchStatus,
  parseHiddenColumns,
  resolveCorpOption,
  resolveLinkedCorp,
  resultsSummaryText,
  selectLatestFetcherStatus,
  summarizeDetailDrawer,
  tableColumnKeys,
  visibleColumnCount
} from "../../web/lp/ui-model.js";
import { createRowCache, loadCachedThenNetwork, type RowCacheStorage } from "../../web/lp/row-cache.js";
import { applyOwnerViewSwitch, initializeOwnerView, ownerViewStorageKey } from "../../web/lp/owner-view.js";
import { qualityFlagCodes } from "../src/calc/flags.js";
import { offerOrderBySql, sortExpr, sortValue } from "../src/calc/offer-sort.js";
import { DEFAULT_LP_PER_HOUR as SERVER_DEFAULT_LP_PER_HOUR, type Basis, type OfferCalc } from "../src/calc/offer-types.js";
import { canonicalOfferQuery, parseOfferQuery } from "../src/api/query.js";
import { enableMockTimers } from "./test-output.js";

// The LP modules import the shared ones by their served path (/shared/...). Map that prefix
// to web/shared so detail-drawer.js and health-chips.js load under node as they do in the page.
const sharedRootUrl = pathToFileURL(path.resolve("web/shared") + path.sep).href;
register(
  `data:text/javascript,${encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier.startsWith("/shared/")) return next(${JSON.stringify(sharedRootUrl)} + specifier.slice("/shared/".length), context);
  return next(specifier, context);
}`)}`
);

function importWebModule(relativePath: string): Promise<Record<string, unknown>> {
  return import(pathToFileURL(path.resolve(relativePath)).href) as Promise<Record<string, unknown>>;
}

test("search and Manufacturer mode agree with the API on fresh pages and restore prior filters on exit", () => {
  for (const search of ["", " - . ", "capital", "Éos", "北", "123"]) {
    for (const manufacturer of [false, true]) {
      const current = uiModel.createOfferFilterViews()(search, manufacturer);
      assert.ok(current);
      const query = parseOfferQuery({ query: { search, mode: manufacturer ? "manufacturer" : "" } } as never);
      assert.deepEqual(current.defaults, {
        bpc: query.bpc ?? "none", hideSuspicious: query.hideSuspicious,
        standardLpOnly: query.standardLpOnly, hideNoSecurity: query.hideNoSecurity
      });
    }
  }
  const change = uiModel.createOfferFilterViews();
  const defaults = change("", false)!.values;
  const board = { ...defaults, bpc: "sell" as const, standardLpOnly: true, hideNoSecurity: true };
  const broad = { ...defaults, hideSuspicious: false, bpc: "all" as const };
  assert.deepEqual(change("cap", false, board)?.values, broad);
  const narrowed = { ...broad, hideSuspicious: true, bpc: "none" as const };
  assert.equal(change("capital", false, narrowed), null, "typing keeps explicit search filters");
  const buildSearch = change("capital", true, narrowed)!.values;
  assert.deepEqual(buildSearch, { ...broad, bpc: "manufacture" });
  assert.deepEqual(change("capital", false, buildSearch)?.values, narrowed);
  assert.deepEqual(change("", false, narrowed)?.values, board);
  const build = change("", true, board)!.values;
  assert.deepEqual(build, { ...defaults, bpc: "manufacture" });
  assert.deepEqual(change("capital", true, build)?.values, buildSearch);
  assert.deepEqual(change("capital", false, buildSearch)?.values, broad, "new search forgets old overrides");
  assert.deepEqual(change(".", false, broad)?.values, board);
  assert.deepEqual(change("", false)?.values, defaults, "reset clears the snapshot");
});

test("offerIskPerLp uses explicit API value before display fallback", () => {
  assert.equal(offerIskPerLp({ isk_per_lp: 3910, isk_per_lp_instant: 2732.41, isk_per_lp_patient: 3842.18 }), 3910);
  assert.equal(offerIskPerLp({ isk_per_lp_instant: 2732.41, isk_per_lp_patient: 3842.18 }), 3842.18);
  assert.equal(offerIskPerLp({ isk_per_lp_instant: null, isk_per_lp_patient: undefined }), null);
});

test("offerIskPerLp can resolve buy, sell, and highest valuation bases", () => {
  const row = { isk_per_lp_instant: -12958.28, isk_per_lp_patient: 26447.11 };

  assert.equal(offerIskPerLp(row, "instantSell"), -12958.28);
  assert.equal(offerIskPerLp(row, "patientSell"), 26447.11);
  assert.equal(offerIskPerLp(row, "best"), 26447.11);
});

test("offerRoi follows the valuation basis and picks the winning route on best", () => {
  // A contract-priced sell row: no instant channel at all.
  const contractRow = { isk_per_lp_instant: null, isk_per_lp_patient: 96_600, roi_instant: null, roi_patient: 32.2 };
  assert.equal(offerRoi(contractRow, "best"), 32.2);
  assert.equal(offerRoi(contractRow, "instantSell"), null);
  assert.equal(offerRoi(contractRow, "patientSell"), 32.2);

  const marketRow = { isk_per_lp_instant: 2500, isk_per_lp_patient: 2000, roi_instant: 0.4, roi_patient: 0.3 };
  assert.equal(offerRoi(marketRow, "best"), 0.4);
});

test("formatDailyVolume renders whole-number daily volume labels", () => {
  assert.equal(formatDailyVolume(931.36), "931/d");
  assert.equal(formatDailyVolume(23_040.4), "23K/d");
  assert.equal(formatDailyVolume(746_410.9), "746K/d");
  assert.equal(formatDailyVolume(null), "-");
});

// The table's cells are right-aligned. 500.5 under 500.25 puts the decimal point one digit to
// the right of the one above it, so the ISK/LP and ROI columns print trailing zeros.
test("ISK/LP prints two decimals and ROI one, so a column's decimal points line up", async () => {
  const format = await importWebModule("web/lp/format.js");
  const iskPerLp = format.iskPerLp as (value: number | null | undefined) => string;
  const pctFormat = format.pctFormat as Intl.NumberFormat;

  assert.match(iskPerLp(500.5), /^500[.,]50$/);
  assert.match(iskPerLp(500.25), /^500[.,]25$/);
  assert.match(iskPerLp(3242), /^3\D?242[.,]00$/);
  assert.match(iskPerLp(-4763.333), /^-4\D?763[.,]33$/);
  assert.match(iskPerLp(0), /^0[.,]00$/);
  for (const missing of [null, undefined, Number.NaN]) assert.equal(iskPerLp(missing), "-");

  assert.match(pctFormat.format(1), /^100[.,]0\s?%$/);
  assert.match(pctFormat.format(0.4761), /^47[.,]6\s?%$/);
  assert.match(pctFormat.format(-0.12), /^-12[.,]0\s?%$/);

  // The three ISK/LP columns, the ISK/LP cell's tooltip and the drawer's ISK per LP line all
  // use it: the same figure reads the same wherever the page shows it.
  const appJs = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8");
  assert.match(appJs, /cells\.iskPerLp\.textContent = iskPerLp\(offerIskPerLp\(/);
  assert.match(appJs, /cells\.instant\.textContent = iskPerLp\(row\.isk_per_lp_instant\);/);
  assert.match(appJs, /cells\.patient\.textContent = iskPerLp\(row\.isk_per_lp_patient\);/);
  assert.match(appJs, /function iskPerLpTitle\(row\) \{[\s\S]*?\$\{iskPerLp\(value\)\} ISK\/LP/);
  assert.match(appJs, /cells\.roi\.textContent = isNoValue\(roiValue\) \? "-" : pctFormat\.format\(roiValue\);/);
});

test("cargoFlag marks heavy and very heavy rows by packaged volume", () => {
  assert.equal(cargoFlag({ cargo_m3: 100 }), null);
  assert.deepEqual(cargoFlag({ cargo_m3: 100.01 }), {
    code: "HEAVY",
    severity: "warn",
    message: "Heavy cargo above 100 m3"
  });
  assert.deepEqual(cargoFlag({ cargo_m3: 500.01 }), {
    code: "VERY_HEAVY",
    severity: "strong",
    message: "Very heavy cargo above 500 m3"
  });
});

test("classifyHealth reads visitor_status, so a backup or SDE check issue alone does not turn the chip, and a body without it is unavailable", () => {
  assert.deepEqual(classifyHealth({ status: "ok", issues: [], visitor_status: "ok", visitor_issues: [] }), { label: "Healthy", tone: "good" });
  // A failed backup only: /api/health status is degraded, the page's chip is not. Before: Needs attention.
  assert.deepEqual(classifyHealth({ status: "degraded", issues: ["backup_failed"], visitor_status: "ok", visitor_issues: [] }), {
    label: "Healthy",
    tone: "good"
  });
  assert.deepEqual(
    classifyHealth({ status: "degraded", issues: ["stale_fetcher:esi-prices-hot"], visitor_status: "degraded", visitor_issues: ["stale_fetcher:esi-prices-hot"] }),
    { label: "Needs attention", tone: "bad" }
  );
  // An older server's body has no visitor_status: unavailable, never healthy. Before: Healthy for status "ok".
  assert.deepEqual(classifyHealth({ status: "ok", issues: [] }), { label: "Unavailable", tone: "muted" });
  assert.deepEqual(classifyHealth({ status: "degraded", issues: ["backup_failed"] }), { label: "Unavailable", tone: "muted" });
  assert.deepEqual(classifyHealth({ visitor_status: "unknown-value" }), { label: "Unavailable", tone: "muted" });
  assert.deepEqual(classifyHealth(null), { label: "Unavailable", tone: "muted" });
  assert.equal(healthStatusLineClass(classifyHealth({ visitor_status: "ok" })), "ok");
  assert.equal(healthStatusLineClass(classifyHealth({ visitor_status: "degraded" })), "bad");
  assert.equal(healthStatusLineClass(classifyHealth({ status: "ok" })), "unknown");
});

// /api/health bodies of the shapes health-api.test.ts pins: a failed backup alone, an SDE check
// beside stale prices, a clean answer, and an older server's answer without the visitor fields.
const backupOnlyHealth = { status: "degraded", issues: ["backup_failed"], visitor_status: "ok", visitor_issues: [] };
const sdeAndPricesHealth = {
  status: "degraded",
  issues: ["stale_fetcher:esi-prices-hot", "sde_refresh_failed"],
  visitor_status: "degraded",
  visitor_issues: ["stale_fetcher:esi-prices-hot"]
};
const cleanHealth = { status: "ok", issues: [], visitor_status: "ok", visitor_issues: [] };
const olderServerHealth = { status: "degraded", issues: ["backup_failed"] };

test("classifyHealth with the owner view on reads status, so an operator-only issue alone turns the chip and a body without status is unavailable", () => {
  const owner = { ownerView: true };
  // Before: Healthy, since only visitor_status was read.
  assert.deepEqual(classifyHealth(backupOnlyHealth, owner), { label: "Needs attention", tone: "bad" });
  assert.equal(healthStatusLineClass(classifyHealth(backupOnlyHealth, owner)), "bad");
  for (const issue of ["stale_backup", "backup_rotation_failed", "sde_refresh_failed"]) {
    const body = { status: "degraded", issues: [issue], visitor_status: "ok", visitor_issues: [] };
    assert.deepEqual(classifyHealth(body, owner), { label: "Needs attention", tone: "bad" }, issue);
  }
  assert.deepEqual(classifyHealth(sdeAndPricesHealth, owner), { label: "Needs attention", tone: "bad" });
  assert.deepEqual(classifyHealth(cleanHealth, owner), { label: "Healthy", tone: "good" });
  assert.equal(healthStatusLineClass(classifyHealth(cleanHealth, owner)), "ok");
  // No status, or one the page does not know: unavailable, never healthy, also when visitor_status says ok.
  for (const body of [{ visitor_status: "ok", visitor_issues: [] }, { status: "unknown-value", visitor_status: "ok" }, null]) {
    assert.deepEqual(classifyHealth(body, owner), { label: "Unavailable", tone: "muted" }, JSON.stringify(body));
    assert.equal(healthStatusLineClass(classifyHealth(body, owner)), "unknown");
  }
  assert.deepEqual(classifyHealth(olderServerHealth, owner), { label: "Needs attention", tone: "bad" });
});

test("classifyHealth with the owner view off or never set is exactly the visitor classification", () => {
  const bodies = [backupOnlyHealth, sdeAndPricesHealth, cleanHealth, olderServerHealth, { visitor_status: "unknown-value" }, null];
  const expected = [
    { label: "Healthy", tone: "good" },
    { label: "Needs attention", tone: "bad" },
    { label: "Healthy", tone: "good" },
    { label: "Unavailable", tone: "muted" },
    { label: "Unavailable", tone: "muted" },
    { label: "Unavailable", tone: "muted" }
  ];
  assert.deepEqual(bodies.map((body) => classifyHealth(body)), expected);
  assert.deepEqual(bodies.map((body) => classifyHealth(body, {})), expected);
  assert.deepEqual(bodies.map((body) => classifyHealth(body, { ownerView: false })), expected);
  assert.deepEqual(
    bodies.map((body) => healthStatusLineClass(classifyHealth(body, { ownerView: false }))),
    ["ok", "bad", "ok", "unknown", "unknown", "unknown"]
  );
});

/** Web Storage stand-in for the owner view; `fail` makes the named method throw as blocked storage does. */
function ownerViewStorage(initial: Record<string, string> = {}, fail: Array<"getItem" | "setItem" | "removeItem"> = []) {
  const items = new Map(Object.entries(initial));
  const blocked = (method: string) => {
    if (fail.includes(method as "getItem")) throw new DOMException("The operation is insecure.", "SecurityError");
  };
  return {
    items,
    getItem(key: string): string | null {
      blocked("getItem");
      return items.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      blocked("setItem");
      items.set(key, value);
    },
    removeItem(key: string): void {
      blocked("removeItem");
      items.delete(key);
    }
  };
}

test("?ownerView=on and ?ownerView=off set the switch in this browser and leave the address without the parameter, every other parameter kept", () => {
  const warnings: unknown[][] = [];
  const warn = (...args: unknown[]) => warnings.push(args);
  const storage = ownerViewStorage();
  const apply = (search: string) => applyOwnerViewSwitch({ search, getStorage: () => storage, warn });

  // Never set: visitor mode, the address stays as it is.
  assert.deepEqual(apply("?corp=1000035&sortBy=roi"), { ownerView: false, search: null });
  // On: stored, and the parameter leaves the address; the others keep their order and spelling.
  assert.deepEqual(apply("?corp=1000035&ownerView=on&search=mid+grade%20crystal"), {
    ownerView: true,
    search: "?corp=1000035&search=mid+grade%20crystal"
  });
  assert.equal(storage.items.get(ownerViewStorageKey), "on");
  // Stored: a later visit without the parameter is in owner view.
  assert.deepEqual(apply(""), { ownerView: true, search: null });
  assert.deepEqual(apply("?ownerView=on"), { ownerView: true, search: "" });
  // Off: removed, and the parameter leaves the address.
  assert.deepEqual(apply("?ownerView=off&n=100"), { ownerView: false, search: "?n=100" });
  assert.equal(storage.items.has(ownerViewStorageKey), false);
  assert.deepEqual(apply("?basis=best"), { ownerView: false, search: null });
  assert.deepEqual(warnings, []);

  // Any other value changes nothing and names the two accepted values.
  storage.items.set(ownerViewStorageKey, "on");
  for (const search of ["?ownerView=yes", "?ownerView=", "?ownerView=ON", "?ownerView=on&ownerView=off"]) {
    warnings.length = 0;
    assert.deepEqual(apply(search), { ownerView: true, search: null }, search);
    assert.equal(storage.items.get(ownerViewStorageKey), "on", search);
    assert.equal(warnings.length, 1, search);
    assert.match(String(warnings[0]?.[0]), /use ownerView=on or ownerView=off\. The owner view switch did not change\./, search);
  }
  storage.items.delete(ownerViewStorageKey);
  warnings.length = 0;
  assert.deepEqual(apply("?ownerView=1"), { ownerView: false, search: null });
  assert.equal(storage.items.has(ownerViewStorageKey), false);
  assert.equal(warnings.length, 1);

  // A stored value the switch never writes is visitor mode, and says so.
  warnings.length = 0;
  storage.items.set(ownerViewStorageKey, "true");
  assert.deepEqual(apply(""), { ownerView: false, search: null });
  assert.match(String(warnings[0]?.[0]), /holds "true", not "on"/);
});

test("the owner view switch survives blocked storage: the chip stays in visitor mode and the console says why", () => {
  const cases: Array<{ search: string; storage: () => unknown; message: RegExp; after: string | null }> = [
    { search: "?ownerView=on&corp=1", storage: () => ownerViewStorage({}, ["setItem"]), message: /could not be stored/, after: "?corp=1" },
    { search: "?ownerView=off", storage: () => ownerViewStorage({ [ownerViewStorageKey]: "on" }, ["removeItem"]), message: /could not be removed/, after: "" },
    { search: "", storage: () => ownerViewStorage({ [ownerViewStorageKey]: "on" }, ["getItem"]), message: /could not be read/, after: null },
    // Reading window.localStorage itself throws in some browsers with storage blocked.
    {
      search: "?ownerView=on",
      storage: () => {
        throw new DOMException("The operation is insecure.", "SecurityError");
      },
      message: /could not be stored/,
      after: ""
    },
    { search: "", storage: () => null, message: /could not be read/, after: null }
  ];
  for (const { search, storage, message, after } of cases) {
    const warnings: unknown[][] = [];
    const result = applyOwnerViewSwitch({ search, getStorage: storage as () => null, warn: (...args: unknown[]) => warnings.push(args) });
    assert.deepEqual(result, { ownerView: false, search: after }, search);
    assert.equal(warnings.length, 1, search);
    assert.match(String(warnings[0]?.[0]), message, search);
    assert.match(String(warnings[0]?.[0]), /the health chip stays in visitor mode/, search);
  }
});

test("initializeOwnerView rewrites the address bar only to drop ownerView, keeping the path, the other parameters and the hash", (t) => {
  const warn = t.mock.method(console, "warn", () => undefined);
  const fakeWindow = (search: string, storage: ReturnType<typeof ownerViewStorage>) => {
    const replaced: Array<[unknown, string, string]> = [];
    const win = {
      location: { search, pathname: "/lp/", hash: "#rows" },
      history: {
        state: { kept: true },
        replaceState: (state: unknown, unused: string, url: string) => {
          replaced.push([state, unused, url]);
        }
      },
      localStorage: storage
    };
    return { win, replaced };
  };
  const storage = ownerViewStorage();
  const on = fakeWindow("?sortBy=roi&ownerView=on&corp=1000035", storage);
  assert.equal(initializeOwnerView(on.win), true);
  assert.deepEqual(on.replaced, [[{ kept: true }, "", "/lp/?sortBy=roi&corp=1000035#rows"]]);
  const plain = fakeWindow("?sortBy=roi", storage);
  assert.equal(initializeOwnerView(plain.win), true);
  assert.deepEqual(plain.replaced, []);
  const off = fakeWindow("?ownerView=off", storage);
  assert.equal(initializeOwnerView(off.win), false);
  assert.deepEqual(off.replaced, [[{ kept: true }, "", "/lp/#rows"]]);
  const other = fakeWindow("?ownerView=maybe", storage);
  assert.equal(initializeOwnerView(other.win), false);
  assert.deepEqual(other.replaced, []);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]?.arguments[0]), /ownerView=maybe is not a value the owner view knows/);
});

// A browser that blocks site storage throws on any localStorage or sessionStorage access. app.js
// runs setInitialFilterPanel while the module loads, so one unguarded access stops the page before
// it requests any data.
test("app.js touches localStorage and sessionStorage only inside a try block", () => {
  const lines = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8").split("\n");
  const accesses = lines
    .map((line, index) => ({ line, index }))
    // `localStorage.getItem(...)`, `window.sessionStorage;`: the object used, not the word in a message.
    .filter(({ line }) => !line.trim().startsWith("//") && /(^|[^\w"'`])(window\.)?(localStorage|sessionStorage)(\.\w|;\s*$)/.test(line));
  // filtersCollapsed read and write, the manufacturing ribbon read and write, the display
  // settings read and write (the Advanced fold, the Columns menu), the row cache.
  assert.equal(accesses.length, 7, `storage accesses found on lines: ${accesses.map(({ index }) => index + 1).join(", ")}`);
  for (const { line, index } of accesses) {
    assert.match(lines[index - 1] ?? "", /\btry \{\s*$/, `app.js line ${index + 1} reads or writes storage outside a try block: ${line.trim()}`);
  }
  // The filter panel helpers say so in the console instead of failing silently.
  const appJs = lines.join("\n");
  assert.match(appJs, /function readFiltersCollapsed\(\) \{\s*try \{[\s\S]*?\} catch \(error\) \{\s*console\.warn\(/);
  assert.match(appJs, /function writeFiltersCollapsed\(collapsed\) \{\s*try \{[\s\S]*?\} catch \(error\) \{\s*console\.warn\(/);
  assert.match(appJs, /function setInitialFilterPanel\(\) \{\s*const stored = readFiltersCollapsed\(\);/);
  assert.match(appJs, /if \(persist\) writeFiltersCollapsed\(collapsed\);/);
});

test("app.js applies the owner view before it reads or writes its query parameters, and no URL it builds can carry ownerView", () => {
  const appJs = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8");
  const ownerViewJs = fs.readFileSync(path.resolve("web/lp/owner-view.js"), "utf8");
  // buildParams (the address bar, the CSV link, the offers request and its row-cache key) and
  // readParams read only the controls, and ownerView is not one of them.
  const controls = appJs.match(/const controls\s*=\s*\[([\s\S]*?)\]/);
  assert.ok(controls, "controls array not found");
  assert.doesNotMatch(controls[1]!, /ownerView/);
  assert.match(appJs, /function buildParams\(\) \{[\s\S]*?const params = new URLSearchParams\(\);\s*for \(const id of controls\)/);
  assert.match(appJs, /function readParams\(\) \{\s*const params = new URLSearchParams\(window\.location\.search\);[\s\S]*?for \(const id of controls\)/);
  // The switch is applied, and the parameter dropped from the address, before any of that runs.
  const applied = appJs.indexOf("\nconst ownerView = initializeOwnerView();\n");
  assert.ok(applied > 0, "initializeOwnerView() is not called at the top level");
  for (const call of ["\nconst rowCache = openRowCache();\n", "\nreadParams();\n", "\nloadInitialData();\n"]) {
    assert.ok(appJs.indexOf(call) > applied, `${call.trim()} runs before initializeOwnerView()`);
  }
  // Outside comments, app.js names ownerView twice: the answer, and handing it to the health chips.
  const code = appJs
    .split("\n")
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
  assert.deepEqual(code.match(/\bownerView\b/g), ["ownerView", "ownerView"]);
  assert.match(code, /startHealthRefresh\(\{ ownerView \}\)/);
  // The switch module sends nothing anywhere.
  assert.doesNotMatch(ownerViewJs, /\bfetch\(|apiFetch|XMLHttpRequest|sendBeacon|document\.cookie/);
});

test("classifyCloudflarePurge maps purge records to edge chip tones", () => {
  const nowMs = Date.parse("2026-06-07T12:00:00.000Z");

  assert.deepEqual(classifyCloudflarePurge(null, nowMs).tone, "muted");

  const fresh = classifyCloudflarePurge({ status: "ok", at: "2026-06-07T11:45:00.000Z" }, nowMs);
  assert.equal(fresh.label, "Edge purged");
  assert.equal(fresh.tone, "good");

  const stale = classifyCloudflarePurge({ status: "ok", at: "2026-06-07T08:00:00.000Z" }, nowMs);
  assert.equal(stale.label, "Edge purge stale");
  assert.equal(stale.tone, "warn");

  const failing = classifyCloudflarePurge(
    { status: "error", status_code: 400, error: "Invalid API Token", at: "2026-06-07T11:45:00.000Z" },
    nowMs
  );
  assert.equal(failing.label, "Edge purge failing");
  assert.equal(failing.tone, "bad");
  assert.match(failing.detail, /HTTP 400/);
  assert.match(failing.detail, /Invalid API Token/);

  const off = classifyCloudflarePurge({ status: "skipped", reason: "missing_api_token", at: "2026-06-07T11:45:00.000Z" }, nowMs);
  assert.equal(off.label, "Edge purge off");
  assert.equal(off.tone, "muted");
  assert.match(off.detail, /missing_api_token/);
});

test("selectLatestFetcherStatus picks the newest successful price fetcher", () => {
  const fetchers = [
    { name: "esi-prices-cold", last_success: "2026-05-19T12:05:00.000Z" },
    { name: "esi-prices-hot", last_success: "2026-05-19T14:00:00.000Z" }
  ];

  const selected = selectLatestFetcherStatus(fetchers, ["esi-prices-hot", "esi-prices-cold"]);

  assert.equal(selected?.name, "esi-prices-hot");
});

test("classifyFetcherFreshness treats daily LP updates as fresh inside the health window", () => {
  const nowMs = Date.parse("2026-05-19T14:17:00.000Z");

  assert.deepEqual(
    classifyFetcherFreshness(
      { name: "esi-lp", last_success: "2026-05-19T11:39:45.846Z", last_error_at: null },
      48 * 60 * 60 * 1000,
      nowMs
    ),
    { tone: "good", issue: null }
  );
  assert.equal(
    classifyFetcherFreshness(
      { name: "esi-prices-cold", last_success: "2026-05-19T11:59:00.000Z", last_error_at: null },
      2 * 60 * 60 * 1000,
      nowMs
    ).tone,
    "bad"
  );
});

test("summarizeDetailDrawer lists every required item and build material and caps the products and source orders", () => {
  const summary = summarizeDetailDrawer({
    corp_name: "DED",
    corp_station: "Yulai VIII - Moon 12 - DED Logistic Support",
    corp_system: "Yulai",
    corp_security: 1,
    runs: 1,
    capital_required: 302000000,
    build_cost: 45600000,
    sales_targets: [
      { name: "Stormbringer", quantity: 1, walk: { avg_price: 353000000, total_value: 353000000, orders: [{ price: 353000000, consumed_qty: 1, location_id: 60003760 }] } }
    ],
    input_lines: [
      { name: "Triglavian Sublight Telemeter", quantity: 100, walk: { avg_price: 956, total_value: 95600 } },
      { name: "Triglavian Transconduit Datacaster", quantity: 600, walk: { avg_price: 420696.5, total_value: 252417900 } }
    ],
    build_lines: [
      { name: "Tritanium", quantity: 540000, walk: { avg_price: 3.45, total_value: 1863000 } },
      { name: "Pyerite", quantity: 180000, walk: { avg_price: 16.87, total_value: 3036856 } },
      { name: "Mexallon", quantity: 36000, walk: { avg_price: 64.75, total_value: 2331000 } },
      { name: "Isogen", quantity: 10000, walk: { avg_price: 214.9, total_value: 2149000 } },
      { name: "Nocxium", quantity: 2500, walk: { avg_price: 724.86, total_value: 1812156 } }
    ]
  });

  assert.ok(summary);
  assert.equal(summary.store.station, "Yulai VIII - Moon 12 - DED Logistic Support");
  assert.equal(summary.products.items.length, 1);
  assert.equal(summary.requiredItems.items.length, 2);
  assert.equal(summary.buildMaterials.items.length, 5);
  assert.equal(summary.buildMaterials.remaining, 0);
  assert.equal(summary.buildMaterials.names, "Tritanium, Pyerite, Mexallon, Isogen, Nocxium");
  assert.equal(summary.buildMaterials.totalCost, 11192012);
  assert.equal(summary.sourceOrders.items.length, 1);
});

test("the drawer shows a sell-order listing as units valued at the cheapest ask, not as consumed orders", async () => {
  // A /api/offers/:id row: the listing's walk carries the ask it is valued at, and no consumed orders.
  const summary = summarizeDetailDrawer({
    corp_name: "Zainou",
    sales_targets: [
      {
        name: "Zainou 'Gypsy' Signature Analysis SA-705",
        quantity: 10,
        walk: {
          requested_qty: 10,
          total_value: 1_320_000_000,
          avg_price: 132_000_000,
          insufficient_depth: false,
          ask: { price: 132_000_000, order_id: 7482141236, location_id: 60003760, system_id: 30000142, is_jita44: 1 }
        }
      }
    ] as unknown as OfferRow["sales_targets"]
  });
  assert.ok(summary);
  // The same line the server's sourceOrderLines builds: 10 x 132M.
  assert.deepEqual(summary.sourceOrders.items, [
    {
      name: "Zainou 'Gypsy' Signature Analysis SA-705",
      quantity: 10,
      totalValue: 1_320_000_000,
      avgPrice: 132_000_000,
      locationId: 60003760,
      insufficientDepth: false,
      listing: true
    }
  ]);
  assert.equal(summary.products.items[0]?.totalValue, 1_320_000_000);

  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const sourceOrderHtml = drawer.sourceOrderHtml as (item: unknown) => string;
  const productLineHtml = drawer.productLineHtml as (item: unknown) => string;
  const sourceParts = (item: unknown) => {
    const $ = loadHtml(sourceOrderHtml(item));
    return { what: $("span:not(.where)").text(), where: $("span.where").text(), children: $("body").children().length };
  };
  // Three lines: the item, the quantity and price, and the place. A summary made in the
  // browser has no station names, so the place is the station's id.
  const listing = sourceParts(summary.sourceOrders.items[0]);
  assert.equal(listing.children, 3);
  assert.match(listing.what, /^10 units valued at the cheapest ask 132\D?000\D?000$/);
  assert.equal(listing.where, "Station 60003760");
  // A buy-order sale keeps its consumed-order line, with the station by name when the server sent it.
  const consumed = sourceParts({
    name: "Zainou 'Gypsy' Signature Analysis SA-705",
    quantity: 2,
    avgPrice: 103_800_000,
    locationId: 60003760,
    locationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant"
  });
  assert.match(consumed.what, /^2 @ 103\D?800\D?000$/);
  assert.equal(consumed.where, "Jita IV - Moon 4 - Caldari Navy Assembly Plant");
  // An output with no ask says so instead of "- ISK", from a served summary or a full row alike.
  const noAsk = summarizeDetailDrawer({
    sales_targets: [
      { name: "Republic Fleet 220mm Autocannon", quantity: 1, walk: { requested_qty: 1, total_value: null, avg_price: null, insufficient_depth: false, ask: null } }
    ] as unknown as OfferRow["sales_targets"]
  });
  assert.ok(noAsk);
  assert.deepEqual(noAsk.products.items[0], {
    name: "Republic Fleet 220mm Autocannon",
    quantity: 1,
    totalValue: null,
    avgPrice: null,
    locationId: null,
    insufficientDepth: false,
    unpriced: true
  });
  assert.equal(noAsk.sourceOrders.total, 0);
  const unlisted = loadHtml(productLineHtml(noAsk.products.items[0]))("span").text();
  assert.equal(unlisted, "1 unit / no sell orders");
});

test("a build material line gives the name, the quantity and what that many cost", async () => {
  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const materialLineHtml = drawer.materialLineHtml as (item: unknown) => string;
  const parts = (item: unknown) => {
    const $ = loadHtml(materialLineHtml(item));
    return { name: $("strong").text(), quantity: $("span.qty").text(), cost: $("span.cost").text(), each: $("span.cost").attr("title"), children: $("body").children().length };
  };

  // Lines of live rows (2026-12-06), as /api/offers serves them in detail_summary.buildMaterials.items.
  const biopaste = parts({ name: "Gel-Matrix Biopaste", quantity: 501, totalValue: 64_578_900, avgPrice: 128_900, insufficientDepth: false });
  assert.equal(biopaste.children, 3);
  assert.equal(biopaste.name, "Gel-Matrix Biopaste");
  assert.equal(biopaste.quantity, "× 501");
  assert.match(biopaste.cost, /^64[.,]58M ISK$/);
  assert.match(biopaste.each ?? "", /^avg 128\D?900 ISK each$/);
  // A large quantity keeps its separators: 15 million Tritanium is not "15041664".
  const tritanium = parts({ name: "Tritanium", quantity: 15_041_664, totalValue: 58_942_714.09, avgPrice: 3.918629886294495, insufficientDepth: false });
  assert.match(tritanium.quantity, /^× 15\D041\D664$/);
  assert.match(tritanium.cost, /^58[.,]94M ISK$/);
  assert.match(tritanium.each ?? "", /^avg 3[.,]92 ISK each$/);

  // A material with no sell orders has no cost: the line says so and makes up no price.
  const unpriced = parts({ name: "Antikythera Element", quantity: 1, totalValue: null, avgPrice: null, insufficientDepth: false, unpriced: true });
  assert.equal(unpriced.quantity, "× 1");
  assert.equal(unpriced.cost, "no sell orders");
  assert.equal(unpriced.each, undefined);
  // A name is text, never markup.
  const hostile = materialLineHtml({ name: '<img src=x onerror="alert(1)">', quantity: 2, totalValue: 10, avgPrice: 5 });
  assert.doesNotMatch(hostile, /<img/);
  assert.match(hostile, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);

  // The drawer's summary carries every material, not a capped few, so the list is complete.
  const eighteen = Array.from({ length: 18 }, (_, index) => ({ type_id: 100 + index, name: `Material ${index + 1}`, quantity: index + 1, walk: { requested_qty: index + 1, filled_qty: index + 1, total_value: 1000 * (index + 1), avg_price: 1000, insufficient_depth: false } }));
  const summary = summarizeDetailDrawer({ build_lines: eighteen } as unknown as OfferRow);
  assert.ok(summary);
  assert.equal(summary.buildMaterials.items.length, 18);
  assert.equal(summary.buildMaterials.remaining, 0);
  assert.deepEqual(summary.buildMaterials.items.map((item: { quantity: number | null }) => item.quantity), eighteen.map((line) => line.quantity));
});

test("the drawer writes one unit in the singular", async () => {
  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const unitsLabel = drawer.unitsLabel as (quantity: number) => string;
  const requiredLineHtml = drawer.requiredLineHtml as (item: unknown) => string;
  const fillEstimateTitle = drawer.fillEstimateTitle as (row: unknown) => string;
  assert.equal(unitsLabel(1), "1 unit");
  assert.equal(unitsLabel(2), "2 units");
  assert.equal(unitsLabel(0), "0 units");
  assert.match(unitsLabel(15_041_664), /^15\D041\D664 units$/);

  // Required items of Ammatar Navy Cap Recharger (live row, 2026-12-06).
  const line = (item: unknown) => loadHtml(requiredLineHtml(item))("span").text();
  assert.match(line({ name: "Cap Recharger I", quantity: 1, totalValue: 48_490, avgPrice: 48_490 }), /^1 unit \/ avg 48\D?490$/);
  assert.match(line({ name: "Republic Fleet Commander Insignia II", quantity: 4, totalValue: 5_380_000, avgPrice: 1_345_000 }), /^4 units \/ avg 1\D?345\D?000$/);
  assert.equal(line({ name: "State Military Stockpile Supply Package", quantity: 1, totalValue: null, avgPrice: null, unpriced: true }), "1 unit / no sell orders");
  // A name is text, never markup.
  assert.doesNotMatch(requiredLineHtml({ name: "<b>x</b>", quantity: 1, avgPrice: 1 }), /<b>/);

  // 'Pluto' Ice Harvesting Drone (live row): one unit is listed ahead of the seller.
  assert.match(
    fillEstimateTitle({ days_to_fill: 5.42, fill_queue_ahead: 1, avg_daily_volume_28d: 1.85, product_value_patient: 1_424_500_000 }),
    / 1 unit is already listed at or below that price and sells first\. /
  );
});

test("a source order names its station; a player structure and an older body show the id", async () => {
  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const orderPlace = drawer.orderPlace as (item: unknown) => string;
  const sourceOrderHtml = drawer.sourceOrderHtml as (item: unknown) => string;
  assert.equal(
    orderPlace({ locationId: 60003760, locationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant" }),
    "Jita IV - Moon 4 - Caldari Navy Assembly Plant"
  );
  // A player structure has no public name, so the server sends null for it. This id held 32
  // of the 100 best buy-order rows on 2026-12-06.
  assert.equal(orderPlace({ locationId: 1044752365771, locationName: null }), "Player structure 1044752365771");
  // A body stored before the server sent names has no locationName at all.
  assert.equal(orderPlace({ locationId: 60003760 }), "Station 60003760");
  // An output priced from contracts sits nowhere: the line has no place.
  assert.equal(orderPlace({ locationId: null }), "");
  assert.equal(loadHtml(sourceOrderHtml({ name: "Caracal Navy Issue Blueprint", quantity: 1, avgPrice: 18_000_000, locationId: null }))("span.where").length, 0);
  // A station's name is text, never markup.
  const hostile = sourceOrderHtml({ name: "Odysseus", quantity: 1, avgPrice: 5, locationId: 60003760, locationName: '<img src=x onerror="alert(1)">' });
  assert.doesNotMatch(hostile, /<img/);
});

test("the store block names the other stores that sell the offer and links each to its mission hubs", async () => {
  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const otherStoresHtml = drawer.otherStoresHtml as (summary: unknown, row: unknown) => string;
  const storeSectionHtml = drawer.storeSectionHtml as (summary: unknown, row: unknown) => string;
  const option = (corp_id: number, corp_name: string, access_risk_tier = "HIGHSEC") => ({ corp_id, corp_name, access_risk_tier });
  const stores = (html: string) => loadHtml(`<dl>${html}</dl>`);

  // Ammatar Navy Cap Recharger (live row, 2026-12-06): the table says "Ammatar Consulate +2".
  const row = {
    corp_id: 1000126,
    corp_name: "Ammatar Consulate",
    access_risk_tier: "HIGHSEC",
    store_count: 3,
    store_options: [option(1000126, "Ammatar Consulate"), option(1000123, "Ammatar Fleet"), option(1000154, "Nefantar Miner Association", "LOWSEC")]
  };
  const three = stores(otherStoresHtml({ store: { storeCount: 3 } }, row));
  assert.equal(three("dt").text(), "Also sold by");
  // The row's own store is not repeated; each other one opens its mission hubs.
  assert.deepEqual(
    three("dd a").toArray().map((link) => [three(link).text(), three(link).attr("href"), three(link).attr("title")]),
    [
      ["Ammatar Fleet", "/agents/?corp=1000123", "Highsec access. Opens the mission hubs of Ammatar Fleet."],
      ["Nefantar Miner Association", "/agents/?corp=1000154", "Lowsec access. Opens the mission hubs of Nefantar Miner Association."]
    ]
  );
  assert.equal(three("details").length, 0);

  // Up to eight other stores are all named. From nine on, six are named and the rest fold
  // behind "+N more" (42 stores sell Zainou 'Beancounter' Reprocessing RX-802).
  const many = (others: number) => ({ corp_id: 1, store_options: [option(1, "Own Store"), ...Array.from({ length: others }, (_, index) => option(100 + index, `Corp ${index + 1}`))] });
  const eight = stores(otherStoresHtml({ store: { storeCount: 9 } }, many(8)));
  assert.equal(eight("dd > a").length, 8);
  assert.equal(eight("details").length, 0);
  const fortyOne = stores(otherStoresHtml({ store: { storeCount: 42 } }, many(41)));
  assert.equal(fortyOne("dd > a").length, 6);
  assert.equal(fortyOne("details > summary").text(), "+35 more");
  assert.equal(fortyOne("details a").length, 35);
  assert.equal(fortyOne("details a").last().text(), "Corp 41");

  // One store: no such row. A grouped row that does not list its stores keeps the bare count.
  assert.equal(otherStoresHtml({ store: { storeCount: 1 } }, { corp_id: 1 }), "");
  assert.equal(otherStoresHtml({ store: {} }, { corp_id: 1, store_options: [option(1, "Own Store")] }), "");
  const bare = stores(otherStoresHtml({ store: { storeCount: 3 } }, { corp_id: 1 }));
  assert.equal(bare("dt").text(), "Stores");
  assert.equal(bare("dd").text(), "3");
  // A corporation's name is text, never markup, in the link and in its title.
  const hostile = otherStoresHtml({ store: { storeCount: 2 } }, { corp_id: 1, store_options: [option(1, "Own Store"), option(2, '"><img src=x>')] });
  assert.doesNotMatch(hostile, /<img/);

  // In the block the row sits between Access and Runs, and the block still ends with Agents.
  const summary = summarizeDetailDrawer(row as OfferRow);
  assert.ok(summary);
  const block = loadHtml(storeSectionHtml(summary, row));
  const labels = block(".mini-dl > div > dt").toArray().map((element) => block(element).text());
  assert.deepEqual(labels, ["HQ station", "HQ system", "Access", "Also sold by", "Runs", "Capital", "Agents"]);
});

// Three rows of a production copy (2026-12-06) with the fee amounts the server sends.
const ammatarNavyCapRecharger = {
  offer_name: "Ammatar Navy Cap Recharger",
  lp_cost: 7000,
  isk_cost: 2_800_000,
  product_value_instant: 31_350_000,
  sale_fees_instant: 2_351_250,
  product_value_patient: 41_840_000,
  sale_fees_patient: 4_393_200,
  patient_adjustment: 0,
  input_cost: 22_318_490,
  build_cost: 0,
  job_cost: 0,
  net_profit_instant: 3_880_260,
  net_profit_patient: 12_328_310,
  isk_per_lp_instant: 554.3228571428572,
  isk_per_lp_patient: 1761.1871428571428
};
// Manufacturer mode with market fees off: a build, a job fee, and no fee on the listing.
const odysseusBuild = {
  offer_name: "Odysseus Blueprint (manufacture)",
  lp_cost: 250_000,
  isk_cost: 250_000_000,
  product_value_instant: 1_851_000_000,
  sale_fees_instant: 138_825_000,
  product_value_patient: 1_958_000_000,
  sale_fees_patient: 0,
  patient_adjustment: 0,
  input_cost: 0,
  build_cost: 1_033_293_655.47,
  job_cost: 40_279_339.01796426,
  net_profit_instant: 388_602_005.5120357,
  net_profit_patient: 634_427_005.5120357,
  isk_per_lp_instant: 1554.4080220481428,
  isk_per_lp_patient: 2537.708022048143
};
// Realistic valuation: the listing pays for its relists and its wait, and selling at once loses.
const surgicalProbeRealistic = {
  offer_name: "Surgical Warp Disrupt Probe",
  lp_cost: 150,
  isk_cost: 50_000,
  product_value_instant: 11_660_000,
  sale_fees_instant: 874_500,
  product_value_patient: 18_990_000,
  sale_fees_patient: 1_993_950,
  patient_adjustment: 502_797.29107714724,
  input_cost: 11_660_000,
  build_cost: 0,
  job_cost: 0,
  net_profit_instant: -924_500,
  net_profit_patient: 4_783_252.708922853,
  isk_per_lp_instant: -6163.333333333333,
  isk_per_lp_patient: 31_888.35139281902
};

test("a build price is per finished unit and changes only the drawer's sell calculation", async () => {
  // Three blueprint runs produce 30 units. The original listing includes a
  // wait adjustment that does not describe the price the player expects.
  const row = Object.freeze({
    ...odysseusBuild, runs: 3, lp_cost: 1000, capital_required: 20_000,
    isk_cost: 1_000, input_cost: 2_000, build_cost: 16_000, job_cost: 1_000,
    product_value_patient: 60_000, sale_fees_patient: 6_300, patient_adjustment: 3_000,
    net_profit_patient: 30_700, isk_per_lp_patient: 30.7,
    sales_targets: [{ name: "Built product", quantity: 30 }]
  });
  const summary = { ...summarizeDetailDrawer(row)!, buildSaleFeeRate: 0.105 };
  const sale = uiModel.manualBuildSale(row, summary, "1,000");
  assert.deepEqual(sale, {
    product_value_patient: 30_000, sale_fees_patient: 3_150, patient_adjustment: 0,
    net_profit_patient: 6_850, isk_per_lp_patient: 6.85, roi_patient: 0.3425
  });
  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const profit = drawer.profitSectionHtml as (row: unknown, summary: unknown, sale?: unknown) => string;
  const market = profit(row, summary);
  const custom = loadHtml(profit(row, summary, sale));
  assert.equal(custom(".profit-head span").last().text(), "Your price");
  assert.equal(custom(".profit-wait").length, 0);
  assert.match(custom(".profit-net .gain").last().text(), /^6[.,]85K$/);
  assert.match(custom(".profit-ratio span").last().text(), /^6[.,]85$/);
  const original = loadHtml(market);
  for (const line of ["sale", "fees", "store", "required", "materials", "job", "net", "ratio"]) {
    const buy = `.profit-${line} [role=cell]`;
    assert.equal(custom(buy).first().text(), original(buy).first().text(), line);
  }
  assert.equal(profit(row, summary, uiModel.manualBuildSale(row, summary, "")), market);
  const loss = uiModel.manualBuildSale(row, { ...summary, buildSaleFeeRate: 0 }, "500");
  assert.equal(loss?.sale_fees_patient, 0);
  assert.equal(loss?.net_profit_patient, -5000);
  assert.equal(loss?.isk_per_lp_patient, -5);
  assert.equal(loss?.roi_patient, -0.25);
  assert.equal(loadHtml(profit(row, summary, loss))(".loss").length, 2);
});

test("manual build prices work without a market ask and never make missing costs free", () => {
  const row = {
    ...odysseusBuild, lp_cost: 100, capital_required: 4_000, product_value_patient: null,
    sale_fees_patient: null, net_profit_patient: null, isk_per_lp_patient: null,
    sales_targets: [{ name: "Built product", quantity: 5, walk: { ask: null } }]
  };
  const summary = { ...summarizeDetailDrawer(row)!, buildSaleFeeRate: 0.05 };
  assert.equal(uiModel.manualBuildSale(row, summary, "1000")?.net_profit_patient, 750);
  const unknown = uiModel.manualBuildSale({ ...row, build_cost: null, capital_required: null }, summary, "1000");
  assert.equal(unknown?.sale_fees_patient, 250);
  assert.equal(unknown?.net_profit_patient, null);
  assert.equal(unknown?.isk_per_lp_patient, null);
  assert.equal(unknown?.roi_patient, null);
  const noCost = uiModel.manualBuildSale({ ...row, lp_cost: 0, capital_required: 0 }, summary, "1000");
  assert.equal(noCost?.net_profit_patient, 4750);
  assert.equal(noCost?.roi_patient, null);
  assert.equal(noCost?.isk_per_lp_patient, null);
  assert.equal(uiModel.manualBuildSale(row, summarizeDetailDrawer(row)!, "1000"), null, "no build fee rate");
  assert.equal(uiModel.manualBuildSale(row, { ...summary, products: { ...summary.products, total: 2 } }, "1000"), null);
});

test("manual build prices parse grouped and fractional ISK without accepting partial numbers", () => {
  const row = { ...odysseusBuild, capital_required: 500, sales_targets: [{ quantity: 1 }] };
  const summary = { ...summarizeDetailDrawer(row)!, buildSaleFeeRate: 0 };
  for (const text of ["1234.50", "1,234.5", " 1 234.50 ", "1\u202f234,50", "1.234,50", "1234,50"]) {
    assert.equal(uiModel.manualBuildSale(row, summary, text)?.product_value_patient, 1234.5, text);
  }
  assert.equal(uiModel.manualBuildSale(row, summary, "0.01")?.product_value_patient, 0.01);
  for (const text of ["", "  ", "-1", "0", "0.00", "Infinity", "1e12", "1.2345", "1234.56a", "2,34,500", "1 2", "99".repeat(12)]) {
    assert.equal(uiModel.manualBuildSale(row, summary, text), null, text);
  }
});

test("the profit lines of a row add up to its net profit, on both ways to sell", () => {
  const { profitLedger } = uiModel;
  const keysOf = (row: OfferRow) => profitLedger(row)?.lines.map((line) => line.key);
  const sum = (row: OfferRow, side: "instant" | "patient") => {
    const ledger = profitLedger(row);
    assert.ok(ledger);
    return ledger.lines.filter((line) => line.key !== "net" && line.key !== "ratio").reduce((total, line) => total + (line[side].value ?? 0), 0);
  };
  const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.01, `${actual} is not ${expected}`);

  for (const row of [ammatarNavyCapRecharger, odysseusBuild, surgicalProbeRealistic]) {
    close(sum(row, "instant"), row.net_profit_instant);
    close(sum(row, "patient"), row.net_profit_patient);
    const ledger = profitLedger(row);
    assert.equal(ledger?.lpCost, row.lp_cost);
    const net = ledger?.lines.find((line) => line.key === "net");
    assert.deepEqual(net?.instant, { value: row.net_profit_instant, unknown: false });
    assert.deepEqual(net?.patient, { value: row.net_profit_patient, unknown: false });
    const ratio = ledger?.lines.find((line) => line.key === "ratio");
    assert.deepEqual(ratio?.patient, { value: row.isk_per_lp_patient, unknown: false });
  }
  // Only the lines a row has: no materials or job line without a build, no wait line
  // outside the realistic valuation.
  assert.deepEqual(keysOf(ammatarNavyCapRecharger), ["sale", "fees", "store", "required", "net", "ratio"]);
  assert.deepEqual(keysOf(odysseusBuild), ["sale", "fees", "store", "materials", "job", "net", "ratio"]);
  assert.deepEqual(keysOf(surgicalProbeRealistic), ["sale", "fees", "wait", "store", "required", "net", "ratio"]);
  // Costs are negative amounts; a fee of nothing is 0, not -0.
  const fees = profitLedger(odysseusBuild)?.lines.find((line) => line.key === "fees");
  assert.deepEqual(fees, { key: "fees", label: "Market fees", instant: { value: -138_825_000, unknown: false }, patient: { value: 0, unknown: false } });
  const wait = profitLedger(surgicalProbeRealistic)?.lines.find((line) => line.key === "wait");
  assert.deepEqual(wait?.instant, { value: 0, unknown: false });
  assert.equal(wait?.patient.value, -502_797.29107714724);
  // A required item the server priced at 0 ISK total still has its line when the offer lists one.
  const freeInput = profitLedger({ ...ammatarNavyCapRecharger, input_cost: 0, input_lines: [{ name: "Cap Recharger I", quantity: 1, walk: { total_value: 0, avg_price: 0 } }] });
  assert.ok(freeInput?.lines.some((line) => line.key === "required"));
});

test("the profit block says unknown for a cost with no sell orders and leaves out what does not exist", () => {
  const { profitLedger } = uiModel;
  const line = (row: OfferRow, key: string) => profitLedger(row)?.lines.find((entry) => entry.key === key);
  const unknown = { value: null, unknown: true };
  const none = { value: null, unknown: false };

  // A required item nobody sells: its cost and everything built on it are unknown, not 0.
  // The sale side is still known.
  const unpriced = { ...ammatarNavyCapRecharger, input_cost: null, net_profit_instant: null, net_profit_patient: null, isk_per_lp_instant: null, isk_per_lp_patient: null };
  assert.deepEqual(line(unpriced, "required"), { key: "required", label: "Required items", instant: unknown, patient: unknown });
  assert.deepEqual(line(unpriced, "net"), { key: "net", label: "Net profit", instant: unknown, patient: unknown });
  assert.deepEqual(line(unpriced, "ratio"), { key: "ratio", label: "ISK per LP", instant: unknown, patient: unknown });
  assert.deepEqual(line(unpriced, "sale")?.instant, { value: 31_350_000, unknown: false });
  // The same for a build material nobody sells.
  const unbuilt = { ...odysseusBuild, build_cost: null, net_profit_instant: null, net_profit_patient: null };
  assert.deepEqual(line(unbuilt, "materials")?.patient, unknown);
  assert.deepEqual(line(unbuilt, "net")?.patient, unknown);

  // A copy priced from contracts has no buy orders to sell into: that column is empty, not 0.
  const contractOnly = { ...ammatarNavyCapRecharger, net_profit_instant: null, isk_per_lp_instant: null };
  assert.deepEqual(line(contractOnly, "sale")?.instant, none);
  assert.deepEqual(line(contractOnly, "fees")?.instant, none);
  assert.deepEqual(line(contractOnly, "net")?.instant, none);
  assert.equal(line(contractOnly, "net")?.patient.value, 12_328_310);
  // An output with no ask to list at: the Sell column has no sale value and no result.
  const noAsk = { ...ammatarNavyCapRecharger, product_value_patient: null, sale_fees_patient: null, net_profit_patient: null, isk_per_lp_patient: null };
  assert.deepEqual(line(noAsk, "sale")?.patient, none);
  assert.deepEqual(line(noAsk, "fees")?.patient, none);
  assert.deepEqual(line(noAsk, "net")?.patient, none);
  assert.equal(line(noAsk, "net")?.instant.value, 3_880_260);

  // A body stored before the server sent the fee amounts has no sum to show.
  const { sale_fees_instant: _instant, sale_fees_patient: _patient, patient_adjustment: _wait, ...older } = ammatarNavyCapRecharger;
  assert.equal(profitLedger(older), null);
  // The same for a row the server rebuilt without its stored summary: it sends null.
  assert.equal(profitLedger({ ...ammatarNavyCapRecharger, sale_fees_instant: null }), null);
  assert.equal(profitLedger(null), null);
});

test("the profit block prints the sum as a table with a Buy and a Sell column", async () => {
  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const profitSectionHtml = drawer.profitSectionHtml as (row: unknown, summary: unknown) => string | null;
  const table = (row: OfferRow) => {
    const html = profitSectionHtml(row, summarizeDetailDrawer(row));
    assert.ok(html);
    const $ = loadHtml(html);
    return {
      $,
      lines: $('.profit-table [role="row"]')
        .toArray()
        .map((element) => $(element).children().toArray().map((cell) => $(cell).text()))
    };
  };

  const plain = table(ammatarNavyCapRecharger);
  assert.match(plain.$("h3").text(), /^Profit7\D?000 LP$/);
  assert.equal(plain.$('.profit-table[role="table"]').length, 1);
  assert.deepEqual(plain.lines[0], ["Line", "Buy", "Sell"]);
  assert.deepEqual(plain.lines.map((cells) => cells[0]).slice(1), ["Sale value", "Market fees", "LP store ISK", "Required items", "Net profit", "ISK per LP"]);
  assert.match(plain.lines[1]!.slice(1).join(" "), /^31[.,]35M 41[.,]84M$/);
  assert.match(plain.lines[2]!.slice(1).join(" "), /^-2[.,]35M -4[.,]39M$/);
  assert.match(plain.lines[3]!.slice(1).join(" "), /^-2[.,]8M -2[.,]8M$/);
  assert.match(plain.lines[4]!.slice(1).join(" "), /^-22[.,]32M -22[.,]32M$/);
  assert.match(plain.lines[5]!.slice(1).join(" "), /^3[.,]88M 12[.,]33M$/);
  assert.match(plain.lines[6]!.slice(1).join(" "), /^554[.,]32 1\D?761[.,]19$/);
  // The ratio keeps its trailing zeros, as the table's ISK/LP columns do.
  const roundRatios = table({ ...ammatarNavyCapRecharger, isk_per_lp_instant: 500.5, isk_per_lp_patient: 3242 });
  assert.match(roundRatios.lines[6]!.slice(1).join(" "), /^500[.,]50 3\D?242[.,]00$/);
  // Every line and both columns say what they are.
  assert.equal(plain.$('.profit-table [role="rowheader"]:not([title])').length, 0);
  assert.match(plain.$('[role="columnheader"]').eq(1).attr("title") ?? "", /buy orders/);
  assert.match(plain.$('[role="columnheader"]').eq(2).attr("title") ?? "", /sell order/);
  assert.equal(plain.$(".profit-net .gain").length, 2);
  assert.equal(plain.$(".loss").length, 0);

  // A loss is marked on the net line and on the ratio; the listing's gain stays a gain.
  const realistic = table(surgicalProbeRealistic);
  assert.deepEqual(realistic.lines.map((cells) => cells[0]).slice(1), ["Sale value", "Market fees", "Relists and wait", "LP store ISK", "Required items", "Net profit", "ISK per LP"]);
  assert.match(realistic.lines[3]!.slice(1).join(" "), /^0 -502[.,]8K$/);
  assert.deepEqual(realistic.$(".profit-net [role='cell']").toArray().map((cell) => realistic.$(cell).attr("class")), ["loss", "gain"]);
  assert.deepEqual(realistic.$(".profit-ratio [role='cell']").toArray().map((cell) => realistic.$(cell).attr("class")), ["loss", undefined]);

  // Unknown costs read "unknown", figures that do not exist read "-".
  const unpriced = table({ ...ammatarNavyCapRecharger, input_cost: null, net_profit_instant: null, net_profit_patient: null, isk_per_lp_instant: null, isk_per_lp_patient: null });
  assert.deepEqual(unpriced.lines[4]!.slice(1), ["unknown", "unknown"]);
  assert.deepEqual(unpriced.lines[5]!.slice(1), ["unknown", "unknown"]);
  const contractOnly = table({ ...ammatarNavyCapRecharger, net_profit_instant: null, isk_per_lp_instant: null });
  assert.equal(contractOnly.lines[1]![1], "-");
  assert.equal(contractOnly.lines[5]![1], "-");
  // An offer that costs no LP has no ratio, and the tooltip says why.
  const noLp = table({ ...ammatarNavyCapRecharger, lp_cost: 0, isk_per_lp_instant: null, isk_per_lp_patient: null });
  assert.deepEqual(noLp.lines.at(-1)!.slice(1), ["-", "-"]);
  assert.match(noLp.$(".profit-ratio [role='rowheader']").attr("title") ?? "", /costs no LP/);

  // No fee amounts, no block.
  assert.equal(profitSectionHtml({ lp_cost: 7000, isk_cost: 2_800_000 }, summarizeDetailDrawer({ lp_cost: 7000 })), null);
});

test("a drawer is made of the blocks that have something in them, and they share its width", async () => {
  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const drawerBlockKeys = drawer.drawerBlockKeys as (summary: unknown, row: unknown) => string[];
  const drawerColumns = drawer.drawerColumns as (keys: string[]) => string;
  const product = { name: "Ammatar Navy Cap Recharger", quantity: 1, walk: { total_value: 31_350_000, avg_price: 31_350_000, orders: [{ price: 31_350_000, consumed_qty: 1, location_id: 60003760 }] } };
  const input = { name: "Cap Recharger I", quantity: 1, walk: { total_value: 48_490, avg_price: 48_490 } };
  const material = { name: "Tritanium", quantity: 15_041_664, walk: { total_value: 58_942_714.09, avg_price: 3.92 } };
  const keysOf = (row: OfferRow) => drawerBlockKeys(summarizeDetailDrawer(row), row);

  // A plain offer: no build block. A built one with no required items: no required block.
  assert.deepEqual(keysOf({ ...ammatarNavyCapRecharger, sales_targets: [product], input_lines: [input] }), ["store", "products", "orders", "required", "profit"]);
  assert.deepEqual(keysOf({ ...odysseusBuild, sales_targets: [product], build_lines: [material] }), ["store", "products", "orders", "build", "profit"]);
  assert.deepEqual(keysOf({ ...odysseusBuild, sales_targets: [product], input_lines: [input], build_lines: [material] }), ["store", "products", "orders", "required", "build", "profit"]);
  // Nothing to sell into and nothing to buy, on a body with no fee amounts: two blocks.
  assert.deepEqual(keysOf({ corp_name: "Sisters of EVE" }), ["store", "products"]);

  // One column for each block. The build block is the widest: it holds three columns of its own.
  assert.equal(drawerColumns(["store", "products"]), "minmax(0, 1.2fr) minmax(0, 0.95fr)");
  assert.equal(
    drawerColumns(["store", "products", "orders", "required", "build", "profit"]),
    "minmax(0, 1.2fr) minmax(205px, 0.95fr) minmax(0, 0.95fr) minmax(0, 0.95fr) minmax(0, 1.6fr) minmax(288px, 1.2fr)"
  );
});

test("a drawer list copies as name, tab, quantity, one item a line, and only when it is whole", () => {
  const { multibuyText } = uiModel;
  const item = (name: string, quantity: number | null) => ({ name, quantity });
  const group = (items: Array<{ name: string; quantity: number | null }>, extra: Partial<{ remaining: number; total: number }> = {}) => ({
    items,
    remaining: 0,
    total: items.length,
    names: "",
    totalCost: null,
    ...extra
  });
  // Quantities are plain digits: the game does not read "15,041,664" as a number.
  assert.equal(
    multibuyText(group([item("Tritanium", 15_041_664), item("Auto-Integrity Preservation Seal", 471), item("Core Temperature Regulator", 1)])),
    "Tritanium\t15041664\nAuto-Integrity Preservation Seal\t471\nCore Temperature Regulator\t1"
  );
  // A capped list (a body stored before the server sent every required item) is not copied:
  // a shopping list with an item missing would pass for a complete one.
  assert.equal(multibuyText(group([item("Cap Recharger I", 1)], { remaining: 1, total: 2 })), null);
  assert.equal(multibuyText(group([item("Cap Recharger I", 1)], { total: 2 })), null);
  // A line with no name or no whole, positive quantity makes the list unusable.
  assert.equal(multibuyText(group([item("Tritanium", 1.5)])), null);
  assert.equal(multibuyText(group([item("Tritanium", null)])), null);
  assert.equal(multibuyText(group([item("Tritanium", 0)])), null);
  assert.equal(multibuyText(group([item("", 5)])), null);
  assert.equal(multibuyText(group([])), null);
  assert.equal(multibuyText(null), null);

  // The lists of a real summary are whole: every required item is there, not three and "+1 more".
  const four = Array.from({ length: 4 }, (_, index) => ({ name: `Insignia ${index + 1}`, quantity: index + 1, walk: { total_value: 1000, avg_price: 1000 } }));
  const summary = summarizeDetailDrawer({ input_lines: four });
  assert.ok(summary);
  assert.equal(summary.requiredItems.items.length, 4);
  assert.equal(summary.requiredItems.remaining, 0);
  assert.equal(multibuyText(summary.requiredItems), "Insignia 1\t1\nInsignia 2\t2\nInsignia 3\t3\nInsignia 4\t4");
});

test("the drawer says why a row has no fill estimate: no ask to list at, no market history, or both", async () => {
  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const fillEstimateText = drawer.fillEstimateText as (row: unknown) => string;
  // Real rows of a production copy (2026-12-04), as /api/offers serves them.
  // Republic Fleet 220mm Autocannon: 12 days of history at 3.8 a day, but not one sell order.
  assert.equal(
    fillEstimateText({ days_to_fill: null, fill_queue_ahead: 0, avg_daily_volume_28d: 3.82142857142857, product_value_patient: null }),
    "No sell-order estimate (no sell orders)"
  );
  // Vehement Blueprint (manufacture): the built hull has an ask but no 28-day volume.
  assert.equal(
    fillEstimateText({ days_to_fill: null, fill_queue_ahead: 0, avg_daily_volume_28d: null, product_value_patient: 22_695_000_000 }),
    "No sell-order estimate (no market history)"
  );
  // Gratuity for Warden Connection Harmonic: neither.
  assert.equal(
    fillEstimateText({ days_to_fill: null, fill_queue_ahead: 0, avg_daily_volume_28d: null, product_value_patient: null }),
    "No sell-order estimate (no sell orders, no market history)"
  );
  // A row with an estimate says how long: Zainou 'Gypsy' SA-705 at runs=10, 52 days.
  assert.equal(
    fillEstimateText({ days_to_fill: 52, fill_queue_ahead: 3, avg_daily_volume_28d: 0.5, product_value_patient: 1_320_000_000 }),
    "Sells in about 7 weeks as a sell order"
  );

  // Several outputs (a variant: no live offer has two products today). product_value_patient is
  // null when any output has no ask, so it does not say whether the primary output has one.
  const vehementLine = { name: "Vehement", quantity: 1, totalValue: 22_695_000_000, avgPrice: 22_695_000_000, insufficientDepth: false };
  const autocannonLine = { name: "Republic Fleet 220mm Autocannon", quantity: 1, totalValue: null, avgPrice: null, insufficientDepth: false, unpriced: true };
  const twoOutputs = (items: unknown[]) => ({
    days_to_fill: null,
    fill_queue_ahead: 0,
    avg_daily_volume_28d: null,
    product_value_patient: null,
    detail_summary: { products: { items, remaining: 0, total: 2, names: "", totalCost: null, unpriced: true } }
  });
  // The primary output (the hull) has an ask but no history; the second output has no ask. Before:
  // "no sell orders, no market history".
  assert.equal(fillEstimateText(twoOutputs([vehementLine, autocannonLine])), "No sell-order estimate (no market history)");
  // The primary output's own line has no ask: both causes.
  assert.equal(fillEstimateText(twoOutputs([autocannonLine, vehementLine])), "No sell-order estimate (no sell orders, no market history)");
  // The buy-order basis lists buy-order sales, which carry no ask: only the missing history is known.
  const instantLines = [vehementLine, { ...autocannonLine, unpriced: undefined }];
  assert.equal(fillEstimateText(twoOutputs(instantLines)), "No sell-order estimate (no market history)");
  // With history, a missing estimate can only be the primary output's missing ask.
  assert.equal(
    fillEstimateText({ ...twoOutputs([vehementLine, autocannonLine]), avg_daily_volume_28d: 3.82142857142857 }),
    "No sell-order estimate (no sell orders)"
  );
  // A full row (/api/offers/:id) carries the walks: the primary listing's ask decides.
  const fullRow = (primaryAsk: null | { price: number }) => ({
    days_to_fill: null,
    avg_daily_volume_28d: null,
    product_value_patient: null,
    sales_targets: [{ walk: { ask: primaryAsk } }, { walk: { ask: null } }]
  });
  assert.equal(fillEstimateText(fullRow({ price: 22_695_000_000 })), "No sell-order estimate (no market history)");
  assert.equal(fillEstimateText(fullRow(null)), "No sell-order estimate (no sell orders, no market history)");
});

test("the no-ask chip on a product is the NO_SELL_ORDERS row flag and opens its own row of the flag table, like a cost leg's UNPRICED_INPUT chip", async () => {
  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const flags = await importWebModule("web/lp/flags.js");
  const flagDocHref = flags.flagDocHref as (flag: unknown) => string;
  // Before: an UNPRICED_INPUT chip whose "?" opened Depth Walking, since no row flag existed.
  assert.deepEqual(drawer.unpricedListingChip, { code: "NO_SELL_ORDERS", severity: "strong", message: "No sell orders: listing value unknown" });
  // Before: all three opened the top of the flag table (#quality-flags).
  assert.equal(flagDocHref(drawer.unpricedListingChip), "/lp/about.html#flag-no-sell-orders");
  assert.equal(flagDocHref(drawer.unpricedCostChip), "/lp/about.html#flag-unpriced-input");
  assert.equal(flagDocHref({ code: "INSUFFICIENT_DEPTH", severity: "strong" }), "/lp/about.html#flag-insufficient-depth");
  assert.equal(flagDocHref({ code: "RISK_LOWSEC", severity: "warn" }), "/lp/about.html#risk-and-access");
  // The chip opens the NO_SELL_ORDERS row, which describes the no-ask case and links to Depth Walking.
  const about = loadHtml(fs.readFileSync(path.resolve("web/lp/about.html"), "utf8"));
  const row = about("#flag-no-sell-orders");
  assert.equal(row.length, 1);
  assert.equal(row.find("td code").first().text(), "NO_SELL_ORDERS");
  assert.match(row.find('td[data-label="Rule"]').text(), /^An output has no sell order and no contract ask, so a sell-order listing has no price/);
  assert.equal(row.find('td[data-label="Rule"] a').attr("href"), "#depth-walking");
  assert.equal(row.find('td[data-label="Severity"]').text(), "Strong");
  const depthWalking = about("#depth-walking").nextUntil("h2").text();
  assert.match(depthWalking, /A product with no sell order and no contract ask at all has no listing value/);
  assert.match(depthWalking, /Such a row carries the strong NO_SELL_ORDERS flag and is hidden while Hide suspicious is on\./);
});

test("every flag code has a row with its own id in the about page's flag table, and its chip's ? opens that row", async () => {
  const flags = await importWebModule("web/lp/flags.js");
  const flagNames = flags.flagNames as Record<string, string>;
  const flagIcons = flags.flagIcons as Record<string, string>;
  const flagRowId = flags.flagRowId as (code: string) => string;
  const flagDocHref = flags.flagDocHref as (flag: unknown) => string;
  const about = loadHtml(fs.readFileSync(path.resolve("web/lp/about.html"), "utf8"));
  const table = about("#quality-flags").nextAll("table.methodology-table").first();
  assert.equal(table.length, 1, "the flag table follows #quality-flags");
  // A heading row opens each group of flags (server/test/about-page.test.ts); every other row is a flag's.
  const tableRows = table.find("tbody > tr").not(".flag-group");
  assert.equal(table.find("tbody > tr.flag-group [id], tbody > tr.flag-group[id], tbody > tr.flag-group code").length, 0);
  // The codes with no row of their own in the flag table, by id.
  const codesWithoutRow = (codes: readonly string[]) =>
    codes.filter((code) => {
      const row = tableRows.filter((_index, element) => about(element).attr("id") === flagRowId(code));
      return row.length !== 1 || row.find("td code").first().text() !== code || about(`[id="${flagRowId(code)}"]`).length !== 1;
    });

  // The codes come from code, not from a list kept here: the server's qualityFlagCodes
  // (QualityFlag["code"] is derived from it) and every code web/lp/flags.js has a label for. A code
  // added to either later without a row fails this test, as the made-up code below does.
  const codes = [...new Set<string>([...qualityFlagCodes, ...Object.keys(flagNames)])].sort();
  assert.equal(qualityFlagCodes.length, 15);
  assert.equal(codes.length, 21);
  assert.deepEqual(codesWithoutRow(codes), []);
  assert.deepEqual(codesWithoutRow(["LOW_VOLUME", "A_CODE_ADDED_LATER"]), ["A_CODE_ADDED_LATER"]);
  // Every row of the table carries the id of its own code, so no row is left without one.
  assert.equal(tableRows.length, codes.length);
  tableRows.each((_index, element) => {
    assert.equal(about(element).attr("id"), flagRowId(about(element).find("td code").first().text()));
  });
  assert.equal(flagRowId("CONTRACT_PRICED_INPUT"), "flag-contract-priced-input");

  // Every code the server can send has a label and an icon on the page.
  for (const code of qualityFlagCodes) {
    assert.ok(Object.hasOwn(flagNames, code), `web/lp/flags.js has no label for ${code}`);
    assert.ok(Object.hasOwn(flagIcons, code), `web/lp/flags.js has no icon for ${code}`);
  }
  assert.deepEqual(Object.keys(flagIcons).sort(), Object.keys(flagNames).sort());

  // The "?" opens the code's own row; the risk chips keep Risk And Access, which explains the
  // tiers together; a code this page does not know opens the top of the table, which keeps its id.
  for (const code of codes) {
    const expected = code.startsWith("RISK_") ? "/lp/about.html#risk-and-access" : `/lp/about.html#${flagRowId(code)}`;
    assert.equal(flagDocHref({ code }), expected, code);
  }
  assert.equal(flagDocHref({ code: "A_CODE_ADDED_LATER" }), "/lp/about.html#quality-flags");
  assert.equal(about("h2#quality-flags").length, 1);
  assert.equal(about('a[href="#quality-flags"]').length, 1);
});

test("a flag chip's ? link is built in a browser without Object.hasOwn (Safari before 15.4)", async () => {
  const flags = await importWebModule("web/lp/flags.js");
  const flagDocHref = flags.flagDocHref as (flag: unknown) => string;
  const hasOwn = Object.getOwnPropertyDescriptor(Object, "hasOwn");
  assert.ok(hasOwn, "this Node has Object.hasOwn to remove");
  // Removed for the synchronous calls below only, the way an older Safari lacks it. Before the fix
  // flagDocHref threw a TypeError here, which stopped renderFlags from drawing the row.
  assert.ok(Reflect.deleteProperty(Object, "hasOwn"));
  try {
    assert.equal(flagDocHref({ code: "LOW_VOLUME" }), "/lp/about.html#flag-low-volume");
    assert.equal(flagDocHref({ code: "CONTRACT_PRICED_INPUT" }), "/lp/about.html#flag-contract-priced-input");
    assert.equal(flagDocHref({ code: "A_CODE_ADDED_LATER" }), "/lp/about.html#quality-flags");
    // A name every object inherits is not a code the page has a label for.
    assert.equal(flagDocHref({ code: "toString" }), "/lp/about.html#quality-flags");
  } finally {
    Object.defineProperty(Object, "hasOwn", hasOwn);
  }
  assert.equal(typeof Object.hasOwn, "function");
});

test("resolveCorpOption resolves exact visible corporation names", () => {
  const corp = resolveCorpOption(
    [
      { corp_id: 1000137, name: "DED" },
      { corp_id: 1000125, name: "CONCORD" }
    ],
    "DED"
  );

  assert.equal(corp?.corp_id, 1000137);
});

test("ui model does not expose collapsible movers state", () => {
  assert.equal("shouldKeepMoverPanelOpen" in uiModel, false);
});

test("summarizeDetailDrawer returns null totalCost when all item values are null", () => {
  const summary = summarizeDetailDrawer({
    corp_name: "Test Corp",
    corp_station: "Test Station",
    corp_system: "Test System",
    corp_security: 1,
    runs: 1,
    capital_required: 0,
    build_cost: 0,
    sales_targets: [{ name: "Unpriced Item", quantity: 1, walk: { orders: [] } }],
    input_lines: [],
    build_lines: []
  });

  assert.ok(summary);
  assert.equal(summary.products.totalCost, null);
});

test("summarizeDetailDrawer returns numeric totalCost when items have values", () => {
  const summary = summarizeDetailDrawer({
    corp_name: "Test Corp",
    corp_station: "Test Station",
    corp_system: "Test System",
    corp_security: 1,
    runs: 1,
    capital_required: 0,
    build_cost: 0,
    sales_targets: [
      { name: "Item A", quantity: 1, walk: { avg_price: 100, total_value: 100, orders: [] } },
      { name: "Item B", quantity: 1, walk: { orders: [] } }
    ],
    input_lines: [],
    build_lines: []
  });

  assert.ok(summary);
  assert.equal(summary.products.totalCost, 100);
});

test("summarizeDetailDrawer shows an input with no sell orders as unpriced, not as 0 ISK", () => {
  // A live row (no server detail_summary): the Navy hull's supply package has buy orders only,
  // so its sell-side walk filled nothing.
  const summary = summarizeDetailDrawer({
    corp_name: "Federal Defense Union",
    runs: 1,
    capital_required: null,
    input_lines: [
      { name: "State Military Stockpile Supply Package", quantity: 1, walk: { filled_qty: 0, total_value: 0, avg_price: 0, insufficient_depth: true, orders: [] } },
      { name: "Imperial Navy Lieutenant Insignia", quantity: 5, walk: { filled_qty: 5, total_value: 5000000, avg_price: 1000000, insufficient_depth: false, orders: [] } }
    ],
    build_lines: [
      { name: "Tritanium", quantity: 540000, walk: { filled_qty: 540000, total_value: 2133000, avg_price: 3.95, insufficient_depth: false, orders: [] } },
      { name: "Life Support Backup Unit", quantity: 25, walk: { filled_qty: 0, total_value: 0, avg_price: 0, insufficient_depth: true, orders: [] } }
    ]
  });

  assert.ok(summary);
  assert.equal(summary.store.capitalRequired, null);
  assert.deepEqual(summary.requiredItems.items[0], {
    name: "State Military Stockpile Supply Package",
    quantity: 1,
    totalValue: null,
    avgPrice: null,
    locationId: null,
    insufficientDepth: false,
    unpriced: true
  });
  assert.equal(summary.requiredItems.items[1].totalValue, 5000000);
  assert.equal(summary.requiredItems.totalCost, null);
  assert.equal(summary.requiredItems.unpriced, true);
  // The Backup Unit's empty walk makes the build total unknown, not 2.133M.
  assert.equal(summary.buildMaterials.items[0].totalValue, 2133000);
  assert.equal(summary.buildMaterials.items[1].unpriced, true);
  assert.equal(summary.buildMaterials.totalCost, null);
  assert.equal(summary.buildMaterials.unpriced, true);
});

test("summarizeDetailDrawer keeps an absent cost absent, not unknown, when no leg is unpriced", () => {
  // A row without detail_summary or capital: nothing in it lacks sell orders, so the drawer
  // keeps "- ISK" for capital and the empty build total instead of saying "unknown".
  const summary = summarizeDetailDrawer({
    corp_name: "Federal Defense Union",
    runs: 1,
    input_lines: [
      { name: "Imperial Navy Lieutenant Insignia", quantity: 5, walk: { filled_qty: 5, total_value: 5000000, avg_price: 1000000, insufficient_depth: false, orders: [] } }
    ],
    build_lines: []
  });

  assert.ok(summary);
  assert.equal(summary.store.capitalRequired, null);
  assert.equal(summary.requiredItems.unpriced, undefined);
  assert.equal(summary.requiredItems.totalCost, 5000000);
  assert.equal(summary.buildMaterials.totalCost, null);
  assert.equal(summary.buildMaterials.unpriced, undefined);
});

// ---------------------------------------------------------------------------
// Real rows from the recomputed reference database (sortBy=roi and default bodies).
// ---------------------------------------------------------------------------

// Rank 1 of sortBy=roi: an offer that costs no LP, so it has no ISK/LP at all.
const antipharmakonToxot = {
  offer_id: 1000130016217,
  corp_id: 1000130,
  corp_name: "Sisters of EVE",
  risk_tier: "NULLSEC",
  access_risk_tier: "HIGHSEC",
  corp_system: "X-7OMU",
  corp_station: "X-7OMU IV - Moon 3 - Sisters of EVE Academy",
  corp_security: -0.141435,
  offer_name: "Antipharmakon Toxot",
  lp_cost: 0,
  isk_cost: 2000000,
  runs: 1,
  net_profit_instant: 41697000,
  net_profit_patient: 44853250,
  isk_per_lp: null,
  isk_per_lp_instant: null,
  isk_per_lp_patient: null,
  capital_required: 2000000,
  roi_instant: 20.8485,
  roi_patient: 22.426625,
  contract_priced: false,
  isk_per_hour: null,
  flags: [],
  rank: 1,
  detail_summary: {
    store: {
      corpName: "Sisters of EVE",
      station: "X-7OMU IV - Moon 3 - Sisters of EVE Academy",
      system: "X-7OMU",
      security: -0.141435,
      runs: 1,
      capitalRequired: 2000000,
      buildCost: 0,
      jobCost: 0,
      storeCount: 1,
      storeNames: "Sisters of EVE"
    },
    products: {
      items: [{ name: "Antipharmakon Toxot", quantity: 3, totalValue: 52350000, avgPrice: 17450000, insufficientDepth: false }],
      remaining: 0,
      total: 1,
      names: "Antipharmakon Toxot",
      totalCost: 52350000
    },
    requiredItems: { items: [], remaining: 0, total: 0, names: "", totalCost: 0 },
    buildMaterials: { items: [], remaining: 0, total: 0, names: "", totalCost: 0 },
    sourceOrders: {
      items: [{ name: "Antipharmakon Toxot", quantity: 3, totalValue: 52350000, avgPrice: 17450000, locationId: 60003760, insufficientDepth: false }],
      remaining: 0,
      total: 1,
      names: "Antipharmakon Toxot",
      totalCost: 52350000
    }
  },
  store_count: 1
};

// Rank 11 of sortBy=roi, also 0 LP.
const antipharmakonThureo = {
  offer_id: 1000130016186,
  corp_name: "Sisters of EVE",
  offer_name: "Antipharmakon Thureo",
  lp_cost: 0,
  isk_per_lp_instant: null,
  isk_per_lp_patient: null,
  capital_required: 1500000,
  roi_instant: 4.1763,
  roi_patient: 4.964876666666667,
  contract_priced: false
};

// Rank 1 of the default body: an ordinary offer whose sell-order route wins.
const surgicalWarpDisruptProbe = {
  offer_id: 1000144016106,
  corp_name: "Syndicate Bank",
  offer_name: "Surgical Warp Disrupt Probe",
  access_risk_tier: "NULLSEC",
  lp_cost: 150,
  isk_cost: 50000,
  isk_per_lp: 22026,
  isk_per_lp_instant: -6430,
  isk_per_lp_patient: 22026,
  capital_required: 11750000,
  roi_instant: -0.08208510638297872,
  roi_patient: 0.28118297872340425,
  contract_priced: false,
  // As served for lpPerHour=0, -5000, blank or absent: the server uses 30000 LP/hour.
  isk_per_hour: 660780000
};

const bases: Basis[] = ["instantSell", "patientSell", "best"];

test("the ISK/hr cell names why a figure is missing or capped", () => {
  // Surgical Warp Disrupt Probe on 2026-12-06: its market takes the output of 327 LP a day.
  const probe = { offer_name: "Surgical Warp Disrupt Probe", isk_per_lp: 35_426.33, isk_per_hour: 11_599_600, sellable_lp_per_day: 327.43 } as OfferRow;
  assert.equal(iskPerHourState(probe, 30_000), "capped");
  assert.equal(iskPerHourState(probe, 100), "full", "100 LP/hour is less than the market takes in a day");
  assert.equal(iskPerHourState({ ...probe, sellable_lp_per_day: 30_000 }, 30_000), "full", "exactly one hour of LP");

  assert.equal(iskPerHourState({ isk_per_lp: 96_600, isk_per_hour: null, contract_priced: true } as OfferRow, 30_000), "contract");
  assert.equal(iskPerHourState({ isk_per_lp: 4_000, isk_per_hour: null, sellable_lp_per_day: null } as OfferRow, 30_000), "noVolume");
  assert.equal(iskPerHourState({ isk_per_lp: null, isk_per_hour: null, sellable_lp_per_day: 500 } as OfferRow, 30_000), "none");
  // A row from before the server sent sellable_lp_per_day is not called capped.
  assert.equal(iskPerHourState({ isk_per_lp: 1_200, isk_per_hour: 36_000_000 } as OfferRow, 30_000), "full");
});

test("lpPerDayState gives the LP a day and a small seller's part of it, or why a row has none", () => {
  assert.equal(SMALL_SELLER_SHARE, 0.05);
  // Mid-grade Amulet Delta on 2026-12-08: 25,000 LP an implant, and half of the 1,455 sold in
  // 28 days is the output of 649,553.57 LP a day.
  const delta = { offer_name: "Mid-grade Amulet Delta", lp_cost: 25_000, sellable_lp_per_day: 649_553.57 } as OfferRow;
  assert.deepEqual(lpPerDayState(delta), { kind: "value", lpPerDay: 649_553.57, smallShare: 649_553.57 * 0.05 });
  assert.equal(Math.round(lpPerDayState(delta).smallShare ?? 0), 32_478);

  // No 28-day market volume: the offer costs LP, and nothing says how much of it sells.
  assert.deepEqual(lpPerDayState({ lp_cost: 1_000, sellable_lp_per_day: null } as OfferRow), { kind: "noVolume", lpPerDay: null, smallShare: null });
  assert.equal(lpPerDayState({ lp_cost: 500 } as OfferRow).kind, "noVolume", "a row without the field");
  assert.equal(lpPerDayState({ lp_cost: 500, sellable_lp_per_day: Number.NaN } as OfferRow).kind, "noVolume");
  // An offer that costs no LP has no figure, whatever its market trades.
  assert.deepEqual(lpPerDayState({ lp_cost: 0, sellable_lp_per_day: null } as OfferRow), { kind: "noLp", lpPerDay: null, smallShare: null });
});

test("the ROI cell shows the value the server sorts sortBy=roi by, for zero-LP and normal offers on every basis", () => {
  const rows = [antipharmakonToxot, antipharmakonThureo, surgicalWarpDisruptProbe];
  const db = new Database(":memory:");
  db.exec(
    "CREATE TABLE calc (offer_id INTEGER PRIMARY KEY, roi_instant REAL, roi_patient REAL, isk_per_lp_instant REAL, isk_per_lp_patient REAL)"
  );
  const insert = db.prepare("INSERT INTO calc VALUES (?, ?, ?, ?, ?)");
  for (const row of rows) {
    insert.run(row.offer_id, row.roi_instant, row.roi_patient, row.isk_per_lp_instant, row.isk_per_lp_patient);
  }
  try {
    for (const basis of bases) {
      const sqlValues = new Map(
        (db.prepare(`SELECT offer_id, ${sortExpr("roi", basis)} AS value FROM calc`).all() as Array<{ offer_id: number; value: number | null }>)
          .map((entry) => [entry.offer_id, entry.value])
      );
      for (const row of rows) {
        const cell = offerRoi(row, basis);
        assert.equal(cell, sortValue(row as unknown as OfferCalc, "roi", basis, 30_000), `${row.offer_name} ${basis}: cell vs live sort`);
        assert.equal(cell, sqlValues.get(row.offer_id), `${row.offer_name} ${basis}: cell vs SQL sort`);
      }
      // Rows in the server's ORDER BY show non-increasing ROI cells: no visible inversions.
      const ordered = db.prepare(`SELECT offer_id FROM calc ORDER BY ${offerOrderBySql("roi", basis)}`).all() as Array<{ offer_id: number }>;
      const cells = ordered.map(({ offer_id }) => offerRoi(rows.find((row) => row.offer_id === offer_id), basis));
      for (let index = 1; index < cells.length; index += 1) {
        const previous = cells[index - 1];
        const current = cells[index];
        if (previous !== null && current !== null) assert.ok(current <= previous, `${basis}: ${current} shown below ${previous}`);
      }
    }
  } finally {
    db.close();
  }
  // Before: the zero-LP row showed roi_instant (20.85) while ranked on roi_patient (22.43).
  assert.equal(offerRoi(antipharmakonToxot, "best"), 22.426625);
  assert.equal(offerRoi(surgicalWarpDisruptProbe, "best"), 0.28118297872340425);
});

test("ROI header tooltip describes the active valuation basis, not buy orders only", () => {
  const html = fs.readFileSync(path.resolve("web/lp/index.html"), "utf8");
  const header = html.match(/<th[^>]*data-sort="roi"[^>]*>[\s\S]*?<\/th>/)?.[0] ?? "";
  assert.match(header, /title="Net profit divided by required capital on the active valuation basis; Highest uses the higher of the buy-order and sell-order ROI\."/);
  assert.doesNotMatch(header, /Buy-order profit/);
});

test("LP/hour follows one rule on the client and the server: blank, zero, negative or text means 30000", () => {
  assert.equal(CLIENT_DEFAULT_LP_PER_HOUR, SERVER_DEFAULT_LP_PER_HOUR);
  const html = fs.readFileSync(path.resolve("web/lp/index.html"), "utf8");
  assert.match(html, new RegExp(`<input id="lpPerHour"[^>]*value="${SERVER_DEFAULT_LP_PER_HOUR}"`));

  for (const raw of ["", "0", "-5000", "abc", "Infinity", "45000", "0.5", "1e3", " 45000", "45000abc"]) {
    const server = parseOfferQuery({ query: { lpPerHour: raw } } as never).lpPerHour;
    assert.equal(effectiveLpPerHour(raw), server, JSON.stringify(raw));
  }
  assert.equal(effectiveLpPerHour(undefined), parseOfferQuery({ query: {} } as never).lpPerHour);
});

test("LP/hour input and URL use the effective rate", () => {
  const appJs = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8");
  const html = fs.readFileSync(path.resolve("web/lp/index.html"), "utf8");
  assert.match(html, /<input id="lpPerHour" name="lpPerHour" type="number" min="1000" step="1000" value="30000" placeholder="30000"/);
  const input = loadHtml(html)("#lpPerHour");
  const min = Number(input.attr("min"));
  const step = Number(input.attr("step"));
  const value = Number(input.attr("value"));
  assert.equal(value, CLIENT_DEFAULT_LP_PER_HOUR);
  // The spinner and arrow keys step from min, so the default must sit on a step: ArrowUp
  // from 30000 then gives 31000. Before: min="1" made it 30001 (a step mismatch).
  assert.equal((value - min) % step, 0, `lpPerHour ${value} is not min ${min} plus a multiple of step ${step}`);
  // The lowest value the spinner reaches is a rate the page keeps, not one it resets to 30000.
  assert.equal(effectiveLpPerHour(String(min)), min);
  // buildParams sends the rate the server will use and leaves the default out of the URL.
  assert.match(appJs, /if \(id === "lpPerHour"\) \{\s*[\s\S]*?const rate = effectiveLpPerHour\(input\.value\);\s*if \(rate !== DEFAULT_LP_PER_HOUR\) params\.set\(id, String\(rate\)\);/);
  // A committed 0, negative or blank value is shown as the rate in use, on load and on change.
  assert.match(appJs, /function readParams\(\)[\s\S]*?normalizeLpPerHourInput\(\);[\s\S]*?\n\}/);
  assert.match(appJs, /\$\("lpPerHour"\)\?\.addEventListener\("change", normalizeLpPerHourInput\)/);
});

const realCorpOptions = [
  { corp_id: 1000084, name: "Amarr Navy", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" },
  { corp_id: 1000033, name: "Caldari Business Tribunal", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" },
  { corp_id: 1000026, name: "Caldari Constructions", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" },
  { corp_id: 1000028, name: "Caldari Funds Unlimited", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" },
  { corp_id: 1000035, name: "Caldari Navy", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" },
  { corp_id: 1000009, name: "Caldari Provisions", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" },
  { corp_id: 1000015, name: "Caldari Steel", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" },
  { corp_id: 1000120, name: "Federation Navy", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" },
  { corp_id: 1000051, name: "Republic Fleet", risk_tier: "HIGHSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" },
  { corp_id: 1000130, name: "Sisters of EVE", risk_tier: "NULLSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" },
  { corp_id: 1000160, name: "Thukker Mix", risk_tier: "NULLSEC", access_risk_tier: "HIGHSEC", lp_source_tier: "STANDARD" }
];

test("corp text resolves only when it names one corporation, and reports none or several otherwise", () => {
  // No factions (null): the box matches corporations only, exactly as before factions existed.
  assert.equal(matchOwnerSearch(realCorpOptions, null, "caldari navy").corp?.corp_id, 1000035);
  assert.equal(matchOwnerSearch(realCorpOptions, null, "Thuk").corp?.corp_id, 1000160);
  // The start of a word in only one name.
  assert.equal(matchOwnerSearch(realCorpOptions, null, "Tribunal").corp?.corp_id, 1000033);
  assert.equal(matchOwnerSearch(realCorpOptions, null, "mix").corp?.corp_id, 1000160);
  assert.equal(matchOwnerSearch(realCorpOptions, null, "Funds Unl").corp?.corp_id, 1000028);
  // Letters from inside a word resolve nothing. Before: "ke" (thuKKEr) and "nl" (UNLimited)
  // each silently loaded one corporation's full catalog.
  for (const fragment of ["ke", "nl", "ukk"]) {
    const match = matchOwnerSearch(realCorpOptions, null, fragment);
    assert.equal(match.state, "none", fragment);
    assert.equal(match.corp, null, fragment);
  }
  assert.equal(matchOwnerSearch(realCorpOptions, null, "  ").state, "empty");

  const caldari = matchOwnerSearch(realCorpOptions, null, "Caldari");
  assert.equal(caldari.state, "several");
  assert.equal(caldari.corp, null);
  assert.deepEqual(caldari.corpMatches.map((corp) => corp.name), [
    "Caldari Business Tribunal",
    "Caldari Constructions",
    "Caldari Funds Unlimited",
    "Caldari Navy",
    "Caldari Provisions",
    "Caldari Steel"
  ]);
  assert.deepEqual(ownerSearchStatus(caldari), {
    tone: "warn",
    text: '"Caldari" matches 6 corporations. Pick one from the list. Showing all corporations.'
  });

  const navy = matchOwnerSearch(realCorpOptions, null, "Navy");
  assert.equal(navy.state, "several");
  assert.equal(navy.corpMatches.length, 3);

  for (const typed of ["Caldari Navi", "Amarr Empire", "ke"]) {
    const match = matchOwnerSearch(realCorpOptions, null, typed);
    assert.equal(match.state, "none", typed);
    assert.deepEqual(ownerSearchStatus(match), { tone: "warn", text: `No corporation matches "${typed}". Showing all corporations.` });
  }

  // Text that resolves without being the full name says which corporation is shown.
  assert.deepEqual(ownerSearchStatus(matchOwnerSearch(realCorpOptions, null, "Thuk")), { tone: "info", text: "Showing only Thukker Mix." });
  assert.deepEqual(ownerSearchStatus(matchOwnerSearch(realCorpOptions, null, "Tribunal")), {
    tone: "info",
    text: "Showing only Caldari Business Tribunal."
  });
  assert.equal(ownerSearchStatus(matchOwnerSearch(realCorpOptions, null, "Caldari Navy")), null);
  assert.equal(ownerSearchStatus(matchOwnerSearch(realCorpOptions, null, "caldari navy")), null);
  assert.equal(ownerSearchStatus(matchOwnerSearch(realCorpOptions, null, "")), null);
  assert.deepEqual(ownerSearchStatus(matchOwnerSearch([], null, "Caldari"), "loading"), {
    tone: "warn",
    text: "Corporation list is still loading. Showing all corporations."
  });
  assert.deepEqual(ownerSearchStatus(matchOwnerSearch([], null, "Caldari"), "failed"), {
    tone: "warn",
    text: "Corporation list failed to load. Showing all corporations."
  });
  assert.equal(resolveCorpOption(realCorpOptions, "Caldari"), null);
});

// The /api/corps body of a production copy on SDE build 3772124 (canonicalCorps after the
// factions import): all 166 listed corporations and their 18 factions.
const realCorpList = uiModel.corpListFromResponse(JSON.parse(fs.readFileSync(path.resolve("server/test/lp-corps-3772124.json"), "utf8")));
const realOwnerCorps = realCorpList.corps;
const realFactionOptions = realCorpList.factions ?? assert.fail("the build 3772124 body has factions");

test("the real /api/corps fixture lists every corporation once, each in one faction", () => {
  assert.equal(realOwnerCorps.length, 166);
  assert.equal(realFactionOptions.length, 18);
  const memberIds = realFactionOptions.flatMap((faction) => faction.corp_ids);
  assert.equal(memberIds.length, 166);
  assert.deepEqual(new Set(memberIds), new Set(realOwnerCorps.map((corp) => corp.corp_id)));
  assert.equal(realFactionOptions.find((faction) => faction.name === "Caldari State")?.corp_count, 49);
  // No corporation shares a name with a faction, so the exact-name tie has no real case.
  const corpNames = new Set(realOwnerCorps.map((corp) => corp.name.toLowerCase()));
  assert.deepEqual(realFactionOptions.filter((faction) => corpNames.has(faction.name.toLowerCase())), []);
});

test("the box resolves a faction by the same tiers as a corporation, and a corporation wins a tie", () => {
  const owner = (text: string): string => {
    const match = matchOwnerSearch(realOwnerCorps, realFactionOptions, text);
    return match.corp ? `corp ${match.corp.corp_id}` : match.faction ? `faction ${match.faction.faction_id}` : match.state;
  };
  // Exact names.
  assert.equal(owner("Caldari State"), "faction 500001");
  assert.equal(owner("  caldari state "), "faction 500001");
  assert.equal(owner("ORE"), "faction 500014");
  assert.equal(owner("Caldari Navy"), "corp 1000035");
  // An exact corporation name wins over a faction whose name it starts: "CONCORD" is the
  // corporation; "Serpentis" is the faction's exact name, not a prefix of the two corporations.
  assert.equal(owner("CONCORD"), "corp 1000125");
  assert.equal(owner("Serpentis"), "faction 500020");
  // Text that no corporation matches is matched against the factions alone, by name prefix,
  // then word prefix.
  assert.equal(owner("Caldari Sta"), "faction 500001");
  assert.equal(owner("Gall"), "faction 500004");
  assert.equal(owner("Nation"), "faction 500019");
  assert.equal(owner("Thukker T"), "faction 500015");
  // A corporation and a faction that match by the same tier count together.
  assert.equal(owner("Thukker"), "several", "Thukker Mix and the two-corporation Thukker Tribe");
  assert.equal(owner("Thukker M"), "corp 1000160");
  // A tier with one corporation and the one-corporation faction it is the only member of
  // resolves to the corporation: Mordu's Legion is all of Mordu's Legion Command, Blood Raiders
  // all of Blood Raider Covenant.
  assert.equal(owner("Mordu"), "corp 1000128");
  assert.equal(owner("Legion"), "corp 1000128");
  assert.equal(owner("Blood"), "corp 1000134");
  assert.equal(owner("Raider"), "corp 1000134");
  assert.equal(owner("Legion Command"), "faction 500018");
  // Not when the faction has other corporations: Sisters of EVE is one of three in Servant
  // Sisters of EVE, so a word both names start is several.
  assert.equal(owner("of EVE"), "several");
  // A fragment inside a word still resolves nothing.
  assert.equal(owner("ukk"), "none");
  assert.equal(owner("tate"), "none");
});

test("a faction never takes text from a corporation that matches it by a later tier", () => {
  const match = (text: string) => matchOwnerSearch(realOwnerCorps, realFactionOptions, text);
  const names = (owners: Array<{ name: string }>) => owners.map((owner) => owner.name);
  // "eve" starts the EverMore faction's name but only a word of Sisters of EVE. The corporations
  // pick the tier (the word tier here), and the factions are counted by that same tier, so
  // EverMore and Servant Sisters of EVE stand beside Sisters of EVE. Before: "eve" applied the
  // EverMore filter, and "san" the Sansha's Nation filter.
  const eve = match("eve");
  assert.equal(eve.state, "several");
  assert.deepEqual(names(eve.corpMatches), ["Sisters of EVE"]);
  assert.deepEqual(names(eve.factionMatches), ["EverMore", "Servant Sisters of EVE"]);
  assert.deepEqual(ownerSearchStatus(eve), {
    tone: "warn",
    text: '"eve" matches 1 corporation and 2 factions. Pick one from the list. Showing all corporations.'
  });
  // "san": a word of The Sanctuary, the start of Sansha's Nation.
  const san = match("san");
  assert.equal(san.state, "several");
  assert.deepEqual(names(san.corpMatches), ["The Sanctuary"]);
  assert.deepEqual(names(san.factionMatches), ["Sansha's Nation"]);
  // "angel" starts words of two corporations and stays several, with Angel Cartel counted
  // beside them (before: the Angel Cartel filter). "an", "or" and "serv" likewise stay several
  // instead of applying Angel Cartel, ORE and Servant Sisters of EVE.
  const angel = match("angel");
  assert.equal(angel.state, "several");
  assert.deepEqual(names(angel.corpMatches), ["Guardian Angels", "Salvation Angels"]);
  assert.deepEqual(names(angel.factionMatches), ["Angel Cartel"]);
  for (const text of ["an", "or", "serv", "tribe"]) {
    assert.equal(match(text).state, "several", text);
    assert.equal(match(text).faction, null, text);
  }
  // A faction that matches only by a later tier than the corporations is not counted: six
  // corporation names start with "Republic", and Minmatar Republic only has a word that does.
  const republic = match("Republic");
  assert.equal(republic.corpMatches.length, 6);
  assert.deepEqual(republic.factionMatches, []);
});

// Every prefix of every listed corporation name and of every word in it, each running on to
// the end of the name ("of eve" from Sisters of EVE).
function corpNameTexts(corps: CorpOption[]): string[] {
  const wordCharacter = /[\p{L}\p{N}]/u;
  const texts = new Set<string>();
  for (const corp of corps) {
    const name = corp.name.toLowerCase();
    for (let start = 0; start < name.length; start += 1) {
      if (!wordCharacter.test(name[start]!) || (start > 0 && wordCharacter.test(name[start - 1]!))) continue;
      for (let end = start + 1; end <= name.length; end += 1) {
        const text = name.slice(start, end).trim();
        if (text) texts.add(text);
      }
    }
  }
  return [...texts].sort();
}

test("on the real names, factions only add exact faction names and make one-corporation text several", () => {
  const texts = corpNameTexts(realOwnerCorps);
  assert.equal(texts.length, 3247);
  const changes = new Map<string, number>();
  for (const text of texts) {
    // With no faction list the box matches corporations only, as it did before factions.
    const before = matchOwnerSearch(realOwnerCorps, null, text);
    const after = matchOwnerSearch(realOwnerCorps, realFactionOptions, text);
    const exactFaction = after.faction !== null && after.faction.name.toLowerCase() === text;
    // The corporations a text matches never change, so no text moves to another corporation.
    if (!exactFaction) assert.deepEqual(after.corpMatches, before.corpMatches, text);
    if (after.state === before.state && after.corp === before.corp) continue;
    let change: string;
    if (after.faction) {
      // A faction takes text a corporation matches only when it is the faction's exact name.
      assert.ok(exactFaction, `"${text}" moved from ${before.state} to the ${after.faction.name} faction`);
      change = `exact name of ${after.faction.name}`;
    } else {
      // Otherwise text that named one corporation now also names a faction by the same tier.
      assert.equal(before.state, "resolved", text);
      assert.equal(after.state, "several", text);
      change = `${before.corp?.name} or ${names(after.factionMatches)}`;
    }
    changes.set(change, (changes.get(change) ?? 0) + 1);
  }
  assert.deepEqual(Object.fromEntries(changes), {
    "Rapid Assembly or CONCORD Assembly": 4,
    "Caldari Steel or Caldari State": 2,
    // Mordu's Legion Command is one corporation, but not this one.
    "Syndicate Commerce or Mordu's Legion Command": 1,
    "CONCORD or CONCORD Assembly": 4,
    "Society of Conscious Thought or The Society of Conscious Thought": 32,
    "Sisters of EVE or EverMore, Servant Sisters of EVE": 2,
    "Garoun Investment Bank or Gallente Federation": 1,
    "Guristas Production or Guristas Pirates": 1,
    "Six Kin Development or Khanid Kingdom": 2,
    "Urban Management or Ammatar Mandate": 1,
    "Minmatar Mining Corporation or Minmatar Republic": 5,
    "Sisters of EVE or Servant Sisters of EVE": 3,
    "The Sanctuary or Sansha's Nation": 1,
    "exact name of Serpentis": 1,
    "Thukker Mix or Thukker Tribe": 5
  });

  function names(owners: Array<{ name: string }>): string {
    return owners.map((owner) => owner.name).join(", ");
  }
});

test("the note under the box counts both kinds of match and names the faction shown", () => {
  const status = (text: string) => ownerSearchStatus(matchOwnerSearch(realOwnerCorps, realFactionOptions, text), "loaded");
  assert.deepEqual(status("Caldari State"), { tone: "info", text: "Showing all 49 Caldari State corporations." });
  assert.deepEqual(status("caldari sta"), { tone: "info", text: "Showing all 49 Caldari State corporations." });
  assert.deepEqual(status("Legion Command"), { tone: "info", text: "Showing the 1 Mordu's Legion Command corporation." });
  assert.deepEqual(status("Thukker"), {
    tone: "warn",
    text: '"Thukker" matches 1 corporation and 1 faction. Pick one from the list. Showing all corporations.'
  });
  assert.deepEqual(status("Caldari"), {
    tone: "warn",
    text: '"Caldari" matches 6 corporations and 1 faction. Pick one from the list. Showing all corporations.'
  });
  assert.deepEqual(status("Serpentis C"), { tone: "info", text: "Showing only Serpentis Corporation." });
  assert.deepEqual(status("Amarr Emperor"), {
    tone: "warn",
    text: 'No corporation or faction matches "Amarr Emperor". Showing all corporations.'
  });
  assert.equal(status("Mordu's Legion"), null);
  // Without factions the note says corporation, as before.
  assert.deepEqual(ownerSearchStatus(matchOwnerSearch(realOwnerCorps, null, "Amarr Emperor"), "loaded"), {
    tone: "warn",
    text: 'No corporation matches "Amarr Emperor". Showing all corporations.'
  });
  assert.equal(matchOwnerSearch(realOwnerCorps, null, "Caldari State").state, "none");
});

test("a faction id from the link is named in the box, or the note says why it cannot be", () => {
  const linked = (corps: CorpOption[], factions: FactionOption[] | null, corpId: string, factionId: string, state: CorpListState) =>
    uiModel.resolveLinkedOwner(corps, factions, corpId, factionId, state);
  // Loaded and listed: the name in the box, and the faction note.
  assert.deepEqual(linked(realOwnerCorps, realFactionOptions, "", "500001", "loaded"), {
    corpId: "",
    factionId: "500001",
    text: "Caldari State",
    status: { tone: "info", text: "Showing all 49 Caldari State corporations." }
  });
  // Loading or failed: the id stays applied and the note names it.
  assert.deepEqual(linked([], null, "", "500001", "loading"), {
    corpId: "",
    factionId: "500001",
    text: "",
    status: { tone: "info", text: "Showing faction ID 500001 from the link. Loading its name." }
  });
  assert.deepEqual(linked([], null, "", "500001", "failed"), {
    corpId: "",
    factionId: "500001",
    text: "",
    status: { tone: "warn", text: "Corporation list failed to load. Showing faction ID 500001 from the link." }
  });
  // A body cached before factions existed: the id stays applied, unnamed.
  assert.deepEqual(linked(realOwnerCorps, null, "", "500001", "loaded"), {
    corpId: "",
    factionId: "500001",
    text: "",
    status: { tone: "warn", text: "Faction names did not load. Showing faction ID 500001 from the link." }
  });
  // Not in the list (500005, Jove Empire, has no LP store): dropped, so the rows, URL and
  // box agree on all corporations.
  assert.deepEqual(linked(realOwnerCorps, realFactionOptions, "", "500005", "loaded"), {
    corpId: "",
    factionId: "",
    text: "",
    status: { tone: "warn", text: "Faction ID 500005 from the link is not in the faction list. Showing all corporations." }
  });
  // corp and faction both in the link: the corp wins and the faction id is dropped, as on
  // the server, whatever the list state.
  for (const state of ["loading", "loaded", "failed"] as const) {
    const both = linked(realOwnerCorps, realFactionOptions, "1000035", "500004", state);
    assert.equal(both.corpId, "1000035", state);
    assert.equal(both.factionId, "", state);
  }
  // An old corp-only link is unchanged.
  assert.deepEqual(linked(realOwnerCorps, realFactionOptions, "1000035", "", "loaded"), {
    corpId: "1000035",
    factionId: "",
    text: "Caldari Navy",
    status: null
  });
  assert.deepEqual(linked(realOwnerCorps, realFactionOptions, "", "", "loaded"), { corpId: "", factionId: "", text: "", status: null });
});

test("a /api/corps body without factions offers corporations only; a malformed one is an error", () => {
  assert.deepEqual(uiModel.corpListFromResponse({ rows: realCorpOptions }), { corps: realCorpOptions, factions: null });
  assert.throws(() => uiModel.corpListFromResponse({ factions: [] }), /no rows array/);
  assert.throws(() => uiModel.corpListFromResponse({ rows: realCorpOptions, factions: {} }), /factions is not an array/);
  assert.throws(() => uiModel.corpListFromResponse({ rows: realCorpOptions, factions: null }), /factions is not an array/);
  const [caldari] = realFactionOptions.filter((faction) => faction.faction_id === 500001);
  for (const broken of [
    { ...caldari, faction_id: "500001" },
    { ...caldari, name: "" },
    { ...caldari, corp_ids: undefined },
    { ...caldari, corp_count: 48 }
  ]) {
    assert.throws(() => uiModel.corpListFromResponse({ rows: realCorpOptions, factions: [broken] }), /malformed faction entry/);
  }
  const appJs = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8");
  // Parsed inside the try, so a malformed body is a failed load; a body without factions warns.
  assert.match(appJs, /try \{[\s\S]*?corpList = corpListFromResponse\(await response\.json\(\)\);\s*\} catch \(error\) \{/);
  assert.match(appJs, /if \(corpList\.factions === null\) \{\s*console\.warn\(/);
  assert.match(appJs, /setCorpOptions\(corpList\.corps, corpList\.factions\);/);
});

test("the suggestion list holds corporations and factions by name, a faction marked with its size", () => {
  const entries = uiModel.ownerPickerEntries(
    realOwnerCorps.filter((corp) => corp.name === "Thukker Mix" || corp.name === "CONCORD"),
    realFactionOptions.filter((faction) => ["Thukker Tribe", "CONCORD Assembly", "ORE"].includes(faction.name))
  );
  assert.deepEqual(
    entries.map((entry) => (entry.corp ? `corp ${entry.corp.name}` : `faction ${entry.faction.name}`)),
    ["corp CONCORD", "faction CONCORD Assembly", "faction ORE", "corp Thukker Mix", "faction Thukker Tribe"]
  );
  // A corporation and a faction of the same name: the corporation first.
  const tie = uiModel.ownerPickerEntries([{ corp_id: 1, name: "ORE" }], [{ faction_id: 2, name: "ORE", corp_count: 1, corp_ids: [1] }]);
  assert.deepEqual(tie.map((entry) => (entry.corp ? "corp" : "faction")), ["corp", "faction"]);
  const labels = realFactionOptions.filter((faction) => faction.name === "Caldari State" || faction.name === "ORE").map(uiModel.factionOptionLabel);
  assert.deepEqual(labels, ["Caldari State (Faction, 49 corporations)", "ORE (Faction, 1 corporation)"]);
  // A corporation tie on an exact name: the corporation is picked.
  assert.equal(matchOwnerSearch([{ corp_id: 1, name: "ORE" }], [{ faction_id: 2, name: "ORE", corp_count: 1, corp_ids: [1] }], "ore").corp?.corp_id, 1);
});

test("a corp id from the link is named in the box, or the note says why it cannot be", () => {
  // Listed: the box shows the name, no note.
  assert.deepEqual(resolveLinkedCorp(realCorpOptions, "1000035", "loaded"), { corpId: "1000035", text: "Caldari Navy", status: null });
  assert.deepEqual(resolveLinkedCorp(realCorpOptions, "", "loaded"), { corpId: "", text: "", status: null });
  // The list has not answered yet, or failed: the id stays applied (the rows are filtered
  // by it) and the note names it, so the empty "All corporations" box does not mislead.
  // Before: no note in either case.
  assert.deepEqual(resolveLinkedCorp([], "1000035", "loading"), {
    corpId: "1000035",
    text: "",
    status: { tone: "info", text: "Showing corporation ID 1000035 from the link. Loading its name." }
  });
  assert.deepEqual(resolveLinkedCorp([], "1000035", "failed"), {
    corpId: "1000035",
    text: "",
    status: { tone: "warn", text: "Corporation list failed to load. Showing corporation ID 1000035 from the link." }
  });
  // Frostline Laboratories (1000277) has an LP store but no earnable LP source, so it is not
  // in /api/corps and has no calc rows: the id is dropped and the rows, URL and box agree on
  // all corporations, with a note saying so.
  assert.deepEqual(resolveLinkedCorp(realCorpOptions, "1000277", "loaded"), {
    corpId: "",
    text: "",
    status: { tone: "warn", text: "Corporation ID 1000277 from the link is not in the corporation list. Showing all corporations." }
  });

  const appJs = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8");
  const sync = appJs.match(/function syncCorpSearchFromId\(\) \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(sync, /const linked = resolveLinkedOwner\(corpOptions, factionOptions, corpInput\.value, factionInput\.value, corpListState\);/);
  assert.match(sync, /corpInput\.value = linked\.corpId;/);
  assert.match(sync, /factionInput\.value = linked\.factionId;/);
  assert.match(sync, /const changed = linked\.corpId !== corpInput\.value \|\| linked\.factionId !== factionInput\.value;/);
  assert.match(sync, /renderCorpSearchStatus\(linked\.status\);/);
  // Both outcomes of the corporation list re-check the filter and reload when the id changed.
  assert.equal(appJs.match(/if \(syncCorpSelection\(\)\) debouncedLoad\(\);/g)?.length, 2);
  assert.match(appJs, /corpListState = "failed";\s*console\.warn\("LP corporation list failed to load", error\);\s*if \(syncCorpSelection\(\)\) debouncedLoad\(\);/);
});

test("unresolved corp text is marked next to the box and leaves the corp id, URL and rows unfiltered", () => {
  const html = fs.readFileSync(path.resolve("web/lp/index.html"), "utf8");
  const appJs = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8");
  assert.match(html, /<input id="corpSearch"[^>]*aria-describedby="corpSearchStatus"/);
  assert.match(html, /<\/label>\s*<p id="corpSearchStatus" class="field-status" role="status" aria-live="polite" hidden><\/p>/);
  const resolve = appJs.match(/function resolveCorpSelection\(\) \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(resolve, /const match = matchOwnerSearch\(corpOptions, factionOptions, corpSearch\.value\);/);
  assert.match(resolve, /corpInput\.value = match\.corp \? String\(match\.corp\.corp_id\) : "";/);
  assert.match(resolve, /factionInput\.value = match\.faction \? String\(match\.faction\.faction_id\) : "";/);
  assert.match(resolve, /renderCorpSearchStatus\(ownerSearchStatus\(match, corpListState\)\);/);
  assert.match(resolve, /return corpInput\.value !== previousCorpId \|\| factionInput\.value !== previousFactionId;/);
  // Only a warning marks the box invalid; an info note ("Showing only ...") does not.
  assert.match(appJs, /if \(status\?\.tone === "warn"\) corpSearch\.setAttribute\("aria-invalid", "true"\);/);
  assert.match(appJs, /note\.dataset\.tone = status\?\.tone \?\? "";/);
  assert.match(appJs, /note\.hidden = !status;/);
  const styleCss = fs.readFileSync(path.resolve("web/lp/style.css"), "utf8");
  assert.match(styleCss, /\.field-status\[data-tone="info"\] \{\s*color: var\(--muted\);\s*\}/);
  // A failed corporation list is not silent either.
  assert.match(appJs, /corpListState = "failed";/);
});

test("Show duplicate stores is disabled, with the reason as its title, only while one corporation is selected", () => {
  const reason = "One corporation is selected, so every row comes from its store and there are no duplicate stores to show.";
  assert.equal(duplicateStoresDisabledReason("1000035"), reason);
  assert.equal(duplicateStoresDisabledReason(1000035), reason);
  // No owner filter, unresolved text, or a faction (the corp id is then empty): the list groups.
  for (const corpId of ["", "  ", undefined, null]) assert.equal(duplicateStoresDisabledReason(corpId), null);
  // The server's rule: a corporation list drops the parameter from its query, a faction list and
  // the full list keep it (calc/offer-list.ts groupDuplicateStores groups only those two).
  assert.equal(canonicalOfferQuery({ corp: 1000035, showDuplicateStores: true }).showDuplicateStores, undefined);
  assert.equal(canonicalOfferQuery({ faction: 500001, showDuplicateStores: true }).showDuplicateStores, true);
  assert.equal(canonicalOfferQuery({ showDuplicateStores: true }).showDuplicateStores, true);

  // The page applies it every time the corp id is set: from typed text and from the link.
  const appJs = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8");
  for (const name of ["resolveCorpSelection", "syncCorpSearchFromId"]) {
    const body = appJs.match(new RegExp(`function ${name}\\(\\) \\{[\\s\\S]*?\\n\\}`))?.[0] ?? "";
    assert.match(body, /syncDuplicateStoresToggle\(\);\s*return /, name);
  }
  // A disabled toggle ignores clicks (and Enter or Space, which click a button).
  assert.match(
    appJs,
    /for \(const button of document\.querySelectorAll\("\[data-quality-toggle\]"\)\) \{\s*button\.addEventListener\("click", \(\) => \{\s*if \(button\.getAttribute\("aria-disabled"\) === "true"\) return;/
  );
  // The checkbox value still goes into the URL as before, so a link keeps the setting.
  assert.match(appJs, /if \(input\.type === "checkbox"\) \{\s*if \(input\.checked !== checkboxDefault\(input\)\) params\.set\(id, String\(input\.checked\)\);/);

  // Run the page's function against a stand-in button and checkbox.
  const html = fs.readFileSync(path.resolve("web/lp/index.html"), "utf8");
  const button = loadHtml(html)('[data-quality-toggle="showDuplicateStores"]');
  assert.equal(button.prop("tagName"), "BUTTON");
  assert.equal(button.attr("aria-label"), "Show duplicate stores");
  // aria-disabled, not disabled: the button stays in the tab order, so a keyboard or screen reader
  // user reaches it and hears the reason; Tab moves on from it as from any button.
  assert.equal(button.attr("disabled"), undefined);
  const markupTitle = button.attr("title") ?? "";
  assert.equal(markupTitle, "Show every corporation store row instead of grouping identical offer economics.");
  const source = appJs.match(/function syncDuplicateStoresToggle\(\) \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(source, "syncDuplicateStoresToggle not found");
  const attributes = new Map<string, string>();
  const toggle = {
    title: markupTitle,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => attributes.delete(name)
  };
  const corp = { value: "" };
  const checkbox = Object.freeze({ id: "showDuplicateStores", checked: true });
  const byId = (id: string) => (id === "corp" ? corp : id === "showDuplicateStores" ? checkbox : null);
  // Strict, like the page's module: a write to the frozen checkbox would throw.
  const sync = new Function("duplicateStoresToggle", "duplicateStoresTitle", "duplicateStoresDisabledReason", "$", `"use strict";\n${source}\nreturn syncDuplicateStoresToggle;`)(
    toggle,
    markupTitle,
    duplicateStoresDisabledReason,
    byId
  ) as () => void;

  sync();
  assert.equal(attributes.has("aria-disabled"), false, "all corporations: enabled");
  assert.equal(toggle.title, markupTitle);
  corp.value = "1000035";
  sync();
  assert.equal(attributes.get("aria-disabled"), "true", "Caldari Navy selected: disabled");
  assert.equal(toggle.title, reason);
  corp.value = "";
  sync();
  assert.equal(attributes.has("aria-disabled"), false, "selection cleared: enabled again");
  assert.equal(toggle.title, markupTitle);
  // The kept setting was never touched.
  assert.equal(checkbox.checked, true);
});

test("the drawer labels the corporation HQ as HQ station and HQ system and shows the access tier beside it", async () => {
  assert.equal(accessTierLabel("HIGHSEC"), "Highsec");
  assert.equal(accessTierLabel("LOWSEC"), "Lowsec");
  assert.equal(accessTierLabel("NULLSEC"), "Nullsec");
  assert.equal(accessTierLabel("WORMHOLE"), "Nullsec");
  assert.equal(accessTierLabel(undefined), "Unknown");

  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const storeSectionHtml = drawer.storeSectionHtml as (summary: unknown, row: unknown) => string;
  const $ = loadHtml(storeSectionHtml(summarizeDetailDrawer(antipharmakonToxot), antipharmakonToxot));
  const pairs = new Map(
    $(".mini-dl > div")
      .toArray()
      .map((element) => [$(element).find("dt").text(), $(element).find("dd").text().trim()])
  );
  assert.equal($("h3").text(), "LP store");
  assert.equal(pairs.get("HQ station"), "X-7OMU IV - Moon 3 - Sisters of EVE Academy");
  assert.match(pairs.get("HQ system") ?? "", /^X-7OMU -0[.,]14$/);
  // Sisters of EVE's HQ is in nullsec, but its store is reachable in highsec.
  assert.equal(pairs.get("Access"), "Highsec");
  assert.equal(pairs.has("Station"), false);
  assert.equal(pairs.has("System"), false);
  const keys = [...pairs.keys()];
  // One store sells it, so there is no row of other stores; the count of material lines is gone.
  assert.equal(pairs.has("Stores"), false);
  assert.equal(pairs.has("Also sold by"), false);
  assert.equal(pairs.has("Materials"), false);
  assert.equal(keys.at(-1), "Agents");
  assert.equal(keys.indexOf("Access"), keys.indexOf("HQ system") + 1);
});

test("rendering rows builds only the open row's drawer; the rest are built when first opened", () => {
  const appJs = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8");
  const renderRows = appJs.match(/function renderRows\(rows\) \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.ok(renderRows, "renderRows not found");
  // detailBlock runs only inside ensureDetail, which runs for the expanded row and on click.
  assert.equal(renderRows.match(/detailBlock\(/g)?.length, 1);
  assert.match(renderRows, /const ensureDetail = \(\) => \{\s*if \(detailBuilt\) return;\s*detailCell\.append\(detailBlock\(row, buildPrices\)\);/);
  assert.match(renderRows, /if \(expanded\) ensureDetail\(\);/);
  assert.match(renderRows, /if \(isExpanding\) \{\s*ensureDetail\(\);/);
  // The expanded row comes from initiallyExpandedKey (tested below) and the user's clicks.
  assert.match(renderRows, /const expandedKey = initiallyExpandedKey\(rows, userExpandedRowKey\);/);
  assert.match(renderRows, /const expanded = offerRowKey\(row\) === expandedKey;/);
  assert.match(renderRows, /userExpandedRowKey = isExpanding \? offerRowKey\(row\) : null;/);
  // Every load starts with no recorded click.
  assert.match(appJs, /async function loadRows\(\) \{[\s\S]*?userExpandedRowKey = undefined;[\s\S]*?await loadCachedThenNetwork\(/);
});

test("the row the user opened during a load stays open when the network rows replace the cached ones", () => {
  // Real rows; the network answer dropped Antipharmakon Toxot and reordered the rest.
  const cachedRows = [antipharmakonToxot, antipharmakonThureo, surgicalWarpDisruptProbe];
  const networkRows = [surgicalWarpDisruptProbe, antipharmakonThureo];
  assert.equal(offerRowKey(antipharmakonThureo), "1000130016186");

  // No click during the load: no row opens by itself.
  assert.equal(initiallyExpandedKey(cachedRows, undefined), null);
  assert.equal(initiallyExpandedKey(networkRows, undefined), null);
  // The user opened Thureo on the cached rows: it is still open after the network render.
  assert.equal(initiallyExpandedKey(networkRows, offerRowKey(antipharmakonThureo)), "1000130016186");
  // The user closed the open row: nothing reopens.
  assert.equal(initiallyExpandedKey(networkRows, null), null);
  // The user's row is not in the network rows: no row is open.
  assert.equal(initiallyExpandedKey(networkRows, offerRowKey(antipharmakonToxot)), null);
  assert.equal(initiallyExpandedKey([], undefined), null);
  assert.equal(initiallyExpandedKey([], offerRowKey(antipharmakonThureo)), null);
});

test("the Columns menu's saved choice is a list of optional column keys; anything else means the defaults", () => {
  assert.deepEqual(tableColumnKeys, ["rank", "offer", "corp", "lp", "isk", "iskPerLp", "instant", "patient", "roi", "iskHour", "cargo", "supply", "lpDay", "flags"]);
  // Rank, offer and corporation always show.
  assert.deepEqual(optionalColumnKeys, tableColumnKeys.slice(3));
  assert.deepEqual(defaultHiddenColumns, ["instant", "patient", "roi", "cargo"]);
  assert.ok(defaultHiddenColumns.every((key) => optionalColumnKeys.includes(key)));
  // A new visitor sees ten columns; "Show all" gives the fourteen.
  assert.equal(visibleColumnCount(defaultHiddenColumns), 10);
  assert.equal(visibleColumnCount([]), 14);

  // The saved list comes back in table order, without repeats.
  assert.deepEqual(parseHiddenColumns('["roi","instant"]'), ["instant", "roi"]);
  assert.deepEqual(parseHiddenColumns('["roi","roi"]'), ["roi"]);
  assert.deepEqual(parseHiddenColumns("[]"), []);
  // Nothing saved, not JSON, not a list, a column that always shows, an unknown column.
  for (const bad of [null, undefined, "", "roi", "{", '{"roi":true}', '["rank"]', '["roi","nope"]', "[1]"]) {
    assert.equal(parseHiddenColumns(bad), null, JSON.stringify(bad));
  }
});

test("the line over the table counts the offers and says when they are the top of a longer list", () => {
  assert.equal(resultsSummaryText(100, 100), "Top 100 offers. Select a row to see its breakdown.");
  assert.equal(resultsSummaryText(37, 100), "37 offers. Select a row to see its breakdown.");
  assert.equal(resultsSummaryText(1, 100), "1 offer. Select a row to see its breakdown.");
  assert.equal(resultsSummaryText(0, 100), "No offers match the current filters.");
});

test("the drawer states the sell-order time as a rounded duration and keeps the numbers in the tooltip", async () => {
  const drawer = await importWebModule("web/lp/detail-drawer.js");
  const fillDurationLabel = drawer.fillDurationLabel as (days: number) => string;
  const fillEstimateText = drawer.fillEstimateText as (row: unknown) => string;
  const fillEstimateTitle = drawer.fillEstimateTitle as (row: unknown) => string;

  const durations: Array<[number, string]> = [
    [0.2, "under a day"],
    [0.99, "under a day"],
    [1, "about 1 day"],
    [1.4, "about 1 day"],
    [1.93, "about 2 days"],
    [13.4, "about 13 days"],
    [13.5, "about 2 weeks"],
    [52, "about 7 weeks"],
    [59.4, "about 8 weeks"],
    [59.5, "about 2 months"],
    [400, "about 13 months"],
    [699, "about 23 months"],
    [700, "about 2 years"],
    [3650, "about 10 years"]
  ];
  for (const [days, label] of durations) assert.equal(fillDurationLabel(days), label, String(days));

  // Surgical Warp Disrupt Probe (live row, 2026-12-06), the line a visitor quoted as
  // "Est. patient fill: ~1.93 days, queue 321 units ahead, ~218/day sell-side".
  const probe = { days_to_fill: 1.93, fill_queue_ahead: 321, avg_daily_volume_28d: 436.4, product_value_patient: 19_010_000 };
  assert.equal(fillEstimateText(probe), "Sells in about 2 days as a sell order");
  assert.match(
    fillEstimateTitle(probe),
    /^Estimate for a sell order of the primary output placed at the cheapest ask\. 321 units are already listed at or below that price and sell first\. About 218 a day are bought from sell orders \(assumed half of the 28-day average daily volume\)\. That gives 1[.,]93 days for those and your own units\.$/
  );
  // The same row once its share is measured: 83.5% of the volume, and the days that gives.
  const measuredProbe = { ...probe, sell_order_share: 0.835, days_to_fill: 1.16 };
  assert.match(
    fillEstimateTitle(measuredProbe),
    /^Estimate for a sell order of the primary output placed at the cheapest ask\. 321 units are already listed at or below that price and sell first\. About 364 a day are bought from sell orders \(84% of the 28-day average daily volume, measured from trade prices\)\. That gives 1[.,]16 days for those and your own units\.$/
  );
  // A row from a server that sends no share (null or absent) reads as assumed.
  assert.match(fillEstimateTitle({ ...probe, sell_order_share: null }), /About 218 a day are bought from sell orders \(assumed half of the 28-day average daily volume\)\./);
  // A measured share at the lower bound keeps its decimals in the daily rate.
  assert.match(
    fillEstimateTitle({ days_to_fill: 52, fill_queue_ahead: 3, avg_daily_volume_28d: 10, sell_order_share: 0.05 }),
    /About 0[.,]5 a day are bought from sell orders \(5% of the 28-day average daily volume, measured from trade prices\)\./
  );
  // A slow item: the daily rate keeps its decimals instead of rounding to 0.
  assert.match(fillEstimateTitle({ days_to_fill: 52, fill_queue_ahead: 3, avg_daily_volume_28d: 0.5 }), /About 0[.,]25 a day are bought from sell orders/);
  assert.match(fillEstimateTitle({ days_to_fill: 52, fill_queue_ahead: 3, avg_daily_volume_28d: 0.5 }), /That gives 52 days for those and your own units\.$/);
  // No estimate: the tooltip says what one needs.
  assert.equal(
    fillEstimateTitle({ days_to_fill: null, fill_queue_ahead: 0, avg_daily_volume_28d: null, product_value_patient: null }),
    "Estimate for a sell order of the primary output placed at the cheapest ask. It needs a sell order to price against and 28 days of market history."
  );
});

test("health refresh timer: skip while hidden or busy, fetch when due, otherwise re-render", () => {
  const base = { hidden: false, inFlight: false, nowMs: 1_000_000, intervalMs: 300_000 };
  assert.equal(healthRefreshAction({ ...base, lastAttemptMs: Number.NEGATIVE_INFINITY }), "fetch");
  assert.equal(healthRefreshAction({ ...base, lastAttemptMs: 700_000 }), "fetch");
  assert.equal(healthRefreshAction({ ...base, lastAttemptMs: 700_001 }), "rerender");
  assert.equal(healthRefreshAction({ ...base, hidden: true, lastAttemptMs: 0 }), "skip");
  assert.equal(healthRefreshAction({ ...base, hidden: true, inFlight: true, lastAttemptMs: 0 }), "skip");
  // A slow request does not freeze the ages: the last payload is re-rendered meanwhile, and
  // no second request starts. Before: "skip", so a hung request stopped every re-render.
  assert.equal(healthRefreshAction({ ...base, inFlight: true, lastAttemptMs: 0 }), "rerender");
});

interface FakeElement {
  textContent: string;
  title: string;
  className: string;
  dataset: Record<string, string>;
}

test("health chips refresh while the page stays open and show unavailable after a failed refresh", async (t) => {
  // The real /api/health payload from the reference database, with the visitor fields this
  // version adds (both issues are data problems).
  const healthBody = {
    status: "degraded",
    visitor_status: "degraded",
    issues: ["stale_fetcher:esi-prices-hot", "stale_fetcher:esi-prices-cold"],
    visitor_issues: ["stale_fetcher:esi-prices-hot", "stale_fetcher:esi-prices-cold"],
    fetcher_status: [
      { name: "esi-history", last_success: "2026-12-03T11:37:11.076Z", last_error_at: null, last_error_msg: null, last_warning_msg: null },
      { name: "esi-lp", last_success: "2026-12-03T11:10:25.559Z", last_error_at: null, last_error_msg: null, last_warning_msg: null },
      { name: "esi-prices-cold", last_success: "2026-12-03T12:07:14.105Z", last_error_at: null, last_error_msg: null, last_warning_msg: null },
      { name: "esi-prices-hot", last_success: "2026-12-03T12:15:03.208Z", last_error_at: null, last_error_msg: null, last_warning_msg: null }
    ],
    db_size_mb: 1114.71,
    last_full_compute: "2026-12-03T12:47:52.256Z",
    cloudflare_purge: { status: "skipped", status_code: null, error: null, reason: "missing_zone_id", at: "2026-12-03T12:47:57.922Z" },
    sde: null
  };
  const elements = new Map<string, FakeElement>();
  const listeners = new Map<string, () => void>();
  const fakeDocument = {
    hidden: false,
    getElementById(id: string): FakeElement {
      if (!elements.has(id)) elements.set(id, { textContent: "", title: "", className: "", dataset: {} });
      return elements.get(id) as FakeElement;
    },
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, listener);
    }
  };
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { document: globals.document, localStorage: globals.localStorage, fetch: globals.fetch };
  globals.document = fakeDocument;
  globals.localStorage = { getItem: () => null, setItem: () => undefined };
  const answers: Array<(signal: AbortSignal | undefined) => Promise<Response>> = [];
  const requested: string[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  globals.fetch = (input: unknown, init?: RequestInit) => {
    requested.push(String(input));
    signals.push(init?.signal ?? undefined);
    const answer = answers.shift();
    assert.ok(answer, "unexpected /api/health request");
    return answer(init?.signal ?? undefined);
  };
  const ok = () => Promise.resolve(new Response(JSON.stringify(healthBody), { status: 200 }));
  // An origin that never answers: the request settles only when its signal aborts.
  const hang = (signal: AbortSignal | undefined) =>
    new Promise<Response>((_resolve, reject) => {
      assert.ok(signal, "the health request carries no abort signal");
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  const warn = t.mock.method(console, "warn", () => undefined);
  t.after(() => {
    globals.document = saved.document;
    globals.localStorage = saved.localStorage;
    globals.fetch = saved.fetch;
  });

  // Five minutes after the hot price run.
  enableMockTimers(t, { apis: ["setInterval", "setTimeout", "Date"], now: Date.parse("2026-12-03T12:20:03.208Z") });
  const flush = async () => {
    for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const chip = (id: string) => fakeDocument.getElementById(id);

  const healthChips = await importWebModule("web/lp/health-chips.js");
  const startHealthRefresh = healthChips.startHealthRefresh as () => Promise<void>;
  answers.push(ok);
  await startHealthRefresh();
  assert.deepEqual(requested, ["/lp/api/health"]);
  assert.equal(chip("stalePrices").textContent, "Prices hot 5m / cold 13m");
  assert.equal(chip("staleHealth").textContent, "Needs attention");
  assert.equal(chip("statusLine").className, "bad");

  // One minute later the ages move without a request.
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(requested.length, 1);
  assert.equal(chip("stalePrices").textContent, "Prices hot 6m / cold 14m");

  // A hidden tab neither polls nor re-renders.
  fakeDocument.hidden = true;
  t.mock.timers.tick(4 * 60_000);
  await flush();
  assert.equal(requested.length, 1);
  assert.equal(chip("stalePrices").textContent, "Prices hot 6m / cold 14m");

  // Back to visible 5 minutes after the first request: refresh at once.
  fakeDocument.hidden = false;
  answers.push(ok);
  listeners.get("visibilitychange")?.();
  await flush();
  assert.equal(requested.length, 2);
  assert.equal(chip("stalePrices").textContent, "Prices hot 10m / cold 18m");
  assert.equal(chip("stalePrices").dataset.tone, "good");

  // The next due refresh fails: the chips stop claiming the last good state.
  answers.push(() => Promise.resolve(new Response("busy", { status: 503 })));
  t.mock.timers.tick(5 * 60_000);
  await flush();
  assert.equal(requested.length, 3);
  assert.equal(chip("stalePrices").textContent, "Prices unavailable");
  assert.equal(chip("stalePrices").dataset.tone, "muted");
  assert.equal(chip("staleHealth").textContent, "Unavailable");
  assert.equal(chip("statusLine").className, "unknown");

  // A network error does the same after a recovery.
  answers.push(ok);
  t.mock.timers.tick(5 * 60_000);
  await flush();
  assert.equal(chip("stalePrices").textContent, "Prices hot 20m / cold 28m");
  answers.push(() => Promise.reject(new TypeError("fetch failed")));
  t.mock.timers.tick(5 * 60_000);
  await flush();
  assert.equal(requested.length, 5);
  assert.equal(chip("stalePrices").textContent, "Prices unavailable");
  assert.equal(warn.mock.callCount(), 2);

  // A request the origin never answers is aborted after 15 s and counts as failed. Before:
  // no timeout, so the chips kept the last good state until the browser gave up.
  answers.push(ok);
  t.mock.timers.tick(5 * 60_000);
  await flush();
  assert.equal(requested.length, 6);
  assert.equal(chip("stalePrices").textContent, "Prices hot 30m / cold 38m");
  answers.push(hang);
  t.mock.timers.tick(5 * 60_000);
  await flush();
  assert.equal(requested.length, 7);
  t.mock.timers.tick(14_999);
  await flush();
  assert.equal(signals[6]?.aborted, false);
  assert.equal(chip("staleHealth").textContent, "Needs attention");
  t.mock.timers.tick(1);
  await flush();
  assert.equal(signals[6]?.aborted, true);
  assert.equal(chip("stalePrices").textContent, "Prices unavailable");
  assert.equal(chip("staleHealth").textContent, "Unavailable");
  assert.equal(chip("statusLine").className, "unknown");
  assert.equal(warn.mock.callCount(), 3);
  assert.match(String((warn.mock.calls[2]?.arguments[1] as Error | undefined)?.message), /no answer within 15 s/);
  // The answered requests cleared their timers: none of them was aborted.
  assert.deepEqual(signals.slice(0, 6).map((signal) => signal?.aborted), [false, false, false, false, false, false]);

  const answerWith = (body: unknown) => () => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  // A failed backup alone: /api/health is degraded, the page is not. Before: Needs attention, and
  // the title listed backup_failed.
  answers.push(answerWith({ ...healthBody, status: "degraded", visitor_status: "ok", issues: ["backup_failed"], visitor_issues: [] }));
  t.mock.timers.tick(5 * 60_000);
  await flush();
  assert.equal(requested.length, 8);
  assert.equal(chip("staleHealth").textContent, "Updates OK");
  assert.equal(chip("staleHealth").dataset.tone, "good");
  assert.equal(chip("statusLine").className, "ok");
  assert.equal(chip("staleHealth").title, "All required fetchers are inside their freshness windows.");

  // Data issues beside an SDE check issue: the title names the data issues only.
  answers.push(answerWith({ ...healthBody, issues: [...healthBody.issues, "sde_refresh_failed"] }));
  t.mock.timers.tick(5 * 60_000);
  await flush();
  assert.equal(requested.length, 9);
  assert.equal(chip("staleHealth").textContent, "Needs attention");
  assert.equal(chip("staleHealth").title, "Data issues: stale_fetcher:esi-prices-hot, stale_fetcher:esi-prices-cold");
  assert.equal(chip("statusLine").className, "bad");

  // An older server's body has no visitor_status: the overall chip and the status dot read
  // unavailable, never OK, and the console says why; the fetcher chips still render.
  const { visitor_status: _visitorStatus, visitor_issues: _visitorIssues, ...olderBody } = healthBody;
  answers.push(answerWith({ ...olderBody, status: "ok", issues: [] }));
  t.mock.timers.tick(5 * 60_000);
  await flush();
  assert.equal(requested.length, 10);
  assert.equal(chip("staleHealth").textContent, "Unavailable");
  assert.equal(chip("staleHealth").dataset.tone, "muted");
  assert.equal(chip("statusLine").className, "unknown");
  assert.match(chip("stalePrices").textContent, /^Prices hot \d+m \/ cold \d+m$/);
  assert.equal(warn.mock.callCount(), 4);
  assert.match(String(warn.mock.calls[3]?.arguments[0]), /no visitor_status/);

  // A degraded body that names no data issue (visitor_issues missing, then empty): the title says
  // the names are missing and the console says why. Before: "All required fetchers are inside
  // their freshness windows." beside Needs attention.
  for (const [index, visitorIssues] of [undefined, []].entries()) {
    answers.push(
      answerWith({ ...olderBody, visitor_status: "degraded", ...(visitorIssues === undefined ? {} : { visitor_issues: visitorIssues }) })
    );
    t.mock.timers.tick(5 * 60_000);
    await flush();
    assert.equal(requested.length, 11 + index);
    assert.equal(chip("staleHealth").textContent, "Needs attention");
    assert.equal(chip("staleHealth").dataset.tone, "bad");
    assert.equal(chip("staleHealth").title, "/api/health reported data problems without naming them (no visitor_issues).");
    assert.equal(chip("statusLine").className, "bad");
    assert.equal(warn.mock.callCount(), 5 + index);
    assert.match(String(warn.mock.calls[4 + index]?.arguments[0]), /names no visitor_issues/);
  }
  // Visitor mode never mentions the owner view.
  assert.doesNotMatch(chip("staleHealth").title, /Owner view/);
});

test("health chips with the owner view on read status and issues, say so in the title, and request the same URL", async (t) => {
  // The real /api/health payload of the test above, with every issue cleared.
  const baseBody = {
    status: "ok",
    visitor_status: "ok",
    issues: [] as string[],
    visitor_issues: [] as string[],
    fetcher_status: [
      { name: "esi-history", last_success: "2026-12-03T11:37:11.076Z", last_error_at: null, last_error_msg: null, last_warning_msg: null },
      { name: "esi-lp", last_success: "2026-12-03T11:10:25.559Z", last_error_at: null, last_error_msg: null, last_warning_msg: null },
      { name: "esi-prices-cold", last_success: "2026-12-03T12:07:14.105Z", last_error_at: null, last_error_msg: null, last_warning_msg: null },
      { name: "esi-prices-hot", last_success: "2026-12-03T12:15:03.208Z", last_error_at: null, last_error_msg: null, last_warning_msg: null }
    ],
    db_size_mb: 1114.71,
    last_full_compute: "2026-12-03T12:47:52.256Z",
    cloudflare_purge: { status: "skipped", status_code: null, error: null, reason: "missing_zone_id", at: "2026-12-03T12:47:57.922Z" },
    sde: null
  };
  const note = "Owner view is on in this browser, so this chip also counts backup and SDE check issues. Open /lp/?ownerView=off to turn it off.";
  const elements = new Map<string, FakeElement>();
  const fakeDocument = {
    hidden: false,
    getElementById(id: string): FakeElement {
      if (!elements.has(id)) elements.set(id, { textContent: "", title: "", className: "", dataset: {} });
      return elements.get(id) as FakeElement;
    },
    addEventListener() {}
  };
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = { document: globals.document, localStorage: globals.localStorage, fetch: globals.fetch };
  globals.document = fakeDocument;
  globals.localStorage = { getItem: () => null, setItem: () => undefined };
  const answers: Array<() => Promise<Response>> = [];
  const requests: Array<{ url: string; init: RequestInit | undefined }> = [];
  globals.fetch = (input: unknown, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    const answer = answers.shift();
    assert.ok(answer, "unexpected /api/health request");
    return answer();
  };
  const warn = t.mock.method(console, "warn", () => undefined);
  t.after(() => {
    globals.document = saved.document;
    globals.localStorage = saved.localStorage;
    globals.fetch = saved.fetch;
  });
  enableMockTimers(t, { apis: ["setInterval", "setTimeout", "Date"], now: Date.parse("2026-12-03T12:20:03.208Z") });
  const flush = async () => {
    for (let index = 0; index < 10; index += 1) await new Promise((resolve) => setImmediate(resolve));
  };
  const chip = (id: string) => fakeDocument.getElementById(id);
  const answerWith = (body: unknown) => () => Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
  const next = async (answer: () => Promise<Response>) => {
    answers.push(answer);
    t.mock.timers.tick(5 * 60_000);
    await flush();
  };

  // A module instance of its own: the test above already started the shared one in visitor mode.
  const healthChips = (await import(`${pathToFileURL(path.resolve("web/lp/health-chips.js")).href}?owner-view`)) as Record<string, unknown>;
  const startHealthRefresh = healthChips.startHealthRefresh as (options?: { ownerView?: unknown }) => Promise<void>;
  assert.throws(() => startHealthRefresh({ ownerView: "on" }), /ownerView must be true or false, got "on"/);
  assert.equal(requests.length, 0);

  // A failed backup alone: Needs attention, and the title names it. Before: Updates OK.
  answers.push(answerWith({ ...baseBody, status: "degraded", issues: ["backup_failed"] }));
  await startHealthRefresh({ ownerView: true });
  assert.equal(chip("staleHealth").textContent, "Needs attention");
  assert.equal(chip("staleHealth").dataset.tone, "bad");
  assert.equal(chip("statusLine").className, "bad");
  assert.equal(chip("staleHealth").title, `Issues: backup_failed. ${note}`);
  assert.equal(chip("stalePrices").textContent, "Prices hot 5m / cold 13m");

  // Every issue is named, data and operator-only alike.
  await next(answerWith({ ...baseBody, status: "degraded", visitor_status: "degraded", issues: ["stale_fetcher:esi-prices-hot", "sde_refresh_failed"], visitor_issues: ["stale_fetcher:esi-prices-hot"] }));
  assert.equal(chip("staleHealth").title, `Issues: stale_fetcher:esi-prices-hot, sde_refresh_failed. ${note}`);

  // No issue at all.
  await next(answerWith(baseBody));
  assert.equal(chip("staleHealth").textContent, "Updates OK");
  assert.equal(chip("staleHealth").dataset.tone, "good");
  assert.equal(chip("statusLine").className, "ok");
  assert.equal(chip("staleHealth").title, `No issues, backup and SDE check included. ${note}`);

  // A body without status is unavailable, never OK, even with visitor_status ok; the console says why.
  const { status: _status, issues: _issues, ...withoutStatus } = baseBody;
  await next(answerWith(withoutStatus));
  assert.equal(chip("staleHealth").textContent, "Unavailable");
  assert.equal(chip("staleHealth").dataset.tone, "muted");
  assert.equal(chip("statusLine").className, "unknown");
  assert.equal(chip("staleHealth").title, `/api/health did not say whether there are problems (no status). ${note}`);
  assert.match(String(warn.mock.calls.at(-1)?.arguments[0]), /LP health response has no status;/);

  // Degraded without naming an issue.
  await next(answerWith({ ...withoutStatus, status: "degraded" }));
  assert.equal(chip("staleHealth").textContent, "Needs attention");
  assert.equal(chip("staleHealth").title, `/api/health reported problems without naming them (no issues). ${note}`);
  assert.match(String(warn.mock.calls.at(-1)?.arguments[0]), /names no issues;/);

  // A failed request: unavailable, and the title still says which mode the chip is in.
  await next(() => Promise.resolve(new Response("busy", { status: 503 })));
  assert.equal(chip("staleHealth").textContent, "Unavailable");
  assert.equal(chip("statusLine").className, "unknown");
  assert.equal(chip("staleHealth").title, `Overall fetcher health from /api/health could not be loaded. ${note}`);

  // The owner view changes no request: the same URL, and no header or body that names it.
  assert.equal(requests.length, 6);
  for (const { url, init } of requests) {
    assert.equal(url, "/lp/api/health");
    assert.doesNotMatch(JSON.stringify([...new Headers(init?.headers).entries()]), /owner/i);
    assert.equal(init?.body, undefined);
  }
});

// A Web Storage stand-in with a quota in UTF-16 code units of key + value, the way
// browsers count it. Throws the browser's QuotaExceededError when a write does not fit.
class QuotaStorage implements RowCacheStorage {
  private readonly items = new Map<string, string>();
  constructor(private readonly quota: number) {}
  get length(): number {
    return this.items.size;
  }
  key(index: number): string | null {
    return [...this.items.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    let used = 0;
    for (const [itemKey, itemValue] of this.items) if (itemKey !== key) used += itemKey.length + itemValue.length;
    if (used + key.length + value.length > this.quota) throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    this.items.set(key, value);
  }
  removeItem(key: string): void {
    this.items.delete(key);
  }
  keys(): string[] {
    return [...this.items.keys()];
  }
}

// Response bodies shaped like /api/offers/top: n copies of a real row.
function offersBody(rowCount: number): string {
  return JSON.stringify({ rows: Array.from({ length: rowCount }, (_, index) => ({ ...antipharmakonToxot, rank: index + 1 })) });
}

const cachePrefix = "eve-lp-offers:v8:";

test("row cache keeps at most maxEntries bodies and evicts the least recently used first", () => {
  const storage = new QuotaStorage(10_000_000);
  const cache = createRowCache(storage, { prefix: cachePrefix, ownedPrefix: "eve-lp-offers:", maxEntries: 3, maxSize: 10_000_000 });
  const body = offersBody(2);
  for (const query of ["sortBy=lp&n=100", "sortBy=isk&n=100", "n=100"]) assert.equal(cache.write(query, body), true);
  // Reading the oldest makes it the newest.
  assert.equal(cache.read("sortBy=lp&n=100"), body);
  assert.equal(cache.write("sortBy=roi&n=100", body), true);
  assert.deepEqual(
    cache.entries().map((entry) => entry.key),
    [`${cachePrefix}n=100`, `${cachePrefix}sortBy=lp&n=100`, `${cachePrefix}sortBy=roi&n=100`]
  );
  assert.equal(cache.read("sortBy=isk&n=100"), null);
  assert.equal(storage.getItem(`${cachePrefix}sortBy=isk&n=100`), null);
});

test("row cache keeps the total size under maxSize and skips a body larger than the whole budget", () => {
  const body = offersBody(3);
  const entrySize = `${cachePrefix}a=1`.length + body.length;
  const storage = new QuotaStorage(10_000_000);
  const cache = createRowCache(storage, { prefix: cachePrefix, maxEntries: 10, maxSize: entrySize * 2 + 10 });
  for (const query of ["a=1", "b=1", "c=1"]) assert.equal(cache.write(query, body), true);
  assert.deepEqual(cache.entries().map((entry) => entry.key), [`${cachePrefix}b=1`, `${cachePrefix}c=1`]);
  assert.ok(cache.entries().reduce((sum, entry) => sum + entry.size, 0) <= entrySize * 2 + 10);

  assert.equal(cache.write("d=1", offersBody(20)), false);
  assert.deepEqual(cache.entries().map((entry) => entry.key), [`${cachePrefix}b=1`, `${cachePrefix}c=1`]);
});

test("row cache answers a full storage quota by evicting and retrying once, then gives up without throwing", () => {
  const body = offersBody(3);
  const entrySize = `${cachePrefix}a=1`.length + body.length;
  // Room for two bodies plus the index, but a third key (from another part of the page)
  // takes most of one slot, which the cache's own size budget does not know about.
  const storage = new QuotaStorage(entrySize * 2 + 400);
  const warnings: string[] = [];
  const cache = createRowCache(storage, { prefix: cachePrefix, maxEntries: 10, maxSize: 10_000_000, warn: (message) => warnings.push(message) });
  assert.equal(cache.write("a=1", body), true);
  storage.setItem("filtersCollapsed", "x".repeat(entrySize - 300));
  // b=1 does not fit next to a=1: a=1 is evicted and the retry succeeds.
  assert.equal(cache.write("b=1", body), true);
  assert.deepEqual(cache.entries().map((entry) => entry.key), [`${cachePrefix}b=1`]);
  assert.equal(cache.read("b=1"), body);

  // A body that cannot fit even in empty storage: one retry, then a logged give-up.
  assert.equal(cache.write("c=1", offersBody(6)), false);
  assert.equal(storage.getItem(`${cachePrefix}c=1`), null);
  assert.deepEqual(cache.entries(), []);
  assert.equal(warnings.length, 1);
  assert.equal(storage.getItem("filtersCollapsed")?.length, entrySize - 300);
});

test("row cache deletes bodies written by older page versions and never serves unindexed keys", () => {
  const storage = new QuotaStorage(10_000_000);
  storage.setItem("eve-lp-offers:v4-basis:n=100", JSON.stringify({ rows: [antipharmakonToxot], cachedAt: 1 }));
  storage.setItem("eve-lp-offers:v5:n=100", offersBody(1));
  storage.setItem("eve-lp-offers:v7:n=100", offersBody(1));
  storage.setItem(`${cachePrefix}n=100`, offersBody(1));
  storage.setItem("filtersCollapsed", "true");
  const cache = createRowCache(storage, { prefix: cachePrefix, ownedPrefix: "eve-lp-offers:", maxEntries: 6, maxSize: 2_000_000 });
  assert.deepEqual(storage.keys().sort(), [`${cachePrefix}index`, "filtersCollapsed"]);
  assert.equal(cache.read("n=100"), null);
});

test("the page uses the bounded row cache with the measured budget and caches response text", () => {
  const appJs = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8");
  assert.match(appJs, /import \{ createRowCache, loadCachedThenNetwork \} from "\.\/row-cache\.js";/);
  assert.match(appJs, /const rowsCacheOwnedPrefix = "eve-lp-offers:";/);
  assert.match(appJs, /const rowsCachePrefix = "eve-lp-offers:v8:";/);
  assert.match(appJs, /const rowsCacheMaxEntries = 6;/);
  assert.match(appJs, /const rowsCacheMaxSize = 2_000_000;/);
  assert.doesNotMatch(appJs, /sessionStorage\.setItem/);
  assert.doesNotMatch(appJs, /JSON\.stringify\(\{ rows/);
  assert.match(appJs, /return response\.text\(\);/);
  // loadRows goes through loadCachedThenNetwork (tested below) with the page's cache.
  const loadRows = appJs.match(/async function loadRows\(\) \{[\s\S]*?\n\}/)?.[0] ?? "";
  assert.match(loadRows, /cache: rowCache,/);
  assert.match(loadRows, /fetchBody: fetchRowsBody,/);
  assert.match(loadRows, /showNetwork: showRows,/);
  assert.match(loadRows, /isCurrent,/);
  assert.match(loadRows, /if \(isCurrent\(\)\) setRowsLoading\(false\);/);
});

interface RenderRecord {
  source: "cache" | "network";
  offers: number[];
  expanded: string | null;
}

// A stand-in for the page around loadCachedThenNetwork: renders record which rows were drawn
// and which one was expanded (initiallyExpandedKey with the user's clicks, as renderRows does).
function rowsPage(cache: ReturnType<typeof createRowCache> | null) {
  const renders: RenderRecord[] = [];
  const warnings: string[] = [];
  let userKey: string | null | undefined;
  let seq = 0;
  const render = (source: RenderRecord["source"], rows: Array<{ offer_id: number }>) => {
    renders.push({ source, offers: rows.map((row) => row.offer_id), expanded: initiallyExpandedKey(rows as never, userKey) });
  };
  return {
    renders,
    warnings,
    /** The user clicks a row open (offer key) or closes the open row (null). */
    click(key: string | null) {
      userKey = key;
    },
    load(queryString: string, fetchBody: () => Promise<string>, { supersede = false } = {}) {
      const mySeq = ++seq;
      userKey = undefined;
      return loadCachedThenNetwork({
        cache,
        queryString,
        fetchBody: async () => {
          // A newer filter state starts while this request runs.
          if (supersede) seq += 1;
          return fetchBody();
        },
        parse: (body) => (JSON.parse(body) as { rows: Array<{ offer_id: number }> }).rows,
        showCached: (rows) => {
          if (rows) render("cache", rows);
        },
        showNetwork: (rows) => render("network", rows),
        isCurrent: () => mySeq === seq,
        warn: (message) => warnings.push(message)
      });
    }
  };
}

test("a load shows cached rows at once and does not re-render an identical network body", async () => {
  const storage = new QuotaStorage(10_000_000);
  const cache = createRowCache(storage, { prefix: cachePrefix, ownedPrefix: "eve-lp-offers:", maxEntries: 6, maxSize: 2_000_000 });
  const page = rowsPage(cache);
  const query = "sortBy=roi&n=100";
  const body = JSON.stringify({ rows: [antipharmakonToxot, antipharmakonThureo, surgicalWarpDisruptProbe] });

  // First visit: nothing cached, the network rows render once and are cached.
  assert.equal(await page.load(query, async () => body), "network");
  assert.deepEqual(page.renders, [
    { source: "network", offers: [1000130016217, 1000130016186, 1000144016106], expanded: null }
  ]);
  assert.equal(cache.read(query), body);

  // Second visit, same answer: the cached rows render at once, the user opens Thureo while
  // the request runs, and the identical network body is not rendered again, so Thureo's
  // drawer stays open and nothing is rebuilt. Before: a second full render.
  page.renders.length = 0;
  const outcome = await page.load(query, async () => {
    page.click(offerRowKey(antipharmakonThureo));
    return body;
  });
  assert.equal(outcome, "unchanged");
  assert.deepEqual(page.renders, [
    { source: "cache", offers: [1000130016217, 1000130016186, 1000144016106], expanded: null }
  ]);
  assert.equal(cache.read(query), body);
});

test("a changed network body replaces the cached rows and keeps the row the user opened", async () => {
  const storage = new QuotaStorage(10_000_000);
  const cache = createRowCache(storage, { prefix: cachePrefix, ownedPrefix: "eve-lp-offers:", maxEntries: 6, maxSize: 2_000_000 });
  const page = rowsPage(cache);
  const query = "sortBy=roi&n=100";
  const oldBody = JSON.stringify({ rows: [antipharmakonToxot, antipharmakonThureo, surgicalWarpDisruptProbe] });
  const newBody = JSON.stringify({ rows: [surgicalWarpDisruptProbe, antipharmakonThureo] });
  cache.write(query, oldBody);

  const outcome = await page.load(query, async () => {
    page.click(offerRowKey(antipharmakonThureo));
    return newBody;
  });
  assert.equal(outcome, "network");
  assert.deepEqual(page.renders, [
    { source: "cache", offers: [1000130016217, 1000130016186, 1000144016106], expanded: null },
    { source: "network", offers: [1000144016106, 1000130016186], expanded: "1000130016186" }
  ]);
  assert.equal(cache.read(query), newBody);

  // A new load forgets the earlier click, so the cached rows render with none open; the
  // user then closes a row during the load and the network rows render with none open too.
  page.renders.length = 0;
  await page.load(query, async () => {
    page.click(null);
    return oldBody;
  });
  assert.deepEqual(page.renders.map((render) => render.expanded), [null, null]);
});

test("a superseded load shows and caches nothing, and only the current load's error is thrown", async () => {
  const storage = new QuotaStorage(10_000_000);
  const cache = createRowCache(storage, { prefix: cachePrefix, ownedPrefix: "eve-lp-offers:", maxEntries: 6, maxSize: 2_000_000 });
  const page = rowsPage(cache);
  const body = JSON.stringify({ rows: [surgicalWarpDisruptProbe] });

  assert.equal(await page.load("n=100", async () => body, { supersede: true }), "superseded");
  assert.deepEqual(page.renders, []);
  assert.equal(cache.read("n=100"), null);

  await assert.rejects(
    page.load("n=100", async () => {
      throw new Error("Offers request failed: 503");
    }),
    /503/
  );
  assert.equal(
    await page.load(
      "n=100",
      async () => {
        throw new Error("Offers request failed: 503");
      },
      { supersede: true }
    ),
    "superseded"
  );
  assert.deepEqual(page.renders, []);
});

test("a cached body that is not JSON is skipped with a warning and replaced from the network", async () => {
  const storage = new QuotaStorage(10_000_000);
  const cache = createRowCache(storage, { prefix: cachePrefix, ownedPrefix: "eve-lp-offers:", maxEntries: 6, maxSize: 2_000_000 });
  cache.write("n=100", '{"rows":[{"offer_id":1000144016106');
  const page = rowsPage(cache);
  const body = JSON.stringify({ rows: [surgicalWarpDisruptProbe] });
  assert.equal(await page.load("n=100", async () => body), "network");
  assert.deepEqual(page.warnings, ["row cache entry is not valid JSON; loading from the network"]);
  assert.deepEqual(page.renders, [{ source: "network", offers: [1000144016106], expanded: null }]);
  assert.equal(cache.read("n=100"), body);

  // Without usable storage the page still loads from the network.
  const uncached = rowsPage(null);
  assert.equal(await uncached.load("n=100", async () => body), "network");
  assert.equal(uncached.renders.length, 1);
});
