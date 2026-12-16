#!/usr/bin/env node
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

const STARTED = performance.now();
const ROOT = path.resolve(import.meta.dirname, "..");
const PACKAGE = path.join(ROOT, "packages/eve");
const CATALOG = path.join(ROOT, "scripts/safety-mutations.d");
const CONFIG = path.join(ROOT, "scripts/safety-mutations.vitest.config.mjs");
const SOURCE_PREFIX = "packages/eve/src/";
const FIELDS = ["id", "invariant", "file", "find", "replace", "test", "filter"];
const TIMEOUT_MS = 120_000;

const USAGE = `Usage: node scripts/guard-safety-mutations.mjs [options]

Injects each pinned safety bug from scripts/safety-mutations.d into its module
in memory, runs the unit test that guards the invariant, and fails unless that
test fails. The worktree is never modified.

  --dry-run            validate the catalog only; run no tests
  --only <id>          run one mutation, named by its id or a unique prefix of it
  --concurrency <n>    run up to n mutations concurrently (default: min(6, CPUs))
  --no-baseline        skip proving the targeted tests pass without the mutation
  --verbose            print the first failure each mutation produced
`;

export function defaultConcurrency(parallelism = os.availableParallelism()) {
  return Math.max(1, Math.min(6, parallelism));
}

export function parseConcurrency(value) {
  if (!/^[1-9]\d*$/.test(value ?? "")) {
    throw new Error(`--concurrency must be a positive integer; got "${value ?? ""}".`);
  }
  return Number(value);
}

function count(haystack, needle) {
  return needle === "" ? 0 : haystack.split(needle).length - 1;
}

function isRepoPath(value, prefix) {
  return !value.includes("\\") && path.posix.normalize(value) === value && value.startsWith(prefix);
}

/**
 * Validates catalog entries without touching disk. `entries` are `{ name, text }` pairs in catalog
 * order; `readFile` returns the text of a repository-relative path, or undefined when it is
 * missing. Returns the parsed specs and one actionable message per violation.
 */
export function validateCatalog(entries, readFile) {
  const specs = [];
  const errors = [];
  const seen = new Set();
  for (const { name, text } of entries) {
    const fail = (reason) => errors.push(`${name}: ${reason}`);
    let spec;
    try {
      spec = JSON.parse(text);
    } catch (error) {
      fail(`is not valid JSON (${error.message}).`);
      continue;
    }
    if (typeof spec !== "object" || spec === null || Array.isArray(spec)) {
      fail("must be a JSON object.");
      continue;
    }
    const before = errors.length;
    for (const key of Object.keys(spec)) {
      if (!FIELDS.includes(key)) fail(`has unknown field "${key}". Fields: ${FIELDS.join(", ")}.`);
    }
    for (const field of FIELDS) {
      if (typeof spec[field] !== "string" || spec[field] === "") {
        fail(`"${field}" must be a non-empty string.`);
      }
    }
    if (errors.length > before) continue;

    const stem = name.replace(/\.json$/, "");
    if (spec.id !== stem) fail(`"id" is "${spec.id}" but must equal the file name stem "${stem}".`);
    if (seen.has(spec.id)) fail(`duplicate id "${spec.id}"; every mutation needs its own id.`);
    seen.add(spec.id);

    if (!isRepoPath(spec.file, SOURCE_PREFIX) || spec.file.endsWith(".test.ts")) {
      fail(`"file" must be a production module under ${SOURCE_PREFIX}; got "${spec.file}".`);
    } else {
      const source = readFile(spec.file);
      if (source === undefined) {
        fail(`"file" ${spec.file} does not exist.`);
      } else {
        const occurrences = count(source, spec.find);
        if (occurrences !== 1) {
          fail(
            `"find" must occur exactly once in ${spec.file} but occurs ${occurrences} times. Re-pin it to the current source.`,
          );
        }
      }
    }
    if (spec.replace === spec.find)
      fail('"replace" equals "find", so the mutation changes nothing.');

    const testPath = `packages/eve/${spec.test}`;
    if (
      !isRepoPath(testPath, "packages/eve/") ||
      !spec.test.endsWith(".test.ts") ||
      /\.(integration|scenario)\.test\.ts$/.test(spec.test)
    ) {
      fail(`"test" must be a unit test file relative to packages/eve; got "${spec.test}".`);
    } else if (readFile(testPath) === undefined) {
      fail(`"test" ${testPath} does not exist.`);
    }
    try {
      new RegExp(spec.filter);
    } catch (error) {
      fail(`"filter" is not a valid test-name pattern (${error.message}).`);
    }

    if (errors.length === before) specs.push(spec);
  }
  return { errors, specs };
}

