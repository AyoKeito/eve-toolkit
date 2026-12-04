#!/usr/bin/env node
// `npm test` runs its command through this wrapper: node scripts/run-tests.mjs <command> [args...].
// The wrapper makes one directory per run directly under the system temp directory, named
// eve-test-run-<random>, runs the command with TMPDIR pointed at it, and removes it when the
// command exits, whatever its exit code, and after SIGINT, SIGTERM or SIGHUP. Tests make their
// scratch directories with fs.mkdtempSync(path.join(os.tmpdir(), ...)), so a run leaves nothing
// in /tmp. The command gets every argument after it unchanged and the wrapper's environment plus
// TMPDIR. The wrapper exits with the command's exit code, or by the command's signal.
//
// The command runs in a process group of its own (spawn's `detached`, which makes it the leader of
// a new session and process group), and the processes it starts stay in that group: the test runner's
// per-file processes and the children tests spawn, such as app-lock.test.ts's lock-race children.
// A SIGINT, SIGTERM or SIGHUP the wrapper receives goes to the whole group. After the command
// exits, the wrapper waits until no process of the group is left, because those processes can
// outlive the command and write into the directory after it was removed. A process still running
// RUN_TESTS_GRACE_MS (default 10000) after the command exited gets SIGKILL, and the wrapper says
// so on stderr. Only then is the directory removed. A process a test starts in a group of its own
// is not waited for, and a SIGKILL sent to the wrapper itself leaves the directory in place.
//
// package.json runs `sh -c 'exec tsx --test "$@" server/test/*.test.ts'` through it, so the
// arguments of `npm test -- --test-name-pattern=x` land before the file list. Node reads an
// option after the first test file as one more file pattern, so with the arguments after the
// list, as `tsx --test server/test/*.test.ts` had them, the pattern was ignored and every test ran.
// The script starts with `exec env ...`, so the shell npm runs it with becomes this wrapper, and a
// SIGTERM that npm passes on (as from `timeout 60 npm test`) reaches the wrapper. Without the
// exec, dash dies of that SIGTERM and the wrapper runs the whole suite on as an orphan.
//
// KEEP_TEST_TMPDIR=1 keeps the directory and prints its path, to look at what a test wrote.
// Running a test file directly (npx tsx --test server/test/x.test.ts) skips the wrapper, and its
// scratch directories stay in /tmp as before.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const prefix = "eve-test-run-";
const forwardedSignals = ["SIGINT", "SIGTERM", "SIGHUP"];
const pollMs = 20;
// How long processes get to die after SIGKILL before the wrapper gives up waiting for them.
const killWaitMs = 5000;

const [command, ...args] = process.argv.slice(2);
if (!command) {
  console.error("usage: node scripts/run-tests.mjs <command> [args...]");
  process.exit(2);
}
const graceSetting = process.env.RUN_TESTS_GRACE_MS ?? "";
if (graceSetting !== "" && !/^\d+$/.test(graceSetting)) {
  console.error(`[run-tests] RUN_TESTS_GRACE_MS must be a whole number of milliseconds, got ${JSON.stringify(graceSetting)}`);
  process.exit(2);
}
const graceMs = graceSetting === "" ? 10_000 : Number(graceSetting);

const base = fs.realpathSync(os.tmpdir());
const runDir = fs.mkdtempSync(path.join(base, prefix));
const keep = process.env.KEEP_TEST_TMPDIR === "1";
if (keep) console.error(`[run-tests] TMPDIR=${runDir}; KEEP_TEST_TMPDIR=1 keeps it after the run`);

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

// Removes the run directory and nothing else: the path must still be a directory (not a symlink
// put in its place) directly under the real temp directory, named with the prefix. fs.rmSync
// unlinks symlinks inside it and does not follow them.
function removeRunDir() {
  const name = path.basename(runDir);
  if (path.dirname(runDir) !== base || !name.startsWith(prefix) || name.length <= prefix.length) {
    throw new Error(`refusing to remove ${runDir}: not an ${prefix}* directory directly under ${base}`);
  }
  const stat = fs.lstatSync(runDir, { throwIfNoEntry: false });
  if (stat === undefined) return;
  if (!stat.isDirectory()) throw new Error(`refusing to remove ${runDir}: it is no longer a directory`);
  fs.rmSync(runDir, { recursive: true, force: true });
}

// Returns false when the directory could not be removed (the error is printed).
function finishRunDir() {
  if (keep) {
    console.error(`[run-tests] kept ${runDir}`);
    return true;
  }
  try {
    removeRunDir();
    return true;
  } catch (error) {
    console.error(`[run-tests] could not remove the test temp directory: ${errorMessage(error)}`);
    return false;
  }
}

// Whether any process of the group is left (a process not yet reaped counts).
function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function signalGroup(pgid, signal) {
  try {
    process.kill(-pgid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Waits until the group is empty, sending SIGKILL after graceMs. Returns false when processes
// were still there killWaitMs after the SIGKILL.
async function waitForGroup(pgid) {
  const deadline = Date.now() + graceMs;
  while (groupAlive(pgid)) {
    if (Date.now() >= deadline) {
      console.error(`[run-tests] processes the command started were still running ${graceMs} ms after it exited; sending SIGKILL to its process group`);
      signalGroup(pgid, "SIGKILL");
      const killDeadline = Date.now() + killWaitMs;
      while (groupAlive(pgid)) {
        if (Date.now() >= killDeadline) return false;
        await sleep(pollMs);
      }
      return true;
    }
    await sleep(pollMs);
  }
  return true;
}

let receivedSignal = null;
const child = spawn(command, args, { stdio: "inherit", detached: true, env: { ...process.env, TMPDIR: runDir } });

// The command is in a session of its own, so Ctrl-C in a terminal reaches only this wrapper (and
// npm), and every signal is passed on to the command's whole group, also while the wrapper waits
// for the group to empty after the command exited.
for (const signal of forwardedSignals) {
  process.on(signal, () => {
    receivedSignal ??= signal;
    if (child.pid !== undefined) signalGroup(child.pid, signal);
  });
}

child.on("error", (error) => {
  console.error(`[run-tests] could not start ${command}: ${error.message}`);
  finishRunDir();
  process.exit(1);
});

async function finish(code, signal) {
  let groupEnded = true;
  try {
    groupEnded = await waitForGroup(child.pid);
    if (!groupEnded) console.error(`[run-tests] processes of the command's group were still running ${killWaitMs} ms after SIGKILL; removing the directory anyway`);
  } catch (error) {
    groupEnded = false;
    console.error(`[run-tests] could not check the command's process group: ${errorMessage(error)}`);
  }
  const removed = finishRunDir();
  const exitSignal = signal ?? receivedSignal;
  if (exitSignal !== null) {
    for (const forwarded of forwardedSignals) process.removeAllListeners(forwarded);
    process.kill(process.pid, exitSignal);
    // The default action ends the process; this only runs if the signal is ignored.
    setTimeout(() => process.exit(128 + (os.constants.signals[exitSignal] ?? 0)), 1000);
    return;
  }
  process.exit(code === 0 && !(removed && groupEnded) ? 1 : (code ?? 1));
}

// The command (the group leader) has been reaped here; the rest of its group may still run.
child.on("exit", (code, signal) => {
  void finish(code, signal);
});
