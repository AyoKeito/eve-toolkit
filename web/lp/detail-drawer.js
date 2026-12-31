import { escapeHtml } from "./diagnostics.js";
import { accessTierLabel, isNoValue, manualBuildSale, multibuyText, profitLedger, summarizeDetailDrawer } from "./ui-model.js";
import { compact, isk, iskPerLp, numericFormat, pctFormat, ratio, ratioFormat } from "./format.js";
import { iconChip } from "./flags.js";

// The expandable per-offer detail drawer: LP store facts, product/source/required/build
// breakdowns, the sell-order time estimate and the profit sum. summarizeDetailDrawer (ui-model)
// shapes the row into the grouped summary this renders.

// A required input or build material with no sell orders: the row carries UNPRICED_INPUT, and the
// chip's "?" opens the UNPRICED_INPUT row of the flag table (#flag-unpriced-input).
export const unpricedCostChip = { code: "UNPRICED_INPUT", severity: "strong", message: "No sell orders: cost unknown" };
// An output with no sell order and no contract ask: the row carries NO_SELL_ORDERS, and the chip's
// "?" opens the NO_SELL_ORDERS row of the flag table (#flag-no-sell-orders), which links to Depth Walking.
export const unpricedListingChip = {
  code: "NO_SELL_ORDERS",
  severity: "strong",
  message: "No sell orders: listing value unknown"
};

function renderDetailList(group, renderItem, options = {}) {
  const list = document.createElement("ul");
  list.className = "detail-list";
  for (const item of group.items) {
    const li = document.createElement("li");
    li.innerHTML = renderItem(item);
    if (item.unpriced) li.append(iconChip(options.unpricedChip ?? unpricedCostChip));
    else if (item.insufficientDepth) li.append(iconChip({ code: "INSUFFICIENT_DEPTH", severity: "strong" }));
    list.append(li);
  }
  if (options.showRemaining !== false && group.remaining > 0) {
    const li = document.createElement("li");
    li.className = "more-line";
    li.textContent = `+${group.remaining} more`;
    list.append(li);
  }
  return list;
}

// Required inputs / build materials with no sell orders have no price: say so instead of "0".
function costLine(item) {
  return item.unpriced ? "no sell orders" : `avg ${ratio(item.avgPrice)}`;
}

// Prints unknown only when a cost leg has no sell orders (the group is marked unpriced); a
// value that is merely absent keeps the usual "- ISK".
function costTotal(value, unpriced) {
  return unpriced ? "unknown" : `${compact(value)} ISK`;
}

function detailSectionTitle(title, countLabel) {
  return `<h3>${title}<span>${countLabel}</span></h3>`;
}

// "1 unit", "5 units": a quantity with its noun in the right form.
export function unitsLabel(quantity) {
  return `${isk(quantity)} ${quantity === 1 ? "unit" : "units"}`;
}

// A product line. A sell-order listing of an output with no sell orders has no value: say so instead of "- ISK".
export function productLineHtml(item) {
  const value = item.unpriced ? "no sell orders" : `${compact(item.totalValue)} ISK`;
  return `<strong>${escapeHtml(item.name)}</strong><span>${unitsLabel(item.quantity)} / ${value}</span>`;
}

// A required item: what the LP store takes besides LP and ISK, and what one costs on average.
export function requiredLineHtml(item) {
  return `<strong>${escapeHtml(item.name)}</strong><span>${unitsLabel(item.quantity)} / ${costLine(item)}</span>`;
}

// A build material: its name, how many the job takes, and what that many cost. The average
// price of one unit is the cost's tooltip. A material with no sell orders has no cost: say so.
export function materialLineHtml(item) {
  const priced = !item.unpriced && !isNoValue(item.totalValue);
  const cost = item.unpriced ? "no sell orders" : `${compact(item.totalValue)} ISK`;
  const each = priced && !isNoValue(item.avgPrice) ? ` title="avg ${ratio(item.avgPrice)} ISK each"` : "";
  return `<strong>${escapeHtml(item.name)}</strong><span class="qty">× ${isk(item.quantity)}</span><span class="cost"${each}>${cost}</span>`;
}

