import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

// scripts/run-tests.mjs, which `npm test` runs its command through. Each test runs the wrapper
// with TMPDIR set to a directory of its own (`base`), so the run directory it makes is a child of
// `base`, and the command is a small node script that reports what it saw.

const wrapper = path.resolve("scripts/run-tests.mjs");
const packageJson = JSON.parse(fs.readFileSync(path.resolve("package.json"), "utf8")) as { scripts: Record<string, string> };

function makeBase(t: { after: (fn: () => void) => void }): string {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "eve-run-tests-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}

function writeScript(base: string, source: string): string {
  const file = path.join(base, "command.cjs");
  fs.writeFileSync(file, source);
  return file;
}

function runDirsIn(base: string): string[] {
  return fs.readdirSync(base).filter((name) => name.startsWith("eve-test-run-"));
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** Kills each pid that is still running and returns the ones that were, so a failing test leaves no process behind. */
function killSurvivors(pids: number[]): number[] {
  const alive = pids.filter(isAlive);
  for (const pid of alive) process.kill(pid, "SIGKILL");
  return alive;
}

async function waitForFile(file: string, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`${file} did not appear within ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return fs.readFileSync(file, "utf8");
}

function exitOf(child: ReturnType<typeof spawn>): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));
}

/**
 * A process the command starts, which stays in the command's process group as the test runner's
 * per-file processes do: it writes `{pid}` to `<base>/<name>.json` once it is ready (by rename),
 * and `onTerm` / `later` say what it does on SIGTERM and on its own after a delay. "write" makes
 * late/written-after-the-command.txt in its TMPDIR (recreating the directory if it is gone) and
 * exits; "default" lets SIGTERM end it, and "none" keeps it running.
 */
function grandchildSource(base: string, name: string, onTerm: "write" | "default", later: { ms: number; action: "write" | "none" }): string {
  return `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
function writeLate() {
  const dir = path.join(os.tmpdir(), "late");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "written-after-the-command.txt"), "x");
  process.exit(0);
}
${onTerm === "write" ? `process.on("SIGTERM", () => setTimeout(writeLate, 300));` : ""}
${later.action === "write" ? `setTimeout(writeLate, ${later.ms});` : ""}
setInterval(() => {}, 1000);
const file = ${JSON.stringify(path.join(base, name))};
fs.writeFileSync(file + ".tmp", JSON.stringify({ pid: process.pid }));
fs.renameSync(file + ".tmp", file + ".json");
`;
}

// What the command saw: its temp directory, its arguments and the test environment.
const reportingCommand = `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
fs.writeFileSync(path.join(os.tmpdir(), "left-behind.txt"), "x");
fs.mkdtempSync(path.join(os.tmpdir(), "eve-sde-import-reject-"));
process.stdout.write(JSON.stringify({
  tmp: os.tmpdir(),
  argv: process.argv.slice(2),
  env: [process.env.DOTENV_CONFIG_PATH, process.env.APP_URL, process.env.CONTACT_EMAIL]
}));
process.exit(Number(process.env.EXIT_CODE ?? 0));
`;

test("npm test runs tsx through the wrapper with the test environment and reporter, and puts its arguments before the test files", (t) => {
  assert.equal(
    packageJson.scripts.test,
    `exec env DOTENV_CONFIG_PATH=/dev/null APP_URL=https://eve-toolkit.test CONTACT_EMAIL=tests@eve-toolkit.test node scripts/run-tests.mjs sh -c 'exec tsx --test --test-reporter=./scripts/test-reporter.mjs "$@" server/test/*.test.ts' npm-test`
  );
  // Run the script the way npm does (sh -c "<script> <args>") with a stand-in tsx that prints
  // its arguments and environment. Before: `tsx --test server/test/*.test.ts --test-name-pattern=...`,
  // where node takes the pattern for one more file and runs every test.
  const base = makeBase(t);
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, "tsx"),
    `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: [process.env.DOTENV_CONFIG_PATH, process.env.APP_URL, process.env.CONTACT_EMAIL], tmp: process.env.TMPDIR }));\n`,
    { mode: 0o755 }
  );
  const result = spawnSync("sh", ["-c", `${packageJson.scripts.test} --test-name-pattern='grouped row names' --test-concurrency 2`], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: base, KEEP_TEST_TMPDIR: "" }
  });
  assert.equal(result.status, 0, result.stderr);
  const seen = JSON.parse(result.stdout) as { argv: string[]; env: string[]; tmp: string };
  const files = fs.readdirSync(path.resolve("server/test")).filter((name) => name.endsWith(".test.ts")).sort().map((name) => `server/test/${name}`);
  assert.deepEqual(seen.argv.slice(0, 5), [
    "--test",
    "--test-reporter=./scripts/test-reporter.mjs",
    "--test-name-pattern=grouped row names",
    "--test-concurrency",
    "2"
  ]);
  // The shell sorts the glob by its locale; the set of files is what matters.
  assert.deepEqual([...seen.argv.slice(5)].sort(), files);
  assert.deepEqual(seen.env, ["/dev/null", "https://eve-toolkit.test", "tests@eve-toolkit.test"]);
  assert.equal(path.dirname(seen.tmp), base);
  assert.deepEqual(runDirsIn(base), [], "the run directory is removed");
});

