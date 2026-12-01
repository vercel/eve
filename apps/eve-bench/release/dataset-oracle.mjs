#!/usr/bin/env node
// Plans the dataset oracle check: every task of each dataset a change can affect, one matrix
// entry per task so each reference solution runs on its own runner and disk.
//
//   BASE=<sha> node release/dataset-oracle.mjs      datasets changed since BASE
//   DATASET=<name> node release/dataset-oracle.mjs  one dataset, whatever changed
//
// Prints `trials=<json>` for $GITHUB_OUTPUT.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { datasetTaskNames } from "../src/core/dataset.ts";

/** A GitHub Actions matrix holds at most 256 jobs. */
const MAX_TRIALS = 256;

/** Upstream catalog locks that contain unverified tasks; gated by cohorts unless dispatched directly. */
const UPSTREAM_CATALOG_LOCKS = new Set(["terminal-bench"]);

/** Datasets whose checked-in tasks do not ship `solution/solve.sh` reference solutions yet. */
const NO_ORACLE_DATASETS = new Set(["authoring"]);

/**
 * Tasks of the datasets `changed` paths affect: a lock itself, a checked-in task package under a
 * path source, or a correction's replacement file. Agent-owned datasets need the caller's
 * checkout, so they are not planned here.
 */
export function planOracleTrials(locks, changed, options = {}) {
  const { root } = options;
  const affects = (lock, path) =>
    lock.file === path ||
    lock.sources.some(
      (source) =>
        (source.kind === "path" &&
          (path.startsWith(`${source.dir}/_shared/`) ||
            source.tasks.some((task) => path.startsWith(`${source.dir}/${task}/`)))) ||
        (source.corrections ?? []).some((correction) =>
          Object.values(correction.files).some((file) => file.replacement === path),
        ),
    );
  const hasOracleSolution = (lock, task) => {
    if (!root || !NO_ORACLE_DATASETS.has(lock.name)) return true;
    for (const source of lock.sources) {
      if (source.kind === "path" && source.tasks.includes(task)) {
        return existsSync(join(root, source.dir, task, "solution", "solve.sh"));
      }
    }
    return true;
  };
  return locks
    .filter((lock) => !lock.sources.some((source) => source.kind === "agent"))
    .filter((lock) => changed.some((path) => affects(lock, path)))
    .flatMap((lock) =>
      datasetTaskNames(lock)
        .filter((task) => hasOracleSolution(lock, task))
        .map((task) => ({ dataset: lock.name, task })),
    );
}

function readLocks(root) {
  return readdirSync(join(root, "datasets"))
    .filter((name) => name.endsWith(".json"))
    .map((name) => ({
      file: `datasets/${name}`,
      ...JSON.parse(readFileSync(join(root, "datasets", name), "utf8")),
    }));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const locks = readLocks(root);
  const { BASE: base, DATASET: dataset } = process.env;
  let trials;
  if (dataset) {
    const lock = locks.find((candidate) => candidate.name === dataset);
    if (!lock)
      throw new Error(`unknown dataset ${dataset}; known: ${locks.map((l) => l.name).join(", ")}`);
    trials = planOracleTrials([lock], [lock.file], { root });
  } else {
    if (!base)
      throw new Error("set BASE to the commit to diff against, or DATASET to one dataset name");
    const changed = execFileSync(
      "git",
      ["-C", root, "diff", "--name-only", "--relative", base, "HEAD"],
      { encoding: "utf8" },
    )
      .split("\n")
      .filter(Boolean);
    const prLocks = locks.filter((lock) => !UPSTREAM_CATALOG_LOCKS.has(lock.name));
    trials = planOracleTrials(prLocks, changed, { root });
  }
  if (trials.length > MAX_TRIALS) {
    throw new Error(
      `${trials.length} oracle trials exceed the ${MAX_TRIALS}-job matrix limit; run the affected datasets with DATASET instead`,
    );
  }
  process.stdout.write(`trials=${JSON.stringify(trials)}\n`);
}
