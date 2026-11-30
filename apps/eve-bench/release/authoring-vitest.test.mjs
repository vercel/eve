import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { parseVitestReport, scoreGraderResults } from "../graders/authoring-vitest.mjs";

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
