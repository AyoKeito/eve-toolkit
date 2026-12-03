import assert from "node:assert/strict";
import test from "node:test";
import { ClientBudget, createLiveComputeBudget, liveComputeMsPerMinute } from "../src/lib/client-budget.js";

/** A budget on pinned clocks: `work(ms)` is a computation that takes `ms` on the timer. */
function pinnedBudget(maxMs: number) {
  const clock = { now: Date.parse("2026-12-03T12:00:00.000Z"), timer: 0 };
  const budget = new ClientBudget({ name: "live-compute", maxMs, windowMs: 60_000, now: () => clock.now, timer: () => clock.timer });
  const work = (ms: number) => () => {
    clock.timer += ms;
    return ms;
  };
  return { budget, clock, work };
}

test("a client is charged what each computation took, is refused once it spent its budget, and gets it back after the window", () => {
  const { budget, clock, work } = pinnedBudget(1_000);
  const client = "203.0.113.10";
  for (const ms of [400, 400]) {
    assert.deepEqual(budget.admit(client), { allowed: true });
    assert.equal(budget.spend(client, work(ms)), ms);
  }
  assert.equal(budget.usedMs(client), 800);
  // 200 ms left: admitted, and the computation is charged in full whatever it costs.
  assert.deepEqual(budget.admit(client), { allowed: true });
  budget.spend(client, work(1_400));
  assert.equal(budget.usedMs(client), 2_200);
  clock.now += 20_500;
  assert.deepEqual(budget.admit(client), { allowed: false, retryAfterS: 40 });
  // Another client is not affected.
  assert.deepEqual(budget.admit("198.51.100.7"), { allowed: true });
  clock.now += 39_500;
  assert.deepEqual(budget.admit(client), { allowed: true });
  assert.equal(budget.usedMs(client), 0);
});

test("cheap computations cost little: 200 searches of 5 ms fit in what 3 full catalogs use", () => {
  const { budget, work } = pinnedBudget(1_000);
  for (let index = 0; index < 199; index += 1) {
    assert.equal(budget.admit("203.0.113.10").allowed, true, `search ${index + 1}`);
    budget.spend("203.0.113.10", work(5));
  }
  assert.equal(budget.usedMs("203.0.113.10"), 995);
  assert.equal(budget.admit("203.0.113.10").allowed, true);
  budget.spend("203.0.113.10", work(5));
  assert.equal(budget.admit("203.0.113.10").allowed, false);
});

test("a computation that throws is still charged", () => {
  const { budget, clock } = pinnedBudget(1_000);
  assert.throws(
    () =>
      budget.spend("203.0.113.10", () => {
        clock.timer += 1_200;
        throw new Error("calc failed");
      }),
    /calc failed/
  );
  assert.equal(budget.admit("203.0.113.10").allowed, false);
});

test("retry-after never reads 0 seconds", () => {
  const { budget, clock, work } = pinnedBudget(1);
  budget.spend("203.0.113.10", work(1));
  clock.now += 59_999;
  assert.deepEqual(budget.admit("203.0.113.10"), { allowed: false, retryAfterS: 1 });
});

test("the budget must be a positive whole number of milliseconds over a positive window", () => {
  assert.throws(() => new ClientBudget({ name: "live-compute", maxMs: 0, windowMs: 60_000 }), /maxMs must be a positive integer/);
  assert.throws(() => new ClientBudget({ name: "live-compute", maxMs: 2.5, windowMs: 60_000 }), /maxMs/);
  assert.throws(() => new ClientBudget({ name: "live-compute", maxMs: 3, windowMs: 0 }), /windowMs/);
});

test("the live-compute budget is 10 s of computation per client per minute, timed on the real clock", () => {
  assert.equal(liveComputeMsPerMinute, 10_000);
  const budget = createLiveComputeBudget();
  assert.equal(budget.maxMs, 10_000);
  assert.equal(budget.windowMs, 60_000);
  budget.spend("203.0.113.10", () => {
    const started = performance.now();
    while (performance.now() - started < 20) {
      // busy for 20 ms, as a computation is
    }
  });
  assert.ok(budget.usedMs("203.0.113.10") >= 20, `charged ${budget.usedMs("203.0.113.10")} ms`);
});
