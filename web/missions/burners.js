// /missions/burners: the Anomic burners mission guide. One scrollable page: a side menu (content
// types plus the guide sections; below 900px the sections fold into a "Jump to" bar that sticks to
// the top) and category sections of mission cards. A card shows the matchup (your ship against the
// burner), the fits to choose from, then the fit under your ship and the steps under the burner.
// DOM building follows the el() convention used by app.js/detail.js; the DOM-free logic lives in
// burners-util.js, where it is unit tested without a browser.
import { apiErrorMessage, apiFetch, initializeDiagnostics, responseError } from "./diagnostics.js";
import { installBetaNotice } from "./beta-notice.js";
import { el } from "./dom-util.js";
import {
  difficultyLabel,
  difficultyLevel,
  factsEntries,
  findEnemyShips,
  fitView,
  guideCounts,
  keyFacts,
  missionNameLookup,
  nextTabIndex,
  phoneQuery,
  railFoldQuery,
  readingLine,
  sectionAt,
  sortVariants,
  splitEnemy
} from "./burners-util.js";

const DATA_URL = "/api/burners";

initializeDiagnostics();
installBetaNotice();

function required(selector) {
  const node = document.querySelector(selector);
  if (!node) throw new Error(`burners.js: ${selector} is missing from burners.html`);
  return node;
}

const elements = {
  toc: required("#burnersToc"),
  jump: required("#burnersJump"),
  jumpCurrent: required("#burnersJumpCurrent"),
  main: required("#burnersMain"),
  status: required("#statusLine")
};

const railFold = window.matchMedia(railFoldQuery);
const phone = window.matchMedia(phoneQuery);
const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

// Ship type ids from the payload (name -> typeID), used for the ship pictures. Populated once the
// guide loads.
let SHIP_IDS = {};

// Every fit's module list, so a change between phone and wider layouts can fold or open them all.
const fitLists = [];

// ---- ship picture: a fixed-size tile, so nothing shifts while the image loads. On a failed load
// the <img> is hidden and the tile stays as a plain panel, never a broken-image glyph. A ship name
// that is not in the payload's ship_type_ids map gets a two-letter badge instead. The name always
// stands in text next to the tile, so the image itself carries no alt text. ----
function shipPicture(shipName, modifier = "") {
  const tile = el("span", { class: modifier ? `burner-ship ${modifier}` : "burner-ship", title: shipName });
  const typeId = SHIP_IDS[shipName];
  if (!typeId) {
    tile.append(el("span", { class: "burner-ship-initials", "aria-hidden": "true", text: shipName.slice(0, 2).toUpperCase() }));
    return tile;
  }
  const img = el("img", {
    class: "burner-ship-img",
    width: 64,
    height: 64,
    loading: "lazy",
    decoding: "async",
    src: `https://images.evetech.net/types/${typeId}/render?size=128`,
    alt: ""
  });
  img.addEventListener("error", () => {
    img.style.display = "none";
  });
  tile.append(img);
  return tile;
}

// The tile for an enemy line that names no known ship (fighter waves, an unnamed frigate).
function unknownEnemyTile() {
  return el("span", {
    class: "burner-ship is-unknown",
    "aria-hidden": "true",
    html: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7" /><path d="M12 2v5m0 10v5M2 12h5m10 0h5" /></svg>'
  });
}

// ---- clipboard ----
async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through to the legacy path below */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function copyButton(label, text, extra = {}) {
  const btn = el("button", { type: "button", class: "button burner-copy", text: label, ...extra });
  btn.addEventListener("click", async () => {
    const ok = await copyText(text);
    btn.textContent = ok ? "Copied" : "Copy failed";
    btn.classList.toggle("is-failed", !ok);
    btn.disabled = true;
    setTimeout(() => {
      btn.textContent = label;
      btn.classList.remove("is-failed");
      btn.disabled = false;
    }, 1500);
  });
  return btn;
}

// ---- small building blocks ----
function paragraphs(list) {
  return (list || []).map((text) => el("p", { class: "burner-para", text }));
}

function keyFactsList(subject) {
  const facts = keyFacts(subject);
  if (!facts.length) return null;
  return el(
    "dl",
    { class: "burner-keys" },
    facts.flatMap((fact) => [el("dt", { text: fact.label }), el("dd", { text: fact.value })])
  );
}