test("the wrapper points TMPDIR at a run directory, passes arguments and environment, keeps the exit code and removes the directory", (t) => {
  const base = makeBase(t);
  const script = writeScript(base, reportingCommand);
  for (const exitCode of [0, 1, 3]) {
    const result = spawnSync(process.execPath, [wrapper, process.execPath, script, "--test-name-pattern=grouped row names", "server/test/x.test.ts"], {
      encoding: "utf8",
      env: {
        ...process.env,
        TMPDIR: base,
        EXIT_CODE: String(exitCode),
        KEEP_TEST_TMPDIR: "",
        DOTENV_CONFIG_PATH: "/dev/null",
        APP_URL: "https://eve-toolkit.test",
        CONTACT_EMAIL: "tests@eve-toolkit.test"
      }
    });
    assert.equal(result.status, exitCode, result.stderr);
    const seen = JSON.parse(result.stdout) as { tmp: string; argv: string[]; env: string[] };
    assert.equal(path.dirname(seen.tmp), base);
    assert.match(path.basename(seen.tmp), /^eve-test-run-[A-Za-z0-9]{6}$/);
    assert.deepEqual(seen.argv, ["--test-name-pattern=grouped row names", "server/test/x.test.ts"]);
    assert.deepEqual(seen.env, ["/dev/null", "https://eve-toolkit.test", "tests@eve-toolkit.test"]);
    assert.equal(fs.existsSync(seen.tmp), false, `exit ${exitCode}: the run directory is removed`);
    assert.deepEqual(runDirsIn(base), []);
  }
  assert.deepEqual(fs.readdirSync(base), ["command.cjs"], "nothing else was left in the temp directory");
});

test("KEEP_TEST_TMPDIR=1 keeps the run directory and prints its path", (t) => {
  const base = makeBase(t);
  const script = writeScript(base, reportingCommand);
  const result = spawnSync(process.execPath, [wrapper, process.execPath, script], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "1", EXIT_CODE: "0" }
  });
  assert.equal(result.status, 0, result.stderr);
  const { tmp } = JSON.parse(result.stdout) as { tmp: string };
  assert.ok(result.stderr.includes(`kept ${tmp}`), result.stderr);
  assert.ok(fs.existsSync(path.join(tmp, "left-behind.txt")));
});

test("the wrapper removes the run directory after SIGTERM or SIGINT, once the command has exited", async (t) => {
  const base = makeBase(t);
  // The command marks itself ready, then on SIGINT writes one more file before it exits with 130.
  const script = writeScript(
    base,
    `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
process.on("SIGINT", () => {
  fs.writeFileSync(path.join(os.tmpdir(), "written-while-stopping.txt"), "x");
  process.exit(130);
});
fs.writeFileSync(path.join(os.tmpdir(), "running.txt"), "x");
process.stdout.write(os.tmpdir() + "\\n");
setInterval(() => {}, 1000);
`
  );
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    const child = spawn(process.execPath, [wrapper, process.execPath, script], {
      env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "" },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const tmp = await new Promise<string>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (chunk: Buffer) => {
        out += chunk.toString("utf8");
        if (out.includes("\n")) resolve(out.trim());
      });
      child.on("exit", () => reject(new Error(`wrapper exited before the command was ready: ${out}`)));
    });
    assert.ok(fs.existsSync(path.join(tmp, "running.txt")));
    // Sent to the wrapper alone, as `kill <pid>` would; the wrapper passes it on.
    child.kill(signal);
    const exit = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.on("exit", (code, exitSignal) => resolve({ code, signal: exitSignal }))
    );
    assert.deepEqual(exit, { code: null, signal }, `${signal}: the wrapper ends by the same signal`);
    assert.equal(fs.existsSync(tmp), false, `${signal}: the run directory is removed`);
  }
  assert.deepEqual(runDirsIn(base), []);
});

