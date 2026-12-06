// /agents/: the agent finder. A ranked list of mission hubs (solar systems, stations,
// constellations or regions), a filter card, and the agent table of one hub.
//
// On a wide screen the hub list scrolls inside its own box and the agent table of the selected hub
// stays beside it. At or below 860px the page is one column, and a hub's agent table opens under
// the row that was tapped. Either way a click on a hub changes only its highlight and the agent
// table; the list is rebuilt only when a filter, the grouping or the data changes, and it draws
// 100 hubs at a time. The DOM-free logic (filtering, ranking, paging, corporation matching) lives
// in agents-util.js, where it is unit tested without a browser.
import { apiErrorMessage, apiFetch, initializeDiagnostics } from "/shared/diagnostics.js";
import { debounce, escapeHtml } from "/shared/utils.js";
import {
  RANK_PAGE,
  agentBucket,
  agentsRequestUrl,
  barLevels,
  filterAgents,
  keptSelection,
  matchingName,
  nextShown,
  rankGroups,
  resolveCorpOption,
  secColor,
  secLabel,
  sortedForDetail,
  stackedQuery,
  systemExtras,
  withMinimum
} from "/agents/agents-util.js";

// A missing element is a mistake in index.html: say which one instead of failing later on null.
const $ = (id) => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`agents/app.js: #${id} is missing from index.html`);
  return element;
};

// [one, several] for each way of grouping.
const groupNames = {
  system: ["system", "systems"],
  station: ["station", "stations"],
  constellation: ["constellation", "constellations"],
  region: ["region", "regions"]
};
const groupNoun = (count = 2) => groupNames[state.group][count === 1 ? 0 : 1];

// Synthetic combobox entry that clears the corp filter and switches to the all-corporations view.
const ALL_CORPS = { corp_id: "", name: "All corporations" };

const typeLabels = { all: "", basic: "Basic ", story: "Storyline ", epic: "Epic-arc " };

// Agent level color scale (defined in style.css): low = cold/dim, high = hot/bright.
const levelColor = (level) => `var(--l${level})`;

const state = {
  corpOptions: [],
  corpById: new Map(),
  corpName: "",
  // "corp" when a corporation is picked, "all" when the field is empty (cross-corp hub finder).
  scope: "all",
  agents: [],
  // system_id -> { story, epic } for the loaded agents (systemExtras), rebuilt on every load.
  extras: new Map(),
  emptyReason: null,
  group: "system",
  type: "all",
  sec: "all",
  level: "all",
  division: "all",
  locator: "all",
  // Minimum matching agents a hub must have to appear, as a string "1".."5" ("1" = no minimum).
  min: "1",
  hubQuery: "",
  // The key of the hub whose agent table is shown, or null when none is (stacked layout only).
  selectedKey: null,
  loading: false
};

// What the list shows, derived from the state: `agents` pass the filter buttons, `allGroups` are
// their hubs in rank order, `minGroups` those with the minimum number of agents, `groups` those
// that also match the typed name. The first `shown` of `groups` are drawn. `ready` is false while
// the page shows a message instead of hubs (loading, an error, no data).
const view = { ready: false, agents: [], allGroups: [], minGroups: [], groups: [], shown: 0 };

// One column, with a hub's agents under its row, instead of the list beside the agent table.
const stacked = window.matchMedia(stackedQuery);

const scopeLabel = () => (state.scope === "all" ? "All corporations" : state.corpName);

function sysMarksHtml(extra) {
  if (!extra || (!extra.story && !extra.epic)) return "";
  const marks =
    (extra.epic ? '<span class="sysmark epic" title="Epic-arc agent here">◆</span>' : "") +
    (extra.story ? '<span class="sysmark story" title="Storyline agent here">★</span>' : "");
  return `<span class="sysmarks">${marks}</span>`;
}

function levelBars(group) {
  const bars = barLevels(group.counts).map((level) => `<i style="height:${6 + level * 3}px;background:${levelColor(level)}"></i>`);
  return `<span class="bars">${bars.join("")}</span>`;
}

function countChips(group) {
  return [5, 4, 3, 2, 1]
    .filter((level) => group.counts[level] > 0)
    .map(
      (level) =>
        `<span class="countchip lv" style="--c:${levelColor(level)}">L${level} <strong>×${group.counts[level]}</strong></span>`
    )
    .join("");
}

