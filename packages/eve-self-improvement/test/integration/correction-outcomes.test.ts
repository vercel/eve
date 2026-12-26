import assert from "node:assert/strict";
import { test } from "node:test";
import { correctionOutcomes } from "../../extension/lib/analyze.js";
import type { Observation } from "../../extension/lib/types.js";
import { observation } from "./fixtures.js";

const feedback = (id: number, overrides: Partial<Observation> = {}) =>
  observation(id, {
    kind: "feedback",
    target: "agent",
    feedback: "correction",
    confidence: 0.8,
    outcome: undefined,
    ...overrides,
  });
const turn = (id: number, overrides: Partial<Observation> = {}) =>
  observation(id, { id: `execution-${id}`, kind: "turn", target: "agent", ...overrides });

test("counts each corrected turn once across targets and repeated reports", () => {
  const counts = correctionOutcomes([
    turn(1),
    feedback(1),
    feedback(1, { id: "second-report", target: "search", feedback: "failure" }),
    turn(1, { id: "duplicate-settlement" }),
    feedback(2, { target: "send_file", feedback: "failure" }),
    turn(2, { outcome: "cancelled" }),
    turn(3, { outcome: "failed" }),
    feedback(3),
    turn(4),
    feedback(4, { feedback: "failure", confidence: 1 }),
    turn(5),
  ]);
  assert.deepEqual(counts, { completed: 2, failed: 1, cancelled: 1, unknown: 0 });
});

test("only an exact root agent turn can supply the execution outcome", () => {
  const counts = correctionOutcomes([
    feedback(1),
    turn(1, { session: "other" }),
    feedback(2),
    turn(2, { turn: "other" }),
    feedback(3),
    turn(3, { principal: "other" }),
    feedback(4),
    turn(4, { kind: "tool" }),
    feedback(5),
    turn(5, { target: "other" }),
    feedback(6),
    turn(6, { delegated: { parent: "parent", root: "root" } }),
    feedback(7),
  ]);
  assert.deepEqual(counts, { completed: 0, failed: 0, cancelled: 0, unknown: 7 });
});

test("missing, unsupported and conflicting outcomes stay unknown and private", () => {
  const counts = correctionOutcomes([
    feedback(1),
    turn(1, { outcome: undefined }),
    feedback(2),
    turn(2, { outcome: "private-status" }),
    feedback(3),
    turn(3),
    turn(3, { id: "conflict", outcome: "failed" }),
    turn(3, { id: "replay" }),
  ]);
  assert.deepEqual(counts, { completed: 0, failed: 0, cancelled: 0, unknown: 3 });
});

test("omits the aggregate without high-confidence explicit negative root feedback", () => {
  const counts = correctionOutcomes([
    turn(1, { transcript: "missed_intent" }),
    feedback(1, { feedback: "success" }),
    feedback(2, { confidence: 0.79 }),
    feedback(3, { confidence: undefined }),
    feedback(4, { delegated: { parent: "parent", root: "root" } }),
  ]);
  assert.equal(counts, undefined);
});
