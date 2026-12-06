// /agents/: the agent finder. A filter card, a ranked list of mission hubs (solar systems,
// stations, constellations or regions) and the agent table of one hub.
//
// On a wide screen the hub list scrolls inside its own box and the agent table of the selected hub
// stays beside it. At or below 860px the page is one column, the filter groups fold away behind a
// button, and a hub's agent table opens under the row that was tapped. Either way a click on a hub
// changes only its highlight and the agent table; the list is rebuilt only when a filter, the
// grouping, the ranking or the data changes, and it draws 100 hubs at a time. The view (filters,
// grouping, ranking, the open hub) is kept in the page address, so a reload or a shared link
// shows it again. The DOM-free logic (filtering, ranking, paging, the address, corporation
// matching) lives in agents-util.js, where it is unit tested without a browser.
import { apiErrorMessage, apiFetch, initializeDiagnostics } from "/shared/diagnostics.js";
import { debounce, escapeHtml } from "/shared/utils.js";
import {
  RANK_PAGE,
  activeFilterNames,
  agentBucket,
  agentsRequestUrl,
  countOf,
  dotlanUrl,
  emptyReason,
  filterAgents,
  formatCount,
  heatStep,
  keptSelection,
  largestCell,
  levelSummary,
  matchingName,
  nextShown,
  pageQuery,
  parsePageQuery,
  rankGroups,
  resolveCorpOption,
  secColor,
  secLabel,
  shownThrough,
  sortedForDetail,
  stackedQuery,
  stationParts,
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

// Every row of buttons that sets one value of the view: [element id, state key]. The first six
// are the filters "Reset filters" clears; grouping and ranking are not filters.
const FILTER_SEGMENTS = [
  ["typeFilter", "type"],
  ["levelFilter", "level"],
  ["divisionFilter", "division"],
  ["secFilter", "sec"],
  ["locatorFilter", "locator"],
  ["minFilter", "min"]
];
const SEGMENTS = [...FILTER_SEGMENTS, ["groupFilter", "group"], ["sortFilter", "sort"]];
const FILTER_OFF = { type: "all", level: "all", division: "all", sec: "all", locator: "all", min: "1" };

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
  // What the list is ranked by: one of SORT_KEYS in agents-util.js.
  sort: "5",
  hubQuery: "",
  // The key of the hub whose agent table is shown, or null when none is (stacked layout only).
  selectedKey: null,
  // True when the visitor chose that hub (a click, the keyboard, a link); false when the wide
  // layout showed the first hub by itself. Only a chosen hub goes into the page address and
  // survives a change of the list.
  picked: false,
  loading: false
};

// What the list shows, derived from the state: `agents` pass the filter buttons, `allGroups` are
// their hubs in rank order, `minGroups` those with the minimum number of agents, `groups` those
// that also match the typed name. The first `shown` of `groups` are drawn. `largest` is the
// biggest level cell of `allGroups`, the scale of the cell tints. `ready` is false while the list
// shows a message instead of hubs (loading, an error, no data).
const view = { ready: false, agents: [], allGroups: [], minGroups: [], groups: [], shown: 0, largest: 0 };

// One column, with a hub's agents under its row, instead of the list beside the agent table.
const stacked = window.matchMedia(stackedQuery);

// Without the Clipboard API (a page not served over HTTPS) the copy buttons are left out.
const canCopy = typeof navigator.clipboard?.writeText === "function";

const scopeLabel = () => (state.scope === "all" ? "All corporations" : state.corpName);

// ---- the agent table of one hub ----

function secBadgeHtml(security) {
  return `<span class="secbadge" style="--c:${secColor(security)}">${secLabel(security)}</span>`;
}