// Where a source order sits: the station by name. A player structure has no public name and
// an older body sent no names, so those show the id. Empty when the order names no place
// (an output priced from contracts).
export function orderPlace(item) {
  if (item.locationName) return item.locationName;
  if (isNoValue(item.locationId)) return "";
  return `${item.locationId >= 1_000_000_000_000 ? "Player structure" : "Station"} ${item.locationId}`;
}

// A source line. A buy-order sale lists the buy orders it fills. A sell-order listing takes no
// order: every unit is valued at the cheapest ask, and the line names the order it was read from.
// Three lines: the item, the quantity and price, and where the order is.
export function sourceOrderHtml(item) {
  const what = item.listing
    ? `${unitsLabel(item.quantity)} valued at the cheapest ask ${ratio(item.avgPrice)}`
    : `${isk(item.quantity)} @ ${ratio(item.avgPrice)}`;
  const place = orderPlace(item);
  const where = place ? `<span class="where">${escapeHtml(place)}</span>` : "";
  return `<strong>${escapeHtml(item.name)}</strong><span>${what}</span>${where}`;
}

// days_to_fill is null when the primary output has no 28-day volume to fill against, or no ask to
// list at. product_value_patient is null when any output has no ask. With one output that is the
// primary one; with history the missing ask must be the primary's. With several outputs and no
// history, only the primary's own listing line (unpriced, on the sell-order bases) says whether it
// has an ask, so without that line the reason names the missing history alone instead of guessing.
function noFillReason(row) {
  const volume = row?.avg_daily_volume_28d;
  const noHistory = isNoValue(volume) || !(volume > 0);
  const outputs = row?.detail_summary?.products?.total ?? row?.sales_targets?.length ?? 1;
  const primaryUnpriced = row?.detail_summary?.products?.items?.[0]?.unpriced === true || row?.sales_targets?.[0]?.walk?.ask === null;
  const noAsk = row?.product_value_patient === null && (outputs <= 1 || !noHistory || primaryUnpriced);
  if (noAsk && noHistory) return "no sell orders, no market history";
  return noAsk ? "no sell orders" : "no market history";
}

// How long a sell order takes to sell out, in the unit a person would say it in.
export function fillDurationLabel(days) {
  if (days < 1) return "under a day";
  if (days < 13.5) {
    const whole = Math.round(days);
    return `about ${whole} ${whole === 1 ? "day" : "days"}`;
  }
  if (days < 59.5) return `about ${Math.round(days / 7)} weeks`;
  if (days < 700) return `about ${Math.round(days / 30)} months`;
  return `about ${numericFormat.format(Math.round(days / 365))} years`;
}

// The drawer's one line on selling by sell order. The numbers behind it are in the line's
// tooltip (fillEstimateTitle).
export function fillEstimateText(row) {
  const days = row?.days_to_fill;
  if (isNoValue(days)) return `No sell-order estimate (${noFillReason(row)})`;
  return `Sells in ${fillDurationLabel(days)} as a sell order`;
}

const fillEstimateIntro = "Estimate for a sell order of the primary output placed at the cheapest ask.";

