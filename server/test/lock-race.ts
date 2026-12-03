import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";

/**
 * Two (or more) real processes racing for the same lock directory at the same instant: the
 * setup in which both used to get the app lock or a refresh lock (review finding runtime-6).
 */

const testDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(testDir, "../..");

/** Set the mtime of a lock directory or file `ageMs` into the past. */
export function ageLockDir(file: string, ageMs: number): void {
  const old = new Date(Date.now() - ageMs);
  fs.utimesSync(file, old, old);
}

/**
 * A `prepare` for raceForLock: an abandoned lock directory without owner.json, a minute old.
 * Even trials get an empty directory, odd ones the half-written owner file an older version
 * left when it died between mkdir and renaming owner.json into place.
 */
export function prepareOwnerlessLock(lockDir: string): void {
  fs.mkdirSync(lockDir);
  const trial = Number(path.basename(path.dirname(lockDir)).replace("trial-", ""));
  if (trial % 2 === 1) fs.writeFileSync(path.join(lockDir, ".owner.json.4242.tmp"), '{"acquired_at":"2026-12-03T0', "utf8");
  ageLockDir(lockDir, 60_000);
}

/**
 * The interleaving that left a released lock held (review finding): another process checking
 * whether the lock is stale moves owner.json aside, the holder calls `release` meanwhile, and the
 * checker, having found the owner live, links owner.json back (lock-dir.ts restoreOwner). The
 * link-back runs on a worker thread `delayMs` after `release` starts, because release() blocks
 * the main thread while it waits. Resolves once the file is back.
 */
export async function releaseWhileOwnerIsAside(lockDir: string, release: () => void, delayMs = 10): Promise<void> {
  const ownerFile = path.join(lockDir, "owner.json");
  const aside = `${ownerFile}.takeover-4242-1d7f`;
  const worker = new Worker(
    `const { parentPort, workerData } = require("node:worker_threads");
     const fs = require("node:fs");
     parentPort.once("message", () => {
       Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, workerData.delayMs);
       fs.linkSync(workerData.aside, workerData.ownerFile);
       fs.rmSync(workerData.aside, { force: true });
       process.exit(0);
     });
     parentPort.postMessage("ready");`,
    { eval: true, workerData: { ownerFile, aside, delayMs } }
  );
  await once(worker, "message");
  const exited = once(worker, "exit");
  try {
    fs.renameSync(ownerFile, aside);
  } catch (error) {
    await worker.terminate();
    throw error;
  }
  // The worker gets this message on its own thread while release() blocks this one.
  worker.postMessage("go");
  release();
  const [code] = (await exited) as [number];
  if (code !== 0) throw new Error(`the worker that links owner.json back exited with ${code}`);
}

export interface RaceOutcome {
  pid: number;
  acquired: boolean;
  token: string | null;
  /** How long after the shared start time the child got to try (process start-up under load). */
  late_ms: number;
}

/**
 * Start `contenders` processes per lock directory, all released at one shared instant, and
 * return each directory's outcomes once every child has answered. `prepare` runs on each
 * directory before the children start (for example to plant a stale lock).
 */
export async function raceForLock(
  kind: "app" | "refresh",
  trials: number,
  prepare: (lockDir: string) => void = () => undefined,
  contenders = 2
): Promise<{ root: string; lockDirs: string[]; outcomes: RaceOutcome[][] }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `eve-lock-race-${kind}-`));
  const lockDirs = Array.from({ length: trials }, (_, index) => path.join(root, `trial-${index}`, `${kind}.lock`));
  for (const lockDir of lockDirs) {
    fs.mkdirSync(path.dirname(lockDir), { recursive: true });
    prepare(lockDir);
  }
  // Long enough for every child to boot tsx and reach the spin loop, even with the rest of the
  // test suite running in parallel.
  const startAt = Date.now() + 5000;
  const tsx = path.join(repoRoot, "node_modules", ".bin", "tsx");
  const childScript = path.join(testDir, "lock-race-child.ts");

  const children = lockDirs.flatMap((lockDir, trial) =>
    Array.from({ length: contenders }, () => {
      const child = spawn(tsx, [childScript, kind, lockDir, String(startAt)], { cwd: repoRoot, stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const answered = new Promise<RaceOutcome>((resolve, reject) => {
        child.stdout.on("data", () => {
          const line = stdout.split("\n").find((candidate) => candidate.startsWith("{"));
          if (line && stdout.includes("\n")) resolve(JSON.parse(line) as RaceOutcome);
        });
        child.on("exit", (code) => reject(new Error(`lock race child exited with ${code} before answering: ${stderr}`)));
      });
      const exited = new Promise<void>((resolve) => child.on("exit", () => resolve()));
      return { trial, child, answered, exited };
    })
  );

  try {
    const answers = await Promise.all(children.map((entry) => entry.answered));
    const outcomes: RaceOutcome[][] = lockDirs.map(() => []);
    children.forEach((entry, index) => outcomes[entry.trial]!.push(answers[index]!));
    return { root, lockDirs, outcomes };
  } finally {
    for (const entry of children) entry.child.stdin.end();
    await Promise.all(children.map((entry) => entry.exited));
  }
}
