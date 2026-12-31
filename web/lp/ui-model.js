// Item search and Manufacturer mode may be entered in either order. Remember the
// filters underneath each one so clearing the search or leaving the mode restores
// the previous choices. A new search always starts with the broad defaults.
export function createOfferFilterViews() {
  let active;
  const saved = new Map();
  return (search, manufacturer, previous) => {
    // Same token characters as offer-search.ts. Spaces and punctuation alone never open a search.
    const searching = /[\p{L}\p{N}\p{Co}]/u.test(search.normalize("NFD"));
    const key = manufacturer ? (searching ? "buildSearch" : "build") : searching ? "search" : "board";
    if (!previous) saved.clear();
    else if (active === key) return null;
    else if (active) saved.set(active, previous);
    if (!searching) {
      saved.delete("search");
      saved.delete("buildSearch");
    }
    if (!manufacturer) {
      saved.delete("build");
      saved.delete("buildSearch");
    }
    active = key;
    const defaults = {
      bpc: manufacturer ? "manufacture" : searching ? "all" : "none",
      hideSuspicious: !searching,
      standardLpOnly: false,
      hideNoSecurity: false
    };
    return { defaults, values: saved.get(key) ?? defaults };
  };
}

const wholeNumberFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 });

// Shared "missing value" guard for the numeric formatters (isk/ratio/compact + below).
export function isNoValue(value) {
  return value === null || value === undefined || Number.isNaN(value);
}

// Shared K/M/B/T magnitude formatter. `format` renders each scaled number; `suffix`
// is appended after the magnitude letter (e.g. "" for compact ISK, "/d" for volume).
export function compactMagnitude(value, format, suffix = "") {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000_000) return `${format(value / 1_000_000_000_000)}T${suffix}`;
  if (abs >= 1_000_000_000) return `${format(value / 1_000_000_000)}B${suffix}`;
  if (abs >= 1_000_000) return `${format(value / 1_000_000)}M${suffix}`;
  if (abs >= 1_000) return `${format(value / 1_000)}K${suffix}`;
  return `${format(value)}${suffix}`;
}

export function formatDailyVolume(value) {
  if (isNoValue(value)) return "-";
  return compactMagnitude(value, (n) => wholeNumberFormat.format(n), "/d");
}

export function offerIskPerLp(row, basisValue = "best") {
  if (!row) return null;
  const basis = normalizeBasis(basisValue);
  if (basis === "instantSell") return finiteNumber(row.isk_per_lp_instant);
  if (basis === "patientSell") return finiteNumber(row.isk_per_lp_patient);
  if (typeof row.isk_per_lp === "number" && Number.isFinite(row.isk_per_lp)) return row.isk_per_lp;
  const values = [row.isk_per_lp_instant, row.isk_per_lp_patient].filter(
    (value) => typeof value === "number" && Number.isFinite(value)
  );
  return values.length ? Math.max(...values) : null;
}

// ROI follows the valuation basis like isk/LP does. On "best" it is the higher of the
// buy-order and sell-order ROI, the value the server ranks sortBy=roi by (sortValue /
// roiSortExpr in server/src/calc/offer-sort.ts), just as best ISK/LP is the higher of the
// two ratios. Both ROI and ISK/LP divide the same net profit by one shared denominator, so
// when the offer costs LP this is the route that wins ISK/LP; an offer that costs no LP
// has no ISK/LP at all, and its ROI is still the higher one.
export function offerRoi(row, basisValue = "best") {
  if (!row) return null;
  const basis = normalizeBasis(basisValue);
  if (basis === "instantSell") return finiteNumber(row.roi_instant);
  if (basis === "patientSell") return finiteNumber(row.roi_patient);
  const values = [finiteNumber(row.roi_instant), finiteNumber(row.roi_patient)].filter((value) => value !== null);
  return values.length ? Math.max(...values) : null;
}

// The part of a market's daily LP the LP/day tooltip quotes beside the full figure: what a
// seller who makes one sale in twenty converts. A rule of thumb, not a measurement.
export const SMALL_SELLER_SHARE = 0.05;

// What the LP/day cell of a row shows. The server computes the figure (sellableLpPerDay in
// server/src/calc/offer-types.ts, sent as sellable_lp_per_day); this names its three cases.
//   "value":    the row's side of the market takes the output of `lpPerDay` LP a day, and
//               `smallShare` is SMALL_SELLER_SHARE of it.
//   "noLp":     the offer costs no LP, so no amount of LP buys its output.
//   "noVolume": the primary output has no 28-day market volume.
export function lpPerDayState(row) {
  const lpPerDay = finiteNumber(row?.sellable_lp_per_day);
  if (lpPerDay !== null) return { kind: "value", lpPerDay, smallShare: lpPerDay * SMALL_SELLER_SHARE };
  return { kind: row?.lp_cost > 0 ? "noVolume" : "noLp", lpPerDay: null, smallShare: null };
}

