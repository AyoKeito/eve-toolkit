import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { defaultHiddenColumns, optionalColumnKeys, tableColumnKeys } from "../../web/lp/ui-model.js";

const html = fs.readFileSync(path.resolve("web/lp/index.html"), "utf8");
const aboutHtml = fs.readFileSync(path.resolve("web/lp/about.html"), "utf8");
const appJs = fs.readFileSync(path.resolve("web/lp/app.js"), "utf8");
const diagnosticsJs = fs.readFileSync(path.resolve("web/lp/diagnostics.js"), "utf8");
const sharedDiagnosticsJs = fs.readFileSync(path.resolve("web/shared/diagnostics.js"), "utf8");
const sharedUtilsJs = fs.readFileSync(path.resolve("web/shared/utils.js"), "utf8");
// LP frontend modules split out of app.js: flag chips, detail drawer, floating table chrome.
const flagsJs = fs.readFileSync(path.resolve("web/lp/flags.js"), "utf8");
const detailDrawerJs = fs.readFileSync(path.resolve("web/lp/detail-drawer.js"), "utf8");
const floatingTableJs = fs.readFileSync(path.resolve("web/lp/floating-table.js"), "utf8");
const rowCacheJs = fs.readFileSync(path.resolve("web/lp/row-cache.js"), "utf8");
const mobileCss = fs.readFileSync(path.resolve("web/lp/mobile.css"), "utf8");

function htmlBlock(pattern: RegExp): string {
  const match = html.match(pattern);
  assert.ok(match, `Missing HTML block for ${pattern}`);
  return match[0];
}

function sortHeader(sort: string): string {
  return htmlBlock(new RegExp(`<th[^>]*data-sort="${sort}"[^>]*>[\\s\\S]*?<\\/th>`));
}

function headerCell(label: string): string {
  return htmlBlock(new RegExp(`<th[^>]*>[\\s\\S]*?${label}[\\s\\S]*?<\\/th>`));
}

test("index page exposes the desktop workstation shell regions", () => {
  assert.match(html, /class="[^"]*\bworkstation\b/);
  assert.match(html, /<aside id="filtersPanel" class="[^"]*\bfilters\b/);
  assert.match(html, /class="[^"]*\bresults\b/);
  assert.doesNotMatch(html, /class="[^"]*\bintelligence-rail\b/);
});

test("index page references critical LP assets query-less (purge-driven cache busting)", () => {
  assert.match(html, /href="\/lp\/lp\.css"/);
  assert.match(html, /src="\/lp\/app\.js"/);
  assert.match(appJs, /from "\.\/ui-model\.js"/);
});

test("LP pages keep render-blocking styles to one bundle", () => {
  for (const pageHtml of [html, aboutHtml]) {
    const stylesheets = pageHtml.match(/<link rel="stylesheet" href="[^"]+" \/>/g) ?? [];
    assert.deepEqual(stylesheets, [`<link rel="stylesheet" href="/lp/lp.css" />`]);
  }
});

test("LP script and module assets are referenced query-less", () => {
  assert.match(html, /src="\/lp\/app\.js"/);
  assert.match(appJs, /from "\.\/ui-model\.js"/);
  assert.match(appJs, /from "\.\/diagnostics\.js"/);
});

test("LP pages expose the placeholder favicon", () => {
  for (const pageHtml of [html, aboutHtml]) {
    assert.match(pageHtml, /<link rel="icon" type="image\/svg\+xml" href="\/lp\/favicon\.svg" \/>/);
  }
});

