import assert from "node:assert/strict";
import { constants } from "node:perf_hooks";
import test from "node:test";
import { gcKindName, gcOverlap, StallDetector, startEventLoopMonitor, type GcPause } from "../src/lib/event-loop-monitor.js";

test("GC pause time is counted only where it overlaps the interval, per kind", () => {
  const pauses: GcPause[] = [
    { startMs: 90, durationMs: 20, kind: "minor" }, // 10 ms inside
    { startMs: 150, durationMs: 123.4, kind: "major" }, // whole
    { startMs: 380, durationMs: 40, kind: "minor" }, // 20 ms inside
    { startMs: 400, durationMs: 5, kind: "minor" }, // starts at the end: none
    { startMs: 10, durationMs: 80, kind: "incremental" } // ends at the start: none
  ];
  assert.deepEqual(gcOverlap(pauses, 100, 400), { gc_ms: 153, gc_count: 3, gc_kinds: { minor: 30, major: 123 } });
  assert.deepEqual(gcOverlap([], 100, 400), { gc_ms: 0, gc_count: 0, gc_kinds: {} });
});

test("GC kinds are named from the perf_hooks constants", () => {
  assert.equal(gcKindName(constants.NODE_PERFORMANCE_GC_MAJOR), "major");
  assert.equal(gcKindName(constants.NODE_PERFORMANCE_GC_MINOR), "minor");
  assert.equal(gcKindName(constants.NODE_PERFORMANCE_GC_INCREMENTAL), "incremental");
  assert.equal(gcKindName(constants.NODE_PERFORMANCE_GC_WEAKCB), "weakcb");
  assert.equal(gcKindName(undefined), "unknown");
});

test("a stall's line is written at the next tick, with the GC pauses that arrived after the tick that measured it", () => {
  const lines: string[] = [];
  const detector = new StallDetector({ intervalMs: 250, thresholdMs: 250, log: (line) => lines.push(line), startMs: 1000 });
  // Inside an interval without a stall: never reported.
  detector.addGcPause({ startMs: 1100, durationMs: 20, kind: "minor" });
  detector.tick(1250, "2026-12-04T12:00:00.250Z");
  // The next tick lands 400 ms late: the interval 1250..1900 stalled.
  detector.addGcPause({ startMs: 1240, durationMs: 30, kind: "minor" });
  detector.tick(1900, "2026-12-04T12:00:00.900Z");
  assert.deepEqual(lines, [], "held until the pauses inside the stall have arrived");
  // Node delivers the entries of pauses inside the stall after the tick that measured it.
  detector.addGcPause({ startMs: 1500, durationMs: 123.4, kind: "major" });
  detector.addGcPause({ startMs: 1880, durationMs: 40, kind: "minor" });
  detector.tick(2150, "2026-12-04T12:00:01.150Z");
  assert.deepEqual(
    lines.map((line) => JSON.parse(line) as unknown),
    [
      {
        component: "event-loop-stall",
        stall_ms: 400,
        at: "2026-12-04T12:00:00.900Z",
        gc_ms: 163,
        gc_count: 3,
        gc_kinds: { minor: 40, major: 123 }
      }
    ]
  );

  // A stall with no GC inside it says so; the pauses of the earlier stall are no longer counted.
  detector.tick(2700, "2026-12-04T12:00:01.700Z");
  detector.flush();
  assert.deepEqual(JSON.parse(lines[1]!), {
    component: "event-loop-stall",
    stall_ms: 300,
    at: "2026-12-04T12:00:01.700Z",
    gc_ms: 0,
    gc_count: 0,
    gc_kinds: {}
  });
  assert.equal(lines.length, 2);
});

test("stopping the monitor disconnects its GC observer", () => {
  let disconnects = 0;
  let subscribed = false;
  const stop = startEventLoopMonitor({
    log: () => undefined,
    observeGc: () => {
      subscribed = true;
      return () => {
        disconnects += 1;
      };
    }
  });
  assert.equal(subscribed, true);
  assert.equal(disconnects, 0);
  stop();
  assert.equal(disconnects, 1);
});