// The sum behind fillEstimateText: the units listed ahead, the daily rate they sell at and
// the days that gives. A part the row does not carry is left out.
export function fillEstimateTitle(row) {
  const days = row?.days_to_fill;
  if (isNoValue(days)) return `${fillEstimateIntro} It needs a sell order to price against and 28 days of market history.`;
  const parts = [fillEstimateIntro];
  const queue = row?.fill_queue_ahead;
  if (!isNoValue(queue)) {
    const ahead = Math.round(queue);
    parts.push(`${unitsLabel(ahead)} ${ahead === 1 ? "is" : "are"} already listed at or below that price and ${ahead === 1 ? "sells" : "sell"} first.`);
  }
  const volume = row?.avg_daily_volume_28d;
  if (!isNoValue(volume)) {
    // sell_order_share is the measured share of the volume bought from sell orders; a row
    // without one was estimated at half (server/src/calc/fill.ts fillTheta).
    const measured = !isNoValue(row?.sell_order_share);
    const rate = volume * (measured ? row.sell_order_share : 0.5);
    const rateLabel = rate >= 10 ? numericFormat.format(Math.round(rate)) : ratioFormat.format(rate);
    const share = measured
      ? `${Math.round(row.sell_order_share * 100)}% of the 28-day average daily volume, measured from trade prices`
      : "assumed half of the 28-day average daily volume";
    parts.push(`About ${rateLabel} a day are bought from sell orders (${share}).`);
  }
  const dayLabel = days < 10 ? ratioFormat.format(days) : numericFormat.format(Math.round(days));
  parts.push(`That gives ${dayLabel} days for those and your own units.`);
  return parts.join(" ");
}

// How many of the other stores are named before the rest fold behind "+N more". A list up
// to two longer than this is shown whole: folding two names away saves nothing.
const STORES_SHOWN = 6;

function storeLinkHtml(option) {
  const title = `${accessTierLabel(option.access_risk_tier)} access. Opens the mission hubs of ${option.corp_name}.`;
  return `<a href="/agents/?corp=${Number(option.corp_id) || ""}" title="${escapeHtml(title)}">${escapeHtml(option.corp_name)}</a>`;
}

// The other corporations whose LP store sells this same offer at the same price (a grouped
// row, marked "+N" in the table), each a link to that corporation's mission hubs. A row with
// no list of its stores (an ungrouped listing, an older body) keeps the bare count.
export function otherStoresHtml(summary, row) {
  const options = Array.isArray(row?.store_options) ? row.store_options : [];
  const others = options.filter((option) => option && Number(option.corp_id) !== Number(row?.corp_id));
  if (others.length === 0) {
    const count = summary.store.storeCount ?? 1;
    return count > 1 ? `<div><dt>Stores</dt><dd>${numericFormat.format(count)}</dd></div>` : "";
  }
  const links = others.map(storeLinkHtml);
  const shown = links.length > STORES_SHOWN + 2 ? STORES_SHOWN : links.length;
  const rest = links.slice(shown);
  const more = rest.length > 0 ? `<details class="more-stores"><summary>+${rest.length} more</summary>${rest.join(", ")}</details>` : "";
  return `<div><dt title="Other corporations whose LP store sells this same offer at the same price.">Also sold by</dt><dd class="store-links">${links.slice(0, shown).join(", ")}${more}</dd></div>`;
}

// The store block. Station and system are the corporation's headquarters, which can sit
// in nullsec while the store opens at a highsec station the corporation also owns, so they
// are labelled HQ and the row's practical access tier (access_risk_tier) sits beside them.
export function storeSectionHtml(summary, row) {
  const capitalUnpriced = Boolean(summary.requiredItems.unpriced || summary.buildMaterials.unpriced);
  return `
    <h3>LP store</h3>
    <p class="detail-primary">${escapeHtml(summary.store.corpName)}</p>
    <dl class="mini-dl">
      <div><dt title="Station of the corporation headquarters. The LP store also opens at other stations this corporation owns.">HQ station</dt><dd>${escapeHtml(summary.store.station)}</dd></div>
      <div><dt title="Solar system and security status of the corporation headquarters.">HQ system</dt><dd>${escapeHtml(summary.store.system)} ${summary.store.security === null ? "" : ratio(summary.store.security)}</dd></div>
      <div><dt title="Least-risk known station where this LP store can be reached; the Space filter and risk chips use this tier.">Access</dt><dd>${accessTierLabel(row?.access_risk_tier)}</dd></div>
      ${otherStoresHtml(summary, row)}
      <div><dt>Runs</dt><dd>${summary.store.runs ?? "-"}</dd></div>
      <div><dt>Capital</dt><dd>${costTotal(summary.store.capitalRequired, capitalUnpriced)}</dd></div>
      ${summary.store.jobCost > 0 ? `<div><dt>Job install</dt><dd>${compact(summary.store.jobCost)} ISK</dd></div>` : ""}
      <div><dt>Agents</dt><dd><a href="/agents/?corp=${Number(row?.corp_id) || ""}" title="Systems ranked by this corporation's mission agent density.">Find mission hubs</a></dd></div>
    </dl>
  `;
}

