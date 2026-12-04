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

test("npm test runs tsx through the wrapper with the test environment, and puts its arguments before the test files", (t) => {
  assert.equal(
    packageJson.scripts.test,
    `exec env DOTENV_CONFIG_PATH=/dev/null APP_URL=https://eve-toolkit.test CONTACT_EMAIL=tests@eve-toolkit.test node scripts/run-tests.mjs sh -c 'exec tsx --test "$@" server/test/*.test.ts' npm-test`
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
  assert.deepEqual(seen.argv.slice(0, 4), ["--test", "--test-name-pattern=grouped row names", "--test-concurrency", "2"]);
  // The shell sorts the glob by its locale; the set of files is what matters.
  assert.deepEqual([...seen.argv.slice(4)].sort(), files);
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
