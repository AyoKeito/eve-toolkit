import type { TestContext } from "node:test";

/*
 * A clean `npm test` run prints nothing to stderr, and scripts/run-tests.mjs fails a passing run
 * that does. A test that makes the code under test log a warning or an error on purpose captures
 * that console call with captureConsole and asserts on it, so the line is checked instead of
 * printed. A test that enables MockTimers does it with enableMockTimers.
 */

type ConsoleMethod = "log" | "warn" | "error";

export interface CapturedConsole {
  /** The arguments of each call, in order. */
  readonly calls: unknown[][];
  /**
   * The calls parsed as the app's structured log lines: each call must have one argument, a JSON
   * object. Throws on any other call, naming it.
   */
  events(): Array<Record<string, unknown>>;
}

/**
 * Replaces console[method] with a recorder until test `t` ends (t.mock restores it). Nothing the
 * code under test logs through that method is printed.
 */
export function captureConsole(t: TestContext, method: ConsoleMethod): CapturedConsole {
  const calls: unknown[][] = [];
  t.mock.method(console, method, (...args: unknown[]) => {
    calls.push(args);
  });
  return {
    calls,
    events() {
      return calls.map((args, index) => {
        const line = args.length === 1 && typeof args[0] === "string" ? args[0] : null;
        const parsed: unknown = line === null ? null : JSON.parse(line);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error(`console.${method} call ${index + 1} is not one JSON object line: ${JSON.stringify(args)}`);
        }
        return parsed as Record<string, unknown>;
      });
    }
  };
}

/** The message of the warning Node 22 prints the first time a process enables MockTimers. */
export const mockTimersExperimentalWarning = "The MockTimers API is an experimental feature and might change at any time";

/**
 * t.mock.timers.enable(options) without Node's ExperimentalWarning for MockTimers. Node emits that
 * warning through process.emitWarning once per process, from the first enable call, and prints it
 * with a "--trace-warnings" hint line. This drops that one warning, by its exact message and type,
 * during the enable call only; any other warning goes through to process.emitWarning.
 */
export function enableMockTimers(t: TestContext, options: Parameters<TestContext["mock"]["timers"]["enable"]>[0]): void {
  const emitWarning = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]): void => {
    const type = typeof rest[0] === "string" ? rest[0] : (rest[0] as { type?: unknown } | undefined)?.type;
    if (warning === mockTimersExperimentalWarning && type === "ExperimentalWarning") return;
    (emitWarning as (warning: string | Error, ...rest: unknown[]) => void).call(process, warning, ...rest);
  }) as typeof process.emitWarning;
  try {
    t.mock.timers.enable(options);
  } finally {
    process.emitWarning = emitWarning;
  }
}