const ledgerTitles = {
  sale: "What the outputs sell for: into buy orders at once, or listed at the cheapest ask.",
  fees: "Sales tax on a sale into buy orders; sales tax and broker fee on a listing. A contract sale pays neither.",
  wait: "Realistic valuation: the expected relists of the listing and the wait for it to fill.",
  store: "The ISK the LP store charges with the LP.",
  required: "The items the LP store takes with the LP, bought from sell orders.",
  materials: "The materials of the manufacturing job, bought from sell orders.",
  job: "The manufacturing job installation fee.",
  net: "The lines above added up."
};

// The profit block: the sum behind the row's Buy and Sell ISK/LP, one column each. Null for a
// row without the fee amounts (profitLedger), which then has no such block.
export function profitSectionHtml(row, summary, sale = null) {
  const ledger = profitLedger(sale ? { ...row, ...sale } : row, summary);
  if (!ledger) return null;
  const lpLabel = ledger.lpCost === null ? "" : `${isk(ledger.lpCost)} LP`;
  const sellTitle = sale
    ? "Your price per finished unit, with the selected fees and no discount for waiting or relisting."
    : "Listed as a sell order at the cheapest ask, or sold by contract: the table's Sell column.";
  const cellHtml = (line, cell) => {
    const text = cell.unknown ? costTotal(null, true) : cell.value === null ? "-" : line.key === "ratio" ? iskPerLp(cell.value) : compact(cell.value);
    // A loss is red on both result lines; a gain is green on the net and the accent on the ratio.
    const tone = cell.value === null || (line.key !== "net" && line.key !== "ratio") ? "" : cell.value < 0 ? ' class="loss"' : line.key === "net" ? ' class="gain"' : "";
    return `<span role="cell"${tone}>${text}</span>`;
  };
  const lines = ledger.lines
    .map((line) => {
      let title = ledgerTitles[line.key];
      if (line.key === "sale" && sale) title = "Sale into buy orders compared with your price times the number of finished units.";
      if (line.key === "ratio") title = ledger.lpCost > 0 ? `Net profit divided by the ${lpLabel} the offer costs.` : "Net profit for each LP the offer costs. This offer costs no LP.";
      return `<div role="row" class="profit-${line.key}"><span role="rowheader" title="${escapeHtml(title)}">${line.label}</span>${cellHtml(line, line.instant)}${cellHtml(line, line.patient)}</div>`;
    })
    .join("");
  return `
    ${detailSectionTitle("Profit", lpLabel)}
    <div class="profit-table" role="table" aria-label="Profit by way of selling">
      <div role="row" class="profit-head"><span role="columnheader">Line</span><span role="columnheader" title="Sold at once into buy orders: the table's Buy column.">Buy</span><span role="columnheader" title="${sellTitle}">${sale ? "Your price" : "Sell"}</span></div>
      ${lines}
    </div>
  `;
}

// The blocks of a drawer, in reading order: where to get the offer, what it sells for and
// where, what it costs, and the sum. A block with nothing in it is left out.
export function drawerBlockKeys(summary, row) {
  const keys = ["store", "products"];
  if (summary.sourceOrders.total > 0) keys.push("orders");
  if (summary.requiredItems.total > 0) keys.push("required");
  if (summary.buildMaterials.total > 0) keys.push("build");
  if (profitLedger(row, summary)) keys.push("profit");
  return keys;
}

