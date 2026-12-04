import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import cron from "node-cron";
import { ESI_HISTORY_PUBLISH_UTC_MINUTES, latestPublishedHistoryDay } from "../src/fetchers/esi-history.js";
import { newestFinalKillmailDay } from "../src/fetchers/killmails.js";
import {
  catchUpDecision,
  fetcherSchedule,
  maintenanceJobs,
  maintenanceSchedule,
  mostRecentDailySlotMs,
  scheduledFetchers,
  sdeRefreshCatchUp,
  snapshotCatchUp,
  type CatchUpRule,
  type FetcherRunState
} from "../src/jobs/schedule.js";
import { sdeRefreshRunState } from "../src/jobs/scheduler.js";
import type { SdeRefreshStatus } from "../src/lib/sde-refresh-status.js";

/** Every UTC minute of a day (0..1439) a cron expression fires, ignoring day-of-month/week. */
function minutesOfDay(expression: string): Set<number> {
  const fields = cron.parse(expression);
  assert.deepEqual(fields.second, [0], `${expression} must fire on second 0`);
  const minutes = new Set<number>();
  for (const hour of fields.hour) {
    for (const minute of fields.minute) minutes.add(hour * 60 + minute);
  }
  return minutes;
}

const allJobs = [...fetcherSchedule, ...maintenanceSchedule];

function hhmm(minuteOfDay: number): string {
  return `${String(Math.floor(minuteOfDay / 60)).padStart(2, "0")}:${String(minuteOfDay % 60).padStart(2, "0")}`;
}

test("schedule: every fetcher the scheduler owns appears exactly once, each with a catch-up rule", () => {
  assert.deepEqual(
    fetcherSchedule.map((entry) => entry.job).sort(),
    [...scheduledFetchers].sort()
  );
  for (const entry of fetcherSchedule) {
    assert.ok(entry.catchUp.kind === "daily" || entry.catchUp.kind === "own-cadence", entry.job);
    if (entry.catchUp.kind === "daily") {
      // The catch-up's notion of the slot must be the cron's only firing time.
      assert.deepEqual([...minutesOfDay(entry.cron)], [entry.catchUp.slot.hour * 60 + entry.catchUp.slot.minute], entry.job);
    } else {
      // An own-cadence fetcher must fire at least as often as the hourly catch-up would.
      assert.ok(entry.catchUp.everyMinutes <= 60, entry.job);
      assert.equal(minutesOfDay(entry.cron).size, (24 * 60) / entry.catchUp.everyMinutes, entry.job);
    }
  }
  assert.ok(scheduledFetchers.includes("esi-adjusted-prices"), "adjusted prices must be covered by the catch-up");
  assert.deepEqual(maintenanceSchedule.map((entry) => entry.job).sort(), [...maintenanceJobs].sort());
});

test("schedule: a maintenance job's catch-up slot is its cron's only firing time", () => {
  const withCatchUp = maintenanceSchedule.filter((entry) => entry.catchUp);
  assert.deepEqual(withCatchUp.map((entry) => entry.job), ["snapshot", "sde-refresh"]);
  assert.equal(withCatchUp[0]?.catchUp, snapshotCatchUp);
  assert.equal(withCatchUp[1]?.catchUp, sdeRefreshCatchUp);
  for (const entry of withCatchUp) {
    assert.ok(entry.catchUp?.kind === "daily");
    assert.deepEqual([...minutesOfDay(entry.cron)], [entry.catchUp.slot.hour * 60 + entry.catchUp.slot.minute], entry.job);
  }
});

test("schedule: killmail retention runs once a day and there is no VACUUM job", () => {
  const retention = maintenanceSchedule.find((entry) => entry.job === "killmail-retention");
  assert.ok(retention);
  assert.equal(minutesOfDay(retention.cron).size, 1);
  assert.ok(!(maintenanceJobs as readonly string[]).includes("vacuum"));
});

