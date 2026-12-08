// Derived from CCP SDE agent tables: level=5, agentTypeID=2 (BasicAgent).
export const level5BasicAgentCorpIds = [
  1000035,
  1000037,
  1000038,
  1000040,
  1000043,
  1000049,
  1000051,
  1000054,
  1000080,
  1000082,
  1000084,
  1000120,
  1000121,
  1000122,
  1000123,
  1000156
] as const;

// Derived from CCP SDE agent tables:
// divisionID=24 (Security), level IN (4,5), agentTypeID=2 (BasicAgent).
export const level4Or5SecurityBasicAgentCorpIds = [
  1000002,
  1000005,
  1000007,
  1000010,
  1000013,
  1000014,
  1000015,
  1000016,
  1000017,
  1000019,
  1000020,
  1000021,
  1000023,
  1000025,
  1000026,
  1000027,
  1000028,
  1000029,
  1000030,
  1000031,
  1000032,
  1000033,
  1000034,
  1000035,
  1000036,
  1000037,
  1000038,
  1000039,
  1000040,
  1000041,
  1000042,
  1000043,
  1000046,
  1000047,
  1000048,
  1000049,
  1000050,
  1000051,
  1000052,
  1000054,
  1000055,
  1000056,
  1000057,
  1000059,
  1000061,
  1000063,
  1000064,
  1000065,
  1000066,
  1000067,
  1000069,
  1000071,
  1000072,
  1000074,
  1000075,
  1000079,
  1000080,
  1000081,
  1000082,
  1000084,
  1000086,
  1000087,
  1000088,
  1000089,
  1000091,
  1000092,
  1000093,
  1000094,
  1000095,
  1000097,
  1000098,
  1000100,
  1000101,
  1000102,
  1000103,
  1000104,
  1000105,
  1000107,
  1000108,
  1000110,
  1000111,
  1000112,
  1000114,
  1000117,
  1000118,
  1000119,
  1000120,
  1000121,
  1000122,
  1000123,
  1000124,
  1000125,
  1000126,
  1000127,
  1000128,
  1000130,
  1000132,
  1000133,
  1000134,
  1000135,
  1000136,
  1000137,
  1000138,
  1000139,
  1000140,
  1000142,
  1000143,
  1000144,
  1000146,
  1000147,
  1000148,
  1000149,
  1000150,
  1000151,
  1000152,
  1000154,
  1000156,
  1000157,
  1000158,
  1000159,
  1000160,
  1000161,
  1000162,
  1000163,
  1000164
] as const;

const level5BasicAgentCorpSet = new Set<number>(level5BasicAgentCorpIds);
const level4Or5SecurityBasicAgentCorpSet = new Set<number>(level4Or5SecurityBasicAgentCorpIds);

// Derived from CCP SDE agtAgents where agentTypeID IN
// (2 BasicAgent, 5 CONCORDAgent, 9 FactionalWarfareAgent).
export const factionWarfareAgentCorpIds = [1000179, 1000180, 1000181, 1000182] as const;

const factionWarfareAgentCorpSet = new Set<number>(factionWarfareAgentCorpIds);

// The pirate militias of the insurgencies: Malakim Zealots (Angel Cartel) and Commando Guri
// (Guristas Pirates). Neither has an agent in the SDE, so the agent tables cannot derive them:
// their LP comes from insurgency sites and the victory payout
// (https://wiki.eveuniversity.org/Insurgency, read 2026-12-08).
export const pirateInsurgencyCorpIds = [1000436, 1000437] as const;

const pirateInsurgencyCorpSet = new Set<number>(pirateInsurgencyCorpIds);

export function hasLevel5BasicAgent(corpId: number): boolean {
  return level5BasicAgentCorpSet.has(corpId);
}

export function hasLevel4Or5SecurityBasicAgent(corpId: number): boolean {
  return level4Or5SecurityBasicAgentCorpSet.has(corpId);
}

export function hasEarnableLpSource(corpId: number): boolean {
  return (
    (corpId >= 1000002 && corpId <= 1000172) || factionWarfareAgentCorpSet.has(corpId) || pirateInsurgencyCorpSet.has(corpId)
  );
}
