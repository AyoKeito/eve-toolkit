import { constants, performance, PerformanceObserver } from "node:perf_hooks";

/** One garbage-collection pause of this thread, on the performance.now() timeline. */
export interface GcPause {
  startMs: number;
  durationMs: number;
  /** major, minor, incremental or weakcb (perf_hooks NODE_PERFORMANCE_GC_* kinds). */
  kind: string;
}

/** GC pause time that overlapped one stalled interval. */
export interface GcOverlap {
  gc_ms: number;
  gc_count: number;
  /** Milliseconds of overlapping pause per GC kind. */
  gc_kinds: Record<string, number>;
}

export interface EventLoopMonitorOptions {
  /** Tick cadence; drift beyond this is a stall. Default 250ms. */
  intervalMs?: number;
  /** Log stalls at or above this. Default 250ms (env EVENT_LOOP_STALL_MS overrides). */
  stallThresholdMs?: number;
  log?: (line: string) => void;
  /**
   * Subscribes to this thread's GC pauses and returns the unsubscribe, which the monitor's stop
   * function calls. Default observeGcPauses (a PerformanceObserver of 'gc' entries).
   */
  observeGc?: (onPause: (pause: GcPause) => void) => () => void;
}

const gcKindNames = new Map<number, string>([
  [constants.NODE_PERFORMANCE_GC_MAJOR, "major"],
  [constants.NODE_PERFORMANCE_GC_MINOR, "minor"],
  [constants.NODE_PERFORMANCE_GC_INCREMENTAL, "incremental"],
  [constants.NODE_PERFORMANCE_GC_WEAKCB, "weakcb"]
]);

/** The name of a perf_hooks GC kind; "unknown" for one Node does not document. */
export function gcKindName(kind: number | undefined): string {
  return (kind === undefined ? undefined : gcKindNames.get(kind)) ?? "unknown";
}

/** The pause time of `pauses` inside [fromMs, toMs], in total and per kind. */
export function gcOverlap(pauses: readonly GcPause[], fromMs: number, toMs: number): GcOverlap {
  const overlap: GcOverlap = { gc_ms: 0, gc_count: 0, gc_kinds: {} };
  for (const pause of pauses) {
    const ms = Math.min(pause.startMs + pause.durationMs, toMs) - Math.max(pause.startMs, fromMs);
    if (ms <= 0) continue;
    overlap.gc_ms += ms;
    overlap.gc_count += 1;
    overlap.gc_kinds[pause.kind] = (overlap.gc_kinds[pause.kind] ?? 0) + ms;
  }
  overlap.gc_ms = Math.round(overlap.gc_ms);
  for (const kind of Object.keys(overlap.gc_kinds)) overlap.gc_kinds[kind] = Math.round(overlap.gc_kinds[kind]!);
  return overlap;
}

interface Stall {
  fromMs: number;
  toMs: number;
  stallMs: number;
  at: string;
}

/**
 * The stall check of startEventLoopMonitor without its timer, GC observer and clocks, so tests
 * drive it with their own times and GC pauses.
 *
 * A stall's line is written at the tick after the one that measured it. Node delivers GC entries
 * to observers after the callback that ran during the pause returns, from the event loop: when a
 * stall ended inside a timer callback of the monitor's own duration, the tick that measured it
 * ran 3 ms before the entries of the 119 pauses inside it arrived (Node 22.23). By the next tick
 * they have arrived. `at` is when the stall was measured.
 *
 * GC pauses are kept only until no stall can need them: each tick drops the pauses that ended
 * before the interval it starts, unless a stall waiting for its line still covers them. No line
 * is written per pause.
 */
export class StallDetector {
  private readonly intervalMs: number;
  private readonly thresholdMs: number;
  private readonly log: (line: string) => void;
  private lastMs: number;
  private pauses: GcPause[] = [];
  private pending: Stall[] = [];

