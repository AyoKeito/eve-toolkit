import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  AppLockBusyError,
  acquireAppLock,
  tryAcquireAppLock,
  withAppLock,
  type AppLockLostEvent
} from "../src/lib/app-lock.js";
import {
  createLockDir,
  ownerlessLockGraceMs,
  releaseLockDir,
  removeAbandonedLockFiles,
  replaceLockOwner
} from "../src/lib/lock-dir.js";
import { ageLockDir, prepareOwnerlessLock, raceForLock, releaseWhileOwnerIsAside } from "./lock-race.js";

function tempLockDir(): { root: string; lockDir: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eve-app-lock-"));
  return { root, lockDir: path.join(root, "app.lock") };
}

function writeOwner(lockDir: string, owner: Record<string, unknown>): void {
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, "owner.json"), `${JSON.stringify(owner, null, 2)}\n`, "utf8");
}

test("app lock prevents a second live HTTP scheduler process", async () => {
  const { root, lockDir } = tempLockDir();
  const first = await acquireAppLock({ lockDir, heartbeatMs: 0, appRoot: "/srv/eve", dbPath: "/srv/eve/data/lp.db" });

  try {
    const second = await tryAcquireAppLock({ lockDir, heartbeatMs: 0, appRoot: "/srv/eve", dbPath: "/srv/eve/data/lp.db" });

    assert.equal(second.acquired, false);
    assert.equal(second.owner?.app_root, "/srv/eve");
    assert.equal(second.owner?.db_path, "/srv/eve/data/lp.db");
    await assert.rejects(
      withAppLock({ lockDir, heartbeatMs: 0 }, async () => "ran"),
      AppLockBusyError
    );
  } finally {
    first.release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("app lock release allows a later process to start", async () => {
  const { root, lockDir } = tempLockDir();
  const first = await acquireAppLock({ lockDir, heartbeatMs: 0 });
  first.release();

  const second = await tryAcquireAppLock({ lockDir, heartbeatMs: 0 });
  assert.equal(second.acquired, true);
  second.lock.release();

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock recovers a stale heartbeat from a dead process", async () => {
  const { root, lockDir } = tempLockDir();
  writeOwner(lockDir, {
    acquired_at: "2026-05-20T00:00:00.000Z",
    heartbeat_at: "2026-05-20T00:00:00.000Z",
    hostname: "old-container",
    pid: 99999999,
    app_root: "/app",
    db_path: "/app/data/lp.db",
    token: "old-token"
  });

  const result = await tryAcquireAppLock({ lockDir, heartbeatMs: 0, staleMs: 1 });
  assert.equal(result.acquired, true);
  result.lock.release();

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock preserves a fresh owner from another hostname", async () => {
  const { root, lockDir } = tempLockDir();
  const now = new Date().toISOString();
  writeOwner(lockDir, {
    acquired_at: now,
    heartbeat_at: now,
    hostname: "docker-container",
    pid: 21,
    app_root: "/app",
    db_path: "/app/data/lp.db",
    token: "fresh-token"
  });

  const result = await tryAcquireAppLock({ lockDir, heartbeatMs: 0, staleMs: 60_000 });
  assert.equal(result.acquired, false);
  assert.equal(result.owner?.hostname, "docker-container");

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock recovers same-host pid reuse with a different process start time", async () => {
  const { root, lockDir } = tempLockDir();
  const now = new Date().toISOString();
  writeOwner(lockDir, {
    acquired_at: now,
    heartbeat_at: now,
    hostname: os.hostname(),
    pid: process.pid,
    process_start_time: "older-process-start",
    app_root: "/app",
    db_path: "/app/data/lp.db",
    token: "old-container-token"
  });

  const result = await tryAcquireAppLock({ lockDir, heartbeatMs: 0, staleMs: 60_000 });
  assert.equal(result.acquired, true);
  result.lock.release();

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock reclaims a pid-reuse hazard when owner has no process_start_time but system can provide one", async () => {
  const { root, lockDir } = tempLockDir();
  const now = new Date().toISOString();
  // Owner recorded no process_start_time (legacy record), but the current process
  // for that PID is probed and returns a start time. This is the recycled-PID gap:
  // the lock should be treated as stale rather than live.
  writeOwner(lockDir, {
    acquired_at: now,
    heartbeat_at: now,
    hostname: os.hostname(),
    pid: process.pid,
    // process_start_time deliberately absent
    app_root: "/app",
    db_path: "/app/data/lp.db",
    token: "legacy-no-start-time-token"
  });

  const result = await tryAcquireAppLock({ lockDir, heartbeatMs: 0, staleMs: 60_000 });
  // process.pid is live and process_start_time() will return a value for it,
  // so the asymmetry guard must fire and reclaim the lock.
  assert.equal(result.acquired, true);
  result.lock.release();

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock writeOwner leaves no temp files in the lock dir", async () => {
  const { root, lockDir } = tempLockDir();
  const lock = await acquireAppLock({ lockDir, heartbeatMs: 0 });

  try {
    // Trigger a heartbeat write so writeOwner is called at least once.
    lock.heartbeat();

    const entries = fs.readdirSync(lockDir);
    // Only owner.json should exist — no leftover .tmp files.
    assert.deepEqual(entries.filter((f) => f !== "owner.json"), []);
  } finally {
    lock.release();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("app lock preserves a cross-host lock with a fresh heartbeat regardless of acquired_at age", async () => {
  const { root, lockDir } = tempLockDir();
  // A cross-host owner whose acquired_at is ancient but whose heartbeat is fresh: something is
  // still writing that heartbeat every ~30s, so the runtime is ALIVE and must not be displaced —
  // stealing it would run a second process against the same lp.db. (The old acquired_at max-age
  // cap wrongly reclaimed exactly this case after ~50 min.)
  const ancientTs = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(); // 3 days ago
  const freshHeartbeat = new Date(Date.now() - 30 * 1000).toISOString(); // 30s ago (fresh)
  writeOwner(lockDir, {
    acquired_at: ancientTs,
    heartbeat_at: freshHeartbeat,
    hostname: "docker-container",
    pid: 1,
    app_root: "/app",
    db_path: "/app/data/lp.db",
    token: "live-token"
  });

  const result = await tryAcquireAppLock({ lockDir, heartbeatMs: 0, staleMs: 5 * 60 * 1000 });
  assert.equal(result.acquired, false);
  assert.equal(result.owner?.hostname, "docker-container");

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock reclaims a cross-host lock whose heartbeat has gone stale", async () => {
  const { root, lockDir } = tempLockDir();
  // The genuinely-crashed case: a different host's process died, so its heartbeat froze and aged
  // past staleMs. That — not elapsed acquired_at — is what makes a cross-host lock reclaimable.
  const staleHeartbeat = new Date(Date.now() - 30 * 60 * 1000).toISOString(); // 30 min ago (stale)
  writeOwner(lockDir, {
    acquired_at: staleHeartbeat,
    heartbeat_at: staleHeartbeat,
    hostname: "crashed-host",
    pid: 1,
    app_root: "/app",
    db_path: "/app/data/lp.db",
    token: "dead-token"
  });

  const result = await tryAcquireAppLock({ lockDir, heartbeatMs: 0, staleMs: 5 * 60 * 1000 });
  assert.equal(result.acquired, true);
  result.lock.release();

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock: a lock directory without owner.json counts as held until it has been quiet for the grace", async () => {
  // A directory holding only an owner.json moved aside: a takeover or release in progress in
  // another process, or one that died in the middle. The old code read "no owner, stale" here,
  // deleted the live lock and took it.
  const { root, lockDir } = tempLockDir();
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, "owner.json.takeover-4242-1d7f"), "{}", "utf8");

  const fresh = await tryAcquireAppLock({ lockDir, heartbeatMs: 0 });
  assert.equal(fresh.acquired, false);
  assert.equal(fresh.owner, null);
  assert.deepEqual(fs.readdirSync(lockDir), ["owner.json.takeover-4242-1d7f"], "the ownerless lock must be left as it is");

  // Quiet for longer than the grace: left behind by a process that died.
  ageLockDir(lockDir, ownerlessLockGraceMs + 1000);
  const later = await tryAcquireAppLock({ lockDir, heartbeatMs: 0 });
  assert.equal(later.acquired, true);
  if (later.acquired) {
    assert.equal((JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")) as { token: string }).token, later.owner.token);
    later.lock.release();
  }
  assert.deepEqual(fs.readdirSync(root), [], "release removes the directory with the debris in it");

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock: an empty lock directory (debris of an older version) is replaced at once", async () => {
  // This version never leaves an empty directory at the lock path: a lock appears with its
  // owner.json already inside. rename() replaces an empty directory, so publishing wins over it.
  const { root, lockDir } = tempLockDir();
  fs.mkdirSync(lockDir);

  const result = await tryAcquireAppLock({ lockDir, heartbeatMs: 0 });
  assert.equal(result.acquired, true);
  if (result.acquired) result.lock.release();
  assert.deepEqual(fs.readdirSync(root), []);

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock: publishing never touches a lock that already exists and leaves no staging directory", () => {
  const { root, lockDir } = tempLockDir();
  assert.equal(createLockDir(lockDir, '{"token":"first"}\n'), true);
  assert.equal(createLockDir(lockDir, '{"token":"second"}\n'), false);
  assert.equal(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"), '{"token":"first"}\n');
  assert.deepEqual(fs.readdirSync(root), ["app.lock"], "the losing attempt removed its own staging directory");
  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock: claiming an ownerless lock never lands in a lock another process has published since", () => {
  // The interleaving behind the 3-process race: process C judged an old ownerless directory
  // dead, but before C acted, the path had become a lock A published (owner.json inside from the
  // start). C's claim must fail without touching A's lock.
  const { root, lockDir } = tempLockDir();
  assert.equal(createLockDir(lockDir, '{"token":"a-token"}\n'), true);

  assert.equal(replaceLockOwner(lockDir, null, '{"token":"c-token"}\n'), "changed");
  assert.equal(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8"), '{"token":"a-token"}\n');
  assert.deepEqual(fs.readdirSync(lockDir), ["owner.json"]);
  assert.deepEqual(fs.readdirSync(root), ["app.lock"], "the staged owner file is removed");

  // Directory gone meanwhile: reported, nothing created.
  assert.equal(releaseLockDir(lockDir, "a-token"), "released");
  assert.equal(replaceLockOwner(lockDir, null, '{"token":"c-token"}\n'), "gone");
  assert.deepEqual(fs.readdirSync(root), []);

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock: staging directories and staged files of a process that died are removed after an hour", () => {
  const { root, lockDir } = tempLockDir();
  const deadStaging = `${lockDir}.staging-4242-0c5d`;
  const deadOwner = `${lockDir}.owner-4242-0c5e`;
  const deadReleased = `${lockDir}.released-4242-0c5f`;
  const liveStaging = `${lockDir}.staging-4343-9e1f`;
  const otherLock = path.join(root, "refresh.lock.staging-4242-0c60");
  for (const dir of [deadStaging, deadReleased, liveStaging, otherLock]) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "owner.json"), "{}", "utf8");
  }
  fs.writeFileSync(deadOwner, "{}", "utf8");
  for (const file of [deadStaging, deadOwner, deadReleased, otherLock]) ageLockDir(file, 2 * 60 * 60 * 1000);

  assert.deepEqual(removeAbandonedLockFiles(lockDir).sort(), [deadOwner, deadReleased, deadStaging].map((file) => path.basename(file)).sort());
  assert.deepEqual(fs.readdirSync(root).sort(), [path.basename(liveStaging), path.basename(otherLock)].sort());

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock: an unreadable owner.json counts as held until the grace has passed", async () => {
  const { root, lockDir } = tempLockDir();
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, "owner.json"), '{"acquired_at": "2026-12', "utf8");

  const result = await tryAcquireAppLock({ lockDir, heartbeatMs: 0 });
  assert.equal(result.acquired, false);

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock: of two processes starting at the same instant exactly one gets the lock", async () => {
  const { root, lockDirs, outcomes } = await raceForLock("app", 6);
  try {
    outcomes.forEach((trial, index) => {
      const winners = trial.filter((outcome) => outcome.acquired);
      assert.equal(winners.length, 1, `trial ${index}: ${JSON.stringify(trial)}`);
      const owner = JSON.parse(fs.readFileSync(path.join(lockDirs[index]!, "owner.json"), "utf8")) as { token: string };
      assert.equal(owner.token, winners[0]!.token, `trial ${index}: the lock on disk is the winner's`);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("app lock: of two processes taking over the same stale lock at once exactly one gets it", async () => {
  const { root, lockDirs, outcomes } = await raceForLock("app", 6, (lockDir) =>
    writeOwner(lockDir, {
      acquired_at: "2026-05-20T00:00:00.000Z",
      heartbeat_at: "2026-05-20T00:00:00.000Z",
      hostname: os.hostname(),
      pid: 99999999,
      app_root: "/app",
      db_path: "/app/data/lp.db",
      token: "dead-token"
    })
  );
  try {
    outcomes.forEach((trial, index) => {
      const winners = trial.filter((outcome) => outcome.acquired);
      assert.equal(winners.length, 1, `trial ${index}: ${JSON.stringify(trial)}`);
      const owner = JSON.parse(fs.readFileSync(path.join(lockDirs[index]!, "owner.json"), "utf8")) as { token: string };
      assert.equal(owner.token, winners[0]!.token, `trial ${index}: the lock on disk is the winner's`);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("app lock: of several processes taking over an abandoned ownerless lock at once exactly one gets it", async () => {
  // Review finding: with an ownerless lock directory older than the grace and three or more
  // processes starting together, the old code deleted fresh locks of other racers, threw ENOENT,
  // or left two holders. Even trials use an empty directory, odd ones a directory with debris.
  const { root, lockDirs, outcomes } = await raceForLock("app", 8, prepareOwnerlessLock, 5);
  try {
    outcomes.forEach((trial, index) => {
      const winners = trial.filter((outcome) => outcome.acquired);
      assert.equal(winners.length, 1, `trial ${index}: ${JSON.stringify(trial)}`);
      const owner = JSON.parse(fs.readFileSync(path.join(lockDirs[index]!, "owner.json"), "utf8")) as { token: string };
      assert.equal(owner.token, winners[0]!.token, `trial ${index}: the lock on disk is the winner's`);
    });
    assert.deepEqual(
      lockDirs.flatMap((lockDir) => fs.readdirSync(path.dirname(lockDir)).filter((name) => name !== "app.lock")),
      [],
      "no staging, staged or released entry is left beside the lock"
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("app lock: a stale-lock takeover leaves a lock alone whose owner changed after the check", () => {
  // The interleaving behind the race: process B judged the owner.json it read stale, but before
  // B acted, process A had already taken the lock over. B must not replace A's lock.
  const { root, lockDir } = tempLockDir();
  const now = new Date().toISOString();
  const fresh = {
    acquired_at: now,
    heartbeat_at: now,
    hostname: os.hostname(),
    pid: process.pid,
    app_root: "/app",
    db_path: "/app/data/lp.db",
    token: "fresh-token"
  };
  writeOwner(lockDir, fresh);
  const ownerFile = path.join(lockDir, "owner.json");
  const readToken = (): string => (JSON.parse(fs.readFileSync(ownerFile, "utf8")) as { token: string }).token;
  const deadText = `${JSON.stringify({ ...fresh, token: "dead-token" }, null, 2)}\n`;

  assert.equal(replaceLockOwner(lockDir, deadText, JSON.stringify({ ...fresh, token: "b-token" })), "changed");
  assert.equal(readToken(), "fresh-token");
  assert.deepEqual(fs.readdirSync(lockDir), ["owner.json"], "nothing is left aside in the lock directory");

  // The owner heartbeated after it was judged stale: its file changed, so it is not replaced.
  const judged = fs.readFileSync(ownerFile, "utf8");
  writeOwner(lockDir, { ...fresh, heartbeat_at: new Date(Date.now() + 1000).toISOString() });
  assert.equal(replaceLockOwner(lockDir, judged, JSON.stringify({ ...fresh, token: "b-token" })), "changed");
  assert.equal(readToken(), "fresh-token");

  assert.equal(replaceLockOwner(lockDir, fs.readFileSync(ownerFile, "utf8"), JSON.stringify({ ...fresh, token: "c-token" })), "taken");
  assert.equal(readToken(), "c-token");
  assert.deepEqual(fs.readdirSync(lockDir), ["owner.json"]);

  // An unreadable owner.json judged dead is replaced the same way.
  fs.writeFileSync(ownerFile, '{"acquired_at": "2026-12', "utf8");
  assert.equal(replaceLockOwner(lockDir, '{"acquired_at": "2026-12', JSON.stringify({ ...fresh, token: "d-token" })), "taken");
  assert.equal(readToken(), "d-token");

  // Released by its owner, then released again: the second is a no-op.
  assert.equal(releaseLockDir(lockDir, "c-token"), "not-owner", "only the owner's token releases");
  assert.equal(readToken(), "d-token", "a refused release puts the owner back");
  assert.equal(releaseLockDir(lockDir, "d-token"), "released");
  assert.equal(fs.existsSync(lockDir), false);
  assert.equal(releaseLockDir(lockDir, "d-token"), "absent");
  assert.equal(replaceLockOwner(lockDir, deadText, JSON.stringify(fresh)), "gone");
  assert.deepEqual(fs.readdirSync(root), [], "no staging or aside entry is left behind");

  fs.rmSync(root, { recursive: true, force: true });
});

test("app lock: the heartbeat reports a lock taken over by another process instead of going quiet", async () => {
  const { root, lockDir } = tempLockDir();
  const lostEvents: AppLockLostEvent[] = [];
  const lock = await acquireAppLock({ lockDir, heartbeatMs: 0, onLost: (event) => lostEvents.push(event) });
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (line: string) => errors.push(line);
  try {
    // owner.json briefly moved aside (another process checking whether the lock is stale): not lost.
    const ownerFile = path.join(lockDir, "owner.json");
    fs.renameSync(ownerFile, `${ownerFile}.takeover-check`);
    lock.heartbeat();
    assert.equal(lock.lost, false);
    fs.renameSync(`${ownerFile}.takeover-check`, ownerFile);
    lock.heartbeat();
    assert.equal(lock.lost, false);

    // The whole lock directory deleted by hand: published again instead of running unlocked.
    fs.rmSync(lockDir, { recursive: true, force: true });
    lock.heartbeat();
    assert.equal(lock.lost, false);
    assert.equal((JSON.parse(fs.readFileSync(ownerFile, "utf8")) as { token: string }).token, lock.owner.token);
    assert.ok(errors.some((line) => line.includes('"event":"lock_restored"')));

    const owner = JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")) as Record<string, unknown>;
    fs.writeFileSync(path.join(lockDir, "owner.json"), JSON.stringify({ ...owner, pid: 4242, token: "someone-else" }), "utf8");
    lock.heartbeat();
    assert.equal(lock.lost, true);
    assert.equal(lostEvents.length, 1);
    assert.equal(lostEvents[0]?.reason, "taken-over");
    assert.equal(lostEvents[0]?.current_owner?.pid, 4242);
    assert.ok(errors.some((line) => line.includes('"event":"lock_lost"')));

    // Releasing a lost lock leaves the new owner's lock alone.
    lock.release();
    assert.equal((JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")) as { token: string }).token, "someone-else");
  } finally {
    console.error = originalError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("app lock: the heartbeat reports the lock lost once its owner.json has been missing for the grace", async () => {
  const { root, lockDir } = tempLockDir();
  const graceMs = 200;
  const lostEvents: AppLockLostEvent[] = [];
  const lock = await acquireAppLock({ lockDir, heartbeatMs: 0, ownerlessGraceMs: graceMs, onLost: (event) => lostEvents.push(event) });
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (line: string) => errors.push(line);
  try {
    // The directory stays, owner.json does not come back (a takeover that died half-way, or
    // someone deleting the file by hand): the lock is no longer this process's.
    const ownerFile = path.join(lockDir, "owner.json");
    fs.renameSync(ownerFile, `${ownerFile}.takeover-4242-1d7f`);
    lock.heartbeat();
    lock.heartbeat();
    assert.equal(lock.lost, false, "missing for less than the grace is not lost");
    assert.equal(lostEvents.length, 0);

    await new Promise((resolve) => setTimeout(resolve, graceMs + 50));
    lock.heartbeat();
    assert.equal(lock.lost, true);
    assert.deepEqual(lostEvents, [{ reason: "missing", current_owner: null }]);
    assert.ok(errors.some((line) => line.includes('"event":"lock_lost"') && line.includes('"reason":"missing"')));

    lock.heartbeat();
    assert.equal(lostEvents.length, 1, "onLost fires once");
    assert.equal(fs.existsSync(ownerFile), false, "a lost lock does not write owner.json again");
  } finally {
    lock.release();
    console.error = originalError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("app lock: a release while a takeover check has owner.json aside still releases the lock", async () => {
  // Review finding: A held the lock, a process checking whether it was stale moved owner.json
  // aside, A released, and the checker linked the file back. A's release had skipped the missing
  // file, so the lock went on naming A, a live process whose heartbeat had stopped, and nobody
  // could take it until that heartbeat went stale.
  const { root, lockDir } = tempLockDir();
  const errors: string[] = [];
  const originalError = console.error;
  try {
    const a = await acquireAppLock({ lockDir, heartbeatMs: 0 });
    console.error = (line: string) => errors.push(line);
    await releaseWhileOwnerIsAside(lockDir, () => a.release());
    console.error = originalError;

    const ownerFile = path.join(lockDir, "owner.json");
    const lockStillNamesA =
      fs.existsSync(ownerFile) && (JSON.parse(fs.readFileSync(ownerFile, "utf8")) as { token: string }).token === a.owner.token;
    assert.equal(lockStillNamesA, false);
    const b = await tryAcquireAppLock({ lockDir, heartbeatMs: 0 });
    assert.equal(b.acquired, true);
    if (b.acquired) b.lock.release();
    assert.deepEqual(errors, []);
    assert.deepEqual(fs.readdirSync(root), [], "nothing is left of the lock");
  } finally {
    console.error = originalError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("app lock: a release that cannot find owner.json logs release_failed instead of returning silently", async () => {
  const { root, lockDir } = tempLockDir();
  const lock = await acquireAppLock({ lockDir, heartbeatMs: 0 });
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (line: string) => errors.push(line);
  try {
    // A takeover check that died with owner.json aside: the file does not come back.
    const ownerFile = path.join(lockDir, "owner.json");
    fs.renameSync(ownerFile, `${ownerFile}.takeover-4242-1d7f`);
    lock.release();
    assert.equal(errors.length, 1, errors.join("\n"));
    const line = JSON.parse(errors[0]!) as Record<string, unknown>;
    assert.deepEqual([line.component, line.event, line.reason, line.lock_dir], ["app-lock", "release_failed", "missing", lockDir]);
    assert.deepEqual(fs.readdirSync(lockDir), ["owner.json.takeover-4242-1d7f"], "nothing is deleted without the owner's token");
  } finally {
    console.error = originalError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