function tierMeter(difficulty) {
  const label = difficultyLabel(difficulty);
  if (!label) return null;
  const level = difficultyLevel(difficulty);
  return el("span", { class: "burner-tier" }, [
    el(
      "span",
      { class: "burner-tier-bars", "aria-hidden": "true" },
      [1, 2, 3].map((step) => el("i", { class: step <= level ? "is-on" : "" }))
    ),
    label
  ]);
}

function factsStrip(facts) {
  const entries = factsEntries(facts);
  if (!entries.length) return null;
  return el(
    "dl",
    { class: "burner-facts" },
    entries.map(([label, value]) => el("div", { class: "burner-fact" }, [el("dt", { text: label }), el("dd", { text: value })]))
  );
}

function alertBox(title, items, modifier = "") {
  const box = el("div", { class: modifier ? `burner-alert ${modifier}` : "burner-alert", role: "note" });
  if (items.length === 1) box.append(el("strong", { text: `${title}: ` }), items[0]);
  else box.append(el("strong", { text: title }), el("ul", {}, items.map((item) => el("li", { text: item }))));
  return box;
}

// ---- fit panel: the ship and fit name, the copy button, then the module list. The list is a
// <details> so a phone can fold it (the copy button stays in view); on wider screens it is open
// and its summary is hidden (burners.css). ----
function fitRow(count, name, extra = null, empty = false) {
  return el("li", { class: empty ? "burner-fit-row is-empty" : "burner-fit-row" }, [
    el("span", { class: "burner-fit-count", text: count > 1 ? `${count}×` : "" }),
    el("span", { class: "burner-fit-item" }, extra ? [name, " ", extra] : name)
  ]);
}

function buildFit(eft, subjectName) {
  if (!eft) return null;
  const fit = fitView(eft);
  const shipName = fit.shipName || "Ship";
  const contents = [`${fit.moduleCount} ${fit.moduleCount === 1 ? "module" : "modules"}`];
  if (fit.cargo.length) contents.push(`${fit.cargo.length} cargo ${fit.cargo.length === 1 ? "line" : "lines"}`);

  const list = el("details", { class: "burner-fit-list" }, [
    el("summary", { text: contents.join(", ") }),
    el("ul", { class: "burner-fit-rows" }, fit.rows.map((row) => fitRow(row.count, row.name, null, row.empty)))
  ]);
  if (fit.cargo.length) {
    list.append(
      el("div", { class: "burner-fit-cargo-label", text: "Cargo, charges and drones" }),
      el(
        "ul",
        { class: "burner-fit-rows" },
        fit.cargo.map((item) => fitRow(1, item.name, el("span", { class: "burner-fit-qty", text: `×${item.quantity.toLocaleString("en-US")}` })))
      )
    );
  }
  list.open = !phone.matches;
  fitLists.push(list);

  return el("div", { class: "burner-fit", role: "group", "aria-label": `${shipName} fit for ${subjectName}` }, [
    el("div", { class: "burner-fit-head" }, [
      el("div", { class: "burner-fit-heading" }, [
        el("div", { class: "burner-fit-title", text: `${shipName} fit` }),
        el("div", { class: "burner-fit-name", text: fit.fitName })
      ]),
      copyButton("Copy fit", eft, { title: "Copies the whole fit as EFT text, ready to import in game." })
    ]),
    list
  ]);
}

// The lower half of a card. The fit sits on the left, under "Your ship"; how to fly it sits on the
// right, under the burner. Where the card is too narrow for two columns burners.css stacks them
// and moves the steps above the fit.
function cardBody(flying, fit) {
  return el("div", { class: "burner-body" }, fit ? [fit, flying] : [flying]);
}

// ---- one fit variant: its fit and how to fly it ----
function buildVariantBody(variant, missionName) {
  const flying = el("div", { class: "burner-flying" });
  const keys = keyFactsList(variant);
  if (keys) flying.append(keys);
  if (variant.quick?.note) flying.append(el("p", { class: "burner-note", text: variant.quick.note }));
  const steps = variant.instructions || [];
  if (steps.length === 1) flying.append(el("p", { class: "burner-step", text: steps[0] }));
  else if (steps.length > 1) flying.append(el("ol", { class: "burner-steps" }, steps.map((step) => el("li", { text: step }))));
  if (variant.warnings?.length) flying.append(alertBox("Warning", variant.warnings));

  return cardBody(flying, buildFit(variant.eft, missionName));
}

