import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { load as loadHtml } from "cheerio";

/*
 * The header bar of every page but the landing hub.
 *
 * The bar is laid out by one set of rules in web/shared/base.css and every page builds it from
 * the same parts in the same order: the home logo and the title, the chips, the page's buttons
 * with the GitHub link last. Before, each app had its own copy of the rules (64px, 75px and
 * 60px tall, 20px and 17px titles), and the mission arc, mission and browse pages had no home
 * logo. These tests fail when a page or a stylesheet drifts from the shared bar again.
 */

const read = (file: string): string => fs.readFileSync(path.resolve(file), "utf8");

/** Every page with the bar, and what that page alone puts into it. */
const pages: Array<{ file: string; title: string; badge: string | null; line: string | null; chips: string[]; actions: string }> = [
  { file: "web/lp/index.html", title: "Top LP offers", badge: null, line: "statusLine", chips: ["staleness-chips", "diagnostic-chips"], actions: "div" },
  { file: "web/lp/about.html", title: "Methodology", badge: null, line: null, chips: [], actions: "div" },
  { file: "web/missions/index.html", title: "Missions", badge: "BETA", line: "statusLine", chips: ["diagnostic-chips"], actions: "div" },
  { file: "web/missions/browse.html", title: "Browse missions", badge: "BETA", line: "statusLine", chips: ["diagnostic-chips"], actions: "nav" },
  { file: "web/missions/arc.html", title: "Mission Arc", badge: "BETA", line: "arcMeta", chips: ["diagnostic-chips"], actions: "nav" },
  { file: "web/missions/detail.html", title: "Mission", badge: "BETA", line: "missionMeta", chips: ["diagnostic-chips"], actions: "nav" },
  { file: "web/missions/burners.html", title: "Anomic burners", badge: "BETA", line: "statusLine", chips: ["diagnostic-chips"], actions: "div" },
  { file: "web/agents/index.html", title: "Agent finder", badge: null, line: "statusLine", chips: ["diagnostic-chips"], actions: "div" },
  { file: "web/fits/index.html", title: "Trending fits", badge: "private", line: "subline", chips: [], actions: "div" }
];

const sharedBase = read("web/shared/base.css");
/** The stylesheets of the pages. None of them lays the bar out. */
const pageStylesheets = [
  "web/lp/style.css",
  "web/lp/mobile.css",
  "web/lp/polish.css",
  "web/missions/style.css",
  "web/missions/detail.css",
  "web/missions/burners.css",
  "web/agents/style.css",
  "web/fits/style.css"
];

/** CSS without its comments, so a class named in a comment is not taken for a rule. */
function withoutComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

/** The body of the one top-level rule with exactly this selector. */
function ruleBody(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\>]/g, "\\$&");
  const found = [...withoutComments(css).matchAll(new RegExp(`(?:^|\\n)${escaped} \\{\\n([^}]*)\\}`, "g"))];
  assert.equal(found.length, 1, `expected one top-level rule "${selector}", found ${found.length}`);
  return found[0][1];
}

test("topbar: the list of pages is every HTML page but the landing hub", () => {
  const found: string[] = [];
  for (const dir of fs.readdirSync(path.resolve("web"))) {
    const full = path.resolve("web", dir);
    if (!fs.statSync(full).isDirectory()) continue;
    for (const name of fs.readdirSync(full)) if (name.endsWith(".html")) found.push(`web/${dir}/${name}`);
  }
  assert.deepEqual(found.filter((file) => file !== "web/landing/index.html").sort(), pages.map((page) => page.file).sort());
});