// Share of the drawer's width each block takes. The blocks that are there divide the whole
// width, so leaving an empty block out gives its room to the others.
const blockWidths = { store: 1.2, products: 0.95, orders: 0.95, required: 0.95, build: 1.6, profit: 1.2 };

export function drawerColumns(keys) {
  // Leave space for a full price and for the two ISK/LP figures beside their labels.
  const minimum = keys.includes("build") ? { products: "205px", profit: "288px" } : {};
  return keys.map((key) => `minmax(${minimum[key] ?? 0}, ${blockWidths[key]}fr)`).join(" ");
}

// A button that copies a group's lines for the in-game Multibuy window (multibuyText). Null
// where there is no whole list to copy or the browser has no clipboard to write to.
function multibuyButton(group, what) {
  const text = multibuyText(group);
  if (text === null || typeof navigator.clipboard?.writeText !== "function") return null;
  const label = "Copy for Multibuy";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "copy-multibuy";
  button.textContent = label;
  button.title = `Copies ${what} as lines of name and quantity, to import in the game's Multibuy window.`;
  let reset = 0;
  const flash = (message, state) => {
    button.textContent = message;
    button.dataset.state = state;
    clearTimeout(reset);
    reset = setTimeout(() => {
      button.textContent = label;
      delete button.dataset.state;
    }, 1600);
  };
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      flash(`Copied ${group.items.length} ${group.items.length === 1 ? "line" : "lines"}`, "done");
    } catch {
      flash("Could not copy", "failed");
    }
  });
  return button;
}

function section(html) {
  const element = document.createElement("section");
  element.innerHTML = html;
  return element;
}

function productsSection(summary, row) {
  const label = Number.isFinite(summary.buildSaleFeeRate) ? "Market" : `${numericFormat.format(summary.products.total)} total`;
  const products = section(detailSectionTitle("Products", label));
  products.append(renderDetailList(summary.products, productLineHtml, { unpricedChip: unpricedListingChip }));
  const fillEstimate = document.createElement("p");
  fillEstimate.className = "fill-estimate";
  fillEstimate.title = fillEstimateTitle(row);
  fillEstimate.textContent = fillEstimateText(row);
  products.append(fillEstimate);
  return products;
}

function ordersSection(orders) {
  const element = section(detailSectionTitle("Source orders", `${numericFormat.format(orders.total)} total`));
  element.append(renderDetailList(orders, sourceOrderHtml));
  return element;
}

function requiredSection(required) {
  const element = section(detailSectionTitle("Required items", `${numericFormat.format(required.total)} total`));
  element.append(renderDetailList(required, requiredLineHtml));
  const copy = multibuyButton(required, "the required items");
  if (copy) element.append(copy);
  return element;
}

// The build block: one line for each material (name, quantity, cost), their total under
// them, and the button that copies the list.
function buildSection(materials) {
  const build = section(detailSectionTitle("Build / materials", `${numericFormat.format(materials.total)} total`));
  const list = renderDetailList(materials, materialLineHtml);
  list.classList.add("material-list");
  const total = document.createElement("p");
  total.className = "material-summary-cost";
  total.innerHTML = `<span>Materials total</span><span>${costTotal(materials.totalCost, materials.unpriced)}</span>`;
  build.append(list, total);
  const copy = multibuyButton(materials, "the build materials");
  if (copy) build.append(copy);
  return build;
}

