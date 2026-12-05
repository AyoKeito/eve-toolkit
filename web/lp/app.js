import {
  cargoFlag,
  corpListFromResponse,
  DEFAULT_LP_PER_HOUR,
  deriveOfferMetrics,
  duplicateStoresDisabledReason,
  effectiveLpPerHour,
  factionOptionLabel,
  formatDailyVolume,
  initiallyExpandedKey,
  isNoValue,
  matchOwnerSearch,
  offerIskPerLp,
  offerRoi,
  offerRowKey,
  ownerPickerEntries,
  ownerSearchStatus,
  resolveLinkedOwner
} from "./ui-model.js";
import { apiErrorMessage, apiFetch, initializeDiagnostics, responseError } from "./diagnostics.js";
import { debounce } from "/shared/utils.js";
import { compact, isk, pctFormat, ratio } from "./format.js";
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
  "includeFW",
  "includeSpecial",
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
const rowsCachePrefix = "eve-lp-offers:v5:";
// Measured n=100 bodies are 0.36M (default) to 0.81M (sortBy=isk) UTF-16 units, so this
// keeps the last 2 to 5 filter states in well under half of Chrome's 5.24M-unit quota.
const rowsCacheMaxEntries = 6;
const rowsCacheMaxSize = 2_000_000;
const filtersCollapsedKey = "filtersCollapsed";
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

function controlDefaultValue(input) {
  return input.dataset.defaultValue ?? input.defaultValue ?? "";
}

function readParams() {
  const params = new URLSearchParams(window.location.search);
  for (const id of controls) {
    const input = $(id);
    if (!input) continue;
    if (input.type === "checkbox") {
      input.checked = params.has(id) ? params.get(id) === "true" : input.defaultChecked;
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
  syncBpcFilter();
  syncQualityToggleButtons();
  syncMfgMode();
  syncCorpSearchFromId();
}

// Show the LP/hour the table and the metric strip actually use: a committed value of 0,
// a negative number or a blank box becomes the 30000 default (effectiveLpPerHour, the
// same rule the server applies). Runs on load and on "change", not while typing.
function normalizeLpPerHourInput() {
  const input = $("lpPerHour");
  if (!input) return;
  const effective = String(effectiveLpPerHour(input.value));
  if (input.value !== effective) input.value = effective;
}

function resetFilters() {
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
  $("bpc").value = "none";
  $("corpSearch").value = "";
  resolveCorpSelection();
  $("sortBy").value = "iskPerLp";
  syncRiskTierFilter();
  syncLevel5MissionFilter();
  syncBasisFilter();
  syncBpcFilter();
  syncQualityToggleButtons();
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
  syncDuplicateStoresToggle();
  return corpInput.value !== previousCorpId || factionInput.value !== previousFactionId;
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

// Controls the standalone mode bundles; snapshotted on entry so exit restores
// whatever the user had set (e.g. a manual bpc=sell) instead of hard-resetting.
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
      bpc: $("bpc").value,
      facility: $("facility").value,
      costIndex: $("costIndex").value
    };
    $("noMarketFees").checked = true;
    $("bpc").value = "manufacture";
    $("facility").value = "null-t2";
  } else {
    const prev = mfgModePrevState;
    mfgModePrevState = null;
    $("noMarketFees").checked = prev ? prev.noMarketFees : false;
    $("bpc").value = prev ? prev.bpc : "none";
    $("facility").value = prev ? prev.facility : "npc";
    $("costIndex").value = prev ? prev.costIndex : controlDefaultValue($("costIndex"));
  }
  document.documentElement.classList.toggle("mfg-mode", on);
  const ribbon = $("mfgRibbon");
  if (ribbon) ribbon.hidden = !on;
  $("toggleMfgMode")?.setAttribute("aria-pressed", String(on));
  syncBpcFilter();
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
      if (input.checked !== input.defaultChecked) params.set(id, String(input.checked));
      continue;
    }
    if (id === "lpPerHour") {
      // Send the rate the server will use, so the URL never carries a 0 or negative rate
      // the server would silently replace.
      const rate = effectiveLpPerHour(input.value);
      if (rate !== DEFAULT_LP_PER_HOUR) params.set(id, String(rate));
      continue;
    }
    if (input.value !== "" && input.value !== controlDefaultValue(input)) params.set(id, input.value);
  }
  params.set("n", "100");
  return params;
}

