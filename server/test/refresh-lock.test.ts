import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  RefreshLockBusyError,
  RefreshLockLostError,
  acquireRefreshLock,
  tryAcquireRefreshLock,
  withRefreshLock
} from "../src/lib/refresh-lock.js";
import { ownerlessLockGraceMs } from "../src/lib/lock-dir.js";
import { ageLockDir, prepareOwnerlessLock, raceForLock, releaseWhileOwnerIsAside } from "./lock-race.js";

test("refresh lock prevents concurrent writers across handles", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(dir, "refresh.lock");

  const first = await acquireRefreshLock({ job: "manual:fetch-history", lockDir });
  const second = await tryAcquireRefreshLock({ job: "scheduler:esi-prices-hot", lockDir });

  assert.equal(second.acquired, false);
  assert.equal(second.owner?.job, "manual:fetch-history");

  await assert.rejects(
    withRefreshLock({ job: "scheduler:esi-prices-hot", lockDir, waitMs: 0 }, async () => "ran"),
    RefreshLockBusyError
  );

  first.release();
  const afterRelease = await withRefreshLock({ job: "scheduler:esi-prices-hot", lockDir }, async () => "ran");
  assert.equal(afterRelease, "ran");

  fs.rmSync(dir, { recursive: true, force: true });
});

test("refresh lock is released when a guarded job throws", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(dir, "refresh.lock");

  await assert.rejects(
    withRefreshLock({ job: "manual:compute", lockDir }, async () => {
      throw new Error("compute failed");
    }),
    /compute failed/
  );

  const next = await tryAcquireRefreshLock({ job: "manual:fetch-lp", lockDir });
  assert.equal(next.acquired, true);
  next.lock.release();

  fs.rmSync(dir, { recursive: true, force: true });
});