for (const page of pages) {
  test(`topbar: ${page.file} builds the shared bar`, () => {
    const $ = loadHtml(read(page.file));
    const header = $("body > header");
    assert.equal(header.length, 1);
    assert.equal(header.hasClass("topbar"), true);
    assert.equal($("body").children().first().is("header.topbar"), true, "the bar is the first thing in the page");
    // Only the agent finder gives the bar an id (its script measures the bar); no page gives it
    // a second class to hang its own layout on.
    assert.equal(header.attr("class"), "topbar");

    // The groups, left to right: the brand, the chips this page has, the actions.
    const groups = header.children().map((_index, element) => $(element).attr("class")).get();
    assert.deepEqual(groups, ["topbar-brand", ...page.chips, "top-actions"]);

    // The brand: the home logo, then the title block.
    const brand = header.children(".topbar-brand");
    assert.deepEqual(brand.children().map((_index, element) => `${element.tagName}.${$(element).attr("class")}`).get(), ["a.home-link", "div.topbar-title"]);
    assert.equal(brand.children("a.home-link").attr("href"), "/");
    assert.equal(brand.children("a.home-link").attr("aria-label"), "EVE Tools home");

    // The title block: the title (in a row with its badge on a page that has one), then at most
    // one line under it.
    const title = brand.children(".topbar-title");
    const parts = title.children().map((_index, element) => element.tagName + ($(element).attr("class") ? `.${$(element).attr("class")}` : "")).get();
    assert.equal(parts[0], page.badge ? "div.topbar-heading" : "h1");
    assert.equal(parts.length, 2);
    assert.equal(title.children().last().is("p"), true);
    assert.equal(header.find("h1").length, 1);
    assert.equal(header.find("h1").text(), page.title);
    if (page.badge) {
      const heading = title.children(".topbar-heading");
      assert.deepEqual(heading.children().map((_index, element) => element.tagName).get(), ["h1", "span"]);
      assert.equal(heading.children("span").attr("class"), "topbar-badge");
      assert.equal(heading.children("span").text(), page.badge);
    } else {
      assert.equal(header.find(".topbar-badge, .topbar-heading").length, 0);
    }
    assert.equal(title.children("p").attr("id"), page.line ?? undefined);

    // The support chip, on the pages that send a client id with their requests.
    if (page.chips.includes("diagnostic-chips")) {
      const chips = header.children(".diagnostic-chips");
      assert.equal(chips.children().length, 1);
      assert.equal(chips.children().first().attr("id"), "clientIdChip");
    } else {
      assert.equal($("#clientIdChip").length, 0);
    }

    // The actions: whatever buttons the page has, then the GitHub link, which is always last.
    const actions = header.children(".top-actions");
    assert.equal(actions.get(0)?.tagName, page.actions);
    const last = actions.children().last();
    assert.equal(last.is("a.github-link"), true);
    assert.equal(last.attr("href"), "https://github.com/AyoKeito/eve-toolkit");
    assert.equal(last.attr("target"), "_blank");
    assert.equal(last.attr("rel"), "noopener noreferrer");
    assert.equal(header.find(".github-link").length, 1);
    for (const element of actions.children().slice(0, -1).get()) {
      assert.match($(element).attr("class") ?? "", /(^| )(button|icon-button)( |$)/, "every other action is a button");
    }
  });
}

test("topbar: the home logo, the GitHub link and the client chip are the same markup on every page", () => {
  const reference = loadHtml(read(pages[0].file));
  const referenceOf = (selector: string): string => reference.html(reference(`header.topbar ${selector}`));
  for (const page of pages.slice(1)) {
    const $ = loadHtml(read(page.file));
    for (const selector of ["a.home-link", "a.github-link", "#clientIdChip"]) {
      if ($(`header.topbar ${selector}`).length === 0) {
        assert.equal(selector, "#clientIdChip", `${page.file} has no ${selector}`);
        continue;
      }
      assert.equal($.html($(`header.topbar ${selector}`)), referenceOf(selector), `${page.file}: ${selector} differs from ${pages[0].file}`);
    }
  }
});