test("a SIGTERM sent to the wrapper alone reaches the processes the command started, and the directory goes after they exit", async (t) => {
  const base = makeBase(t);
  // The command starts a process in its group and idles. The SIGTERM ends the command at once;
  // the other process writes into TMPDIR 300 ms after its SIGTERM and exits (without a SIGTERM it
  // would do that after 10 s), as app-lock.test.ts's lock-race children wrote into the run
  // directory after a wrapper that waited only for the command had removed it.
  const script = writeScript(
    base,
    `
const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", ${JSON.stringify(grandchildSource(base, "grandchild", "write", { ms: 10_000, action: "write" }))}], { stdio: "ignore" });
setInterval(() => {}, 1000);
`
  );
  const child = spawn(process.execPath, [wrapper, process.execPath, script], {
    env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "" },
    stdio: ["ignore", "ignore", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const exited = exitOf(child);
  const { pid } = JSON.parse(await waitForFile(path.join(base, "grandchild.json"))) as { pid: number };
  assert.equal(runDirsIn(base).length, 1);

  child.kill("SIGTERM");
  const exit = await exited;
  assert.deepEqual(killSurvivors([pid]), [], "the other process got the SIGTERM and was gone before the wrapper exited");
  assert.deepEqual(exit, { code: null, signal: "SIGTERM" }, stderr);
  assert.deepEqual(runDirsIn(base), [], "the run directory is gone after the late write");
});

test("after the command exits, the wrapper waits for the processes it started, kills those left after RUN_TESTS_GRACE_MS, and keeps the exit code", (t) => {
  const base = makeBase(t);
  // One process writes into TMPDIR 300 ms after it starts and exits; the other runs until killed.
  // The command exits with 3 as soon as both are running.
  const script = writeScript(
    base,
    `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
spawn(process.execPath, ["-e", ${JSON.stringify(grandchildSource(base, "late-writer", "default", { ms: 300, action: "write" }))}], { stdio: "ignore" });
spawn(process.execPath, ["-e", ${JSON.stringify(grandchildSource(base, "lingerer", "default", { ms: 0, action: "none" }))}], { stdio: "ignore" });
const deadline = Date.now() + 10000;
setInterval(() => {
  if (["late-writer", "lingerer"].every((name) => fs.existsSync(path.join(${JSON.stringify(base)}, name + ".json")))) process.exit(3);
  if (Date.now() > deadline) process.exit(99);
}, 10);
`
  );
  const result = spawnSync(process.execPath, [wrapper, process.execPath, script], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "", RUN_TESTS_GRACE_MS: "1500" }
  });
  const pids = ["late-writer", "lingerer"].map((name) => (JSON.parse(fs.readFileSync(path.join(base, `${name}.json`), "utf8")) as { pid: number }).pid);
  assert.deepEqual(killSurvivors(pids), [], "no process the command started is left");
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /still running 1500 ms after it exited; sending SIGKILL to its process group/);
  assert.deepEqual(runDirsIn(base), [], "the late write did not bring the run directory back");
});

