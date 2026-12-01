#!/usr/bin/env node
/**
 * A bug fix or internal change restores or keeps documented behavior, so it
 * may rewrite docs but not grow them. This check compares a branch with its
 * base: when the branch changes `packages/` and adds no `minor` or `major`
 * changeset, the lines it adds to `docs/` Markdown and to JSDoc in `packages/`
 * may not exceed the lines it deletes there. Code changes are detected by
 * comparing tokens, so a comment-only edit is not a code change.
 *
 *   node scripts/check-docs-budget.mjs            working tree vs merge base with main
 *   node scripts/check-docs-budget.mjs --staged   index vs merge base (pre-commit hook)
 *   node scripts/check-docs-budget.mjs --base <sha> [--head <sha>]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { collectComments } from "./comment-policy.mjs";
import { loadTypeScript, repoRoot } from "./lib/maintenance.mjs";

const MAIN_REPOSITORY = "https://github.com/vercel/eve.git";
const SOURCE_RE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const DOCS_RE = /^docs\/.*\.mdx?$/;
const CHANGESET_RE = /^\.changeset\/(?!README\.md$)[^/]+\.md$/;
const ts = loadTypeScript();

const git = (args) =>
  execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
const readOrUndefined = (read) => {
  try {
    return read();
  } catch {
    return undefined;
  }
};
const gitOrUndefined = (args) => readOrUndefined(() => git(args));
const hasRef = (ref) =>
  gitOrUndefined(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]) !== undefined;
const hasMergeBase = (ref) => gitOrUndefined(["merge-base", "HEAD", ref]) !== undefined;
const countLines = (text) =>
  text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);

function parseSource(path, text) {
  if (text === undefined) return undefined;
  const kind = path.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : path.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : /\.[cm]?js$/.test(path)
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, kind);
}

function codeTokens(file) {
  const tokens = [];
  const visit = (node) => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode)
      return;
    const children = node.getChildren(file);
    if (children.length > 0) {
      for (const child of children) visit(child);
    } else if (
      node.kind !== ts.SyntaxKind.SyntaxList &&
      node.kind !== ts.SyntaxKind.EndOfFileToken
    ) {
      tokens.push(`${node.kind}:${node.getText(file)}`);
    }
  };
  visit(file);
  return tokens.join("\0");
}

const jsDocLines = (file) =>
  file === undefined
    ? 0
    : collectComments(file)
        .filter((comment) => comment.text.startsWith("/**") && !comment.text.startsWith("/**/"))
        .reduce((total, comment) => total + comment.text.split("\n").length, 0);

/**
 * Vercel CI checks out the pushed commit without remotes or branches, so fetch
 * main from GitHub. A shallow checkout deepens HEAD and main together until
 * they share a merge base.
 */
function fetchMain() {
  const fetch = (options, refspecs = []) =>
    git([
      "fetch",
      "--quiet",
      "--no-tags",
      ...options,
      MAIN_REPOSITORY,
      "main:refs/remotes/origin/main",
      ...refspecs,
    ]);
  if (git(["rev-parse", "--is-shallow-repository"]).trim() !== "true") {
    fetch([]);
    return "origin/main";
  }
  const head = git(["rev-parse", "HEAD"]).trim();
  for (let depth = 64; depth <= 4096; depth *= 4) {
    fetch([`--depth=${depth}`], [head]);
    if (hasMergeBase("origin/main")) return "origin/main";
  }
  throw new Error(
    `Cannot find a merge base with ${MAIN_REPOSITORY} main within 4096 commits. Pass --base <sha>.`,
  );
}

function changesetBumps(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (match === null) return [];
  return [...match[1].matchAll(/^\s*["']?[^"':]+["']?\s*:\s*(major|minor|patch)\s*$/gm)].map(
    (item) => item[1],
  );
}

const counter = () => ({ added: 0, deleted: 0, files: new Map() });
const record = (counts, path, added, deleted) => {
  counts.added += added;
  counts.deleted += deleted;
  counts.files.set(path, added - deleted);
};

