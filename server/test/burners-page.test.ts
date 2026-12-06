import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { load as loadHtml } from "cheerio";
import {
  difficultyLabel,
  difficultyLevel,
  factsEntries,
  findEnemyShips,
  fitView,
  guideCounts,
  isCargoLine,
  isEmptySlotLine,
  keyFacts,
  knownDifficulties,
  mergeRepeats,
  missionNameLookup,
  nextTabIndex,
  parseCargoLine,
  parseEft,
  phoneQuery,
  railFoldQuery,
  readingLine,
  sectionAt,
  sortVariants,
  splitEnemy
} from "../../web/missions/burners-util.js";

/*
 * The Anomic burners guide (/missions/burners): the page (web/missions/burners.html), its script
 * (burners.js), the DOM-free helpers (burners-util.js), the stylesheet (burners.css) and the guide
 * itself (data/missions/burners.json).
 *
 * The page is built in the browser from the guide's JSON, so nothing here renders it. These tests
 * pin the logic the rendering leans on, the markup and style rules the script and the layout need,
 * and the properties of the guide that the page takes for granted (a ship picture for every hull,
 * a fit that parses, anchors that resolve).
 */

interface Variant {
  id: string;
  label: string;
  ship: string;
  tier: string | null;
  author: string | null;
  cost: string | null;
  missions_to_profit: number | null;
  quick?: { orbit?: string | null; ammo?: string[] | null; note?: string | null } | null;
  instructions?: string[];
  warnings?: string[];
  eft: string;
}

interface Mission {
  id: string;
  name: string;
  enemy: string;
  caveat?: string | null;
  variants: Variant[];
}

interface Category {
  id: string;
  name: string;
  difficulty: string | null;
  facts?: Record<string, string | null>;
  overview?: string[];
  missions: Mission[];
}

interface UnifiedBuild {
  id: string;
  name: string;
  covers: string[];
  cost: string | null;
  missions_to_profit: number | null;
  per_mission: { mission: string; ammo: string; instructions: string }[];
  notes?: string[];
  eft: string;
}

interface Guide {
  categories: Category[];
  unified_builds: UnifiedBuild[];
  ship_type_ids: Record<string, number>;
}

const guide = JSON.parse(fs.readFileSync(path.resolve("data/missions/burners.json"), "utf8")) as Guide;
const burnersHtml = fs.readFileSync(path.resolve("web/missions/burners.html"), "utf8");
const page = loadHtml(burnersHtml);
const burnersJs = fs.readFileSync(path.resolve("web/missions/burners.js"), "utf8");
const burnersCss = fs.readFileSync(path.resolve("web/missions/burners.css"), "utf8");
const missions = guide.categories.flatMap((category) => category.missions);

/** Every .css file under `dir`, as paths relative to the repository root. */
function stylesheets(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return stylesheets(full);
      return entry.name.endsWith(".css") ? [full] : [];
    })
    .sort();
}

/** The text of a CSS block that starts at `opening` (an at-rule prelude), braces matched. */
function cssBlock(css: string, opening: string): string {
  const start = css.indexOf(opening);
  assert.notEqual(start, -1, `the stylesheet has no "${opening}" block`);
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") depth += 1;
    else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, index);
    }
  }
  throw new Error(`the "${opening}" block never closes`);
}

test("stylesheets: no comment ends early and swallows the rule after it", () => {
  // Before: the opening comment of burners.css said "the codex-*/chip/mission-card language". The
  // "*/" in the middle closed the comment, the rest of the sentence became part of the next
  // selector, and the browser dropped that rule, so the credit box lost its frame. With every
  // well-formed comment removed, no comment marker may be left over.
  const files = stylesheets("web");
  assert.ok(files.includes(path.join("web", "missions", "burners.css")));
  for (const file of files) {
    const withoutComments = fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const stray = /\*\/|\/\*/.exec(withoutComments);
    assert.equal(
      stray,
      null,
      `${file} has a comment that ends early or never ends, near: ${withoutComments.slice(Math.max(0, (stray?.index ?? 0) - 80), (stray?.index ?? 0) + 20)}`
    );
  }
  assert.match(burnersCss, /\n\.burner-attribution \{[^}]*border-left: 3px solid var\(--accent\);/);
});

