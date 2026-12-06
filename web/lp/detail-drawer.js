import { escapeHtml } from "./diagnostics.js";
import { accessTierLabel, isNoValue, summarizeDetailDrawer } from "./ui-model.js";
import { compact, isk, numericFormat, ratio, ratioFormat } from "./format.js";
import { iconChip } from "./flags.js";

// The expandable per-offer detail drawer: LP store facts, product/required/build/source
// breakdowns, and the patient-fill estimate. summarizeDetailDrawer (ui-model) shapes the
// row into the grouped summary this renders.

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

// A product line. A sell-order listing of an output with no sell orders has no value: say so instead of "- ISK".
export function productLineHtml(item) {
  const value = item.unpriced ? "no sell orders" : `${compact(item.totalValue)} ISK`;
  return `<strong>${escapeHtml(item.name)}</strong><span>${isk(item.quantity)} units / ${value}</span>`;
}

// A build material: its name, how many the job takes, and what that many cost. The average
// price of one unit is the cost's tooltip. A material with no sell orders has no cost: say so.
export function materialLineHtml(item) {
  const priced = !item.unpriced && !isNoValue(item.totalValue);
  const cost = item.unpriced ? "no sell orders" : `${compact(item.totalValue)} ISK`;
  const each = priced && !isNoValue(item.avgPrice) ? ` title="avg ${ratio(item.avgPrice)} ISK each"` : "";
  return `<strong>${escapeHtml(item.name)}</strong><span class="qty">× ${isk(item.quantity)}</span><span class="cost"${each}>${cost}</span>`;
}

// A source line. A buy-order sale lists the buy orders it fills. A sell-order listing takes no
// order: every unit is valued at the cheapest ask, and the line names the order it was read from.
export function sourceOrderHtml(item) {
  const location = item.locationId ?? "n/a";
  if (item.listing) {
    return `<strong>${escapeHtml(item.name)}</strong><span>${isk(item.quantity)} units valued at the cheapest ask ${ratio(item.avgPrice)} / ${location}</span>`;
  }
  return `<strong>${escapeHtml(item.name)}</strong><span>${isk(item.quantity)} @ ${ratio(item.avgPrice)} / ${location}</span>`;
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

export function fillEstimateText(row) {
  const days = row?.days_to_fill;
  if (isNoValue(days)) return `Est. patient fill: n/a (${noFillReason(row)})`;
  const dayLabel = days < 10 ? ratioFormat.format(days) : numericFormat.format(Math.round(days));
  const queue = row?.fill_queue_ahead;
  const queuePart = isNoValue(queue) ? "" : `, queue ${numericFormat.format(Math.round(queue))} units ahead`;
  const volume = row?.avg_daily_volume_28d;
  const ratePart = isNoValue(volume) ? "" : `, ~${numericFormat.format(Math.round(volume / 2))}/day sell-side`;
  return `Est. patient fill: ~${dayLabel} days${queuePart}${ratePart}`;
}

// The store block. Station and system are the corporation's headquarters, which can sit
// in nullsec while the store opens at a highsec station the corporation also owns, so they
// are labelled HQ and the row's practical access tier (access_risk_tier) sits beside them.
export function storeSectionHtml(summary, row) {
  const storeCountValue = summary.store.storeCount ?? 1;
  const capitalUnpriced = Boolean(summary.requiredItems.unpriced || summary.buildMaterials.unpriced);
  return `
    <h3>LP store</h3>
    <p class="detail-primary">${escapeHtml(summary.store.corpName)}</p>
    <dl class="mini-dl">
      <div><dt title="Station of the corporation headquarters. The LP store also opens at other stations this corporation owns.">HQ station</dt><dd>${escapeHtml(summary.store.station)}</dd></div>
      <div><dt title="Solar system and security status of the corporation headquarters.">HQ system</dt><dd>${escapeHtml(summary.store.system)} ${summary.store.security === null ? "" : ratio(summary.store.security)}</dd></div>
      <div><dt title="Least-risk known station where this LP store can be reached; the Space filter and risk chips use this tier.">Access</dt><dd>${accessTierLabel(row?.access_risk_tier)}</dd></div>
      <div><dt>Stores</dt><dd>${numericFormat.format(storeCountValue)}</dd></div>
      <div><dt>Runs</dt><dd>${summary.store.runs ?? "-"}</dd></div>
      <div><dt>Capital</dt><dd>${costTotal(summary.store.capitalRequired, capitalUnpriced)}</dd></div>
      ${summary.store.jobCost > 0 ? `<div><dt>Job install</dt><dd>${compact(summary.store.jobCost)} ISK</dd></div>` : ""}
      <div><dt>Materials</dt><dd>${numericFormat.format(summary.buildMaterials.total)} lines</dd></div>
      <div><dt>Agents</dt><dd><a href="/agents/?corp=${Number(row?.corp_id) || ""}" title="Systems ranked by this corporation's mission agent density.">Find mission hubs</a></dd></div>
    </dl>
  `;
}

// The build block: one line for each material (name, quantity, cost) and their total under
// them. An offer that is not built says so in one line and shows no total.
function buildSection(materials) {
  const build = document.createElement("section");
  build.innerHTML = detailSectionTitle("Build / materials", `${numericFormat.format(materials.total)} total`);
  if (materials.total === 0) {
    const none = document.createElement("p");
    none.className = "detail-empty";
    none.textContent = "No build materials";
    build.append(none);
    return build;
  }
  const list = renderDetailList(materials, materialLineHtml);
  list.classList.add("material-list");
  const total = document.createElement("p");
  total.className = "material-summary-cost";
  total.innerHTML = `<span>Materials total</span><span>${costTotal(materials.totalCost, materials.unpriced)}</span>`;
  build.append(list, total);
  return build;
}

function detailSummaryBlock(summary, row) {
  const detail = document.createElement("div");
  detail.className = "detail-grid";

  const store = document.createElement("section");
  store.innerHTML = storeSectionHtml(summary, row);
  detail.append(store);

  const products = document.createElement("section");
  products.innerHTML = detailSectionTitle("Products", `${numericFormat.format(summary.products.total)} total`);
  products.append(renderDetailList(summary.products, productLineHtml, { unpricedChip: unpricedListingChip }));
  const fillEstimate = document.createElement("p");
  fillEstimate.className = "fill-estimate";
  fillEstimate.title = "Estimated days for a sell listing of the primary output, placed at the cheapest ask, to fill: the units already listed at that price plus your quantity, against the sell-side half of daily volume.";
  fillEstimate.textContent = fillEstimateText(row);
  products.append(fillEstimate);
  detail.append(products);

  const required = document.createElement("section");
  required.innerHTML = detailSectionTitle("Required items", `${numericFormat.format(summary.requiredItems.total)} total`);
  required.append(renderDetailList(summary.requiredItems, (item) => `<strong>${escapeHtml(item.name)}</strong><span>${isk(item.quantity)} units / ${costLine(item)}</span>`));
  detail.append(required);

  detail.append(buildSection(summary.buildMaterials));

  const orders = document.createElement("section");
  orders.innerHTML = detailSectionTitle("Source orders", `${numericFormat.format(summary.sourceOrders.total)} total`);
  orders.append(renderDetailList(summary.sourceOrders, sourceOrderHtml));
  detail.append(orders);

  return detail;
}

export function detailBlock(row) {
  return detailSummaryBlock(summarizeDetailDrawer(row), row);
}
