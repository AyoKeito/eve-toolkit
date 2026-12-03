import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { fetch as undiciFetch } from "undici";
import { extract as tarExtract } from "tar-stream";
import bz2 from "unbzip2-stream";
import type { Db } from "../db.js";
import { nowIso } from "../db.js";
import {
  buildUserAgent,
  killmailsWindowDays,
  retiredKillmailsBackfillDaysSet,
  killmailsEnabled,
  killmailsWarzoneRegions,
  loadConfig
} from "../config.js";
import { runFetcher } from "../lib/fetcher.js";
import { errorMessage } from "../lib/parse.js";
import { sqlPlaceholders } from "../lib/sql.js";

/**
 * Daily lowsec faction-warfare killmail ingestion (docs plan: trending fits).
 *
 * Source: the EVE-Ref daily archive (https://data.everef.net/killmails/), one
 * tar.bz2 per UTC day where each entry is a verbatim copy of the ESI
 * /killmails/{id}/{hash}/ body — so the victim's fit is already included and we
 * never call ESI per kill. We stream-decompress the whole-day global archive and
 * keep only killmails in lowsec systems within the FW warzone regions, then derive
 * a normalized fit fingerprint (hull + fitted modules, ammo/charges excluded) used
 * to rank "trending fits".
 */

const everefBaseUrl = "https://data.everef.net/killmails";

interface EsiKillmailItem {
  item_type_id?: number;
  flag?: number;
  quantity_destroyed?: number;
  quantity_dropped?: number;
  // Nested items live inside containers/ship-bay holds (cargo). Ignored for fits.
  items?: EsiKillmailItem[];
}

interface EsiKillmail {
  killmail_id?: number;
  killmail_time?: string;
  solar_system_id?: number;
  victim?: {
    character_id?: number;
    corporation_id?: number;
    alliance_id?: number;
    faction_id?: number;
    ship_type_id?: number;
    items?: EsiKillmailItem[];
  };
  attackers?: unknown[];
  // EVE-Ref entries are verbatim ESI bodies (no hash); tolerate a wrapper just in case.
  zkb?: { hash?: string };
}

export interface FitFingerprint {
  fitHash: string;
  /** Sorted, ammo-stripped module list — the buildable shopping list. */
  moduleList: Array<{ type_id: number; qty: number }>;
  /** Total fitted module quantity. */
  moduleCount: number;
}

/**
 * Inventory flags for fitted module slots: low 11-18, mid 19-26, high 27-34,
 * rig 92-99, subsystem 125-132. Excludes drone bay (87) and cargo (5) by omission.
 */
export function isFittedModuleFlag(flag: number): boolean {
  return (
    (flag >= 11 && flag <= 34) || // low + mid + high (contiguous)
    (flag >= 92 && flag <= 99) || // rigs
    (flag >= 125 && flag <= 132) // subsystems
  );
}

/**
 * Pure fit fingerprint: hull + fitted modules (qty-summed across slots), sorted by
 * type_id, with charges excluded (isCharge). Two kills of the same hull+modules but
 * different loaded ammo therefore hash identically.
 */
/**
 * Canonical fit fingerprint from a hull + an aggregated (type_id -> summed qty) module map.
 * Shared core of both the flag-based killmail path (computeFitHash) and the category-based
 * contract path (server/src/fetchers/esi-contracts.ts), so a clean pre-fit contract and the
 * killmail of the same hull+modules hash IDENTICALLY — that equality is what lets the /fits/
 * competition check match contract supply to trending losses.
 */
export function hashFit(shipTypeId: number, byType: Map<number, number>): FitFingerprint {
  const moduleList = [...byType.entries()]
    .map(([type_id, qty]) => ({ type_id, qty }))
    .sort((a, b) => a.type_id - b.type_id);
  const moduleCount = moduleList.reduce((sum, m) => sum + m.qty, 0);
  const canonical = `${shipTypeId}|${moduleList.map((m) => `${m.type_id}:${m.qty}`).join(",")}`;
  const fitHash = createHash("sha1").update(canonical).digest("hex");
  return { fitHash, moduleList, moduleCount };
}