// The "your ship" side of the matchup: it follows the selected fit.
function yourShipContents(variant) {
  return [
    el("div", { class: "burner-side-pics" }, [shipPicture(variant.ship)]),
    el("div", { class: "burner-side-text" }, [
      el("div", { class: "burner-side-label", text: "Your ship" }),
      el("div", { class: "burner-side-name", text: variant.ship }),
      el("div", { class: "burner-side-rest", text: `Fit by ${variant.author || "bears"}` })
    ])
  ];
}

function enemySide(enemyLine) {
  const ships = findEnemyShips(enemyLine, Object.keys(SHIP_IDS)).slice(0, 4);
  const enemy = splitEnemy(enemyLine);
  const text = el("div", { class: "burner-side-text" }, [
    el("div", { class: "burner-side-label", text: "Against" }),
    el("div", { class: "burner-side-name", text: enemy.main })
  ]);
  if (enemy.rest) text.append(el("div", { class: "burner-side-rest", text: enemy.rest }));
  const many = ships.length > 1;
  return el("div", { class: many ? "burner-side burner-side-enemy has-many" : "burner-side burner-side-enemy" }, [
    el("div", { class: many ? "burner-side-pics has-many" : "burner-side-pics" }, ships.length ? ships.map((ship) => shipPicture(ship)) : [unknownEnemyTile()]),
    text
  ]);
}

function buildMission(mission) {
  const variants = sortVariants(mission.variants);
  if (!variants.length) throw new Error(`burners.js: mission ${mission.id} has no fits`);

  const yours = el("div", { class: "burner-side burner-side-yours" }, yourShipContents(variants[0]));
  const head = el("header", { class: "burner-mission-head" }, [
    el("h3", { text: mission.name }),
    el("div", { class: "burner-matchup" }, [yours, enemySide(mission.enemy || "")])
  ]);
  const article = el("article", { id: mission.id, class: "burner-mission", dataset: { observeSection: "" } }, [head]);

  if (mission.caveat) article.append(alertBox("Caveat", [mission.caveat], "is-danger burner-caveat"));

  if (variants.length === 1) {
    article.append(buildVariantBody(variants[0], mission.name));
    return article;
  }

  // Several fits: a row of tabs, one panel each. Arrow keys move between the tabs.
  const tabs = [];
  const panels = [];
  const select = (index, focus) => {
    tabs.forEach((tab, i) => {
      const active = i === index;
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.tabIndex = active ? 0 : -1;
      panels[i].hidden = !active;
    });
    yours.replaceChildren(...yourShipContents(variants[index]));
    if (focus) tabs[index].focus();
  };
  variants.forEach((variant, i) => {
    const tab = el(
      "button",
      {
        type: "button",
        class: "burner-tab",
        role: "tab",
        id: `${mission.id}-tab-${i}`,
        "aria-controls": `${mission.id}-panel-${i}`,
        "aria-selected": i === 0 ? "true" : "false"
      },
      [shipPicture(variant.ship, "is-small"), el("span", { text: variant.label })]
    );
    tab.tabIndex = i === 0 ? 0 : -1;
    tab.addEventListener("click", () => select(i, false));
    tab.addEventListener("keydown", (event) => {
      const next = nextTabIndex(i, variants.length, event.key);
      if (next == null) return;
      event.preventDefault();
      select(next, true);
    });
    tabs.push(tab);

    const panel = el("div", { class: "burner-panel", role: "tabpanel", id: `${mission.id}-panel-${i}`, "aria-labelledby": tab.id }, [
      buildVariantBody(variant, mission.name)
    ]);
    panel.hidden = i !== 0;
    panels.push(panel);
  });
  head.append(
    el("div", { class: "burner-tabs-row" }, [
      el("span", { class: "burner-tabs-label", text: `${variants.length} fits` }),
      el("div", { class: "burner-tabs", role: "tablist", "aria-label": `Fits for ${mission.name}` }, tabs)
    ])
  );
  article.append(...panels);
  return article;
}

function buildCategory(cat) {
  const header = el("div", { class: "burner-category-header" }, [el("h2", { text: cat.name })]);
  const meter = tierMeter(cat.difficulty);
  if (meter) header.append(meter);

  const section = el("section", { id: cat.id, class: "burner-category", dataset: { observeSection: "", difficulty: cat.difficulty || "none" } }, [header]);
  const strip = factsStrip(cat.facts);
  if (strip) section.append(strip);
  if (cat.overview?.length) section.append(el("div", { class: "burner-overview" }, paragraphs(cat.overview)));
  section.append(el("div", { class: "burner-missions" }, (cat.missions || []).map(buildMission)));
  return section;
}

