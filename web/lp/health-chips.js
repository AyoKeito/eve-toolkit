import { apiFetch, responseError, setChip } from "./diagnostics.js";
import {
  classifyCloudflarePurge,
  classifyFetcherFreshness,
  classifyHealth,
  healthRefreshAction,
  healthStatusLineClass,
  selectLatestFetcherStatus
} from "./ui-model.js";
import { ageLabel, refreshedLabel } from "./format.js";

// The topbar staleness/health chips: price + LP fetcher freshness, overall health,
// and the Cloudflare edge-purge status, driven by /lp/api/health.

const $ = (id) => document.getElementById(id);

const fetcherFreshnessMs = {
  lp: 48 * 60 * 60 * 1000,
  pricesHot: 30 * 60 * 1000,
  pricesCold: 2 * 60 * 60 * 1000
};

// /api/health bypasses the Cloudflare cache. It reads a few indexed rows and scans no table,
// about 0.4 ms of origin time warm and 14 ms cold (measured 2026-12-03 on a production copy;
// it was 66 ms warm before MAX(computed_at) got an index). Hot prices move every 15 minutes:
// one request per visible tab every 5 minutes shows a new price run within 5 minutes at 12
// requests per tab per hour. In between, a 1-minute tick re-renders the last payload so the
// ages ("hot 7m") and their tones follow the clock.
export const healthRefreshMs = 5 * 60 * 1000;
export const healthTickMs = 60 * 1000;
// A request with no answer by then counts as failed (the chips show unavailable), so a
// hung origin cannot leave the last good state on screen; the handler itself answers in
// milliseconds, so 15 s covers a busy event loop and a slow network, not the query.
export const healthTimeoutMs = 15 * 1000;

let lastHealth = null;
let lastAttemptMs = Number.NEGATIVE_INFINITY;
let inFlight = null;
// True when the owner view is on in this browser (owner-view.js): the overall chip and the status
// dot then read `status` and `issues`, which include the backup and SDE check issues, instead of
// `visitor_status` and `visitor_issues`. Set once by startHealthRefresh; it changes no request.
let ownerView = false;

// The /api/health fields the overall chip reads.
function healthFields() {
  return ownerView ? { status: "status", issues: "issues" } : { status: "visitor_status", issues: "visitor_issues" };
}

const ownerViewNote =
  "Owner view is on in this browser, so this chip also counts backup and SDE check issues. Open /lp/?ownerView=off to turn it off.";

/** Fetch /api/health and render the chips. A failed request, or one with no answer within
 * healthTimeoutMs, shows every chip as unavailable (never the last good state) and logs
 * the error. */
export function loadHealth() {
  if (inFlight) return inFlight;
  lastAttemptMs = Date.now();
  inFlight = fetchHealth()
    .then(
      (health) => {
        lastHealth = health;
        const tone = classifyHealth(health, { ownerView }).tone;
        const fields = healthFields();
        if (tone === "muted") {
          console.warn(`LP health response has no ${fields.status}; the health chip shows unavailable`, health?.[fields.status]);
        } else if (tone === "bad" && namedIssues(health) === null) {
          console.warn(`LP health response is degraded but names no ${fields.issues}; the chip title says so`, health?.[fields.issues]);
        }
      },
      (error) => {
        lastHealth = null;
        console.warn("LP health refresh failed; chips show unavailable until the next refresh", error);
      }
    )
    .finally(() => {
      inFlight = null;
      renderHealth(lastHealth);
    });
  return inFlight;
}