// Must equal DEFAULT_LP_PER_HOUR in server/src/calc/offer-types.ts and the lpPerHour
// input's value in index.html.
export const DEFAULT_LP_PER_HOUR = 30000;

// The one LP/hour rule, shared with the server's parseOfferQuery (num + positiveRate in
// server/src/api/query.ts): a value that does not parse to a finite number above zero
// (blank, 0, negative, text) means the 30000 default.
export function effectiveLpPerHour(value) {
  const parsed = Number.parseFloat(String(value ?? ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LP_PER_HOUR;
}

// Why a row's ISK/hr cell reads as it does at `lpPerHour`, the rate the rows were asked for:
//   "contract"  sells through public contracts: no hourly rate.
//   "noVolume"  the primary output has no 28-day market volume: no hourly rate.
//   "none"      no ISK/LP to scale.
//   "capped"    one hour of LP is more than the row's market takes in a day
//               (sellable_lp_per_day), so the figure is what that day of sales pays.
//   "full"      ISK/LP times the rate.
// The server computes the figure (iskPerHour in server/src/calc/offer-types.ts); this names the
// case for the cell's text, tooltip and colour. A row from before the server sent
// sellable_lp_per_day has none and is not called capped.
export function iskPerHourState(row, lpPerHour) {
  if (row?.contract_priced) return "contract";
  if (isNoValue(row?.isk_per_hour)) return isNoValue(row?.isk_per_lp) ? "none" : "noVolume";
  return !isNoValue(row.sellable_lp_per_day) && row.sellable_lp_per_day < lpPerHour ? "capped" : "full";
}

const accessTierLabels = {
  HIGHSEC: "Highsec",
  LOWSEC: "Lowsec",
  NULLSEC: "Nullsec",
  WORMHOLE: "Nullsec"
};

// Practical LP-store access tier (least-risk known station), as the Space filter and the
// risk chips use it. Wormhole access counts as nullsec, as in riskFlag.
export function accessTierLabel(tier) {
  return accessTierLabels[tier] ?? "Unknown";
}

function normalizeBasis(value) {
  return value === "instantSell" || value === "patientSell" || value === "best" ? value : "best";
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function cargoFlag(row) {
  const cargoM3 = Number(row?.cargo_m3);
  if (!Number.isFinite(cargoM3) || cargoM3 <= 100) return null;
  if (cargoM3 > 500) {
    return {
      code: "VERY_HEAVY",
      severity: "strong",
      message: "Very heavy cargo above 500 m3"
    };
  }
  return {
    code: "HEAVY",
    severity: "warn",
    message: "Heavy cargo above 100 m3"
  };
}

export function summarizeDetailDrawer(row) {
  if (!row) return null;
  if (row.detail_summary) return row.detail_summary;
  const salesTargets = Array.isArray(row.sales_targets) ? row.sales_targets : [];
  const inputLines = Array.isArray(row.input_lines) ? row.input_lines : [];
  const buildLines = Array.isArray(row.build_lines) ? row.build_lines : [];
  const sourceOrders = [];

  for (const target of salesTargets) {
    // A sell-order listing consumes no order: it is valued at the cheapest ask, read from one level.
    // Same line as sourceOrderLines in server/src/calc/offer-calc.ts: quantity x the ask.
    const ask = target.walk?.ask;
    if (ask) {
      sourceOrders.push({
        label: target.name || "Unknown item",
        quantity: target.quantity ?? null,
        totalValue: target.walk.total_value ?? null,
        price: ask.price ?? null,
        locationId: ask.location_id ?? null,
        listing: true
      });
      continue;
    }
    for (const order of target.walk?.orders || []) {
      sourceOrders.push({
        label: target.name || "Unknown item",
        quantity: order.consumed_qty ?? order.qty ?? null,
        price: order.price ?? null,
        locationId: order.location_id ?? null
      });
    }
  }

  return {
    store: {
      corpName: row.corp_name ?? "Unknown corporation",
      station: row.corp_station ?? "Unknown station",
      system: row.corp_system ?? "unknown system",
      security: row.corp_security ?? null,
      runs: row.runs ?? null,
      capitalRequired: row.capital_required ?? null,
      buildCost: row.build_cost ?? null,
      jobCost: row.job_cost ?? null,
      storeCount: row.store_count ?? row.store_options?.length ?? 1
    },
    products: cappedItems(salesTargets, 2, normalizeListingLine),
    requiredItems: cappedItems(inputLines, inputLines.length, normalizeCostLine),
    buildMaterials: cappedItems(buildLines, buildLines.length, normalizeCostLine),
    sourceOrders: cappedItems(sourceOrders, 4)
  };
}

// Accept pasted ISK amounts and decimal-comma keyboards. Check the entire
// number before removing thousands separators so a typo cannot multiply a price.
function unitPriceFromText(text) {
  const raw = text.trim().replace(/[\u00a0\u202f]/g, " ");
  if (/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,3}(?: \d{3})+)(?:\.\d{1,2})?$/.test(raw)) {
    return Number(raw.replace(/[, ]/g, ""));
  }
  if (/^(?:\d+|\d{1,3}(?:\.\d{3})+|\d{1,3}(?: \d{3})+),\d{1,2}$/.test(raw)) {
    return Number(raw.replace(/[. ]/g, "").replace(",", "."));
  }
  return null;
}

// A player's price is per finished unit. The product quantity and capital already
// cover all runs. Only the Sell column of the open drawer uses these figures.
export function manualBuildSale(row, summary, text) {
  const quantity = summary.products.items[0]?.quantity;
  const rate = summary.buildSaleFeeRate;
  if (summary.products.total !== 1 || !Number.isSafeInteger(quantity) || quantity <= 0) return null;
  if (!Number.isFinite(rate) || rate < 0 || rate >= 1) return null;
  const unitPrice = unitPriceFromText(text);
  if (!(unitPrice > 0 && unitPrice <= Number.MAX_SAFE_INTEGER)) return null;

  const value = quantity * unitPrice;
  const fees = value * rate;
  const net = isNoValue(row.capital_required) ? null : value - fees - row.capital_required;
  return {
    product_value_patient: value,
    sale_fees_patient: fees,
    // The player's expected sale has no queue at the market ask to discount.
    patient_adjustment: 0,
    net_profit_patient: net,
    isk_per_lp_patient: net !== null && row.lp_cost > 0 ? net / row.lp_cost : null,
    roi_patient: net !== null && row.capital_required > 0 ? net / row.capital_required : null
  };
}

// The sum behind a row's two ISK/LP figures, one column for each way to sell: at once into buy
// orders (the table's Buy column) and as a sell order or contract (its Sell column). The costs
// are the same in both. A cell is { value, unknown }:
// - a number: the amount, costs negative;
// - value null, unknown false: a figure that does not exist (no buy orders to sell into, no
//   ask to list at, an offer that costs no LP);
// - unknown true: a cost with no sell orders to price it, and every figure built on it.
// The lines of a column add up to its net profit (the amounts are sale_fees_instant,
// sale_fees_patient and patient_adjustment of OfferCalc, server/src/calc/offer-types.ts).
// Null for a row without those amounts: a body from before the server sent them, or a row the
// server rebuilt without its stored summary (sale_fees_instant null).
export function profitLedger(row, summary = summarizeDetailDrawer(row)) {
  if (!row || typeof row.sale_fees_instant !== "number") return null;
  const amount = (value) => ({ value: isNoValue(value) ? null : value, unknown: false });
  const cost = (value) => amount(isNoValue(value) || value === 0 ? value : -value);
  const none = { value: null, unknown: false };
  const unknown = { value: null, unknown: true };
  const costUnknown = row.input_cost === null || row.build_cost === null;
  // Every output is priced from contracts: there are no buy orders to sell into.
  const noInstant = row.net_profit_instant === null && !costUnknown;
  const both = (cell) => ({ instant: cell, patient: cell });
  const lines = [
    { key: "sale", label: "Sale value", instant: noInstant ? none : amount(row.product_value_instant), patient: amount(row.product_value_patient) },
    { key: "fees", label: "Market fees", instant: noInstant ? none : cost(row.sale_fees_instant), patient: cost(row.sale_fees_patient) }
  ];
  if (row.patient_adjustment) lines.push({ key: "wait", label: "Relists and wait", instant: amount(0), patient: cost(row.patient_adjustment) });
  lines.push({ key: "store", label: "LP store ISK", ...both(cost(row.isk_cost)) });
  if (summary?.requiredItems?.total > 0 || row.input_cost || row.input_cost === null) lines.push({ key: "required", label: "Required items", ...both(row.input_cost === null ? unknown : cost(row.input_cost)) });
  if (summary?.buildMaterials?.total > 0 || row.build_cost || row.build_cost === null) lines.push({ key: "materials", label: "Materials", ...both(row.build_cost === null ? unknown : cost(row.build_cost)) });
  if (row.job_cost > 0) lines.push({ key: "job", label: "Job install", ...both(cost(row.job_cost)) });
  const result = (value) => (costUnknown ? unknown : amount(value));
  lines.push({ key: "net", label: "Net profit", instant: result(row.net_profit_instant), patient: result(row.net_profit_patient) });
  lines.push({ key: "ratio", label: "ISK per LP", instant: result(row.isk_per_lp_instant), patient: result(row.isk_per_lp_patient) });
  return { lpCost: isNoValue(row.lp_cost) ? null : row.lp_cost, lines };
}

// The lines of a drawer group as the in-game Multibuy window reads them from the clipboard:
// the item's name, a tab, the quantity, one item a line (the columns a spreadsheet copies).
// Null when the group is not whole (a capped list from an older body, a line with no name or
// no whole quantity): a shopping list with items missing would pass for a complete one.
export function multibuyText(group) {
  if (!group || !Array.isArray(group.items) || group.items.length === 0) return null;
  if (group.remaining > 0 || group.items.length !== group.total) return null;
  const lines = [];
  for (const item of group.items) {
    if (!item.name || !Number.isInteger(item.quantity) || item.quantity <= 0) return null;
    lines.push(`${item.name}\t${item.quantity}`);
  }
  return lines.join("\n");
}

// Resolve the corporation box text against the corporations and factions of /api/corps.
// The text applies a filter only when it names exactly one owner. The tiers are an exact
// name, else the start of a name, else the start of a word in a name ("Tribunal", "Mix").
// - Exact names come first: a corporation's, then a faction's (a corporation wins a tie).
// - Otherwise the corporations pick the tier, exactly as before factions existed: the first
//   tier that matches any corporation decides, and the factions that match by that same tier
//   are counted beside them. A faction that matches an earlier tier does not jump ahead of a
//   corporation: "eve" starts EverMore but only a word of Sisters of EVE, and is "several".
// - One exception keeps one-corporation factions from making a name ambiguous: when the tier
//   matches exactly one corporation and the faction whose only listed corporation it is
//   ("Mordu" starts Mordu's Legion and Mordu's Legion Command), the corporation wins.
// - Only text that matches no corporation by any tier is matched against the factions alone,
//   by the same tiers ("Gall", "Thukker T").
// A fragment from inside a word ("ke" in Thukker) does not resolve. Anything else is "none"
// or "several", and the caller must show that state instead of quietly dropping the filter.
// `factions` is null when /api/corps sent none (a body cached before factions existed): the
// box then matches corporations only.
export function matchOwnerSearch(corps, factions, value) {
  const corpList = Array.isArray(corps) ? corps : [];
  const factionList = Array.isArray(factions) ? factions : [];
  const text = String(value ?? "").trim();
  const needle = text.toLowerCase();
  const match = (state, corp, faction, corpMatches, factionMatches) => ({
    state,
    text,
    corp,
    faction,
    corpMatches,
    factionMatches,
    factionsSearched: Array.isArray(factions)
  });
  if (!needle) return match("empty", null, null, [], []);

  const exactCorp = corpList.find((corp) => corpName(corp).toLowerCase() === needle);
  if (exactCorp) return match("resolved", exactCorp, null, [exactCorp], []);
  const exactFaction = factionList.find((faction) => factionName(faction).toLowerCase() === needle);
  if (exactFaction) return match("resolved", null, exactFaction, [], [exactFaction]);

  const tiers = [startsTheName, startsAWord];
  const factionsMatching = (matchesName) => factionList.filter((faction) => matchesName(factionName(faction).toLowerCase(), needle));
  for (const matchesName of tiers) {
    const corpMatches = corpList.filter((corp) => matchesName(corpName(corp).toLowerCase(), needle));
    if (corpMatches.length === 0) continue;
    const factionMatches = factionsMatching(matchesName);
    const [corp] = corpMatches;
    const [faction] = factionMatches;
    if (corpMatches.length === 1 && (factionMatches.length === 0 || (factionMatches.length === 1 && isOnlyCorpOf(faction, corp)))) {
      return match("resolved", corp, null, corpMatches, factionMatches);
    }
    return match("several", null, null, corpMatches, factionMatches);
  }
  for (const matchesName of tiers) {
    const factionMatches = factionsMatching(matchesName);
    if (factionMatches.length === 0) continue;
    const state = factionMatches.length === 1 ? "resolved" : "several";
    return match(state, null, state === "resolved" ? factionMatches[0] : null, [], factionMatches);
  }
  return match("none", null, null, [], []);
}

function startsTheName(name, needle) {
  return name.startsWith(needle);
}

// True when `corp` is the only listed corporation of `faction` (/api/corps corp_ids).
function isOnlyCorpOf(faction, corp) {
  const ids = Array.isArray(faction?.corp_ids) ? faction.corp_ids : [];
  return ids.length === 1 && String(ids[0]) === String(corp?.corp_id);
}

// True when `needle` occurs in `name` at the start of a word (after a space, hyphen,
// apostrophe or other non-alphanumeric character).
function startsAWord(name, needle) {
  for (let index = name.indexOf(needle); index !== -1; index = name.indexOf(needle, index + 1)) {
    if (index === 0 || !/[\p{L}\p{N}]/u.test(name[index - 1])) return true;
  }
  return false;
}

export function resolveCorpOption(options, value) {
  return matchOwnerSearch(options, null, value).corp;
}

// The note under the box for a faction selection. Always shown: a faction selection relaxes
// the discovery filters like a corporation selection, so militia and special-store rows
// appear, and the rows span several corporations.
export function factionSelectionNote(faction) {
  const count = Number(faction?.corp_count);
  const name = factionName(faction);
  return count === 1 ? `Showing the 1 ${name} corporation.` : `Showing all ${count} ${name} corporations.`;
}

// The suggestion list under the box: corporations and factions in one list by name, a
// corporation before a faction of the same name. Entries are { corp } or { faction }.
export function ownerPickerEntries(corps, factions) {
  const entries = [
    ...(Array.isArray(corps) ? corps : []).map((corp) => ({ key: corpName(corp).toLowerCase(), rank: 0, corp })),
    ...(Array.isArray(factions) ? factions : []).map((faction) => ({ key: factionName(faction).toLowerCase(), rank: 1, faction }))
  ];
  entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.rank - b.rank));
  return entries.map(({ corp, faction }) => (corp ? { corp } : { faction }));
}