// ---- "Getting started": location advice, skill plans, implants/boosters/drugs ----
function buildSkillPlan(plan) {
  const skillsText = (plan.skills || []).join("\n");
  const body = el("div", { class: "burner-subdetails-body" });
  if (plan.notes) body.append(el("p", { class: "burner-para", text: plan.notes }));
  body.append(
    el("div", { class: "burner-copy-row" }, [copyButton("Copy skill plan", skillsText)]),
    el("pre", { class: "burner-skill-list", text: skillsText })
  );
  return el("details", { class: "burner-subdetails" }, [
    el("summary", {}, [el("span", { text: plan.name }), el("span", { class: "burner-skill-meta", text: `${(plan.skills || []).length} entries` })]),
    body
  ]);
}

function buildImplants(extras) {
  const ib = extras.implants_boosters || {};
  const body = el("div", { class: "burner-subdetails-body" }, paragraphs(ib.paragraphs));
  body.append(
    el(
      "div",
      { class: "burner-implant-grid" },
      (ib.implant_sets || []).map((s) =>
        el("div", { class: "burner-implant-card" }, [el("h4", { text: s.name }), el("ul", {}, (s.items || []).map((it) => el("li", { text: it })))])
      )
    ),
    el("div", { class: "mission-table" }, [
      el("table", { class: "burner-drug-table" }, [
        el("thead", {}, [el("tr", {}, [el("th", { text: "Drug" }), el("th", { text: "Slot" }), el("th", { text: "Effect" })])]),
        el("tbody", {}, (ib.drugs || []).map((d) => el("tr", {}, [el("td", { text: d.name }), el("td", { text: d.slot }), el("td", { text: d.effect })])))
      ])
    ])
  );
  return el("details", { class: "burner-subdetails" }, [el("summary", {}, [el("span", { text: "Implants, boosters and drugs" })]), body]);
}

function buildGettingStarted(extras) {
  const loc = extras.location_advice || {};
  const locBlock = el("div", {}, [el("h4", { class: "burner-subheading", text: loc.title || "Choosing a location" }), ...paragraphs(loc.paragraphs)]);
  const skillsBlock = el("div", {}, [
    el("h4", { class: "burner-subheading", text: "Recommended skill plans" }),
    ...paragraphs((extras.recommended_skills || {}).paragraphs),
    el("div", { class: "burner-skill-plans" }, (extras.skill_plans || []).map(buildSkillPlan))
  ]);
  return el("details", { id: "getting-started", class: "burner-details", dataset: { observeSection: "" } }, [
    el("summary", {}, [
      el("span", { class: "burner-details-title", text: "Getting started" }),
      el("span", { class: "burner-details-hint", text: "Where to run burners, skill plans, implants and boosters" })
    ]),
    el("div", { class: "burner-details-body" }, [locBlock, skillsBlock, buildImplants(extras)])
  ]);
}

// ---- Advanced builds: unified fits + pinnacle archive. A unified build is laid out like a
// mission card: the hull and the missions it covers on top, the fit below the hull, what to do per
// mission below the missions. ----
function buildUnifiedBuild(build, nameLookup) {
  const fit = fitView(build.eft);
  const shipName = fit.shipName || "Ship";
  const covers = el(
    "div",
    { class: "burner-covers" },
    (build.covers || []).map((id) => el("a", { class: "burner-cover", href: `#${id}`, dataset: { target: id }, text: nameLookup.get(id) || id }))
  );
  const head = el("header", { class: "burner-mission-head" }, [
    el("h3", { text: build.name }),
    el("div", { class: "burner-matchup" }, [
      el("div", { class: "burner-side burner-side-yours" }, [
        el("div", { class: "burner-side-pics" }, [shipPicture(shipName)]),
        el("div", { class: "burner-side-text" }, [el("div", { class: "burner-side-label", text: "Your ship" }), el("div", { class: "burner-side-name", text: shipName })])
      ]),
      el("div", { class: "burner-side burner-side-covers" }, [
        el("div", { class: "burner-side-text" }, [el("div", { class: "burner-side-label", text: "One fit for" }), covers])
      ])
    ])
  ]);

  const flying = el("div", { class: "burner-flying" });
  const keys = keyFactsList(build);
  if (keys) flying.append(keys);
  flying.append(
    el(
      "div",
      { class: "burner-per-mission" },
      (build.per_mission || []).map((pm) =>
        el("div", { class: "burner-per-mission-item" }, [
          el("div", { class: "burner-per-mission-head" }, [
            el("span", { class: "burner-per-mission-name", text: pm.mission }),
            el("span", { class: "burner-per-mission-ammo", text: `Ammo: ${pm.ammo}` })
          ]),
          el("p", { class: "burner-step", text: pm.instructions })
        ])
      )
    )
  );
  for (const note of build.notes || []) flying.append(el("p", { class: "burner-note", text: note }));

  return el("article", { id: build.id, class: "burner-mission burner-build" }, [head, cardBody(flying, buildFit(build.eft, build.name))]);
}

