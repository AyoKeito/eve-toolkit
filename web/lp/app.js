import {
  cargoFlag,
  corpListFromResponse,
  createOfferFilterViews,
  DEFAULT_LP_PER_HOUR,
  defaultHiddenColumns,
  duplicateStoresDisabledReason,
  effectiveLpPerHour,
  factionOptionLabel,
  formatDailyVolume,
  initiallyExpandedKey,
  iskPerHourState,
  isNoValue,
  lpPerDayState,
  matchOwnerSearch,
  offerIskPerLp,
  offerRoi,
  offerRowKey,
  optionalColumnKeys,
  ownerPickerEntries,
  ownerSearchStatus,
  parseHiddenColumns,
  resolveLinkedOwner,
  resultsSummaryText,
  SMALL_SELLER_SHARE,
  tableColumnKeys,
  visibleColumnCount
} from "./ui-model.js";
import { apiErrorMessage, apiFetch, initializeDiagnostics, responseError } from "./diagnostics.js";
import { debounce } from "/shared/utils.js";
import { isk, iskPerLp, pctFormat, ratio } from "./format.js";
import { renderFlags, riskFlag, vanityFlag } from "./flags.js";
import { detailBlock } from "./detail-drawer.js";
import { initializeFloatingScrollbar, initializeFloatingTableHeader, scheduleTableChrome } from "./floating-table.js";
import { startHealthRefresh } from "./health-chips.js";
import { initializeOwnerView } from "./owner-view.js";
import { createRowCache, loadCachedThenNetwork } from "./row-cache.js";

const controls = [
  "search",
  "corp",
  "faction",
  "maxRiskTier",
  "level5Missions",
  "basis",
  "minVolume",
  "minLpPerDay",
  "sortBy",
  "runs",
  "maxM3",
  "lpBudget",
  "iskBudget",
  "lpPerHour",
  "jita44Only",
  "hideSuspicious",
  "hideVanity",
  "hideNoSecurity",
  "bpc",
  "standardLpOnly",
  "showDuplicateStores",
  "acc",
  "bro",
  "advBro",
  "factionStand",
  "corpStand",
  "realisticPatient",
  "noMarketFees",
  "facility",
  "costIndex",
  "mode"
];

// Short labels for the collapsed Manufacturer-mode ribbon summary.
const facilityShortLabel = {
  npc: "NPC station",
  "highsec-t2": "Highsec T2 rigs",
  "null-t2": "Null T2 rigs"
};

const mfgRibbonCollapsedKey = "lp:mfgRibbonCollapsed";

const $ = (id) => document.getElementById(id);
const defaultMaxRiskTier = "NULLSEC";
// "Show duplicate stores" and the title the markup gives it while it can change the list.
const duplicateStoresToggle = document.querySelector('[data-quality-toggle="showDuplicateStores"]');
const duplicateStoresTitle = duplicateStoresToggle?.title ?? "";
// Every key under "eve-lp-offers:" that the current cache index does not list is deleted
// at start-up, including the unbounded v4 entries older pages wrote.
const rowsCacheOwnedPrefix = "eve-lp-offers:";
const rowsCachePrefix = "eve-lp-offers:v8:";
// Measured n=100 bodies are 0.36M (default) to 0.81M (sortBy=isk) UTF-16 units, so this
// keeps the last 2 to 5 filter states in well under half of Chrome's 5.24M-unit quota.
const rowsCacheMaxEntries = 6;
const rowsCacheMaxSize = 2_000_000;
const filtersCollapsedKey = "filtersCollapsed";
const advancedFiltersOpenKey = "lp:advancedFiltersOpen";
const hiddenColumnsKey = "lp:hiddenColumns";
// The most rows the page asks the server for: the `n` of every offers request.
const rowLimit = 100;
// The columns the Columns menu has switched off (applyHiddenColumns).
let hiddenColumns = [...defaultHiddenColumns];
let corpOptions = [];
let corpById = new Map();
// The /api/corps factions: [] until /api/corps answers (and after a failed load), null when
// the body had no factions field (the box then offers corporations only).
let factionOptions = [];
// "loading" until /api/corps answers, then "loaded" or "failed".
let corpListState = "loading";
let rowsRequestSeq = 0;
// The row the user expanded or collapsed by hand during the current load (offer id
// string, or null for "none open"); undefined until they click. Survives the second
// render of a load that first drew cached rows.
let userExpandedRowKey;
// A price belongs to one offer on this page. Keep it through a fresh response
// or a change of runs, outside the server rows, links and session cache.
const buildPrices = new Map();

initializeDiagnostics();

// Applies ?ownerView=on|off to this browser and removes the parameter from the address bar
// before readParams and the first updateUrl, so it never reaches the page's URL state, an API
// request, the row cache, a permalink or the CSV link. Only the health chips read the answer.
const ownerView = initializeOwnerView();

const rowCache = openRowCache();

function openRowCache() {
  // Session storage can be blocked (some private modes, sandboxed frames): rows then load
  // from the network only, which the warning makes visible in the console.
  try {
    const storage = window.sessionStorage;
    if (!storage) throw new Error("sessionStorage is not available");
    return createRowCache(storage, {
      prefix: rowsCachePrefix,
      ownedPrefix: rowsCacheOwnedPrefix,
      maxEntries: rowsCacheMaxEntries,
      maxSize: rowsCacheMaxSize,
      warn: (message, error) => console.warn(`LP ${message}`, error)
    });
  } catch (error) {
    console.warn("LP row cache disabled: session storage is not usable", error);
    return null;
  }
}