export function computeFitHash(
  shipTypeId: number,
  items: EsiKillmailItem[],
  isCharge: (typeId: number) => boolean
): FitFingerprint {
  const byType = new Map<number, number>();
  for (const item of items) {
    const typeId = item.item_type_id;
    const flag = item.flag;
    if (typeof typeId !== "number" || typeof flag !== "number") continue;
    if (!isFittedModuleFlag(flag)) continue;
    if (isCharge(typeId)) continue;
    const qty = (item.quantity_destroyed ?? 0) + (item.quantity_dropped ?? 0);
    byType.set(typeId, (byType.get(typeId) ?? 0) + (qty > 0 ? qty : 1));
  }
  return hashFit(shipTypeId, byType);
}

export interface KillmailsFetchOptions {
  /**
   * Explicit single date (YYYY-MM-DD, UTC) to ingest, whatever its recorded status. Its outcome
   * is recorded in killmail_days like any other attempt. Must be a final day inside the
   * killmailRetentionDays window.
   */
  date?: string;
  /** Size of the tracked window in days, 1..killmailRetentionDays. Defaults to KILLMAILS_WINDOW_DAYS. */
  backfillDays?: number;
  /** Injectable clock for tests. */
  nowMs?: number;
  /** Injectable fetch for tests. */
  fetchImpl?: typeof undiciFetch;
}

export interface KillmailsFetchSummary {
  enabled: boolean;
  /** Size of the tracked window in days (KILLMAILS_WINDOW_DAYS, or the CLI --backfill). */
  window_days: number;
  /** Days this run tried to read, newest first. */
  dates: string[];
  archives_downloaded: number;
  /** Days this run found no archive for (EVE-Ref answered 404). */
  archives_missing: number;
  killmails_scanned: number;
  killmails_kept: number;
  killmails_new: number;
  fits_total: number;
  /** Untracked days in the window that already had killmail rows, recorded as ingested. */
  days_seeded: number;
  /** Days this run gave up on (now status missing). */
  days_given_up: string[];
  /** Days in the window still to ingest after this run (pending or not tried yet). */
  days_outstanding: string[];
  /** Pending days whose download failed and that wait for a later retry (next_attempt_at). */
  days_retry_later: string[];
  /** Days in the window recorded as missing, including any given up this run. */
  days_missing: string[];
}

const hourMs = 60 * 60 * 1000;
const dayMs = 24 * hourMs;

/**
 * EVE-Ref keeps adding late-reported kills to a day's archive after the day ends. The daily
 * job used to read "yesterday" at 12:30 UTC, so a day counts as final, and may be read, from
 * 12:30 UTC the next day.
 */
const archiveFinalAfterDayEndMs = 12.5 * hourMs;

/**
 * A day is given up (status missing) only when both hold: EVE-Ref has answered 404 for it this
 * many times, and it ended at least giveUpAfterDayEndMs ago. Until then a 404 leaves the day
 * pending and every run (the hourly catch-up included) asks again, because EVE-Ref can publish
 * late. Download errors (5xx, dropped connection, corrupt archive) never give a day up: they say
 * nothing about whether the archive exists.
 */
export const giveUpAfterNotFound = 3;
const giveUpAfterDayEndMs = 7 * dayMs;

/**
 * A missing day is asked for again this long after its last 404, so roughly once a day, for as
 * long as it is inside the retention window. If EVE-Ref stalled for over a week and then
 * published the backlog, those days are still picked up; a day it never publishes costs one
 * 404 a day until it leaves the window.
 */
const missingRecheckMs = 20 * hourMs;

/**
 * How long a pending day waits after its `errorAttempts`-th failed download before it is tried
 * again: the next run after the first failure, then 2, 4, 8 and 16 hours, then once a day. A
 * corrupt archive is therefore not downloaded every hour for 90 days.
 */
