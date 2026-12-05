import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

/*
 * The owner's writing rule bans the emdash (U+2014) in prose. These tests keep it out of
 * README.md, the tracked docs/*.md files, every page under web/ and the text the page scripts show
 * to visitors. A spaced en dash (" – ") used as the same punctuation is refused too; an unspaced
 * one, as in a range (120–270 ms, L1&#8211;L5), is not.
 *
 * The files come from git: `git ls-files --cached --others --exclude-standard` lists the tracked
 * files and the untracked ones .gitignore does not exclude. So the gitignored local docs
 * (docs/CODEX_WORKFLOW.md, docs/ENVIRONMENT.md) are never read, and a new page is checked before it
 * is committed. A tracked file deleted from the working tree is skipped. This needs a git checkout
 * that git accepts for the user running the tests: in an export without .git (a `git archive`
 * tarball) or in a checkout git refuses as "dubious ownership", the listing fails and says so.
 */

/**
 * In a whole file: U+2014 or one of its HTML entity forms, and U+2013 or one of its entity forms
 * with white space, or the start or end of the file, on each side. The file is matched as one
 * text, so a line break counts as white space, and an en dash that ends or starts a wrapped line
 * is found.
 */
const bannedDashInFile = /\u2014|&mdash;|&#0*8212;|&#x0*2014;|(?<=^|\s)(?:\u2013|&ndash;|&#0*8211;|&#x0*2013;)(?=\s|$)/gi;

/**
 * In one string literal or template part of a page script: the same, except that the en dash needs
 * white space on both sides inside the literal. A template part ends at a ${} substitution, so the
 * en dash in `${min}–${max} km` (web/missions/detail.js) is a range and passes.
 */
const bannedDashInScriptText = /\u2014|&mdash;|&#0*8212;|&#x0*2014;|(?<=\s)(?:\u2013|&ndash;|&#0*8211;|&#x0*2013;)(?=\s)/i;

/** README.md, docs and web as `git ls-files` lists them in `cwd`, relative to it. */
function checkoutFiles(cwd: string): string[] {
  let listed: string;
  try {
    listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "README.md", "docs", "web"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"]
    });
  } catch (error) {
    const gitSaid = String((error as { stderr?: unknown }).stderr ?? "").trim();
    throw new Error(
      `the dash check lists README.md, docs and web with \`git ls-files\`, so it needs a git checkout that git accepts for this user; in ${cwd} git failed: ${gitSaid || (error instanceof Error ? error.message : String(error))}`,
      { cause: error }
    );
  }
  return [...new Set(listed.split("\0").filter((name) => name !== ""))].filter((name) => fs.existsSync(path.join(cwd, name))).sort();
}

/** One finding per line that holds a banned dash: `file:line: text`. */
function linesWithDash(file: string, text: string): string[] {
  const lines = text.split("\n");
  const found = new Set<number>();
  for (const match of text.matchAll(bannedDashInFile)) found.add(text.slice(0, match.index).split("\n").length);
  return [...found].map((line) => `${file}:${line}: ${(lines[line - 1] ?? "").trim()}`);
}

/**
 * The string and template literals of a page script that carry a banned dash. Comments are not
 * literals, so they are not read, and neither are regular expressions. A string that is only the
 * emdash is the placeholder for a missing value (a table cell, a stat) and may stay.
 */
