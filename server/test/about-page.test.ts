import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { load as loadHtml } from "cheerio";
import {
  currentSectionId,
  initializeAboutPage,
  narrowScreenQuery,
  toggleAllLabel,
  type AboutDocument,
  type AboutWindow
} from "../../web/lp/about.js";

/*
 * The methodology page (web/lp/about.html) and its script (web/lp/about.js).
 *
 * The page is layered: each section opens with a short summary, the long detail sits in <details>
 * blocks, and the three sections for whoever runs the site come last. These tests pin what that
 * layering must never break: every link target stays reachable, and the script finds what it needs.
 */

const aboutSource = fs.readFileSync(path.resolve("web/lp/about.html"), "utf8");
const about = loadHtml(aboutSource);
const style = fs.readFileSync(path.resolve("web/lp/style.css"), "utf8");
const sharedBase = fs.readFileSync(path.resolve("web/shared/base.css"), "utf8");

/** The sections for players, in page order, then the sections for whoever runs the site. */
const playerSections = [
  "what-this-tool-ranks",
  "data-sources",
  "core-calculation",
  "fees-and-skills",
  "depth-walking",
  "patient-fill-realism",
  "bpc-manufacturing",
  "risk-and-access",
  "quality-flags",
  "search-and-grouping",
  "known-limitations"
];
const siteSections = ["refresh-cadence", "frontend-diagnostics", "api-and-health"];

test("about page: player sections come first, the sections on running the site last, and the contents list follows the same order", () => {
  const headingIds = about(".about-content > section > h2[id]")
    .map((_index, element) => about(element).attr("id"))
    .get();
  assert.deepEqual(headingIds, [...playerSections, ...siteSections]);
  // Every section heading is a direct child of its section, and no heading sits anywhere else.
  assert.equal(about("h2").length, headingIds.length);

  const linkTargets = about('.methodology-toc a[href^="#"]')
    .map((_index, element) => about(element).attr("href")!.slice(1))
    .get();
  assert.deepEqual(linkTargets, headingIds);

  // The note that introduces the last three sections sits between the two groups.
  const part = about(".about-content > .about-part");
  assert.equal(part.length, 1);
  assert.equal(part.prev("section").find("h2").attr("id"), "known-limitations");
  assert.equal(part.next("section").find("h2").attr("id"), "refresh-cadence");
  assert.equal(part.find(".about-part-title").text(), "Running the site");
  assert.equal(about(".methodology-toc .toc-part").text(), "Running the site");
  assert.equal(about(".methodology-toc .toc-part").next("ul").attr("aria-label"), "Running the site");
});