function runWhenIdle(callback) {
  if (window.requestIdleCallback) {
    window.requestIdleCallback(callback, { timeout: 1500 });
    return;
  }
  window.setTimeout(callback, 0);
}

function setFilterPanelCollapsed(collapsed, { persist = false } = {}) {
  const panel = $("filtersPanel");
  const workstation = document.querySelector(".workstation");
  const button = $("toggleFilters");

  workstation?.classList.toggle("filters-collapsed", collapsed);
  if (panel) panel.hidden = collapsed;
  if (button) {
    button.setAttribute("aria-expanded", String(!collapsed));
    button.setAttribute("aria-label", collapsed ? "Show filters" : "Collapse filters");
    button.title = collapsed ? "Show filters" : "Collapse filters";
  }
  if (persist) writeFiltersCollapsed(collapsed);
  scheduleTableChrome();
}

// A browser that blocks site storage throws on any localStorage access. setInitialFilterPanel runs
// while the module loads, so an uncaught throw there stopped the page before it requested any
// data. The panel then starts from the screen-width default and its state is not remembered.
function readFiltersCollapsed() {
  try {
    return localStorage.getItem(filtersCollapsedKey);
  } catch (error) {
    console.warn("LP filter panel: the saved state could not be read from localStorage; using the default", error);
    return null;
  }
}

function writeFiltersCollapsed(collapsed) {
  try {
    localStorage.setItem(filtersCollapsedKey, String(collapsed));
  } catch (error) {
    console.warn("LP filter panel: the state could not be saved to localStorage", error);
  }
}

function setInitialFilterPanel() {
  const stored = readFiltersCollapsed();
  // Phones default to collapsed: the open panel pushes the leaderboard a full screen down.
  const collapsed = stored === null ? window.matchMedia("(max-width: 700px)").matches : stored === "true";
  setFilterPanelCollapsed(collapsed);
}

const selectOfferView = createOfferFilterViews();
let viewDefaults;

// Permalink values win on load. While typing, switch only on entry or exit, so
// editing a search term keeps any filters the user has just selected.
function syncOfferFilterView(params) {
  const previous = params ? undefined : {
    bpc: $("bpc").value,
    hideSuspicious: $("hideSuspicious").checked,
    standardLpOnly: $("standardLpOnly").checked,
    hideNoSecurity: $("hideNoSecurity").checked
  };
  const view = selectOfferView($("search").value, $("mode").value === "manufacturer", previous);
  if (!view) return;
  viewDefaults = view.defaults;
  for (const [id, value] of Object.entries(view.values)) {
    if (params?.has(id)) continue;
    if (id === "bpc") $(id).value = value;
    else $(id).checked = value;
  }
  syncBpcFilter();
  syncQualityToggleButtons();
}

function checkboxDefault(input) {
  return viewDefaults?.[input.id] ?? input.defaultChecked;
}

function controlDefaultValue(input) {
  if (input.id === "bpc") return viewDefaults?.bpc ?? "none";
  return input.dataset.defaultValue ?? input.defaultValue ?? "";
}

// Inactive minimums should neither count as changed nor follow a shared link.
function hasCustomValue(input) {
  if (input.id === "minVolume" || input.id === "minLpPerDay") return input.valueAsNumber > 0;
  return input.value !== "" && input.value !== controlDefaultValue(input);
}

// A display choice remembered in this browser: the Advanced fold and the Columns menu. A
// browser that blocks site storage throws on any localStorage access; the choice then lasts
// for this page view only.
function readSetting(key) {
  try {
    return localStorage.getItem(key);
  } catch (error) {
    console.warn(`LP setting ${key}: the saved value could not be read from localStorage; using the default`, error);
    return null;
  }
}

function writeSetting(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch (error) {
    console.warn(`LP setting ${key}: the value could not be saved to localStorage`, error);
  }
}

// The Advanced fold starts closed and reopens the way this browser left it.
function setInitialAdvancedFilters() {
  const details = $("advancedFilters");
  if (!details) return;
  details.open = readSetting(advancedFiltersOpenKey) === "1";
  details.addEventListener("toggle", () => {
    writeSetting(advancedFiltersOpenKey, details.open ? "1" : "0");
  });
}

// How many of the folded controls differ from their defaults. Shown beside "Advanced", so a
// filter set by a link or on an earlier visit is not out of sight with the fold closed.
function advancedChangedCount() {
  const details = $("advancedFilters");
  if (!details) return 0;
  let changed = 0;
  for (const id of controls) {
    const input = $(id);
    if (!input || !details.contains(input)) continue;
    if (input.type === "checkbox") {
      if (input.checked !== checkboxDefault(input)) changed += 1;
    } else if (id === "lpPerHour") {
      if (effectiveLpPerHour(input.value) !== DEFAULT_LP_PER_HOUR) changed += 1;
    } else if (hasCustomValue(input)) {
      changed += 1;
    }
  }
  return changed;
}

function syncAdvancedChanged() {
  const badge = $("advancedChanged");
  if (!badge) return;
  const changed = advancedChangedCount();
  badge.hidden = changed === 0;
  badge.textContent = changed === 0 ? "" : `${changed} changed`;
}

// The hidden columns this browser saved, or the defaults (a first visit, storage blocked, a
// saved value that is not a list of known columns).
function readHiddenColumns() {
  const stored = readSetting(hiddenColumnsKey);
  if (stored === null) return [...defaultHiddenColumns];
  const parsed = parseHiddenColumns(stored);
  if (parsed === null) {
    console.warn(`LP column choice: the saved value is not a list of known columns; using the defaults: ${stored}`);
    return [...defaultHiddenColumns];
  }
  return parsed;
}