function countChips(group) {
  return [5, 4, 3, 2, 1]
    .filter((level) => group.counts[level] > 0)
    .map((level) => `<span class="countchip lv l${level}">L${level} <strong>×${group.counts[level]}</strong></span>`)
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

const COPY_ICON =
  '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5"/><path d="M10.5 3v-.5a1 1 0 0 0-1-1h-7a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1H3"/></svg>';

// A button that copies a name for pasting into the game. The hub's own button says what it does;
// a station heading gets the icon alone, right after the name it copies.
function copyButtonHtml(name, withText) {
  if (!canCopy) return "";
  if (withText) return `<button type="button" class="copybtn" data-copy="${escapeHtml(name)}">${COPY_ICON}<span class="copytext">Copy name</span></button>`;
  return `<button type="button" class="copybtn icon" data-copy="${escapeHtml(name)}" title="Copy the station name" aria-label="${escapeHtml(`Copy the name ${name}`)}">${COPY_ICON}</button>`;
}

// The rest of the page address a corporation link keeps: the current view without its
// corporation and its open hub. Set once for each agent table that is drawn.
let corpLinkRest = "";

function agentRowsHtml(agents, showCorp) {
  let html = "";
  for (const agent of sortedForDetail(agents)) {
    // In the all-corporations view one station can hold agents of several corporations; the
    // name links to the same view narrowed to that corporation.
    const corp = showCorp
      ? `<td class="corp"><a class="corplink" href="/agents/?corp=${encodeURIComponent(agent.corp_id)}${corpLinkRest}" data-corp="${escapeHtml(agent.corp_id)}" title="Show only the agents of this corporation">${escapeHtml(agent.corp_name ?? `Corp ${agent.corp_id}`)}</a></td>`
      : "";
    html +=
      `<tr><td class="lvl"><span class="lvlpill l${agent.level}">L${agent.level}</span></td>` +
      `<td class="agent">${escapeHtml(agent.agent_name)}${agentBadgesHtml(agent)}${arcChipHtml(agent)}</td>` +
      corp +
      `<td class="div">${escapeHtml(agent.division_name ?? "")}</td></tr>`;
  }
  return html;
}

// The agents of some stations as one table: a body for each station, the station with the most
// and highest agents first, and under its heading one line for each agent. Agents of one station
// can be worked without undocking, which is what makes a place a hub. `headings` is false for a
// single station whose name is already the title above the table.
function agentTableHtml(stations, headings) {
  const showCorp = state.scope === "all";
  let bodies = "";
  for (const station of stations) {
    let heading = "";
    if (headings) {
      const { orbit, facility } = stationParts(station.label, station.system);
      heading =
        `<tr class="strow"><th colspan="${showCorp ? 4 : 3}" scope="rowgroup">` +
        (orbit ? `<span class="storbit">${escapeHtml(orbit)}</span>` : "") +
        `<span class="stfac">${escapeHtml(facility)}</span>${copyButtonHtml(station.label, false)}</th></tr>`;
    }
    bodies += `<tbody>${heading}${agentRowsHtml(station.agents, showCorp)}</tbody>`;
  }
  return (
    `<table class="agtable${showCorp ? "" : " no-corp"}">` +
    `<colgroup><col class="c-lvl" /><col class="c-agent" />${showCorp ? '<col class="c-corp" />' : ""}<col class="c-div" /></colgroup>` +
    `<thead class="vh"><tr><th scope="col">Level</th><th scope="col">Agent</th>${showCorp ? '<th scope="col">Corporation</th>' : ""}<th scope="col">Division</th></tr></thead>` +
    `${bodies}</table>`
  );
}

// The heading of an agent table: the hub's name, its security and where it lies, the buttons
// that copy the name and open the map, and how many agents it has of each level. `security` is
// undefined for a constellation or a region, which have none.
function detailHeadHtml({ title, security, where, mapUrl, mapTitle, summary, chips }) {
  const map = mapUrl
    ? `<a class="maplink" href="${escapeHtml(mapUrl)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(mapTitle)}">Dotlan map</a>`
    : "";
  return (
    '<header class="dethead"><div class="dettitle">' +
    `<h2 class="sysname">${escapeHtml(title)}</h2>` +
    (security === undefined ? "" : secBadgeHtml(security)) +
    (where ? `<span class="where">${escapeHtml(where)}</span>` : "") +
    `<span class="detlinks">${copyButtonHtml(title, true)}${map}</span></div>` +
    `<div class="detsum"><span>${escapeHtml(summary)}</span><span class="countwrap">${chips}</span></div></header>`
  );
}

// The agent table of one hub.
function detailHtml(group) {
  const mode = state.group;
  const rest = pageQuery({ ...currentView(), corp: "", hub: null });
  corpLinkRest = rest ? `&amp;${escapeHtml(rest)}` : "";
  const agents = countOf(group.agents.length, "agent", "agents");
  const mapUrl = dotlanUrl(group, mode);
  if (mode === "system" || mode === "station") {
    const stations = rankGroups(group.agents, "station");
    // A station is one body of the table and already named by the title.
    const places = mode === "station" ? [group.system, group.constellation, group.region] : [group.constellation, group.region];
    return (
      detailHeadHtml({
        title: group.label,
        security: group.security,
        where: places.filter(Boolean).join(", "),
        mapUrl,
        mapTitle: `Open ${mode === "station" ? group.system : group.label} on Dotlan EveMaps in a new tab`,
        summary: mode === "station" ? agents : `${agents} in ${countOf(stations.length, "station", "stations")}`,
        chips: countChips(group)
      }) + agentTableHtml(stations, mode === "system")
    );
  }
  // Constellation or region: the same ranking applied to the systems inside it, each system a
  // section of its own with its stations under it.
  const sections = rankGroups(group.agents, "system")
    .map(
      (system) =>
        '<div class="syshead">' +
        `<h3 class="sysname">${escapeHtml(system.label)}</h3>${secBadgeHtml(system.security)}` +
        (mode === "region" && system.constellation ? `<span class="where">${escapeHtml(system.constellation)}</span>` : "") +
        `<span class="countwrap">${countChips(system)}</span></div>` +
        agentTableHtml(rankGroups(system.agents, "station"), true)
    )
    .join("");
  return (
    detailHeadHtml({
      title: group.label,
      where: group.region,
      mapUrl,
      mapTitle: `Open the map of ${mode === "region" ? group.label : group.region} on Dotlan EveMaps in a new tab`,
      summary: `${agents} in ${countOf(group.systemIds.size, "system", "systems")}`,
      chips: countChips(group)
    }) + sections
  );
}

// ---- the hub list ----

function sysMarksHtml(extra) {
  if (!extra || (!extra.story && !extra.epic)) return "";
  const marks =
    (extra.epic ? '<span class="sysmark epic" title="Epic-arc agent here">◆</span>' : "") +
    (extra.story ? '<span class="sysmark story" title="Storyline agent here">★</span>' : "");
  return `<span class="sysmarks">${marks}</span>`;
}

// Hub rows `from` (inclusive) to `to` (exclusive) of view.groups, as one HTML string. A row is a
// button that carries its index; one listener on the list handles every click. Its first line is
// the hub's name and a cell for each level, under the level headings of the list; its second
// line says where the hub is. Each button sits in its own .rankitem, which also holds the hub's
// agent table while it is open in the stacked layout: the open row then sticks to the top of the
// screen for as long as its table is on it.
function rowsHtml(from, to) {
  const mode = state.group;
  // System and station rows lie in one solar system, so they show its security.
  const leaf = mode === "system" || mode === "station";
  // Cross-type markers only make sense per-system in the Basic view (constellation/region
  // groups span multiple systems; the storyline/epic tabs already list those agents).
  const extras = mode === "system" && state.type === "basic" ? state.extras : null;
  let html = "";
  for (let index = from; index < to; index += 1) {
    const group = view.groups[index];
    const selected = group.key === state.selectedKey;
    // Every name is escaped once here and reused below; this runs for a hundred rows on each
    // filter click.
    const label = escapeHtml(group.label);
    let name = label;
    let where = escapeHtml(group.region);
    let saidWhere = where;
    if (mode === "station") {
      // A station's name is too long for one line: its orbit is the name, its facility the place.
      const parts = stationParts(group.label);
      name = escapeHtml(parts.orbit || parts.facility);
      saidWhere = escapeHtml(group.system);
      where = parts.orbit ? escapeHtml(parts.facility) : saidWhere;
    } else if (!leaf) {
      const systems = countOf(group.systemIds.size, "system", "systems");
      where = where ? `${where}, ${systems}` : systems;
      saidWhere = where;
    }
    let cells = "";
    for (let level = 5; level >= 1; level -= 1) {
      const count = group.counts[level];
      cells += count > 0 ? `<span class="lc l${level} h${heatStep(count, view.largest)}">${count}</span>` : '<span class="lc z">·</span>';
    }
    const total = group.agents.length;
    const security = leaf ? secLabel(group.security) : "";
    // What a screen reader says instead of a row of bare numbers.
    const said =
      label +
      (leaf ? `, security ${security}` : "") +
      (saidWhere ? `, ${saidWhere}` : "") +
      `, ${countOf(total, "agent", "agents")}: ${levelSummary(group.counts)}`;
    html +=
      '<div class="rankitem">' +
      `<button type="button" class="rankrow${selected ? " sel" : ""}" data-index="${index}"${rowStateAttributes(selected)} title="${label}" aria-label="${said}">` +
      `<span class="rk">${index + 1}</span>` +
      `<span class="name">${name}</span>` +
      `<span class="cells">${cells}<span class="tot">${total}</span></span>` +
      '<span class="chev" aria-hidden="true"></span>' +
      `<span class="meta">${leaf ? `<span class="secbadge" style="--c:${secColor(group.security)}">${security}</span>` : ""}<span class="where">${where}</span>${extras ? sysMarksHtml(extras.get(group.key)) : ""}</span>` +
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
  return `${countOf(left, groupNoun(1), groupNoun(2))} not shown`;
}

// The footer under the shown hubs while more match than are drawn.
function moreHtml() {
  const left = view.groups.length - view.shown;
  if (left <= 0) return "";
  return `<div class="rankmore" id="rankMore"><button type="button" id="rankMoreButton">${moreButtonText(left)}</button><span id="rankMoreNote">${moreNoteText(left)}</span></div>`;
}

// What the list says instead of hubs, with a button that gets the visitor out when there is one:
// `action` is "reset" (the filters), "clear-name" (the typed name) or "retry" (the request).
function noteHtml(message, action, label) {
  const button = action ? `<button type="button" data-action="${action}">${escapeHtml(label)}</button>` : "";
  return `<div class="rank-empty"><p>${escapeHtml(message)}</p>${button}</div>`;
}

// Why no hub is listed although agents are loaded, and the one step back.
function noMatchHtml() {
  const reason = emptyReason({ matchingAgents: view.agents.length, hubs: view.allGroups.length, hubsWithMinimum: view.minGroups.length });
  if (reason === "name") return noteHtml(`No ${groupNoun(1)} name contains "${state.hubQuery.trim()}".`, "clear-name", "Clear the name");
  if (reason === "minimum") return noteHtml(`No ${groupNoun(1)} has ${state.min} or more of these agents.`, "reset", "Reset filters");
  return noteHtml("No agents match these filters.", "reset", "Reset filters");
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
  $("rankRows").innerHTML = html;
  $("rankScroll").scrollTop = 0;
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
// list, or under the selected row when stacked. With no hub selected there is no table: the
// list is empty and says why, or the stacked layout waits for a tap.
function showDetail() {
  const detail = $("detail");
  const index = selectedIndex();
  if (index === -1) {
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
    const next = state.selectedKey === group.key ? null : group.key;
    setSelection(next);
    state.picked = next !== null;
    // The row itself may be stuck to the top of the screen now; its .rankitem is where the row
    // really is in the list.
    window.scrollBy(0, row.parentElement.getBoundingClientRect().top - before);
    scheduleUrl();
    return;
  }
  if (state.selectedKey !== group.key) {
    setSelection(group.key);
    revealDetail();
  }
  state.picked = true;
  scheduleUrl();
}

// The keyboard moves through the list: the hub at `index` takes the focus, and in the wide
// layout it is also the hub whose agents show.
function moveTo(index) {
  rowAt(index).focus();
  if (stacked.matches) return;
  const key = view.groups[index].key;
  if (state.selectedKey !== key) {
    setSelection(key);
    revealDetail();
  }
  state.picked = true;
  scheduleUrl();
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

// The list says `message` instead of showing hubs: the agents are not there (no import yet, a
// corporation without agents, a request that failed).
function renderMessage(message, action, label) {
  view.ready = false;
  view.groups = [];
  view.shown = 0;
  state.selectedKey = null;
  state.picked = false;
  replaceRows(noteHtml(message, action, label));
  showDetail();
}

// A hub opened by a link is brought on screen: under the top bar when stacked, and in the middle
// of the list's own box when wide. The top bar is measured first: this runs as soon as the agents
// arrive, which can be before the size watcher has reported the bar's final height. When wide the
// box is scrolled by hand, because scrollIntoView would scroll the page as well.
function revealSelectedRow() {
  const index = selectedIndex();
  if (index === -1) return;
  const row = rowAt(index);
  fitToChrome();
  if (stacked.matches) {
    row.scrollIntoView({ block: "start" });
    return;
  }
  const scroller = $("rankScroll");
  const box = scroller.getBoundingClientRect();
  const place = row.getBoundingClientRect();
  scroller.scrollTop += place.top - box.top - (box.height - place.height) / 2;
}

// The list for the current name filter: the first page of hubs, the selection and the agent table.
// Runs alone when only the typed name changed, because the hubs are already ranked. `reveal` is
// set when the page address names the open hub: the list is then drawn as far as that hub.
function renderHubs({ reveal = false } = {}) {
  view.groups = matchingName(view.minGroups, state.hubQuery);
  view.shown = Math.min(view.groups.length, RANK_PAGE);
  // A hub the layout chose by itself does not outlive the list it was first in.
  if (!state.picked) state.selectedKey = null;
  if (reveal && state.selectedKey !== null) {
    const index = view.groups.findIndex((group) => group.key === state.selectedKey);
    if (index >= view.shown) view.shown = shownThrough(index, view.groups.length);
  }
  const kept = keptSelection(view.groups.slice(0, view.shown), state.selectedKey, stacked.matches);
  if (kept !== state.selectedKey) state.picked = false;
  state.selectedKey = kept;
  replaceRows(view.groups.length === 0 ? noMatchHtml() : rowsHtml(0, view.shown) + moreHtml());
  showDetail();
  showStatus();
  scheduleUrl();
  if (reveal && state.picked) revealSelectedRow();
}

function render({ reveal = false } = {}) {
  showFilterState();
  if (state.loading) return;
  $("rankList").dataset.group = state.group;
  if (state.emptyReason === "no_agent_data") {
    renderMessage("Agent data has not been imported on this deployment yet. Try again later.");
    setStatus(`${scopeLabel()}: agent data unavailable`);
    return;
  }
  if (state.agents.length === 0) {
    renderMessage(state.scope === "all" ? "No mission agents are available." : "This corporation has no regular mission agents.");
    setStatus(`${scopeLabel()}: no mission agents`);
    return;
  }

  view.agents = filterAgents(state.agents, state);
  view.allGroups = rankGroups(view.agents, state.group, state.sort);
  view.largest = largestCell(view.allGroups);
  // Minimum-density gate: hide hubs with fewer than the chosen number of matching agents
  // ("show me systems with at least N L4 Security agents"). "1" means no minimum.
  view.minGroups = withMinimum(view.allGroups, Number(state.min));
  view.ready = true;
  renderHubs({ reveal });
}

function setStatus(text) {
  $("statusLine").textContent = text;
}

// The line under the page title: what the filters left, and what the minimum and the typed name
// left of that.
function showStatus() {
  const count = view.agents.length;
  let status = `${scopeLabel()}: ${formatCount(count)} ${typeLabels[state.type]}${count === 1 ? "agent" : "agents"} in ${countOf(view.allGroups.length, groupNoun(1), groupNoun(2))}`;
  const minimum = Number(state.min);
  if (minimum > 1) status += `, ${formatCount(view.minGroups.length)} with ${minimum} or more`;
  const query = state.hubQuery.trim();
  if (query) status += `, ${formatCount(view.groups.length)} named "${query}"`;
  setStatus(status);
}

// ---- the view in the page address ----

function currentView() {
  return {
    corp: $("corp").value,
    group: state.group,
    type: state.type,
    sec: state.sec,
    level: state.level,
    division: state.division,
    locator: state.locator,
    min: state.min,
    sort: state.sort,
    hub: state.picked ? state.selectedKey : null
  };
}

let writtenQuery = null;

function writeUrl() {
  const query = pageQuery(currentView());
  if (query === writtenQuery) return;
  writtenQuery = query;
  history.replaceState(null, "", query ? `${window.location.pathname}?${query}` : window.location.pathname);
}

// The address follows the view a moment later and only when it differs: arrow keys held down
// change the open hub many times a second, and Safari refuses more than 100 address changes in
// 30 seconds.
const scheduleUrl = debounce(writeUrl, 400);

// ---- the filter card ----

function pressSegment(containerId, value) {
  for (const button of $(containerId).children) {
    button.setAttribute("aria-pressed", String(button.dataset.value === value));
  }
}

// "Reset filters" shows while a filter is on. The folded card of the stacked layout also counts
// the filters that are on and names them, so they are not forgotten behind the fold.
function showFilterState() {
  const names = activeFilterNames(state);
  $("filterReset").hidden = names.length === 0;
  $("filterCount").hidden = names.length === 0;
  $("filterCount").textContent = String(names.length);
  $("filterSummary").textContent = names.join(", ");
}

function resetFilters() {
  for (const [containerId, key] of FILTER_SEGMENTS) {
    state[key] = FILTER_OFF[key];
    pressSegment(containerId, state[key]);
  }
  updateFilterAvailability();
  render();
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
    pressSegment(containerId, "all");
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

// ---- loading ----

// Monotonic load token: the corp combobox and "All corporations" can fire overlapping loads, and
// the all-corps payload is large/slow, so a stale response must not overwrite a newer view.
let loadToken = 0;

// The hub the page address names. It is opened by the first load that succeeds and then dropped.
let hubFromAddress = null;

// The script in the head of index.html starts the first agents request before this module has
// arrived and leaves it in window.eveAgentsEarly. It is taken once, and used only when it asked
// for the URL this load wants.
function takeEarlyRequest(url) {
  const early = window.eveAgentsEarly;
  window.eveAgentsEarly = null;
  return early && early.url === url ? early.request : null;
}

// What the list says when the agents did not arrive: what happened, in words a visitor can act on.
function loadFailureMessage(error) {
  if (error?.status === 429) return apiErrorMessage(error);
  if (error?.status) return `The agents could not be loaded: the server answered ${error.status}.`;
  if (error instanceof TypeError) return "The agents could not be loaded: the server did not answer. Check the connection.";
  return `The agents could not be loaded: ${apiErrorMessage(error)}`;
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
    if (!response.ok) throw Object.assign(new Error("agents request failed"), { status: response.status, retryAfter: response.headers.get("Retry-After") });
    const data = await response.json();
    if (token !== loadToken) return;
    state.scope = data.scope ?? state.scope;
    state.corpName = corpId ? (data.corp_name ?? state.corpName) : "";
    state.agents = Array.isArray(data.agents) ? data.agents : [];
    state.extras = systemExtras(state.agents);
    state.emptyReason = data.empty_reason ?? null;
  } catch (error) {
    if (token !== loadToken) return;
    state.agents = [];
    state.extras = new Map();
    state.emptyReason = null;
    state.loading = false;
    updateFilterAvailability();
    showFilterState();
    renderMessage(loadFailureMessage(error), "retry", "Try again");
    setStatus("Failed to load agents");
    return;
  }
  // New agents, new hubs: nothing is open, except the hub a link asked for.
  state.selectedKey = hubFromAddress;
  state.picked = hubFromAddress !== null;
  hubFromAddress = null;
  state.loading = false;
  updateFilterAvailability();
  render({ reveal: state.picked });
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
    scheduleUrl();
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

// ---- wiring ----

// A row of buttons sets one value of the view. A click on the button that is already pressed
// changes nothing, so it does not redraw the list.
function wireSegment(containerId, key, afterChange) {
  $(containerId).addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!button || !button.dataset.value || state[key] === button.dataset.value) return;
    state[key] = button.dataset.value;
    pressSegment(containerId, state[key]);
    if (afterChange) afterChange();
    render();
  });
}

initializeDiagnostics();
wireSegment("groupFilter", "group");
// Type switches the loaded buckets client-side; refresh which level/division/sec options the
// new tab can satisfy.
wireSegment("typeFilter", "type", updateFilterAvailability);
wireSegment("secFilter", "sec");
wireSegment("levelFilter", "level");
wireSegment("divisionFilter", "division");
wireSegment("locatorFilter", "locator");
// Minimum agents per hub: the density gate behind "show me places with at least N agents".
wireSegment("minFilter", "min");
// The level headings of the list: a click ranks the hubs by that column.
wireSegment("sortFilter", "sort");

$("filterReset").addEventListener("click", resetFilters);

// Stacked layout: the button that opens and closes the filter groups.
$("filterToggle").addEventListener("click", () => {
  const open = $("filterbar").classList.toggle("is-open");
  $("filterToggle").setAttribute("aria-expanded", String(open));
});

// One listener for the whole hub list: its rows are replaced as HTML on every filter change.
$("rankRows").addEventListener("click", (event) => {
  if (event.target.closest("#rankMoreButton")) {
    showMore();
    return;
  }
  // The button of a message the list shows instead of hubs.
  const action = event.target.closest("[data-action]")?.dataset.action;
  if (action === "reset") {
    resetFilters();
    return;
  }
  if (action === "clear-name") {
    state.hubQuery = "";
    $("hubSearch").value = "";
    renderHubs();
    $("hubSearch").focus();
    return;
  }
  if (action === "retry") {
    void loadAgents();
    return;
  }
  const row = event.target.closest(".rankrow");
  if (row) onRowClick(row);
});

// Up and Down move through the hubs, Home and End jump to the first and the last one drawn. Up
// from the first hub returns to the name filter, and Down past the last drawn hub draws more.
$("rankRows").addEventListener("keydown", (event) => {
  const row = event.target.closest(".rankrow");
  if (!row || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const index = Number(row.dataset.index);
  let next;
  if (event.key === "ArrowDown") next = index + 1;
  else if (event.key === "ArrowUp") next = index - 1;
  else if (event.key === "Home") next = 0;
  else if (event.key === "End") next = view.shown - 1;
  else return;
  event.preventDefault();
  if (next < 0) {
    $("hubSearch").focus();
    return;
  }
  if (next >= view.groups.length) return;
  if (next >= view.shown) showMore();
  moveTo(next);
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
// Down from the name filter enters the list at the open hub, or at the first one.
$("hubSearch").addEventListener("keydown", (event) => {
  if (event.key !== "ArrowDown" || view.shown === 0) return;
  event.preventDefault();
  moveTo(Math.max(0, selectedIndex()));
});

// The agent table: a copy button puts a name on the clipboard, and a corporation's name narrows
// the page to that corporation without loading the page again.
function flashCopy(button, mark, said) {
  button.classList.add(mark);
  const text = button.querySelector(".copytext");
  if (text) text.textContent = mark === "is-done" ? "Copied" : "Not copied";
  $("copyStatus").textContent = said;
  setTimeout(() => {
    button.classList.remove(mark);
    if (text) text.textContent = "Copy name";
  }, 1600);
}

async function copyName(button) {
  const name = button.dataset.copy;
  try {
    await navigator.clipboard.writeText(name);
    flashCopy(button, "is-done", `Copied ${name}`);
  } catch {
    // The browser refused (no permission, or the page lost the focus): say so, loudly enough.
    flashCopy(button, "is-failed", `The browser did not allow copying. Select ${name} and copy it by hand.`);
  }
}

$("detail").addEventListener("click", (event) => {
  const copy = event.target.closest("[data-copy]");
  if (copy) {
    void copyName(copy);
    return;
  }
  const corp = event.target.closest("a[data-corp]");
  // A plain click narrows this page; with a modifier key the link opens the way links do.
  if (!corp || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  selectCorp({ corp_id: corp.dataset.corp, name: corp.textContent });
  window.scrollTo({ top: 0 });
});

// Crossing the 860px breakpoint moves the agent table between the right column and the list, and
// the rows change what they announce (expanded or current), so the list is drawn again.
stacked.addEventListener("change", () => {
  if (view.ready) renderHubs();
  fitList();
});

// Wide layout: the hub list ends 18px above the bottom of the window. Its top edge lies under
// the filter card until the page has scrolled that card away, and under the top bar from then
// on; the stylesheet sizes the list from that edge, which is measured here.
let listTop = -1;

function fitList() {
  if (stacked.matches) return;
  const top = Math.round($("rankList").getBoundingClientRect().top);
  if (top === listTop) return;
  listTop = top;
  document.documentElement.style.setProperty("--agents-list-top", `${top}px`);
}

window.addEventListener("scroll", fitList, { passive: true });
window.addEventListener("resize", fitList);

// The top bar grows when its text wraps and the filter card when its groups wrap: the
// stylesheet takes the bar's height from here, and the list is fitted again. The work waits for
// the next frame: fitting the list can add or remove the page's scroll bar, which resizes the
// watched elements again, and a resize observer that causes a resize in its own callback makes
// the browser report an error.
function fitToChrome() {
  document.documentElement.style.setProperty("--agents-topbar", `${pinnedTopbarHeight()}px`);
  fitList();
}

// The height the pinned top bar covers at the top of the window. On a phone the bar is not
// pinned and scrolls away with the page (web/shared/base.css), so nothing has to clear it: 0.
function pinnedTopbarHeight() {
  const bar = $("agentsTopbar");
  return getComputedStyle(bar).position === "sticky" ? Math.round(bar.getBoundingClientRect().height) : 0;
}

let fitQueued = false;
const sizeWatcher = new ResizeObserver(() => {
  if (fitQueued) return;
  fitQueued = true;
  requestAnimationFrame(() => {
    fitQueued = false;
    fitToChrome();
  });
});
sizeWatcher.observe($("agentsTopbar"));
sizeWatcher.observe($("filterbar"));
// Once now, so the list has its size before the agents arrive.
fitToChrome();

const corpChanged = debounce(() => {
  if (resolveCorpSelection()) {
    scheduleUrl();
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

// The view the page address asks for: every row of buttons shows its value before the agents
// arrive, and the hub it names is opened by the first load.
const initial = parsePageQuery(window.location.search);
$("corp").value = initial.corp;
for (const [containerId, key] of SEGMENTS) {
  state[key] = initial[key];
  pressSegment(containerId, state[key]);
}
hubFromAddress = initial.hub;
showFilterState();

void loadCorpOptions().then(() => {
  const selected = state.corpById.get($("corp").value);
  if (selected) {
    $("corpSearch").value = selected.name;
    state.corpName = selected.name;
  }
});
void loadAgents();