// The datalist text of a faction: its name, then that it is a faction and how many
// corporations it has. The option value stays the bare name, which resolves to the faction.
export function factionOptionLabel(faction) {
  const count = Number(faction?.corp_count);
  return `${factionName(faction)} (Faction, ${count} ${plural(count, "corporation")})`;
}

// The note shown under the corporation box, as { tone, text }, or null when there is
// nothing to say (an empty box, or the full name of one corporation). `listState` is
// "loaded", "loading" or "failed" (the /api/corps request).
// tone "warn": the text applies no filter, because it matched nothing or several owners,
// or the list is not there to match against. tone "info": the text names one corporation
// without being its full name ("Thuk"), so the note says which one the rows are showing,
// or it names a faction (factionSelectionNote).
export function ownerSearchStatus(match, listState = "loaded") {
  if (!match || match.state === "empty") return null;
  if (match.state === "resolved" && match.faction) return { tone: "info", text: factionSelectionNote(match.faction) };
  if (match.state === "resolved") {
    const name = corpName(match.corp);
    return name.toLowerCase() === match.text.toLowerCase() ? null : { tone: "info", text: `Showing only ${name}.` };
  }
  if (listState === "loading") return { tone: "warn", text: "Corporation list is still loading. Showing all corporations." };
  if (listState === "failed") return { tone: "warn", text: "Corporation list failed to load. Showing all corporations." };
  const quoted = `"${match.text}"`;
  if (match.state === "none") {
    const owners = match.factionsSearched ? "corporation or faction" : "corporation";
    return { tone: "warn", text: `No ${owners} matches ${quoted}. Showing all corporations.` };
  }
  const counts = [
    [match.corpMatches.length, "corporation"],
    [match.factionMatches.length, "faction"]
  ]
    .filter(([count]) => count > 0)
    .map(([count, word]) => `${count} ${plural(count, word)}`)
    .join(" and ");
  return { tone: "warn", text: `${quoted} matches ${counts}. Pick one from the list. Showing all corporations.` };
}