export function killmailErrorRetryDelayMs(errorAttempts: number): number {
  if (errorAttempts <= 1) return 0;
  return Math.min(2 ** (errorAttempts - 1) * hourMs, dayMs);
}

/**
 * Most days read in one run, newest first. Each archive is a whole-day global download that is
 * decompressed on the event loop, so a fresh database does not try to pull 90 days in one go.
 * The rest stay outstanding; the hourly catch-up runs the fetcher again while any are due.
 */
export const maxKillmailDaysPerRun = 7;

/** Killmails are kept for 90 days; no window, backfill or explicit date reaches further back. */
export const killmailRetentionDays = 90;

function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayStartMs(day: string): number {
  return Date.parse(`${day}T00:00:00Z`);
}

/** Newest UTC day whose archive counts as final at `nowMs`. */
export function newestFinalKillmailDay(nowMs: number): string {
  // Day D is final from (D + 1 day) + 12h30, so D = date(now - 12h30) - 1 day.
  return isoDay(dayStartMs(isoDay(nowMs - archiveFinalAfterDayEndMs)) - dayMs);
}

/** The `windowDays` final UTC days ending with the newest final day, ascending. */
export function killmailWindowDays(nowMs: number, windowDays: number): string[] {
  const newestMs = dayStartMs(newestFinalKillmailDay(nowMs));
  const days: string[] = [];
  for (let i = windowDays - 1; i >= 0; i -= 1) days.push(isoDay(newestMs - i * dayMs));
  return days;
}

/**
 * First UTC day of the killmailRetentionDays window at `nowMs`. The fetcher never reads a day
 * before it and drops killmail_days rows before it; the killmail-retention job deletes the
 * killmails before it. Both use this one function, so they agree on the boundary day.
 */
export function oldestRetainedKillmailDay(nowMs: number): string {
  return killmailWindowDays(nowMs, killmailRetentionDays)[0]!;
}

export type KillmailDayStatus = "ingested" | "pending" | "missing";

/** A killmail_days row, as far as the scheduling decisions need it. */
export interface KillmailDayState {
  status: KillmailDayStatus;
  attempts: number;
  not_found_attempts: number;
  error_attempts: number;
  /** ISO timestamp; null when the day may be read on the next run. */
  next_attempt_at: string | null;
}

interface KillmailDayRow extends KillmailDayState {
  day: string;
}

function readDayRows(db: Db, fromDay: string): Map<string, KillmailDayRow> {
  const rows = db
    .prepare(
      "SELECT day, status, attempts, not_found_attempts, error_attempts, next_attempt_at FROM killmail_days WHERE day >= ?"
    )
    .all(fromDay) as KillmailDayRow[];
  return new Map(rows.map((row) => [row.day, row]));
}

function parseNextAttemptMs(day: string, nextAttemptAt: string): number {
  const ms = Date.parse(nextAttemptAt);
  if (!Number.isFinite(ms)) throw new Error(`killmail_days.next_attempt_at for ${day} is not a timestamp: ${nextAttemptAt}`);
  return ms;
}

/** Whether a day should be read at `nowMs`: untracked, or pending/missing with its retry time reached. */
export function killmailDayDue(day: string, state: KillmailDayState | undefined, nowMs: number): boolean {
  if (!state) return true;
  if (state.status === "ingested") return false;
  return state.next_attempt_at === null || parseNextAttemptMs(day, state.next_attempt_at) <= nowMs;
}

/**
 * Window days that still need a read: neither ingested nor given up. Untracked days count;
 * the next run either finds rows for them (and records them as ingested) or reads them.
 */
export function outstandingKillmailDays(windowDays: string[], statusByDay: Map<string, KillmailDayStatus>): string[] {
  return windowDays.filter((day) => {
    const status = statusByDay.get(day);
    return status !== "ingested" && status !== "missing";
  });
}

/**
 * Days the hourly catch-up should run the fetcher for: outstanding (untracked or pending) and
 * due now. A pending day waiting out a download-error backoff is not due, and a missing day's
 * daily re-check is left to the scheduled daily run. 0 when killmail ingestion is off.
 */