test("topbar: one set of rules lays the bar out, in the shared stylesheet", () => {
  const bar = ruleBody(sharedBase, ".topbar");
  for (const declaration of [
    "position: sticky;",
    "top: 0;",
    "z-index: 5;",
    "box-sizing: border-box;",
    "display: flex;",
    "align-items: center;",
    "gap: 16px;",
    "min-height: 64px;",
    "padding: 10px 16px;",
    "border-bottom: 1px solid var(--line);",
    "background: var(--bg-elevated);",
    // The bar's text does not follow the page's body text, which is larger on the agent finder.
    "font-size: 13px;",
    "line-height: 1.45;"
  ]) {
    assert.ok(bar.includes(`  ${declaration}\n`), `.topbar lacks "${declaration}"`);
  }
  // Opaque: a backdrop filter on a pinned bar is repainted on every scroll and resize.
  assert.doesNotMatch(withoutComments(sharedBase), /backdrop-filter/);

  // What follows the brand sits at the right edge, on a page with chips and on one without.
  assert.match(ruleBody(sharedBase, ".topbar-brand"), /margin-right: auto;/);
  assert.match(ruleBody(sharedBase, ".topbar-title h1"), /font-size: 20px;\n\s*font-weight: 700;\n\s*line-height: 1\.1;/);
  assert.match(ruleBody(sharedBase, ".topbar-title > p"), /margin: 4px 0 0;\n\s*color: var\(--muted\);\n\s*font-size: 12px;/);
  assert.match(ruleBody(sharedBase, ".top-actions"), /display: flex;\n\s*flex-wrap: wrap;\n\s*align-items: center;\n\s*justify-content: flex-end;\n\s*gap: 8px;/);
  // The buttons of the bar are one height on every page (the missions app's buttons are 32px
  // elsewhere, the lp app's 30px), also a button a script wraps with its popover. The selector
  // stops there: a deeper one would resize the controls inside the fit-profile popover.
  assert.match(withoutComments(sharedBase), /\n\.top-actions > button,\n\.top-actions > \.button,\n\.top-actions > \* > \.button \{\n\s*min-height: 30px;\n\}/);

  // On a phone the bar scrolls away and its groups wrap under the title, from the left.
  assert.match(
    withoutComments(sharedBase),
    /@media \(max-width: 700px\) \{\s*\.topbar \{\s*position: static;\s*flex-wrap: wrap;\s*gap: 10px;\s*\}\s*\.topbar-brand \{\s*flex: 1 0 100%;\s*\}\s*\.topbar \.diagnostic-chips,\s*\.top-actions \{\s*justify-content: flex-start;\s*\}\s*\}/
  );
});

test("topbar: no page stylesheet has rules of its own for the bar", () => {
  const barSelector = /(?:^|[\s,}>+~])\.(?:topbar|topbar-brand|topbar-title|topbar-heading|topbar-badge|top-actions|home-link|brand-mark|bm-hex|bm-net|github-link)(?![\w-])[^{}]*\{[^}]*\}/g;
  for (const file of pageStylesheets) {
    const rules = [...withoutComments(read(file)).matchAll(barSelector)].map((match) => match[0].trim().replace(/\s+/g, " "));
    // The one exception: the lp bar holds four status chips and five buttons and wraps to several
    // lines on a narrow window, so it stops pinning at 900px, before the shared 700px.
    const allowed = file === "web/lp/mobile.css" ? [".topbar { position: static; }"] : [];
    assert.deepEqual(rules, allowed, `${file} styles the shared bar`);
  }
  assert.match(withoutComments(read("web/lp/mobile.css")), /@media \(max-width: 900px\) \{\s*\.topbar \{\s*position: static;\s*\}/);
});

test("topbar: the class names of the four old bars are gone from the pages, styles and scripts", () => {
  const old = /(?<![\w-])(?:missions-topbar|agents-topbar|fits-topbar|brand-cluster|missions-actions|missions-title|beta-badge|topbar-note)(?![\w-])/;
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      // web/lp/lp.css is the built bundle of the stylesheets checked here.
      else if (/\.(html|css|js)$/.test(entry.name) && full !== path.resolve("web/lp/lp.css")) files.push(full);
    }
  };
  walk(path.resolve("web"));
  assert.ok(files.length > 40);
  for (const file of files) {
    // --agents-topbar is a custom property of the agent finder, not a class.
    const source = fs.readFileSync(file, "utf8").replaceAll("--agents-topbar", "");
    assert.doesNotMatch(source, old, path.relative(path.resolve("."), file));
  }
});