test("refresh lock reclaims Docker PID reuse when process start identity differs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(dir, "refresh.lock");
  fs.mkdirSync(lockDir);
  fs.writeFileSync(
    path.join(lockDir, "owner.json"),
    `${JSON.stringify(
      {
        acquired_at: new Date().toISOString(),
        heartbeat_at: new Date().toISOString(),
        hostname: os.hostname(),
        job: "scheduler:esi-prices-hot",
        pid: process.pid,
        process_start_time: "different-container-start",
        token: "old-token"
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const next = await tryAcquireRefreshLock({ job: "manual:fetch-prices:hot", lockDir });

  assert.equal(next.acquired, true);
  next.lock.release();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("refresh lock preserves a cross-host owner with a fresh heartbeat", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(dir, "refresh.lock");
  fs.mkdirSync(lockDir);
  // The container (hostname eve-lp) can hold data/refresh.lock while a host-side manual CLI job
  // runs; they share the file through the ./data bind mount but see different os.hostname(). A live
  // cross-host holder heartbeats every ~30s, so a different-host owner with a fresh heartbeat must
  // NOT be stolen — doing so let the two write lp.db concurrently.
  fs.writeFileSync(
    path.join(lockDir, "owner.json"),
    `${JSON.stringify(
      {
        acquired_at: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
        heartbeat_at: new Date(Date.now() - 30 * 1000).toISOString(),
        hostname: `${os.hostname()}-other`,
        job: "api:refresh",
        pid: 1,
        process_start_time: null,
        token: "live-token"
      },
      null,
      2
    )}\n`,
    "utf8"
  );

  const next = await tryAcquireRefreshLock({ job: "manual:fetch-prices:hot", lockDir });
  assert.equal(next.acquired, false);
  assert.equal(next.owner?.hostname, `${os.hostname()}-other`);

  fs.rmSync(dir, { recursive: true, force: true });
});

test("refresh lock reclaims owners with a stale heartbeat", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(dir, "refresh.lock");
  const first = await acquireRefreshLock({ job: "scheduler:esi-prices-hot", lockDir, heartbeatMs: 0 });
  const ownerPath = path.join(lockDir, "owner.json");
  const owner = JSON.parse(fs.readFileSync(ownerPath, "utf8")) as Record<string, unknown>;
  fs.writeFileSync(
    ownerPath,
    `${JSON.stringify({ ...owner, heartbeat_at: new Date(Date.now() - 10_000).toISOString() }, null, 2)}\n`,
    "utf8"
  );

  const next = await tryAcquireRefreshLock({
    job: "manual:fetch-prices:hot",
    lockDir,
    heartbeatStaleMs: 1_000,
    staleMs: 60 * 60 * 1000
  });

  assert.equal(next.acquired, true);
  first.release();
  next.lock.release();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("refresh lock: a lock directory without owner.json counts as held until it has been quiet for the grace", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(dir, "scheduler-esi-prices-hot.lock");
  // owner.json moved aside by a release in progress (or one that died half-way).
  fs.mkdirSync(lockDir);
  fs.writeFileSync(path.join(lockDir, "owner.json.release-4242-1d7f"), "{}", "utf8");

  const fresh = await tryAcquireRefreshLock({ job: "scheduler:esi-prices-hot", lockDir, heartbeatMs: 0 });
  assert.equal(fresh.acquired, false);
  assert.deepEqual(fs.readdirSync(lockDir), ["owner.json.release-4242-1d7f"]);

  ageLockDir(lockDir, ownerlessLockGraceMs + 1000);
  const later = await tryAcquireRefreshLock({ job: "scheduler:esi-prices-hot", lockDir, heartbeatMs: 0 });
  assert.equal(later.acquired, true);
  if (later.acquired) later.lock.release();

  fs.rmSync(dir, { recursive: true, force: true });
});

test("refresh lock: of two processes starting at the same instant exactly one gets the lock", async () => {
  const { root, lockDirs, outcomes } = await raceForLock("refresh", 6);
  try {
    outcomes.forEach((trial, index) => {
      const winners = trial.filter((outcome) => outcome.acquired);
      assert.equal(winners.length, 1, `trial ${index}: ${JSON.stringify(trial)}`);
      const owner = JSON.parse(fs.readFileSync(path.join(lockDirs[index]!, "owner.json"), "utf8")) as { token: string };
      assert.equal(owner.token, winners[0]!.token);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("refresh lock: of two processes taking over the same stale lock at once exactly one gets it", async () => {
  const { root, lockDirs, outcomes } = await raceForLock("refresh", 6, (lockDir) => {
    fs.mkdirSync(lockDir);
    fs.writeFileSync(
      path.join(lockDir, "owner.json"),
      JSON.stringify({
        acquired_at: "2026-05-20T00:00:00.000Z",
        heartbeat_at: "2026-05-20T00:00:00.000Z",
        hostname: os.hostname(),
        job: "scheduler:snapshot",
        pid: 99999999,
        process_start_time: null,
        token: "dead-token"
      }),
      "utf8"
    );
  });
  try {
    outcomes.forEach((trial, index) => {
      const winners = trial.filter((outcome) => outcome.acquired);
      assert.equal(winners.length, 1, `trial ${index}: ${JSON.stringify(trial)}`);
      const owner = JSON.parse(fs.readFileSync(path.join(lockDirs[index]!, "owner.json"), "utf8")) as { token: string };
      assert.equal(owner.token, winners[0]!.token);
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("refresh lock: of several processes taking over an abandoned ownerless lock at once exactly one gets it", async () => {
  const { root, lockDirs, outcomes } = await raceForLock("refresh", 8, prepareOwnerlessLock, 5);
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

test("refresh lock: a job whose owner.json stays missing past the grace is reported failed, not before", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(dir, "scheduler-esi-history.lock");
  const ownerFile = path.join(lockDir, "owner.json");
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (line: string) => errors.push(line);
  try {
    // Missing for less than the grace (a takeover check moved it aside and put it back): fine.
    // The grace is generous here so a slow test machine cannot stretch 60 ms past it.
    assert.equal(
      await withRefreshLock({ job: "scheduler:esi-history", lockDir, heartbeatMs: 10, ownerlessGraceMs: 2000 }, async () => {
        fs.renameSync(ownerFile, `${ownerFile}.takeover-4242-1d7f`);
        await new Promise((resolve) => setTimeout(resolve, 60));
        fs.renameSync(`${ownerFile}.takeover-4242-1d7f`, ownerFile);
        await new Promise((resolve) => setTimeout(resolve, 30));
        return "done";
      }),
      "done"
    );
    assert.ok(!errors.some((line) => line.includes('"event":"lock_lost"')));
    assert.equal(fs.existsSync(lockDir), false, "released normally");

    // Gone for good while the job runs: the run did not hold the lock and fails.
    await assert.rejects(
      withRefreshLock({ job: "scheduler:esi-history", lockDir, heartbeatMs: 10, ownerlessGraceMs: 300 }, async () => {
        fs.renameSync(ownerFile, `${ownerFile}.takeover-4242-1d7f`);
        const deadline = Date.now() + 10_000;
        while (!errors.some((line) => line.includes('"event":"lock_lost"')) && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        return "done";
      }),
      RefreshLockLostError
    );
    const lost = errors.find((line) => line.includes('"event":"lock_lost"'));
    assert.ok(lost?.includes('"reason":"missing"') && lost.includes("scheduler:esi-history"), lost);
  } finally {
    console.error = originalError;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refresh lock: a job whose lock was taken over while it ran is reported failed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(dir, "refresh.lock");
  const originalError = console.error;
  const errors: string[] = [];
  console.error = (line: string) => errors.push(line);
  try {
    await assert.rejects(
      withRefreshLock({ job: "manual:compute", lockDir, heartbeatMs: 10 }, async () => {
        const ownerPath = path.join(lockDir, "owner.json");
        const owner = JSON.parse(fs.readFileSync(ownerPath, "utf8")) as Record<string, unknown>;
        fs.writeFileSync(ownerPath, JSON.stringify({ ...owner, job: "scheduler:esi-prices-hot", token: "other" }), "utf8");
        await new Promise((resolve) => setTimeout(resolve, 60));
        return "done";
      }),
      RefreshLockLostError
    );
    assert.ok(errors.some((line) => line.includes('"event":"lock_lost"') && line.includes("manual:compute")));
    // The other owner's lock is left in place.
    assert.equal((JSON.parse(fs.readFileSync(path.join(lockDir, "owner.json"), "utf8")) as { token: string }).token, "other");
  } finally {
    console.error = originalError;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refresh lock: a release while a takeover check has owner.json aside still releases the lock", async () => {
  // Review finding: the lock stayed with a process that had released it, for up to
  // heartbeatStaleMs (15 minutes), because its release skipped the owner.json a stale-lock check
  // had moved aside for an instant and then linked back.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(dir, "scheduler-esi-history.lock");
  const errors: string[] = [];
  const originalError = console.error;
  try {
    const a = await tryAcquireRefreshLock({ job: "scheduler:esi-history", lockDir, heartbeatMs: 0 });
    assert.equal(a.acquired, true);
    if (!a.acquired) return;
    console.error = (line: string) => errors.push(line);
    await releaseWhileOwnerIsAside(lockDir, () => a.lock.release());
    console.error = originalError;

    const ownerFile = path.join(lockDir, "owner.json");
    const lockStillNamesA =
      fs.existsSync(ownerFile) && (JSON.parse(fs.readFileSync(ownerFile, "utf8")) as { token: string }).token === a.owner.token;
    assert.equal(lockStillNamesA, false);
    const b = await tryAcquireRefreshLock({ job: "scheduler:fetcher-catch-up:esi-history", lockDir, heartbeatMs: 0 });
    assert.equal(b.acquired, true);
    if (b.acquired) b.lock.release();
    assert.deepEqual(errors, []);
    assert.deepEqual(fs.readdirSync(dir), [], "nothing is left of the lock");
  } finally {
    console.error = originalError;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("refresh lock: a release that cannot find owner.json logs release_failed instead of returning silently", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-refresh-lock-"));
  const lockDir = path.join(dir, "scheduler-esi-history.lock");
  const lock = await acquireRefreshLock({ job: "scheduler:esi-history", lockDir, heartbeatMs: 0 });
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
    assert.deepEqual(
      [line.component, line.event, line.reason, line.job, line.lock_dir],
      ["refresh-lock", "release_failed", "missing", "scheduler:esi-history", lockDir]
    );
    assert.deepEqual(fs.readdirSync(lockDir), ["owner.json.takeover-4242-1d7f"], "nothing is deleted without the owner's token");
  } finally {
    console.error = originalError;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