/** Returns the reasons a change breaks the docs budget, or an empty list. */
function docsBudgetIssues({ base, head, staged }) {
  const range = head !== undefined ? [base, head] : staged ? ["--cached", base] : [base];
  const untracked =
    head === undefined && !staged
      ? git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean)
      : [];
  const readTarget = (path) => {
    if (head !== undefined) return git(["show", `${head}:${path}`]);
    if (staged) return git(["show", `:${path}`]);
    return readFileSync(join(repoRoot, path), "utf8");
  };

  const docs = counter();
  const changed = [];
  for (const line of git(["diff", "--numstat", "--no-renames", ...range]).split("\n")) {
    if (!line) continue;
    const [added, deleted, path] = line.split("\t");
    changed.push(path);
    if (DOCS_RE.test(path)) record(docs, path, Number(added) || 0, Number(deleted) || 0);
  }
  for (const path of untracked) {
    if (!DOCS_RE.test(path) || !existsSync(join(repoRoot, path))) continue;
    record(docs, path, countLines(readFileSync(join(repoRoot, path), "utf8")), 0);
  }

  const bumps = [
    ...git(["diff", "--name-only", "--no-renames", "--diff-filter=AM", ...range]).split("\n"),
    ...untracked,
  ]
    .filter((path) => CHANGESET_RE.test(path))
    .flatMap((path) => changesetBumps(readTarget(path)));
  if (bumps.includes("minor") || bumps.includes("major")) return [];

  const jsdoc = counter();
  let changesCode = false;
  for (const path of new Set([...changed, ...untracked])) {
    if (!path.startsWith("packages/") || /(^|\/)(README|CHANGELOG)\.md$/.test(path)) continue;
    if (!SOURCE_RE.test(path)) {
      changesCode = true;
      continue;
    }
    const before = parseSource(path, gitOrUndefined(["show", `${base}:${path}`]));
    const after = parseSource(
      path,
      readOrUndefined(() => readTarget(path)),
    );
    if (!before || !after || codeTokens(before) !== codeTokens(after)) changesCode = true;
    const delta = jsDocLines(after) - jsDocLines(before);
    if (delta !== 0) record(jsdoc, path, Math.max(delta, 0), Math.max(-delta, 0));
  }
  if (!changesCode) return [];

  const issues = [];
  for (const [label, counts] of [
    ["docs/ Markdown", docs],
    ["JSDoc in packages/", jsdoc],
  ]) {
    const growth = counts.added - counts.deleted;
    if (growth <= 0) continue;
    const top = [...counts.files]
      .filter(([, delta]) => delta > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([path, delta]) => `    +${delta} ${path}`);
    issues.push(
      `${label} grows by ${growth} line${growth === 1 ? "" : "s"} (${counts.added} added, ${counts.deleted} deleted):\n${top.join("\n")}`,
    );
  }
  return issues;
}

const HELP = `This change edits packages/ without a minor or major changeset, so it is a bug fix or an
internal change. A fix restores documented behavior and an internal change keeps it, so the
docs may be rewritten but not grow. Do one of these:
  - Remove the added docs. Do not document a fix: the changeset records it.
  - If the change adds behavior users can rely on, it is a feature: give it a minor
    changeset (pnpm changeset; since eve 1.0 features take minor) and title the PR feat:.
  - If the docs were wrong or incomplete apart from this change, fix them in a separate
    docs-only branch and PR titled docs(bugfix):.`;

const argv = process.argv.slice(2);
const option = (name) => {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value.`);
  return value;
};
const unknown = argv.find(
  (arg) => arg.startsWith("--") && !["--staged", "--base", "--head"].includes(arg),
);
if (unknown !== undefined) {
  throw new Error(
    `Unknown option ${unknown}. Usage: check-docs-budget.mjs [--staged] [--base <sha> [--head <sha>]]`,
  );
}
const staged = argv.includes("--staged");
const mainRef = ["origin/main", "main"].find(hasRef);
if (staged && hasRef("MERGE_HEAD")) {
  process.stdout.write("[eve:docs-budget] skipped during a merge; CI checks the merged branch.\n");
  process.exit(0);
}
const head = option("--head");
const explicitBase = option("--base");
if (explicitBase === undefined && staged && mainRef === undefined) {
  process.stdout.write(
    "[eve:docs-budget] skipped: no main branch to compare with; CI checks the PR.\n",
  );
  process.exit(0);
}
const base = explicitBase ?? git(["merge-base", "HEAD", mainRef ?? fetchMain()]).trim();
const issues = docsBudgetIssues({ base, head, staged });
if (issues.length === 0) {
  process.stdout.write("[eve:docs-budget] ok\n");
} else {
  process.stderr.write(`[eve:docs-budget] FAIL\n\n${issues.join("\n\n")}\n\n${HELP}\n`);
  process.exitCode = 1;
}