test("LP frontend references carry no ?v= cache-bust queries (purge-driven)", () => {
  // Match ?v= only inside a string/template literal (an actual asset ref), not prose comments.
  for (const source of [html, aboutHtml, appJs, diagnosticsJs, sharedDiagnosticsJs, mobileCss]) {
    assert.doesNotMatch(source, /["'`][^"'`\n]*\?v=/);
  }
});

test("LP pages expose canonical URLs and search result descriptions", () => {
  assert.match(html, /<meta name="google-site-verification" content="zsgdSA30xvsiOoyB7EXHyMDsppZXFHh9xxyfQ0In6oo" \/>/);
  assert.match(html, /<meta name="description" content="EVE Online LP store calculator ranking loyalty point offers by ISK per LP using Jita market data, fees, volume, and access-risk filters\." \/>/);
  assert.match(html, /<meta name="robots" content="index,follow" \/>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/eve\.ayokei\.to\/lp\/" \/>/);
  assert.match(html, /<meta property="og:title" content="EVE LP Store Calculator" \/>/);
  assert.match(html, /<meta property="og:url" content="https:\/\/eve\.ayokei\.to\/lp\/" \/>/);

  assert.match(aboutHtml, /<meta name="robots" content="index,follow" \/>/);
  assert.match(aboutHtml, /<meta name="description" content="Methodology for the EVE LP Store Calculator, including pricing formulas, data sources, refresh cadence, cache behavior, and leaderboard guardrails\." \/>/);
  assert.match(aboutHtml, /<link rel="canonical" href="https:\/\/eve\.ayokei\.to\/lp\/about\.html" \/>/);
  assert.match(aboutHtml, /<meta property="og:title" content="Methodology - EVE LP Store Calculator" \/>/);
  assert.match(aboutHtml, /<meta property="og:url" content="https:\/\/eve\.ayokei\.to\/lp\/about\.html" \/>/);
});

test("index page exposes the results line and compact topbar status hooks", () => {
  for (const id of [
    "resultsSummary",
    "resultsLoadingState",
    "stalePrices",
    "staleLp",
    "staleHealth",
    "stalePurge",
    "clientIdChip"
  ]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.match(htmlBlock(/<header class="topbar">[\s\S]*?<\/header>/), /id="resultsLoadingState"/);
  // The six summary cards over the table are gone: one line says what is listed.
  assert.doesNotMatch(html, /metric-strip|metric-card|Median ISK\/LP/);
  assert.match(appJs, /setText\("resultsSummary", resultsSummaryText\(rows\.length, rowLimit\)\);/);
  assert.match(appJs, /params\.set\("n", String\(rowLimit\)\);/);
  assert.doesNotMatch(html, /Avg ISK\/LP \(Instant\)/);
  assert.doesNotMatch(html, /id="summaryOfferCount"/);
  assert.doesNotMatch(html, /id="totalExtractable"/);
  assert.doesNotMatch(html, /id="metricTotalOffers"/);
  assert.doesNotMatch(html, /id="selectedOfferPanel"/);
});

test("index page keeps required user actions visible", () => {
  for (const id of ["copyPermalink", "exportCsv"]) {
    assert.match(html, new RegExp(`id="${id}"`));
  }
  assert.doesNotMatch(html, /id="themeToggle"/);
  assert.doesNotMatch(html, /Toggle theme/);
  assert.match(html, /href="(?:\/lp)?\/about\.html"/);
});

test("frontend exposes only the client diagnostic ID and sends client IDs with API calls", () => {
  assert.match(html, /class="[^"]*\bdiagnostic-chips\b/);
  assert.match(html, /id="clientIdChip"/);
  assert.doesNotMatch(html, /id="requestIdChip"/);
  assert.match(appJs, /from "\.\/diagnostics\.js"/);
  assert.match(appJs, /initializeDiagnostics\(\)/);
  assert.match(appJs, /apiFetch\(`/);
  assert.doesNotMatch(appJs, /fetch\(`/);
});

test("initial LP row request is not blocked by non-critical metadata fetches", () => {
  assert.match(appJs, /function loadInitialData\(\)/);
  assert.match(appJs, /void loadRows\(\)\.catch\(renderLoadError\)\.finally\(\(\) => \{/);
  assert.match(appJs, /scheduleNonCriticalStartup\(\)/);
  assert.doesNotMatch(appJs, /Promise\.allSettled\(\[loadCorpOptions\(\), loadRows\(\)\.catch\(renderLoadError\), loadHealth\(\)\]\)/);
});

test("table chrome measurement is scheduled after row DOM mutations", () => {
  assert.match(appJs, /function renderRows\(rows\)[\s\S]*scheduleTableChrome\(\);[\s\S]*function renderLoadingRows/);
  assert.match(appJs, /function renderLoadingRows\(\)[\s\S]*scheduleTableChrome\(\);[\s\S]*function setRowsLoading/);
  assert.doesNotMatch(appJs, /function renderRows\(rows\)[\s\S]*syncTableChrome\(\);[\s\S]*function renderLoadingRows/);
});

test("frontend keeps the dark theme fixed without persisted theme state", () => {
  assert.doesNotMatch(appJs, /localStorage\.getItem\("theme"\)/);
  assert.doesNotMatch(appJs, /localStorage\.setItem\("theme"/);
  assert.doesNotMatch(appJs, /dataset\.theme/);
});

test("copy permalink handler tolerates missing Clipboard API", () => {
  assert.match(appJs, /function copyPermalink/);
  assert.match(appJs, /navigator\.clipboard\?\.writeText/);
  assert.match(appJs, /document\.execCommand\("copy"\)/);
});

test("index page exposes concept-faithful above-fold table without movers", () => {
  assert.doesNotMatch(html, /data-sort="risk"/);
  assert.doesNotMatch(html, /<th>Risk<\/th>/);
  assert.match(html, /data-sort="iskPerLp"/);
  assert.match(html, /data-cell="iskPerLp"/);
  assert.doesNotMatch(html, /data-cell="risk"/);
  assert.doesNotMatch(html, /data-cell="health"/);
  assert.doesNotMatch(html, />Health<\/th>/);
  assert.match(html, /colspan="14"/);
  assert.doesNotMatch(html, /colspan="13"/);
  assert.doesNotMatch(html, /colspan="15"/);
  // The script takes every colspan from the columns that are shown.
  assert.doesNotMatch(appJs, /colspan="\d+"/);
  assert.doesNotMatch(html, /class="[^"]*\bterminal-controls\b/);
  assert.doesNotMatch(html, /class="[^"]*\bterminal-icon\b/);
  assert.doesNotMatch(html, /class="[^"]*\bmenu-icon\b/);
  assert.doesNotMatch(html, /class="[^"]*\bgrid-icon\b/);
  assert.doesNotMatch(html, /id="moversPanel"/);
  assert.doesNotMatch(html, /class="[^"]*\bmover-tabs\b/);
  assert.doesNotMatch(html, />Movers</);
  assert.match(appJs, /initiallyExpandedKey\(rows, userExpandedRowKey\)/);
  assert.match(detailDrawerJs, /summarizeDetailDrawer/);
  assert.doesNotMatch(appJs, /summarizeMovers/);
  assert.doesNotMatch(appJs, /loadMovers/);
  assert.doesNotMatch(appJs, /data-mover-tab/);
  assert.doesNotMatch(appJs, /shouldKeepMoverPanelOpen/);
});

test("leaderboard exposes an aria-hidden floating horizontal scrollbar proxy", () => {
  const tableWrap = htmlBlock(/<div id="tableWrap" class="table-wrap">[\s\S]*?<\/table>\s*<\/div>/);

  assert.match(
    tableWrap,
    /<div class="floating-hscroll" aria-hidden="true">\s*<div class="floating-hscroll-inner"><\/div>\s*<\/div>/
  );
  assert.ok(tableWrap.indexOf("floating-hscroll") < tableWrap.indexOf("<table>"));
  assert.match(floatingTableJs, /function initializeFloatingScrollbar/);
  assert.match(floatingTableJs, /function syncFloatingScrollbar/);
  assert.match(floatingTableJs, /new ResizeObserver/);
  assert.match(floatingTableJs, /new IntersectionObserver/);
  assert.match(floatingTableJs, /getBoundingClientRect\(\)/);
  assert.match(floatingTableJs, /tableWrap\.classList\.toggle\("is-scrolled",\s*tableWrap\.scrollLeft > 0\)/);
  assert.match(floatingTableJs, /floatBar\.setAttribute\("aria-hidden",\s*"true"\)/);
});

test("leaderboard initializes an aria-hidden fixed table header for vertical scroll", () => {
  assert.match(floatingTableJs, /function initializeFloatingTableHeader/);
  assert.match(floatingTableJs, /document\.createElement\("div"\)/);
  assert.match(floatingTableJs, /className\s*=\s*"floating-table-header"/);
  assert.match(floatingTableJs, /setAttribute\("aria-hidden",\s*"true"\)/);
  assert.match(floatingTableJs, /querySelector\("thead"\)\?\.cloneNode\(true\)/);
  assert.match(appJs, /function activateSortHeader/);
  assert.match(appJs, /handleSortHeaderClick/);
  assert.match(floatingTableJs, /topbar\?\.getBoundingClientRect\(\)\.bottom/);
  assert.match(floatingTableJs, /tableWrap\.scrollLeft/);
});

test("floating table header copies intrinsic source column widths", () => {
  assert.match(floatingTableJs, /function syncFloatingHeaderColumnWidths\(\)/);
  assert.match(floatingTableJs, /const sourceCells = \[\.\.\.sourceHead\.querySelectorAll\("th"\)\]/);
  assert.match(floatingTableJs, /const cloneCells = \[\.\.\.clonedHead\.querySelectorAll\("th"\)\]/);
  assert.match(floatingTableJs, /sourceCells\[index\]\.getBoundingClientRect\(\)\.width/);
  assert.match(floatingTableJs, /cloneCells\[index\]\.style\.width = width/);
  assert.match(floatingTableJs, /syncFloatingHeaderColumnWidths\(\);\s*setFloatingHeaderActive\(true\)/);
});

test("leaderboard coalesces resize chrome sync into animation frames", () => {
  assert.match(floatingTableJs, /function createFrameScheduler/);
  assert.match(floatingTableJs, /const scheduleFloatingScrollbar\s*=\s*createFrameScheduler\(syncFloatingScrollbar\)/);
  assert.match(floatingTableJs, /const scheduleFloatingTableHeader\s*=\s*createFrameScheduler\(syncFloatingTableHeader\)/);
  assert.match(floatingTableJs, /function scheduleTableChrome\(\)/);
  assert.match(floatingTableJs, /new ResizeObserver\(\(\) => scheduleFloatingScrollbar\(\)\)/);
  assert.match(floatingTableJs, /new ResizeObserver\(\(\) => scheduleFloatingTableHeader\(\)\)/);
  assert.match(floatingTableJs, /window\.addEventListener\("resize",\s*scheduleFloatingTableHeader/);
  assert.doesNotMatch(floatingTableJs, /window\.addEventListener\("resize",\s*syncFloatingTableHeader/);
  assert.doesNotMatch(floatingTableJs, /new ResizeObserver\(\(\) => syncFloatingTableHeader\(\)\)/);
});

test("leaderboard table omits the standing column", () => {
  assert.doesNotMatch(html, /data-sort="standing"/);
  assert.doesNotMatch(html, /data-cell="standing"/);
  assert.doesNotMatch(appJs, /cells\.standing/);
});

test("leaderboard table keeps flags visible but not sortable", () => {
  assert.doesNotMatch(html, /<option value="flags">Flags<\/option>/);
  assert.doesNotMatch(html, /<th[^>]*data-sort="flags"/);
  assert.doesNotMatch(appJs, /flags:\s*"asc"/);
  assert.match(
    html,
    /<th[^>]*class="[^"]*\bflags-header\b[^"]*"[^>]*title="Liquidity, price-quality, cargo-volume, access-risk, vanity, and stale-data warnings\."[^>]*>Flags<\/th>/
  );
});

test("leaderboard table keeps corp and offer visible but not sortable", () => {
  for (const sort of ["corp", "offer"]) {
    assert.doesNotMatch(html, new RegExp(`<option value="${sort}">`));
    assert.doesNotMatch(html, new RegExp(`<th[^>]*data-sort="${sort}"`));
  }
  assert.match(
    html,
    /<th[^>]*class="[^"]*\bcorp-header\b[^"]*"[^>]*title="NPC corporation that owns the LP store; non-highsec risk is flagged\."[^>]*>Corp<\/th>/
  );
  assert.match(
    html,
    /<th[^>]*class="[^"]*\boffer-header\b[^"]*"[^>]*title="LP store offer name\."[^>]*>Offer<\/th>/
  );
});

test("leaderboard table puts offer before corporation so horizontal scroll pins the offer identity", () => {
  const headerRow = htmlBlock(/<thead>[\s\S]*?<tr>[\s\S]*?<\/tr>[\s\S]*?<\/thead>/);
  assert.match(
    headerRow,
    /<th[^>]*class="[^"]*\brank-header\b[^"]*"[^>]*>Rank<\/th>[\s\S]*?<th[^>]*class="[^"]*\boffer-header\b[^"]*"[^>]*>Offer<\/th>[\s\S]*?<th[^>]*class="[^"]*\bcorp-header\b[^"]*"[^>]*>Corp<\/th>[\s\S]*?<th[^>]*data-sort="lp"/
  );

  const rowTemplate = htmlBlock(/<template id="rowTemplate">[\s\S]*?<\/template>/);
  assert.match(
    rowTemplate,
    /<td[^>]*data-cell="rank"[^>]*data-label="Rank"[^>]*><\/td>[\s\S]*?<td[^>]*data-cell="offer"[^>]*data-label="Offer"[^>]*><\/td>[\s\S]*?<td[^>]*data-cell="corp"[^>]*data-label="Corp"[^>]*><\/td>[\s\S]*?<td[^>]*data-cell="lp"/
  );
});

test("the sidebar has no sort picker and the phone results offer every sortable heading", () => {
  assert.doesNotMatch(htmlBlock(/<aside id="filtersPanel"[\s\S]*?<\/aside>/), /id="sortBy"|Sort by/i);
  const bar = htmlBlock(/<div class="results-bar">[\s\S]*?<details id="columnMenu"/);
  assert.match(bar, /<label class="mobile-sort">\s*Sort by\s*<select id="sortBy"/);
  const options = [...bar.matchAll(/<option value="([^"]+)"/g)].map((match) => match[1]);
  const headings = [...html.matchAll(/<th [^>]*data-sort="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(options, headings);
  assert.match(bar, /<option value="iskPerLp" selected>/);
});

test("leaderboard sorting changes only the active sort key", () => {
  assert.doesNotMatch(html, /id="sortDir"/);
  assert.doesNotMatch(appJs, /sortDir/);
  assert.doesNotMatch(appJs, /aria-sort"[\s\S]*ascending/);
  assert.doesNotMatch(appJs, /===\s*"asc"\s*\?\s*"desc"\s*:\s*"asc"/);
  assert.doesNotMatch(appJs, /sortDefaults/);
});

test("leaderboard keeps rank as a compact static indicator column", () => {
  const rankHeader = headerCell("Rank");

  assert.doesNotMatch(html, /<option value="rank">Rank<\/option>/);
  assert.doesNotMatch(rankHeader, /data-sort="rank"/);
  assert.doesNotMatch(rankHeader, /class="[^"]*\bsort-header\b/);
  assert.doesNotMatch(rankHeader, /sort-indicator/);
  assert.match(
    rankHeader,
    /<th[^>]*class="[^"]*\brank-header\b[^"]*"[^>]*title="Leaderboard position after the active filters and sort\."[^>]*>Rank<\/th>/
  );
});

test("leaderboard table columns expose explanatory hover tooltips", () => {
  const expected = new Map([
    ["lp", "LP required for one run or the feasible run count."],
    ["isk", "ISK required by the LP store before market inputs."],
    ["iskPerLp", "Displayed ISK per LP for the active ranking basis."],
    ["instant", "ISK per LP after selling to buy orders, net of tax."],
    ["patient", "ISK per LP from sell-order listings, net of tax and broker fees."],
    ["roi", "Net profit divided by required capital on the active valuation basis; Highest uses the higher of the buy-order and sell-order ROI."],
    ["iskPerHour", "ISK per hour at your LP/hour on the active valuation basis. A row counts at most what its market takes in a day."],
    [
      "volume",
      "28-day average daily Jita market volume for the primary output item."
    ],
    [
      "lpPerDay",
      "LP a day whose output the market buys on the active valuation basis, from the 28-day average daily volume. ISK/hr counts at most this much LP."
    ]
  ]);

  for (const [sort, title] of expected) {
    assert.match(sortHeader(sort), new RegExp(`title="${title.replaceAll("/", "\\/")}"`), sort);
  }
  assert.doesNotMatch(html, /<option value="cargo">m3<\/option>/);
  assert.doesNotMatch(html, /<th[^>]*data-sort="cargo"/);
  assert.match(html, /<th[^>]*class="[^"]*\bvolume-header\b[^"]*"[^>]*title="Packaged cargo volume for the products\."[^>]*>m3<\/th>/);
});

test("leaderboard shows sold-per-day market volume instead of volume days", () => {
  assert.match(sortHeader("volume"), />Sold\/day</);
  assert.doesNotMatch(sortHeader("volume"), />Vol days</);
  assert.match(html, /<option value="volume">Sold\/day<\/option>/);
  assert.doesNotMatch(html, /<option value="daysOfSupply">Volume days<\/option>/);
  assert.match(html, /data-cell="supply" data-label="Sold\/day"/);
  assert.match(appJs, /row\.avg_daily_volume_28d/);
  assert.match(appJs, /formatDailyVolume\(row\.avg_daily_volume_28d\)/);
  assert.match(mobileCss, /content:\s*attr\(data-label\)/);
});

test("leaderboard shows the LP a day each offer's market takes, beside Sold/day, and sorts by it", () => {
  assert.match(sortHeader("lpPerDay"), /<th data-col="lpDay" data-sort="lpPerDay">/);
  assert.match(sortHeader("lpPerDay"), />LP\/day</);
  assert.match(html, /<option value="lpPerDay">LP\/day<\/option>/);
  assert.match(html, /data-cell="lpDay" data-label="LP\/day"/);
  assert.match(html, /data-column-toggle="lpDay" \/> LP\/day<\/label>/);
  // A new visitor sees it, right after Sold/day.
  assert.ok(!defaultHiddenColumns.includes("lpDay"));
  assert.equal(tableColumnKeys.indexOf("lpDay"), tableColumnKeys.indexOf("supply") + 1);

  // The cell is the figure the server sends, as a whole number like the LP column.
  assert.match(appJs, /cells\.lpDay\.textContent = isk\(row\.sellable_lp_per_day\);/);
  assert.match(appJs, /cells\.lpDay\.title = lpPerDayTitle\(row\);/);
  // Its tooltip names the share of the volume behind it and gives a small seller's part, or says
  // why the row has no figure (ui-model.js lpPerDayState).
  assert.match(
    appJs,
    /The market takes the output of about \$\{isk\(state\.lpPerDay\)\} LP a day \(\$\{volumeShareText\(row\)\}\)\. \$\{Math\.round\(SMALL_SELLER_SHARE \* 100\)\}% of that is \$\{isk\(state\.smallShare\)\} LP a day\./
  );
  assert.match(appJs, /No LP a day: this offer costs no LP\./);
  assert.match(appJs, /No LP a day: the output has no market volume in the last 28 days\./);

  // The About page has a section for it, with the sort's API name.
  assert.match(aboutHtml, /<summary>The LP\/day column<\/summary>/);
  assert.match(aboutHtml, /<code>sortBy=lpPerDay<\/code>/);
  assert.match(aboutHtml, /The 5% is a rule of thumb/);
});

test("phone leaderboard cards keep four key metrics and collapse filters by default", () => {
  // card grid: offer + corp header, ISK/LP, ROI, ISK/hr, Sold/day, flags
  assert.match(mobileCss, /grid-template-areas:[\s\S]*"ratio roi"[\s\S]*"rate supply"/);
  // the other numeric columns are desktop-only; without an explicit hide the legacy
  // 1%-width column rule shrinks them to unreadable 12px slivers
  for (const cellName of ["rank", "lp", "isk", "instant", "patient", "cargo", "lpDay"]) {
    assert.match(mobileCss, new RegExp(`\\.data-row td\\[data-cell="${cellName}"\\]`), cellName);
  }
  // the polish layer's 5-column detail grid must not leak into phones
  assert.match(mobileCss, /\.detail-row:not\(\[hidden\]\) \.detail-grid/);
  // phones start with the filter panel collapsed unless the user chose otherwise
  assert.match(appJs, /matchMedia\("\(max-width: 700px\)"\)\.matches/);
  // the collapsed-filters toggle floats bottom-left on phones — fixed at the top
  // it overlaps card titles once the static topbar scrolls away
  assert.match(mobileCss, /\.workstation\.filters-collapsed \.filter-edge-toggle\s*\{[\s\S]*bottom:\s*12px/);
});

test("dense filters and status chips expose explanatory hover tooltips", () => {
  for (const tooltip of [
    "Search item and offer names across LP stores. Searches include warned offers and blueprint copies by default.",
    "Type a corporation or faction name, then pick a matching LP store owner.",
    "Hide rows below this 28-day average daily market volume.",
    "Hide rows above this packaged cargo volume.",
    "Runs scales LP, ISK, input, build, and market-depth calculations.",
    "Calculate ISK/hr from the active valuation basis and your LP earning rate. A blank, zero or negative rate uses the 30000 default.",
    "Require Jita 4-4 prices for every output, required input and build material.",
    "Hide rows with a strong warning or two independent warnings. Low output volume and low LP/day count together.",
    "Exclude skins and other vanity offers from the leaderboard.",
    "Only show corporations with level 4 or 5 Security agents. This excludes militia and ORE stores.",
    "Limit the ranking to standard LP stores. Excludes CONCORD and DED.",
    "Market prices: hot every 15 minutes, cold hourly.",
    "Choose which columns the table shows. The choice is remembered in this browser."
  ]) {
    assert.match(html, new RegExp(`title="${tooltip.replaceAll("/", "\\/")}"`), tooltip);
  }
});

test("the ranking filters for daily units and LP/day are optional", () => {
  const scopeBlock = htmlBlock(/<section class="filter-group">\s*<label>\s*Search item[\s\S]*?<\/section>/);
  const rankingBlock = htmlBlock(/<section class="filter-group">\s*<h2>Ranking<\/h2>[\s\S]*?<\/section>/);

  assert.doesNotMatch(scopeBlock, /id="minVolume"/);
  assert.match(rankingBlock, /<input id="minVolume" name="minVolume" type="number" min="0" step="10" placeholder="Any"/);
  assert.doesNotMatch(rankingBlock, /id="minVolume"[^>]*value="0"/);
  assert.match(rankingBlock, /class="[^"]*\branking-limits\b/);
  assert.match(rankingBlock, /id="lpPerHour"[\s\S]*id="minVolume"/);
  assert.match(rankingBlock, /Min LP\/day\s*<input id="minLpPerDay" name="minLpPerDay" type="number" min="0" step="any" placeholder="Any"/);
  assert.doesNotMatch(rankingBlock, /id="minLpPerDay"[^>]*value=/);
  assert.match(appJs, /const controls = \[[^\]]*"minLpPerDay"/);
  assert.match(rankingBlock, /<input id="maxM3" name="maxM3" type="number" min="0" step="1" placeholder="Any"/);
  assert.match(rankingBlock, /<input id="lpBudget" name="lpBudget" type="number" min="0" step="1000" placeholder="Any"/);
  assert.match(rankingBlock, /<input id="iskBudget" name="iskBudget" type="number" min="0" step="1000000" placeholder="Any"/);
  assert.match(appJs, /"maxM3"/);
});

test("fees and skills section is a normal filter category with skill inputs paired", () => {
  const block = htmlBlock(/<section class="filter-group fees-skills">\s*<h2>Fees & skills<\/h2>[\s\S]*?<\/section>/);

  assert.doesNotMatch(block, /<details/);
  assert.doesNotMatch(block, /<summary/);
  assert.match(block, /class="[^"]*\bskill-grid\b/);
  assert.match(block, /class="[^"]*\bgrid-two\b[^"]*\bskill-grid\b/);
  assert.match(block, /id="acc"[\s\S]*id="bro"/);
});

test("corp filter is a name autocomplete backed by a hidden corporation id", () => {
  assert.match(html, /<input id="corp" name="corp" type="hidden"/);
  assert.match(html, /<input id="corpSearch"[^>]*type="search"[^>]*list="corpOptions"/);
  assert.match(html, /<datalist id="corpOptions"><\/datalist>/);
  assert.doesNotMatch(html, /<input id="corp" name="corp" type="number"/);
  assert.match(appJs, /loadCorpOptions/);
  assert.match(appJs, /\/api\/corps/);
  assert.match(appJs, /resolveCorpSelection/);
});

// Regression: a type=hidden input's `value` IDL attribute is in "default" mode,
// so setting `.value` also writes the content attribute — making `.value` and
// `.defaultValue` identical. controlDefaultValue() falls back to `.defaultValue`,
// so without an explicit data-default-value the resolved corp id always equals
// its own "default" and buildParams drops it, never sending corp= to the API.
test("corp hidden input declares an explicit empty serialization default", () => {
  assert.match(html, /<input id="corp" name="corp" type="hidden" value="" data-default-value="" \/>/);
  assert.match(appJs, /function controlDefaultValue/);
  assert.match(appJs, /dataset\.defaultValue/);
});

test("every hidden filter control carries an explicit data-default-value", () => {
  // type=hidden mirrors .value into its content attribute; each one used as a
  // URL-backed control must pin its default explicitly or it can never serialize.
  const controlsArrayMatch = appJs.match(/const controls\s*=\s*\[[\s\S]*?\]/);
  assert.ok(controlsArrayMatch, "controls array not found");
  const controlIds = [...controlsArrayMatch[0].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  for (const id of controlIds) {
    const tag = html.match(new RegExp(`<input id="${id}"[^>]*>`));
    if (!tag || !/type="hidden"/.test(tag[0])) continue;
    assert.match(tag[0], /data-default-value="/, `hidden control ${id} is missing data-default-value`);
  }
});

test("corp autocomplete resolves typed text before URL params are built", () => {
  assert.match(appJs, /function buildParams\(\)\s*\{[\s\S]*resolveCorpSelection\(\)/);
  assert.match(appJs, /function setCorpOptions\(rows, factions\)\s*\{[\s\S]*resolveCorpSelection\(\)[\s\S]*debouncedLoad\(\)/);
});

// Regression: Chrome renders a datalist option's value, but Firefox renders its
// label — setting label to corp_id leaked raw ids into the Firefox dropdown.
// Options must show the name (value + textContent) and never a separate id label.
test("corp datalist options display names cross-browser, not corp ids", () => {
  assert.match(appJs, /option\.value = corpDisplayName\(corp\)/);
  assert.match(appJs, /option\.textContent = corpDisplayName\(corp\)/);
  // A faction option's value is its bare name (what the box resolves); the text adds
  // "(Faction, N corporations)" and still starts with the name, so Firefox, which shows the
  // text, and Chrome, which shows the value, both show the name.
  assert.match(appJs, /option\.value = faction\.name;\s*option\.textContent = factionOptionLabel\(faction\);/);
  assert.doesNotMatch(appJs, /option\.label\s*=/);
  assert.doesNotMatch(appJs, /setAttribute\("label"/);
});

test("faction filter is a second hidden id behind the same box, serialized like corp", () => {
  assert.match(html, /<input id="faction" name="faction" type="hidden" value="" data-default-value="" \/>/);
  const controlIds = [...(appJs.match(/const controls\s*=\s*\[[\s\S]*?\]/)?.[0] ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.ok(controlIds.includes("faction"), "faction must be a URL-backed control");
  assert.equal(controlIds.indexOf("faction"), controlIds.indexOf("corp") + 1);
  // The placeholder still names the default view.
  assert.match(html, /<input id="corpSearch"[^>]*placeholder="All corporations"/);
});

test("truncated corp and offer cells keep full text available as a tooltip", () => {
  assert.match(appJs, /function cellText\(text,\s*title\s*=\s*text\)/);
  assert.match(appJs, /span\.title\s*=\s*title\s*\|\|\s*text/);
  assert.match(appJs, /cells\.corp\.replaceChildren\(cellText\(storeLabel\(row\),\s*storeTitle\(row\)\)\)/);
  assert.match(appJs, /cells\.offer\.replaceChildren\(cellText\(row\.offer_name\)\)/);
});

test("leaderboard can reveal duplicate store rows on demand", () => {
  assert.match(html, /<input id="showDuplicateStores" name="showDuplicateStores" type="checkbox" hidden \/>/);
  assert.match(html, /data-quality-toggle="showDuplicateStores"[^>]*aria-label="Show duplicate stores"/);
  assert.match(appJs, /"showDuplicateStores"/);
  assert.match(appJs, /function storeLabel/);
  assert.match(appJs, /row\.store_count/);
  assert.match(appJs, /function storeTitle/);
});

test("leaderboard table does not spam row-level stale flags", () => {
  assert.doesNotMatch(appJs, /cells\.health/);
  assert.doesNotMatch(appJs, /rowHealthFlag/);
  assert.match(appJs, /renderFlags\(row\.flags,\s*cargoFlag\(row\),\s*vanityFlag\(row\),\s*riskFlag\(row\.access_risk_tier\)\)/);
});

test("leaderboard surfaces non-highsec risk through accessible icon chips", () => {
  assert.match(flagsJs, /function riskFlag/);
  assert.match(flagsJs, /const flagIcons\s*=\s*\{/);
  assert.match(flagsJs, /LOW_VOLUME:\s*"bar-chart"/);
  assert.match(flagsJs, /RISK_LOWSEC:\s*"triangle-alert"/);
  assert.match(flagsJs, /RISK_NULLSEC:\s*"shield-alert"/);
  assert.doesNotMatch(flagsJs, /RISK_WORMHOLE/);
  assert.match(flagsJs, /function iconChip/);
  assert.match(flagsJs, /setAttribute\("aria-label"/);
  assert.doesNotMatch(flagsJs, /HIGHSEC:\s*"H"/);
  assert.doesNotMatch(flagsJs, /LOWSEC:\s*"L"/);
  assert.doesNotMatch(flagsJs, /NULLSEC:\s*"N"/);
  assert.match(flagsJs, /tier\s*===\s*"WORMHOLE"\s*\?\s*"NULLSEC"\s*:\s*tier/);
  assert.match(flagsJs, /if\s*\(tier\s*===\s*"HIGHSEC"\)\s*return null/);
});

test("leaderboard surfaces cargo volume through heavy flag chips", () => {
  assert.match(appJs, /cargoFlag/);
  assert.match(flagsJs, /HEAVY:\s*"package"/);
  assert.match(flagsJs, /VERY_HEAVY:\s*"package"/);
  assert.match(flagsJs, /HEAVY:\s*"Heavy cargo"/);
  assert.match(flagsJs, /VERY_HEAVY:\s*"Very heavy cargo"/);
});

test("filter console exposes reset and space risk ribbon controls", () => {
  assert.match(html, /id="toggleFilters"/);
  assert.match(html, /aria-controls="filtersPanel"/);
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /aria-label="Collapse filters"/);
  assert.match(appJs, /function setFilterPanelCollapsed/);
  assert.match(appJs, /filters-collapsed/);
  assert.match(appJs, /setAttribute\("aria-label",\s*collapsed \? "Show filters" : "Collapse filters"\)/);
  assert.match(appJs, /const filtersCollapsedKey = "filtersCollapsed";/);
  assert.match(appJs, /localStorage\.setItem\(filtersCollapsedKey, String\(collapsed\)\)/);
  assert.match(html, /id="resetFilters"/);
  assert.match(html, /class="[^"]*\bfilters-head\b/);
  assert.match(html, /<span class="field-label"[^>]*>Space<\/span>/);
  assert.match(html, /<input id="maxRiskTier" name="maxRiskTier" type="hidden" value="NULLSEC" data-default-value="NULLSEC" \/>/);
  assert.match(html, /class="[^"]*\brisk-tier-filter\b/);
  assert.match(html, /data-risk-filter="HIGHSEC"[^>]*aria-label="Highsec access"/);
  assert.match(html, /data-risk-filter="NULLSEC"[^>]*aria-label="All access"/);
  assert.doesNotMatch(html, /data-risk-filter="LOWSEC"/);
  assert.doesNotMatch(html, /data-risk-filter="WORMHOLE"/);
  assert.doesNotMatch(html, /aria-label="Highsec and lowsec"/);
  assert.match(html, /class="[^"]*\btier-icon\b/);
  assert.match(appJs, /resetFilters/);
  assert.match(appJs, /syncRiskTierFilter/);
});

test("ranking filters expose a three-way valuation basis control", () => {
  assert.match(html, /<span class="field-label" title="Choose which market exit path drives ISK\/LP, ISK\/hr, and default ranking\.">Valuation<\/span>/);
  assert.match(html, /<input id="basis" name="basis" type="hidden" value="best" data-default-value="best" \/>/);
  assert.match(html, /data-basis-filter="instantSell"[^>]*aria-label="Buy-order valuation"/);
  assert.match(html, /data-basis-filter="patientSell"[^>]*aria-label="Sell-order valuation"/);
  assert.match(html, /data-basis-filter="best"[^>]*aria-label="Highest valuation"/);
  assert.match(html, /data-basis-filter="best"[\s\S]*?<span>Highest<\/span>/);
  assert.match(appJs, /"basis"/);
  assert.match(appJs, /function syncBasisFilter/);
});

test("filter toggle lives beside the filter panel instead of in the topbar", () => {
  const topbarBlock = htmlBlock(/<header class="topbar">[\s\S]*?<\/header>/);
  const workstationOpen = html.match(/<main class="workstation">[\s\S]*?<section class="results"[^>]*>/);
  assert.ok(workstationOpen, "Missing workstation opening block");
  const workstationBlock = workstationOpen[0];

  assert.doesNotMatch(topbarBlock, /id="toggleFilters"/);
  assert.match(workstationBlock, /<div class="filters-anchor">/);
  assert.match(workstationBlock, /<aside id="filtersPanel" class="[^"]*\bfilters\b/);
  assert.match(workstationBlock, /<button id="toggleFilters" class="[^"]*\bfilter-edge-toggle\b/);
  assert.ok(
    workstationBlock.indexOf('id="filtersPanel"') < workstationBlock.indexOf('id="toggleFilters"'),
    "Toggle should follow the filter panel so it can sit on the panel edge"
  );
});

test("filter panel no longer exposes max standing", () => {
  assert.doesNotMatch(html, /id="maxStanding"/);
  assert.doesNotMatch(html, /Max standing/);
  assert.doesNotMatch(appJs, /"maxStanding"/);
});

test("space risk hidden input keeps nullsec as the stable serialization default", () => {
  assert.match(html, /<input id="maxRiskTier" name="maxRiskTier" type="hidden" value="NULLSEC" data-default-value="NULLSEC" \/>/);
  assert.match(appJs, /function controlDefaultValue/);
  assert.match(appJs, /dataset\.defaultValue/);
});

test("space risk ribbon fills the sidebar with visible labels", () => {
  const block = htmlBlock(/<div class="risk-tier-filter"[\s\S]*?<\/div>/);

  for (const label of ["Highsec access", "All access"]) {
    assert.match(block, new RegExp(`aria-label="${label}"`));
  }
  assert.match(block, /data-risk-filter="HIGHSEC"[\s\S]*<span>Highsec<\/span>/);
  assert.match(block, /data-risk-filter="NULLSEC"[\s\S]*<span>All<\/span>/);
  assert.doesNotMatch(block, />\s*Lowsec\s*</);
  assert.doesNotMatch(block, />\s*Nullsec\s*</);
  assert.match(block, /title="Only show highsec-accessible LP stores\."/);
  assert.match(block, /title="Show all LP stores regardless of access risk\."/);
});

test("filter console keeps level 5 missions as a ribbon control", () => {
  assert.match(html, /<span class="field-label"[^>]*>Level 5 Missions<\/span>/);
  assert.match(html, /<input id="level5Missions" name="level5Missions" type="hidden" value="show" data-default-value="show" \/>/);
  assert.match(html, /class="[^"]*\blevel5-missions-filter\b/);
  assert.match(html, /data-level5-filter="only"[^>]*aria-label="Only level 5 mission corporations"/);
  assert.match(html, /data-level5-filter="hide"[^>]*aria-label="Hide level 5 mission corporations"/);
  assert.match(html, /data-level5-filter="show"[^>]*aria-label="Show all corporations regardless of level 5 missions"/);
  assert.match(appJs, /"level5Missions"/);
  assert.match(appJs, /syncLevel5MissionFilter/);
});

test("level 5 missions hidden input keeps show as the stable serialization default", () => {
  assert.match(html, /<input id="level5Missions" name="level5Missions" type="hidden" value="show" data-default-value="show" \/>/);
  assert.match(appJs, /function controlDefaultValue/);
  assert.match(appJs, /dataset\.defaultValue/);
});

test("quality filters are visible labeled buttons backed by hidden checkbox state", () => {
  const block = htmlBlock(/<section class="filter-group quality-filters">[\s\S]*?<\/section>/);

  assert.match(block, /<h2>Quality<\/h2>/);
  assert.doesNotMatch(block, /<details/);
  assert.doesNotMatch(block, /class="[^"]*\bcheck-list\b/);
  assert.match(block, /class="[^"]*\bquality-state-inputs\b/);
  assert.match(block, /class="[^"]*\bquality-toggle-grid\b/);
  assert.match(block, /role="group" aria-label="Quality filters"/);
  for (const id of [
    "jita44Only",
    "hideSuspicious",
    "hideVanity",
    "hideNoSecurity",
    "standardLpOnly",
    "showDuplicateStores"
  ]) {
    assert.match(block, new RegExp(`<input id="${id}" name="${id}" type="checkbox"[^>]*hidden`), id);
    assert.match(block, new RegExp(`data-quality-toggle="${id}"`), id);
  }
  for (const [id, label] of new Map([
    ["jita44Only", "Jita"],
    ["hideSuspicious", "No warns"],
    ["hideVanity", "No vanity"],
    ["hideNoSecurity", "Sec L4\\+"],
    ["standardLpOnly", "Standard LP only"],
    ["showDuplicateStores", "Dupes"]
  ])) {
    assert.match(block, new RegExp(`data-quality-toggle="${id}"[\\s\\S]*?<span class="quality-label">${label}<\\/span>`), id);
  }
  assert.match(block, /<input id="hideVanity" name="hideVanity" type="checkbox" checked hidden \/>/);
  assert.match(block, /data-quality-toggle="hideVanity"[^>]*aria-label="Hide vanity"[^>]*aria-pressed="true"/);
  assert.match(block, /<input id="hideSuspicious" name="hideSuspicious" type="checkbox" checked hidden \/>/);
  assert.match(block, /data-quality-toggle="hideSuspicious"[^>]*aria-label="Hide suspicious"[^>]*aria-pressed="true"/);
  assert.match(block, /<input id="hideNoSecurity" name="hideNoSecurity" type="checkbox" hidden \/>/);
  assert.match(block, /data-quality-toggle="hideNoSecurity"[^>]*aria-label="Security L4\+ only"[^>]*aria-pressed="false"/);
  assert.match(appJs, /syncQualityToggleButtons/);
  assert.match(appJs, /data-quality-toggle/);
  assert.match(appJs, /dataset\.qualityToggle/);
});

test("quality filters expose a checked vanity exclusion control", () => {
  assert.match(html, /<input id="hideVanity" name="hideVanity" type="checkbox" checked hidden \/>/);
  assert.match(html, /data-quality-toggle="hideVanity"[^>]*aria-label="Hide vanity"/);
  assert.match(appJs, /"hideVanity"/);
  assert.match(flagsJs, /function vanityFlag/);
  assert.match(flagsJs, /VANITY:\s*"sparkles"/);
});

test("quality filters expose an optional level 4 or 5 Security agent control", () => {
  assert.match(html, /<input id="hideNoSecurity" name="hideNoSecurity" type="checkbox" hidden \/>/);
  assert.match(html, /data-quality-toggle="hideNoSecurity"[^>]*aria-label="Security L4\+ only"/);
  assert.match(appJs, /"hideNoSecurity"/);
});

test("Standard LP only is optional and the FW and Special switches are gone", () => {
  assert.match(html, /<input id="standardLpOnly" name="standardLpOnly" type="checkbox" hidden \/>/);
  assert.match(html, /data-quality-toggle="standardLpOnly"[^>]*aria-label="Standard LP only"[^>]*aria-pressed="false"/);
  assert.match(appJs, /"standardLpOnly"/);
  assert.doesNotMatch(html, /includeSpecial|includeFW/);
  assert.doesNotMatch(appJs, /includeFW/);
});

test("quality filters expose an opt-in Jita-priced rows control", () => {
  assert.match(html, /<input id="jita44Only" name="jita44Only" type="checkbox" hidden \/>/);
  assert.match(html, /data-quality-toggle="jita44Only"[^>]*aria-label="Jita-priced only"/);
});

test("quality filters expose BPC rows as a four-position ribbon control defaulting to none", () => {
  const block = htmlBlock(/<section class="filter-group quality-filters">[\s\S]*?<\/section>/);

  assert.doesNotMatch(html, /includeManufacturedBpc/);
  assert.match(block, /<span class="field-label"[^>]*>BPC<\/span>/);
  assert.match(block, /<input id="bpc" name="bpc" type="hidden" value="none" data-default-value="none" \/>/);
  assert.match(block, /class="[^"]*\bbpc-filter\b/);
  assert.match(block, /role="group" aria-label="Blueprint copy rows"/);
  assert.match(block, /data-bpc-filter="none"[^>]*aria-label="Hide blueprint copy rows"[^>]*aria-pressed="true"/);
  assert.match(block, /data-bpc-filter="sell"[^>]*aria-label="Show blueprint sell rows"[^>]*aria-pressed="false"/);
  assert.match(block, /data-bpc-filter="manufacture"[^>]*aria-label="Show blueprint manufacture rows"[^>]*aria-pressed="false"/);
  assert.match(block, /data-bpc-filter="all"[^>]*aria-label="Show all blueprint rows"[^>]*aria-pressed="false"/);
  assert.match(block, /data-bpc-filter="manufacture"[\s\S]*?<span>Build<\/span>/);
  assert.match(appJs, /"bpc"/);
  assert.match(appJs, /syncBpcFilter/);
  assert.match(appJs, /dataset\.bpcFilter/);
});

test("quality filters no longer expose a level 5 agent checkbox", () => {
  const block = htmlBlock(/<section class="filter-group quality-filters">[\s\S]*?<\/section>/);

  assert.doesNotMatch(block, /id="hasLevel5Agent"/);
  assert.doesNotMatch(block, /Level 5 agents/);
  assert.match(html, /Level 5 Missions/);
});

test("leaderboard shows skeleton rows and reuses session-cached responses while fetching", () => {
  assert.match(appJs, /function renderLoadingRows/);
  assert.match(appJs, /const rowsCachePrefix = "eve-lp-offers:v8:"/);
  assert.match(appJs, /const storage = window\.sessionStorage;/);
  assert.match(appJs, /await loadCachedThenNetwork\(\{\s*cache: rowCache,/);
  assert.match(appJs, /if \(cachedRows\) \{\s*showRows\(cachedRows\);\s*\} else \{\s*renderLoadingRows\(\);/);
});

test("leaderboard guards offer rows from API with Array.isArray", () => {
  assert.doesNotMatch(appJs, /function normalizeOfferRow/);
  assert.doesNotMatch(appJs, /avg_daily_volume_30d/);
  assert.match(appJs, /avg_daily_volume_28d/);
  assert.match(appJs, /return Array\.isArray\(data\.rows\)\s*\?\s*data\.rows\s*:\s*\[\]/);
  assert.match(appJs, /renderRows\(rows\)/);
  assert.match(appJs, /parse: rowsFromBody,/);
});

test("leaderboard exposes a refresh state for cached filter changes", () => {
  assert.match(html, /<span id="resultsLoadingState" class="loading-state" hidden>Updating<\/span>/);
  assert.match(htmlBlock(/<header class="topbar">[\s\S]*?<\/header>/), /id="resultsLoadingState"/);
  assert.doesNotMatch(html, /id="refresh"/);
  assert.match(appJs, /function setRowsLoading/);
  assert.match(appJs, /setRowsLoading\(true,\s*\{\s*cached:\s*Boolean\(cachedRows\)\s*\}\)/);
  assert.match(appJs, /results\?\.classList\.toggle\("is-refreshing",\s*loading\)/);
  assert.match(appJs, /tableWrap\?\.setAttribute\("aria-busy",\s*String\(loading\)\)/);
});

test("leaderboard ignores stale filter responses", () => {
  assert.match(appJs, /let rowsRequestSeq\s*=\s*0/);
  assert.match(appJs, /const requestSeq\s*=\s*\+\+rowsRequestSeq/);
  assert.match(appJs, /function isCurrentRowsRequest/);
  // loadCachedThenNetwork drops a superseded load's rows and errors (frontend-ui.test.ts).
  assert.match(appJs, /const isCurrent = \(\) => isCurrentRowsRequest\(requestSeq\);/);
  assert.match(rowCacheJs, /if \(!isCurrent\(\)\) return "superseded";/);
});

test("initial leaderboard loads do not block the browser page load event", () => {
  assert.match(appJs, /void Promise\.allSettled\(/);
  assert.doesNotMatch(appJs, /await Promise\.allSettled\(/);
});

test("space risk buttons start row refresh without debounce", () => {
  assert.match(
    appJs,
    /for \(const button of document\.querySelectorAll\("\[data-risk-filter\]"\)\) \{[\s\S]*syncRiskTierFilter\(\);\s*loadRows\(\)\.catch\(renderLoadError\);/
  );
  assert.doesNotMatch(appJs, /data-risk-filter[\s\S]{0,250}debouncedLoad\(\)/);
});

test("load failure row renders error messages as text content", () => {
  assert.match(appJs, /function renderLoadError/);
  assert.match(appJs, /messageCell\.textContent\s*=/);
  assert.doesNotMatch(appJs, /\$\(?.*rows.*\)?\.innerHTML\s*=\s*`<tr><td colspan="13" class="error">\$\{error\.message\}/);
});

test("leaderboard warns users when the API rate limit is hit", () => {
  assert.match(sharedDiagnosticsJs, /function apiErrorMessage/);
  assert.match(sharedDiagnosticsJs, /error\?\.status\s*===\s*429/);
  assert.match(sharedDiagnosticsJs, /rate-limited/i);
  assert.match(sharedDiagnosticsJs, /Retry-After/);
  assert.doesNotMatch(sharedDiagnosticsJs, /Request ID:/);
  assert.match(diagnosticsJs, /export \* from "\/shared\/diagnostics\.js/);
  assert.match(appJs, /messageCell\.textContent\s*=\s*apiErrorMessage\(error\)/);
});

test("numeric table values expose semantic tone classes", () => {
  for (const className of ["value-lp", "value-cost", "value-instant", "value-patient", "value-roi", "value-volume"]) {
    assert.match(html, new RegExp(`class="[^"]*\\b${className}\\b`));
  }
});

test("detail drawer lists every build material with its quantity and cost", () => {
  assert.match(detailDrawerJs, /detailSectionTitle/);
  assert.match(detailDrawerJs, /build: \(\) => buildSection\(summary\.buildMaterials\),/);
  // One line for each material, from the same items the server sends (all of them), with the
  // unpriced and thin-depth chips renderDetailList adds; the total under the list.
  assert.match(detailDrawerJs, /const list = renderDetailList\(materials, materialLineHtml\);\n\s*list\.classList\.add\("material-list"\);/);
  assert.match(detailDrawerJs, /<span>Materials total<\/span><span>\$\{costTotal\(materials\.totalCost, materials\.unpriced\)\}<\/span>/);
  assert.match(detailDrawerJs, /detailSectionTitle\("Build \/ materials", `\$\{numericFormat\.format\(materials\.total\)\} total`\)/);
  // An offer that is not built has no build block: a drawer is made of the blocks that have
  // something in them, and those share its whole width.
  assert.match(detailDrawerJs, /if \(summary\.sourceOrders\.total > 0\) keys\.push\("orders"\);/);
  assert.match(detailDrawerJs, /if \(summary\.requiredItems\.total > 0\) keys\.push\("required"\);/);
  assert.match(detailDrawerJs, /if \(summary\.buildMaterials\.total > 0\) keys\.push\("build"\);/);
  assert.match(
    detailDrawerJs,
    /const keys = drawerBlockKeys\(summary, row\);\n[^\n]*\n\s*detail\.style\.setProperty\("--detail-cols", drawerColumns\(keys\)\);\n\s*detail\.append\(\.\.\.keys\.map\(\(key\) => build\[key\]\(\)\)\);/
  );
  assert.doesNotMatch(detailDrawerJs, /No build materials|detail-empty/);
  // Both shopping lists get the button that copies them for the Multibuy window.
  assert.match(detailDrawerJs, /multibuyButton\(required, "the required items"\)/);
  assert.match(detailDrawerJs, /multibuyButton\(materials, "the build materials"\)/);
  assert.match(detailDrawerJs, /await navigator\.clipboard\.writeText\(text\);/);
  // A browser with no clipboard to write to gets no button, not one that fails.
  assert.match(detailDrawerJs, /if \(text === null \|\| typeof navigator\.clipboard\?\.writeText !== "function"\) return null;/);
  // The names joined by commas are no longer what the drawer shows.
  assert.doesNotMatch(detailDrawerJs, /buildMaterials\.names|materials\.names|material-summary"/);
  assert.doesNotMatch(detailDrawerJs, /showRemaining:\s*false/);
});

test("diagnostics exports escapeHtml that escapes HTML special characters", () => {
  // escapeHtml is defined once in /shared/utils.js and re-exported from lp/diagnostics.js
  // so the lp modules keep importing it from ./diagnostics.js unchanged.
  assert.match(diagnosticsJs, /export \{[^}]*escapeHtml[^}]*\} from "\/shared\/utils\.js"/);
  assert.match(sharedUtilsJs, /export function escapeHtml/);
  assert.match(sharedUtilsJs, /replaceAll\("&",\s*"&amp;"\)/);
  assert.match(sharedUtilsJs, /replaceAll\("<",\s*"&lt;"\)/);
  assert.match(sharedUtilsJs, /replaceAll\(">",\s*"&gt;"\)/);
});

test("agents app escapes quotes in values it interpolates into title attributes", () => {
  const agentsAppJs = fs.readFileSync(path.resolve("web/agents/app.js"), "utf8");
  // A DOM textContent -> innerHTML round-trip leaves " and ' unescaped, which breaks out of
  // title="..."; the agents app uses the shared escapeHtml instead.
  assert.match(agentsAppJs, /import \{[^}]*\bescapeHtml\b[^}]*\} from "\/shared\/utils\.js"/);
  assert.doesNotMatch(agentsAppJs, /function escapeText/);
  assert.doesNotMatch(agentsAppJs, /\.textContent = value/);
  // A hub's name goes into the title and the spoken label of its row, a station's name into the
  // button that copies it: each is escaped before it is interpolated.
  assert.match(agentsAppJs, /const label = escapeHtml\(group\.label\);/);
  assert.match(agentsAppJs, /title="\$\{label\}" aria-label="\$\{said\}"/);
  assert.match(agentsAppJs, /data-copy="\$\{escapeHtml\(name\)\}"/);
  assert.match(agentsAppJs, /aria-label="\$\{escapeHtml\(`Copy the name \$\{name\}`\)\}"/);
  assert.match(agentsAppJs, /title="\$\{escapeHtml\(mapTitle\)\}"/);
  assert.match(sharedUtilsJs, /replaceAll\('"',\s*"&quot;"\)/);
  assert.match(sharedUtilsJs, /replaceAll\("'",\s*"&#39;"\)/);
});

test("detail-drawer.js imports and uses escapeHtml for SDE item names and store names in innerHTML", () => {
  assert.match(detailDrawerJs, /import \{[^}]*escapeHtml[^}]*\} from "\.\/diagnostics\.js"/);
  assert.match(detailDrawerJs, /escapeHtml\(item\.name\)/);
  assert.match(detailDrawerJs, /escapeHtml\(summary\.store\.corpName\)/);
  assert.match(detailDrawerJs, /escapeHtml\(summary\.store\.station\)/);
  assert.match(detailDrawerJs, /escapeHtml\(summary\.store\.system\)/);
});

test("detail drawer says unknown only for a cost group marked unpriced, and keeps - ISK for an absent value", () => {
  assert.match(detailDrawerJs, /function costTotal\(value, unpriced\) \{\s*return unpriced \? "unknown" : `\$\{compact\(value\)\} ISK`;\s*\}/);
  assert.match(detailDrawerJs, /const capitalUnpriced = Boolean\(summary\.requiredItems\.unpriced \|\| summary\.buildMaterials\.unpriced\);/);
  assert.match(detailDrawerJs, /costTotal\(summary\.store\.capitalRequired, capitalUnpriced\)/);
  assert.match(detailDrawerJs, /costTotal\(materials\.totalCost, materials\.unpriced\)/);
  // No other path prints "unknown" for a null value.
  assert.equal(detailDrawerJs.match(/"unknown"/g)?.length, 1);
});

test("corpSearch fires only a single debounced load path, not doubled via controls loop", () => {
  const controlsArrayMatch = appJs.match(/const controls\s*=\s*\[[\s\S]*?\]/);
  assert.ok(controlsArrayMatch, "controls array not found");
  assert.doesNotMatch(controlsArrayMatch[0], /"corpSearch"/);
  assert.match(appJs, /\$\("corpSearch"\)\?\.addEventListener\("input"/);
  assert.match(appJs, /\$\("corpSearch"\)\?\.addEventListener\("change"/);
});

test("flag chips expand on tap into their label with a methodology link", () => {
  assert.match(flagsJs, /span\.setAttribute\("role", "button"\)/);
  assert.match(flagsJs, /text\.className = "flag-label"/);
  assert.match(flagsJs, /link\.className = "flag-doc-link"/);
  assert.match(flagsJs, /\/lp\/about\.html#quality-flags/);
  assert.match(flagsJs, /\/lp\/about\.html#risk-and-access/);
  assert.match(flagsJs, /span\.classList\.toggle\("open"\)/);
  assert.match(flagsJs, /span\.setAttribute\("aria-expanded", String\(open\)\)/);
});

test("methodology page exposes a TOC and section anchors for deep links", () => {
  assert.match(aboutHtml, /<nav class="methodology-toc"/);
  for (const id of [
    "what-this-tool-ranks",
    "data-sources",
    "refresh-cadence",
    "core-calculation",
    "fees-and-skills",
    "depth-walking",
    "patient-fill-realism",
    "bpc-manufacturing",
    "risk-and-access",
    "quality-flags",
    "search-and-grouping",
    "frontend-diagnostics",
    "api-and-health",
    "known-limitations"
  ]) {
    assert.match(aboutHtml, new RegExp(`<h2 id="${id}"`), `missing section anchor #${id}`);
    assert.match(aboutHtml, new RegExp(`<a href="#${id}"`), `missing TOC link to #${id}`);
  }
});

test("realistic patient toggle and Advanced Broker Relations filter are URL-backed", () => {
  assert.match(html, /<input id="realisticPatient" name="realisticPatient" type="checkbox" hidden \/>/);
  assert.match(html, /data-quality-toggle="realisticPatient"/);
  assert.match(html, /<input id="advBro" name="advBro" type="number" min="0" max="5"/);
  const controlsArrayMatch = appJs.match(/const controls\s*=\s*\[[\s\S]*?\]/);
  assert.ok(controlsArrayMatch, "controls array not found");
  assert.match(controlsArrayMatch[0], /"realisticPatient"/);
  assert.match(controlsArrayMatch[0], /"advBro"/);
});

test("detail drawer surfaces the estimated sell-order time", () => {
  assert.match(detailDrawerJs, /function fillEstimateText\(row\)/);
  assert.match(detailDrawerJs, /function fillEstimateTitle\(row\)/);
  assert.match(detailDrawerJs, /`Sells in \$\{fillDurationLabel\(days\)\} as a sell order`/);
  assert.match(detailDrawerJs, /fillEstimate\.title = fillEstimateTitle\(row\);/);
  assert.doesNotMatch(detailDrawerJs, /Est\. patient fill/);
  assert.match(detailDrawerJs, /fillEstimate\.className = "fill-estimate"/);
  assert.match(detailDrawerJs, /row\?\.days_to_fill/);
  assert.match(detailDrawerJs, /row\?\.fill_queue_ahead/);
});

test("the methodology, the ISK budget tooltip and the drawer value a sell-order listing at the cheapest ask", () => {
  // The INSUFFICIENT_DEPTH rule names the legs that walk the book, and the listing is not one of them.
  const depthRow = aboutHtml.match(/<code>INSUFFICIENT_DEPTH<\/code><\/td><td data-label="Rule">([^<]*)</)?.[1] ?? "";
  assert.match(depthRow, /buy-order sale, a required input or a build material/);
  assert.match(depthRow, /A sell-order listing is valued at the cheapest ask and takes no orders, so it is never short\./);
  assert.doesNotMatch(aboutHtml, /sell-order listing prices it at the cheapest listed ask/);
  assert.match(aboutHtml, /every unit is valued at the cheapest ask/);
  assert.match(aboutHtml, /queue_ahead {2}= sell-book units listed at or below the cheapest ask \(the listing price\)/);
  // No fill estimate for a product with no ask, and the drawer reason it gives.
  assert.match(aboutHtml, /A product with no sell order and no contract ask gets none either, because it has no price to list at; the drawer then reads "No sell-order estimate \(no sell orders\)"\./);
  assert.doesNotMatch(aboutHtml, /volume-weighted list price|walked list price/);
  const budgetTitle = html.match(/<input id="iskBudget"[^>]*title="([^"]*)"/)?.[1] ?? "";
  assert.match(budgetTitle, /buy-order sale, required input or build material needs more than the saved top 50 orders/);
  assert.match(budgetTitle, /A sell-order listing is valued at the cheapest ask and never gets that flag\./);
  assert.match(detailDrawerJs, /Estimate for a sell order of the primary output placed at the cheapest ask\./);
  assert.doesNotMatch(detailDrawerJs, /walked list price/);
});

test("the filter panel keeps four controls in view and folds the rest behind Advanced", () => {
  const inView = htmlBlock(/<section class="filter-group">\s*<label>\s*Search item[\s\S]*?<\/section>/);
  for (const id of ["search", "corpSearch", "maxRiskTier", "basis"]) {
    assert.match(inView, new RegExp(`id="${id}"`), id);
  }
  assert.doesNotMatch(inView, /id="level5Missions"/);

  const advanced = htmlBlock(/<details id="advancedFilters" class="advanced-filters">[\s\S]*?<\/details>/);
  // Closed in the markup: it opens only where this browser left it open.
  assert.doesNotMatch(advanced, /<details[^>]*\sopen/);
  for (const id of [
    "level5Missions",
    "runs",
    "maxM3",
    "lpBudget",
    "iskBudget",
    "lpPerHour",
    "minVolume",
    "minLpPerDay",
    "jita44Only",
    "hideSuspicious",
    "hideVanity",
    "hideNoSecurity",
    "standardLpOnly",
    "showDuplicateStores",
    "realisticPatient",
    "bpc",
    "acc",
    "bro",
    "advBro",
    "factionStand",
    "corpStand"
  ]) {
    assert.match(advanced, new RegExp(`id="${id}"`), id);
  }
  for (const id of ["search", "corp", "faction", "maxRiskTier", "basis"]) {
    assert.doesNotMatch(advanced, new RegExp(`id="${id}"`), id);
  }
  // The count of folded controls that are off their defaults, empty until the script fills it.
  assert.match(advanced, /<span id="advancedChanged" class="advanced-changed" hidden><\/span>/);
  assert.match(appJs, /if \(!input \|\| !details\.contains\(input\)\) continue;/);
  assert.match(appJs, /badge\.textContent = changed === 0 \? "" : `\$\{changed\} changed`;/);
  // Every load refreshes it, with the URL.
  assert.match(appJs, /updateSortHeaders\(\);\s*syncAdvancedChanged\(\);/);
  assert.match(appJs, /details\.open = readSetting\(advancedFiltersOpenKey\) === "1";/);
});

test("the table shows ten columns to a new visitor and the Columns menu offers the rest", () => {
  // A header and its body cells carry the same key, in table order.
  const headerKeys = [...htmlBlock(/<thead>[\s\S]*?<\/thead>/).matchAll(/<th data-col="([^"]+)"/g)].map((match) => match[1]);
  const cellKeys = [...htmlBlock(/<template id="rowTemplate">[\s\S]*?<\/template>/).matchAll(/<td data-cell="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(headerKeys, tableColumnKeys);
  assert.deepEqual(cellKeys, tableColumnKeys);

  // The markup hides the default columns before the script runs, and the menu has one box
  // for every column that can be hidden.
  assert.match(html, new RegExp(`<html lang="en" data-hidden-cols="${defaultHiddenColumns.join(" ")}">`));
  const toggleKeys = [...html.matchAll(/data-column-toggle="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(toggleKeys, optionalColumnKeys);
  assert.match(html, /<button id="showAllColumns" type="button"/);
  assert.match(html, /<button id="resetColumns" type="button"/);

  // One hide rule for each of those columns, on desktop only: a phone card picks its own cells.
  const styleCss = fs.readFileSync(path.resolve("web/lp/style.css"), "utf8");
  const hideRule = styleCss.match(/@media \(min-width: 701px\) \{\s*\[data-hidden-cols[\s\S]*?display: none;\s*\}\s*\}/)?.[0] ?? "";
  for (const key of optionalColumnKeys) {
    assert.ok(hideRule.includes(`[data-hidden-cols~="${key}"] :is(th[data-col="${key}"], td[data-cell="${key}"])`), key);
  }
  assert.doesNotMatch(mobileCss, /data-hidden-cols/);
  assert.match(mobileCss, /\.column-menu\s*\{\s*display:\s*none/);

  // A full-width cell spans the columns that are shown, and a skeleton cell carries its
  // column key so a hidden column has no skeleton bar.
  assert.match(appJs, /document\.documentElement\.dataset\.hiddenCols = hidden\.join\(" "\);/);
  assert.match(appJs, /for \(const cell of \$\("rows"\)\.querySelectorAll\("td\[colspan\]"\)\) cell\.colSpan = span;/);
  assert.match(appJs, /detailRow\.firstElementChild\.colSpan = columnSpan;/);
  assert.match(appJs, /messageCell\.colSpan = visibleColumnCount\(hiddenColumns\);/);
  assert.match(appJs, /tableColumnKeys\.map\(\(key, index\) => `<td data-cell="\$\{key\}">/);
  // The ISK/LP cell's tooltip gives both values while the Buy and Sell columns are hidden.
  assert.match(appJs, /cells\.iskPerLp\.title = iskPerLpTitle\(row\);/);
});

test("ISK/hour column blanks rows without an hourly rate and marks capped figures, each with a tooltip", () => {
  // The case comes from the model at the LP/hour rate in the box (ui-model.js iskPerHourState).
  assert.match(appJs, /const lpPerHour = effectiveLpPerHour\(\$\("lpPerHour"\)\?\.value\);/);
  assert.match(appJs, /const hourState = iskPerHourState\(row, lpPerHour\);/);
  assert.match(appJs, /cells\.iskHour\.textContent = hourState === "contract" \|\| hourState === "noVolume" \? "—" : isk\(row\.isk_per_hour\);/);
  assert.match(appJs, /cells\.iskHour\.title = iskPerHourTitle\(row, hourState, lpPerHour\);/);
  assert.match(appJs, /no sustainable hourly rate exists/i);
  assert.match(appJs, /No hourly rate: the output has no market volume in the last 28 days\./);
  assert.match(appJs, /Capped by sales\. The market takes the output of about \$\{isk\(row\.sellable_lp_per_day\)\} LP a day \(\$\{share\}\), less than one hour at/);
  // The share behind that LP a day: measured from trade prices when the row carries one, half otherwise.
  assert.match(appJs, /isNoValue\(row\.sell_order_share\) \|\| isNoValue\(row\.sellable_volume_share\)\s+\? "assumed half of the 28-day daily volume"/);
  assert.match(appJs, /`\$\{Math\.round\(row\.sellable_volume_share \* 100\)\}% of the 28-day daily volume, measured from trade prices`/);
  assert.doesNotMatch(appJs, /half the 28-day daily volume/);
  // A capped figure is grey on the desktop table and labelled on a phone card, which has no tooltip.
  assert.match(appJs, /if \(hourState === "capped"\) \{\s*cells\.iskHour\.classList\.add\("is-capped"\);[\s\S]{0,120}cells\.iskHour\.dataset\.label = "ISK\/hr \(sales cap\)";/);
  const style = fs.readFileSync(path.resolve("web/lp/style.css"), "utf8");
  assert.match(style, /\.isk-hour\.is-capped\s*\{[^}]*color:\s*var\(--muted\);/);
  assert.match(html, /<td data-cell="iskHour" data-label="ISK\/hr" class="isk-hour value-instant"><\/td>/);
});

test("flag codes stay in sync across calc, frontend labels, and methodology", () => {
  const calcFlags = fs.readFileSync(path.resolve("server/src/calc/flags.ts"), "utf8");
  const calcCodes = [...new Set([...calcFlags.matchAll(/code:\s*"([A-Z_]+)"/g)].map((m) => m[1]))];
  assert.ok(calcCodes.length >= 7, "expected at least the seven market-quality flag codes in flags.ts");

  const namesBlock = flagsJs.match(/const flagNames = \{([\s\S]*?)\};/)?.[1] ?? "";
  const iconsBlock = flagsJs.match(/const flagIcons = \{([\s\S]*?)\};/)?.[1] ?? "";
  const frontendCodes = [...namesBlock.matchAll(/^\s*([A-Z_]+):/gm)].map((m) => m[1]);
  assert.ok(frontendCodes.length >= calcCodes.length, "flags.js flagNames block not found or too small");

  for (const code of calcCodes) {
    assert.ok(frontendCodes.includes(code), `${code} from flags.ts is missing in flags.js flagNames`);
  }
  for (const code of frontendCodes) {
    assert.match(iconsBlock, new RegExp(`\\b${code}:`), `${code} has no icon in flags.js flagIcons`);
    assert.ok(aboutHtml.includes(`<code>${code}</code>`), `${code} is not documented on the methodology page`);
  }
});

test("NO_SELL_ORDERS shows as a red 'No sell orders' chip with the no-price icon", () => {
  const namesBlock = flagsJs.match(/const flagNames = \{([\s\S]*?)\};/)?.[1] ?? "";
  const iconsBlock = flagsJs.match(/const flagIcons = \{([\s\S]*?)\};/)?.[1] ?? "";
  assert.match(namesBlock, /^\s*NO_SELL_ORDERS: "No sell orders",$/m);
  // The icon of UNPRICED_INPUT and of the drawer's no-ask line: a struck-out price tag.
  assert.match(iconsBlock, /^\s*NO_SELL_ORDERS: "tag-off",$/m);
  assert.match(aboutHtml, /<span class="chip flag strong" aria-hidden="true"><svg class="chip-icon" viewBox="0 0 24 24"><path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9-9-9Z" \/><path d="M7\.5 7\.5h\.01" \/><path d="M3 3l18 18" \/><\/svg><\/span><code>NO_SELL_ORDERS<\/code>/);
});

test("health status starts unknown and the page keeps the health chips refreshing", () => {
  const styleCss = fs.readFileSync(path.resolve("web/lp/style.css"), "utf8");
  assert.match(html, /<p id="statusLine" class="unknown">/);
  assert.match(styleCss, /#statusLine\.unknown::before\s*\{\s*background: var\(--subtle\);\s*box-shadow: none;\s*\}/);
  assert.match(appJs, /import \{ startHealthRefresh \} from "\.\/health-chips\.js";/);
  // The owner view (owner-view.js) only changes which /api/health fields the chips read.
  assert.match(appJs, /Promise\.allSettled\(\[loadCorpOptions\(\), startHealthRefresh\(\{ ownerView \}\)\]\)/);
});