test("a SIGTERM that npm passes to the script's shell reaches the wrapper, which removes the run directory", async (t) => {
  // npm runs the script with `sh -c` and passes SIGTERM (as from `timeout 60 npm test`) to that
  // shell. The script starts with exec, so the shell's pid is the wrapper's. Without the exec,
  // dash dies of the SIGTERM and the wrapper runs the suite on as an orphan.
  const base = makeBase(t);
  const bin = path.join(base, "bin");
  fs.mkdirSync(bin);
  const started = path.join(base, "tsx-started");
  fs.writeFileSync(
    path.join(bin, "tsx"),
    `#!${process.execPath}\nconst fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(`${started}.tmp`)}, String(process.pid));\nfs.renameSync(${JSON.stringify(`${started}.tmp`)}, ${JSON.stringify(started)});\nsetTimeout(() => {}, 10000);\n`,
    { mode: 0o755 }
  );
  const shell = spawn("sh", ["-c", packageJson.scripts.test], {
    env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, TMPDIR: base, KEEP_TEST_TMPDIR: "" },
    stdio: ["ignore", "ignore", "pipe"]
  });
  let stderr = "";
  shell.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  const exited = exitOf(shell);
  const tsxPid = Number(await waitForFile(started));
  assert.equal(runDirsIn(base).length, 1);

  shell.kill("SIGTERM");
  const exit = await exited;
  assert.deepEqual(killSurvivors([tsxPid]), [], "the stand-in tsx got the SIGTERM");
  assert.deepEqual(exit, { code: null, signal: "SIGTERM" }, stderr);
  assert.deepEqual(runDirsIn(base), [], "the run directory is removed before the shell's pid exits");
});

test("the wrapper refuses a RUN_TESTS_GRACE_MS that is not a whole number before it makes a directory", (t) => {
  const base = makeBase(t);
  const script = writeScript(base, reportingCommand);
  const result = spawnSync(process.execPath, [wrapper, process.execPath, script], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "", RUN_TESTS_GRACE_MS: "10s" }
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /RUN_TESTS_GRACE_MS must be a whole number of milliseconds, got "10s"/);
  assert.equal(result.stdout, "", "the command did not run");
  assert.deepEqual(runDirsIn(base), []);
});

test("the wrapper removes nothing outside its run directory", (t) => {
  const base = makeBase(t);
  const outside = path.join(base, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "keep.txt"), "x");

  // A symlink inside the run directory is unlinked, not followed.
  const linkInside = writeScript(
    base,
    `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
fs.symlinkSync(${JSON.stringify(outside)}, path.join(os.tmpdir(), "link-to-outside"));
`
  );
  let result = spawnSync(process.execPath, [wrapper, process.execPath, linkInside], { encoding: "utf8", env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "" } });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(outside, "keep.txt")));
  assert.deepEqual(runDirsIn(base), []);

  // The run directory replaced by a symlink: the wrapper refuses, says so and fails the run.
  const replaced = writeScript(
    base,
    `
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
fs.renameSync(os.tmpdir(), path.join(${JSON.stringify(base)}, "moved"));
fs.symlinkSync(${JSON.stringify(outside)}, os.tmpdir());
`
  );
  result = spawnSync(process.execPath, [wrapper, process.execPath, replaced], { encoding: "utf8", env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "" } });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /refusing to remove .*eve-test-run-[A-Za-z0-9]{6}: it is no longer a directory/);
  assert.ok(fs.existsSync(path.join(outside, "keep.txt")), "the symlink's target is untouched");
});

// --- A clean run prints nothing to stderr ---

function closeOf(child: ReturnType<typeof spawn>): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal })));
}

/** A command that writes `stdout` and `stderr` as given and exits with `exitCode`. */
function printingCommand(base: string, output: { stdout?: string; stderr: string }, exitCode: number): string {
  return writeScript(
    base,
    `process.stdout.write(${JSON.stringify(output.stdout ?? "")});
process.stderr.write(${JSON.stringify(output.stderr)});
process.exitCode = ${exitCode};
`
  );
}

function runWrapper(base: string, script: string, allowStderr: string) {
  return spawnSync(process.execPath, [wrapper, process.execPath, script], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "", RUN_TESTS_ALLOW_STDERR: allowStderr }
  });
}

const gateAdvice =
  "[run-tests] A test that makes the code log a warning or an error on purpose captures that call and asserts on it (captureConsole in server/test/test-output.ts).\n" +
  "[run-tests] A test that uses MockTimers turns them on with enableMockTimers from the same file, which drops Node's ExperimentalWarning for them.\n" +
  "[run-tests] RUN_TESTS_ALLOW_STDERR=1 lets a run with stderr output pass, for debugging.\n";