// Hide the columns in `hidden`: style.css keys on <html data-hidden-cols>. The menu's boxes
// are ticked to match, and every full-width cell (a drawer, the empty and error messages)
// gets the colspan of the columns still shown.
function applyHiddenColumns(hidden, { persist = false } = {}) {
  hiddenColumns = hidden;
  document.documentElement.dataset.hiddenCols = hidden.join(" ");
  for (const box of document.querySelectorAll("[data-column-toggle]")) {
    box.checked = !hidden.includes(box.dataset.columnToggle);
  }
  const span = visibleColumnCount(hidden);
  for (const cell of $("rows").querySelectorAll("td[colspan]")) cell.colSpan = span;
  if (persist) writeSetting(hiddenColumnsKey, JSON.stringify(hidden));
  scheduleTableChrome();
}

function readParams() {
  const params = new URLSearchParams(window.location.search);
  if (!params.has("standardLpOnly") && /^(false|0|off|no)$/i.test(params.get("includeSpecial"))) {
    params.set("standardLpOnly", "true");
  }
  if (["build", "make"].includes(params.get("bpc"))) params.set("bpc", "manufacture");
  if (!["none", "sell", "manufacture", "all"].includes(params.get("bpc"))) params.delete("bpc");
  for (const id of controls) {
    const input = $(id);
    if (!input) continue;
    if (input.type === "checkbox") {
      input.checked = params.has(id) ? /^(true|1|on|yes)$/i.test(params.get(id)) : input.defaultChecked;
    } else if (id === "maxRiskTier" && params.has(id)) {
      input.value = params.get(id) === "WORMHOLE" ? "NULLSEC" : params.get(id);
    } else if (params.has(id)) {
      input.value = params.get(id);
    }
  }
  if (!$("sortBy").value) $("sortBy").value = "iskPerLp";
  normalizeLpPerHourInput();
  syncRiskTierFilter();
  syncLevel5MissionFilter();
  syncBasisFilter();
  syncOfferFilterView(params);
  syncMfgMode();
  syncCorpSearchFromId();
}

// Show the LP/hour the table's ISK/hr column actually uses: a committed value of 0,
// a negative number or a blank box becomes the 30000 default (effectiveLpPerHour, the
// same rule the server applies). Runs on load and on "change", not while typing.
function normalizeLpPerHourInput() {
  const input = $("lpPerHour");
  if (!input) return;
  const effective = String(effectiveLpPerHour(input.value));
  if (input.value !== effective) input.value = effective;
}

function resetFilters() {
  buildPrices.clear();
  for (const id of controls) {
    const input = $(id);
    if (!input) continue;
    if (input.type === "checkbox") {
      input.checked = input.defaultChecked;
    } else {
      input.value = controlDefaultValue(input);
    }
  }
  $("maxRiskTier").value = defaultMaxRiskTier;
  $("level5Missions").value = "show";
  $("basis").value = "best";
  mfgModePrevState = null;
  $("corpSearch").value = "";
  resolveCorpSelection();
  $("sortBy").value = "iskPerLp";
  syncRiskTierFilter();
  syncLevel5MissionFilter();
  syncBasisFilter();
  syncOfferFilterView(new URLSearchParams());
  syncMfgMode();
  loadRows().catch(renderLoadError);
}

function corpDisplayName(corp) {
  return corp?.name || "";
}

// `factions` is null when /api/corps sent none: the box then offers corporations only.
function setCorpOptions(rows, factions) {
  corpOptions = Array.isArray(rows) ? rows : [];
  corpById = new Map(corpOptions.map((corp) => [String(corp.corp_id), corp]));
  factionOptions = Array.isArray(factions) ? factions : null;

  const corpNames = new Set(corpOptions.map((corp) => corpDisplayName(corp).toLowerCase()));
  for (const faction of factionOptions ?? []) {
    if (corpNames.has(faction.name.toLowerCase())) {
      console.warn(`LP faction ${faction.name} has the name of a corporation: that text picks the corporation`);
    }
  }

  const list = $("corpOptions");
  if (list) {
    list.textContent = "";
    for (const { corp, faction } of ownerPickerEntries(corpOptions, factionOptions)) {
      const option = document.createElement("option");
      // value is the picker text (what matchOwnerSearch matches on). Do NOT set a
      // separate `label`: Chrome renders the value but Firefox renders the label, so
      // a corp_id label showed raw ids in the Firefox dropdown. textContent mirrors
      // the value as the cross-browser display fallback; a faction's starts with the
      // same name and adds "(Faction, N corporations)", so both browsers show the name.
      if (corp) {
        option.value = corpDisplayName(corp);
        option.textContent = corpDisplayName(corp);
      } else {
        option.value = faction.name;
        option.textContent = factionOptionLabel(faction);
      }
      list.append(option);
    }
  }

  if (syncCorpSelection()) debouncedLoad();
}

async function loadCorpOptions() {
  let corpList;
  try {
    const response = await apiFetch("/lp/api/corps");
    if (!response.ok) throw responseError(response, "Corporations");
    corpList = corpListFromResponse(await response.json());
  } catch (error) {
    // Typed corp text can then never resolve, and a corp id from the link cannot be named;
    // the note under the box says so.
    corpListState = "failed";
    console.warn("LP corporation list failed to load", error);
    if (syncCorpSelection()) debouncedLoad();
    return;
  }
  // Outside the try: an error while rendering the list is a bug in this page, not a failed
  // load, and must surface as itself.
  corpListState = "loaded";
  if (corpList.factions === null) {
    console.warn("LP corporation list has no factions (a response cached before factions existed); the box offers corporations only");
  }
  setCorpOptions(corpList.corps, corpList.factions);
}