test("schedule: no two jobs start on the same minute, except the compute poll with the hot tier", () => {
  // compute-debounced polls every even minute and the hot tier runs every 15; any pair of 2- and
  // 15-minute cadences meets twice an hour. The poll only recomputes when compute has been dirty
  // for 30 s, and the hot run marks it dirty only when it finishes, so the two do not stack.
  const allowed = new Set(["compute-debounced|esi-prices-hot"]);
  const clashes: string[] = [];
  for (let i = 0; i < allJobs.length; i += 1) {
    for (let j = i + 1; j < allJobs.length; j += 1) {
      const a = allJobs[i]!;
      const b = allJobs[j]!;
      const pair = [a.job, b.job].sort().join("|");
      if (allowed.has(pair)) continue;
      const bMinutes = minutesOfDay(b.cron);
      const shared = [...minutesOfDay(a.cron)].filter((minute) => bMinutes.has(minute));
      if (shared.length > 0) clashes.push(`${pair} at ${shared.map(hhmm).join(",")}`);
    }
  }
  assert.deepEqual(clashes, []);
});

test("schedule: snapshot and hot prices never share a minute", () => {
  const snapshot = maintenanceSchedule.find((entry) => entry.job === "snapshot")!;
  const hot = fetcherSchedule.find((entry) => entry.job === "esi-prices-hot")!;
  const hotMinutes = minutesOfDay(hot.cron);
  assert.deepEqual([...minutesOfDay(snapshot.cron)].filter((minute) => hotMinutes.has(minute)), []);
});

test("schedule: daily fetchers stay out of 10:55-12:00 UTC, the hourly cold tier out of 10:55-11:50", () => {
  // Downtime starts at 11:00. scheduler.log: hot runs failed 11% at 11:00 and 11:15, 4-5% at 11:30
  // and 11:45, 2% at 12:00. A daily job that fails waits for the hourly catch-up, so the daily jobs
  // keep clear of the whole hour; the cold tier runs again an hour later, so it only has to clear
  // the part of the hour where ESI fails most.
  const inside = (expression: string, from: number, to: number) =>
    [...minutesOfDay(expression)].filter((minute) => minute >= from && minute < to).map(hhmm);
  const dailyEsiJobs = [
    ...fetcherSchedule.filter((entry) => entry.catchUp.kind === "daily"),
    ...maintenanceSchedule.filter((entry) => entry.job === "fetcher-catch-up" || entry.job === "sde-refresh")
  ];
  for (const entry of dailyEsiJobs) {
    assert.deepEqual(inside(entry.cron, 10 * 60 + 55, 12 * 60), [], `${entry.job} starts inside downtime`);
  }
  const cold = fetcherSchedule.find((entry) => entry.job === "esi-prices-cold")!;
  assert.deepEqual(inside(cold.cron, 10 * 60 + 55, 11 * 60 + 50), [], "esi-prices-cold starts inside downtime");
  // The catch-up skips only the downtime hour: a missed slot is still retried within the hour.
  const catchUp = maintenanceSchedule.find((entry) => entry.job === "fetcher-catch-up")!;
  assert.equal(minutesOfDay(catchUp.cron).size, 23);
});

test("schedule: history runs after ESI publishes yesterday's history; killmails after yesterday's archive is final", () => {
  const history = fetcherSchedule.find((entry) => entry.job === "esi-history")!;
  assert.equal(history.catchUp.kind, "daily");
  if (history.catchUp.kind !== "daily") return;
  const historySlot = history.catchUp.slot.hour * 60 + history.catchUp.slot.minute;
  assert.ok(historySlot > ESI_HISTORY_PUBLISH_UTC_MINUTES, `history slot ${hhmm(historySlot)} precedes the 11:05 publish`);
  const historySlotMs = Date.UTC(2026, 11, 3, history.catchUp.slot.hour, history.catchUp.slot.minute);
  assert.equal(latestPublishedHistoryDay(new Date(historySlotMs)), "2026-12-02");

  const killmails = fetcherSchedule.find((entry) => entry.job === "killmails")!;
  if (killmails.catchUp.kind !== "daily") assert.fail("killmails must be a daily job");
  const killmailSlotMs = Date.UTC(2026, 11, 3, killmails.catchUp.slot.hour, killmails.catchUp.slot.minute);
  assert.equal(newestFinalKillmailDay(killmailSlotMs), "2026-12-02");
});