test("a command that exits 0 but printed to stderr fails the run: the wrapper copies the output, counts its lines and shows the first 10", (t) => {
  const base = makeBase(t);
  const lines = Array.from({ length: 12 }, (_, index) => `{"component":"fetcher","event":"partial_run","n":${index + 1}}`);
  const script = printingCommand(base, { stdout: "ok 1 - passes\n", stderr: `${lines.join("\n")}\n` }, 0);
  for (const allowStderr of ["", "0"]) {
    const result = runWrapper(base, script, allowStderr);
    assert.equal(result.status, 1, `RUN_TESTS_ALLOW_STDERR=${JSON.stringify(allowStderr)}: ${result.stderr}`);
    assert.equal(result.stdout, "ok 1 - passes\n");
    assert.equal(
      result.stderr,
      `${lines.join("\n")}\n` +
        "[run-tests] the tests passed, but the command printed 12 lines to stderr, and a clean run prints nothing there. The first 10:\n" +
        lines
          .slice(0, 10)
          .map((line) => `  ${line}\n`)
          .join("") +
        gateAdvice
    );
    assert.deepEqual(runDirsIn(base), [], "the run directory is removed");
  }

  // A last line without a newline counts as a line.
  const partial = runWrapper(base, printingCommand(base, { stderr: "(node:1) Warning: no newline" }, 0), "");
  assert.equal(partial.status, 1, partial.stderr);
  assert.equal(
    partial.stderr,
    "(node:1) Warning: no newline\n" +
      "[run-tests] the tests passed, but the command printed 1 line to stderr, and a clean run prints nothing there. The first 1:\n" +
      "  (node:1) Warning: no newline\n" +
      gateAdvice
  );
});

test("RUN_TESTS_ALLOW_STDERR=1 lets a passing run with stderr output pass and says how many lines there were; another value is refused", (t) => {
  const base = makeBase(t);
  const script = printingCommand(base, { stderr: "debug line 1\ndebug line 2\n" }, 0);
  const allowed = runWrapper(base, script, "1");
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.equal(allowed.stderr, "debug line 1\ndebug line 2\n[run-tests] the command printed 2 lines to stderr; RUN_TESTS_ALLOW_STDERR=1 lets the run pass\n");
  assert.deepEqual(runDirsIn(base), []);

  const refused = runWrapper(base, script, "yes");
  assert.equal(refused.status, 2);
  assert.equal(refused.stderr, `[run-tests] RUN_TESTS_ALLOW_STDERR must be 1 (allow stderr output) or 0 or empty (fail on it), got "yes"\n`);
  assert.deepEqual(runDirsIn(base), [], "no run directory was made and the command did not run");

  // A clean run says nothing.
  const clean = runWrapper(base, printingCommand(base, { stdout: "ok\n", stderr: "" }, 0), "");
  assert.equal(clean.status, 0, clean.stderr);
  assert.equal(clean.stderr, "");
});

test("a command that fails keeps its exit code and its stderr output, without a message from the stderr check", (t) => {
  const base = makeBase(t);
  for (const allowStderr of ["", "1"]) {
    const result = runWrapper(base, printingCommand(base, { stdout: "not ok 1 - fails\n", stderr: "AssertionError: expected 1, got 2\n" }, 3), allowStderr);
    assert.equal(result.status, 3, result.stderr);
    assert.equal(result.stdout, "not ok 1 - fails\n");
    assert.equal(result.stderr, "AssertionError: expected 1, got 2\n");
    assert.deepEqual(runDirsIn(base), []);
  }
});

test("the wrapper passes stdout and stderr on while the command runs", async (t) => {
  const base = makeBase(t);
  const go = path.join(base, "go");
  // The command prints one line to each stream, then waits until the test has read both.
  const script = writeScript(
    base,
    `
const fs = require("node:fs");
process.stdout.write("out-ready\\n");
process.stderr.write("err-ready\\n");
const deadline = Date.now() + 10000;
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(go)})) clearInterval(timer);
  else if (Date.now() > deadline) process.exit(99);
}, 10);
`
  );
  const child = spawn(process.execPath, [wrapper, process.execPath, script], {
    env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "", RUN_TESTS_ALLOW_STDERR: "1" },
    stdio: ["ignore", "pipe", "pipe"]
  });
  const closed = closeOf(child);
  let stdout = "";
  let stderr = "";
  await new Promise<void>((resolve, reject) => {
    const check = () => {
      if (stdout.includes("out-ready\n") && stderr.includes("err-ready\n")) resolve();
    };
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      check();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      check();
    });
    child.on("exit", () => reject(new Error(`the wrapper exited before both lines arrived: ${JSON.stringify({ stdout, stderr })}`)));
  });
  fs.writeFileSync(go, "");
  assert.deepEqual(await closed, { code: 0, signal: null }, stderr);
  assert.equal(stdout, "out-ready\n");
  assert.equal(stderr, "err-ready\n[run-tests] the command printed 1 line to stderr; RUN_TESTS_ALLOW_STDERR=1 lets the run pass\n");
});