// Per-row badges: LOCATOR, STORYLINE, and a plain EPIC ARC badge for mid-arc epic agents.
// An epic agent that *starts* an arc gets the inline arc chip instead of the bare badge.
function agentBadgesHtml(agent) {
  let html = agent.is_locator ? '<span class="locator">LOCATOR</span>' : "";
  const bucket = agentBucket(agent);
  if (bucket === "story") html += '<span class="tbadge story">STORYLINE</span>';
  if (bucket === "epic" && !agent.arc_id) html += '<span class="tbadge epic">EPIC ARC</span>';
  return html;
}

function arcChipHtml(agent) {
  if (!agent.arc_id) return "";
  return `<a class="arclink" href="/missions/arc/${agent.arc_id}"><span class="arrow" aria-hidden="true">▸</span> ${escapeHtml(agent.arc_name ?? "Epic arc")}</a>`;
}

// In the all-corporations view the owning corp is shown as a dimmed line under the agent name,
// since one system/station can mix agents from several corps.
function corpLineHtml(agent) {
  if (state.scope !== "all") return "";
  return `<span class="corpline">${escapeHtml(agent.corp_name ?? `Corp ${agent.corp_id}`)}</span>`;
}

// When grouping by station the station name is already in the section header, so the per-row
// station column is dropped to avoid repeating it on every line.
function agentRowsHtml(agents, { showStation = true } = {}) {
  return sortedForDetail(agents)
    .map(
      (agent) => `
        <tr>
          <td class="lvl"><span class="lvlpill" style="--c:${levelColor(agent.level)}">L${agent.level}</span></td>
          <td class="agent">${escapeHtml(agent.agent_name)}${agentBadgesHtml(agent)}${arcChipHtml(agent)}${corpLineHtml(agent)}</td>
          <td class="div">${escapeHtml(agent.division_name ?? "")}</td>
          ${showStation ? `<td class="station" title="${escapeHtml(agent.station_name ?? "")}">${escapeHtml(agent.station_name ?? "In space")}</td>` : ""}
        </tr>`
    )
    .join("");
}

// The agent table of one hub.
function detailHtml(group) {
  if (state.group === "system" || state.group === "station") {
    // A station header carries its parent system in the subtitle; the per-row station column is
    // then redundant and dropped.
    const subtitle = state.group === "station" ? [group.system, group.region].filter(Boolean).join(" · ") : group.region;
    return `
      <div class="dethead">
        <span class="sysname">${escapeHtml(group.label)}</span>
        <span class="secbadge" style="--c:${secColor(group.security)}">${secLabel(group.security)}</span>
        <span class="region">${escapeHtml(subtitle)}</span>
        <span class="countwrap">${countChips(group)}</span>
      </div>
      <table><tbody>${agentRowsHtml(group.agents, { showStation: state.group !== "station" })}</tbody></table>`;
  }
  // Constellation/region detail: the same hub ranking applied to the systems inside the group,
  // each system rendered as its own sub-section.
  const sections = rankGroups(group.agents, "system")
    .map(
      (sys) => `
        <div class="syshead">
          <span class="sysname">${escapeHtml(sys.label)}</span>
          <span class="secbadge" style="--c:${secColor(sys.security)}">${secLabel(sys.security)}</span>
          ${state.group === "region" ? "" : `<span class="region">${escapeHtml(sys.region)}</span>`}
          <span class="countwrap">${countChips(sys)}</span>
        </div>
        <table><tbody>${agentRowsHtml(sys.agents)}</tbody></table>`
    )
    .join("");
  return `
    <div class="dethead">
      <span class="sysname">${escapeHtml(group.label)}</span>
      ${group.region ? `<span class="region">${escapeHtml(group.region)}</span>` : ""}
      <span class="countwrap">
        <span class="countchip"><strong>${group.systemIds.size}</strong> ${group.systemIds.size === 1 ? "system" : "systems"}</span>
        ${countChips(group)}
      </span>
    </div>
    ${sections}`;
}

// ---- the hub list ----