export function countOutstandingKillmailDays(db: Db, nowMs: number): number {
  if (!killmailsEnabled()) return 0;
  const window = killmailWindowDays(nowMs, killmailsWindowDays());
  const rows = readDayRows(db, window[0]!);
  return window.filter((day) => {
    const row = rows.get(day);
    return row?.status !== "missing" && killmailDayDue(day, row, nowMs);
  }).length;
}

/** Whether a day EVE-Ref has answered 404 for `notFoundAttempts` times is now given up. */
export function shouldGiveUpKillmailDay(day: string, notFoundAttempts: number, nowMs: number): boolean {
  return notFoundAttempts >= giveUpAfterNotFound && nowMs >= dayStartMs(day) + dayMs + giveUpAfterDayEndMs;
}

/**
 * The state a day moves to after a read that did not ingest it. `outcome` is "not-found" for an
 * EVE-Ref 404 and "error" for any other failure. Pure: the clock is `nowMs`.
 */
export function killmailDayAfterFailedRead(
  day: string,
  previous: KillmailDayState | undefined,
  outcome: "not-found" | "error",
  nowMs: number
): KillmailDayState {
  const attempts = (previous?.attempts ?? 0) + 1;
  const wasMissing = previous?.status === "missing";
  let notFound = previous?.not_found_attempts ?? 0;
  let errors = previous?.error_attempts ?? 0;
  if (outcome === "not-found") notFound += 1;
  else errors += 1;

  if (wasMissing || (outcome === "not-found" && shouldGiveUpKillmailDay(day, notFound, nowMs))) {
    return {
      status: "missing",
      attempts,
      not_found_attempts: notFound,
      error_attempts: errors,
      next_attempt_at: new Date(nowMs + missingRecheckMs).toISOString()
    };
  }
  const delayMs = outcome === "error" ? killmailErrorRetryDelayMs(errors) : 0;
  return {
    status: "pending",
    attempts,
    not_found_attempts: notFound,
    error_attempts: errors,
    next_attempt_at: delayMs > 0 ? new Date(nowMs + delayMs).toISOString() : null
  };
}

function archiveUrl(date: string): string {
  const year = date.slice(0, 4);
  return `${everefBaseUrl}/${year}/killmails-${date}.tar.bz2`;
}

interface KeptKillmail {
  killmail_id: number;
  killmail_time: string;
  solar_system_id: number;
  region_id: number;
  victim_ship_type_id: number | null;
  victim_character_id: number | null;
  victim_corporation_id: number | null;
  victim_alliance_id: number | null;
  victim_faction_id: number | null;
  attacker_count: number;
  hash: string | null;
  fit: FitFingerprint;
}