test("stderr output from a process the command started, written after the command exited, fails a passing run", (t) => {
  const base = makeBase(t);
  // The command starts a process in its group that writes to the inherited stderr 300 ms later,
  // and exits 0 at once.
  const lateWriter = `setTimeout(() => process.stderr.write("late warning\\n"), 300);`;
  const script = writeScript(
    base,
    `
const { spawn } = require("node:child_process");
spawn(process.execPath, ["-e", ${JSON.stringify(lateWriter)}], { stdio: ["ignore", "ignore", "inherit"] }).unref();
`
  );
  const result = runWrapper(base, script, "");
  assert.equal(result.status, 1, result.stderr);
  assert.equal(
    result.stderr,
    "late warning\n" +
      "[run-tests] the tests passed, but the command printed 1 line to stderr, and a clean run prints nothing there. The first 1:\n" +
      "  late warning\n" +
      gateAdvice
  );
  assert.deepEqual(runDirsIn(base), []);
});

test("a process outside the command's group that holds its stderr is waited for 5 s, then the run fails, also with RUN_TESTS_ALLOW_STDERR=1", async (t) => {
  // The command starts a process in a session of its own (spawn's detached) that inherits its
  // stderr and lives 60 s, prints a result and exits 0. The group ends at once, but the pipe stays
  // open. The wrapper waits 5000 ms for it to close, then stops reading, removes the run directory
  // and exits 1, without waiting for that process or killing it. Before the stderr check the
  // wrapper did not read the pipe and exited 0 at once.
  const base = makeBase(t);
  const script = writeScript(
    base,
    `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: ["ignore", "ignore", "inherit"] });
holder.unref();
fs.writeFileSync(process.argv[2], JSON.stringify({ pid: holder.pid }));
process.stdout.write("ok 1 - passes\\n");
`
  );
  const holderPids: number[] = [];
  t.after(() => killSurvivors(holderPids));
  // Both runs at once, so the test waits 5 s and not 10.
  const runs = await Promise.all(
    ["", "1"].map(async (allowStderr) => {
      const holderFile = path.join(base, `holder-${allowStderr === "" ? "unset" : allowStderr}.json`);
      const started = Date.now();
      const child = spawn(process.execPath, [wrapper, process.execPath, script, holderFile], {
        env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "", RUN_TESTS_ALLOW_STDERR: allowStderr },
        stdio: ["ignore", "pipe", "pipe"]
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      const exit = await closeOf(child);
      const elapsedMs = Date.now() - started;
      const { pid } = JSON.parse(fs.readFileSync(holderFile, "utf8")) as { pid: number };
      holderPids.push(pid);
      return { allowStderr, exit, stdout, stderr, elapsedMs, holderAlive: isAlive(pid) };
    })
  );
  for (const run of runs) {
    const label = `RUN_TESTS_ALLOW_STDERR=${JSON.stringify(run.allowStderr)}`;
    assert.deepEqual(run.exit, { code: 1, signal: null }, `${label}: ${run.stderr}`);
    assert.equal(run.stdout, "ok 1 - passes\n", label);
    assert.equal(
      run.stderr,
      "[run-tests] the command's stderr was still open 5000 ms after its process group ended; a process outside the group holds it\n",
      label
    );
    assert.ok(run.elapsedMs >= 5000, `${label}: the wrapper exited after ${run.elapsedMs} ms`);
    assert.equal(run.holderAlive, true, `${label}: the wrapper neither waited for the process to end nor killed it`);
  }
  assert.deepEqual(runDirsIn(base), [], "the run directories are removed");
});

test("when the reader of the wrapper's stderr goes away, the wrapper keeps counting the command's stderr and still removes the run directory", async (t) => {
  // As with `npm test 2>&1 | head -2`: the command prints a line, the test reads it and closes its
  // end of the wrapper's stderr, then the command prints more. The wrapper's next copy gets EPIPE.
  // Before: the unhandled 'error' event ended the wrapper and the run directory stayed.
  const base = makeBase(t);
  const go = path.join(base, "go");
  const script = writeScript(
    base,
    `
const fs = require("node:fs");
process.stderr.write("line 1\\n");
const deadline = Date.now() + 10000;
const wait = setInterval(() => {
  if (Date.now() > deadline) process.exit(99);
  if (!fs.existsSync(${JSON.stringify(go)})) return;
  clearInterval(wait);
  let n = 1;
  const more = setInterval(() => {
    n += 1;
    process.stderr.write("line " + n + "\\n");
    if (n === 20) clearInterval(more);
  }, 5);
}, 10);
`
  );
  // With RUN_TESTS_ALLOW_STDERR=1 the run passes; without it the 20 lines fail it as before.
  for (const [allowStderr, expectedCode] of [
    ["1", 0],
    ["", 1]
  ] as const) {
    fs.rmSync(go, { force: true });
    const child = spawn(process.execPath, [wrapper, process.execPath, script], {
      env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "", RUN_TESTS_ALLOW_STDERR: allowStderr },
      stdio: ["ignore", "ignore", "pipe"]
    });
    const exited = exitOf(child);
    await new Promise<void>((resolve, reject) => {
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
        if (stderr.includes("line 1\n")) resolve();
      });
      child.on("exit", () => reject(new Error(`the wrapper exited before the first line arrived: ${stderr}`)));
    });
    child.stderr.destroy();
    fs.writeFileSync(go, "");
    assert.deepEqual(await exited, { code: expectedCode, signal: null }, `RUN_TESTS_ALLOW_STDERR=${JSON.stringify(allowStderr)}`);
    assert.deepEqual(runDirsIn(base), [], `RUN_TESTS_ALLOW_STDERR=${JSON.stringify(allowStderr)}: the run directory is removed`);
  }
});