// Hub rows `from` (inclusive) to `to` (exclusive) of view.groups, as one HTML string. A row is a
// button that carries its index; one listener on the list handles every click. Each button sits
// in its own .rankitem, which also holds the hub's agent table while it is open in the stacked
// layout: the open row then sticks to the top of the screen for as long as its table is on it.
function rowsHtml(from, to) {
  // System and station rows are anchored to one solar system, so they show a security badge;
  // constellation/region rows span many systems and show a system count instead.
  const isLeaf = state.group === "system" || state.group === "station";
  // Cross-type markers only make sense per-system in the Basic view (constellation/region
  // groups span multiple systems; the storyline/epic tabs already list those agents).
  const extras = state.group === "system" && state.type === "basic" ? state.extras : null;
  let html = "";
  for (let index = from; index < to; index += 1) {
    const group = view.groups[index];
    const selected = group.key === state.selectedKey;
    const badge = isLeaf
      ? `<span class="secbadge" style="--c:${secColor(group.security)}">${secLabel(group.security)}</span>`
      : `<span class="syscount">${group.systemIds.size} sys</span>`;
    html +=
      '<div class="rankitem">' +
      `<button type="button" class="rankrow${selected ? " sel" : ""}" data-index="${index}"${rowStateAttributes(selected)}>` +
      `<span class="num">${index + 1}</span>` +
      `<span class="name">${escapeHtml(group.label)}</span>` +
      (extras ? sysMarksHtml(extras.get(group.key)) : "") +
      badge +
      levelBars(group) +
      `<span class="num">${group.agents.length}</span>` +
      '<span class="chev" aria-hidden="true"></span>' +
      "</button></div>";
  }
  return html;
}

// Stacked, a row opens and closes the agent table under it; wide, it marks the hub whose table is
// beside the list.
function rowStateAttributes(selected) {
  if (stacked.matches) return ` aria-expanded="${selected}" aria-controls="detail"`;
  return selected ? ' aria-current="true"' : "";
}

function markRow(row, selected) {
  row.classList.toggle("sel", selected);
  if (stacked.matches) row.setAttribute("aria-expanded", String(selected));
  else if (selected) row.setAttribute("aria-current", "true");
  else row.removeAttribute("aria-current");
}

function moreButtonText(left) {
  return `Show ${Math.min(RANK_PAGE, left)} more`;
}

function moreNoteText(left) {
  return `${left.toLocaleString("en-US")} ${groupNoun(left)} not shown`;
}

// The footer under the shown hubs while more match than are drawn.
function moreHtml() {
  const left = view.groups.length - view.shown;
  if (left <= 0) return "";
  return `<div class="rankmore" id="rankMore"><button type="button" id="rankMoreButton">${moreButtonText(left)}</button><span id="rankMoreNote">${moreNoteText(left)}</span></div>`;
}

// The agent table lives in the right column. In the stacked layout it is moved between the hub
// rows, so it has to be taken out of the list before the rows are replaced.
function parkDetail() {
  const detail = $("detail");
  const home = $("detailHome");
  if (detail.parentElement !== home) home.append(detail);
  detail.classList.remove("is-inline");
}

function replaceRows(html) {
  parkDetail();
  const rankRows = $("rankRows");
  rankRows.innerHTML = html;
  rankRows.scrollTop = 0;
}

function selectedIndex() {
  if (state.selectedKey === null) return -1;
  for (let index = 0; index < view.shown; index += 1) {
    if (view.groups[index].key === state.selectedKey) return index;
  }
  return -1;
}

function rowAt(index) {
  const row = $("rankRows").querySelector(`.rankrow[data-index="${index}"]`);
  if (!row) throw new Error(`agents/app.js: the hub list has no row ${index}`);
  return row;
}

// Fills the agent table for the selected hub and puts it where the layout wants it: beside the
// list, or under the selected row when stacked.
function showDetail() {
  const detail = $("detail");
  if (view.groups.length === 0) {
    parkDetail();
    detail.hidden = false;
    detail.innerHTML = `<p class="empty-state">No ${groupNoun()} match the current filters.</p>`;
    return;
  }
  const index = selectedIndex();
  if (index === -1) {
    // Stacked with no hub open: there is nothing to show until a hub is tapped.
    parkDetail();
    detail.hidden = true;
    detail.replaceChildren();
    return;
  }
  detail.innerHTML = detailHtml(view.groups[index]);
  detail.hidden = false;
  if (stacked.matches) {
    rowAt(index).after(detail);
    detail.classList.add("is-inline");
  } else {
    parkDetail();
  }
}

