#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const DEFAULT_SCRIPT_TIMEOUT_SEC = 180;
const DEFAULT_VITEST_TIMEOUT_SEC = 300;
const STAGED_EVAL_REL = ".eve-bench-eval/eval.test.ts";

export function scoreGraderResults({ vitestPassed, vitestTotal, scripts }) {
  const scriptTotal = scripts.length;
  const scriptPassed = scripts.filter((entry) => entry.passed).length;
  const passed = vitestPassed + scriptPassed;
  const total = vitestTotal + scriptTotal;
  const reward =
    vitestTotal === 0 || total === 0
      ? 0
      : passed === total
        ? 1
        : Math.round((passed / total) * 1000) / 1000;
  return { reward, passed, total };
}

export function parseVitestReport(reportPath) {
  if (!existsSync(reportPath)) {
    return { passed: 0, total: 0, failures: ["Vitest did not produce a JSON report."] };
  }
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const passed = Number(report.numPassedTests ?? 0);
  const total = Number(report.numTotalTests ?? 0);
  const failures = [];
  for (const suite of report.testResults ?? []) {
    for (const assertion of suite.assertionResults ?? []) {
      if (assertion.status === "failed") {
        const message = (assertion.failureMessages ?? []).join("\n").trim().slice(0, 600);
        failures.push(
          `FAIL ${assertion.fullName ?? assertion.title}${message ? `: ${message}` : ""}`,
        );
      }
    }
    if (
      suite.status === "failed" &&
      (!suite.assertionResults || suite.assertionResults.length === 0)
    ) {
      failures.push(
        `SUITE ERROR ${suite.name ?? "EVAL.ts"}: ${(suite.message ?? "").trim().slice(0, 600)}`,
      );
    }
  }
  return { passed, total, failures };
}

export function runAuthoringGrader({
  evalPath = "/tests/EVAL.ts",
  verifierDir = "/logs/verifier",
  workdir = process.cwd(),
  requireScripts = [],
  vitestTimeoutMs = DEFAULT_VITEST_TIMEOUT_SEC * 1000,
  scriptTimeoutMs = DEFAULT_SCRIPT_TIMEOUT_SEC * 1000,
}) {
  const absWorkdir = resolve(workdir);
  const absVerifierDir = resolve(verifierDir);
  mkdirSync(absVerifierDir, { recursive: true });

  const stageDir = join(absWorkdir, ".eve-bench-eval");
  const stagedEval = join(absWorkdir, STAGED_EVAL_REL);
  const vitestJsonPath = join(absVerifierDir, "vitest.json");
  const vitestLogPath = join(absVerifierDir, "vitest.log");
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });

  let vitestSummary;
  try {
    cpSync(evalPath, stagedEval);
    const localVitest = join(absWorkdir, "node_modules", ".bin", "vitest");
    const cmd = existsSync(localVitest) ? localVitest : "npx";
    const args = existsSync(localVitest)
      ? [
          "run",
          "--reporter=verbose",
          "--reporter=json",
          `--outputFile=${vitestJsonPath}`,
          STAGED_EVAL_REL,
        ]
      : [
          "--no-install",
          "vitest",
          "run",
          "--reporter=verbose",
          "--reporter=json",
          `--outputFile=${vitestJsonPath}`,
          STAGED_EVAL_REL,
        ];
    const run = spawnSync(cmd, args, {
      cwd: absWorkdir,
      encoding: "utf8",
      timeout: vitestTimeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    const combined = `${run.stdout ?? ""}\n${run.stderr ?? ""}`.trim();
    writeFileSync(vitestLogPath, `${combined}\n`);
    vitestSummary = parseVitestReport(vitestJsonPath);
    if (vitestSummary.total === 0 && run.error) {
      vitestSummary.failures.push(`Vitest launch error: ${run.error.message}`);
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  const scripts = [];
  const failures = [...vitestSummary.failures];
  for (const script of requireScripts) {
    const run = spawnSync("npm", ["run", script], {
      cwd: absWorkdir,
      encoding: "utf8",
      timeout: scriptTimeoutMs,
      maxBuffer: 16 * 1024 * 1024,
    });
    const passed = run.status === 0;
    scripts.push({ script, passed, exitCode: run.status });
    if (!passed) {
      const tail = `${run.stdout ?? ""}\n${run.stderr ?? ""}`.trim().slice(-600);
      failures.push(`SCRIPT ${script} failed (exit ${run.status ?? "timeout"}): ${tail}`);
    }
  }

  const { reward, passed, total } = scoreGraderResults({
    vitestPassed: vitestSummary.passed,
    vitestTotal: vitestSummary.total,
    scripts,
  });

  writeFileSync(join(absVerifierDir, "reward.txt"), `${reward}\n`);
  writeFileSync(
    join(absVerifierDir, "reward.json"),
    `${JSON.stringify(
      {
        reward,
        passed,
        total,
        vitest: { passed: vitestSummary.passed, total: vitestSummary.total },
        scripts,
      },
      null,
      2,
    )}\n`,
  );
  if (failures.length > 0) {
    writeFileSync(join(absVerifierDir, "feedback.txt"), `${failures.join("\n\n")}\n`);
  }
  return { reward, passed, total, failures };
}

function parsePositiveSeconds(raw, flag) {
  const seconds = Number(raw);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`${flag} must be a positive number of seconds; got ${JSON.stringify(raw)}.`);
  }
  return Math.round(seconds * 1000);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      eval: { type: "string", default: "/tests/EVAL.ts" },
      "verifier-dir": { type: "string", default: "/logs/verifier" },
      workdir: { type: "string", default: process.cwd() },
      "require-scripts": { type: "string", default: "" },
      "vitest-timeout": { type: "string", default: String(DEFAULT_VITEST_TIMEOUT_SEC) },
      "script-timeout": { type: "string", default: String(DEFAULT_SCRIPT_TIMEOUT_SEC) },
    },
    strict: true,
  });
  const requireScripts = values["require-scripts"]
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  runAuthoringGrader({
    evalPath: values.eval,
    verifierDir: values["verifier-dir"],
    workdir: values.workdir,
    requireScripts,
    vitestTimeoutMs: parsePositiveSeconds(values["vitest-timeout"], "--vitest-timeout"),
    scriptTimeoutMs: parsePositiveSeconds(values["script-timeout"], "--script-timeout"),
  });
}