test("burners-util: an EFT block splits into its names, module lines and cargo lines", () => {
  const eft = "[Garmur, Team Enyo]\nBallistic Control System II\n\n  Polarized Rocket Launcher  \n[Empty High slot]\nNova Rage Rocket x6486\nAcolyte II x5";
  assert.deepEqual(parseEft(eft), {
    shipName: "Garmur",
    fitName: "Team Enyo",
    modules: ["Ballistic Control System II", "Polarized Rocket Launcher", "[Empty High slot]"],
    cargo: ["Nova Rage Rocket x6486", "Acolyte II x5"]
  });
  // A header that is not "[ship, name]" keeps the whole line as the fit name.
  assert.deepEqual(parseEft("Just a name\nModule"), { shipName: "", fitName: "Just a name", modules: ["Module"], cargo: [] });
  assert.deepEqual(parseEft(""), { shipName: "", fitName: "", modules: [], cargo: [] });
  assert.equal(isCargoLine("Void S x1906"), true);
  // A name that merely ends in an x and digits, with no space before the x, is a module.
  assert.equal(isCargoLine("Prototype Fluxx2"), false);
  assert.equal(isCargoLine("Rocket Launcher II"), false);
  assert.equal(isEmptySlotLine("[Empty Low slot]"), true);
  assert.equal(isEmptySlotLine("Empty Low slot"), false);
  assert.deepEqual(parseCargoLine("Republic Fleet EMP M x10800"), { name: "Republic Fleet EMP M", quantity: 10800 });
  assert.throws(() => parseCargoLine("Rocket Launcher II"), /burners: not a cargo line: Rocket Launcher II/);
});

test("burners-util: the fit panel merges neighbouring repeats and nothing else", () => {
  assert.deepEqual(mergeRepeats([]), []);
  assert.deepEqual(mergeRepeats(["A", "A", "A", "B", "A"]), [
    { name: "A", count: 3 },
    { name: "B", count: 1 },
    // Not merged with the first run: only neighbours merge, so the slot order of the block stays.
    { name: "A", count: 1 }
  ]);

  const view = fitView("[Daredevil, Agent Sansha X]\nMagnetic Field Stabilizer II\nLight Neutron Blaster II\nLight Neutron Blaster II\n[Empty Rig slot]\n[Empty Rig slot]\nVoid S x1906");
  assert.equal(view.shipName, "Daredevil");
  assert.equal(view.fitName, "Agent Sansha X");
  // Three fitted modules in three rows; the two empty slots are a row but not modules.
  assert.equal(view.moduleCount, 3);
  assert.deepEqual(view.rows, [
    { name: "Magnetic Field Stabilizer II", count: 1, empty: false },
    { name: "Light Neutron Blaster II", count: 2, empty: false },
    { name: "[Empty Rig slot]", count: 2, empty: true }
  ]);
  assert.deepEqual(view.cargo, [{ name: "Void S", quantity: 1906 }]);
});

test("burners-util: the standard fit is the first tab and the rest keep their order", () => {
  const variants = [
    { id: "a", tier: "alt" },
    { id: "b", tier: "advanced" },
    { id: "c", tier: "standard" },
    { id: "d", tier: null }
  ];
  assert.deepEqual(sortVariants(variants).map((variant) => variant.id), ["c", "a", "b", "d"]);
  assert.deepEqual(sortVariants(null), []);
});