// Re-check the corporation filter once the list state changes: typed text is matched
// again, an empty box shows the name of the corp id from the link. Returns true when the
// corp id changed, so the caller reloads the rows.
function syncCorpSelection() {
  return $("corpSearch")?.value.trim() ? resolveCorpSelection() : syncCorpSearchFromId();
}

// The box is empty: show the corp or faction id from the link by name, or say in the note
// why it cannot be named (resolveLinkedOwner; a corp id wins over a faction id). Returns
// true when an id was dropped.
function syncCorpSearchFromId() {
  const corpInput = $("corp");
  const factionInput = $("faction");
  const corpSearch = $("corpSearch");
  if (!corpInput || !factionInput || !corpSearch) return false;
  const linked = resolveLinkedOwner(corpOptions, factionOptions, corpInput.value, factionInput.value, corpListState);
  const changed = linked.corpId !== corpInput.value || linked.factionId !== factionInput.value;
  corpInput.value = linked.corpId;
  factionInput.value = linked.factionId;
  if (linked.text || document.activeElement !== corpSearch) corpSearch.value = linked.text;
  renderCorpSearchStatus(linked.status);
  syncStoreRestrictions();
  syncDuplicateStoresToggle();
  return changed;
}

// Map the corporation box text to the hidden corp or faction id (never both). Only text
// naming exactly one corporation or faction filters; when it is not that corporation's full
// name, or it names a faction, the note says what is shown. For anything else both ids are
// cleared (so the URL and the rows are the all-corporations view) and the box is marked with
// a note that says what was typed and that it matched nothing or several.
function resolveCorpSelection() {
  const corpInput = $("corp");
  const factionInput = $("faction");
  const corpSearch = $("corpSearch");
  if (!corpInput || !factionInput || !corpSearch) return false;
  const previousCorpId = corpInput.value;
  const previousFactionId = factionInput.value;
  const match = matchOwnerSearch(corpOptions, factionOptions, corpSearch.value);
  corpInput.value = match.corp ? String(match.corp.corp_id) : "";
  factionInput.value = match.faction ? String(match.faction.faction_id) : "";
  renderCorpSearchStatus(ownerSearchStatus(match, corpListState));
  syncStoreRestrictions();
  syncDuplicateStoresToggle();
  return corpInput.value !== previousCorpId || factionInput.value !== previousFactionId;
}

// An explicit owner overrides both global store restrictions. Keep the choices
// for when the picker is cleared, just like the duplicate-store option below.
function syncStoreRestrictions() {
  const scoped = Boolean($("corp").value || $("faction").value);
  for (const id of ["standardLpOnly", "hideNoSecurity"]) {
    const button = document.querySelector(`[data-quality-toggle="${id}"]`);
    if (!button) continue;
    button.dataset.originalTitle ??= button.title;
    if (scoped) button.setAttribute("aria-disabled", "true");
    else button.removeAttribute("aria-disabled");
    button.title = scoped ? "Selecting a corporation or faction overrides this store filter." : button.dataset.originalTitle;
  }
}

// A corporation list cannot change with "Show duplicate stores" (duplicateStoresDisabledReason), so
// the button is then aria-disabled with the reason as its title: it stays focusable and readable,
// and its clicks do nothing. Its checkbox keeps its value, so the URL keeps the setting and it
// applies again when the corporation filter is cleared or a faction is picked.
function syncDuplicateStoresToggle() {
  if (!duplicateStoresToggle) return;
  const reason = duplicateStoresDisabledReason($("corp")?.value);
  if (reason) duplicateStoresToggle.setAttribute("aria-disabled", "true");
  else duplicateStoresToggle.removeAttribute("aria-disabled");
  duplicateStoresToggle.title = reason ?? duplicateStoresTitle;
}

// status: { tone: "warn" | "info", text } or null (ownerSearchStatus, resolveLinkedOwner).
// Only a warning marks the box invalid.
function renderCorpSearchStatus(status) {
  const corpSearch = $("corpSearch");
  const note = $("corpSearchStatus");
  if (corpSearch) {
    if (status?.tone === "warn") corpSearch.setAttribute("aria-invalid", "true");
    else corpSearch.removeAttribute("aria-invalid");
  }
  if (!note) return;
  note.textContent = status?.text ?? "";
  note.dataset.tone = status?.tone ?? "";
  note.hidden = !status;
}

function syncToggleGroup(selector, dataKey, activeValue) {
  for (const button of document.querySelectorAll(selector)) {
    const isActive = button.dataset[dataKey] === activeValue;
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", String(isActive));
  }
}

function syncRiskTierFilter() {
  syncToggleGroup("[data-risk-filter]", "riskFilter", $("maxRiskTier")?.value || defaultMaxRiskTier);
}

function syncLevel5MissionFilter() {
  syncToggleGroup("[data-level5-filter]", "level5Filter", $("level5Missions")?.value || "show");
}

function syncBasisFilter() {
  syncToggleGroup("[data-basis-filter]", "basisFilter", $("basis")?.value || "best");
}

function syncBpcFilter() {
  syncToggleGroup("[data-bpc-filter]", "bpcFilter", $("bpc")?.value || "none");
}

function syncQualityToggleButtons() {
  for (const button of document.querySelectorAll("[data-quality-toggle]")) {
    const input = $(button.dataset.qualityToggle);
    const isActive = Boolean(input?.checked);
    button.classList.toggle("active", isActive);
    button.setAttribute("aria-pressed", String(isActive));
  }
}