const dailyAt = (hour: number, minute: number): CatchUpRule => ({ kind: "daily", slot: { hour, minute } });
const state = (overrides: Partial<FetcherRunState>): FetcherRunState => ({
  lastSuccessMs: null,
  lastErrorMs: null,
  outstandingWork: 0,
  ...overrides
});
const at = (iso: string): number => Date.parse(iso);

test("catch-up decision: most recent daily slot is today's once passed, yesterday's before", () => {
  assert.equal(mostRecentDailySlotMs({ hour: 12, minute: 9 }, at("2026-12-03T12:25:00Z")), at("2026-12-03T12:09:00Z"));
  assert.equal(mostRecentDailySlotMs({ hour: 12, minute: 9 }, at("2026-12-03T12:09:00Z")), at("2026-12-03T12:09:00Z"));
  assert.equal(mostRecentDailySlotMs({ hour: 12, minute: 9 }, at("2026-12-03T10:25:00Z")), at("2026-12-02T12:09:00Z"));
  assert.equal(mostRecentDailySlotMs({ hour: 12, minute: 9 }, at("2027-01-01T00:25:00Z")), at("2026-12-31T12:09:00Z"));
});

test("catch-up decision: a daily fetcher whose slot passed without a success is due within the hour", () => {
  // Adjusted prices succeeded yesterday at 12:14; today's 12:13 slot was dropped (app restarting).
  const decision = catchUpDecision(
    dailyAt(12, 13),
    state({ lastSuccessMs: at("2026-12-02T12:14:05Z") }),
    at("2026-12-03T13:25:00Z")
  );
  assert.deepEqual(decision, { due: true, reason: "missed-slot", slot: "2026-12-03T12:13:00.000Z" });
});

test("catch-up decision: up to date after today's slot ran, and before today's slot comes round", () => {
  assert.deepEqual(
    catchUpDecision(dailyAt(12, 13), state({ lastSuccessMs: at("2026-12-03T12:13:40Z") }), at("2026-12-03T13:25:00Z")),
    { due: false, reason: "up-to-date" }
  );
  // 10:25: yesterday's success covers yesterday's slot; today's has not come yet.
  assert.deepEqual(
    catchUpDecision(dailyAt(12, 13), state({ lastSuccessMs: at("2026-12-02T12:13:40Z") }), at("2026-12-03T10:25:00Z")),
    { due: false, reason: "up-to-date" }
  );
});

test("catch-up decision: last run failed, never succeeded, outstanding work", () => {
  const now = at("2026-12-03T14:25:00Z");
  assert.deepEqual(
    catchUpDecision(
      dailyAt(12, 9),
      state({ lastSuccessMs: at("2026-12-02T12:10:00Z"), lastErrorMs: at("2026-12-03T12:09:30Z") }),
      now
    ),
    { due: true, reason: "last-run-failed" }
  );
  // An error older than the latest success is history, not a failing fetcher.
  assert.deepEqual(
    catchUpDecision(
      dailyAt(12, 9),
      state({ lastSuccessMs: at("2026-12-03T13:25:30Z"), lastErrorMs: at("2026-12-03T12:09:30Z") }),
      now
    ),
    { due: false, reason: "up-to-date" }
  );
  assert.deepEqual(catchUpDecision(dailyAt(12, 9), state({}), now), { due: true, reason: "never-succeeded" });
  assert.deepEqual(
    catchUpDecision(dailyAt(12, 37), state({ lastSuccessMs: at("2026-12-03T12:38:00Z"), outstandingWork: 3 }), now),
    { due: true, reason: "outstanding-work" }
  );
});

