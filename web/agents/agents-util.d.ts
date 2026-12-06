// Types for agents-util.js, so server/test/agents-page.test.ts imports it with type checking.

/** One row of GET /api/agents (server/src/api/agents.ts). */
export interface Agent {
  agent_id: number;
  agent_name: string;
  level: number;
  is_locator: number;
  in_space: number;
  station_id: number | null;
  station_name: string | null;
  system_id: number;
  system_name: string | null;
  security_status: number | null;
  risk_tier: string | null;
  region_id: number | null;
  region_name: string | null;
  constellation_id: number | null;
  constellation_name: string | null;
  division_id: number | null;
  division_name: string | null;
  agent_type_id: number;
  agent_type_name: string | null;
  corp_id: number;
  corp_name: string | null;
  arc_id: number | null;
  arc_name: string | null;
}

export type AgentBucket = "basic" | "story" | "epic";
export type GroupBy = "system" | "station" | "constellation" | "region";
export type GroupKey = number | string;

/** What the hub list is ranked by: the agents of one level, or all of them. */
export type SortKey = "5" | "4" | "3" | "2" | "1" | "all";

/** The filter buttons' values: "all", or the value of the pressed button. */
export interface AgentFilters {
  type: string;
  sec: string;
  level: string;
  division: string;
  locator: string;
}

/** The view the page address describes (parsePageQuery, pageQuery). */
export interface PageView extends AgentFilters {
  /** A corporation id in digits, or "" for every corporation. */
  corp: string;
  group: GroupBy;
  /** The fewest agents a hub must have, "1" to "5". */
  min: string;
  sort: SortKey;
  /** The key of the open hub, or null. */
  hub: GroupKey | null;
}

export interface HubGroup {
  key: GroupKey;
  label: string;
  /** The label in lower case, for the name filter. */
  search: string;
  region: string;
  /** Station hubs only: the system the station is in. */
  system?: string;
  /** System and station hubs only. */
  constellation?: string;
  security?: number | null;
  riskTier?: string | null;
  agents: Agent[];
  systemIds: Set<number>;
  /** counts[level] is the number of agents of that level; index 0 is unused. */
  counts: number[];
  maxLevel: number;
}

export interface CorpOption {
  corp_id: number | string;
  name: string;
}

export const AGENT_TYPE_IDS: string;
export const stackedQuery: string;
export const RANK_PAGE: number;
export const SORT_KEYS: SortKey[];
export const DEFAULT_SORT: SortKey;

export function agentsRequestUrl(corpId: string | number | null | undefined): string;
export function agentBucket(agent: Pick<Agent, "agent_type_id">): AgentBucket;
export function roundedSec(sec: number | null | undefined): number | null;
export function secLabel(sec: number | null | undefined): string;
export function secColor(sec: number | null | undefined): string;
export function filterAgents(agents: Agent[], filters: AgentFilters): Agent[];
export function systemExtras(agents: Agent[]): Map<number, { story: boolean; epic: boolean }>;
export function compareNames(a: string, b: string): number;
export function rankGroups(agents: Agent[], groupBy: GroupBy, sortBy?: SortKey): HubGroup[];
export function withMinimum(groups: HubGroup[], minimum: number): HubGroup[];
export function matchingName(groups: HubGroup[], query: string | null | undefined): HubGroup[];
export function largestCell(groups: Pick<HubGroup, "counts">[]): number;
export function heatStep(count: number, largest: number): number;
export function levelSummary(counts: number[]): string;
export function formatCount(count: number): string;
export function countOf(count: number, one: string, many: string): string;
export function nextShown(shown: number, total: number, page?: number): number;
export function shownThrough(index: number, total: number, page?: number): number;
export function emptyReason(counts: { matchingAgents: number; hubs: number; hubsWithMinimum: number }): "filters" | "minimum" | "name";
export function stationParts(stationName: string | null | undefined, systemName?: string): { orbit: string; facility: string };
export function dotlanUrl(group: Pick<HubGroup, "agents">, groupBy: GroupBy): string | null;
export function defaultView(): PageView;
export function parsePageQuery(search: string): PageView;
export function pageQuery(view: PageView): string;
export function activeFilterNames(filters: AgentFilters & { min: string }): string[];
export function keptSelection(shownGroups: Pick<HubGroup, "key">[], selectedKey: GroupKey | null, stacked: boolean): GroupKey | null;
export function sortedForDetail(agents: Agent[]): Agent[];
export function resolveCorpOption<T extends { name?: string | null; corp_name?: string | null }>(options: T[] | null | undefined, value: string | null | undefined): T | null;