test("a write error on the wrapper's stderr other than a closed reader fails a passing run, and the run directory is still removed", (t) => {
  // /dev/full refuses every write with ENOSPC: the command's stderr output is lost, not dropped by
  // a reader that chose to stop, so even RUN_TESTS_ALLOW_STDERR=1 does not let the run pass.
  const base = makeBase(t);
  const script = printingCommand(base, { stdout: "ok 1 - passes\n", stderr: "debug line\n" }, 0);
  const full = fs.openSync("/dev/full", "w");
  t.after(() => fs.closeSync(full));
  const result = spawnSync(process.execPath, [wrapper, process.execPath, script], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "", RUN_TESTS_ALLOW_STDERR: "1" },
    stdio: ["ignore", "pipe", full]
  });
  assert.equal(result.status, 1);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, "ok 1 - passes\n");
  assert.deepEqual(runDirsIn(base), [], "the run directory is removed");

  // A clean run writes nothing to stderr, so it passes with the same stderr.
  const clean = spawnSync(process.execPath, [wrapper, process.execPath, printingCommand(base, { stdout: "ok\n", stderr: "" }, 0)], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: base, KEEP_TEST_TMPDIR: "", RUN_TESTS_ALLOW_STDERR: "" },
    stdio: ["ignore", "pipe", full]
  });
  assert.equal(clean.status, 0);
  assert.deepEqual(runDirsIn(base), []);
});

test("scripts/test-reporter.mjs writes what a test file prints to stderr to the runner's stderr, naming the file, and the results to stdout", (t) => {
  const base = makeBase(t);
  fs.writeFileSync(
    path.join(base, "prints.test.mjs"),
    `import test from "node:test";
test("prints", () => {
  console.log("logged");
  console.error("warned");
  process.stderr.write("no newline");
});
`
  );
  // Without NODE_TEST_CONTEXT, which the runner of this file sets, the inner runner reports as a
  // runner of its own instead of as one of its test processes.
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const result = spawnSync(process.execPath, ["--test", `--test-reporter=${path.resolve("scripts/test-reporter.mjs")}`, "prints.test.mjs"], {
    cwd: base,
    encoding: "utf8",
    env
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.equal(result.stderr, "[prints.test.mjs] warned\n[prints.test.mjs] no newline\n");
  // stdout is not a terminal, so the results are TAP, as node's default reporter would print them.
  assert.match(result.stdout, /^TAP version 13$/m);
  assert.match(result.stdout, /^ok 1 - prints$/m);
  assert.match(result.stdout, /^# logged$/m);
  assert.doesNotMatch(result.stdout, /warned|no newline/);
});
