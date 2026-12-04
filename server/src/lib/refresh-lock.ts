import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataDir } from "../config.js";
import { writeFileAtomic } from "./fs-atomic.js";
import { acquireLockDir, createLockDir, lockOwnerFile, ownerlessLockGraceMs, readLockOwner, releaseLockDir } from "./lock-dir.js";
import { errorMessage } from "./parse.js";
import { processExists, processStartTime } from "./process-check.js";
import { sleep } from "./timers.js";

const defaultStaleMs = 6 * 60 * 60 * 1000;
const defaultPollMs = 500;
const defaultHeartbeatMs = 30 * 1000;
const defaultHeartbeatStaleMs = 15 * 60 * 1000;

export interface RefreshLockOwner {
  acquired_at: string;
  heartbeat_at: string;
  hostname: string;
  job: string;
  pid: number;
  process_start_time: string | null;
  token: string;
}

export interface RefreshLockOptions {
  job: string;
  lockDir?: string;
  heartbeatMs?: number;
  heartbeatStaleMs?: number;
  /** See AppLockOptions.ownerlessGraceMs. */
  ownerlessGraceMs?: number;
  pollMs?: number;
  staleMs?: number;
  waitMs?: number;
}

export interface RefreshLockHandle {
  owner: RefreshLockOwner;
  release(): void;
  /**
   * True once the heartbeat has found the lock owned by another process or gone. The job kept
   * running without exclusive access; withRefreshLock and the scheduler then report it failed.
   */
  readonly lost: boolean;
  /**
   * Run the heartbeat's ownership check now: true while this process still owns the lock, false
   * once it is lost. The recompute asks before its first write and before it publishes, so a
   * takeover between two heartbeats cannot publish a result. Throws when the lock file cannot be
   * read or written.
   */
  verify(): boolean;
}

export type RefreshLockTryResult =
  | { acquired: true; lock: RefreshLockHandle; owner: RefreshLockOwner }
  | { acquired: false; owner: RefreshLockOwner | null };

export class RefreshLockBusyError extends Error {
  constructor(
    readonly job: string,
    readonly owner: RefreshLockOwner | null
  ) {
    super(owner ? `Refresh lock is held by ${owner.job} (${owner.pid})` : "Refresh lock is held by another process");
    this.name = "RefreshLockBusyError";
  }
}

/** Thrown after a job whose refresh lock was taken over while it ran. */
export class RefreshLockLostError extends Error {
  constructor(readonly job: string) {
    super(`Refresh lock for ${job} was taken over or removed while the job ran; it did not run exclusively`);
    this.name = "RefreshLockLostError";
  }
}

function lockPath(lockDir?: string): string {
  return lockDir ?? path.join(dataDir, "refresh.lock");
}

function parseOwner(parsed: Record<string, unknown>): RefreshLockOwner | null {
  if (
    typeof parsed.job === "string" &&
    typeof parsed.pid === "number" &&
    typeof parsed.hostname === "string" &&
    typeof parsed.acquired_at === "string" &&
    typeof parsed.token === "string"
  ) {
    return {
      ...parsed,
      heartbeat_at: typeof parsed.heartbeat_at === "string" ? parsed.heartbeat_at : parsed.acquired_at,
      process_start_time:
        typeof parsed.process_start_time === "string" || parsed.process_start_time === null ? parsed.process_start_time : null
    } as RefreshLockOwner;
  }
  return null;
}

function readOwner(lockDir: string): RefreshLockOwner | null {
  return readLockOwner(lockDir, parseOwner);
}

function ownerIsStale(owner: RefreshLockOwner, staleMs: number, heartbeatStaleMs: number): boolean {
  const acquiredMs = Date.parse(owner.acquired_at);
  if (!Number.isFinite(acquiredMs)) return true;
  const heartbeatMs = Date.parse(owner.heartbeat_at);
  if (Number.isFinite(heartbeatMs)) {
    if (Date.now() - heartbeatMs > heartbeatStaleMs) return true;
  } else if (Date.now() - acquiredMs > staleMs) {
    return true;
  }
  if (owner.hostname !== os.hostname()) {
    // A remote pid can't be probed, so a cross-host owner is trusted on heartbeat freshness
    // alone (checked above): a crashed holder stops heartbeating and ages out within
    // heartbeatStaleMs. Previously any different-host owner was declared stale outright, so the
    // container's api:refresh and a host-side manual:* CLI job — which share data/refresh.lock
    // through the ./data bind mount but see different os.hostname() — stole the lock from each
    // other and ran fetchers/recompute against lp.db concurrently despite a live heartbeat.
    return false;
  }
  if (!processExists(owner.pid)) return true;
  const currentStartTime = processStartTime(owner.pid);
  if (currentStartTime && !owner.process_start_time) return true;
  return Boolean(currentStartTime && owner.process_start_time && currentStartTime !== owner.process_start_time);
}

function serializeOwner(owner: RefreshLockOwner): string {
  return `${JSON.stringify(owner, null, 2)}\n`;
}

