/** Below this width the side menu becomes the "Jump to" bar that sticks to the top. */
export const railFoldQuery: "(max-width: 900px)";

/** Below this width a fit's module list starts folded. */
export const phoneQuery: "(max-width: 700px)";

/** How far below the top of the viewport a section counts as reached, per layout. */
export const readingLine: { wide: number; tablet: number; phone: number };

export interface ParsedEft {
  shipName: string;
  fitName: string;
  modules: string[];
  cargo: string[];
}

/** One EFT clipboard block split into its header names, module lines and cargo lines. */
export function parseEft(eft: string | null | undefined): ParsedEft;

export function isCargoLine(line: string): boolean;

export function isEmptySlotLine(line: string): boolean;

export interface MergedLine {
  name: string;
  count: number;
}

/** Merges each run of identical neighbouring lines into one entry with a count. */
export function mergeRepeats(lines: readonly string[]): MergedLine[];

export interface CargoItem {
  name: string;
  quantity: number;
}

/** "Nova Rage Rocket x6486" gives the name and the quantity. Throws on any other line. */
export function parseCargoLine(line: string): CargoItem;

export interface FitRow extends MergedLine {
  empty: boolean;
}

export interface FitView {
  shipName: string;
  fitName: string;
  /** Fitted modules, not rows, without empty slots. */
  moduleCount: number;
  rows: FitRow[];
  cargo: CargoItem[];
}

/** What a fit panel shows for one EFT block. */
export function fitView(eft: string | null | undefined): FitView;

/** The standard variant first, then the original order. */
export function sortVariants<T extends { tier?: string | null }>(variants: readonly T[] | null | undefined): T[];

/** The known ship names an enemy line mentions, in the order they appear. */
export function findEnemyShips(text: string | null | undefined, shipNames: Iterable<string>): string[];

/** An enemy line split into the main opponent and the rest; no text is dropped. */
export function splitEnemy(text: string | null | undefined): { main: string; rest: string };

export function missionNameLookup(
  categories: readonly { missions?: readonly { id: string; name: string }[] }[] | null | undefined
): Map<string, string>;

/** The difficulty values the page has a colour and a meter for. */
export const knownDifficulties: string[];

/** 1 to 3 for entry, medium and highest; 0 for no difficulty or an unknown one. */
export function difficultyLevel(difficulty: string | null | undefined): number;

/** "Entry difficulty" for "entry"; "" for no difficulty. */
export function difficultyLabel(difficulty: string | null | undefined): string;

/** Ordered [label, value] pairs for a category's fact strip, skipping unset facts. */
export function factsEntries(facts: Record<string, string | null | undefined> | null | undefined): [string, string][];

export interface KeyFact {
  key: "position" | "ammo" | "cost" | "payback";
  label: string;
  value: string;
}

/** The short facts of one variant or unified build, in display order. */
export function keyFacts(subject: {
  quick?: { orbit?: string | null; ammo?: readonly string[] | null } | null;
  cost?: string | null;
  missions_to_profit?: number | null;
}): KeyFact[];

/** How many mission guides (cards) and fits (variants plus unified builds) the guide holds. */
export function guideCounts(data: {
  categories?: readonly { missions?: readonly { variants?: readonly { eft?: string | null }[] }[] }[];
  unified_builds?: readonly { eft?: string | null }[];
}): { guides: number; fits: number };

/** The id of the last section, in page order, whose top is at or above `line`; null if none is. */
export function sectionAt(sections: readonly { id: string; top: number }[], line: number): string | null;

/** Which tab a key press moves to in a row of `count` tabs; null for a key that moves nowhere. */
export function nextTabIndex(current: number, count: number, key: string): number | null;
