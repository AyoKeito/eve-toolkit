import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { acquireAppLock } from "../src/lib/app-lock.js";
import { exitAfterClose, exitOnAppLockLost, type RuntimeShutdownDeps, type ShutdownReason } from "../src/lib/runtime-shutdown.js";

/** Shutdown dependencies that record each step instead of closing a server and exiting. */
function recordingShutdown(closeError?: Error): { deps: RuntimeShutdownDeps; steps: string[]; exited: Promise<number> } {
  const steps: string[] = [];
  let resolveExit: (code: number) => void = () => undefined;
  const exited = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });
  return {
    steps,
    exited,
    deps: {
      async close(reason: ShutdownReason) {
        steps.push(`close:${reason}`);
        await new Promise((resolve) => setImmediate(resolve));
        if (closeError) throw closeError;
        steps.push("closed");
      },
      exit(code: number) {
        steps.push(`exit:${code}`);
        resolveExit(code);
      },
      logCloseFailure(error: unknown, reason: ShutdownReason) {
        steps.push(`log:${reason}:${error instanceof Error ? error.message : String(error)}`);
      }
    }
  };
}

test("runtime shutdown: an app lock taken over by another runtime closes this one, then exits with code 1", { timeout: 10_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "eve-runtime-shutdown-"));
  const lockDir = path.join(root, "app.lock");
  const shutdown = recordingShutdown();
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (line: string) => errors.push(line);
  try {
    // The handler index.ts passes to the app lock once the server and scheduler are up.
    const lock = await acquireAppLock({ lockDir, heartbeatMs: 0, onLost: exitOnAppLockLost(shutdown.deps) });
    const ownerFile = path.join(lockDir, "owner.json");
    const owner = JSON.parse(fs.readFileSync(ownerFile, "utf8")) as Record<string, unknown>;
    fs.writeFileSync(ownerFile, JSON.stringify({ ...owner, pid: 4242, token: "other-runtime" }), "utf8");
    assert.deepEqual(shutdown.steps, []);

    lock.heartbeat();
    assert.equal(await shutdown.exited, 1);
    assert.deepEqual(shutdown.steps, ["close:appLockLost", "closed", "exit:1"], "exit waits for close");
    assert.ok(errors.some((line) => line.includes('"event":"lock_lost"')));
  } finally {
    console.error = originalError;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("runtime shutdown: exits with the given code after close, and with code 1 when close fails", async () => {
  const ok = recordingShutdown();
  await exitAfterClose(ok.deps, "SIGTERM", 0);
  assert.deepEqual(ok.steps, ["close:SIGTERM", "closed", "exit:0"]);

  const failing = recordingShutdown(new Error("database is locked"));
  await exitAfterClose(failing.deps, "SIGTERM", 0);
  assert.deepEqual(failing.steps, ["close:SIGTERM", "log:SIGTERM:database is locked", "exit:1"]);
});
