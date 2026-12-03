// Child process for the lock race tests (lock-race.ts): waits until a shared start time, tries
// the lock once, prints the outcome as one JSON line, then holds whatever it got until the parent
// closes its stdin (it exits without releasing, so the lock stays held while siblings try).
import { once } from "node:events";
import { tryAcquireAppLock } from "../src/lib/app-lock.js";
import { tryAcquireRefreshLock } from "../src/lib/refresh-lock.js";

const [kind, lockDir, startAtRaw] = process.argv.slice(2);
if ((kind !== "app" && kind !== "refresh") || !lockDir || !startAtRaw) {
  throw new Error("usage: lock-race-child.ts <app|refresh> <lockDir> <startAtMs>");
}
const startAt = Number(startAtRaw);
while (Date.now() < startAt) {
  // Spin rather than sleep: the children leave this loop within a millisecond of each other.
}
const lateMs = Date.now() - startAt;
const result =
  kind === "app"
    ? await tryAcquireAppLock({ lockDir, heartbeatMs: 0 })
    : await tryAcquireRefreshLock({ job: "race", lockDir, heartbeatMs: 0 });
process.stdout.write(
  `${JSON.stringify({ pid: process.pid, acquired: result.acquired, token: result.acquired ? result.owner.token : null, late_ms: lateMs })}\n`
);
process.stdin.resume();
await once(process.stdin, "end");
process.exit(0);
