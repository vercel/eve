import { test } from "node:test";
import assert from "node:assert/strict";
import { nextAction, reportStatusFor } from "../../extension/lib/cycle/decide.js";
import { candidate } from "./fixtures.js";

test("nextAction resolves resume, step, and review transitions consistently", () => {
  assert.equal(nextAction({ status: "analyzing" }, { kind: "resume" }), "analyze");
  assert.equal(nextAction({ status: "coding" }, { kind: "resume" }), "code");
  assert.equal(nextAction({ status: "review" }, { kind: "resume" }), "code");
  assert.equal(
    nextAction({ status: "review", candidate: candidate() }, { kind: "resume" }),
    "wait",
  );
  assert.equal(
    nextAction({ status: "blocked", candidate: candidate() }, { kind: "resume" }),
    "wait",
  );

  assert.equal(nextAction({ status: "analyzing" }), "analyze");
  assert.equal(nextAction({ status: "coding" }), "code");
  assert.equal(nextAction({ status: "review" }), "wait");
  assert.equal(nextAction({ status: "monitoring" }), "wait");

  assert.equal(nextAction({ status: "coding" }, { kind: "review", decision: "fix" }), "code");
  assert.equal(nextAction({ status: "blocked" }, { kind: "review", decision: "fix" }), "done");
  assert.equal(nextAction({ status: "review" }, { kind: "review", decision: "wait" }), "done");
  assert.equal(nextAction({ status: "review" }, { kind: "review", decision: "accept" }), "wait");
});

test("reportStatusFor derives typed statuses for experiments and non-selection outcomes", () => {
  assert.equal(reportStatusFor(null), "no-change");
  assert.equal(reportStatusFor(undefined), "no-change");
  assert.equal(reportStatusFor({ status: "shipped" }), "shipped");
  assert.equal(reportStatusFor({ status: "rolled-back" }), "rolled-back");

  assert.equal(
    reportStatusFor(null, {
      kind: "no-selection",
      evidence: { complete: false, observationsComplete: true },
      findingsCount: 2,
    }),
    "insufficient-evidence",
  );
  assert.equal(
    reportStatusFor(null, {
      kind: "no-selection",
      evidence: { complete: true, observationsComplete: false },
      findingsCount: 0,
    }),
    "insufficient-evidence",
  );
  assert.equal(
    reportStatusFor(null, {
      kind: "no-selection",
      evidence: { complete: true, observationsComplete: false },
      findingsCount: 1,
    }),
    "no-findings",
  );
  assert.equal(
    reportStatusFor(null, {
      kind: "no-selection",
      evidence: { complete: true, observationsComplete: true },
      findingsCount: 0,
    }),
    "no-findings",
  );

  for (const kind of [
    "already-running",
    "recovery-blocked",
    "setup-blocked",
    "revert-blocked",
    "interrupted",
  ] as const) {
    assert.equal(reportStatusFor({ status: "review" }, { kind }), kind);
  }
});
