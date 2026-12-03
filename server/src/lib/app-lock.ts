import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir, rootDir } from "../config.js";
import { writeFileAtomic } from "./fs-atomic.js";
import { acquireLockDir, createLockDir, lockOwnerFile, ownerlessLockGraceMs, readLockOwner, releaseLockDir } from "./lock-dir.js";
import { errorMessage } from "./parse.js";
import { processExists, processStartTime } from "./process-check.js";

const defaultStaleMs = 5 * 60 * 1000;
const defaultHeartbeatMs = 30 * 1000;

export interface AppLockOwner {
  acquired_at: string;
  heartbeat_at: string;
  hostname: string;
  pid: number;
  process_start_time?: string;
  app_root: string;
  db_path: string;
  token: string;
}

export interface AppLockLostEvent {
  /** taken-over: owner.json now names another process. missing: owner.json stayed unreadable past the grace. */
  reason: "taken-over" | "missing";
  current_owner: AppLockOwner | null;
}

export interface AppLockOptions {
  appRoot?: string;
  dbPath?: string;
  heartbeatMs?: number;
  lockDir?: string;
  staleMs?: number;
  /**
   * How long a lock directory without a readable owner.json counts as held, and how long the
   * heartbeat tolerates its own owner.json missing before reporting the lock lost. Defaults to
   * ownerlessLockGraceMs; tests shorten it.
   */
  ownerlessGraceMs?: number;
  /**
   * Called once when the heartbeat finds the lock owned by another process or gone. The process
   * is then a second runtime on the same data directory and should stop (index.ts exits).
   */
  onLost?: (event: AppLockLostEvent) => void;
}

export interface AppLockHandle {
  owner: AppLockOwner;
  heartbeat(): void;
  release(): void;
  /** True once the heartbeat has found the lock owned by another process or gone. */
  readonly lost: boolean;
}

export type AppLockTryResult =
  | { acquired: true; lock: AppLockHandle; owner: AppLockOwner }
  | { acquired: false; owner: AppLockOwner | null };

export class AppLockBusyError extends Error {
  constructor(readonly owner: AppLockOwner | null) {
    super(owner ? `App runtime is already running as pid ${owner.pid} on ${owner.hostname}` : "App runtime is already running");
    this.name = "AppLockBusyError";
  }
}

function lockPath(lockDir?: string): string {
  return lockDir ?? path.join(dataDir, "app.lock");
}

function parseOwner(parsed: Record<string, unknown>): AppLockOwner | null {
  if (
    typeof parsed.acquired_at === "string" &&
    typeof parsed.heartbeat_at === "string" &&
    typeof parsed.hostname === "string" &&
    typeof parsed.pid === "number" &&
    typeof parsed.app_root === "string" &&
    typeof parsed.db_path === "string" &&
    typeof parsed.token === "string"
  ) {
    return parsed as unknown as AppLockOwner;
  }
  return null;
}

function readOwner(lockDir: string): AppLockOwner | null {
  return readLockOwner(lockDir, parseOwner);
}

function ownerIsStale(owner: AppLockOwner, staleMs: number): boolean {
  const heartbeatMs = Date.parse(owner.heartbeat_at);
  if (!Number.isFinite(heartbeatMs)) return true;
  if (Date.now() - heartbeatMs > staleMs) return true;
  if (owner.hostname !== os.hostname()) {
    // A remote pid can't be probed, so a cross-host owner is trusted purely on heartbeat
    // freshness, which was already checked above. It is NOT expired on elapsed acquired_at age: a
    // crashed remote process stops updating heartbeat_at and ages out via the staleness check
    // above within staleMs, so the only way a cross-host heartbeat stays fresh is a live owner
    // still writing it every ~30s — and stealing that lock would run a second runtime against the
    // same lp.db. (The previous acquired_at max-age cap displaced live cross-host owners after
    // ~50 min even while they were actively heartbeating.)
    return false;
  }
  if (!processExists(owner.pid)) return true;
  const currentProcessStartTime = processStartTime(owner.pid);
  // If the system can identify the current process start time but the lock owner
  // recorded none, the owner record predates start-time tracking — treat as stale
  // to close the recycled-PID gap (mirrors the same guard in refresh-lock.ts).
  if (currentProcessStartTime && !owner.process_start_time) return true;
  return Boolean(owner.process_start_time && currentProcessStartTime && owner.process_start_time !== currentProcessStartTime);
}

function serializeOwner(owner: AppLockOwner): string {
  return `${JSON.stringify(owner, null, 2)}\n`;
}

function writeOwner(lockDir: string, owner: AppLockOwner): void {
  writeFileAtomic(path.join(lockDir, lockOwnerFile), serializeOwner(owner));
}