/** Stream one day's archive, parsing + filtering entries to warzone-lowsec kills. */
async function streamArchive(
  url: string,
  userAgent: string,
  regionForSystem: Map<number, number>,
  isCharge: (typeId: number) => boolean,
  fetchImpl: typeof undiciFetch,
  onScanned: () => void
): Promise<KeptKillmail[] | null> {
  const res = await fetchImpl(url, { headers: { "User-Agent": userAgent } });
  if (res.status === 404) {
    // No archive for that day (yet). EVE Online always has kills, so this is never "no kills".
    await res.body?.cancel();
    return null;
  }
  if (!res.ok || !res.body) {
    throw new Error(`EVE-Ref ${res.status} ${res.statusText} for ${url}`);
  }

  const kept: KeptKillmail[] = [];
  const extract = tarExtract();

  extract.on("entry", (header, stream, next) => {
    if (!header.name.endsWith(".json")) {
      stream.resume();
      stream.on("end", next);
      return;
    }
    const chunks: Buffer[] = [];
    stream.on("data", (chunk: Buffer) => chunks.push(chunk));
    stream.on("end", () => {
      onScanned();
      try {
        const km = JSON.parse(Buffer.concat(chunks).toString("utf8")) as EsiKillmail;
        const systemId = km.solar_system_id;
        const killmailId = km.killmail_id;
        if (typeof systemId !== "number" || typeof killmailId !== "number" || !km.killmail_time) {
          return next();
        }
        const regionId = regionForSystem.get(systemId);
        if (regionId === undefined) return next(); // not a warzone-lowsec system
        const victim = km.victim ?? {};
        const fit = computeFitHash(victim.ship_type_id ?? 0, victim.items ?? [], isCharge);
        kept.push({
          killmail_id: killmailId,
          killmail_time: km.killmail_time,
          solar_system_id: systemId,
          region_id: regionId,
          victim_ship_type_id: victim.ship_type_id ?? null,
          victim_character_id: victim.character_id ?? null,
          victim_corporation_id: victim.corporation_id ?? null,
          victim_alliance_id: victim.alliance_id ?? null,
          victim_faction_id: victim.faction_id ?? null,
          attacker_count: Array.isArray(km.attackers) ? km.attackers.length : 0,
          hash: km.zkb?.hash ?? null,
          fit
        });
      } catch {
        // Skip a malformed entry rather than abort the whole day.
      }
      next();
    });
    stream.on("error", next);
  });

  await new Promise<void>((resolve, reject) => {
    extract.on("finish", resolve);
    extract.on("error", reject);
    const source = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
    source.on("error", reject);
    source.pipe(bz2()).on("error", reject).pipe(extract);
  });

  return kept;
}

const upsertDaySql = `
  INSERT INTO killmail_days(
    day, status, attempts, not_found_attempts, error_attempts, next_attempt_at,
    killmails_kept, last_attempt_at, last_error, updated_at
  )
  VALUES (@day, @status, @attempts, @not_found_attempts, @error_attempts, @next_attempt_at,
    @killmails_kept, @last_attempt_at, @last_error, @updated_at)
  ON CONFLICT(day) DO UPDATE SET
    status=excluded.status,
    attempts=excluded.attempts,
    not_found_attempts=excluded.not_found_attempts,
    error_attempts=excluded.error_attempts,
    next_attempt_at=excluded.next_attempt_at,
    killmails_kept=excluded.killmails_kept,
    last_attempt_at=excluded.last_attempt_at,
    last_error=excluded.last_error,
    updated_at=excluded.updated_at
`;

interface KillmailDayWrite extends KillmailDayState {
  day: string;
  killmails_kept: number | null;
  last_attempt_at: string | null;
  last_error: string | null;
  updated_at: string;
}

/**
 * Persist one day's kept killmails and mark the day ingested, in one transaction. New
 * killmails bump fit counts; re-runs are no-ops.
 */