function buildPinnacle(pin) {
  if (!pin) return null;
  return el("div", { class: "burner-pinnacle-card" }, [
    el("h3", { text: "Pinnacle collection" }),
    ...paragraphs((pin.paragraphs || []).slice(0, 2)),
    el("ul", {}, (pin.build_list || []).map((b) => el("li", { text: b }))),
    el("a", { class: "button ghost", href: pin.archive_url, target: "_blank", rel: "noopener noreferrer", text: "HateLesS build archive on EveWorkbench" })
  ]);
}

function buildAdvancedBuilds(data) {
  const nameLookup = missionNameLookup(data.categories || []);
  const missionsWrap = el(
    "div",
    { class: "burner-missions" },
    (data.unified_builds || []).map((b) => buildUnifiedBuild(b, nameLookup))
  );
  const pinnacle = buildPinnacle(data.pinnacle_collection);
  if (pinnacle) missionsWrap.append(pinnacle);
  return el("section", { id: "advanced-builds", class: "burner-category", dataset: { observeSection: "", difficulty: "none" } }, [
    el("div", { class: "burner-category-header" }, [el("h2", { text: "Advanced builds" })]),
    el("div", { class: "burner-overview" }, [
      el("p", { class: "burner-para", text: "Unified fits that cover more than one burner mission on a single hull, plus a curated archive of community builds." })
    ]),
    missionsWrap
  ]);
}

// ---- side menu: the guide sections ----
function tocLink(targetId, label, extraClass) {
  return el("a", { class: `codex-nav-item ${extraClass}`, href: `#${targetId}`, dataset: { target: targetId }, text: label });
}

function buildToc(data) {
  const nodes = [tocLink("getting-started", "Getting started", "burner-toc-top")];
  for (const cat of data.categories || []) {
    nodes.push(
      el("div", { class: "burner-toc-group", dataset: { difficulty: cat.difficulty || "none" } }, [
        tocLink(cat.id, cat.name, "burner-toc-heading"),
        el(
          "div",
          { class: "burner-toc-missions" },
          (cat.missions || []).map((m) => tocLink(m.id, m.name, "burner-toc-mission"))
        )
      ])
    );
  }
  nodes.push(tocLink("advanced-builds", "Advanced builds", "burner-toc-top"));
  return nodes;
}

// ---- attribution + main body ----
function buildAttribution(source) {
  return el("div", { class: "burner-attribution" }, [
    el("div", { class: "burner-attribution-title" }, [
      document.createTextNode("Based on the "),
      el("a", { href: source.url, target: "_blank", rel: "noopener noreferrer", text: source.title }),
      document.createTextNode(` by the ${source.author}`)
    ]),
    el("div", { class: "burner-attribution-meta", text: `Last updated ${source.updated}` }),
    el("div", { class: "burner-attribution-dedication", text: source.dedication })
  ]);
}

function buildMain(data) {
  const frag = document.createDocumentFragment();
  const header = el("header", { class: "codex-section-header burner-intro" }, [
    el("div", {}, [el("h2", { class: "codex-section-title", text: "Anomic burners" }), el("div", { class: "codex-intro" }, paragraphs(data.intro))]),
    buildAttribution(data.source || {})
  ]);
  frag.append(header, buildGettingStarted(data.extras || {}), ...(data.categories || []).map(buildCategory), buildAdvancedBuilds(data));
  return frag;
}

