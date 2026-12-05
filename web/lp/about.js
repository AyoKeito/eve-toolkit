// Behaviour of the methodology page (about.html): the button that opens or closes every detail
// block, the mark on the contents link of the section being read, and the contents list that folds
// away on a narrow screen. The page reads the same without this script: the detail blocks are
// <details> elements, the contents list starts open, and the button stays hidden.

/** Below this width the page is one column and the contents list is a fold-away block (style.css). */
export const narrowScreenQuery = "(max-width: 900px)";

/** How far below the top of the viewport a heading counts as reached. A link target stops 104px
 * from the top on a wide screen, under the sticky topbar, and 16px on a narrow one, where the topbar
 * scrolls away (scroll-margin-top in style.css); the line sits 24px below that. */
const readingLine = { wide: 128, narrow: 40 };

/** The button's label says what a click does next. */
export function toggleAllLabel(allOpen) {
  return allOpen ? "Close all details" : "Open all details";
}

/**
 * The id of the section being read.
 *
 * It is the last heading at or above `line` (pixels from the top of the viewport), or the first
 * heading while none has reached the line. At the bottom of the page the headings still below the
 * line can never reach it; there the section named by the address's #fragment wins when it is one
 * of them, so a contents link to a short last section marks that section, and otherwise the last
 * heading does.
 *
 * @param {{ id: string, top: number }[]} headings in page order
 * @param {number} line
 * @param {boolean} atPageBottom
 * @param {string} fragmentId the address's #fragment without the "#", or ""
 * @returns {string | null} null when the page has no headings
 */
export function currentSectionId(headings, line, atPageBottom, fragmentId) {
  if (headings.length === 0) return null;
  let current = headings[0].id;
  const below = [];
  for (const heading of headings) {
    if (heading.top <= line) current = heading.id;
    else below.push(heading.id);
  }
  if (!atPageBottom || below.length === 0) return current;
  return below.includes(fragmentId) ? fragmentId : below[below.length - 1];
}

function required(element, what) {
  if (!element) throw new Error(`about.js: ${what} is missing from about.html`);
  return element;
}

/**
 * Wires the page. `doc` and `win` are the document and window; tests pass stand-ins.
 * Throws when an element the page needs is missing, so a markup change that breaks the page shows
 * in the console and in the tests instead of leaving a dead button.
 */
export function initializeAboutPage(doc, win) {
  const blocks = [...doc.querySelectorAll(".about-content details")];
  const button = required(doc.getElementById("toggleAllDetails"), "#toggleAllDetails");
  const contents = required(doc.getElementById("tocList"), "#tocList");
  const headings = [...doc.querySelectorAll(".about-content h2[id]")];
  const links = new Map();
  for (const link of doc.querySelectorAll('.methodology-toc a[href^="#"]')) {
    links.set(link.getAttribute("href").slice(1), link);
  }
  if (blocks.length === 0) throw new Error("about.js: about.html has no detail blocks");
  for (const heading of headings) {
    if (!links.has(heading.id)) throw new Error(`about.js: the contents list has no link to #${heading.id}`);
  }
  const narrow = win.matchMedia(narrowScreenQuery);

  // Open or close every detail block.
  const allOpen = () => blocks.every((block) => block.open);
  const showLabel = () => {
    button.textContent = toggleAllLabel(allOpen());
  };
  button.addEventListener("click", () => {
    const open = !allOpen();
    for (const block of blocks) block.open = open;
    showLabel();
  });
  showLabel();
  button.hidden = false;

  // The contents list: always open beside the text, a closed fold-away block on a narrow screen.
  const fitContents = () => {
    contents.open = !narrow.matches;
  };
  narrow.addEventListener("change", fitContents);
  fitContents();
  contents.addEventListener("click", (event) => {
    if (narrow.matches && event.target?.closest?.("a")) contents.open = false;
  });

  // Mark the contents link of the section being read.
  let scheduled = false;
  const markCurrent = () => {
    scheduled = false;
    const tops = headings.map((heading) => ({ id: heading.id, top: heading.getBoundingClientRect().top }));
    const atPageBottom = win.innerHeight + win.scrollY >= doc.documentElement.scrollHeight - 2;
    const fragmentId = win.location.hash.slice(1);
    const current = currentSectionId(tops, narrow.matches ? readingLine.narrow : readingLine.wide, atPageBottom, fragmentId);
    for (const [id, link] of links) {
      if (id === current) link.setAttribute("aria-current", "location");
      else link.removeAttribute("aria-current");
    }
  };
  const scheduleMark = () => {
    if (scheduled) return;
    scheduled = true;
    win.requestAnimationFrame(markCurrent);
  };
  win.addEventListener("scroll", scheduleMark, { passive: true });
  win.addEventListener("resize", scheduleMark);
  win.addEventListener("hashchange", scheduleMark);
  // Opening or closing a block moves the headings below it and can change whether all are open.
  for (const block of blocks) {
    block.addEventListener("toggle", () => {
      showLabel();
      scheduleMark();
    });
  }
  markCurrent();
}

if (typeof document !== "undefined" && typeof window !== "undefined") {
  initializeAboutPage(document, window);
}