/** Resolves `--only` against the catalog: an exact id, else the single id it prefixes. */
export function selectSpecs(specs, only) {
  if (only === undefined) return specs;
  const exact = specs.filter((spec) => spec.id === only);
  const matches = exact.length > 0 ? exact : specs.filter((spec) => spec.id.startsWith(only));
  if (matches.length === 1) return matches;
  const problem = matches.length === 0 ? "matches no mutation" : "is ambiguous";
  throw new Error(
    `--only "${only}" ${problem}. Valid ids:\n${specs.map((spec) => `  ${spec.id}`).join("\n")}`,
  );
}

/**
 * Decides what one mutated run proves. `run` is `{ exitCode, timedOut, applied, report }`, where
 * `report` lists the tests that ran as `{ name, status }` plus file-level `errors`; `baseline` is
 * the set of test names that passed unmutated, or undefined when the baseline was skipped.
 */
export function classifyMutationRun(run, baseline) {
  const error = (reason) => ({ reason, result: "error" });
  if (run.timedOut) return error(`timed out after ${TIMEOUT_MS / 1000}s`);
  if (run.report === undefined) {
    return error(`vitest wrote no report (exit ${run.exitCode}): ${run.stderr ?? ""}`.trimEnd());
  }
  if (!run.applied) {
    return error(run.report.errors[0] ?? "the mutated module was never loaded by the test");
  }
  const ran = run.report.tests.filter((test) => test.status !== "skipped");
  const failed = ran.filter((test) => test.status === "failed");
  if (ran.length === 0) {
    return error(run.report.errors[0] ?? "the filter selected no test");
  }
  if (run.exitCode === 0) {
    return { reason: `${ran.length} targeted test(s) still pass`, result: "SURVIVED" };
  }
  if (failed.length === 0) {
    return error(run.report.errors[0] ?? `vitest exited ${run.exitCode} without a failing test`);
  }
  const unproven = failed.find((test) => baseline !== undefined && !baseline.has(test.name));
  if (unproven !== undefined) {
    return error(`"${unproven.name}" failed but did not pass in the baseline run`);
  }
  return { reason: failed[0].message, result: "caught" };
}

function loadCatalog() {
  const entries = fs
    .readdirSync(CATALOG)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ name, text: fs.readFileSync(path.join(CATALOG, name), "utf8") }));
  const cache = new Map();
  const readFile = (file) => {
    if (!cache.has(file)) {
      const absolute = path.join(ROOT, file);
      cache.set(file, fs.existsSync(absolute) ? fs.readFileSync(absolute, "utf8") : undefined);
    }
    return cache.get(file);
  };
  return { entries, ...validateCatalog(entries, readFile) };
}

function vitestBin() {
  const require = createRequire(path.join(PACKAGE, "package.json"));
  const manifest = require.resolve("vitest/package.json");
  return path.join(path.dirname(manifest), require(manifest).bin.vitest);
}

function readReport(file) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
  const tests = [];
  const errors = [];
  for (const suite of parsed.testResults ?? []) {
    if (typeof suite.message === "string" && suite.message !== "") {
      const lines = stripVTControlCharacters(suite.message).split(/\s*\n\s*/);
      errors.push(lines.filter(Boolean).slice(0, 2).join(" "));
    }
    for (const assertion of suite.assertionResults ?? []) {
      tests.push({
        file: suite.name,
        message: firstLine(assertion.failureMessages?.[0] ?? ""),
        name: assertion.fullName,
        status:
          assertion.status === "passed" || assertion.status === "failed"
            ? assertion.status
            : "skipped",
      });
    }
  }
  return { errors, tests };
}

