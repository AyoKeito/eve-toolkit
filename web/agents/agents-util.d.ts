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

/** The filter buttons' values: "all", or the value of the pressed button. */
export interface AgentFilters {
  type: string;
  sec: string;
  level: string;
  division: string;
  locator: string;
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

export function agentsRequestUrl(corpId: string | number | null | undefined): string;
export function agentBucket(agent: Pick<Agent, "agent_type_id">): AgentBucket;
export function roundedSec(sec: number | null | undefined): number | null;
export function secLabel(sec: number | null | undefined): string;
export function secColor(sec: number | null | undefined): string;
export function filterAgents(agents: Agent[], filters: AgentFilters): Agent[];
export function systemExtras(agents: Agent[]): Map<number, { story: boolean; epic: boolean }>;
export function compareNames(a: string, b: string): number;
export function rankGroups(agents: Agent[], groupBy: GroupBy): HubGroup[];
export function withMinimum(groups: HubGroup[], minimum: number): HubGroup[];
export function matchingName(groups: HubGroup[], query: string | null | undefined): HubGroup[];
export function barLevels(counts: number[], limit?: number): number[];
export function nextShown(shown: number, total: number, page?: number): number;
export function keptSelection(shownGroups: Pick<HubGroup, "key">[], selectedKey: GroupKey | null, stacked: boolean): GroupKey | null;
export function sortedForDetail(agents: Agent[]): Agent[];
export function resolveCorpOption<T extends { name?: string | null; corp_name?: string | null }>(options: T[] | null | undefined, value: string | null | undefined): T | null;