// The corporation filter carried by a link: the corp id is set and the box is empty.
// Returns the corp id to apply, the box text and the note. A listed id shows its name and
// no note. While the list is loading, or after it failed to load, the id stays applied and
// the note names it, so the empty "All corporations" box never sits above rows filtered by
// one corporation. Once the list has loaded, an id it does not contain is dropped (the
// server has no offers for such an id) and the note says so.
export function resolveLinkedCorp(options, corpId, listState = "loaded") {
  const id = String(corpId ?? "").trim();
  if (!id) return { corpId: "", text: "", status: null };
  const corp = (Array.isArray(options) ? options : []).find((option) => String(option?.corp_id) === id);
  if (corp) return { corpId: id, text: corpName(corp), status: null };
  if (listState === "loading") {
    return { corpId: id, text: "", status: { tone: "info", text: `Showing corporation ID ${id} from the link. Loading its name.` } };
  }
  if (listState === "failed") {
    return {
      corpId: id,
      text: "",
      status: { tone: "warn", text: `Corporation list failed to load. Showing corporation ID ${id} from the link.` }
    };
  }
  return {
    corpId: "",
    text: "",
    status: { tone: "warn", text: `Corporation ID ${id} from the link is not in the corporation list. Showing all corporations.` }
  };
}

// The faction filter carried by a link, the counterpart of resolveLinkedCorp: a listed id
// shows its name and the faction note; while the list is loading, after it failed, or when
// /api/corps sent no factions (`factions` null), the id stays applied and the note names it;
// once the factions have loaded, an id they do not contain is dropped with a note.
export function resolveLinkedFaction(factions, factionId, listState = "loaded") {
  const id = String(factionId ?? "").trim();
  if (!id) return { factionId: "", text: "", status: null };
  const faction = (Array.isArray(factions) ? factions : []).find((option) => String(option?.faction_id) === id);
  if (faction) return { factionId: id, text: factionName(faction), status: { tone: "info", text: factionSelectionNote(faction) } };
  if (listState === "loading") {
    return { factionId: id, text: "", status: { tone: "info", text: `Showing faction ID ${id} from the link. Loading its name.` } };
  }
  if (listState === "failed") {
    return {
      factionId: id,
      text: "",
      status: { tone: "warn", text: `Corporation list failed to load. Showing faction ID ${id} from the link.` }
    };
  }
  if (!Array.isArray(factions)) {
    return {
      factionId: id,
      text: "",
      status: { tone: "warn", text: `Faction names did not load. Showing faction ID ${id} from the link.` }
    };
  }
  return {
    factionId: "",
    text: "",
    status: { tone: "warn", text: `Faction ID ${id} from the link is not in the faction list. Showing all corporations.` }
  };
}

