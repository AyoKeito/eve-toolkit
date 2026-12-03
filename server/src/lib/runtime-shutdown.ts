/**
 * How the HTTP/scheduler runtime (index.ts) stops: on SIGINT or SIGTERM, on a fatal process
 * error, and when another runtime has taken over its app lock. Kept out of index.ts, which starts
 * the server when it is imported, so tests can call it with their own close and exit.
 */

export type ShutdownReason = NodeJS.Signals | "unhandledRejection" | "uncaughtException" | "appLockLost";

export interface RuntimeShutdownDeps {
  /** Stop the scheduler, close the HTTP server and the database, and release the app lock. */
  close(reason: ShutdownReason): Promise<void>;
  exit(code: number): void;
  /** Log a close that failed (index.ts passes the error to app.log.error as { err }). */
  logCloseFailure(error: unknown, reason: ShutdownReason): void;
}

/** Close the runtime, then exit with `exitCode`. A close that fails is logged and exits with code 1. */
export function exitAfterClose(deps: RuntimeShutdownDeps, reason: ShutdownReason, exitCode: number): Promise<void> {
  return deps.close(reason).then(
    () => deps.exit(exitCode),
    (error: unknown) => {
      deps.logCloseFailure(error, reason);
      deps.exit(1);
    }
  );
}

/**
 * The app lock's onLost handler once the runtime is up. Another runtime owns data/app.lock
 * (app-lock.ts has logged lock_lost), so this one closes instead of running a second scheduler on
 * the same database, and exits with code 1.
 */
export function exitOnAppLockLost(deps: RuntimeShutdownDeps): () => void {
  return () => {
    void exitAfterClose(deps, "appLockLost", 1);
  };
}