function syncNoMarketFees() {
  const input = $("noMarketFees");
  const pill = document.querySelector('[data-ribbon-toggle="noMarketFees"]');
  if (!pill) return;
  const isActive = Boolean(input?.checked);
  pill.classList.toggle("active", isActive);
  pill.setAttribute("aria-pressed", String(isActive));
}

function updateMfgRibbonSummary() {
  const summary = $("mfgRibbonSummary");
  if (!summary) return;
  const parts = [];
  if ($("noMarketFees")?.checked) parts.push("no market fees");
  const facility = $("facility")?.value || "npc";
  parts.push(facilityShortLabel[facility] ?? facilityShortLabel.npc);
  const costIndex = $("costIndex")?.value;
  if (costIndex) parts.push(`cost index ${costIndex}%`);
  summary.textContent = parts.join(" · ");
}

function readMfgRibbonCollapsed() {
  try {
    return localStorage.getItem(mfgRibbonCollapsedKey) === "1";
  } catch {
    return false;
  }
}

function writeMfgRibbonCollapsed(collapsed) {
  try {
    localStorage.setItem(mfgRibbonCollapsedKey, collapsed ? "1" : "0");
  } catch {
    /* private mode: collapse simply won't persist */
  }
}

function applyMfgRibbonCollapsed(collapsed) {
  $("mfgRibbon")?.classList.toggle("collapsed", collapsed);
  $("mfgRibbonToggle")?.setAttribute("aria-expanded", String(!collapsed));
}

// Apply the Manufacturer-mode chrome (html class, ribbon visibility, button state)
// from the current `mode` control value, WITHOUT re-bundling — on load the URL params
// already carry the individual control values (noMarketFees, facility, bpc, ...).
function syncMfgMode() {
  const on = $("mode")?.value === "manufacturer";
  document.documentElement.classList.toggle("mfg-mode", on);
  const ribbon = $("mfgRibbon");
  if (ribbon) ribbon.hidden = !on;
  $("toggleMfgMode")?.setAttribute("aria-pressed", String(on));
  applyMfgRibbonCollapsed(readMfgRibbonCollapsed());
  syncNoMarketFees();
  updateMfgRibbonSummary();
}

// The ribbon's economics are separate from the store, warning and blueprint filters.
let mfgModePrevState = null;

// Toggle the standalone mode. Entering bundles the serious-builder defaults
// (contract sale, manufacture rows, null-sec T2 facility); leaving restores the
// pre-bundle values, or global defaults when entered fresh from a permalink.
function setMfgMode(on) {
  const mode = $("mode");
  if (mode) mode.value = on ? "manufacturer" : "";
  if (on) {
    mfgModePrevState = {
      noMarketFees: $("noMarketFees").checked,
      facility: $("facility").value,
      costIndex: $("costIndex").value
    };
    $("noMarketFees").checked = true;
    $("facility").value = "null-t2";
  } else {
    const prev = mfgModePrevState;
    mfgModePrevState = null;
    $("noMarketFees").checked = prev ? prev.noMarketFees : false;
    $("facility").value = prev ? prev.facility : "npc";
    $("costIndex").value = prev ? prev.costIndex : controlDefaultValue($("costIndex"));
  }
  document.documentElement.classList.toggle("mfg-mode", on);
  const ribbon = $("mfgRibbon");
  if (ribbon) ribbon.hidden = !on;
  $("toggleMfgMode")?.setAttribute("aria-pressed", String(on));
  syncOfferFilterView();
  syncNoMarketFees();
  updateMfgRibbonSummary();
}

function buildParams() {
  if ($("corpSearch")?.value.trim()) resolveCorpSelection();
  const params = new URLSearchParams();
  for (const id of controls) {
    const input = $(id);
    if (!input) continue;
    if (input.type === "checkbox") {
      if (input.checked !== checkboxDefault(input)) params.set(id, String(input.checked));
      continue;
    }
    if (id === "lpPerHour") {
      // Send the rate the server will use, so the URL never carries a 0 or negative rate
      // the server would silently replace.
      const rate = effectiveLpPerHour(input.value);
      if (rate !== DEFAULT_LP_PER_HOUR) params.set(id, String(rate));
      continue;
    }
    // Keep the build selection explicit for older clients that only understand bpc.
    if (hasCustomValue(input) || (id === "bpc" && $("mode").value === "manufacturer")) params.set(id, input.value);
  }
  params.set("n", String(rowLimit));
  return params;
}

function updateUrl() {
  const params = buildParams();
  history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
  $("exportCsv").href = `/lp/api/offers/top.csv?${params.toString()}`;
  updateSortHeaders();
  syncAdvancedChanged();
}

async function copyPermalink() {
  updateUrl();
  const href = window.location.href;
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(href);
    return;
  }

  const field = document.createElement("textarea");
  field.value = href;
  field.setAttribute("readonly", "");
  field.style.position = "fixed";
  field.style.opacity = "0";
  document.body.append(field);
  field.select();
  try {
    document.execCommand("copy");
  } finally {
    field.remove();
  }
}

function updateSortHeaders() {
  const activeSort = $("sortBy").value || "iskPerLp";
  for (const header of document.querySelectorAll("th[data-sort]")) {
    const isActive = header.dataset.sort === activeSort;
    header.setAttribute("aria-sort", isActive ? "descending" : "none");
  }
}

