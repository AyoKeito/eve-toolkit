import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const theme = fs.readFileSync(path.resolve("web/lp/theme.css"), "utf8");
const style = fs.readFileSync(path.resolve("web/lp/style.css"), "utf8");
const mobile = fs.readFileSync(path.resolve("web/lp/mobile.css"), "utf8");
const sharedBase = fs.readFileSync(path.resolve("web/shared/base.css"), "utf8");
const polish = fs.readFileSync(path.resolve("web/lp/polish.css"), "utf8");
const base = fs.readFileSync(path.resolve("web/shared/base.css"), "utf8");
const aboutHtml = fs.readFileSync(path.resolve("web/lp/about.html"), "utf8");
const interFontPath = path.resolve("web/lp/assets/fonts/inter-var.woff2");

function columnWidth(column: number): number {
  const match = style.match(
    new RegExp(`th:nth-child\\(${column}\\),\\s*td:nth-child\\(${column}\\)\\s*\\{[\\s\\S]*?width:\\s*(\\d+)px`)
  );
  assert.ok(match, `Missing width for table column ${column}`);
  return Number(match[1]);
}

test("theme exposes workstation design tokens", () => {
  for (const token of ["--profit", "--success", "--warning", "--danger", "--panel-3"]) {
    assert.match(theme, new RegExp(token.replace("-", "\\-")));
  }
  assert.doesNotMatch(theme, /--glow\s*:/);
  assert.doesNotMatch(theme, /--purple\s*:/);
  assert.doesNotMatch(theme, /:root\[data-theme="light"\]/);
  assert.doesNotMatch(theme, /color-scheme:\s*light/);
});