function firstLine(text) {
  return stripVTControlCharacters(text).split("\n", 1)[0].trim();
}

function runVitest(scratch, label, tests, pattern, mutation, extraArgs = [], cacheDir = undefined) {
  const outputFile = path.join(scratch, `${label}.json`);
  const env = { ...process.env };
  delete env.EVE_SAFETY_MUTATION;
  delete env.EVE_SAFETY_MUTATION_CACHE_DIR;
  if (cacheDir !== undefined) env.EVE_SAFETY_MUTATION_CACHE_DIR = cacheDir;
  if (mutation !== undefined) env.EVE_SAFETY_MUTATION = JSON.stringify(mutation);
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [
        vitestBin(),
        "run",
        "--config",
        CONFIG,
        ...extraArgs,
        ...tests,
        "-t",
        pattern,
        "--reporter=json",
        `--outputFile=${outputFile}`,
      ],
      { cwd: PACKAGE, env, stdio: ["ignore", "ignore", "pipe"] },
    );
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-2000);
    });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);
    const stop = () => child.kill("SIGKILL");
    process.once("exit", stop);
    child.once("error", reject);
    child.once("close", (exitCode) => {
      clearTimeout(timer);
      process.off("exit", stop);
      resolve({
        durationMs: performance.now() - started,
        exitCode,
        report: timedOut ? undefined : readReport(outputFile),
        stderr: stderr.trim().split("\n").at(-1),
        timedOut,
      });
    });
  });
}

async function runBaseline(scratch, specs, cacheDir) {
  const run = await runVitest(
    scratch,
    "baseline",
    [...new Set(specs.map((spec) => spec.test))],
    specs.map((spec) => `(?:${spec.filter})`).join("|"),
    undefined,
    [],
    cacheDir,
  );
  const passing = new Map();
  for (const spec of specs) {
    const filter = new RegExp(spec.filter);
    const file = path.join(PACKAGE, spec.test);
    const selected = (run.report?.tests ?? []).filter(
      (test) => test.status !== "skipped" && test.file === file && filter.test(test.name),
    );
    const broken = selected.find((test) => test.status === "failed");
    if (run.timedOut) {
      passing.set(spec.id, { reason: `baseline timed out after ${TIMEOUT_MS / 1000}s` });
    } else if (run.report === undefined) {
      passing.set(spec.id, {
        reason: `baseline wrote no report (exit ${run.exitCode}): ${run.stderr ?? ""}`.trimEnd(),
      });
    } else if (selected.length === 0) {
      passing.set(spec.id, {
        reason: run.report.errors[0] ?? "the filter selected no test in the baseline run",
      });
    } else if (broken !== undefined) {
      passing.set(spec.id, { reason: `"${broken.name}" fails without the mutation` });
    } else {
      passing.set(spec.id, { names: new Set(selected.map((test) => test.name)) });
    }
  }
  return { durationMs: run.durationMs, passing };
}

async function runMutation(scratch, spec, baseline, cacheDir) {
  if (baseline?.reason !== undefined) {
    return { durationMs: 0, reason: baseline.reason, result: "error" };
  }
  const marker = path.join(scratch, `${spec.id}.applied`);
  const run = await runVitest(
    scratch,
    spec.id,
    [spec.test],
    spec.filter,
    {
      file: spec.file,
      find: spec.find,
      id: spec.id,
      marker,
      replace: spec.replace,
      test: spec.test,
    },
    ["--maxWorkers=1"],
    cacheDir,
  );
  return {
    durationMs: run.durationMs,
    ...classifyMutationRun({ ...run, applied: fs.existsSync(marker) }, baseline?.names),
  };
}

function seconds(ms) {
  return `${(ms / 1000).toFixed(1)}s`;
}

function tableOf(specs) {
  const cells = (spec) => [spec.id, spec.file.slice("packages/eve/".length), spec.test];
  const header = ["id", "target", "test", "result", "duration"];
  const widths = header.map((title, column) =>
    Math.max(title.length, ...specs.map((spec) => (cells(spec)[column] ?? "SURVIVED").length)),
  );
  const print = (row) =>
    console.log(
      row
        .map((cell, column) => cell.padEnd(widths[column]))
        .join("  ")
        .trimEnd(),
    );
  print(header);
  print(widths.map((width) => "-".repeat(width)));
  return (spec, outcome) => print([...cells(spec), outcome.result, seconds(outcome.durationMs)]);
}