function handleSortHeaderClick(header) {
  const nextSort = header.dataset.sort;
  if (!nextSort) return;
  $("sortBy").value = nextSort;
  loadRows().catch(renderLoadError);
}

function activateSortHeader(header) {
  if (header.dataset.sortHeaderBound === "true") return;
  header.dataset.sortHeaderBound = "true";
  header.querySelector(".sort-header")?.addEventListener("click", () => {
    handleSortHeaderClick(header);
  });
}

function setText(id, value) {
  const element = $(id);
  if (element) element.textContent = value;
}

// Both ISK/LP values of a row, as the tooltip of its ISK/LP cell: the Buy and Sell columns
// are hidden until the visitor asks for them in the Columns menu.
function iskPerLpTitle(row) {
  const part = (label, value) => `${label}: ${isNoValue(value) ? "no value" : `${iskPerLp(value)} ISK/LP`}`;
  return `${part("As a sell order", row.isk_per_lp_patient)}. ${part("Into buy orders", row.isk_per_lp_instant)}.`;
}

// The share of the daily volume behind a row's LP a day (sellable_lp_per_day), in words.
// sellable_volume_share is the share the row's way of selling can take. It comes from a measured
// sell-order share when the row has one, and is half otherwise.
function volumeShareText(row) {
  return isNoValue(row.sell_order_share) || isNoValue(row.sellable_volume_share)
    ? "assumed half of the 28-day daily volume"
    : `${Math.round(row.sellable_volume_share * 100)}% of the 28-day daily volume, measured from trade prices`;
}

// The tooltip of a row's LP/day cell, by its lpPerDayState: the share of the volume behind the
// figure and what a small seller's part of it comes to, or why the row has no figure.
function lpPerDayTitle(row) {
  const state = lpPerDayState(row);
  switch (state.kind) {
    case "noLp":
      return "No LP a day: this offer costs no LP.";
    case "noVolume":
      return "No LP a day: the output has no market volume in the last 28 days.";
    default:
      return `The market takes the output of about ${isk(state.lpPerDay)} LP a day (${volumeShareText(row)}). ${Math.round(SMALL_SELLER_SHARE * 100)}% of that is ${isk(state.smallShare)} LP a day.`;
  }
}

// The tooltip of a row's ISK/hr cell, by its iskPerHourState. A capped cell needs one: it shows
// what a day of sales pays, not ISK/LP times the LP/hour rate.
function iskPerHourTitle(row, state, lpPerHour) {
  switch (state) {
    case "contract":
      return "Sells via occasional public contracts; no sustainable hourly rate exists. ISK/LP is still a real one-off conversion rate.";
    case "noVolume":
      return "No hourly rate: the output has no market volume in the last 28 days.";
    case "capped": {
      const share = volumeShareText(row);
      return `Capped by sales. The market takes the output of about ${isk(row.sellable_lp_per_day)} LP a day (${share}), less than one hour at ${isk(lpPerHour)} LP/hour. This is what that day of sales pays.`;
    }
    default:
      return "";
  }
}

function cellText(text, title = text) {
  const span = document.createElement("span");
  span.className = "cell-text";
  span.textContent = text;
  span.title = title || text;
  return span;
}

function storeCount(row) {
  if (!row) return 1;
  const explicit = Number(row.store_count);
  if (Number.isFinite(explicit) && explicit > 0) return explicit;
  if (Array.isArray(row.store_options) && row.store_options.length > 0) return row.store_options.length;
  return 1;
}

function storeNames(row) {
  if (Array.isArray(row?.store_options) && row.store_options.length > 0) {
    return row.store_options.map((store) => store.corp_name).join(", ");
  }
  return row?.corp_name || "Unknown corporation";
}

function storeLabel(row) {
  const corpName = row?.corp_name || "Unknown corporation";
  const count = storeCount(row);
  return count > 1 ? `${corpName} +${count - 1}` : corpName;
}

function storeTitle(row) {
  const count = storeCount(row);
  return count > 1 ? `${count} stores: ${storeNames(row)}` : storeNames(row);
}