test("catch-up decision: own-cadence fetchers are left to their own schedule", () => {
  assert.deepEqual(
    catchUpDecision({ kind: "own-cadence", everyMinutes: 15 }, state({ lastErrorMs: at("2026-12-03T11:00:10Z") }), at("2026-12-03T11:25:00Z")),
    { due: false, reason: "own-cadence" }
  );
});

/** "HH:MM" of a daily fetcher's or maintenance job's single daily slot. */
function dailySlotText(job: string): string {
  const entry = allJobs.find((candidate) => candidate.job === job);
  assert.ok(entry, `no scheduled job ${job}`);
  const minutes = [...minutesOfDay(entry.cron)];
  assert.equal(minutes.length, 1, `${job} is not a once-a-day job`);
  return hhmm(minutes[0]!);
}

test("schedule: the times the web page and the docs show match the timetable", () => {
  // The LP chip said "daily at 11:10 UTC" after esi-lp had moved; every visitor saw the old time.
  const lp = dailySlotText("esi-lp");
  const healthChips = fs.readFileSync("web/lp/health-chips.js", "utf8");
  assert.match(healthChips, new RegExp(`fetcherTitle\\("LP offers", statuses\\.lp, "daily at ${lp} UTC"\\)`));
  assert.match(fs.readFileSync("web/lp/index.html", "utf8"), new RegExp(`title="LP offers update daily at ${lp} UTC\\."`));

  const about = fs.readFileSync("web/lp/about.html", "utf8");
  for (const [label, job] of [
    ["database backup at", "snapshot"],
    ["LP offers at", "esi-lp"],
    ["adjusted reference prices at", "esi-adjusted-prices"],
    ["market history at", "esi-history"]
  ] as const) {
    assert.ok(about.includes(`${label} ${dailySlotText(job)} UTC`), `about.html: ${label} ${dailySlotText(job)} UTC`);
  }
  const coldMinute = [...minutesOfDay(fetcherSchedule.find((entry) => entry.job === "esi-prices-cold")!.cron)][0]! % 60;
  assert.ok(about.includes(`hourly at minute ${coldMinute}`));
  // The hourly catch-up reruns the backup as well as the daily fetchers (snapshotCatchUp).
  assert.match(about, /hourly check reruns any daily fetch[^<]*database backup that failed or was missed/);

  const portainer = fs.readFileSync("docs/PORTAINER.md", "utf8");
  for (const job of ["killmail-retention", "snapshot", "sde-refresh", "esi-lp", "esi-adjusted-prices", "esi-history", "killmails", "esi-contracts"]) {
    assert.match(portainer, new RegExp(`^${job} +daily at ${dailySlotText(job)}$`, "m"), `PORTAINER.md: ${job}`);
  }
  assert.match(portainer, new RegExp(`^esi-prices-cold +hourly at minute ${coldMinute}$`, "m"));
});

/** A kv sde_refresh_status record, as runRecordedSdeRefresh writes it. */
function sdeStatus(overrides: Partial<SdeRefreshStatus>): SdeRefreshStatus {
  return {
    last_attempt_at: "2026-12-03T12:03:00.012Z",
    finished_at: "2026-12-03T12:03:00.412Z",
    outcome: "current",
    last_success_at: "2026-12-03T12:03:00.412Z",
    last_error_at: null,
    last_error: null,
    error_stage: null,
    latest_build: 3772124,
    imported_build: 3772124,
    duration_ms: 400,
    ...overrides
  };
}