// Changes which hub is selected without rebuilding the list: the old row loses its highlight, the
// new one gets it, and the agent table is refilled.
function setSelection(key) {
  const previous = $("rankRows").querySelector(".rankrow.sel");
  if (previous) markRow(previous, false);
  state.selectedKey = key;
  const index = selectedIndex();
  if (index !== -1) markRow(rowAt(index), true);
  showDetail();
}

// Wide layout: a visitor who scrolled down a long agent table and picks another hub gets the new
// table's top back on screen.
function revealDetail() {
  const detail = $("detail");
  const top = detail.getBoundingClientRect().top;
  if (top < $("agentsTopbar").getBoundingClientRect().bottom || top > window.innerHeight - 80) detail.scrollIntoView({ block: "start" });
}

function onRowClick(row) {
  const group = view.groups[Number(row.dataset.index)];
  if (!group) return;
  if (stacked.matches) {
    // A tap opens the hub, a second tap closes it. Closing a table pulls the rows below it up the
    // page, and a row that was stuck to the top of the screen drops back to its place in the
    // list: scroll by the same amount so the tapped row stays under the finger.
    const before = row.getBoundingClientRect().top;
    setSelection(state.selectedKey === group.key ? null : group.key);
    // The row itself may be stuck to the top of the screen now; its .rankitem is where the row
    // really is in the list.
    window.scrollBy(0, row.parentElement.getBoundingClientRect().top - before);
    return;
  }
  if (state.selectedKey === group.key) return;
  setSelection(group.key);
  revealDetail();
}

// Draws the next page of hubs under the ones already there; the rows above are left alone.
function showMore() {
  const from = view.shown;
  view.shown = nextShown(view.shown, view.groups.length);
  const footer = $("rankMore");
  footer.insertAdjacentHTML("beforebegin", rowsHtml(from, view.shown));
  const left = view.groups.length - view.shown;
  if (left > 0) {
    $("rankMoreButton").textContent = moreButtonText(left);
    $("rankMoreNote").textContent = moreNoteText(left);
    return;
  }
  // The button is gone with the footer: keyboard focus continues on the first new hub.
  footer.remove();
  rowAt(from).focus();
}

function renderEmpty(message) {
  view.ready = false;
  view.groups = [];
  view.shown = 0;
  $("rankTitle").textContent = `Hub ${groupNoun()}`;
  replaceRows("");
  const detail = $("detail");
  detail.hidden = false;
  detail.innerHTML = `<p class="empty-state">${escapeHtml(message)}</p>`;
}

// The list for the current name filter: the first page of hubs, the selection and the agent table.
// Runs alone when only the typed name changed, because the hubs are already ranked.
function renderHubs() {
  view.groups = matchingName(view.minGroups, state.hubQuery);
  view.shown = Math.min(view.groups.length, RANK_PAGE);
  state.selectedKey = keptSelection(view.groups.slice(0, view.shown), state.selectedKey, stacked.matches);
  $("rankTitle").textContent = `Hub ${groupNoun()} (${view.groups.length})`;
  replaceRows(rowsHtml(0, view.shown) + moreHtml());
  showDetail();
}

function render() {
  if (state.loading) return;
  if (state.emptyReason === "no_agent_data") {
    renderEmpty("Agent data has not been imported on this deployment yet. Try again later.");
    setStatus(`${scopeLabel()}: agent data unavailable`);
    return;
  }
  if (state.agents.length === 0) {
    renderEmpty(
      state.scope === "all" ? "No mission agents are available." : "This corporation has no regular mission agents."
    );
    setStatus(`${scopeLabel()}: no mission agents`);
    return;
  }

  view.agents = filterAgents(state.agents, state);
  view.allGroups = rankGroups(view.agents, state.group);
  // Minimum-density gate: hide hubs with fewer than the chosen number of matching agents
  // ("show me systems with at least N L4 Security agents"). "1" means no minimum.
  const minN = Number(state.min);
  view.minGroups = withMinimum(view.allGroups, minN);
  view.ready = true;
  renderHubs();

  let status = `${scopeLabel()}: ${view.agents.length} ${typeLabels[state.type]}agents in ${view.allGroups.length} ${groupNoun()}`;
  if (minN > 1) status += ` · ${view.minGroups.length} with ≥${minN}`;
  setStatus(status);
}

function setStatus(text) {
  $("statusLine").textContent = text;
}