function parseArgs(argv) {
  const options = {
    baseline: true,
    concurrency: defaultConcurrency(),
    dryRun: false,
    only: undefined,
    verbose: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--no-baseline") options.baseline = false;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--concurrency") {
      options.concurrency = parseConcurrency(argv[(index += 1)]);
    } else if (arg.startsWith("--concurrency=")) {
      options.concurrency = parseConcurrency(arg.slice("--concurrency=".length));
    } else if (arg === "--only") {
      options.only = argv[(index += 1)];
      if (options.only === undefined) throw new Error("--only needs a mutation id or id prefix.");
    } else if (arg.startsWith("--only=")) options.only = arg.slice("--only=".length);
    else if (arg === "--help" || arg === "-h") options.help = true;
    else throw new Error(`Unknown argument "${arg}".\n\n${USAGE}`);
  }
  return options;
}

export async function runWithConcurrency(items, concurrency, worker) {
  const results = Array.from({ length: items.length });
  let nextIndex = 0;
  const runWorker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index], index);
    }
  };
  const workers = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: workers }, runWorker));
  return results;
}

async function main(argv) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return 0;
  }
  const catalog = loadCatalog();
  if (catalog.entries.length === 0) catalog.errors.push("no *.json mutation specs found.");
  if (catalog.errors.length > 0) {
    console.error(
      `guard-safety-mutations: invalid catalog in ${path.relative(ROOT, CATALOG)}\n` +
        catalog.errors.map((error) => `  - ${error}`).join("\n"),
    );
    return 1;
  }
  const specs = selectSpecs(catalog.specs, options.only);

  if (options.dryRun) {
    const width = Math.max(...specs.map((spec) => spec.id.length));
    for (const spec of specs) console.log(`ok  ${spec.id.padEnd(width)}  ${spec.file}`);
    const elapsed = (performance.now() - STARTED).toFixed(1);
    console.log(`${specs.length} / ${specs.length} find patterns match (${elapsed} ms)`);
    return 0;
  }

  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "eve-safety-mutations-"));
  process.once("exit", () => fs.rmSync(scratch, { force: true, recursive: true }));
  process.once("SIGINT", () => process.exit(130));
  process.once("SIGTERM", () => process.exit(143));

  const started = performance.now();
  const cacheDir = options.baseline ? path.join(scratch, "vitest-cache") : undefined;
  let baseline;
  if (options.baseline) {
    baseline = await runBaseline(scratch, specs, cacheDir);
    const proven = specs.filter((spec) => baseline.passing.get(spec.id).names !== undefined);
    console.log(
      `baseline: the targeted tests of ${proven.length} / ${specs.length} mutations pass unmutated (${seconds(baseline.durationMs)})`,
    );
  }

  console.log("");
  const printRow = tableOf(specs);
  const outcomes = await runWithConcurrency(specs, options.concurrency, async (spec) => {
    const outcome = await runMutation(scratch, spec, baseline?.passing.get(spec.id), cacheDir);
    printRow(spec, outcome);
    return { outcome, spec };
  });
  const explained = outcomes.filter(
    ({ outcome }) => outcome.result !== "caught" || options.verbose,
  );
  if (explained.length > 0) console.log("");
  for (const { outcome, spec } of explained) {
    console.log(`${spec.id}: ${outcome.result}: ${outcome.reason}`);
    if (outcome.result === "SURVIVED") {
      console.log(`  No targeted test fails when this invariant breaks: ${spec.invariant}`);
      console.log(`  Ran: ${spec.test} -t ${JSON.stringify(spec.filter)}`);
    }
  }
  const caught = outcomes.filter(({ outcome }) => outcome.result === "caught").length;
  console.log(
    `\n${caught} / ${specs.length} safety mutations caught in ${seconds(performance.now() - started)}`,
  );
  return caught === specs.length ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(`guard-safety-mutations: ${error.message}`);
    process.exitCode = 1;
  }
}