function persistDay(db: Db, day: string, previous: KillmailDayState | undefined, kept: KeptKillmail[]): number {
  const ingestedAt = nowIso();
  const insertKm = db.prepare(`
    INSERT INTO killmails(
      killmail_id, killmail_time, solar_system_id, region_id, victim_ship_type_id,
      victim_character_id, victim_corporation_id, victim_alliance_id, victim_faction_id,
      attacker_count, fit_hash, hash, ingested_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(killmail_id) DO NOTHING
  `);
  const insertItem = db.prepare(
    "INSERT OR IGNORE INTO killmail_items(killmail_id, flag, type_id, quantity) VALUES (?, ?, ?, ?)"
  );
  const upsertFit = db.prepare(`
    INSERT INTO fits(fit_hash, ship_type_id, module_list_json, module_count, loss_count, first_seen, last_seen)
    VALUES (?, ?, ?, ?, 1, ?, ?)
    ON CONFLICT(fit_hash) DO UPDATE SET
      loss_count = loss_count + 1,
      first_seen = MIN(first_seen, excluded.first_seen),
      last_seen = MAX(last_seen, excluded.last_seen)
  `);
  const upsertDay = db.prepare(upsertDaySql);

  let newCount = 0;
  const tx = db.transaction(() => {
    for (const km of kept) {
      const inserted = insertKm.run(
        km.killmail_id,
        km.killmail_time,
        km.solar_system_id,
        km.region_id,
        km.victim_ship_type_id,
        km.victim_character_id,
        km.victim_corporation_id,
        km.victim_alliance_id,
        km.victim_faction_id,
        km.attacker_count,
        km.fit.fitHash,
        km.hash,
        ingestedAt
      ).changes;
      if (inserted === 0) continue; // already ingested — keep idempotent
      newCount += 1;
      for (const m of km.fit.moduleList) {
        insertItem.run(km.killmail_id, 0, m.type_id, m.qty);
      }
      upsertFit.run(
        km.fit.fitHash,
        km.victim_ship_type_id ?? 0,
        JSON.stringify(km.fit.moduleList),
        km.fit.moduleCount,
        km.killmail_time,
        km.killmail_time
      );
    }
    const ingested: KillmailDayWrite = {
      day,
      status: "ingested",
      attempts: (previous?.attempts ?? 0) + 1,
      not_found_attempts: previous?.not_found_attempts ?? 0,
      error_attempts: previous?.error_attempts ?? 0,
      next_attempt_at: null,
      killmails_kept: kept.length,
      last_attempt_at: ingestedAt,
      last_error: null,
      updated_at: ingestedAt
    };
    upsertDay.run(ingested);
  });
  tx();
  return newCount;
}

/**
 * Record untracked window days that already hold killmails as ingested, without reading their
 * archive again. Covers the days stored before killmail_days existed. Each archive holds one
 * UTC day by killmail_time, so a day with rows was read in full. Returns how many were recorded.
 */
function seedIngestedDays(db: Db, days: string[]): number {
  const countDay = db.prepare("SELECT COUNT(*) AS n FROM killmails WHERE killmail_time >= ? AND killmail_time < ?");
  const upsertDay = db.prepare(upsertDaySql);
  const now = nowIso();
  let seeded = 0;
  const tx = db.transaction(() => {
    for (const day of days) {
      // killmail_time is ISO-8601 UTC ("2026-05-25T00:01:07Z"), so a plain string range on the
      // day and the next day selects exactly that day.
      const { n } = countDay.get(day, isoDay(dayStartMs(day) + dayMs)) as { n: number };
      if (n === 0) continue;
      const seededDay: KillmailDayWrite = {
        day,
        status: "ingested",
        attempts: 0,
        not_found_attempts: 0,
        error_attempts: 0,
        next_attempt_at: null,
        killmails_kept: n,
        last_attempt_at: null,
        last_error: null,
        updated_at: now
      };
      upsertDay.run(seededDay);
      seeded += 1;
    }
  });
  tx();
  return seeded;
}

function listDays(days: string[]): string {
  const shown = days.slice(0, 20).join(", ");
  return days.length > 20 ? `${shown} and ${days.length - 20} more` : shown;
}

/**
 * Ingest the EVE-Ref killmail archives the window is missing.
 *
 * The window is the KILLMAILS_WINDOW_DAYS (default 90) final UTC days ending with the newest
 * final day (see newestFinalKillmailDay). Every day in it that is due (killmailDayDue) is read,
 * newest first, at most maxKillmailDaysPerRun per run:
 * - untracked days, and pending days whose retry time has come;
 * - missing days once a day (missingRecheckMs), in case EVE-Ref published them late.
 * A 404 leaves a day pending for the next run until EVE-Ref has answered 404 giveUpAfterNotFound
 * times and the day ended a week ago; then it is recorded as missing and reported in every run's
 * warning while it is inside the window. A failed download keeps the day pending with a growing
 * delay (killmailErrorRetryDelayMs) and fails the run, after every other due day has been tried.
 */