function updateUrl() {
  const params = new URLSearchParams();
  if ($("corp").value) params.set("corp", $("corp").value);
  if (state.group !== "system") params.set("group", state.group);
  if (state.type !== "all") params.set("type", state.type);
  if (state.min !== "1") params.set("min", state.min);
  const query = params.toString();
  history.replaceState(null, "", query ? `${window.location.pathname}?${query}` : window.location.pathname);
}

function setSegmentAvailability(containerId, key, available, hasData) {
  const container = $(containerId);
  let resetSelection = false;
  for (const button of container.children) {
    const value = button.dataset.value;
    if (!value || value === "all") continue;
    const impossible = hasData && !available.has(value);
    button.disabled = impossible;
    if (impossible && state[key] === value) resetSelection = true;
  }
  if (resetSelection) {
    state[key] = "all";
    for (const button of container.children) {
      button.setAttribute("aria-pressed", String(button.dataset.value === "all"));
    }
  }
}

// Every segment option stays visible; options the loaded corporation cannot satisfy are
// greyed out instead of hidden, and a selection that became impossible resets to All.
function updateFilterAvailability() {
  // Availability reflects the active Type tab: e.g. on Epic-arc, only the levels/divisions/
  // security bands that epic agents actually occupy stay enabled.
  const typed = state.type === "all" ? state.agents : state.agents.filter((agent) => agentBucket(agent) === state.type);
  const hasData = typed.length > 0;
  setSegmentAvailability("levelFilter", "level", new Set(typed.map((agent) => String(agent.level))), hasData);
  setSegmentAvailability(
    "divisionFilter",
    "division",
    new Set(typed.map((agent) => String(agent.division_id))),
    hasData
  );
  setSegmentAvailability("secFilter", "sec", new Set(typed.map((agent) => agent.risk_tier)), hasData);
}

// Monotonic load token: the corp combobox and "All corporations" can fire overlapping loads, and
// the all-corps payload is large/slow, so a stale response must not overwrite a newer view.
let loadToken = 0;

// The script in the head of index.html starts the first agents request before this module has
// arrived and leaves it in window.eveAgentsEarly. It is taken once, and used only when it asked
// for the URL this load wants.
function takeEarlyRequest(url) {
  const early = window.eveAgentsEarly;
  window.eveAgentsEarly = null;
  return early && early.url === url ? early.request : null;
}

async function loadAgents() {
  const corpId = $("corp").value;
  const token = ++loadToken;
  // A fresh load starts with an unfiltered hub list. An empty corp field is the all-corporations
  // view, which ranks dense agent hubs across every corp at once.
  state.hubQuery = "";
  $("hubSearch").value = "";
  state.scope = corpId ? "corp" : "all";
  state.loading = true;
  setStatus(corpId ? "Loading agents…" : "Loading all corporations…");
  try {
    const url = agentsRequestUrl(corpId);
    const early = takeEarlyRequest(url);
    // An early request that failed on the network is asked again the normal way.
    const response = (early && (await early.catch(() => null))) || (await apiFetch(url));
    if (token !== loadToken) return; // superseded by a newer load
    if (!response.ok) throw Object.assign(new Error("agents request failed"), { status: response.status });
    const data = await response.json();
    if (token !== loadToken) return;
    state.scope = data.scope ?? state.scope;
    state.corpName = corpId ? (data.corp_name ?? state.corpName) : "";
    state.agents = Array.isArray(data.agents) ? data.agents : [];
    state.extras = systemExtras(state.agents);
    state.emptyReason = data.empty_reason ?? null;
    state.selectedKey = null;
  } catch (error) {
    if (token !== loadToken) return;
    state.agents = [];
    state.extras = new Map();
    state.emptyReason = null;
    state.loading = false;
    updateFilterAvailability();
    renderEmpty(apiErrorMessage(error));
    setStatus("Failed to load agents");
    return;
  }
  state.loading = false;
  updateFilterAvailability();
  render();
}

// -- Corporation combobox: text input + filtered dropdown with keyboard navigation --

let corpMatches = [];
let corpActive = -1;

function corpFilter(query) {
  const q = query.trim().toLowerCase();
  if (!q) return state.corpOptions.slice(0, 12);
  const starts = [];
  const contains = [];
  for (const corp of state.corpOptions) {
    const name = corp.name.toLowerCase();
    if (name.startsWith(q)) starts.push(corp);
    else if (name.includes(q)) contains.push(corp);
  }
  return [...starts, ...contains].slice(0, 12);
}