function scriptTextWithDash(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    const whole = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
    if (whole || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      const placeholder = whole && node.text === "\u2014";
      if (!placeholder && bannedDashInScriptText.test(node.text)) {
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        found.push(`${file}:${line + 1}: ${node.getText(source)}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("the dash check finds an emdash in its entity forms and a spaced en dash, also at a line break, and passes a range", () => {
  for (const line of ["a \u2014 b", "a\u2014b", "a &mdash; b", "a &#8212; b", "a &#x2014; b", "a &#X2014; b", "a \u2013 b", "a &ndash; b", "a &#8211; b"]) {
    assert.deepEqual(linesWithDash("x.md", line), [`x.md:1: ${line}`], line);
    assert.ok(bannedDashInScriptText.test(line), line);
  }
  for (const line of [
    "120\u2013270 ms",
    "<strong>L1&#8211;L5</strong>",
    '<span class="codex-nav-count" id="arcNavCount">\u2013</span>',
    "Methodology - EVE LP Store Calculator",
    "a - b"
  ]) {
    assert.deepEqual(linesWithDash("x.md", line), [], line);
  }
  // A spaced en dash at the end or start of a wrapped line, and at the start or end of the file.
  assert.deepEqual(
    linesWithDash("x.md", "Run it from the staging host, not on a shared checkout \u2013\nthe app refuses a second runtime.\n\u2013 a line that starts with one\nfine\nends with &ndash;"),
    ["x.md:1: Run it from the staging host, not on a shared checkout \u2013", "x.md:3: \u2013 a line that starts with one", "x.md:5: ends with &ndash;"]
  );
  assert.deepEqual(linesWithDash("x.md", "&#8211; at the start of the file"), ["x.md:1: &#8211; at the start of the file"]);

  const script = [
    "// a comment \u2014 stays",
    'const sentence = "one \u2014 two";',
    'const placeholder = "\u2014";',
    "const prefixed = `\u2014 ${name}`;",
    "const middle = `${a} \u2014 ${b}`;",
    "const pattern = /\\s*[-\u2013\u2014]\\s*/;",
    'const escaped = "one \\u2014 two";',
    "/* block \u2014 comment */",
    "const range = `${min}\u2013${max} km`;",
    'const spaced = "one \u2013 two";'
  ].join("\n");
  assert.deepEqual(scriptTextWithDash("x.js", script), [
    'x.js:2: "one \u2014 two"',
    "x.js:4: `\u2014 ${",
    "x.js:5: } \u2014 ${",
    'x.js:7: "one \\u2014 two"',
    'x.js:10: "one \u2013 two"'
  ]);
});

test("the dash check says it needs a git checkout when git cannot list the files", (t) => {
  // As in a source export: a directory with README.md, docs and web but no .git.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "eve-prose-dashes-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "README.md"), "# EVE Toolkit\n");
  assert.throws(() => checkoutFiles(dir), /the dash check lists README\.md, docs and web with `git ls-files`, so it needs a git checkout that git accepts for this user; in .+ git failed: fatal: not a git repository/);
});

test("README.md, the tracked docs and the pages under web/ have no emdash", () => {
  const files = checkoutFiles(process.cwd()).filter((name) => name === "README.md" || /^docs\/[^/]+\.md$/.test(name) || /^web\/.+\.html$/.test(name));
  for (const expected of ["README.md", "docs/CLOUDFLARE.md", "docs/PORTAINER.md", "docs/RETENTION.md", "web/landing/index.html", "web/lp/about.html", "web/lp/index.html"]) {
    assert.ok(files.includes(expected), `${expected} is checked`);
  }
  for (const ignored of ["docs/CODEX_WORKFLOW.md", "docs/ENVIRONMENT.md"]) assert.ok(!files.includes(ignored), `${ignored} is gitignored and not read`);

  assert.deepEqual(
    files.flatMap((file) => linesWithDash(file, fs.readFileSync(file, "utf8"))),
    []
  );
});

test("the text the page scripts under web/ show to visitors has no emdash", () => {
  const scripts = checkoutFiles(process.cwd()).filter((name) => /^web\/.+\.(?:js|mjs)$/.test(name));
  for (const expected of ["web/lp/app.js", "web/missions/detail.js", "web/fits/app.js", "web/agents/app.js"]) {
    assert.ok(scripts.includes(expected), `${expected} is checked`);
  }

  assert.deepEqual(
    scripts.flatMap((file) => scriptTextWithDash(file, fs.readFileSync(file, "utf8"))),
    []
  );
});