// The owner filter carried by a link: corp or faction, never both. A corp id wins, as on the
// server (api/query.ts canonicalOfferQuery), and drops the faction id.
export function resolveLinkedOwner(corps, factions, corpId, factionId, listState = "loaded") {
  if (String(corpId ?? "").trim()) return { ...resolveLinkedCorp(corps, corpId, listState), factionId: "" };
  return { corpId: "", ...resolveLinkedFaction(factions, factionId, listState) };
}

// "Show duplicate stores" changes the list only where the server groups stores (calc/offer-list.ts
// groupDuplicateStores): the list of all corporations and a faction list. A corporation list holds
// one store's rows and never groups, and the server leaves the parameter out of that list's cache
// key, so the page disables the toggle and shows this as its title. `corpId` is the corp id the
// rows are filtered by ("" for none). Returns null where the toggle can change the list.
export function duplicateStoresDisabledReason(corpId) {
  return String(corpId ?? "").trim()
    ? "One corporation is selected, so every row comes from its store and there are no duplicate stores to show."
    : null;
}

// The corporations and factions of a /api/corps body. `factions` is null when the body has
// none, which a response cached before factions existed lacks: the caller then matches
// corporations only and says so in the console. Anything else malformed throws, like a body
// without rows.
export function corpListFromResponse(data) {
  if (!Array.isArray(data?.rows)) throw new Error("Corporations response has no rows array");
  if (data.factions === undefined) return { corps: data.rows, factions: null };
  if (!Array.isArray(data.factions)) throw new Error("Corporations response factions is not an array");
  for (const faction of data.factions) {
    const ids = faction?.corp_ids;
    if (
      !Number.isInteger(faction?.faction_id) ||
      typeof faction.name !== "string" ||
      !faction.name ||
      !Array.isArray(ids) ||
      faction.corp_count !== ids.length
    ) {
      throw new Error(`Corporations response has a malformed faction entry: ${JSON.stringify(faction)}`);
    }
  }
  return { corps: data.rows, factions: data.factions };
}