test("catch-up decision for the SDE check: no record, failed, missed slot, up to date", () => {
  const decide = (status: SdeRefreshStatus | null, now: string) => catchUpDecision(sdeRefreshCatchUp, sdeRefreshRunState(status), at(now));
  // First start of this version: no attempt recorded, so the first :25 runs a check.
  assert.deepEqual(decide(null, "2026-12-03T15:25:00Z"), { due: true, reason: "never-succeeded" });
  // Today's 12:03 check succeeded (with or without an import): nothing to do until tomorrow's slot.
  assert.deepEqual(decide(sdeStatus({}), "2026-12-03T13:25:00Z"), { due: false, reason: "up-to-date" });
  assert.deepEqual(decide(sdeStatus({ outcome: "imported" }), "2026-12-04T10:25:00Z"), { due: false, reason: "up-to-date" });
  // The app was down at 12:03: yesterday's check is the newest.
  assert.deepEqual(decide(sdeStatus({ last_success_at: "2026-12-02T12:03:00.412Z" }), "2026-12-03T13:25:00Z"), {
    due: true,
    reason: "missed-slot",
    slot: "2026-12-03T12:03:00.000Z"
  });
  // CCP unreachable, or the download broke off: retried every hour.
  const downloadFailed = sdeStatus({
    outcome: "failed",
    last_success_at: "2026-12-02T12:03:00.412Z",
    last_error_at: "2026-12-03T12:03:31.000Z",
    last_error: "Failed to download SDE JSONL archive from https://developers.eveonline.com/static-data/eve-online-static-data-latest-jsonl.zip: fetch failed",
    error_stage: "download",
    latest_build: 3790001
  });
  assert.deepEqual(decide(downloadFailed, "2026-12-03T13:25:00Z"), { due: true, reason: "last-run-failed" });
});

test("catch-up decision for the SDE check: CCP naming an older build waits for the next 12:03 slot", () => {
  const decide = (status: SdeRefreshStatus, now: string) => catchUpDecision(sdeRefreshCatchUp, sdeRefreshRunState(status), at(now));
  const rolledBack = sdeStatus({
    outcome: "failed",
    last_success_at: "2026-12-02T12:03:00.412Z",
    last_error_at: "2026-12-03T12:03:00.700Z",
    last_error:
      "CCP's latest SDE is build 3766037, older than the imported build 3772124; refusing to move to an older SDE",
    error_stage: "check",
    latest_build: 3766037
  });
  // CCP changes what it publishes after downtime: an hourly HEAD would fail the same way and mark
  // every fetcher-catch-up run failed in scheduler.log.
  assert.deepEqual(decide(rolledBack, "2026-12-03T13:25:00Z"), { due: false, reason: "failed-waits-for-slot" });
  assert.deepEqual(decide(rolledBack, "2026-12-04T10:25:00Z"), { due: false, reason: "failed-waits-for-slot" });
  assert.deepEqual(decide(rolledBack, "2026-12-04T12:25:00Z"), { due: true, reason: "missed-slot", slot: "2026-12-04T12:03:00.000Z" });
});

test("catch-up decision for the SDE check: a refused import waits for the next 12:03 slot, and is caught up if that slot is missed", () => {
  const decide = (status: SdeRefreshStatus, now: string) => catchUpDecision(sdeRefreshCatchUp, sdeRefreshRunState(status), at(now));
  const importFailed = sdeStatus({
    outcome: "failed",
    last_success_at: "2026-12-02T12:03:00.412Z",
    last_error_at: "2026-12-03T12:03:04.000Z",
    last_error: "factions.jsonl has no rows; refusing to import an SDE without faction names",
    error_stage: "import",
    latest_build: 3790001
  });
  // The same archive would be refused the same way every hour.
  assert.deepEqual(decide(importFailed, "2026-12-03T13:25:00Z"), { due: false, reason: "failed-waits-for-slot" });
  assert.deepEqual(decide(importFailed, "2026-12-04T10:25:00Z"), { due: false, reason: "failed-waits-for-slot" });
  // 12:25 the next day without a 12:03 attempt (the app was down then): that slot was missed.
  assert.deepEqual(decide(importFailed, "2026-12-04T12:25:00Z"), { due: true, reason: "missed-slot", slot: "2026-12-04T12:03:00.000Z" });
  // A catch-up attempt that was refused at 15:25 also waits for the next slot.
  assert.deepEqual(
    decide({ ...importFailed, last_error_at: "2026-12-03T15:25:03.000Z", last_success_at: null }, "2026-12-03T16:25:00Z"),
    { due: false, reason: "failed-waits-for-slot" }
  );
});