  constructor(options: { intervalMs: number; thresholdMs: number; log: (line: string) => void; startMs: number }) {
    this.intervalMs = options.intervalMs;
    this.thresholdMs = options.thresholdMs;
    this.log = options.log;
    this.lastMs = options.startMs;
  }

  addGcPause(pause: GcPause): void {
    this.pauses.push(pause);
  }

  /** One timer tick at `nowMs` (performance.now() timeline); `at` is the wall time for the line. */
  tick(nowMs: number, at: string): void {
    this.flush();
    const stallMs = nowMs - this.lastMs - this.intervalMs;
    if (stallMs >= this.thresholdMs) this.pending.push({ fromMs: this.lastMs, toMs: nowMs, stallMs, at });
    this.lastMs = nowMs;
    const keepFromMs = Math.min(nowMs, ...this.pending.map((stall) => stall.fromMs));
    this.pauses = this.pauses.filter((pause) => pause.startMs + pause.durationMs > keepFromMs);
  }

  /** Write the line of every stall measured so far, with the GC pauses that have arrived. */
  flush(): void {
    for (const stall of this.pending) {
      this.log(
        JSON.stringify({
          component: "event-loop-stall",
          stall_ms: Math.round(stall.stallMs),
          at: stall.at,
          ...gcOverlap(this.pauses, stall.fromMs, stall.toMs)
        })
      );
    }
    this.pending = [];
  }
}

/** This thread's GC pauses, from a PerformanceObserver of 'gc' entries; returns its disconnect. */
export function observeGcPauses(onPause: (pause: GcPause) => void): () => void {
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      // A gc entry's detail is { kind, flags } (Node 16 and later).
      const detail = (entry as { detail?: { kind?: number } | null }).detail;
      onPause({ startMs: entry.startTime, durationMs: entry.duration, kind: gcKindName(detail?.kind) });
    }
  });
  observer.observe({ entryTypes: ["gc"] });
  return () => observer.disconnect();
}

/**
 * Logs event-loop stalls. better-sqlite3 is synchronous and the HTTP thread serves
 * every request, so any long synchronous op on it (a big write transaction, a write
 * waiting for another connection's write lock, a 1,000-row live list, a large JSON
 * build/compress) freezes request serving for its whole duration. The leaderboard
 * recompute, the backup and the trending fits run on worker threads. A periodic timer
 * measures its own scheduling drift: if a tick lands far later than scheduled, the loop
 * was blocked in between. One JSON line per stall, correlatable by timestamp with
 * recompute/snapshot/fetcher logs, with the GC pause time of this thread inside the stalled
 * interval (gc_ms, gc_count and gc_kinds, such as {"major":123}). A stall whose gc_ms is close
 * to its stall_ms was a GC pause: a 123 ms major GC was seen on this thread at the end of a
 * recompute, after the market snapshot (87 MB on a production copy) was replaced and the response
 * caches were emptied. Returns the stop function, which writes any stall still waiting for its
 * line, stops the timer and disconnects the GC observer.
 */
export function startEventLoopMonitor(options: EventLoopMonitorOptions = {}): () => void {
  const intervalMs = options.intervalMs ?? 250;
  const envThreshold = Number.parseInt(process.env.EVENT_LOOP_STALL_MS ?? "", 10);
  const threshold = options.stallThresholdMs ?? (Number.isInteger(envThreshold) && envThreshold > 0 ? envThreshold : 250);
  const log = options.log ?? ((line: string) => console.warn(line));

  const detector = new StallDetector({ intervalMs, thresholdMs: threshold, log, startMs: performance.now() });
  const stopObserving = (options.observeGc ?? observeGcPauses)((pause) => detector.addGcPause(pause));
  const timer = setInterval(() => detector.tick(performance.now(), new Date().toISOString()), intervalMs);
  // Never keep the process alive for the monitor alone.
  timer.unref();
  return () => {
    clearInterval(timer);
    stopObserving();
    detector.flush();
  };
}