function corpName(corp) {
  return corp?.name ?? corp?.corp_name ?? "";
}

function factionName(faction) {
  return faction?.name ?? "";
}

// The key a rendered row is remembered by while a load is in progress.
export function offerRowKey(row) {
  return String(row.offer_id);
}

// Which row is expanded when a list is rendered. `userKey` records what the user did since
// the current load started: undefined (no click), null (they closed the open row) or the
// offer key of the row they opened. Their row stays open if it is still listed. No row
// opens by itself: a drawer is shown only for a row the user selected.
export function initiallyExpandedKey(rows, userKey) {
  const list = Array.isArray(rows) ? rows : [];
  if (userKey === null || userKey === undefined) return null;
  return list.some((row) => offerRowKey(row) === userKey) ? userKey : null;
}

// The leaderboard's columns in table order: the data-cell of a body cell and the data-col of
// its header (index.html).
export const tableColumnKeys = ["rank", "offer", "corp", "lp", "isk", "iskPerLp", "instant", "patient", "roi", "iskHour", "cargo", "supply", "lpDay", "flags"];

// Rank, offer and corporation say which row it is and always show. The Columns menu offers
// the rest.
export const optionalColumnKeys = tableColumnKeys.slice(3);

// Hidden until the visitor ticks them in the Columns menu: the buy-order and sell-order
// ISK/LP (the ISK/LP column already shows the one the Valuation switch picks), ROI and cargo
// volume. Must equal the data-hidden-cols attribute of <html> in index.html, which hides
// them before this script runs.
export const defaultHiddenColumns = ["instant", "patient", "roi", "cargo"];