// ---- navigation: menu clicks scroll to a section; while reading, the menu marks the section in
// view and the address keeps its #fragment (replaceState, so the back button is not flooded). ----
function installNavigation() {
  const links = new Map();
  for (const link of elements.toc.querySelectorAll("[data-target]")) links.set(link.dataset.target, link);
  const sections = [...document.querySelectorAll("[data-observe-section]")];
  const rail = elements.toc.closest(".codex-rail");
  let activeId = null;
  let suppressSpyUntil = 0;

  // Keeps the marked link in view inside the side menu, which scrolls by itself on a short screen.
  // Moves only the menu's own scroll position, never the page's.
  const keepInRail = (link) => {
    if (!rail || rail.scrollHeight <= rail.clientHeight) return;
    const railBox = rail.getBoundingClientRect();
    const box = link.getBoundingClientRect();
    if (box.top < railBox.top + 8) rail.scrollTop -= railBox.top + 8 - box.top;
    else if (box.bottom > railBox.bottom - 8) rail.scrollTop += box.bottom - (railBox.bottom - 8);
  };

  const setActive = (targetId) => {
    if (targetId === activeId) return;
    activeId = targetId;
    for (const [id, link] of links) {
      const active = id === targetId;
      link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
    const link = links.get(targetId);
    elements.jumpCurrent.textContent = link ? link.textContent : "a mission";
    if (link) keepInRail(link);
  };

  const closeJump = () => {
    if (railFold.matches) elements.jump.open = false;
  };

  document.addEventListener("click", (event) => {
    const link = event.target.closest?.("[data-target]");
    if (!link) {
      // A tap outside the open "Jump to" list closes it.
      if (railFold.matches && elements.jump.open && !event.target.closest?.("#burnersJump")) closeJump();
      return;
    }
    const targetId = link.dataset.target;
    const target = document.getElementById(targetId);
    if (!target) return;
    event.preventDefault();
    closeJump();
    suppressSpyUntil = Date.now() + 700;
    if (target.tagName === "DETAILS") target.open = true;
    target.scrollIntoView({ behavior: reducedMotion.matches ? "auto" : "smooth", block: "start" });
    // The click was kept from following the link, so keyboard focus has to be carried to the
    // section by hand; otherwise the next Tab would start from the menu again (or from nowhere,
    // once the "Jump to" list has closed over the link).
    if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
    target.focus({ preventScroll: true });
    history.replaceState(null, "", `#${targetId}`);
    setActive(targetId);
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || !railFold.matches || !elements.jump.open) return;
    closeJump();
    elements.jump.querySelector("summary")?.focus();
  });

  // The list is always open in the side menu and a closed fold-away bar below 900px.
  const fitJump = () => {
    elements.jump.open = !railFold.matches;
  };
  railFold.addEventListener("change", fitJump);
  fitJump();

  // A fit's module list starts folded on a phone and open everywhere else.
  phone.addEventListener("change", () => {
    for (const list of fitLists) list.open = !phone.matches;
  });

  let scheduled = false;
  const markCurrent = () => {
    scheduled = false;
    if (Date.now() < suppressSpyUntil) return;
    const line = phone.matches ? readingLine.phone : railFold.matches ? readingLine.tablet : readingLine.wide;
    const current = sectionAt(
      sections.map((section) => ({ id: section.id, top: section.getBoundingClientRect().top })),
      line
    );
    if (!current || current === activeId) return;
    setActive(current);
    history.replaceState(null, "", `#${current}`);
  };
  const scheduleMark = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(markCurrent);
  };
  window.addEventListener("scroll", scheduleMark, { passive: true });
  window.addEventListener("resize", scheduleMark);
}

function scrollToHashSection() {
  const id = location.hash.slice(1);
  if (!id) return;
  const target = document.getElementById(id);
  if (!target) return;
  if (target.tagName === "DETAILS") target.open = true;
  requestAnimationFrame(() => target.scrollIntoView({ block: "start" }));
}

function renderError(message) {
  elements.status.textContent = "Burner guide unavailable";
  elements.toc.replaceChildren(el("p", { class: "codex-empty error", text: "Unavailable" }));
  elements.main.replaceChildren(el("div", { class: "burner-error" }, [el("h2", { text: "Could not load the burner guide" }), el("p", { text: message })]));
}

async function init() {
  try {
    const res = await apiFetch(DATA_URL);
    if (!res.ok) throw responseError(res, "Burners");
    const data = await res.json();
    SHIP_IDS = data.ship_type_ids || {};

    const counts = guideCounts(data);
    elements.status.textContent = `${counts.guides} mission guides, ${counts.fits} fits to copy`;

    elements.toc.replaceChildren(...buildToc(data));
    elements.main.replaceChildren(buildMain(data));
    installNavigation();
    scrollToHashSection();
  } catch (err) {
    console.error(err);
    renderError(apiErrorMessage(err));
  }
}

init();