test("topbar: what is pinned under the bar on a page uses the bar's height", () => {
  const height = /min-height: (\d+)px;/.exec(ruleBody(sharedBase, ".topbar"))?.[1];
  assert.equal(height, "64");
  // The agent finder: the value its stylesheet uses until app.js has measured the bar.
  const agents = read("web/agents/style.css");
  const fallbacks = [...agents.matchAll(/var\(--agents-topbar, (\d+)px\)/g)].map((match) => match[1]);
  assert.equal(fallbacks.length, 6);
  assert.deepEqual([...new Set(fallbacks)], [height]);
  // The fits page: the filter bar under the bar.
  const fits = withoutComments(read("web/fits/style.css"));
  assert.match(fits, new RegExp(`\\.controls \\{\\s*position: sticky; top: ${height}px;`));
  // On a phone the bar is not pinned, so the filter bar pins to the top of the window.
  assert.match(fits, /@media \(max-width: 700px\) \{\s*\.controls \{ top: 0; \}\s*\}/);
  // The mission page: the head of the dense NPC table.
  assert.match(read("web/missions/detail.css"), new RegExp(`\\.npc-dense-head \\{ position: sticky; top: ${height}px;`));
  // The burners guide: its "Jump to" bar on a narrow window, and at the very top on a phone,
  // where the bar is not pinned.
  const burners = withoutComments(read("web/missions/burners.css"));
  assert.match(burners, new RegExp(`\\.burner-toc-nav \\{\\s*position: sticky;\\s*top: ${height}px;`));
  assert.match(burners, /@media \(max-width: 700px\) \{\s*\.burner-toc-nav \{ top: 0; \}/);
});

test("topbar: on a phone the fit-profile popover is pinned to the bottom of the screen", () => {
  // The popover hangs from the right edge of its button and is 420px wide. On a phone the
  // button sits at the left of the bar, so 202px of the popover opened off the screen (measured
  // at 390px). The phone rule takes it out of the bar's flow and gives it the screen's width.
  const missions = withoutComments(read("web/missions/style.css"));
  assert.match(ruleBody(missions, ".fit-profile-popover"), /position: absolute;\n\s*top: calc\(100% \+ 10px\);\n\s*right: 0;\n\s*z-index: 20;\n\s*width: 420px;/);
  assert.match(
    missions,
    /@media \(max-width: 700px\) \{[^@]*\n {2}\.fit-profile-popover \{\s*position: fixed;\s*top: auto;\s*right: 12px;\s*bottom: 12px;\s*left: 12px;\s*width: auto;\s*max-height: calc\(100vh - 24px\);\s*max-height: calc\(100dvh - 24px\);\s*overflow-y: auto;\s*\}/
  );
  // A fixed box is placed against the screen only while no ancestor has a filter or a transform:
  // the bar has neither (it is opaque, with no backdrop filter).
  assert.doesNotMatch(ruleBody(sharedBase, ".topbar"), /filter|transform|contain/);
});

test("topbar: the scripts that reach into the bar use the shared class names", () => {
  // The beta notice goes under the bar; the fit-profile and density buttons go into its actions.
  assert.match(read("web/missions/beta-notice.js"), /const topbar = document\.querySelector\("\.topbar"\);/);
  for (const file of ["web/missions/arc.js", "web/missions/browse.js", "web/missions/detail.js"]) {
    assert.match(read(file), /nav: document\.querySelector\("\.top-actions"\)\n\};\ninstallFitProfileButton\(elements\.nav\);/, file);
  }
  // Both buttons are put in front of what the page has, so the GitHub link stays last.
  assert.match(read("web/missions/fit-profile.js"), /\n {2}navContainer\.prepend\(wrap\);\n\}/);
  assert.match(read("web/missions/detail.js"), /\n {2}nav\.prepend\(btn\);\n\}/);
  // The missions home page has nothing a fit profile changes, so it has no such button. Its
  // actions hold the GitHub link alone.
  assert.doesNotMatch(read("web/missions/app.js"), /fit-profile|top-actions/);
  // The leaderboard's floating table head sits under the bar.
  assert.match(read("web/lp/floating-table.js"), /const topbar = document\.querySelector\("\.topbar"\);/);
});