function updateUrl() {
  const params = buildParams();
  history.replaceState(null, "", `${window.location.pathname}?${params.toString()}`);
  $("exportCsv").href = `/lp/api/offers/top.csv?${params.toString()}`;
  updateSortHeaders();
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

function renderMetricStrip(rows) {
  const metrics = deriveOfferMetrics(rows, $("lpPerHour")?.value, $("basis")?.value);

  setText("metricBestInstant", ratio(metrics.bestInstant?.isk_per_lp_instant));
  setText("metricBestInstantMeta", metrics.bestInstant?.corp_name || "no matching rows");
  setText("metricBestPatient", ratio(metrics.bestPatient?.isk_per_lp_patient));
  setText("metricBestPatientMeta", metrics.bestPatient?.corp_name || "no matching rows");
  setText("metricMedianIskPerLp", ratio(metrics.medianIskPerLp));
  setText("metricLpVolume", compact(metrics.totalLpVolume));
  setText("metricIskVolume", compact(metrics.totalIskVolume));
  setText("metricBestIskHour", `${compact(metrics.bestIskPerHour)} ISK/hr`);
  setText("metricPriceHealth", metrics.priceHealth.label);
  setText("metricPriceHealthNote", metrics.priceHealth.note);
  const healthCard = $("metricPriceHealth")?.closest(".metric-card");
  if (healthCard) healthCard.dataset.tone = metrics.priceHealth.tone;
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
  tbody.textContent = "";
  const template = $("rowTemplate");

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="13" class="muted-state">No offers match the current filters.</td></tr>`;
    scheduleTableChrome();
    return;
  }

  const expandedKey = initiallyExpandedKey(rows, userExpandedRowKey);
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
    cells.iskPerLp.textContent = ratio(offerIskPerLp(row, $("basis")?.value));
    cells.instant.textContent = ratio(row.isk_per_lp_instant);
    cells.patient.textContent = ratio(row.isk_per_lp_patient);
    const roiValue = offerRoi(row, $("basis")?.value);
    cells.roi.textContent = isNoValue(roiValue) ? "-" : pctFormat.format(roiValue);
    if (row.contract_priced) {
      // No hourly rate exists: contract demand, not LP/hour, caps these rows.
      cells.iskHour.textContent = "—";
      cells.iskHour.title = "Sells via occasional public contracts — no sustainable hourly rate exists. ISK/LP is still a real one-off conversion rate.";
    } else {
      cells.iskHour.textContent = isk(row.isk_per_hour);
    }
    cells.cargo.textContent = ratio(row.cargo_m3);
    cells.supply.textContent = formatDailyVolume(row.avg_daily_volume_28d);
    cells.flags.append(renderFlags(row.flags, cargoFlag(row), vanityFlag(row), riskFlag(row.access_risk_tier)));
    dataRow.title = "Click to expand offer details.";

    // The drawer (about 75 elements) is built the first time its row opens, not for every
    // row up front: a render builds one drawer instead of 100.
    const detailCell = detailRow.querySelector(".detail");
    let detailBuilt = false;
    const ensureDetail = () => {
      if (detailBuilt) return;
      detailCell.append(detailBlock(row));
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
  scheduleTableChrome();
}

function renderLoadingRows() {
  const tbody = $("rows");
  const cells = Array.from({ length: 13 }, (_, index) => `<td><span class="skeleton-bar skeleton-bar-${index + 1}"></span></td>`);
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
  renderMetricStrip(rows);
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
        if (cachedRows) showRows(cachedRows);
        else renderLoadingRows();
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
  messageCell.colSpan = 13;
  messageCell.className = "error";
  messageCell.textContent = apiErrorMessage(error);
  row.append(messageCell);
  tbody.append(row);
  scheduleTableChrome();
}

readParams();
setInitialFilterPanel();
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
