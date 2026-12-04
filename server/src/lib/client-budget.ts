/**
 * A per-client allowance of HTTP-thread time in a fixed window, kept in memory.
 *
 * The offers and corp routes run the offer calculation on the HTTP thread when a request misses
 * every cache. Its cost depends on the query. On a production copy (2026-12-03) a corporation's
 * list took 2-7 ms, a search 2-115 ms, a 100-row list with a changed filter 45-430 ms and a
 * 1,000-row list 250-460 ms. The market snapshot these computations price from is rebuilt off
 * the request path after each data change; a request that arrives during a rebuild waits for it
 * without holding the thread, and that wait is not charged. The shared API rate limit
 * (cors.ts) counts requests, not their cost, and a budget that counted computations would either
 * stop a person typing searches early or let a client spend a 1 s computation per unit. This one
 * charges each computation the milliseconds it took.
 *
 * A client is admitted while it has spent less than `maxMs` in its window; the computation it is
 * admitted for is charged afterwards, whatever it costs. One client can therefore spend at most
 * `maxMs` plus its last computation per window. Clients are keyed by clientKey (client-address.ts):
 * an IPv6 client by its /64.
 */

export interface ClientBudgetOptions {
  /** Names the budget in the 429 body. */
  name: string;
  /** Milliseconds of HTTP-thread work one client may spend per window. */
  maxMs: number;
  windowMs: number;
  /** Wall clock for the windows; tests pin it. */
  now?: () => number;
  /** Monotonic clock (ms) that times the work; tests pin it. */
  timer?: () => number;
}

export type ClientBudgetDecision = { allowed: true } | { allowed: false; retryAfterS: number };

interface ClientWindow {
  startedAt: number;
  usedMs: number;
}

export class ClientBudget {
  readonly name: string;
  readonly maxMs: number;
  readonly windowMs: number;
  private readonly now: () => number;
  private readonly timer: () => number;
  private readonly windows = new Map<string, ClientWindow>();
  private lastSweep = 0;

  constructor(options: ClientBudgetOptions) {
    for (const field of ["maxMs", "windowMs"] as const) {
      const value = options[field];
      if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`client budget ${options.name}: ${field} must be a positive integer, got ${value}`);
      }
    }
    this.name = options.name;
    this.maxMs = options.maxMs;
    this.windowMs = options.windowMs;
    this.now = options.now ?? Date.now;
    this.timer = options.timer ?? (() => performance.now());
  }

  /** Whether `client` may start another computation, or how long until its window resets. */
  admit(client: string): ClientBudgetDecision {
    const now = this.now();
    const window = this.current(client, now);
    if (window.usedMs < this.maxMs) return { allowed: true };
    return { allowed: false, retryAfterS: Math.max(1, Math.ceil((window.startedAt + this.windowMs - now) / 1000)) };
  }

  /** Run `work` and charge its duration to `client`, also when it throws. */
  spend<T>(client: string, work: () => T): T {
    const started = this.timer();
    try {
      return work();
    } finally {
      const elapsedMs = Math.max(0, this.timer() - started);
      this.current(client, this.now()).usedMs += elapsedMs;
    }
  }

  /** Milliseconds `client` has spent in its current window (0 when it has none). */
  usedMs(client: string): number {
    const window = this.windows.get(client);
    return window && this.now() - window.startedAt < this.windowMs ? window.usedMs : 0;
  }

  private current(client: string, now: number): ClientWindow {
    this.sweep(now);
    let window = this.windows.get(client);
    if (!window || now - window.startedAt >= this.windowMs) {
      window = { startedAt: now, usedMs: 0 };
      this.windows.set(client, window);
    }
    return window;
  }

  /** Drop finished windows once per window length, so memory holds only recent clients. */
  private sweep(now: number): void {
    if (now - this.lastSweep < this.windowMs) return;
    this.lastSweep = now;
    for (const [client, window] of this.windows) {
      if (now - window.startedAt >= this.windowMs) this.windows.delete(client);
    }
  }
}

/**
 * HTTP-thread milliseconds of uncached leaderboard computation one client may spend per minute.
 * A person changing filters by hand gets at least 23 computations a minute (430 ms each, the
 * slowest 100-row list measured), and searches or corporation lists (2-115 ms) run by the
 * hundred, so the 180-request API limit stops them first. Worst case for one client: 10 s plus
 * its last computation. The slowest computation measured on a production copy (2026-12-03), a
 * 1,000-row list with bpc=all&facility=null-t2&iskBudget=1e12&runs=1000&acc=2, took up to 1.2 s
 * with the market snapshot built, so about 11.2 s of each minute, 19% of the HTTP thread; when it
 * also built the snapshot it took up to 2.3 s. An 8 KB search of 1,600 words with acc=3 took
 * 0.25-0.41 s. The count of 30 computations a minute this replaced allowed about 30 s with the
 * slowest ones.
 */
export const liveComputeMsPerMinute = 10_000;

/** One budget for every offers route: pass the same instance to the / and /lp registrations. */
export function createLiveComputeBudget(): ClientBudget {
  return new ClientBudget({ name: "live-compute", maxMs: liveComputeMsPerMinute, windowMs: 60_000 });
}