function closeCorpList() {
  $("corpList").hidden = true;
  corpActive = -1;
  $("corpSearch").setAttribute("aria-expanded", "false");
  $("corpSearch").removeAttribute("aria-activedescendant");
}

function openCorpList() {
  const list = $("corpList");
  const value = $("corpSearch").value;
  const matches = corpFilter(value);
  // "All corporations" is always offered so the cross-corp view stays one click away (including
  // when a corp name fills the box). It leads only for an empty box; for any typed text it trails,
  // so index 0 stays a real corp and a prefix + Enter selects that corp instead of clearing.
  corpMatches = value.trim() === "" ? [ALL_CORPS, ...matches] : [...matches, ALL_CORPS];
  corpActive = -1;
  list.replaceChildren();
  if (corpMatches.length === 0) {
    closeCorpList();
    return;
  }
  for (const [index, corp] of corpMatches.entries()) {
    const option = document.createElement("button");
    option.type = "button";
    option.className = corp === ALL_CORPS ? "corp-option corp-option-all" : "corp-option";
    option.id = `corpOption${index}`;
    option.setAttribute("role", "option");
    option.setAttribute("aria-selected", "false");
    option.textContent = corp.name;
    // mousedown would blur the input (closing the list before click fires): suppress it.
    option.addEventListener("mousedown", (event) => event.preventDefault());
    option.addEventListener("click", () => selectCorp(corp));
    list.append(option);
  }
  list.hidden = false;
  $("corpSearch").setAttribute("aria-expanded", "true");
}

function setCorpActive(index) {
  const options = $("corpList").children;
  if (options.length === 0) return;
  corpActive = (index + options.length) % options.length;
  for (const [i, option] of [...options].entries()) {
    option.classList.toggle("active", i === corpActive);
    option.setAttribute("aria-selected", String(i === corpActive));
  }
  $("corpSearch").setAttribute("aria-activedescendant", `corpOption${corpActive}`);
  options[corpActive].scrollIntoView({ block: "nearest" });
}

function selectCorp(corp) {
  // The "All corporations" sentinel clears the corp filter, dropping back to the cross-corp view.
  const isAll = corp.corp_id === "" || corp.corp_id == null;
  const newValue = isAll ? "" : String(corp.corp_id);
  $("corpSearch").value = isAll ? "" : corp.name;
  const changed = $("corp").value !== newValue;
  $("corp").value = newValue;
  state.corpName = isAll ? "" : corp.name;
  closeCorpList();
  if (changed) {
    updateUrl();
    void loadAgents();
  }
}

function setCorpOptions(rows) {
  state.corpOptions = Array.isArray(rows) ? rows : [];
  state.corpById = new Map(state.corpOptions.map((corp) => [String(corp.corp_id), corp]));
  // A ?corp= permalink can resolve its display name only after options arrive.
  const selected = state.corpById.get($("corp").value);
  if (selected && !$("corpSearch").value.trim()) {
    $("corpSearch").value = selected.name;
    state.corpName = selected.name;
  }
}

async function loadCorpOptions() {
  try {
    // Every corporation that has agents, not just the LP-store subset that /api/corps returns.
    // /api/corps filters has_lp_store=1, so it omitted valid mission corporations the /api/agents
    // view can still surface (e.g. Jove Navy, InterBus), making them unreachable from the picker.
    // This endpoint is keyed by SDE import version and cached like the rest of /api/agents.
    const response = await apiFetch("/api/agents/corps");
    if (!response.ok) return;
    const data = await response.json();
    setCorpOptions(data.rows);
  } catch {
    // Corp picker degrades to free-text entry; agents load still works via ?corp= permalinks.
  }
}

function resolveCorpSelection() {
  const previous = $("corp").value;
  const value = $("corpSearch").value.trim();
  if (value === "") {
    // A deliberately emptied field is the all-corporations trigger.
    $("corp").value = "";
  } else {
    // A non-empty but not-yet-unique prefix keeps the current corp: we only switch when the text
    // resolves to a corp, so typing toward a name never flickers through the heavy all-corps view.
    const corp = resolveCorpOption(state.corpOptions, value);
    if (corp) {
      $("corp").value = String(corp.corp_id);
      state.corpName = corp.name;
    }
  }
  return $("corp").value !== previous;
}