test("burners-util: the enemy line gives the pictures to show and splits into main and rest", () => {
  const ships = ["Enyo", "Hawk", "Jaguar", "Vengeance", "Sentinel", "Ashimmu", "Vexor", "Vexor Navy Issue", "Worm"];
  assert.deepEqual(findEnemyShips("Burner Worm", ships), ["Worm"]);
  // In the order the line names them, not the order of the ship list.
  assert.deepEqual(findEnemyShips("2x Burner Ashimmu + Burner Sentinel", ships), ["Ashimmu", "Sentinel"]);
  assert.deepEqual(findEnemyShips("Any Team burner (Enyo / Hawk / Jaguar / Vengeance) - ECM alternative", ships), ["Enyo", "Hawk", "Jaguar", "Vengeance"]);
  // The longer name wins where two start at the same place; a name inside a longer word is no match.
  assert.deepEqual(findEnemyShips("Burner Vexor Navy Issue", ships), ["Vexor Navy Issue"]);
  assert.deepEqual(findEnemyShips("Burner Wormhole thing", ships), []);
  assert.deepEqual(findEnemyShips("Waves of Dragonfly fighters", ships), []);
  assert.deepEqual(findEnemyShips("", ships), []);

  assert.deepEqual(splitEnemy("Burner Enyo + 2 logistics frigates"), { main: "Burner Enyo", rest: "+ 2 logistics frigates" });
  assert.deepEqual(splitEnemy("3x Burner Talos (in a proximity-turret minefield)"), { main: "3x Burner Talos", rest: "(in a proximity-turret minefield)" });
  assert.deepEqual(splitEnemy("Any Team burner (Enyo / Hawk) - ECM alternative"), { main: "Any Team burner", rest: "(Enyo / Hawk) - ECM alternative" });
  // A hyphen inside a word is not a split point.
  assert.deepEqual(splitEnemy("Burner proximity-turret"), { main: "Burner proximity-turret", rest: "" });
  assert.deepEqual(splitEnemy(null), { main: "", rest: "" });
});

test("burners-util: difficulty levels, labels, and the facts of a category and of a fit", () => {
  assert.deepEqual(knownDifficulties, ["entry", "medium", "highest"]);
  assert.deepEqual(
    ["entry", "medium", "highest", null, "brutal"].map((value) => difficultyLevel(value)),
    [1, 2, 3, 0, 0]
  );
  assert.equal(difficultyLabel("entry"), "Entry difficulty");
  assert.equal(difficultyLabel("highest"), "Highest difficulty");
  assert.equal(difficultyLabel(null), "");

  assert.deepEqual(factsEntries({ income: "~39m", hulls: "Frigates", challenge: null, extra: "ignored" }), [
    ["Hulls", "Frigates"],
    ["Income", "~39m"]
  ]);
  assert.deepEqual(factsEntries(null), []);

  // The guide's orbit text already starts with "Orbit" or "Keep at range", so the label is "Position".
  assert.deepEqual(keyFacts({ quick: { orbit: "Orbit at 18 km", ammo: ["Nova Rage Rocket", "Void S"] }, cost: "~200 mil ISK", missions_to_profit: 3 }), [
    { key: "position", label: "Position", value: "Orbit at 18 km" },
    { key: "ammo", label: "Ammo", value: "Nova Rage Rocket / Void S" },
    { key: "cost", label: "Cost", value: "~200 mil ISK" },
    { key: "payback", label: "Pays off after", value: "3 missions" }
  ]);
  assert.deepEqual(keyFacts({ quick: { orbit: null, ammo: [] }, cost: null, missions_to_profit: 1 }), [{ key: "payback", label: "Pays off after", value: "1 mission" }]);
  assert.deepEqual(keyFacts({}), []);
});

test("burners-util: counting guides and fits, the section being read, and the tab keys", () => {
  assert.deepEqual(
    guideCounts({
      categories: [{ missions: [{ variants: [{ eft: "[A, b]" }, { eft: "[A, c]" }] }, { variants: [{ eft: null }] }] }, { missions: [] }],
      unified_builds: [{ eft: "[N, x]" }]
    }),
    { guides: 2, fits: 3 }
  );
  assert.deepEqual(guideCounts({}), { guides: 0, fits: 0 });

  const sections = [
    { id: "teams", top: -900 },
    { id: "team-enyo", top: -300 },
    { id: "team-hawk", top: 96 },
    { id: "agents", top: 97 }
  ];
  // The last section at or above the line: a mission wins over the category that holds it.
  assert.equal(sectionAt(sections, 96), "team-hawk");
  assert.equal(sectionAt(sections, 95), "team-enyo");
  assert.equal(sectionAt(sections, 97), "agents");
  // Nothing has reached the line yet: the intro is on screen.
  assert.equal(sectionAt(sections, -901), null);
  assert.equal(sectionAt([], 96), null);

  assert.equal(nextTabIndex(0, 3, "ArrowRight"), 1);
  assert.equal(nextTabIndex(2, 3, "ArrowRight"), 0);
  assert.equal(nextTabIndex(0, 3, "ArrowLeft"), 2);
  assert.equal(nextTabIndex(1, 3, "Home"), 0);
  assert.equal(nextTabIndex(1, 3, "End"), 2);
  assert.equal(nextTabIndex(1, 3, "Enter"), null);
  assert.equal(nextTabIndex(0, 0, "ArrowRight"), null);
});