test("about page: the header is the leaderboard's header, with the home link and one line under the title", () => {
  const leaderboard = loadHtml(fs.readFileSync(path.resolve("web/lp/index.html"), "utf8"));
  const header = about("body > header.topbar");
  assert.equal(header.length, 1);
  // The same brand group: the home link with the site mark, then the title and a line under it.
  // Before: the page had no home link and a full-size paragraph that made its header taller.
  // (topbar.test.ts checks the shape of the header on every page; this test is about what this
  // page puts into it.)
  assert.equal(header.children().first().attr("class"), "topbar-brand");
  assert.equal(about.html(header.find(".topbar-brand > a.home-link")), leaderboard.html(leaderboard("header.topbar .topbar-brand > a.home-link")));
  assert.equal(header.find(".topbar-brand > a.home-link").attr("href"), "/");
  assert.equal(header.find(".topbar-brand h1").text(), "Methodology");
  assert.equal(header.find(".topbar-title > h1 + p").length, 1);
  assert.equal(header.find("p").length, 1);
  // The leaderboard's line carries a health dot (#statusLine); this page has no status to show,
  // so its line is a plain paragraph styled by the shared rule alone.
  assert.equal(about("#statusLine").length, 0);
  assert.equal(header.find(".topbar-title > p").attr("class"), undefined);
  assert.match(sharedBase, /\.topbar-title > p \{\s*margin: 4px 0 0;\s*color: var\(--muted\);\s*font-size: 12px;\s*\}/);
  assert.match(style, /#statusLine \{\s*display: inline-flex;\s*align-items: center;\s*gap: 9px;\s*\}/);
  // The actions are icon buttons like the leaderboard's, with the GitHub link last.
  const actions = header.find(".top-actions").children();
  assert.deepEqual(
    actions.map((_index, element) => `${about(element).attr("href")} ${about(element).attr("class")}`).get(),
    ["/lp/ button icon-button", "/missions/ button ghost icon-button", "https://github.com/AyoKeito/eve-toolkit github-link"]
  );
  assert.deepEqual(actions.slice(0, 2).map((_index, element) => about(element).children("svg[aria-hidden=true]").length + about(element).children("span").text()).get(), ["1Leaderboard", "1Missions"]);
  assert.equal(header.find(".top-actions").attr("aria-label"), leaderboard("header.topbar .top-actions").attr("aria-label"));
});

test("about page: every section but the list of limitations opens with a summary paragraph", () => {
  for (const id of [...playerSections, ...siteSections]) {
    const next = about(`h2#${id}`).next();
    if (id === "known-limitations") {
      assert.ok(next.is("ul"), "Known limitations is a list of one-line items and has no summary");
      continue;
    }
    assert.ok(next.is("p.about-lead"), `#${id} does not open with a summary`);
    const sentences = next.text().split(/(?<=\.)\s+/).length;
    assert.ok(sentences >= 1 && sentences <= 3, `the summary of #${id} has ${sentences} sentences`);
  }
});

test("about page: a link never lands inside a closed detail block", () => {
  const blocks = about(".about-content details");
  assert.equal(blocks.length, 35);
  // The contents list is a detail block too (closed on a narrow screen) and holds no id either.
  assert.equal(about("details").length, 36);
  assert.equal(about("details [id]").length, 0);
  // Detail blocks start closed, each names its content in a summary, and none holds an element
  // with an id, so no #fragment can point into one.
  blocks.each((_index, element) => {
    const block = about(element);
    assert.ok(!block.is("[open]"));
    assert.ok(block.children().first().is("summary"));
    assert.ok(block.children("summary").text().trim().length > 3);
    assert.equal(block.find("[id]").length, 0, `a detail block holds an id: ${block.children("summary").text()}`);
  });
  // Every in-page link points at an id that exists on the page.
  about('a[href^="#"]').each((_index, element) => {
    const id = about(element).attr("href")!.slice(1);
    assert.equal(about(`[id="${id}"]`).length, 1, `#${id}`);
  });
  // The flag table, whose rows the leaderboard's flag chips link to, is never inside a block.
  assert.equal(about("table.methodology-table").parents("details").length, 0);
  assert.equal(about(".about-content > section > table.methodology-table tr[id]").length, 21);
});

test("about page: the flag table groups its 21 rows under five headings, and three long rules fold their tail", () => {
  const groups = about("table.methodology-table > tbody");
  const titles = groups.map((_index, element) => about(element).children("tr.flag-group").text()).get();
  assert.deepEqual(titles, [
    "Liquidity and fill time",
    "Order book and price",
    "Missing prices and contract prices",
    "Cargo volume",
    "Product type and store access"
  ]);
  groups.each((_index, element) => {
    const group = about(element);
    // One heading row, first, spanning the three columns; the rest are flag rows.
    assert.equal(group.children("tr.flag-group").length, 1);
    assert.ok(group.children().first().is("tr.flag-group"));
    assert.equal(group.find("tr.flag-group > th").attr("colspan"), "3");
    assert.equal(group.find("tr.flag-group > th").attr("scope"), "rowgroup");
    assert.equal(group.find("tr.flag-group td").length, 0);
    assert.ok(group.children("tr[id]").length >= 2);
  });
  const folded = about("table.methodology-table details.flag-more")
    .map((_index, element) => about(element).closest("tr").attr("id"))
    .get();
  assert.deepEqual(folded, ["flag-no-sell-orders", "flag-contract-priced", "flag-contract-priced-input"]);
  // The part of a rule that stays in view still says what raises the flag.
  const visibleRule = (rowId: string) => {
    const cell = about(`#${rowId} td[data-label="Rule"]`).clone();
    cell.find("details").remove();
    return cell.text();
  };
  assert.match(visibleRule("flag-no-sell-orders"), /^An output has no sell order and no contract ask.*the buy-order values do not change\.$/);
  assert.match(visibleRule("flag-contract-priced"), /^The sale uses public-contract asks in The Forge.*priced per run.*no instant price, sales tax or percentage broker fee\.$/);
  assert.match(visibleRule("flag-contract-priced-input"), /^A required input or build material has no sell order in The Forge.*the day they were read\.$/);
});

test("about page: the ISK per LP ledger restates the formulas as steps", () => {
  const rows = about(".ledger [role=row]");
  const steps = rows
    .map((_index, element) => about(element).find("[role=rowheader]").text().replace(/\s+/g, " ").trim())
    .get()
    .filter((text) => text !== "");
  assert.deepEqual(steps, ["+Product value", "−Market fees", "−Input cost", "−Build cost", "=Net profit", "÷LP cost", "=ISK per LP"]);
  assert.deepEqual(
    about(".ledger [role=columnheader]").map((_index, element) => about(element).text()).get(),
    ["", "Sell into buy orders", "List a sell order"]
  );
  // The two ways of selling differ in two steps only: the price basis and the broker fee.
  const cells = (row: number) => about(rows[row]).find("[role=cell]").map((_index, element) => about(element).text()).get();
  assert.deepEqual(cells(1), ["Jita buy-order prices, order by order", "every unit at the cheapest ask"]);
  assert.deepEqual(cells(2), ["sales tax", "sales tax and one broker fee"]);
  for (const row of [3, 4, 5, 6, 7]) {
    assert.equal(about(rows[row]).find("[role=cell]").length, 1);
    assert.equal(about(rows[row]).find("[role=cell]").attr("aria-colspan"), "2");
  }
  // The formulas the ledger restates are still on the page, in the Core calculation section.
  const formulas = about("h2#core-calculation").nextAll("details").first().find("pre").text();
  assert.match(formulas, /net_buy_order = product_value_buy_order \* \(1 - sales_tax_rate\)\s+- input_cost - build_cost - job_cost/);
  assert.match(formulas, /net_sell_order = product_value_sell_order \* \(1 - sales_tax_rate - broker_fee_rate\)\s+- input_cost - build_cost - job_cost/);
  assert.match(formulas, /isk_per_lp = selected net_profit \/ LP cost/);
});

test("about page: the markup has what about.js looks for, and works without the script", () => {
  assert.match(aboutSource, /<script src="\/lp\/about\.js" type="module"><\/script>/);
  assert.equal(about("body.about-page").length, 1);
  // Without the script the contents list is open and the open/close-all button is not shown.
  assert.equal(about(".methodology-toc details#tocList[open]").length, 1);
  assert.equal(about("button#toggleAllDetails[hidden]").length, 1);
  assert.equal(about("button#toggleAllDetails").text(), toggleAllLabel(false));
  assert.equal(about("button#toggleAllDetails").attr("type"), "button");
  assert.ok(about("button#toggleAllDetails").is(".toc-toggle"));
  // `button { display: inline-flex }` outranks the browser's own [hidden] rule, so the stylesheet
  // hides the button itself. Before: it showed with scripts off, and a click did nothing.
  assert.match(style, /\.methodology-toc \.toc-toggle\[hidden\] \{\s*display: none;\s*\}/);
  assert.equal(about("#tocList > summary").text(), "Contents");
  // The same breakpoint in the script and the stylesheet.
  assert.equal(narrowScreenQuery, "(max-width: 900px)");
  assert.match(style, /@media \(max-width: 900px\) \{\s*\.about-layout \{\s*display: block;/);
  // A link target stops 81px from the top, under the 65px sticky topbar, and 16px on a narrow
  // screen; about.js's reading line sits 24px below each (105 and 40).
  assert.match(style, /\.about-content h2\[id\],\s*\.methodology-table tr\[id\] \{\s*scroll-margin-top: 81px;\s*\}/);
  assert.match(style, /@media \(max-width: 900px\) \{[\s\S]*?\.about-content h2\[id\],\s*\.methodology-table tr\[id\] \{\s*scroll-margin-top: 16px;\s*\}/);
  assert.match(fs.readFileSync(path.resolve("web/lp/about.js"), "utf8"), /const readingLine = \{ wide: 105, narrow: 40 \};/);
});

test("about.js: the button label says what a click does next", () => {
  assert.equal(toggleAllLabel(false), "Open all details");
  assert.equal(toggleAllLabel(true), "Close all details");
});

test("about.js: the section being read is the last heading at or above the reading line", () => {
  const headings = [
    { id: "a", top: -900 },
    { id: "b", top: 100 },
    { id: "c", top: 700 },
    { id: "d", top: 760 }
  ];
  assert.equal(currentSectionId([], 128, false, ""), null);
  // Nothing has reached the line yet: the first section.
  assert.equal(currentSectionId([{ id: "a", top: 300 }, { id: "b", top: 900 }], 128, false, ""), "a");
  assert.equal(currentSectionId(headings, 128, false, ""), "b");
  // A heading exactly on the line counts as reached; one pixel below does not.
  assert.equal(currentSectionId(headings, 100, false, ""), "b");
  assert.equal(currentSectionId(headings, 99, false, ""), "a");
  // At the bottom of the page the headings below the line can never reach it: the last one is
  // marked, unless the address names another of them (a contents link to a short section).
  assert.equal(currentSectionId(headings, 128, true, ""), "d");
  assert.equal(currentSectionId(headings, 128, true, "c"), "c");
  // A fragment that names a heading above the line, a flag row or nothing on the page changes nothing.
  assert.equal(currentSectionId(headings, 128, true, "a"), "d");
  assert.equal(currentSectionId(headings, 128, true, "flag-low-volume"), "d");
  // At the bottom with every heading above the line, the ordinary rule holds.
  assert.equal(currentSectionId([{ id: "a", top: -900 }, { id: "b", top: 20 }], 128, true, ""), "b");
});

type Listener = (event: { target?: unknown }) => void;

function listeners() {
  const byType = new Map<string, Listener[]>();
  return {
    add(type: string, listener: Listener) {
      byType.set(type, [...(byType.get(type) ?? []), listener]);
    },
    fire(type: string, event: { target?: unknown } = {}) {
      for (const listener of byType.get(type) ?? []) listener(event);
    }
  };
}

/** A stand-in for the page: detail blocks, the button, the contents list, headings and their links. */
function fakeAboutPage(options: { narrow: boolean; tops: Record<string, number>; linkIds?: string[]; withButton?: boolean; blockCount?: number }) {
  const blocks = Array.from({ length: options.blockCount ?? 3 }, () => {
    const events = listeners();
    return { open: false, addEventListener: events.add, fire: events.fire };
  });
  const buttonEvents = listeners();
  const button = { hidden: true, textContent: "Open all details" as string | null, addEventListener: buttonEvents.add };
  const contentsEvents = listeners();
  const contents = { open: true, addEventListener: contentsEvents.add };
  const headings = Object.keys(options.tops).map((id) => ({ id, getBoundingClientRect: () => ({ top: options.tops[id]! }) }));
  const links = (options.linkIds ?? Object.keys(options.tops)).map((id) => {
    const attributes = new Map<string, string>([["href", `#${id}`]]);
    return {
      id,
      getAttribute: (name: string) => attributes.get(name) ?? null,
      setAttribute: (name: string, value: string) => void attributes.set(name, value),
      removeAttribute: (name: string) => void attributes.delete(name)
    };
  });
  const selections: Record<string, unknown[]> = {
    ".about-content details": blocks,
    ".about-content h2[id]": headings,
    '.methodology-toc a[href^="#"]': links
  };
  const doc: AboutDocument = {
    querySelectorAll(selector) {
      const found = selections[selector];
      if (!found) throw new Error(`the stand-in page has nothing for ${selector}`);
      return found;
    },
    getElementById(id) {
      if (id === "toggleAllDetails") return options.withButton === false ? null : button;
      if (id === "tocList") return contents;
      throw new Error(`the stand-in page has no #${id}`);
    },
    documentElement: { scrollHeight: 10_000 }
  };
  const windowEvents = listeners();
  const mediaEvents = listeners();
  const media = { matches: options.narrow, addEventListener: (type: "change", listener: () => void) => mediaEvents.add(type, listener) };
  const mediaQueries: string[] = [];
  const win: AboutWindow & { scrollY: number; location: { hash: string } } = {
    innerHeight: 900,
    scrollY: 0,
    location: { hash: "" },
    matchMedia(query) {
      mediaQueries.push(query);
      return media;
    },
    addEventListener: (type, listener) => windowEvents.add(type, listener),
    requestAnimationFrame(callback) {
      callback();
      return 0;
    }
  };
  const currentLinks = () => links.filter((link) => link.getAttribute("aria-current") !== null).map((link) => `${link.id}:${link.getAttribute("aria-current")}`);
  return { doc, win, blocks, button, click: () => buttonEvents.fire("click"), contents, contentsEvents, media, mediaEvents, mediaQueries, windowEvents, currentLinks, tops: options.tops };
}

test("about.js: the button opens every detail block, then closes them, and follows blocks opened by hand", () => {
  const page = fakeAboutPage({ narrow: false, tops: { first: 60, second: 900 } });
  initializeAboutPage(page.doc, page.win);
  // The button is hidden in the markup and shown once the script can serve it.
  assert.equal(page.button.hidden, false);
  assert.equal(page.button.textContent, "Open all details");

  page.click();
  assert.deepEqual(page.blocks.map((block) => block.open), [true, true, true]);
  assert.equal(page.button.textContent, "Close all details");
  page.click();
  assert.deepEqual(page.blocks.map((block) => block.open), [false, false, false]);
  assert.equal(page.button.textContent, "Open all details");

  // With one block open, a click opens the rest; it does not close the one.
  page.blocks[1]!.open = true;
  page.blocks[1]!.fire("toggle");
  assert.equal(page.button.textContent, "Open all details");
  page.click();
  assert.deepEqual(page.blocks.map((block) => block.open), [true, true, true]);
  // Closing one by hand turns the label back.
  page.blocks[0]!.open = false;
  page.blocks[0]!.fire("toggle");
  assert.equal(page.button.textContent, "Open all details");
});

test("about.js: the contents list stays open on a wide screen and folds away on a narrow one", () => {
  const wide = fakeAboutPage({ narrow: false, tops: { first: 60 } });
  wide.contents.open = false;
  initializeAboutPage(wide.doc, wide.win);
  assert.deepEqual(wide.mediaQueries, [narrowScreenQuery]);
  assert.equal(wide.contents.open, true);
  // Following a contents link leaves the list open beside the text.
  wide.contentsEvents.fire("click", { target: { closest: () => ({}) } });
  assert.equal(wide.contents.open, true);

  const narrow = fakeAboutPage({ narrow: true, tops: { first: 60 } });
  initializeAboutPage(narrow.doc, narrow.win);
  assert.equal(narrow.contents.open, false);
  // The reader opens the list; a tap on its bar or between links keeps it open, a link closes it.
  narrow.contents.open = true;
  narrow.contentsEvents.fire("click", { target: { closest: () => null } });
  assert.equal(narrow.contents.open, true);
  narrow.contentsEvents.fire("click", { target: { closest: (selector: string) => (selector === "a" ? {} : null) } });
  assert.equal(narrow.contents.open, false);
  // Turning the phone, or widening the window, past the breakpoint opens the list again.
  narrow.media.matches = false;
  narrow.mediaEvents.fire("change");
  assert.equal(narrow.contents.open, true);
  narrow.media.matches = true;
  narrow.mediaEvents.fire("change");
  assert.equal(narrow.contents.open, false);
});

test("about.js: the contents link of the section being read is marked, and only that one", () => {
  const page = fakeAboutPage({ narrow: false, tops: { first: -400, second: 100, third: 800 } });
  initializeAboutPage(page.doc, page.win);
  assert.deepEqual(page.currentLinks(), ["second:location"]);

  // Scrolling on: the third heading reaches the line (105px on a wide screen); a pixel short of
  // it, the second section is still the one being read.
  page.tops.second = -500;
  page.tops.third = 106;
  page.windowEvents.fire("scroll");
  assert.deepEqual(page.currentLinks(), ["second:location"]);
  page.tops.third = 105;
  page.windowEvents.fire("scroll");
  assert.deepEqual(page.currentLinks(), ["third:location"]);
  // Back to the top.
  Object.assign(page.tops, { first: 81, second: 700, third: 1500 });
  page.windowEvents.fire("scroll");
  assert.deepEqual(page.currentLinks(), ["first:location"]);

  // Opening a block pushes the headings below it down; the mark is worked out again.
  Object.assign(page.tops, { first: -300, second: 90, third: 900 });
  page.blocks[0]!.fire("toggle");
  assert.deepEqual(page.currentLinks(), ["second:location"]);

  // At the bottom of the page the address decides between the headings below the line.
  Object.assign(page.tops, { first: -9000, second: 300, third: 600 });
  page.win.scrollY = 9100;
  page.win.location.hash = "#second";
  page.windowEvents.fire("hashchange");
  assert.deepEqual(page.currentLinks(), ["second:location"]);
  page.win.location.hash = "";
  page.windowEvents.fire("resize");
  assert.deepEqual(page.currentLinks(), ["third:location"]);

  // On a narrow screen the line is 40px from the top.
  const narrow = fakeAboutPage({ narrow: true, tops: { first: -400, second: 41, third: 800 } });
  initializeAboutPage(narrow.doc, narrow.win);
  assert.deepEqual(narrow.currentLinks(), ["first:location"]);
  narrow.tops.second = 40;
  narrow.windowEvents.fire("scroll");
  assert.deepEqual(narrow.currentLinks(), ["second:location"]);
});

test("about.js: a page that lacks what the script needs fails with a message that names it", () => {
  const noButton = fakeAboutPage({ narrow: false, tops: { first: 60 }, withButton: false });
  assert.throws(() => initializeAboutPage(noButton.doc, noButton.win), /about\.js: #toggleAllDetails is missing from about\.html/);
  const noBlocks = fakeAboutPage({ narrow: false, tops: { first: 60 }, blockCount: 0 });
  assert.throws(() => initializeAboutPage(noBlocks.doc, noBlocks.win), /about\.js: about\.html has no detail blocks/);
  const noLink = fakeAboutPage({ narrow: false, tops: { first: 60, second: 900 }, linkIds: ["first"] });
  assert.throws(() => initializeAboutPage(noLink.doc, noLink.win), /about\.js: the contents list has no link to #second/);
  // None of them showed a button that would do nothing.
  assert.equal(noBlocks.button.hidden, true);
  assert.equal(noLink.button.hidden, true);
});
