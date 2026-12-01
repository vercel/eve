import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { eveInstallSpec } from "../datasets/authoring/_shared/bootstrap.mjs";
import {
  parseVitestReport,
  runAuthoringGrader,
  scoreGraderResults,
} from "../graders/authoring-vitest.mjs";

test("eveInstallSpec prefixes eve@ only for bare semver and dist-tag specs", () => {
  assert.equal(eveInstallSpec("1.6.0"), "eve@1.6.0");
  assert.equal(eveInstallSpec("latest"), "eve@latest");
  assert.equal(eveInstallSpec("eve@1.6.0"), "eve@1.6.0");
  assert.equal(eveInstallSpec("file:/tmp/eve-subject/eve.tgz"), "file:/tmp/eve-subject/eve.tgz");
  assert.equal(
    eveInstallSpec("https://pkg.eve.dev/main/eve.tgz"),
    "https://pkg.eve.dev/main/eve.tgz",
  );
});

test("authoring Vitest grader computes exact full-pass and partial-credit rewards", () => {
  assert.deepEqual(
    scoreGraderResults({
      vitestPassed: 3,
      vitestTotal: 3,
      scripts: [
        { script: "typecheck", passed: true },
        { script: "build", passed: true },
      ],
    }),
    { reward: 1, passed: 5, total: 5 },
  );
  assert.deepEqual(
    scoreGraderResults({
      vitestPassed: 9,
      vitestTotal: 13,
      scripts: [],
    }),
    { reward: 0.692, passed: 9, total: 13 },
  );
  assert.deepEqual(
    scoreGraderResults({
      vitestPassed: 0,
      vitestTotal: 0,
      scripts: [{ script: "typecheck", passed: true }],
    }),
    { reward: 0, passed: 1, total: 1 },
  );
});

test("parseVitestReport extracts counts and failure feedback from Vitest JSON", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "eve-vitest-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const reportPath = join(dir, "vitest.json");
  writeFileSync(
    reportPath,
    JSON.stringify({
      numTotalTests: 3,
      numPassedTests: 2,
      testResults: [
        {
          name: "EVAL.ts",
          status: "failed",
          assertionResults: [
            { fullName: "builds cleanly", status: "passed", failureMessages: [] },
            { fullName: "creates tool", status: "passed", failureMessages: [] },
            {
              fullName: "requires approval",
              status: "failed",
              failureMessages: ["expected false to be true"],
            },
          ],
        },
      ],
    }),
  );
  const parsed = parseVitestReport(reportPath);
  assert.equal(parsed.passed, 2);
  assert.equal(parsed.total, 3);
  assert.equal(parsed.failures.length, 1);
  assert.match(parsed.failures[0], /FAIL requires approval: expected false to be true/u);
});

test("runAuthoringGrader stages EVAL.ts with a Vitest-discoverable test filename and scores partial credit", (t) => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const workspaceVitest = join(repoRoot, "packages", "eve", "node_modules", ".bin", "vitest");
  if (!existsSync(workspaceVitest)) return;

  const dir = mkdtempSync(join(tmpdir(), "eve-vitest-run-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workdir = join(dir, "work");
  const verifierDir = join(dir, "verifier");
  mkdirSync(join(workdir, "node_modules", ".bin"), { recursive: true });
  symlinkSync(workspaceVitest, join(workdir, "node_modules", ".bin", "vitest"));
  const evalFile = join(dir, "EVAL.ts");
  mkdirSync(join(dir, "support"));
  writeFileSync(join(dir, "support/math.ts"), "export const sum = 1 + 1;\n");
  writeFileSync(
    evalFile,
    [
      'import { expect, test } from "vitest";',
      'import { sum } from "./support/math";',
      'test("passes", () => { expect(sum).toBe(2); });',
      'test("fails", () => { expect(1 + 1).toBe(3); });',
      "",
    ].join("\n"),
  );

  const result = runAuthoringGrader({
    evalPath: evalFile,
    verifierDir,
    workdir,
    requireScripts: [],
  });
  assert.equal(result.passed, 1);
  assert.equal(result.total, 2);
  assert.equal(result.reward, 0.5);
  assert.equal(readFileSync(join(verifierDir, "reward.txt"), "utf8").trim(), "0.5");
  assert.equal(existsSync(join(workdir, ".eve-bench-eval")), false);
});