test("burners guide: every fit parses and every hull has a picture", () => {
  assert.ok(missions.length > 0);
  const hulls = new Set(Object.keys(guide.ship_type_ids));
  for (const mission of missions) {
    assert.ok(mission.variants.length > 0, `${mission.id} has no fits; burners.js refuses to draw such a card`);
    assert.ok(mission.enemy.trim() !== "", `${mission.id} has no enemy line`);
    for (const variant of mission.variants) {
      const where = `${mission.id} / ${variant.label}`;
      const view = fitView(variant.eft);
      // The matchup shows variant.ship and the fit panel shows the hull of the EFT header.
      assert.equal(view.shipName, variant.ship, `${where}: the EFT header names another hull than the variant`);
      assert.ok(hulls.has(variant.ship), `${where}: ${variant.ship} is missing from ship_type_ids, so it would get no picture`);
      assert.ok(view.fitName !== "", `${where}: the EFT header has no fit name`);
      assert.ok(view.moduleCount > 0, `${where}: the fit has no modules`);
      assert.ok((variant.instructions ?? []).length > 0, `${where}: no steps, so the left half of the card would be empty`);
    }
  }
  for (const build of guide.unified_builds) {
    const view = fitView(build.eft);
    assert.ok(hulls.has(view.shipName), `${build.id}: ${view.shipName} is missing from ship_type_ids`);
    assert.ok(view.moduleCount > 0, `${build.id}: the fit has no modules`);
  }
});

test("burners guide: cargo lines are told apart from modules the same way as before", () => {
  // isCargoLine now wants a space before the "x"; on the guide's own fits that must not move a
  // single line between the module list and the cargo list.
  const efts = [...missions.flatMap((mission) => mission.variants.map((variant) => variant.eft)), ...guide.unified_builds.map((build) => build.eft)];
  let cargoLines = 0;
  for (const eft of efts) {
    for (const line of eft.split("\n").slice(1).map((entry) => entry.trim()).filter(Boolean)) {
      assert.equal(isCargoLine(line), /x\d+$/.test(line), `"${line}" changed sides`);
      if (isCargoLine(line)) {
        cargoLines += 1;
        assert.ok(parseCargoLine(line).quantity > 0, `"${line}" has no quantity`);
      }
    }
  }
  assert.ok(cargoLines > 0);
});

test("burners guide: anchors are unique, covered missions exist, and difficulties have a colour", () => {
  // Every id is a link target on one page, next to the two fixed sections.
  const ids = ["getting-started", "advanced-builds", ...guide.categories.map((category) => category.id), ...missions.map((mission) => mission.id), ...guide.unified_builds.map((build) => build.id)];
  assert.deepEqual(
    ids.filter((id, index) => ids.indexOf(id) !== index),
    [],
    "two things on the page share an id"
  );
  for (const id of ids) assert.match(id, /^[a-z][a-z0-9-]*$/, `"${id}" is not a plain anchor`);

  const names = missionNameLookup(guide.categories);
  for (const build of guide.unified_builds) {
    assert.ok(build.covers.length > 0, `${build.id} covers no mission`);
    for (const id of build.covers) assert.ok(names.has(id), `${build.id} covers "${id}", which is no mission in the guide`);
  }

  // An unknown difficulty would draw a meter with no lit bar and no colour.
  for (const category of guide.categories) {
    assert.ok(category.difficulty === null || knownDifficulties.includes(category.difficulty), `${category.id} has the unknown difficulty "${category.difficulty}"`);
  }
  for (const difficulty of knownDifficulties) {
    assert.ok(burnersCss.includes(`.burner-category[data-difficulty="${difficulty}"],\n.burner-toc-group[data-difficulty="${difficulty}"] {\n  --tier: `), `burners.css has no colour for "${difficulty}"`);
  }
});

