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

export function deriveOfferMetrics(rows, lpPerHourValue, basisValue = "best") {
  const list = Array.isArray(rows) ? rows : [];
  const basis = normalizeBasis(basisValue);
  const bestInstant = maxByNumber(list, "isk_per_lp_instant");
  const bestPatient = maxByNumber(list, "isk_per_lp_patient");
  // "Best ISK/hr" multiplies an ISK/LP basis by LP/hour, so it may only consider rows that
  // actually have a sustainable hourly rate. Contract-priced rows deliberately show "—" in the
  // table (their isk_per_hour is null server-side) because those items sell only a few times a
  // day game-wide; including them here would fabricate an hourly income the market cannot absorb.
  const bestBasis = maxByValue(
    list.filter((row) => !row.contract_priced),
    (row) => offerIskPerLp(row, basis)
  );
  const iskPerLpValues = list
    .map((row) => offerIskPerLp(row, basis))
    .filter((value) => typeof value === "number" && Number.isFinite(value));
  // Same rate the server multiplies the table's isk_per_hour by, so the card and the
  // ISK/hr column always agree (a 0, blank or negative input means the default).
  const lpPerHour = effectiveLpPerHour(lpPerHourValue);
  const bestIskPerHour = bestBasis?.value != null ? round2(bestBasis.value * lpPerHour) : null;
  // row.lp_cost is already the all-runs total (per-run cost * runs server-side),
  // so no runs multiplier here; mirrors totalIskVolume below.
  const totalLpVolume = sumBy(list, (row) => row.lp_cost);
  // A null capital_required is unknown (a cost leg has no sell orders): leave it out of the
  // total rather than substituting the LP-store ISK fee.
  const totalIskVolume = sumBy(list, (row) => (row.capital_required === undefined ? row.isk_cost : row.capital_required));
  const flaggedRows = list.filter((row) => Array.isArray(row.flags) && row.flags.length > 0);
  const strongRows = flaggedRows.filter((row) => row.flags.some((flag) => flag.severity === "strong"));

  return {
    offerCount: list.length,
    bestInstant,
    bestPatient,
    bestIskPerHour,
    medianIskPerLp: medianNumber(iskPerLpValues),
    totalOffers: list.length,
    totalLpVolume: list.length ? totalLpVolume : null,
    totalIskVolume: list.length ? totalIskVolume : null,
    priceHealth: classifyPriceHealth(list.length, flaggedRows.length, strongRows.length)
  };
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
    products: cappedItems(salesTargets, 2),
    requiredItems: cappedItems(inputLines, 3, normalizeCostLine),
    buildMaterials: cappedItems(buildLines, buildLines.length, normalizeCostLine),
    sourceOrders: cappedItems(sourceOrders, 4)
  };
}

// Resolve the corporation box text. The text applies a filter only when it names exactly
// one corporation: an exact name, else the only name it starts, else the only name with a
// word it starts ("Tribunal", "Mix"). A fragment from inside a word ("ke" in Thukker) does
// not resolve. Anything else is "none" or "several", and the caller must show that state
// instead of quietly dropping the filter.
export function matchCorpSearch(options, value) {
  const list = Array.isArray(options) ? options : [];
  const text = String(value ?? "").trim();
  const needle = text.toLowerCase();
  if (!needle) return { state: "empty", text, corp: null, matches: [] };

  const exact = list.find((corp) => corpName(corp).toLowerCase() === needle);
  if (exact) return { state: "resolved", text, corp: exact, matches: [exact] };

  const prefixMatches = list.filter((corp) => corpName(corp).toLowerCase().startsWith(needle));
  const matches =
    prefixMatches.length > 0 ? prefixMatches : list.filter((corp) => startsAWord(corpName(corp).toLowerCase(), needle));
  if (matches.length === 1) return { state: "resolved", text, corp: matches[0], matches };
  return { state: matches.length === 0 ? "none" : "several", text, corp: null, matches };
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
  return matchCorpSearch(options, value).corp;
}

// The note shown under the corporation box, as { tone, text }, or null when there is
// nothing to say (an empty box, or the full name of one corporation). `listState` is
// "loaded", "loading" or "failed" (the /api/corps request).
// tone "warn": the text applies no filter, because it matched no corporation or several,
// or the list is not there to match against. tone "info": the text names one corporation
// without being its full name ("Thuk"), so the note says which one the rows are showing.
export function corpSearchStatus(match, listState = "loaded") {
  if (!match || match.state === "empty") return null;
  if (match.state === "resolved") {
    const name = corpName(match.corp);
    return name.toLowerCase() === match.text.toLowerCase() ? null : { tone: "info", text: `Showing only ${name}.` };
  }
  if (listState === "loading") return { tone: "warn", text: "Corporation list is still loading. Showing all corporations." };
  if (listState === "failed") return { tone: "warn", text: "Corporation list failed to load. Showing all corporations." };
  const quoted = `"${match.text}"`;
  if (match.state === "none") return { tone: "warn", text: `No corporation matches ${quoted}. Showing all corporations.` };
  return {
    tone: "warn",
    text: `${quoted} matches ${match.matches.length} corporations. Pick one from the list. Showing all corporations.`
  };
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

function corpName(corp) {
  return corp?.name ?? corp?.corp_name ?? "";
}

// The key a rendered row is remembered by while a load is in progress.
export function offerRowKey(row) {
  return String(row.offer_id);
}

// Which row is expanded when a list is rendered. `userKey` records what the user did since
// the current load started: undefined (no click), null (they closed the open row) or the
// offer key of the row they opened. Their row stays open if it is still listed, a closed
// row stays closed, and otherwise the first row opens.
export function initiallyExpandedKey(rows, userKey) {
  const list = Array.isArray(rows) ? rows : [];
  if (userKey === null) return null;
  if (userKey !== undefined && list.some((row) => offerRowKey(row) === userKey)) return userKey;
  return list.length > 0 ? offerRowKey(list[0]) : null;
}

export function classifyHealth(health) {
  if (!health) return { label: "Unavailable", tone: "muted" };
  return health.status === "ok"
    ? { label: "Healthy", tone: "good" }
    : { label: "Needs attention", tone: "bad" };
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

function classifyPriceHealth(rowCount, flaggedCount, strongCount) {
  if (!rowCount) return { label: "No data", tone: "muted", note: "waiting for rows" };
  if (strongCount > 0) return { label: "Risk", tone: "bad", note: `${strongCount} strong ${plural(strongCount, "flag")}` };
  if (flaggedCount > 0) return { label: "Watch", tone: "warn", note: `${flaggedCount} flagged ${plural(flaggedCount, "row")}` };
  return { label: "Healthy", tone: "good", note: "no active flags" };
}

function maxByNumber(rows, key) {
  let best = null;
  for (const row of rows) {
    const value = row?.[key];
    if (typeof value !== "number" || Number.isNaN(value)) continue;
    if (!best || value > best[key]) best = row;
  }
  return best;
}

function maxByValue(rows, getValue) {
  let best = null;
  for (const row of rows) {
    const value = getValue(row);
    if (typeof value !== "number" || Number.isNaN(value)) continue;
    if (!best || value > best.value) best = { row, value };
  }
  return best;
}

function medianNumber(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const value = sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return round2(value);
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
    insufficientDepth: Boolean(line.walk?.insufficient_depth)
  };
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

function round2(value) {
  return Math.round(value * 100) / 100;
}

function plural(count, word) {
  return count === 1 ? word : `${word}s`;
}
