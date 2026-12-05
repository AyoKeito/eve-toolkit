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
// so on stderr. Only then is the directory removed. A process started in a group of its own is not
// waited for or killed, with one exception: when it holds the command's stderr, the wrapper waits
// up to 5000 ms (killWaitMs) after the group ended for that pipe to close. If it is still open then,
// the wrapper stops reading it, says so, removes the directory and exits 1, even with
// RUN_TESTS_ALLOW_STDERR=1, because what that process writes later goes unchecked. A failing run
// keeps its own exit code. A SIGKILL sent to the wrapper itself leaves the directory in place.
//
// package.json runs `sh -c 'exec tsx --test --test-reporter=./scripts/test-reporter.mjs "$@"
// server/test/*.test.ts'` through it, so the arguments of `npm test -- --test-name-pattern=x`
// land before the file list. Node reads an option after the first test file as one more file
// pattern, so with the arguments after the list, as `tsx --test server/test/*.test.ts` had them,
// the pattern was ignored and every test ran. A second --test-reporter (npm test --
// --test-reporter=dot) makes node refuse to start: with two reporters it wants a
// --test-reporter-destination for each.
// The script starts with `exec env ...`, so the shell npm runs it with becomes this wrapper, and a
// SIGTERM that npm passes on (as from `timeout 60 npm test`) reaches the wrapper. Without the
// exec, dash dies of that SIGTERM and the wrapper runs the whole suite on as an orphan.
//
// A clean run prints nothing to stderr, so a new warning stands out. The wrapper reads the
// command's stderr through a pipe and copies it to its own stderr as it arrives. When the command
// exits 0 but wrote anything there, the wrapper says so on stderr, shows the first 10 lines, and
// exits 1. RUN_TESTS_ALLOW_STDERR=1 lets such a run pass, for a debugging run that prints on
// purpose; the wrapper then only notes how many lines there were. A run that fails keeps its own
// exit code and output. The wrapper's own messages ([run-tests] ...) do not count. The test runner
// hands what a test file prints to stderr to its reporter instead of its own stderr, so
// package.json runs it with scripts/test-reporter.mjs, which writes those lines to stderr.
// When writing to the wrapper's own stderr fails, as with EPIPE once whatever read it has gone
// (`npm test 2>&1 | head`), the wrapper stops copying there but goes on reading and counting the
// command's stderr, so the run still ends normally and removes its directory. EPIPE and EIO (a
// closed terminal) leave the exit code to the rules above; any other write error fails the run.
//
// KEEP_TEST_TMPDIR=1 keeps the directory and prints its path, to look at what a test wrote.
// Running a test file directly (npx tsx --test server/test/x.test.ts) skips the wrapper, and its
// scratch directories stay in /tmp as before.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

const prefix = "eve-test-run-";
const forwardedSignals = ["SIGINT", "SIGTERM", "SIGHUP"];
const pollMs = 20;
// How long processes get to die after SIGKILL before the wrapper gives up waiting for them, and how
// long the command's stderr may stay open after its process group has ended.
const killWaitMs = 5000;
// How many lines of unexpected stderr output the wrapper repeats when it fails a passing run.
const shownStderrLines = 10;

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
const allowStderrSetting = process.env.RUN_TESTS_ALLOW_STDERR ?? "";
if (!["", "0", "1"].includes(allowStderrSetting)) {
  console.error(`[run-tests] RUN_TESTS_ALLOW_STDERR must be 1 (allow stderr output) or 0 or empty (fail on it), got ${JSON.stringify(allowStderrSetting)}`);
  process.exit(2);
}
const allowStderr = allowStderrSetting === "1";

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

// The first error writing to the wrapper's own stderr. Without a listener, the 'error' event of an
// EPIPE would end the wrapper before it removed the run directory. After an error the wrapper
// copies nothing more there; its own console.error calls drop their output, as console does.
let ownStderrError = null;
function recordOwnStderrError(error) {
  ownStderrError ??= error;
}
process.stderr.on("error", recordOwnStderrError);
// The reader went away (a closed pipe or terminal): not a reason to change the run's result.
function ownStderrReaderGone() {
  return ownStderrError !== null && (ownStderrError.code === "EPIPE" || ownStderrError.code === "EIO");
}
function writeOwnStderr(chunk) {
  if (ownStderrError !== null) return;
  try {
    process.stderr.write(chunk);
  } catch (error) {
    recordOwnStderrError(error);
  }
}

let receivedSignal = null;
const child = spawn(command, args, { stdio: ["inherit", "inherit", "pipe"], detached: true, env: { ...process.env, TMPDIR: runDir } });