test("burners guide: the enemy lines split without losing text and show at most four pictures", () => {
  const hulls = Object.keys(guide.ship_type_ids);
  for (const mission of missions) {
    const { main, rest } = splitEnemy(mission.enemy);
    assert.ok(main !== "", `${mission.id}: the enemy line has no main part`);
    assert.equal(rest === "" ? main : `${main} ${rest}`, mission.enemy.trim(), `${mission.id}: splitting the enemy line changed its text`);
    assert.ok(findEnemyShips(mission.enemy, hulls).length <= 4, `${mission.id}: more than four enemy pictures`);
  }
});

test("burners page: the menu counts on both missions pages match the guide", () => {
  // Before: both menus said 18 while the header counted 19 from the guide.
  const { guides, fits } = guideCounts(guide);
  assert.equal(guides, missions.length);
  assert.equal(fits, missions.reduce((sum, mission) => sum + mission.variants.length, 0) + guide.unified_builds.length);
  assert.equal(page('a.codex-nav-item[href="/missions/burners"] .codex-nav-count').text(), String(guides));
  const index = loadHtml(fs.readFileSync(path.resolve("web/missions/index.html"), "utf8"));
  assert.equal(index('a.codex-nav-item[href="/missions/burners"] .codex-nav-count').text(), String(guides));
});

test("burners page: the markup holds what burners.js looks up, and the side menu can fold", () => {
  const lookups = [...burnersJs.matchAll(/required\("(#[A-Za-z]+)"\)/g)].map((match) => match[1]);
  assert.deepEqual(lookups, ["#burnersToc", "#burnersJump", "#burnersJumpCurrent", "#burnersMain", "#statusLine"]);
  for (const selector of lookups) assert.equal(page(selector).length, 1, `burners.html needs exactly one ${selector}`);

  assert.equal(page("body.burners-page").length, 1);
  // The sections list is a <details> that starts open (the side menu), inside the sticky nav.
  assert.equal(page("aside.burner-rail > nav.burner-toc-nav > details#burnersJump[open]").length, 1);
  assert.equal(page("#burnersJump > summary #burnersJumpCurrent").length, 1);
  assert.equal(page("#burnersJump > #burnersToc").length, 1);

  // Every module burners.js imports is preloaded, as the comment in burners.html asks.
  const imports = [...burnersJs.matchAll(/from "\.\/([a-z-]+\.js)"/g)].map((match) => `/missions/${match[1]}`);
  assert.deepEqual(imports.sort(), ["/missions/beta-notice.js", "/missions/burners-util.js", "/missions/diagnostics.js", "/missions/dom-util.js"]);
  const preloads = page('link[rel="modulepreload"]').map((_index, link) => page(link).attr("href")).get();
  for (const file of [...imports, "/shared/diagnostics.js"]) assert.ok(preloads.includes(file), `burners.html does not preload ${file}`);
});