function renderRows(rows) {
  const tbody = $("rows");
  // A fresh response can replace the cached drawer halfway through typing.
  const editingPrice = document.activeElement?.matches(".build-price input") ? document.activeElement : null;
  tbody.textContent = "";
  const template = $("rowTemplate");

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="${visibleColumnCount(hiddenColumns)}" class="muted-state">No offers match the current filters.</td></tr>`;
    scheduleTableChrome();
    return;
  }

  const expandedKey = initiallyExpandedKey(rows, userExpandedRowKey);
  const columnSpan = visibleColumnCount(hiddenColumns);
  const lpPerHour = effectiveLpPerHour($("lpPerHour")?.value);
  rows.forEach((row) => {
    const fragment = template.content.cloneNode(true);
    const dataRow = fragment.querySelector(".data-row");
    const detailRow = fragment.querySelector(".detail-row");
    const cells = Object.fromEntries([...fragment.querySelectorAll("[data-cell]")].map((cell) => [cell.dataset.cell, cell]));

    cells.rank.textContent = row.rank;
    cells.corp.replaceChildren(cellText(storeLabel(row), storeTitle(row)));
    cells.offer.replaceChildren(cellText(row.offer_name));
    cells.lp.textContent = isk(row.lp_cost);
    cells.isk.textContent = isk(row.isk_cost);
    cells.iskPerLp.textContent = iskPerLp(offerIskPerLp(row, $("basis")?.value));
    cells.iskPerLp.title = iskPerLpTitle(row);
    cells.instant.textContent = iskPerLp(row.isk_per_lp_instant);
    cells.patient.textContent = iskPerLp(row.isk_per_lp_patient);
    const roiValue = offerRoi(row, $("basis")?.value);
    cells.roi.textContent = isNoValue(roiValue) ? "-" : pctFormat.format(roiValue);
    const hourState = iskPerHourState(row, lpPerHour);
    // No hourly rate exists for a contract-priced row or an output without market volume.
    cells.iskHour.textContent = hourState === "contract" || hourState === "noVolume" ? "—" : isk(row.isk_per_hour);
    cells.iskHour.title = iskPerHourTitle(row, hourState, lpPerHour);
    if (hourState === "capped") {
      cells.iskHour.classList.add("is-capped");
      // a phone card has no tooltip: its label says the figure is capped
      cells.iskHour.dataset.label = "ISK/hr (sales cap)";
    }
    cells.cargo.textContent = ratio(row.cargo_m3);
    cells.supply.textContent = formatDailyVolume(row.avg_daily_volume_28d);
    cells.lpDay.textContent = isk(row.sellable_lp_per_day);
    cells.lpDay.title = lpPerDayTitle(row);
    cells.flags.append(renderFlags(row.flags, cargoFlag(row), vanityFlag(row), riskFlag(row.access_risk_tier)));
    dataRow.title = "Click to expand offer details.";

    // The drawer (about 75 elements) is built the first time its row opens, not for every
    // row up front: a render builds one drawer instead of 100.
    const detailCell = detailRow.querySelector(".detail");
    detailRow.firstElementChild.colSpan = columnSpan;
    let detailBuilt = false;
    const ensureDetail = () => {
      if (detailBuilt) return;
      detailCell.append(detailBlock(row, buildPrices));
      detailBuilt = true;
    };
    const expanded = offerRowKey(row) === expandedKey;
    if (expanded) ensureDetail();
    detailRow.hidden = !expanded;
    dataRow.classList.toggle("expanded", expanded);
    dataRow.setAttribute("aria-selected", String(expanded));
    dataRow.addEventListener("click", () => {
      const isExpanding = detailRow.hidden;
      for (const openRow of tbody.querySelectorAll(".detail-row")) openRow.hidden = true;
      for (const openData of tbody.querySelectorAll(".data-row")) {
        openData.classList.remove("expanded");
        openData.setAttribute("aria-selected", "false");
      }
      userExpandedRowKey = isExpanding ? offerRowKey(row) : null;
      if (isExpanding) {
        ensureDetail();
        detailRow.hidden = false;
        dataRow.classList.add("expanded");
        dataRow.setAttribute("aria-selected", "true");
      }
    });
    tbody.append(fragment);
  });
  if (editingPrice) {
    const replacement = $(editingPrice.id);
    replacement?.focus({ preventScroll: true });
    replacement?.setSelectionRange(editingPrice.selectionStart, editingPrice.selectionEnd, editingPrice.selectionDirection);
  }
  scheduleTableChrome();
}

function renderLoadingRows() {
  const tbody = $("rows");
  const cells = tableColumnKeys.map((key, index) => `<td data-cell="${key}"><span class="skeleton-bar skeleton-bar-${index + 1}"></span></td>`);
  tbody.innerHTML = Array.from({ length: 8 }, () => `<tr class="skeleton-row">${cells.join("")}</tr>`).join("");
  scheduleTableChrome();
}

function setRowsLoading(loading, { cached = false } = {}) {
  const results = document.querySelector(".results");
  const tableWrap = $("tableWrap");
  const loadingState = $("resultsLoadingState");

  results?.classList.toggle("is-refreshing", loading);
  tableWrap?.setAttribute("aria-busy", String(loading));
  if (loadingState) {
    loadingState.hidden = !loading;
    loadingState.textContent = cached ? "Updating" : "Loading";
  }
}

function isCurrentRowsRequest(requestSeq) {
  return requestSeq === rowsRequestSeq;
}

function rowsFromBody(body) {
  const data = JSON.parse(body);
  return Array.isArray(data.rows) ? data.rows : [];
}

async function fetchRowsBody(queryString) {
  const response = await apiFetch(`/lp/api/offers/top?${queryString}`);
  if (!response.ok) throw responseError(response, "Offers");
  return response.text();
}

function showRows(rows) {
  renderRows(rows);
  setText("resultsSummary", resultsSummaryText(rows.length, rowLimit));
}

// Cached rows first, then the network rows; an identical network body is not rendered a
// second time (loadCachedThenNetwork). The session cache stores the response text as
// received, so no JSON.stringify of 100 rows on every load.
async function loadRows() {
  const requestSeq = ++rowsRequestSeq;
  const isCurrent = () => isCurrentRowsRequest(requestSeq);
  userExpandedRowKey = undefined;
  updateUrl();
  const queryString = buildParams().toString();
  try {
    await loadCachedThenNetwork({
      cache: rowCache,
      queryString,
      fetchBody: fetchRowsBody,
      parse: rowsFromBody,
      showCached: (cachedRows) => {
        setRowsLoading(true, { cached: Boolean(cachedRows) });
        if (cachedRows) {
          showRows(cachedRows);
        } else {
          renderLoadingRows();
          setText("resultsSummary", "Loading offers");
        }
      },
      showNetwork: showRows,
      isCurrent,
      warn: (message, error) => console.warn(`LP ${message}`, error)
    });
  } finally {
    if (isCurrent()) setRowsLoading(false);
  }
}

function renderLoadError(error) {
  const tbody = $("rows");
  tbody.textContent = "";
  const row = document.createElement("tr");
  const messageCell = document.createElement("td");
  messageCell.colSpan = visibleColumnCount(hiddenColumns);
  messageCell.className = "error";
  messageCell.textContent = apiErrorMessage(error);
  row.append(messageCell);
  tbody.append(row);
  setText("resultsSummary", "Offers could not be loaded.");
  scheduleTableChrome();
}

readParams();
setInitialFilterPanel();
setInitialAdvancedFilters();
applyHiddenColumns(readHiddenColumns());
initializeFloatingScrollbar();
initializeFloatingTableHeader();

const debouncedLoad = debounce(() => {
  loadRows().catch(renderLoadError);
});

for (const id of controls) {
  const input = $(id);
  if (!input) continue;
  input.addEventListener("input", debouncedLoad);
  input.addEventListener("change", debouncedLoad);
}

for (const event of ["input", "change"]) {
  $("search").addEventListener(event, () => syncOfferFilterView());
}

$("lpPerHour")?.addEventListener("change", normalizeLpPerHourInput);

$("corpSearch")?.addEventListener("input", () => {
  resolveCorpSelection();
  debouncedLoad();
});

$("corpSearch")?.addEventListener("change", () => {
  resolveCorpSelection();
  loadRows().catch(renderLoadError);
});

for (const header of document.querySelectorAll("th[data-sort]")) {
  activateSortHeader(header);
}

$("copyPermalink").addEventListener("click", () => {
  copyPermalink().catch(() => {});
});

$("toggleFilters")?.addEventListener("click", () => {
  setFilterPanelCollapsed(!$("filtersPanel")?.hidden, { persist: true });
});

$("resetFilters")?.addEventListener("click", resetFilters);

for (const box of document.querySelectorAll("[data-column-toggle]")) {
  box.addEventListener("change", () => {
    const hidden = optionalColumnKeys.filter((key) => !document.querySelector(`[data-column-toggle="${key}"]`)?.checked);
    applyHiddenColumns(hidden, { persist: true });
  });
}

$("showAllColumns")?.addEventListener("click", () => {
  applyHiddenColumns([], { persist: true });
});

$("resetColumns")?.addEventListener("click", () => {
  applyHiddenColumns([...defaultHiddenColumns], { persist: true });
});

// The Columns menu closes on a click outside it and on Escape, like a menu.
document.addEventListener("click", (event) => {
  const menu = $("columnMenu");
  if (menu?.open && !menu.contains(event.target)) menu.open = false;
});

document.addEventListener("keydown", (event) => {
  const menu = $("columnMenu");
  if (event.key !== "Escape" || !menu?.open) return;
  menu.open = false;
  menu.querySelector("summary")?.focus();
});

$("toggleMfgMode")?.addEventListener("click", () => {
  setMfgMode($("mode")?.value !== "manufacturer");
  loadRows().catch(renderLoadError);
});

document.querySelector('[data-ribbon-toggle="noMarketFees"]')?.addEventListener("click", () => {
  const input = $("noMarketFees");
  if (!input) return;
  input.checked = !input.checked;
  syncNoMarketFees();
  updateMfgRibbonSummary();
  debouncedLoad();
});

$("mfgRibbonToggle")?.addEventListener("click", () => {
  const collapsed = !readMfgRibbonCollapsed();
  writeMfgRibbonCollapsed(collapsed);
  applyMfgRibbonCollapsed(collapsed);
});

// facility/costIndex live-reload through the generic controls loop; they also need
// to refresh the collapsed-ribbon summary text.
for (const id of ["facility", "costIndex"]) {
  $(id)?.addEventListener("input", updateMfgRibbonSummary);
  $(id)?.addEventListener("change", updateMfgRibbonSummary);
}

for (const button of document.querySelectorAll("[data-risk-filter]")) {
  button.addEventListener("click", () => {
    $("maxRiskTier").value = button.dataset.riskFilter || defaultMaxRiskTier;
    syncRiskTierFilter();
    loadRows().catch(renderLoadError);
  });
}

for (const button of document.querySelectorAll("[data-level5-filter]")) {
  button.addEventListener("click", () => {
    $("level5Missions").value = button.dataset.level5Filter || "show";
    syncLevel5MissionFilter();
    debouncedLoad();
  });
}

for (const button of document.querySelectorAll("[data-basis-filter]")) {
  button.addEventListener("click", () => {
    $("basis").value = button.dataset.basisFilter || "best";
    syncBasisFilter();
    debouncedLoad();
  });
}

for (const button of document.querySelectorAll("[data-bpc-filter]")) {
  button.addEventListener("click", () => {
    $("bpc").value = button.dataset.bpcFilter || "none";
    syncBpcFilter();
    debouncedLoad();
  });
}

for (const button of document.querySelectorAll("[data-quality-toggle]")) {
  button.addEventListener("click", () => {
    if (button.getAttribute("aria-disabled") === "true") return;
    const input = $(button.dataset.qualityToggle);
    if (!input) return;
    input.checked = !input.checked;
    syncQualityToggleButtons();
    debouncedLoad();
  });
}

function scheduleNonCriticalStartup() {
  runWhenIdle(() => {
    void Promise.allSettled([loadCorpOptions(), startHealthRefresh({ ownerView })]).then((results) => {
      // Both tasks handle their own network failures; a rejection here is a bug in this page.
      for (const result of results) {
        if (result.status === "rejected") console.error("LP startup task failed", result.reason);
      }
    });
  });
}

function loadInitialData() {
  void loadRows().catch(renderLoadError).finally(() => {
    scheduleNonCriticalStartup();
  });
}

loadInitialData();