function createHandle(
  lockDir: string,
  owner: AppLockOwner,
  heartbeatMs: number,
  graceMs: number,
  onLost?: AppLockOptions["onLost"]
): AppLockHandle {
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let missingSinceMs: number | null = null;
  let lost = false;

  const stopHeartbeat = (): void => {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  };

  const markLost = (reason: AppLockLostEvent["reason"], current: AppLockOwner | null): void => {
    if (lost) return;
    lost = true;
    stopHeartbeat();
    const { token: _token, ...currentPublic } = current ?? { token: "" };
    console.error(
      JSON.stringify({
        component: "app-lock",
        event: "lock_lost",
        reason,
        lock_dir: lockDir,
        pid: owner.pid,
        current_owner: current ? currentPublic : null
      })
    );
    onLost?.({ reason, current_owner: current });
  };

  const heartbeat = (): void => {
    if (lost) return;
    const current = readOwner(lockDir);
    if (current === null) {
      // The whole directory removed (by hand, or by an older version's stale cleanup) while this
      // process still runs: publish it again. mkdir is exclusive, so a process that created it
      // first keeps it, and the next heartbeat reports the lock as taken over.
      if (!fs.existsSync(lockDir) && createLockDir(lockDir, serializeOwner(owner))) {
        console.error(JSON.stringify({ component: "app-lock", event: "lock_restored", lock_dir: lockDir, pid: owner.pid }));
        missingSinceMs = null;
        return;
      }
      // A process checking a stale-looking lock moves owner.json aside for an instant and puts
      // a live owner back (lock-dir.ts), so a lock is only lost once it has been missing for the grace.
      missingSinceMs ??= Date.now();
      if (Date.now() - missingSinceMs >= graceMs) markLost("missing", null);
      return;
    }
    missingSinceMs = null;
    if (current.token !== owner.token) {
      markLost("taken-over", current);
      return;
    }
    owner.heartbeat_at = new Date().toISOString();
    writeOwner(lockDir, owner);
  };

  if (heartbeatMs > 0) {
    heartbeatTimer = setInterval(() => {
      try {
        heartbeat();
      } catch (error) {
        // Not fatal by itself: if the heartbeat keeps failing it goes stale, another process may
        // take the lock over, and the next heartbeat that can read the lock reports it lost.
        console.error(JSON.stringify({ component: "app-lock", event: "heartbeat_failed", lock_dir: lockDir, error: errorMessage(error) }));
      }
    }, heartbeatMs);
    heartbeatTimer.unref();
  }

  return {
    owner,
    heartbeat,
    get lost() {
      return lost;
    },
    release() {
      stopHeartbeat();
      // A lock that names another process is left alone; releaseLockDir checks the token again
      // on the moved owner.json in case it changed hands since this read. A missing owner.json is
      // no reason to skip: a takeover check may have it aside for an instant, and releaseLockDir
      // waits for it.
      const current = readOwner(lockDir);
      if (current !== null && current.token !== owner.token) return;
      if (releaseLockDir(lockDir, owner.token, graceMs) === "owner-missing") {
        // The lock stays until this process has exited or its heartbeat is older than staleMs.
        console.error(
          JSON.stringify({ component: "app-lock", event: "release_failed", reason: "missing", lock_dir: lockDir, pid: owner.pid })
        );
      }
    }
  };
}

async function acquireOnce(options: AppLockOptions): Promise<AppLockTryResult> {
  const resolvedLockDir = lockPath(options.lockDir);
  const staleMs = options.staleMs ?? defaultStaleMs;
  const graceMs = options.ownerlessGraceMs ?? ownerlessLockGraceMs;

  const now = new Date().toISOString();
  const owner: AppLockOwner = {
    acquired_at: now,
    heartbeat_at: now,
    hostname: os.hostname(),
    pid: process.pid,
    process_start_time: processStartTime(process.pid) ?? undefined,
    app_root: path.resolve(options.appRoot ?? rootDir),
    db_path: path.resolve(options.dbPath ?? path.join(dataDir, "lp.db")),
    token: crypto.randomUUID()
  };

  const result = acquireLockDir({
    lockDir: resolvedLockDir,
    ownerJson: serializeOwner(owner),
    parse: parseOwner,
    isStale: (current) => ownerIsStale(current, staleMs),
    graceMs
  });
  if (!result.acquired) return result;
  const lock = createHandle(resolvedLockDir, owner, Math.max(0, options.heartbeatMs ?? defaultHeartbeatMs), graceMs, options.onLost);
  return { acquired: true, lock, owner };
}

export async function tryAcquireAppLock(options: AppLockOptions = {}): Promise<AppLockTryResult> {
  return acquireOnce(options);
}

export async function acquireAppLock(options: AppLockOptions = {}): Promise<AppLockHandle> {
  const result = await tryAcquireAppLock(options);
  if (result.acquired) return result.lock;
  throw new AppLockBusyError(result.owner);
}

export async function withAppLock<T>(options: AppLockOptions, action: () => Promise<T> | T): Promise<T> {
  const lock = await acquireAppLock(options);
  try {
    return await action();
  } finally {
    lock.release();
  }
}
