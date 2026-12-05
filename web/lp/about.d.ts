/** Below this width the page is one column and the contents list is a fold-away block. */
export const narrowScreenQuery: "(max-width: 900px)";

/** The label of the button that opens or closes every detail block: what a click does next. */
export function toggleAllLabel(allOpen: boolean): "Close all details" | "Open all details";

/** A section heading and its distance from the top of the viewport, in pixels. */
export interface AboutHeadingPosition {
  id: string;
  top: number;
}

/**
 * The id of the section being read: the last heading at or above `line`, or the first heading while
 * none has reached it. At the bottom of the page, the section the address's #fragment names when
 * its heading is still below the line, and otherwise the last heading. Null without headings.
 */
export function currentSectionId(
  headings: readonly AboutHeadingPosition[],
  line: number,
  atPageBottom: boolean,
  fragmentId: string
): string | null;

type AboutListener = (event: { target?: unknown }) => void;

/** A <details> element, as far as the page script uses it. */
export interface AboutDetails {
  open: boolean;
  addEventListener(type: string, listener: AboutListener): void;
}

export interface AboutButton {
  hidden: boolean;
  textContent: string | null;
  addEventListener(type: string, listener: AboutListener): void;
}

export interface AboutHeading {
  id: string;
  getBoundingClientRect(): { top: number };
}

export interface AboutLink {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
}

/** The parts of Document the page script uses; tests pass a stand-in. */
export interface AboutDocument {
  querySelectorAll(selector: string): Iterable<unknown>;
  getElementById(id: string): unknown;
  documentElement: { scrollHeight: number };
}

/** The parts of Window the page script uses; tests pass a stand-in. */
export interface AboutWindow {
  innerHeight: number;
  scrollY: number;
  location: { hash: string };
  matchMedia(query: string): { matches: boolean; addEventListener(type: "change", listener: () => void): void };
  addEventListener(type: string, listener: () => void, options?: { passive: boolean }): void;
  requestAnimationFrame(callback: () => void): unknown;
}

/**
 * Wires the methodology page: the open/close-all button, the contents list that folds away on a
 * narrow screen, and the mark on the contents link of the section being read. Throws when an
 * element the page needs is missing from about.html.
 */
export function initializeAboutPage(doc: AboutDocument, win: AboutWindow): void;
