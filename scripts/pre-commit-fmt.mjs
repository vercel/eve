#!/usr/bin/env node
// Pre-commit hook: run `oxfmt` on staged Added/Copied/Modified/Renamed files
// and re-stage the results.
//
// * The full staged list goes to `oxfmt`, which skips files it does not
//   recognize and exits 2 when it recognizes none, so this tracks whatever
//   `oxfmt` supports without an extension list.
// * Partially-staged files are skipped with a warning: formatting and
//   re-staging them would pull their unstaged edits into the commit.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { repoRoot } from "./lib/maintenance.mjs";

const OXFMT_NO_TARGETS_EXIT = 2;

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: repoRoot, encoding: "utf8", ...options });
  if (result.error) throw result.error;
  return result;
}

function gitNames(args) {
  const out = run("git", [...args, "-z"]);
  if (out.status !== 0) {
    process.stderr.write(out.stderr || `git ${args.join(" ")} failed\n`);
    process.exit(out.status ?? 1);
  }
  return out.stdout.split("\0").filter(Boolean);
}

const exitOnFailure = (result) => {
  if (result.status !== 0) process.exit(result.status ?? 1);
};

// With -z, a rename lists "old\0new"; the old path no longer exists on disk.
const staged = gitNames(["diff", "--cached", "--name-only", "--diff-filter=ACMR"]).filter((path) =>
  existsSync(resolve(repoRoot, path)),
);
const unstaged = new Set(gitNames(["diff", "--name-only"]));
const safe = staged.filter((path) => !unstaged.has(path));

for (const path of staged.filter((path) => unstaged.has(path))) {
  process.stderr.write(`oxfmt: skipping partially-staged file (has unstaged changes): ${path}\n`);
}
if (safe.length === 0) process.exit(0);

const inherit = { stdio: ["ignore", "inherit", "inherit"] };
const fmt = run("pnpm", ["exec", "oxfmt", "--", ...safe], inherit);
if (fmt.status === OXFMT_NO_TARGETS_EXIT) process.exit(0);
exitOnFailure(fmt);

// `-u` limits re-staging to index entries, so a tracked file under an ignored path (such as
// `.githooks/`) re-stages without `git add` refusing the ignored path.
exitOnFailure(run("git", ["add", "-u", "--", ...safe], inherit));