async function fetchHealth() {
  // A timer-driven abort (not AbortSignal.timeout) so the timeout follows the page's
  // timers, which the tests mock. It covers the body read too.
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Health request got no answer within ${healthTimeoutMs / 1000} s`));
  }, healthTimeoutMs);
  try {
    const response = await apiFetch("/lp/api/health", { signal: controller.signal });
    if (!response.ok) throw responseError(response, "Health");
    return await response.json();
  } finally {
    clearTimeout(timer);
  }
}

function refreshHealthIfDue() {
  const action = healthRefreshAction({
    hidden: document.hidden === true,
    inFlight: inFlight !== null,
    nowMs: Date.now(),
    lastAttemptMs,
    intervalMs: healthRefreshMs
  });
  if (action === "fetch") return loadHealth();
  if (action === "rerender") renderHealth(lastHealth);
  return Promise.resolve();
}

/** Load the chips now, then keep them current while the page stays open: a timer while the
 * tab is visible, and a check as soon as a hidden tab becomes visible again. `ownerView` is
 * initializeOwnerView()'s answer for this browser (owner-view.js). */
export function startHealthRefresh({ ownerView: on = false } = {}) {
  if (typeof on !== "boolean") throw new TypeError(`startHealthRefresh: ownerView must be true or false, got ${JSON.stringify(on)}`);
  ownerView = on;
  setInterval(() => {
    void refreshHealthIfDue();
  }, healthTickMs);
  document.addEventListener("visibilitychange", () => {
    void refreshHealthIfDue();
  });
  return loadHealth();
}

function renderHealth(health) {
  const statusLine = $("statusLine");
  if (!health) {
    if (statusLine) statusLine.className = "unknown";
    renderStalenessChips(null);
    return;
  }
  const fetchers = health.fetcher_status || [];
  const hot = fetchers.find((item) => item.name === "esi-prices-hot") ?? null;
  const cold = fetchers.find((item) => item.name === "esi-prices-cold") ?? null;
  const price = selectLatestFetcherStatus(fetchers, ["esi-prices-hot", "esi-prices-cold"]);
  const lp = fetchers.find((item) => item.name === "esi-lp") ?? null;
  if (statusLine) statusLine.className = healthStatusLineClass(classifyHealth(health, { ownerView }));
  renderStalenessChips(health, { hot, cold, price, lp });
}

function setStalenessChip(id, label, tone, title = label) {
  setChip(id, label, title, { tone });
}

function ageToken(isoValue) {
  const label = ageLabel(isoValue);
  return label === "-" ? "missing" : label;
}

function strongestTone(...tones) {
  if (tones.includes("bad")) return "bad";
  if (tones.includes("warn")) return "warn";
  if (tones.includes("good")) return "good";
  return "muted";
}

function fetcherTitle(label, fetcher, cadence) {
  const error = fetcher?.last_error_msg ? ` Last error: ${fetcher.last_error_msg}` : "";
  return `${label}: ${refreshedLabel(fetcher?.last_success)}; cadence ${cadence}.${error}`;
}

// The issues /api/health names in the field the chip reads (visitor_issues, or issues with the
// owner view on), or null when it names none or the field is not a list of strings.
function namedIssues(health) {
  const issues = health?.[healthFields().issues];
  return Array.isArray(issues) && issues.length > 0 && issues.every((issue) => typeof issue === "string")
    ? issues
    : null;
}

// The overall chip's title, which follows the chip's state. By default it names data issues only
// (visitor_issues): a failed backup or SDE check is for the owner, who reads it from /api/health
// issues and the logs, or turns on the owner view, where the title names every issue and says that
// the owner view is on and how to turn it off.
function healthTitle(health, classified) {
  if (ownerView) return `${ownerHealthTitle(health, classified)} ${ownerViewNote}`;
  if (classified.tone === "muted") return "/api/health did not say whether there are data problems (no visitor_status).";
  if (classified.tone === "good") return "All required fetchers are inside their freshness windows.";
  const issues = namedIssues(health);
  return issues
    ? `Data issues: ${issues.join(", ")}`
    : "/api/health reported data problems without naming them (no visitor_issues).";
}

function ownerHealthTitle(health, classified) {
  if (classified.tone === "muted") return "/api/health did not say whether there are problems (no status).";
  if (classified.tone === "good") return "No issues, backup and SDE check included.";
  const issues = namedIssues(health);
  return issues ? `Issues: ${issues.join(", ")}.` : "/api/health reported problems without naming them (no issues).";
}

function renderPurgeChip(purge) {
  const classified = classifyCloudflarePurge(purge);
  const ageSuffix = purge?.status === "ok" ? ` ${refreshedLabel(purge.at)}` : "";
  setStalenessChip("stalePurge", `${classified.label}${ageSuffix}`, classified.tone, classified.detail);
}

function renderStalenessChips(health, statuses = {}) {
  const classified = classifyHealth(health, { ownerView });
  if (!health) {
    const unavailable = "Overall fetcher health from /api/health could not be loaded.";
    setStalenessChip("stalePrices", "Prices unavailable", "muted", "Market price freshness could not be loaded.");
    setStalenessChip("staleLp", "LP unavailable", "muted", "LP offer freshness could not be loaded.");
    setStalenessChip("staleHealth", classified.label, classified.tone, ownerView ? `${unavailable} ${ownerViewNote}` : unavailable);
    setStalenessChip("stalePurge", "Edge purge -", "muted", "Cloudflare edge purge status could not be loaded.");
    return;
  }

  const priceTone = strongestTone(
    classifyFetcherFreshness(statuses.hot, fetcherFreshnessMs.pricesHot).tone,
    classifyFetcherFreshness(statuses.cold, fetcherFreshnessMs.pricesCold).tone
  );
  const lpTone = classifyFetcherFreshness(statuses.lp, fetcherFreshnessMs.lp).tone;
  const priceLabel = statuses.hot || statuses.cold
    ? `Prices hot ${ageToken(statuses.hot?.last_success)} / cold ${ageToken(statuses.cold?.last_success)}`
    : `Prices ${refreshedLabel(statuses.price?.last_success)}`;
  const priceTitle = [
    fetcherTitle("Hot market prices", statuses.hot, "every 15 minutes"),
    fetcherTitle("Cold market prices", statuses.cold, "hourly")
  ].join(" ");

  setStalenessChip("stalePrices", priceLabel, priceTone, priceTitle);
  setStalenessChip(
    "staleLp",
    `LP daily ${refreshedLabel(statuses.lp?.last_success)}`,
    lpTone,
    fetcherTitle("LP offers", statuses.lp, "daily at 12:09 UTC")
  );
  setStalenessChip(
    "staleHealth",
    classified.label === "Healthy" ? "Updates OK" : classified.label,
    classified.tone,
    healthTitle(health, classified)
  );
  renderPurgeChip(health.cloudflare_purge ?? null);
}