test("burners page: the copy button gets the EFT block, and pictures never shift the layout", () => {
  // The panel shows merged rows; what is copied must stay the block the game imports.
  assert.match(burnersJs, /copyButton\("Copy fit", eft, /);
  assert.doesNotMatch(burnersJs, /copyButton\([^)]*rows/);
  // Pictures come from CCP's image server at one size for every tile, so each hull is one download.
  assert.deepEqual([...burnersJs.matchAll(/images\.evetech\.net[^`"']*/g)].map((match) => match[0]), ["images.evetech.net/types/${typeId}/render?size=128"]);
  assert.match(burnersCss, /\n\.burner-ship \{[^}]*width: 60px;\s*height: 60px;/);
  assert.match(burnersCss, /\n\.burner-panel\[hidden\] \{ display: none; \}/);
});

test("burners page: the fit sits under your ship and the steps under the burner; stacked, the steps come first", () => {
  // Before: the steps were on the left under "Your ship" and the fit on the right under the burner.
  // The header's order is your ship, then the burner; the body's order is the fit, then the steps.
  assert.match(burnersJs, /el\("div", \{ class: "burner-matchup" \}, \[yours, enemySide\(/);
  assert.match(burnersJs, /el\("div", \{ class: "burner-body" \}, fit \? \[fit, flying\] : \[flying\]\)/);
  // One place builds the body, for mission cards and unified builds alike.
  assert.equal([...burnersJs.matchAll(/class: "burner-body"/g)].length, 1);
  assert.equal([...burnersJs.matchAll(/cardBody\(flying, buildFit\(/g)].length, 2);

  // The header and the body share one pair of columns, so each half lines up with its ship.
  const columns = [...burnersCss.matchAll(/\n\.burner-(matchup|body) \{[^}]*grid-template-columns: ([^;]+);/g)].map((match) => [match[1], match[2]]);
  assert.deepEqual(columns, [
    ["matchup", "minmax(0, 10fr) minmax(0, 11fr)"],
    ["body", "minmax(0, 10fr) minmax(0, 11fr)"]
  ]);

  // Side by side the page order is kept (no reordering); in one column the steps move above the
  // fit, by the card's width and, for a browser without container queries, by the phone's.
  const sideBySide = burnersCss.slice(0, burnersCss.indexOf("@container"));
  assert.doesNotMatch(sideBySide, /\border:/);
  assert.match(sideBySide, /\n\.burner-fit \{[^}]*border-right: 1px solid var\(--line\);/);
  for (const opening of ["@container (max-width: 680px)", `@media ${phoneQuery}`]) {
    const stacked = cssBlock(burnersCss, opening);
    assert.match(stacked, /\.burner-flying \{ order: -1; \}/, `${opening}: the steps do not move above the fit`);
    assert.match(stacked, /\.burner-fit \{ border-top: 1px solid var\(--line\); border-right: 0; \}/, `${opening}: the fit keeps its side border`);
  }
});

test("burners page: the stylesheet's breakpoints and offsets are the ones the script uses", () => {
  assert.equal(railFoldQuery, "(max-width: 900px)");
  assert.equal(phoneQuery, "(max-width: 700px)");
  const wide = burnersCss.slice(0, burnersCss.indexOf(`@media ${railFoldQuery}`));
  const tablet = cssBlock(burnersCss, `@media ${railFoldQuery}`);
  const small = cssBlock(burnersCss, `@media ${phoneQuery}`);

  // Beside the text: the menu's summary and every fit's summary are hidden, the lists stay open.
  assert.match(wide, /\n\.burner-jump > summary \{ display: none; \}/);
  assert.match(wide, /\n\.burner-fit-list > summary \{ display: none; \}/);
  // The two halves of a card fold by the card's own width, not the screen's.
  assert.match(wide, /\n\.burner-mission \{\s*container-type: inline-size;/);
  assert.match(wide, /@container \(max-width: 680px\) \{\s*\.burner-matchup,\s*\.burner-body \{\s*grid-template-columns: minmax\(0, 1fr\);/);

  // Below 900px the menu dissolves into the page so the "Jump to" bar can stick for the whole page.
  assert.match(tablet, /\.codex-rail\.burner-rail \{ display: contents; \}/);
  assert.match(tablet, /\.burner-toc-nav \{\s*position: sticky;\s*top: 64px;/);
  assert.match(tablet, /\.burner-jump > summary \{\s*display: flex;/);
  assert.match(small, /\.burner-toc-nav \{ top: 0; \}/);
  assert.match(small, /\.burner-fit-list > summary \{\s*display: flex;/);

  // A link target stops under whatever sticks to the top; the script's reading line sits 18px lower.
  const margin = (css: string): number => {
    const found = /\.burner-details,\s*\.burner-category,\s*\.burner-mission \{\s*scroll-margin-top: (\d+)px;/.exec(css);
    assert.ok(found, "no shared scroll-margin-top rule in this block");
    return Number(found[1]);
  };
  assert.deepEqual([...wide.matchAll(/scroll-margin-top: (\d+)px;/g)].map((match) => match[1]), ["78", "78", "78"]);
  assert.deepEqual(readingLine, { wide: 78 + 18, tablet: margin(tablet) + 18, phone: margin(small) + 18 });
  assert.match(burnersJs, /phone\.matches \? readingLine\.phone : railFold\.matches \? readingLine\.tablet : readingLine\.wide/);
});
