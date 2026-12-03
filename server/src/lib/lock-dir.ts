import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * The directory-with-owner.json lock shared by app-lock.ts (data/app.lock) and refresh-lock.ts
 * (data/refresh.lock and the scheduler's per-job data/scheduler-<job>.lock).
 *
 * Two processes starting at the same moment used to both get the lock. Acquiring was mkdir and
 * then writing owner.json, and a second process that found the directory before owner.json
 * existed read "no owner", treated that as stale, deleted the first process's live lock and
 * took it. Every step that changes a lock is now an atomic operation that fails when someone
 * else got there first:
 *
 * - Publish: owner.json is written into a uniquely named staging directory next to the lock,
 *   and the staging directory is renamed onto the lock path. rename refuses a non-empty target
 *   (EEXIST/ENOTEMPTY), so exactly one process publishes, and a lock directory never exists
 *   without its owner.json. (rename does replace an empty directory; this code never leaves
 *   one at the lock path, so an empty one is debris from an older version.)
 * - Take over a stale owner, or an owner.json that cannot be read: owner.json is renamed aside
 *   within the lock directory (only one process can move a given file) and its content compared
 *   with what was judged dead. A changed file is linked back; a matching one is replaced by
 *   link()ing the new owner file into place, which fails with EEXIST if an owner.json appeared
 *   meanwhile. While owner.json is aside the directory still holds the aside file, so nobody can
 *   publish over it.
 * - Claim a directory with no owner.json at all (debris of a crash): link() the new owner file
 *   in. It fails if another process claimed it first, or if the path is now a freshly published
 *   lock (which always has its owner.json).
 * - Release: owner.json is moved aside and its token checked; only then is the directory renamed
 *   to a unique name and deleted there, so a recursive delete never runs on the shared lock path.
 *   If owner.json is missing because a takeover check has it aside, the release retries until it
 *   is back (at most releaseOwnerWaitMs). Giving up at once left the lock held by a process that
 *   had released it: the check linked the file back, the heartbeat had already stopped, and the
 *   lock stayed taken until its heartbeat went stale (15 minutes for refresh locks).
 *
 * A lock directory without a readable owner.json counts as held until `graceMs` after its last
 * write: that is the instant inside a takeover or release, or a file the owner is rewriting.
 * Nothing is ever deleted by path at the lock location, and no process writes into a directory
 * another process may have won.
 */

export const lockOwnerFile = "owner.json";

/** How long a lock directory with no readable owner.json is treated as held after its last write. */
export const ownerlessLockGraceMs = 10_000;

/**
 * How long a release waits for a missing owner.json to come back. A takeover check holds it aside
 * for microseconds; the wait blocks the thread, so it stays short.
 */
export const releaseOwnerWaitMs = 100;
const releasePollMs = 1;

/** Staging directories, staged owner files and released directories older than this were left by a process that died. */
const abandonedSiblingAgeMs = 60 * 60 * 1000;
const siblingPurposes = new Set(["staging", "owner", "released"]);

/** See app-lock.ts: an attempt only fails without an answer when another process changed the lock in between. */
const maxAcquireAttempts = 5;

export type LockDirState<T> =
  | { kind: "absent" }
  | {
      kind: "held";
      /** null when owner.json is missing or cannot be read as an owner. */
      owner: T | null;
      /** The raw owner.json text, or null when there is none. */
      ownerText: string | null;
      /** Newest mtime of the directory and owner.json. */
      lastWriteMs: number;
    };

export type ParseOwner<T> = (raw: Record<string, unknown>) => T | null;

function errorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function isMissing(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function ownerPath(lockDir: string): string {
  return path.join(lockDir, lockOwnerFile);
}

/** Block the thread for `ms`: release() is synchronous, and its waits last a millisecond each. */
function pauseSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A unique name next to the lock directory (same file system, so rename and link work). */
function siblingPath(lockDir: string, purpose: string): string {
  return `${lockDir}.${purpose}-${process.pid}-${crypto.randomUUID()}`;
}

function readTextOrNull(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

function mtimeMsOrNull(file: string): number | null {
  try {
    return fs.statSync(file).mtimeMs;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Parse owner.json text with `parse`; null when it is not JSON or `parse` rejects it. */
function parseOwnerText<T>(text: string, parse: ParseOwner<T>): T | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Unparseable owner.json: treated like a missing one (held until the grace has passed).
    return null;
  }
  return raw !== null && typeof raw === "object" ? parse(raw as Record<string, unknown>) : null;
}

function tokenOf(text: string | null): string | null {
  if (text === null) return null;
  return parseOwnerText(text, (raw) => (typeof raw.token === "string" ? raw.token : null));
}

/** The owner recorded in `lockDir`, or null when owner.json is missing or unreadable. */
export function readLockOwner<T>(lockDir: string, parse: ParseOwner<T>): T | null {
  const text = readTextOrNull(ownerPath(lockDir));
  return text === null ? null : parseOwnerText(text, parse);
}

/** Publish `lockDir` with `ownerJson` as its owner.json. Returns false when the lock already exists. */
export function createLockDir(lockDir: string, ownerJson: string): boolean {
  const staging = siblingPath(lockDir, "staging");
  fs.mkdirSync(staging);
  try {
    fs.writeFileSync(ownerPath(staging), ownerJson, "utf8");
    fs.renameSync(staging, lockDir);
    return true;
  } catch (error) {
    // Only this process's own staging directory is removed; the lock path may be someone else's.
    fs.rmSync(staging, { recursive: true, force: true });
    const code = errorCode(error);
    if (code === "EEXIST" || code === "ENOTEMPTY") return false;
    throw error;
  }
}

export function inspectLockDir<T>(lockDir: string, parse: ParseOwner<T>): LockDirState<T> {
  // owner.json is read before the directory is stat'ed. A takeover or release renames owner.json
  // within the directory, which refreshes the directory's mtime, so a lock read as ownerless in
  // the middle of one is seen as just written (held), never as abandoned.
  const ownerText = readTextOrNull(ownerPath(lockDir));
  const dirMtimeMs = mtimeMsOrNull(lockDir);
  if (dirMtimeMs === null) return { kind: "absent" };
  const ownerMtimeMs = ownerText === null ? null : mtimeMsOrNull(ownerPath(lockDir));
  return {
    kind: "held",
    owner: ownerText === null ? null : parseOwnerText(ownerText, parse),
    ownerText,
    lastWriteMs: Math.max(dirMtimeMs, ownerMtimeMs ?? 0)
  };
}

/** Whether a lock directory with no readable owner has been quiet long enough to be taken over. */
export function ownerlessLockExpired(lastWriteMs: number, graceMs = ownerlessLockGraceMs, nowMs = Date.now()): boolean {
  return nowMs - lastWriteMs >= graceMs;
}

/**
 * Move owner.json of `lockDir` aside (inside the directory, so it stays non-empty) and return
 * the moved file's path and text, or null when there was no owner.json to move.
 */
function moveOwnerAside(lockDir: string, purpose: string): { aside: string; text: string | null } | null {
  const aside = path.join(lockDir, `${lockOwnerFile}.${purpose}-${process.pid}-${crypto.randomUUID()}`);
  try {
    fs.renameSync(ownerPath(lockDir), aside);
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  return { aside, text: readTextOrNull(aside) };
}

/** link() `file` to owner.json of `lockDir`: fails with EEXIST instead of replacing an existing one. */
function linkOwner(file: string, lockDir: string): "placed" | "exists" | "gone" {
  try {
    fs.linkSync(file, ownerPath(lockDir));
    return "placed";
  } catch (error) {
    if (errorCode(error) === "EEXIST") return "exists";
    if (isMissing(error)) return "gone";
    throw error;
  }
}

/**
 * Put an owner.json moved aside back. If an owner.json was written in the meantime (the owner's
 * own heartbeat), the newer one stays and the moved copy is dropped.
 */
function restoreOwner(lockDir: string, aside: string): void {
  linkOwner(aside, lockDir);
  fs.rmSync(aside, { force: true });
}

export type LockReplacement =
  /** The new owner is in place: the lock is acquired. */
  | "taken"
  /** owner.json differs from what was judged dead, or another process claimed the lock first; it was left alone. */
  | "changed"
  /** The lock directory or its owner.json disappeared meanwhile: look at the lock again. */
  | "gone";

/**
 * Replace a dead owner of `lockDir` by `newOwnerJson`. `deadOwnerText` is the owner.json content
 * judged dead (a stale owner, or a file that cannot be read as an owner), or null when the
 * directory had no owner.json. Only one of several processes doing this at once can succeed.
 */
export function replaceLockOwner(lockDir: string, deadOwnerText: string | null, newOwnerJson: string): LockReplacement {
  const staged = siblingPath(lockDir, "owner");
  fs.writeFileSync(staged, newOwnerJson, "utf8");
  try {
    let aside: string | null = null;
    if (deadOwnerText !== null) {
      const moved = moveOwnerAside(lockDir, "takeover");
      if (moved === null) return "gone";
      if (moved.text !== deadOwnerText) {
        restoreOwner(lockDir, moved.aside);
        return "changed";
      }
      aside = moved.aside;
    }
    const placed = linkOwner(staged, lockDir);
    if (aside !== null) fs.rmSync(aside, { force: true });
    if (placed === "placed") return "taken";
    return placed === "exists" ? "changed" : "gone";
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

export type LockRelease =
  /** owner.json carried the token: the lock directory is deleted. */
  | "released"
  /** owner.json names another owner or cannot be read as one: it was put back. */
  | "not-owner"
  /** There is no lock directory. */
  | "absent"
  /** The directory exists but owner.json stayed missing for the whole wait: nothing was released. */
  | "owner-missing";

/**
 * Delete `lockDir` if its owner.json still carries `token`. While owner.json is missing (a takeover
 * check has it aside and links it back at once), retry for up to releaseOwnerWaitMs, and never
 * longer than `graceMs`, after which other processes treat an ownerless lock as abandoned anyway.
 */
export function releaseLockDir(lockDir: string, token: string, graceMs = ownerlessLockGraceMs): LockRelease {
  const deadline = Date.now() + Math.min(releaseOwnerWaitMs, graceMs);
  let moved = moveOwnerAside(lockDir, "release");
  while (moved === null) {
    if (mtimeMsOrNull(lockDir) === null) return "absent";
    if (Date.now() >= deadline) return "owner-missing";
    pauseSync(releasePollMs);
    moved = moveOwnerAside(lockDir, "release");
  }
  if (tokenOf(moved.text) !== token) {
    restoreOwner(lockDir, moved.aside);
    return "not-owner";
  }
  // Ownerless from here on, and the move refreshed the directory's mtime, so other processes
  // treat it as held until it is gone.
  const released = siblingPath(lockDir, "released");
  try {
    fs.renameSync(lockDir, released);
  } catch (error) {
    if (isMissing(error)) return "released";
    throw error;
  }
  fs.rmSync(released, { recursive: true, force: true });
  return "released";
}

/**
 * Delete staging directories, staged owner files and released directories of `lockDir` left by
 * a process that died between creating and renaming or deleting them (they live for microseconds).
 */
export function removeAbandonedLockFiles(lockDir: string, nowMs = Date.now()): string[] {
  const parent = path.dirname(lockDir);
  const prefix = `${path.basename(lockDir)}.`;
  const removed: string[] = [];
  for (const name of fs.readdirSync(parent)) {
    if (!name.startsWith(prefix)) continue;
    const purpose = name.slice(prefix.length).split("-", 1)[0]!;
    if (!siblingPurposes.has(purpose)) continue;
    const file = path.join(parent, name);
    const mtimeMs = mtimeMsOrNull(file);
    if (mtimeMs === null || nowMs - mtimeMs <= abandonedSiblingAgeMs) continue;
    fs.rmSync(file, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

export interface AcquireLockDirOptions<T> {
  lockDir: string;
  ownerJson: string;
  parse: ParseOwner<T>;
  /** Whether a readable owner is dead (its process is gone or its heartbeat stale). */
  isStale: (owner: T) => boolean;
  graceMs: number;
}

export type AcquireLockDirResult<T> = { acquired: true } | { acquired: false; owner: T | null };

/** One acquisition attempt sequence: publish, or take over a dead owner, or report the live one. */
export function acquireLockDir<T>(options: AcquireLockDirOptions<T>): AcquireLockDirResult<T> {
  const { lockDir, ownerJson, parse, isStale, graceMs } = options;
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  removeAbandonedLockFiles(lockDir);
  let lastOwner: T | null = null;
  for (let attempt = 0; attempt < maxAcquireAttempts; attempt += 1) {
    if (createLockDir(lockDir, ownerJson)) return { acquired: true };
    const state = inspectLockDir(lockDir, parse);
    if (state.kind === "absent") continue; // released in between: try again
    lastOwner = state.owner;
    if (state.owner !== null) {
      if (!isStale(state.owner)) return { acquired: false, owner: state.owner };
    } else if (!ownerlessLockExpired(state.lastWriteMs, graceMs)) {
      // No readable owner.json, written recently: a takeover or release in progress, or an owner
      // rewriting it. Held.
      return { acquired: false, owner: null };
    }
    // "changed": a live owner or another process got there first; "gone": released in between.
    // Either way the next attempt looks at the lock again.
    if (replaceLockOwner(lockDir, state.ownerText, ownerJson) === "taken") return { acquired: true };
  }
  return { acquired: false, owner: lastOwner };
}
