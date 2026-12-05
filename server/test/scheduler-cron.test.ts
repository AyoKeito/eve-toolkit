import assert from "node:assert/strict";
import test from "node:test";
import type { ScheduledTask as CronTask, TaskOptions } from "node-cron";
import { scheduleCron, type CronScheduleFn } from "../src/jobs/scheduler.js";
import { cronMissedExecutionToleranceMs } from "../src/jobs/schedule.js";
import { enableMockTimers } from "./test-output.js";

function recordingLogger(events: Array<Record<string, unknown>>) {
  return {
    write(entry: Record<string, unknown>) {
      events.push(entry);
    }
  };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
}

test("scheduleCron gives every task its name, UTC and the 10-minute missed-slot tolerance", () => {
  const seen: Array<{ expression: string; options: TaskOptions }> = [];
  const listeners: string[] = [];
  const schedule: CronScheduleFn = (expression, _task, options) => {
    seen.push({ expression, options });
    return {
      on(event: string) {
        listeners.push(event);
      }
    } as unknown as CronTask;
  };

  scheduleCron(recordingLogger([]), "esi-lp", "9 12 * * *", async () => undefined, schedule);

  assert.deepEqual(seen, [
    {
      expression: "9 12 * * *",
      options: { name: "esi-lp", timezone: "Etc/UTC", missedExecutionTolerance: cronMissedExecutionToleranceMs }
    }
  ]);
  // node-cron's own default is 1000 ms: a 1-second stall dropped the slot.
  assert.equal(cronMissedExecutionToleranceMs, 10 * 60 * 1000);
  assert.deepEqual(listeners, ["execution:missed"]);
});

test("scheduleCron runs a slot whose timer fires seconds late and logs it; a slot over 10 minutes late is logged as missed", async (t) => {
  // Real node-cron 4.6 on a mocked clock. The process blocks its event loop for seconds at a time
  // (recompute, snapshot, VACUUM); setTime moves the clock without firing timers, which is what
  // a blocked loop looks like to node-cron, and tick(0) then fires the overdue timer.
  enableMockTimers(t, { apis: ["setTimeout", "Date"], now: Date.parse("2026-12-03T12:08:00.000Z") });
  const events: Array<Record<string, unknown>> = [];
  const runs: number[] = [];
  const task = scheduleCron(recordingLogger(events), "esi-lp", "9 12 * * *", async () => {
    runs.push(Date.now());
  });

  try {
    // The 12:09 timer fires 3.5 s late. Before: node-cron's 1 s default dropped the slot and only
    // console.warned, so LP offers were not fetched that day.
    t.mock.timers.setTime(Date.parse("2026-12-03T12:09:03.500Z"));
    t.mock.timers.tick(0);
    await flush();
    assert.deepEqual(runs, [Date.parse("2026-12-03T12:09:03.500Z")]);
    assert.deepEqual(events, [
      { component: "scheduler", job: "esi-lp", event: "late", slot: "2026-12-03T12:09:00.000Z", late_ms: 3500 }
    ]);

    // A start within a second of its slot is not noise in scheduler.log.
    events.length = 0;
    t.mock.timers.setTime(Date.parse("2026-12-04T12:09:00.400Z"));
    t.mock.timers.tick(0);
    await flush();
    assert.equal(runs.length, 2);
    assert.deepEqual(events, []);

    // The next day the loop is blocked for 11 minutes across the slot: dropped, and logged with
    // the job and how late it was, so the catch-up and the log both account for it.
    t.mock.timers.setTime(Date.parse("2026-12-05T12:20:00.000Z"));
    t.mock.timers.tick(0);
    await flush();
    assert.equal(runs.length, 2, "a slot past the tolerance does not run");
    assert.deepEqual(events, [
      { component: "scheduler", job: "esi-lp", event: "missed", slot: "2026-12-05T12:09:00.000Z", late_ms: 11 * 60 * 1000 }
    ]);
  } finally {
    task.stop();
    task.destroy();
  }
});