test("desktop CSS self-hosts Inter as the LP UI font", () => {
  assert.ok(fs.existsSync(interFontPath), "Missing self-hosted Inter font asset");
  const fontSize = fs.statSync(interFontPath).size;
  assert.ok(fontSize > 40_000, "Inter subset font asset looks truncated");
  assert.ok(fontSize < 120_000, "Inter font asset should be a Latin subset");
  // The @font-face for Inter + the metric-matched fallback live in the shared base.css (used by
  // lp via the lp.css bundle, and by missions/agents directly), so all three apps share one
  // Inter definition. The lp body font stack still lives in style.css.
  assert.match(base, /@font-face\s*\{[\s\S]*font-family:\s*"Inter"/);
  assert.match(base, /@font-face\s*\{[\s\S]*src:\s*url\("\/lp\/assets\/fonts\/inter-var\.woff2"\)\s+format\("woff2"\)/);
  assert.match(base, /@font-face\s*\{[\s\S]*font-display:\s*swap/);
  assert.match(base, /@font-face\s*\{[\s\S]*font-family:\s*"Inter Fallback"[\s\S]*size-adjust:\s*107\.12%/);
  assert.match(style, /font:\s*13px\/1\.45\s+"Inter",\s*"Inter Fallback",\s*system-ui/);
});

test("desktop CSS defines the two-zone workstation shell", () => {
  assert.match(style, /\.workstation\s*\{/);
  assert.match(style, /grid-template-columns:\s*minmax\(240px,\s*280px\)\s+minmax\(0,\s*1fr\)/);
  assert.match(style, /\.workstation\.filters-collapsed\s*\{/);
  assert.match(style, /\.workstation\.filters-collapsed\s+\.filters\s*\{/);
  assert.match(style, /\.filters-anchor\s*\{/);
  assert.match(style, /\.filter-edge-toggle\s*\{/);
  assert.doesNotMatch(style, /\.intelligence-rail\s*\{/);
  assert.match(style, /\.staleness-chips\s*\{/);
  assert.match(style, /\.results-bar\s*\{/);
  assert.doesNotMatch(style, /\.metric-(strip|card)/);
});

test("the sort picker appears only when phone cards replace the table headers", () => {
  assert.match(style, /\.mobile-sort\s*\{\s*display:\s*none/);
  const cards = mobile.slice(mobile.indexOf("@media (max-width: 700px)"));
  assert.match(cards, /\.mobile-sort\s*\{\s*display:\s*grid/);
  assert.match(cards, /thead\s*\{\s*display:\s*none/);
});

test("desktop CSS overlays the filter toggle without reserving table width", () => {
  assert.match(style, /\.filters-anchor\s*\{[\s\S]*position:\s*sticky[\s\S]*top:\s*78px/);
  assert.match(style, /\.filter-edge-toggle\s*\{[\s\S]*position:\s*absolute[\s\S]*right:\s*-16px/);
  assert.match(style, /\.filter-edge-toggle\s*\{[\s\S]*z-index:\s*6/);
  assert.match(style, /\.workstation\.filters-collapsed\s+\.filters-anchor\s*\{[\s\S]*display:\s*contents/);
  assert.match(style, /\.workstation\.filters-collapsed\s+\.filter-edge-toggle\s*\{[\s\S]*position:\s*fixed[\s\S]*left:\s*0/);
  assert.doesNotMatch(style, /\.workstation\.filters-collapsed\s*\{[\s\S]*grid-template-columns:\s*minmax\([^)]*34px/);
  assert.match(mobile, /\.filter-edge-toggle\s*\{[\s\S]*position:\s*static/);
});

test("desktop CSS avoids resize-expensive backdrop filters on sticky chrome", () => {
  assert.doesNotMatch(style, /backdrop-filter/);
  // The pinned bar is the shared one (web/shared/base.css, part of the lp.css bundle).
  assert.doesNotMatch(sharedBase, /backdrop-filter:/);
  assert.match(sharedBase, /\n\.topbar \{[^}]*background: var\(--bg-elevated\);/);
});

test("desktop CSS keeps the full filter sidebar compact for 1080px tall viewports", () => {
  assert.match(style, /\.filters\s*\{[\s\S]*max-height:\s*calc\(100vh - 82px\)/);
  assert.match(style, /\.filters\s*\{[\s\S]*gap:\s*8px[\s\S]*padding:\s*10px/);
  assert.match(style, /\.filter-group\s*\{[\s\S]*gap:\s*7px/);
  assert.match(style, /\.filter-group\s+\+\s+\.filter-group\s*\{[\s\S]*padding-top:\s*8px/);
  assert.match(style, /button,\s*\.button,\s*input,\s*select\s*\{[\s\S]*min-height:\s*30px/);
  assert.match(style, /label\s*\{[\s\S]*gap:\s*4px/);
  assert.doesNotMatch(style, /(^|\n)summary\s*\{/);
});

test("desktop CSS fits the compact detail drawer above the fold", () => {
  assert.match(style, /:root\s*\{[\s\S]*--detail-cols:\s*1\.25fr\s+1fr\s+1fr\s+1\.45fr\s+1fr/);
  assert.match(style, /\.detail-grid\s*\{[\s\S]*grid-template-columns:\s*var\(--detail-cols\)/);
  // The drawer is as tall as its content. It used to stop at 286px, which cut the last lines
  // of the store block on built rows (313px to 332px of content, measured on live rows).
  const detailGrid = /\n\.detail-grid \{([^}]*)\}/.exec(style)?.[1] ?? "";
  assert.match(detailGrid, /min-height:\s*0;\s*overflow:\s*hidden;/);
  assert.doesNotMatch(detailGrid, /max-height|(?<!min-)height:/);
  for (const [name, sheet] of [["style.css", style], ["polish.css", polish], ["mobile.css", mobile]] as const) {
    assert.doesNotMatch(sheet, /height:\s*286px/, `${name} still has the old height of the drawer`);
    assert.doesNotMatch(sheet, /\.detail-grid[^{]*\{[^}]*max-height/, `${name} limits the height of the drawer`);
  }
  // It opens and closes by a grid row that runs between 0fr and 1fr, which needs no fixed
  // height. A closed drawer is hidden from the keyboard as well, once it has closed.
  assert.match(polish, /\n\.detail-row \.detail \{\s*display: grid;\s*grid-template-rows: 1fr;[^}]*transition: grid-template-rows 240ms/);
  assert.match(polish, /\n\.detail-row\[hidden\] \.detail \{\s*grid-template-rows: 0fr;\s*opacity: 0;\s*visibility: hidden;[^}]*visibility 0s 240ms;/);
  assert.match(polish, /\n\.detail-row \.detail-grid \{[^}]*min-height: 0;\s*overflow: hidden;/);
  assert.match(polish, /prefers-reduced-motion: reduce\) \{[^}]*\.detail-row \.detail \{\s*transition: none !important;/);
  assert.doesNotMatch(style, /\.terminal-controls\s*\{/);
  assert.doesNotMatch(style, /\.terminal-icon\s*\{/);
  assert.doesNotMatch(style, /\.menu-icon\s*\{/);
  assert.doesNotMatch(style, /\.grid-icon\s*\{/);
  assert.doesNotMatch(style, /\.health-cell\s*\{/);
  assert.doesNotMatch(style, /\.movers-panel\s*\{/);
  assert.doesNotMatch(style, /\.collapsible-movers/);
  assert.doesNotMatch(style, /\.mover-tabs\s*\{/);
  assert.doesNotMatch(style, /--space-lowsec\s*:/);
  assert.doesNotMatch(style, /\.check-list\s*\{/);
  assert.doesNotMatch(style, /#statusLine\.ok::before\s*\{/);
});

test("desktop CSS lets LP-store details and material summaries wrap cleanly", () => {
  assert.match(style, /\.mini-dl div\s*\{[\s\S]*grid-template-columns:\s*70px\s+minmax\(0,\s*1fr\)/);
  assert.match(style, /\.material-summary-cost\s*\{[\s\S]*color:\s*var\(--warning\)/);
});

test("desktop CSS never cuts a name or a line of the detail drawer short", () => {
  // An item's name and the line under it wrap. They used to end in an ellipsis, which hid the
  // price of every source order and the end of long item names.
  const lineText = /\n\.detail-list strong,\n\.detail-list span \{([^}]*)\}/.exec(style)?.[1];
  assert.ok(lineText, "the rule for the text of a drawer line was not found");
  assert.match(lineText, /min-width:\s*0;\s*overflow-wrap:\s*anywhere;/);
  assert.doesNotMatch(lineText, /ellipsis|nowrap|overflow:\s*hidden/);
  // No rule of the three sheets puts an ellipsis on a part of the drawer.
  for (const [name, sheet] of [["style.css", style], ["polish.css", polish], ["mobile.css", mobile]] as const) {
    for (const rule of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/\.detail-list|\.material-|\.mini-dl|\.detail-primary|\.fill-estimate|\.profit-table|\.store-links|\.more-stores|\.copy-multibuy/.test(rule[1])) continue;
      assert.doesNotMatch(rule[2], /text-overflow:\s*ellipsis/, `${name}: ${rule[1].trim()} cuts its text short`);
    }
  }
});

test("desktop CSS lines the profit block up in a label column and two columns of numbers", () => {
  // Every line takes its columns from the table (subgrid), so the Buy and the Sell figures of
  // all lines sit in the same two columns; the gap is set on the line, as in the material list.
  assert.match(style, /\n\.profit-table \{\s*display: grid;\s*grid-template-columns: minmax\(0, 1fr\) max-content max-content;/);
  assert.match(style, /\n\.profit-table \[role="row"\] \{\s*display: grid;\s*grid-column: 1 \/ -1;\s*grid-template-columns: subgrid;\s*column-gap: 14px;/);
  assert.match(style, /\n\.profit-table \[role="cell"\],\n\.profit-table \[role="columnheader"\] \{\s*text-align: right;\s*white-space: nowrap;/);
  // A label wraps instead of being cut.
  assert.match(style, /\n\.profit-table \[role="rowheader"\] \{[^}]*overflow-wrap: anywhere;/);
  // The corner header stays in the table for a screen reader: not drawn, but not hidden.
  const corner = /\n\.profit-table \[role="columnheader"\]:first-child \{([^}]*)\}/.exec(style)?.[1];
  assert.ok(corner, "the rule for the corner header of the profit table was not found");
  assert.match(corner, /color: transparent;/);
  assert.doesNotMatch(corner, /visibility|display: none/);
  // A loss is red on the net line and on the ratio, whose cells are otherwise the accent colour:
  // the loss rule comes after the ratio rule and is at least as specific.
  assert.ok(style.indexOf('\n.profit-table [role="cell"].loss {') > style.indexOf('\n.profit-table .profit-ratio [role="cell"] {'));
  // The block's classes are its own: .ledger is the worked example of the methodology page,
  // and sharing the name gave the block that figure's margins.
  assert.doesNotMatch(style, /\.ledger \[role=/);
});

test("desktop CSS styles the place of a source order, the other stores and the copy button", () => {
  assert.match(style, /\n\.detail-list \.where \{\s*color: var\(--subtle\);/);
  assert.match(style, /\n\.more-stores summary \{[^}]*cursor: pointer;/);
  assert.match(style, /\n\.copy-multibuy \{[^}]*margin-top: 10px;/);
  // The button says whether the copy worked.
  assert.match(style, /\n\.copy-multibuy\[data-state="done"\] \{[^}]*color: var\(--profit\);/);
  assert.match(style, /\n\.copy-multibuy\[data-state="failed"\] \{[^}]*color: var\(--danger\);/);
  // An empty block is left out of the drawer, so nothing styles an empty one.
  assert.doesNotMatch(style, /\.detail-empty/);
});

test("desktop CSS lines the build materials up in three columns", () => {
  // Name, quantity, cost. Every line takes its columns from the list, so the numbers of all
  // lines sit in the same two columns; the gap is set on the line because a subgrid has its own.
  assert.match(style, /\n\.material-list \{\s*grid-template-columns: minmax\(0, 1fr\) max-content max-content;/);
  assert.match(style, /\n\.material-list li \{\s*grid-column: 1 \/ -1;\s*grid-template-columns: subgrid;\s*column-gap: 14px;/);
  assert.match(style, /\n\.material-list \.qty,\n\.material-list \.cost \{[^}]*text-align: right;\s*font-variant-numeric: tabular-nums;\s*white-space: nowrap;/);
  // The total sits under the list, its label on the left and the sum under the cost column.
  assert.match(style, /\n\.material-summary-cost \{\s*display: flex;\s*justify-content: space-between;/);
  assert.doesNotMatch(style, /\.material-summary \{/);
});

test("desktop CSS gives detail section count labels right-side breathing room", () => {
  assert.match(style, /h3 span\s*\{[\s\S]*padding-inline:\s*1px\s+4px/);
  assert.match(style, /h3 span\s*\{[\s\S]*box-sizing:\s*border-box/);
});

test("desktop CSS removes the risk column and keeps flags readable", () => {
  assert.match(style, /table\s*\{[\s\S]*table-layout:\s*auto/);
  assert.match(style, /table\s*\{[\s\S]*width:\s*max-content[\s\S]*min-width:\s*100%/);
  assert.doesNotMatch(style, /table\s*\{[\s\S]*min-width:\s*1546px/);
  assert.equal(columnWidth(14), 164);
  assert.doesNotMatch(style, /\.risk-cell\s*\{/);
  assert.doesNotMatch(style, /th:nth-child\(13\),\s*td:nth-child\(13\)/);
  assert.doesNotMatch(style, /th:nth-child\(15\),\s*td:nth-child\(15\)/);
});

test("desktop CSS provides pinned horizontal scroll and sticky row identity columns", () => {
  assert.match(style, /th,\s*td\s*\{[\s\S]*padding:\s*6px\s+10px/);
  assert.match(style, /th:nth-child\(1\),\s*td:nth-child\(1\)\s*\{[\s\S]*position:\s*sticky[\s\S]*left:\s*0/);
  assert.match(style, /th:nth-child\(1\),\s*td:nth-child\(1\)\s*\{[\s\S]*padding-inline:\s*4px/);
  assert.match(style, /th:nth-child\(2\),\s*td:nth-child\(2\)\s*\{[\s\S]*position:\s*sticky[\s\S]*left:\s*44px/);
  assert.match(style, /thead th:nth-child\(1\),\s*thead th:nth-child\(2\)\s*\{[\s\S]*z-index:\s*4/);
  assert.match(style, /td:nth-child\(2\)::before,\s*th:nth-child\(2\)::before\s*\{[\s\S]*linear-gradient\(90deg,\s*rgba\(0,\s*0,\s*0,\s*0\.25\),\s*transparent\)/);
  assert.match(
    style,
    /\.table-wrap\.is-scrolled\s+td:nth-child\(2\)::before,\s*\.table-wrap\.is-scrolled\s+th:nth-child\(2\)::before\s*\{[\s\S]*opacity:\s*1/
  );
  assert.match(
    style,
    /\.data-row:hover\s+td:nth-child\(1\),\s*\.data-row:hover\s+td:nth-child\(2\),\s*\.data-row\.expanded\s+td:nth-child\(1\),\s*\.data-row\.expanded\s+td:nth-child\(2\)\s*\{[\s\S]*background:\s*color-mix\(in srgb,\s*var\(--profit\)\s+12%,\s*var\(--panel-2\)\)/
  );
  assert.match(style, /\.floating-hscroll\s*\{[\s\S]*position:\s*fixed[\s\S]*bottom:\s*0[\s\S]*overflow-x:\s*auto[\s\S]*display:\s*none/);
  assert.match(style, /\.floating-hscroll\.is-active\s*\{[\s\S]*display:\s*block/);
  assert.match(style, /\.floating-hscroll-inner\s*\{[\s\S]*height:\s*1px/);
});

test("desktop CSS provides a fixed floating table header for long vertical scrolls", () => {
  assert.match(style, /\.floating-table-header\s*\{[\s\S]*position:\s*fixed[\s\S]*overflow:\s*hidden[\s\S]*z-index:\s*45[\s\S]*display:\s*none/);
  assert.match(style, /\.floating-table-header\.is-active\s*\{[\s\S]*display:\s*block/);
  assert.match(style, /\.floating-table-header\s+table\s*\{[\s\S]*table-layout:\s*auto[\s\S]*width:\s*max-content[\s\S]*min-width:\s*100%/);
  assert.match(style, /\.floating-table-header\s+th\s*\{[\s\S]*top:\s*0[\s\S]*box-shadow:\s*0\s+1px\s+0\s+var\(--line\)/);
  assert.match(style, /\.floating-table-header\s+th:nth-child\(1\),\s*\.floating-table-header\s+th:nth-child\(2\)\s*\{[\s\S]*position:\s*sticky/);
});

test("about page methodology table is not styled like the fixed leaderboard table", () => {
  assert.match(aboutHtml, /<table class="methodology-table">/);
  assert.match(aboutHtml, /<td data-label="Flag">[^<]*<span class="chip flag warn"[\s\S]*?<code>LOW_VOLUME<\/code><\/td>/);
  assert.match(aboutHtml, /<td data-label="Rule">28-day average daily volume is below 100 units and below 250m ISK[^<]*<\/td>/);
  assert.match(aboutHtml, /<td data-label="Severity">Warn; shown as a yellow flag\.<\/td>/);
  assert.match(aboutHtml, /<span class="chip flag warn"[\s\S]*?<code>HEAVY<\/code><\/td>/);
  assert.match(aboutHtml, /<td data-label="Rule">Packaged cargo volume is above 100 m3 and at or below 500 m3\.<\/td>/);
  assert.match(aboutHtml, /<span class="chip flag strong"[\s\S]*?<code>VERY_HEAVY<\/code><\/td>/);
  assert.match(aboutHtml, /<td data-label="Rule">Packaged cargo volume is above 500 m3\.<\/td>/);
  // the base leaderboard table is width: max-content — the methodology table must pin to its column
  assert.match(style, /\.methodology-table\s*\{[\s\S]*table-layout:\s*auto[\s\S]*width:\s*100%[\s\S]*min-width:\s*0/);
  assert.match(style, /\.methodology-table\s+th,\s*\.methodology-table\s+td\s*\{[\s\S]*white-space:\s*normal/);
  assert.match(style, /@media\s*\(max-width:\s*700px\)\s*\{[\s\S]*\.methodology-table\s+thead\s*\{[\s\S]*display:\s*none/);
  // On a phone each flag is a card of plain block cells; only the severity carries its column's
  // name. Before: every cell was a two-column grid, which scattered a rule's links and codes.
  assert.match(style, /\.methodology-table\s+td:nth-child\(3\)::before\s*\{[^}]*content:\s*attr\(data-label\)/);
  assert.doesNotMatch(style, /\.methodology-table\s+td\s*\{[^}]*display:\s*grid/);
  // The leaderboard's own column rules (a third column that never wraps, a shadow on the second)
  // do not reach the flag table. Before: one long severity took 440px and squeezed the rules.
  assert.match(style, /\.methodology-table td:nth-child\(2\),\s*\.methodology-table td:nth-child\(3\)\s*\{[^}]*white-space:\s*normal/);
  assert.match(style, /\.methodology-table td:nth-child\(2\)::before,\s*\.methodology-table th:nth-child\(2\)::before\s*\{\s*content:\s*none;\s*\}/);
  // formula <pre> blocks are wider than a phone viewport — they scroll instead of bleeding
  assert.match(style, /pre\s*\{[\s\S]*overflow-x:\s*auto/);
});

test("flag chips expand to show labels and the methodology grows a TOC", () => {
  assert.match(style, /\.chip\.flag\s*\{[\s\S]*?cursor:\s*pointer/);
  assert.match(style, /\.chip\.flag \.flag-label\s*\{\s*display:\s*none;\s*\}/);
  assert.match(style, /\.chip\.flag\.open \.flag-label\s*\{[\s\S]*?display:\s*inline[\s\S]*?white-space:\s*normal/);
  assert.match(style, /\.flag-doc-link\s*\{/);
  // The contents list is a rail that stays in view beside the text, and a plain block on a
  // narrow screen. Before: a wrapped row of chips above one long card.
  assert.match(style, /\.methodology-toc\s*\{[^}]*position:\s*sticky;[^}]*top:\s*89px/);
  assert.match(style, /@media \(max-width: 900px\) \{[\s\S]*?\.methodology-toc\s*\{[^}]*position:\s*static/);
  assert.match(style, /\.methodology-toc a\[aria-current\]\s*\{[^}]*border-left-color:\s*var\(--accent\)/);
  // Anchor jumps must not bury the heading under the sticky desktop topbar. A flag chip's "?" opens
  // the flag's own row (flags.js flagDocHref): the row clears the topbar like the headings and is
  // marked while it is the page's target. Before: no row had an id.
  assert.match(style, /\.about-content h2\[id\],\s*\.methodology-table tr\[id\]\s*\{\s*scroll-margin-top:\s*81px;\s*\}/);
  const target = style.match(/\.methodology-table tr:target > td\s*\{([^}]*)\}/);
  assert.ok(target, "no style marks the targeted flag row");
  assert.match(target[1]!, /background:\s*color-mix\(in srgb, var\(--accent\) 14%, var\(--panel-2\)\)/);
  assert.match(style, /\.methodology-table tr:target > td:first-child\s*\{\s*box-shadow:\s*inset 3px 0 0 var\(--accent\);\s*\}/);
  // No later sheet of the lp.css bundle sets a flag-table cell background over it.
  for (const [name, sheet] of [["mobile.css", mobile], ["polish.css", polish], ["base.css", base]] as const) {
    assert.doesNotMatch(sheet, /methodology-table[^{]*\{[^}]*background/, name);
  }
});

test("detail drawer styles the estimated patient fill line", () => {
  assert.match(style, /\.fill-estimate\s*\{[\s\S]*?color:\s*var\(--muted\)/);
});

test("about page documents current leaderboard defaults and freshness chips", () => {
  assert.match(aboutHtml, /all access-risk tiers/i);
  assert.match(aboutHtml, /Level 5 mission corporations are shown by default/i);
  assert.match(aboutHtml, /hot market prices every 15 minutes/i);
  assert.match(aboutHtml, /persistent browser client ID/i);
  assert.doesNotMatch(aboutHtml, /highsec stores only/i);
});

test("desktop CSS sizes numeric leaderboard columns by intrinsic content", () => {
  assert.equal(columnWidth(1), 44);
  assert.equal(columnWidth(2), 300);
  assert.equal(columnWidth(3), 220);
  assert.equal(columnWidth(14), 164);
  assert.match(
    style,
    /th:nth-child\(n \+ 4\):nth-child\(-n \+ 13\),\s*td:nth-child\(n \+ 4\):nth-child\(-n \+ 13\)\s*\{[\s\S]*width:\s*1%[\s\S]*white-space:\s*nowrap/
  );

  for (let column = 4; column <= 13; column += 1) {
    assert.doesNotMatch(
      style,
      new RegExp(`th:nth-child\\(${column}\\),\\s*td:nth-child\\(${column}\\)\\s*\\{[\\s\\S]*?width:\\s*\\d+px`),
      `Column ${column} should not reserve a fixed pixel width`
    );
  }
});

test("desktop CSS keeps compact numeric columns from wrapping", () => {
  assert.match(
    style,
    /th:nth-child\(n \+ 4\):nth-child\(-n \+ 13\),\s*td:nth-child\(n \+ 4\):nth-child\(-n \+ 13\)\s*\{[\s\S]*padding-inline:\s*6px[\s\S]*text-align:\s*right[\s\S]*white-space:\s*nowrap/
  );
  assert.doesNotMatch(style, /th:nth-child\(12\),\s*td:nth-child\(12\)\s*\{[\s\S]*width:\s*96px/);
});

test("desktop CSS gives corp more room without increasing row height", () => {
  assert.match(
    style,
    /td:nth-child\(2\)\s*\{[\s\S]*white-space:\s*normal[\s\S]*word-break:\s*break-word/
  );
  assert.match(
    style,
    /td:nth-child\(2\)\s+\.cell-text\s*\{[\s\S]*display:\s*-webkit-box[\s\S]*-webkit-line-clamp:\s*2[\s\S]*-webkit-box-orient:\s*vertical/
  );
  assert.match(style, /td:nth-child\(3\)\s*\{[\s\S]*white-space:\s*nowrap[\s\S]*text-overflow:\s*ellipsis/);
  assert.match(style, /td:nth-child\(3\)\s+\.cell-text\s*\{[\s\S]*display:\s*block[\s\S]*overflow:\s*hidden[\s\S]*text-overflow:\s*ellipsis/);
  assert.match(style, /th:nth-child\(2\)\s+\.sort-header,\s*th:nth-child\(3\)\s+\.sort-header\s*\{[\s\S]*justify-content:\s*flex-start/);
});

test("desktop CSS keeps corp and offer cells in the table layout", () => {
  assert.doesNotMatch(style, /td:nth-child\(2\),\s*td:nth-child\(3\)\s*\{[^}]*display:\s*-webkit-box/);
});

test("polish affordance follows the pinned offer column", () => {
  assert.match(polish, /\.data-row:hover\s+td:nth-child\(2\)::after\s*\{[\s\S]*opacity:\s*0\.6/);
  assert.match(polish, /\.data-row\.expanded\s+td:nth-child\(2\)::after\s*\{[\s\S]*transform:\s*rotate\(45deg\)/);
  assert.doesNotMatch(polish, /\.data-row\s+td:nth-child\(2\)\s*\{[\s\S]*position:/);
  assert.doesNotMatch(polish, /\.data-row\s+td:nth-child\(3\)::after/);
});

test("polish layer does not run paint-heavy ambient animations during resize", () => {
  assert.doesNotMatch(polish, /@keyframes\s+lp-pulse/);
  assert.doesNotMatch(polish, /#statusLine::before\s*\{[\s\S]*animation:/);
  assert.doesNotMatch(polish, /box-shadow:[\s\S]*@keyframes/);
});

test("desktop CSS applies concept numeric color tones", () => {
  for (const selector of [".value-isk-lp", ".value-instant", ".value-patient", ".value-roi", ".value-cost", ".value-lp", ".value-volume"]) {
    assert.match(style, new RegExp(selector.replace(".", "\\.") + "\\s*\\{[\\s\\S]*color:"));
  }
});

test("the Advanced fold reads as a filter section heading and spaces its own groups", () => {
  assert.match(style, /\.advanced-filters > summary\s*\{[^}]*text-transform:\s*uppercase/);
  assert.match(style, /\.advanced-filters > summary::-webkit-details-marker\s*\{\s*display:\s*none/);
  // The folded groups are not grid items of .filters, so the fold gives them their gap.
  assert.match(style, /\.advanced-filters > \.filter-group \+ \.filter-group\s*\{\s*margin-top:\s*8px/);
  // The open Columns menu lies over the table's first rows.
  assert.match(style, /\.results-bar\s*\{[^}]*position:\s*relative[^}]*z-index:\s*5/);
  assert.match(style, /\.column-menu-panel\s*\{[^}]*position:\s*absolute/);
});

test("colour is kept for results and problems: costs, healthy chips and access-risk chips are quiet", () => {
  // LP and ISK cost are what an offer costs: plain text beside the coloured result columns.
  assert.match(style, /\.value-cost\s*\{\s*color:\s*var\(--text\);\s*\}/);
  assert.match(style, /\.value-lp\s*\{\s*color:\s*var\(--text\);\s*\}/);
  assert.match(style, /\.value-isk-lp\s*\{\s*color:\s*var\(--accent\)/);
  // A healthy status chip has no rule of its own; a failing one is red.
  assert.doesNotMatch(style, /\.staleness-chip\[data-tone="good"\]\s*\{/);
  assert.match(style, /\.staleness-chip\[data-tone="bad"\]\s*\{[^}]*color:\s*var\(--danger\)/);
  // An access-risk chip keeps its tier's hue at low strength; a data warning is full strength.
  assert.match(style, /\.flag\.risk\.strong\s*\{[^}]*color:\s*color-mix\(in srgb, var\(--danger\) 50%, var\(--muted\)\)/);
  assert.match(style, /\.flag\.risk\.warn\s*\{[^}]*color:\s*color-mix\(in srgb, var\(--warning\) 50%, var\(--muted\)\)/);
  assert.match(style, /\.flag\.strong\s*\{\s*border-color:\s*var\(--danger\);\s*color:\s*var\(--danger\);/);
  const flagsJs = fs.readFileSync(path.resolve("web/lp/flags.js"), "utf8");
  assert.match(flagsJs, /String\(code\)\.startsWith\("RISK_"\) \? " risk" : ""/);
});

test("desktop CSS exposes space risk, valuation, level 5 missions, and BPC as segmented ribbon filters", () => {
  assert.match(style, /\.risk-tier-filter\s*\{/);
  assert.match(style, /\.risk-tier-filter,\s*\.level5-missions-filter,\s*\.basis-filter,\s*\.bpc-filter\s*\{[\s\S]*width:\s*100%/);
  assert.match(style, /\.risk-tier-filter\s*\{[\s\S]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.doesNotMatch(style, /\.risk-tier-filter\s*\{[^}]*width:\s*max-content/);
  assert.doesNotMatch(style, /\.risk-tier-filter\s+button\s*\{[^}]*width:\s*31px/);
  assert.doesNotMatch(style, /\.risk-tier-filter\s+button\s*\{[^}]*gap:\s*0[^}]*padding:\s*0/);
  assert.match(style, /\.level5-missions-filter,\s*\.basis-filter\s*\{[\s\S]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  // four-position BPC ribbon: 4 columns with tighter icons so labels fit the sidebar
  assert.match(style, /\.bpc-filter\s*\{[\s\S]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(style, /\.bpc-filter\s+\.tier-icon\s*\{[\s\S]*width:\s*13px/);
  assert.match(
    style,
    /\.risk-tier-filter\s+button\[aria-pressed="true"\],\s*\.level5-missions-filter\s+button\[aria-pressed="true"\],\s*\.basis-filter\s+button\[aria-pressed="true"\],\s*\.bpc-filter\s+button\[aria-pressed="true"\]\s*\{/
  );
  assert.match(style, /\.tier-icon\s*\{[\s\S]*width:\s*16px[\s\S]*height:\s*16px/);
});

test("desktop CSS colors space risk icons by space tier", () => {
  assert.match(style, /--space-highsec:\s*#3b82f6/);
  assert.doesNotMatch(style, /--space-nullsec/);
  assert.doesNotMatch(style, /--space-lowsec\s*:/);
  assert.match(style, /\.risk-tier-filter button\[data-risk-filter="HIGHSEC"\]\s*\{[\s\S]*--tier-color:\s*var\(--space-highsec\)/);
  // "All" is the default and restricts nothing: it is pressed in the accent, not in red.
  assert.match(style, /\.risk-tier-filter button\[data-risk-filter="NULLSEC"\]\s*\{\s*--tier-color:\s*var\(--profit\)/);
  assert.doesNotMatch(style, /data-risk-filter="LOWSEC"/);
  assert.doesNotMatch(style, /data-risk-filter="WORMHOLE"/);
  assert.match(style, /\.risk-tier-filter\s+\.tier-icon\s*\{[\s\S]*color:\s*var\(--tier-color\)/);
});

test("desktop CSS keeps paired ranking numeric filters equal width", () => {
  assert.match(style, /\.ranking-limits\s*\{[\s\S]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(style, /\.ranking-limits\s+input\s*\{[\s\S]*padding:\s*0\s+6px/);
  assert.match(mobile, /\.ranking-limits\s*\{[\s\S]*grid-template-columns:\s*1fr\s+1fr/);
});

test("desktop CSS keeps the three skill inputs on one row, two on mobile", () => {
  assert.match(style, /\.skill-grid\s*\{[\s\S]*grid-template-columns:\s*repeat\(3,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(mobile, /\.skill-grid\s*\{[\s\S]*grid-template-columns:\s*1fr\s+1fr/);
});

test("desktop CSS exposes visible quality filters as compact labeled buttons", () => {
  assert.match(style, /\.quality-toggle-grid\s*\{/);
  // eight toggles fit two even rows of four
  assert.match(style, /\.quality-toggle-grid\s*\{[\s\S]*grid-template-columns:\s*repeat\(4,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(style, /\.quality-state-inputs\s*\{[\s\S]*display:\s*none/);
  assert.match(style, /\.quality-toggle-grid\s+button\s*\{[\s\S]*min-height:\s*38px[\s\S]*padding:\s*2px\s+1px/);
  assert.match(style, /\.quality-toggle-grid\s+button\[aria-pressed="true"\]\s*\{/);
  assert.match(style, /\.quality-label\s*\{[\s\S]*overflow:\s*hidden[\s\S]*text-overflow:\s*ellipsis/);
  assert.match(style, /\.quality-icon\s*\{[\s\S]*width:\s*14px[\s\S]*height:\s*14px/);
  // A disabled toggle (Show duplicate stores under a corporation filter) is marked by its border
  // and cursor only; no rule dims its label, so the label stays as readable as an enabled one.
  const disabled = style.match(/\.quality-toggle-grid button\[aria-disabled="true"\]\s*\{([^}]*)\}/)?.[1] ?? "";
  assert.match(disabled, /border-style:\s*dashed;/);
  assert.match(disabled, /cursor:\s*not-allowed;/);
  assert.doesNotMatch(style, /aria-disabled="true"\][^{]*\{[^}]*(opacity|color|filter)\s*:/);
});

test("mobile CSS stacks the workstation without a movers block", () => {
  assert.match(mobile, /@media\s*\(max-width:\s*900px\)/);
  assert.match(mobile, /\.workstation\s*\{/);
  assert.doesNotMatch(mobile, /\.movers-panel\s*\{/);
  assert.doesNotMatch(mobile, /\.movers-list\s*\{/);
  assert.doesNotMatch(mobile, /\.collapsible-movers/);
});

test("flag chips wrap in dense leaderboard rows instead of clipping", () => {
  assert.match(style, /\.flag-wrap\s*\{[\s\S]*flex-wrap:\s*wrap/);
  assert.match(style, /\.flag-wrap\s*\{[\s\S]*overflow:\s*visible/);
  assert.match(style, /\.flag-wrap\s+\.chip\s*\{[\s\S]*flex:\s*0 0 auto/);
  assert.match(style, /\.chip-icon\s*\{[\s\S]*width:\s*14px[\s\S]*height:\s*14px/);
  assert.match(style, /\.chip\.flag\s*\{[\s\S]*width:\s*28px[\s\S]*justify-content:\s*center/);
});

test("desktop CSS includes non-shifting skeleton rows for loading state", () => {
  assert.match(style, /\.skeleton-row\s+td\s*\{/);
  assert.match(style, /\.skeleton-bar\s*\{/);
  assert.equal(columnWidth(14), 164);
});

test("desktop CSS keeps cached rows visible while marking refresh state", () => {
  assert.match(style, /\.loading-state\s*\{/);
  assert.match(style, /\.loading-state\[hidden\]\s*\{[\s\S]*display:\s*none/);
  assert.match(style, /\.results\.is-refreshing\s+\.table-wrap::after\s*\{/);
  assert.match(style, /\.results\.is-refreshing\s+tbody\s+\.data-row\s*\{/);
  assert.match(style, /animation:\s*loadingPulse/);
});

test("mobile cards override desktop table column widths and expose flags", () => {
  // the card cell rule needs :nth-child(n) to tie the desktop 1%-width column rule's
  // specificity (td:nth-child(n+4):nth-child(-n+12)) — a bare .data-row td loses and
  // the numeric cells collapse to 12px slivers
  assert.match(mobile, /\.data-row td:nth-child\(n\)\s*\{[\s\S]*width:\s*auto/);
  assert.match(mobile, /tbody \.data-row\s*\{[\s\S]*display:\s*grid/);
  assert.match(mobile, /\.floating-hscroll\s*\{[\s\S]*display:\s*none\s*!important/);
  assert.match(mobile, /\.floating-table-header\s*\{[\s\S]*display:\s*none\s*!important/);
  assert.match(mobile, /th:nth-child\(1\),\s*td:nth-child\(1\),\s*th:nth-child\(2\),\s*td:nth-child\(2\)\s*\{[\s\S]*position:\s*static[\s\S]*left:\s*auto/);
  assert.match(mobile, /\.flag-wrap\s*\{[\s\S]*flex-wrap:\s*wrap/);
});