function wireChips(containerId, key, onChange) {
  $(containerId).addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || !button.dataset.value) return;
    state[key] = button.dataset.value;
    for (const sibling of button.parentElement.children) {
      sibling.setAttribute("aria-pressed", String(sibling === button));
    }
    state.selectedKey = null;
    if (onChange) onChange();
    render();
  });
}

initializeDiagnostics();
wireChips("groupFilter", "group", updateUrl);
// Type switches the loaded buckets client-side; refresh which level/division/sec options the
// new tab can satisfy, and keep it in the URL alongside the group.
wireChips("typeFilter", "type", () => {
  updateFilterAvailability();
  updateUrl();
});
wireChips("secFilter", "sec");
wireChips("levelFilter", "level");
wireChips("divisionFilter", "division");
wireChips("locatorFilter", "locator");
// Minimum agents per hub: the density gate behind "show me places with at least N agents".
wireChips("minFilter", "min", updateUrl);

// One listener for the whole hub list: its rows are replaced as HTML on every filter change.
$("rankRows").addEventListener("click", (event) => {
  if (event.target.closest("#rankMoreButton")) {
    showMore();
    return;
  }
  const row = event.target.closest(".rankrow");
  if (row) onRowClick(row);
});

// Live hub-list name filter: narrows the ranked hubs as the user types. The hubs are already
// ranked, so a keystroke only filters them by name and redraws the first page; the short delay
// keeps fast typing from redrawing on every key.
const renderHubFilter = debounce(() => {
  if (view.ready) renderHubs();
}, 80);
$("hubSearch").addEventListener("input", () => {
  state.hubQuery = $("hubSearch").value;
  renderHubFilter();
});

// Crossing the 860px breakpoint moves the agent table between the right column and the list, and
// the rows change what they announce (expanded or current), so the list is drawn again.
stacked.addEventListener("change", () => {
  if (view.ready) renderHubs();
});

// The hub list sticks under the top bar and fills the rest of the window. The bar grows when its
// text wraps, so the stylesheet takes the bar's height from here.
new ResizeObserver(() => {
  document.documentElement.style.setProperty("--agents-topbar", `${Math.round($("agentsTopbar").getBoundingClientRect().height)}px`);
}).observe($("agentsTopbar"));

const corpChanged = debounce(() => {
  if (resolveCorpSelection()) {
    updateUrl();
    void loadAgents();
  }
}, 250);
$("corpSearch").addEventListener("input", () => {
  openCorpList();
  corpChanged();
});
$("corpSearch").addEventListener("focus", openCorpList);
$("corpSearch").addEventListener("blur", closeCorpList);
$("corpSearch").addEventListener("keydown", (event) => {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    if ($("corpList").hidden) openCorpList();
    setCorpActive(corpActive + (event.key === "ArrowDown" ? 1 : -1));
  } else if (event.key === "Enter") {
    if (!$("corpList").hidden && corpMatches.length > 0) {
      event.preventDefault();
      selectCorp(corpMatches[corpActive >= 0 ? corpActive : 0]);
    }
  } else if (event.key === "Escape") {
    closeCorpList();
  }
});

const initialParams = new URLSearchParams(window.location.search);
const initialCorp = initialParams.get("corp");
if (initialCorp && /^\d+$/.test(initialCorp)) $("corp").value = initialCorp;
const initialGroup = initialParams.get("group");
if (initialGroup === "station" || initialGroup === "constellation" || initialGroup === "region") {
  state.group = initialGroup;
  for (const button of $("groupFilter").children) {
    button.setAttribute("aria-pressed", String(button.dataset.value === initialGroup));
  }
}
const initialMin = initialParams.get("min");
if (initialMin && /^[2-5]$/.test(initialMin)) {
  state.min = initialMin;
  for (const button of $("minFilter").children) {
    button.setAttribute("aria-pressed", String(button.dataset.value === initialMin));
  }
}
const initialType = initialParams.get("type");
if (initialType === "basic" || initialType === "story" || initialType === "epic") {
  state.type = initialType;
  for (const button of $("typeFilter").children) {
    button.setAttribute("aria-pressed", String(button.dataset.value === initialType));
  }
}

void loadCorpOptions().then(() => {
  const selected = state.corpById.get($("corp").value);
  if (selected) {
    $("corpSearch").value = selected.name;
    state.corpName = selected.name;
  }
});
void loadAgents();
