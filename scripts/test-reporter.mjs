// The test reporter `npm test` runs node's test runner with (--test-reporter=./scripts/test-reporter.mjs).
//
// The runner runs each test file in a process of its own and turns what that process writes to
// stderr into test:stderr events, which the built-in reporters print on stdout with the results.
// So nothing a test file printed to stderr reached the runner's stderr, and scripts/run-tests.mjs
// could not tell a clean run from one that printed warnings. This reporter writes each such line
// to the runner's stderr instead, prefixed with the test file it came from, and hands every other
// event to the reporter node would have picked: spec when stdout is a terminal, tap otherwise.
import { Readable } from "node:stream";
import { spec, tap } from "node:test/reporters";

/** Lines of one test file's stderr not yet ended by a newline, by file. */
const partialLines = new Map();

function writeStderrLines(file, text) {
  const pending = (partialLines.get(file) ?? "") + text;
  const lines = pending.split("\n");
  partialLines.set(file, lines.pop() ?? "");
  for (const line of lines) process.stderr.write(`[${file}] ${line}\n`);
}

async function* withoutStderr(source) {
  for await (const event of source) {
    if (event.type === "test:stderr") {
      writeStderrLines(event.data.file ?? "test runner", event.data.message);
      continue;
    }
    yield event;
  }
  for (const [file, rest] of partialLines) {
    if (rest !== "") process.stderr.write(`[${file}] ${rest}\n`);
  }
  partialLines.clear();
}

export default async function* testReporter(source) {
  const events = withoutStderr(source);
  if (process.stdout.isTTY) {
    yield* Readable.from(events).pipe(new spec());
  } else {
    yield* tap(events);
  }
}