function writeOwner(lockDir: string, owner: RefreshLockOwner): void {
  writeFileAtomic(path.join(lockDir, lockOwnerFile), serializeOwner(owner));
}

function createHandle(lockDir: string, owner: RefreshLockOwner, heartbeatMs: number, graceMs: number): RefreshLockHandle {
  let missingSinceMs: number | null = null;
  let lost = false;
  let heartbeat: NodeJS.Timeout | null = null;

  const markLost = (reason: "taken-over" | "missing", current: RefreshLockOwner | null): void => {
    lost = true;
    if (heartbeat) clearInterval(heartbeat);
    heartbeat = null;
    console.error(
      JSON.stringify({
        component: "refresh-lock",
        event: "lock_lost",
        reason,
        job: owner.job,
        lock_dir: lockDir,
        current_owner: current ? { job: current.job, pid: current.pid, hostname: current.hostname } : null
      })
    );
  };

  const touchHeartbeat = (): void => {
    const current = readOwner(lockDir);
    if (current === null) {
      // Directory removed while the job runs: publish it again (see app-lock.ts).
      if (!fs.existsSync(lockDir) && createLockDir(lockDir, serializeOwner(owner))) {
        console.error(JSON.stringify({ component: "refresh-lock", event: "lock_restored", job: owner.job, lock_dir: lockDir }));
        missingSinceMs = null;
        return;
      }
      // A takeover check moves owner.json aside for an instant (see lock-dir.ts).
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
    heartbeat = setInterval(() => {
      try {
        touchHeartbeat();
      } catch (error) {
        // The guarded job keeps running; a heartbeat that keeps failing goes stale and the lock
        // can then be taken over, which the next readable heartbeat reports as lost.
        console.error(
          JSON.stringify({ component: "refresh-lock", event: "heartbeat_failed", job: owner.job, lock_dir: lockDir, error: errorMessage(error) })
        );
      }
    }, heartbeatMs);
    heartbeat.unref();
  }

  return {
    owner,
    get lost() {
      return lost;
    },
    verify() {
      if (!lost) touchHeartbeat();
      return !lost;
    },
    release() {
      if (heartbeat) clearInterval(heartbeat);
      heartbeat = null;
      // A lock that names another owner is left alone. A missing owner.json is no reason to skip:
      // a takeover check may have it aside for an instant, and releaseLockDir waits for it.
      const current = readOwner(lockDir);
      if (current !== null && current.token !== owner.token) return;
      if (releaseLockDir(lockDir, owner.token, graceMs) === "owner-missing") {
        // The lock stays until its heartbeat is stale (heartbeatStaleMs) or this process exits.
        console.error(
          JSON.stringify({ component: "refresh-lock", event: "release_failed", reason: "missing", job: owner.job, lock_dir: lockDir })
        );
      }
    }
  };
}

async function acquireOnce(options: RefreshLockOptions): Promise<RefreshLockTryResult> {
  const resolvedLockDir = lockPath(options.lockDir);
  const staleMs = options.staleMs ?? defaultStaleMs;
  const heartbeatStaleMs = options.heartbeatStaleMs ?? defaultHeartbeatStaleMs;
  const graceMs = options.ownerlessGraceMs ?? ownerlessLockGraceMs;

  const now = new Date().toISOString();
  const owner: RefreshLockOwner = {
    acquired_at: now,
    heartbeat_at: now,
    hostname: os.hostname(),
    job: options.job,
    pid: process.pid,
    process_start_time: processStartTime(process.pid),
    token: crypto.randomUUID()
  };

  const result = acquireLockDir({
    lockDir: resolvedLockDir,
    ownerJson: serializeOwner(owner),
    parse: parseOwner,
    isStale: (current) => ownerIsStale(current, staleMs, heartbeatStaleMs),
    graceMs
  });
  if (!result.acquired) return result;
  const lock = createHandle(resolvedLockDir, owner, options.heartbeatMs ?? defaultHeartbeatMs, graceMs);
  return { acquired: true, lock, owner };
}

export async function tryAcquireRefreshLock(options: RefreshLockOptions): Promise<RefreshLockTryResult> {
  return acquireOnce(options);
}

export async function acquireRefreshLock(options: RefreshLockOptions): Promise<RefreshLockHandle> {
  const waitMs = options.waitMs ?? 0;
  const pollMs = Math.max(25, options.pollMs ?? defaultPollMs);
  const deadline = Date.now() + waitMs;
  let lastOwner: RefreshLockOwner | null = null;

  while (true) {
    const result = await tryAcquireRefreshLock(options);
    if (result.acquired) return result.lock;
    lastOwner = result.owner;
    if (Date.now() >= deadline) throw new RefreshLockBusyError(options.job, lastOwner);
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
  }
}

export async function withRefreshLock<T>(options: RefreshLockOptions, action: (lock: RefreshLockHandle) => Promise<T> | T): Promise<T> {
  const lock = await acquireRefreshLock(options);
  try {
    const result = await action(lock);
    if (lock.lost) throw new RefreshLockLostError(options.job);
    return result;
  } finally {
    lock.release();
  }
}