export async function fetchKillmails(db: Db, options: KillmailsFetchOptions = {}): Promise<KillmailsFetchSummary> {
  return runFetcher(db, "killmails", { feedsCalc: false }, async (run) => {
    const windowDays = options.backfillDays ?? killmailsWindowDays();
    const summary: KillmailsFetchSummary = {
      enabled: killmailsEnabled(),
      window_days: windowDays,
      dates: [],
      archives_downloaded: 0,
      archives_missing: 0,
      killmails_scanned: 0,
      killmails_kept: 0,
      killmails_new: 0,
      fits_total: 0,
      days_seeded: 0,
      days_given_up: [],
      days_outstanding: [],
      days_retry_later: [],
      days_missing: []
    };

    if (!summary.enabled) {
      summary.fits_total = (db.prepare("SELECT COUNT(*) AS n FROM fits").get() as { n: number }).n;
      return summary;
    }

    const config = loadConfig({ requireEsiIdentity: true });
    const userAgent = buildUserAgent(config);
    const fetchImpl = options.fetchImpl ?? undiciFetch;
    const nowMs = options.nowMs ?? Date.now();
    if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > killmailRetentionDays) {
      throw new Error(`killmail backfill window must be 1..${killmailRetentionDays} days, got ${windowDays}`);
    }
    const retained = killmailWindowDays(nowMs, killmailRetentionDays);
    if (options.date !== undefined && !retained.includes(options.date)) {
      throw new Error(
        `killmail date ${options.date} is outside the ${killmailRetentionDays}-day window ` +
          `${retained[0]}..${retained.at(-1)} of final archive days`
      );
    }
    const window = killmailWindowDays(nowMs, windowDays);

    // Tracking rows for days past retention are never read again. Rows inside retention but
    // outside a shorter window (KILLMAILS_WINDOW_DAYS, or a CLI --backfill) are kept, so a
    // short manual run does not forget which days were ingested or given up.
    db.prepare("DELETE FROM killmail_days WHERE day < ?").run(oldestRetainedKillmailDay(nowMs));
    const tracked = readDayRows(db, retained[0]!);
    summary.days_seeded = seedIngestedDays(db, window.filter((day) => !tracked.has(day)));
    if (summary.days_seeded > 0) run.committed();

    let dayRows = readDayRows(db, retained[0]!);
    const statusOf = (rows: Map<string, KillmailDayRow>) => new Map([...rows].map(([day, row]) => [day, row.status]));
    const due = window.filter((day) => killmailDayDue(day, dayRows.get(day), nowMs)).reverse();
    summary.dates = options.date ? [options.date] : due.slice(0, maxKillmailDaysPerRun);

    // Warzone-lowsec system -> region lookup, built once. Lowsec = true-sec in (0, 0.45).
    const regions = killmailsWarzoneRegions();
    const placeholders = sqlPlaceholders(regions.length);
    const systemRows = db
      .prepare(
        `SELECT system_id, region_id FROM systems
         WHERE region_id IN (${placeholders}) AND security_status > 0 AND security_status < 0.45`
      )
      .all(...regions) as Array<{ system_id: number; region_id: number }>;
    const regionForSystem = new Map<number, number>(systemRows.map((r) => [r.system_id, r.region_id]));

    const chargeTypeIds = new Set<number>(
      (db.prepare("SELECT type_id FROM types WHERE category_id = 8").all() as Array<{ type_id: number }>).map(
        (r) => r.type_id
      )
    );
    const isCharge = (typeId: number): boolean => chargeTypeIds.has(typeId);

    const upsertDay = db.prepare(upsertDaySql);
    const failures: Array<{ day: string; error: unknown }> = [];
    const notPublished: string[] = [];
    for (const day of summary.dates) {
      const previous = dayRows.get(day);
      let outcome: "not-found" | "error";
      let failure: string;
      try {
        const kept = await streamArchive(
          archiveUrl(day),
          userAgent,
          regionForSystem,
          isCharge,
          fetchImpl,
          () => {
            summary.killmails_scanned += 1;
          }
        );
        if (kept !== null) {
          summary.archives_downloaded += 1;
          summary.killmails_kept += kept.length;
          summary.killmails_new += persistDay(db, day, previous, kept);
          run.committed();
          continue;
        }
        summary.archives_missing += 1;
        notPublished.push(day);
        outcome = "not-found";
        failure = "archive not published (EVE-Ref 404)";
      } catch (error) {
        failures.push({ day, error });
        outcome = "error";
        failure = errorMessage(error);
      }
      const next = killmailDayAfterFailedRead(day, previous, outcome, nowMs);
      if (next.status === "missing" && previous?.status !== "missing") summary.days_given_up.push(day);
      const at = nowIso();
      const failed: KillmailDayWrite = {
        day,
        ...next,
        killmails_kept: null,
        last_attempt_at: at,
        last_error: failure.slice(0, 1000),
        updated_at: at
      };
      upsertDay.run(failed);
      run.committed();
    }

    dayRows = readDayRows(db, retained[0]!);
    summary.days_outstanding = outstandingKillmailDays(window, statusOf(dayRows));
    summary.days_retry_later = summary.days_outstanding.filter(
      (day) => dayRows.get(day)?.status === "pending" && !killmailDayDue(day, dayRows.get(day), nowMs)
    );
    summary.days_missing = window.filter((day) => dayRows.get(day)?.status === "missing");

    if (retiredKillmailsBackfillDaysSet()) {
      // Not a run.warn: the run is complete, the leftover variable is only ignored.
      console.warn(
        JSON.stringify({
          component: "fetcher",
          fetcher: "killmails",
          event: "retired_env_ignored",
          message:
            "KILLMAILS_BACKFILL_DAYS is no longer read and can be removed; the tracked window is " +
            `KILLMAILS_WINDOW_DAYS (now ${windowDays} days)`
        })
      );
    }
    const waiting = notPublished.filter((day) => dayRows.get(day)?.status === "pending");
    if (waiting.length > 0) {
      run.warn(`EVE-Ref has no killmail archive yet for ${listDays(waiting)}; will retry`);
    }
    if (summary.days_given_up.length > 0) {
      run.warn(
        `gave up on killmail day(s) ${listDays(summary.days_given_up)} after ${giveUpAfterNotFound} EVE-Ref 404s ` +
          "and a week; recorded as missing in killmail_days and re-checked once a day"
      );
    }
    const missingBefore = summary.days_missing.filter((day) => !summary.days_given_up.includes(day));
    if (missingBefore.length > 0) {
      run.warn(
        `killmail window is missing ${missingBefore.length} day(s) EVE-Ref has not published: ${listDays(missingBefore)} ` +
          "(re-checked once a day)"
      );
    }
    const retryLater = summary.days_retry_later.filter((day) => !summary.dates.includes(day));
    if (retryLater.length > 0) {
      run.warn(`killmail download failed earlier for ${listDays(retryLater)}; waiting before the next retry`);
    }
    const notTried = due.filter((day) => !summary.dates.includes(day) && dayRows.get(day)?.status !== "missing");
    if (notTried.length > 0) {
      run.warn(`${notTried.length} killmail day(s) left for later runs (at most ${maxKillmailDaysPerRun} per run)`);
    }

    summary.fits_total = (db.prepare("SELECT COUNT(*) AS n FROM fits").get() as { n: number }).n;
    console.log(
      JSON.stringify({
        component: "killmails",
        event: "run",
        window_days: summary.window_days,
        dates: summary.dates,
        archives_downloaded: summary.archives_downloaded,
        archives_missing: summary.archives_missing,
        download_failures: failures.length,
        killmails_new: summary.killmails_new,
        days_seeded: summary.days_seeded,
        days_outstanding: summary.days_outstanding.length,
        days_missing: summary.days_missing.length
      })
    );

    if (failures.length > 0) {
      const first = failures[0]!;
      throw new Error(
        `killmail archive download failed for ${listDays(failures.map((f) => f.day))}: ${errorMessage(first.error)}`,
        { cause: first.error }
      );
    }
    return summary;
  });
}