// The hidden columns a browser saved (a JSON array of column keys), in table order. Null
// for anything else, a list naming a column the menu does not offer included: the caller
// then uses the defaults.
export function parseHiddenColumns(stored) {
  if (typeof stored !== "string") return null;
  let parsed;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || !parsed.every((key) => optionalColumnKeys.includes(key))) return null;
  return optionalColumnKeys.filter((key) => parsed.includes(key));
}

// How many columns the table shows with these hidden: the colspan of a full-width cell.
export function visibleColumnCount(hiddenColumns) {
  return tableColumnKeys.length - hiddenColumns.length;
}

// The line over the table. `limit` is the most rows the page asks for: a full answer is
// the top of a longer list.
export function resultsSummaryText(count, limit) {
  if (!(count > 0)) return "No offers match the current filters.";
  const offers = count >= limit ? `Top ${limit} offers` : `${count} ${plural(count, "offer")}`;
  return `${offers}. Select a row to see its breakdown.`;
}

// The header health state from /api/health visitor_status, which counts data problems only (a
// failed backup or SDE check is left out on the server, api/health.ts operatorOnlyIssues). With
// the owner view on in this browser (owner-view.js) it reads `status`, which counts every issue.
// A body without a known value in the field read (an older server, a malformed answer) is
// unavailable, like a failed request, and never healthy.
export function classifyHealth(health, { ownerView = false } = {}) {
  const status = ownerView === true ? health?.status : health?.visitor_status;
  if (status === "ok") return { label: "Healthy", tone: "good" };
  if (status === "degraded") return { label: "Needs attention", tone: "bad" };
  return { label: "Unavailable", tone: "muted" };
}

// The class of the header status dot for a classifyHealth result: "ok", "bad", or "unknown"
// (no green dot) while the state is unavailable.
export function healthStatusLineClass(classified) {
  if (classified.tone === "good") return "ok";
  if (classified.tone === "bad") return "bad";
  return "unknown";
}

const cloudflarePurgeFreshnessMs = 2 * 60 * 60 * 1000;

export function classifyCloudflarePurge(purge, nowMs = Date.now()) {
  if (!purge) {
    return { label: "Edge purge -", tone: "muted", detail: "No Cloudflare edge purge recorded since the last deploy." };
  }
  if (purge.status === "error") {
    const code = purge.status_code ? ` HTTP ${purge.status_code}.` : "";
    const error = purge.error ? ` ${purge.error}` : "";
    return {
      label: "Edge purge failing",
      tone: "bad",
      detail: `Cloudflare edge purge failed; cached API responses may stay stale for up to 15 minutes.${code}${error}`
    };
  }
  if (purge.status === "skipped") {
    return {
      label: "Edge purge off",
      tone: "muted",
      detail: `Cloudflare edge purge skipped (${purge.reason ?? "not configured"}).`
    };
  }
  const atMs = Date.parse(purge.at ?? "");
  if (!Number.isFinite(atMs)) {
    return { label: "Edge purge -", tone: "muted", detail: "Cloudflare edge purge timestamp unavailable." };
  }
  if (nowMs - atMs > cloudflarePurgeFreshnessMs) {
    return {
      label: "Edge purge stale",
      tone: "warn",
      detail: "Last successful Cloudflare edge purge is older than two hours."
    };
  }
  return { label: "Edge purged", tone: "good", detail: "Cloudflare edge cache purged after the latest recompute." };
}