// What the command and the processes it started wrote to stderr: copied to the wrapper's stderr as
// it arrives, counted in lines (a last line without a newline counts too), and the first lines kept.
const stderrOutput = { bytes: 0, newlines: 0, endsWithNewline: true, head: "", readError: null };
const headDecoder = new StringDecoder("utf8");
let stderrClosed = false;
const stderrClosedPromise = new Promise((resolve) => {
  child.stderr.once("close", () => {
    stderrClosed = true;
    resolve();
  });
});
child.stderr.on("data", (chunk) => {
  writeOwnStderr(chunk);
  // Enough for the lines the failure message shows; the rest is only counted.
  if (stderrOutput.newlines < shownStderrLines && stderrOutput.head.length < 64 * 1024) {
    stderrOutput.head += headDecoder.write(chunk);
  }
  stderrOutput.bytes += chunk.length;
  for (const byte of chunk) if (byte === 0x0a) stderrOutput.newlines += 1;
  stderrOutput.endsWithNewline = chunk[chunk.length - 1] === 0x0a;
});
child.stderr.on("error", (error) => {
  stderrOutput.readError = error;
});

function stderrLineCount() {
  return stderrOutput.newlines + (stderrOutput.endsWithNewline ? 0 : 1);
}

// Waits for the command's stderr to close. Every process that held it is gone once the group has
// ended, unless one outside the group (started in a session of its own) inherited it. Returns false
// when it was still open killWaitMs later.
async function waitForStderr() {
  if (stderrClosed) return true;
  let timer;
  const closed = await Promise.race([
    stderrClosedPromise.then(() => true),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), killWaitMs);
    })
  ]);
  clearTimeout(timer);
  if (!closed) child.stderr.destroy();
  return closed;
}

// Says what a passing run printed to stderr; returns whether the run still passes.
function checkStderrOutput() {
  if (stderrOutput.bytes === 0) return true;
  // The message starts on a line of its own.
  if (!stderrOutput.endsWithNewline) writeOwnStderr("\n");
  const lines = stderrLineCount();
  const counted = `${lines} line${lines === 1 ? "" : "s"}`;
  if (allowStderr) {
    console.error(`[run-tests] the command printed ${counted} to stderr; RUN_TESTS_ALLOW_STDERR=1 lets the run pass`);
    return true;
  }
  const shown = stderrOutput.head.split("\n").slice(0, Math.min(lines, shownStderrLines));
  console.error(
    [
      `[run-tests] the tests passed, but the command printed ${counted} to stderr, and a clean run prints nothing there. The first ${shown.length}:`,
      ...shown.map((line) => `  ${line}`),
      "[run-tests] A test that makes the code log a warning or an error on purpose captures that call and asserts on it (captureConsole in server/test/test-output.ts).",
      "[run-tests] A test that uses MockTimers turns them on with enableMockTimers from the same file, which drops Node's ExperimentalWarning for them.",
      "[run-tests] RUN_TESTS_ALLOW_STDERR=1 lets a run with stderr output pass, for debugging."
    ].join("\n")
  );
  return false;
}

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
  const stderrRead = await waitForStderr();
  if (!stderrRead) {
    console.error(`[run-tests] the command's stderr was still open ${killWaitMs} ms after its process group ended; a process outside the group holds it`);
  }
  if (stderrOutput.readError !== null) {
    console.error(`[run-tests] could not read the command's stderr: ${errorMessage(stderrOutput.readError)}`);
  }
  const removed = finishRunDir();
  // This message goes to the stderr that failed and is likely lost; the exit code carries it.
  const ownStderrFailed = ownStderrError !== null && !ownStderrReaderGone();
  if (ownStderrFailed) console.error(`[run-tests] could not write to stderr: ${errorMessage(ownStderrError)}`);
  const exitSignal = signal ?? receivedSignal;
  if (exitSignal !== null) {
    for (const forwarded of forwardedSignals) process.removeAllListeners(forwarded);
    process.kill(process.pid, exitSignal);
    // The default action ends the process; this only runs if the signal is ignored.
    setTimeout(() => process.exit(128 + (os.constants.signals[exitSignal] ?? 0)), 1000);
    return;
  }
  if (code !== 0) process.exit(code ?? 1);
  const clean = removed && groupEnded && stderrRead && stderrOutput.readError === null && !ownStderrFailed;
  process.exit(clean && checkStderrOutput() ? 0 : 1);
}

// The command (the group leader) has been reaped here; the rest of its group may still run.
child.on("exit", (code, signal) => {
  void finish(code, signal);
});