// On a phone the full profit table can be several screens below the field.
function buildSaleResultHtml(sale, adjusted) {
  const net = sale.net_profit_patient;
  const perLp = sale.isk_per_lp_patient;
  const roi = sale.roi_patient;
  const money = (value, tone = "") => {
    const title = value === null ? "" : ` title="${ratio(value)} ISK"`;
    return `<b class="${tone}"${title}>${costTotal(value, value === null)}</b>`;
  };
  return `
    <span>Sale value ${money(sale.product_value_patient)}</span>
    <span>Net profit ${money(net, net === null ? "" : net < 0 ? "loss" : "gain")}</span>
    ${perLp === null ? "" : `<span>ISK per LP <b>${iskPerLp(perLp)}</b></span>`}
    ${roi === null ? "" : `<span>ROI <b>${pctFormat.format(roi)}</b></span>`}
    ${adjusted ? "Your price skips the wait and relist discount." : ""}
  `;
}

// Keep the original quote, orders and fill estimate visible for comparison.
function addBuildPrice(products, profit, row, summary, prices) {
  const product = summary.products.items[0];
  if (!Number.isFinite(summary.buildSaleFeeRate) || !(product?.quantity > 0)) return;
  const editor = document.createElement("div");
  editor.className = "build-price";
  const id = `build-price-${Number(row.offer_id)}`;
  editor.innerHTML = `
    <label for="${id}">Sell price (ISK/unit)</label>
    <input id="${id}" type="text" inputmode="decimal" autocomplete="off" maxlength="32" aria-describedby="${id}-result" />
    <button type="button" title="Reset to market price" aria-label="Reset to market price">Reset</button>
    <div id="${id}-result" role="status" aria-atomic="true"></div>
  `;
  const input = editor.querySelector("input");
  const reset = editor.querySelector("button");
  const result = editor.querySelector('[role="status"]');
  const noAsk = isNoValue(row.product_value_patient);
  input.placeholder = noAsk ? "Enter a price" : ratio(row.product_value_patient / product.quantity);
  input.value = prices.get(row.offer_id) ?? "";
  const hint = noAsk ? "Enter the price before fees." : "Enter a price before fees or leave blank to use the market price.";
  const update = () => {
    const text = input.value.trim();
    const sale = manualBuildSale(row, summary, text);
    // Keep drafts (including an unfinished decimal) through a cached-row refresh.
    if (text) prices.set(row.offer_id, input.value);
    else prices.delete(row.offer_id);
    reset.disabled = !input.value;
    input.setAttribute("aria-invalid", String(Boolean(text && !sale)));
    if (sale) result.innerHTML = buildSaleResultHtml(sale, row.patient_adjustment);
    else result.textContent = text ? "Enter a positive price like 1,250.50." : hint;
    profit.innerHTML = profitSectionHtml(row, summary, sale);
  };
  input.addEventListener("input", update);
  reset.addEventListener("click", () => {
    input.value = "";
    update();
    input.focus();
  });
  if (input.value) update();
  else {
    reset.disabled = true;
    result.textContent = hint;
  }
  products.append(editor);
}

function detailSummaryBlock(summary, row, prices) {
  const detail = document.createElement("div");
  detail.className = "detail-grid";
  const products = productsSection(summary, row);
  const profitHtml = profitSectionHtml(row, summary);
  const profit = profitHtml ? section(profitHtml) : null;
  if (profit) addBuildPrice(products, profit, row, summary, prices);
  const build = {
    store: () => section(storeSectionHtml(summary, row)),
    products: () => products,
    orders: () => ordersSection(summary.sourceOrders),
    required: () => requiredSection(summary.requiredItems),
    build: () => buildSection(summary.buildMaterials),
    profit: () => profit
  };
  const keys = drawerBlockKeys(summary, row);
  // The columns of this drawer, over the five of the stylesheet's default.
  detail.style.setProperty("--detail-cols", drawerColumns(keys));
  detail.append(...keys.map((key) => build[key]()));
  return detail;
}

export function detailBlock(row, prices = new Map()) {
  return detailSummaryBlock(summarizeDetailDrawer(row), row, prices);
}