export function selectLatestFetcherStatus(fetchers, names) {
  const allowedNames = new Set(names);
  const matches = (Array.isArray(fetchers) ? fetchers : []).filter((fetcher) => allowedNames.has(fetcher?.name));
  let latest = null;
  let latestMs = -Infinity;

  for (const fetcher of matches) {
    const lastSuccessMs = Date.parse(fetcher?.last_success ?? "");
    if (Number.isFinite(lastSuccessMs) && lastSuccessMs > latestMs) {
      latest = fetcher;
      latestMs = lastSuccessMs;
    }
  }

  return latest ?? matches[0] ?? null;
}

export function classifyFetcherFreshness(fetcher, maxAgeMs, nowMs = Date.now()) {
  if (!fetcher) return { tone: "bad", issue: "missing_status" };
  if (fetcher.last_error_at) return { tone: "bad", issue: "last_run_failed" };
  if (!fetcher.last_success) return { tone: "bad", issue: "missing_success" };

  const lastSuccessMs = Date.parse(fetcher.last_success);
  if (!Number.isFinite(lastSuccessMs)) return { tone: "bad", issue: "invalid_success" };
  if (nowMs - lastSuccessMs > maxAgeMs) return { tone: "bad", issue: "stale" };

  return { tone: "good", issue: null };
}

// What the health-chip timer does on each tick: nothing while the tab is hidden, a new
// /api/health request once `intervalMs` has passed since the last attempt (unless one is
// still in flight), and otherwise a re-render of the last payload so ages and tones
// follow the clock, also while a slow request is outstanding.
export function healthRefreshAction({ hidden, inFlight, nowMs, lastAttemptMs, intervalMs }) {
  if (hidden) return "skip";
  if (inFlight) return "rerender";
  if (!Number.isFinite(lastAttemptMs) || nowMs - lastAttemptMs >= intervalMs) return "fetch";
  return "rerender";
}

function cappedItems(items, limit, normalize = normalizeLine) {
  const mapped = items.map((item) => normalize(item));
  // An unpriced line makes the total unknown; the drawer says "unknown" only then and
  // keeps "-" for a total that is merely absent (no lines, or no values).
  const unpriced = mapped.some((item) => item.unpriced);
  return {
    items: mapped.slice(0, limit),
    remaining: Math.max(0, mapped.length - limit),
    total: mapped.length,
    names: mapped.map((item) => item.name).join(", "),
    totalCost: unpriced ? null : sumBy(mapped, (item) => item.totalValue),
    ...(unpriced ? { unpriced: true } : {})
  };
}

function normalizeLine(line) {
  return {
    name: line.name ?? line.type_name ?? line.label ?? "Unknown item",
    quantity: line.quantity ?? null,
    totalValue: line.walk?.total_value ?? line.totalValue ?? null,
    avgPrice: line.walk?.avg_price ?? line.avgPrice ?? line.price ?? null,
    locationId: line.locationId ?? null,
    insufficientDepth: Boolean(line.walk?.insufficient_depth),
    ...(line.listing ? { listing: true } : {})
  };
}

// A sell-order listing whose output has no ask at all has no value (mirrors listingSummaryLine in
// server/src/calc/offer-calc.ts). A walk without an `ask` field is an older row: left as it was.
function normalizeListingLine(line) {
  const normalized = normalizeLine(line);
  if (!(line.walk && "ask" in line.walk && line.walk.ask === null)) return normalized;
  return { ...normalized, totalValue: null, avgPrice: null, unpriced: true };
}

// Required inputs and build materials: a leg whose walk filled nothing had no sell orders,
// so its cost is unknown (mirrors costSummaryLine in server/src/calc/offer-calc.ts).
function normalizeCostLine(line) {
  const normalized = normalizeLine(line);
  if (!(line.quantity > 0 && line.walk?.filled_qty === 0)) return normalized;
  return { ...normalized, totalValue: null, avgPrice: null, insufficientDepth: false, unpriced: true };
}

function sumBy(rows, getValue) {
  let total = 0;
  let hasValue = false;
  for (const row of rows) {
    const value = getValue(row);
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    hasValue = true;
    total += value;
  }
  return hasValue ? total : null;
}

function plural(count, word) {
  return count === 1 ? word : `${word}s`;
}
