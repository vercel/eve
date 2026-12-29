import assert from "node:assert/strict";
import { test } from "node:test";
import { correctionAttribution, correctionOutcomes } from "../../extension/lib/analyze.js";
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

test("correctionAttribution links corrected root turns to tools, failures, revisions, transcripts and baseline", () => {
  const revA = "111111111111aaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const revB = "222222222222bbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const current: Observation[] = [
    turn(1, {
      session: "PRIVATE-s1",
      turn: "t1",
      principal: "PRIVATE-p1",
      revision: revA,
      transcript: "missed_intent",
    }),
    observation(101, {
      session: "PRIVATE-s1",
      turn: "t1",
      principal: "PRIVATE-p1",
      target: "read_slack_message",
      outcome: "completed",
      degraded: true,
      attributes: { failure: "read_slack_message:other", errorCategory: "unavailable" },
    }),
    observation(102, {
      session: "PRIVATE-s1",
      turn: "t1",
      principal: "PRIVATE-p1",
      target: "slack",
    }),
    feedback(1, {
      session: "PRIVATE-s1",
      turn: "t1",
      principal: "PRIVATE-p1",
      target: "read_slack_message",
    }),
    turn(2, {
      session: "PRIVATE-s2",
      turn: "t2",
      principal: "PRIVATE-p2",
      outcome: "failed",
      revision: revA,
      error: { code: "MODEL_CALL_FAILED" },
      transcript: "PRIVATE-injected-label" as never,
    }),
    observation(201, {
      session: "PRIVATE-s2",
      turn: "t2",
      principal: "PRIVATE-p2",
      target: "read_slack_message",
      outcome: "failed",
      error: { code: "TIMEOUT" },
    }),
    observation(202, {
      session: "PRIVATE-s2",
      turn: "t2",
      principal: "PRIVATE-p2",
      target: "delegated_tool",
      outcome: "failed",
      delegated: { parent: "PRIVATE-s2", root: "PRIVATE-s2" },
    }),
    feedback(2, {
      session: "PRIVATE-s2",
      turn: "t2",
      principal: "PRIVATE-p2",
      target: "agent",
    }),
    turn(3, {
      session: "PRIVATE-s3",
      turn: "t3",
      principal: "PRIVATE-p3",
      revision: revB,
      transcript: "none",
    }),
    observation(301, {
      session: "PRIVATE-s3",
      turn: "t3",
      principal: "PRIVATE-p3",
      target: "slack",
    }),
    turn(4, {
      session: "PRIVATE-s4",
      turn: "t4",
      principal: "PRIVATE-p4",
      revision: revA,
    }),
    observation(401, {
      session: "PRIVATE-s4",
      turn: "t4",
      principal: "PRIVATE-p4",
      target: "slack",
    }),
  ];
  const prior: Observation[] = [
    turn(10, { session: "b1", turn: "bt1", principal: "bp1", revision: revB }),
    turn(11, { session: "b2", turn: "bt2", principal: "bp2", revision: revB }),
    feedback(10, { session: "b1", turn: "bt1", principal: "bp1" }),
  ];

  const detail = correctionAttribution(current, "agent", prior);
  assert.deepEqual(detail, {
    turns: 2,
    sessions: 2,
    principals: 2,
    concentration: { topSessionShare: 0.5, topPrincipalShare: 0.5 },
    outcomes: { completed: 1, failed: 1, cancelled: 0, unknown: 0 },
    revisions: [{ revision: "111111111111", turns: 3, corrections: 2, principals: 2 }],
    tools: [
      { target: "read_slack_message", turns: 2, failedTurns: 2, principals: 2, totalTurns: 2 },
      { target: "slack", turns: 1, failedTurns: 0, principals: 1, totalTurns: 3 },
    ],
    failures: [
      { key: "read_slack_message:unavailable", turns: 1, principals: 1 },
      { key: "agent:MODEL_CALL_FAILED", turns: 1, principals: 1 },
      { key: "read_slack_message:TIMEOUT", turns: 1, principals: 1 },
    ],
    transcripts: { missed_intent: 1, unavailable: 1 },
    targets: [
      { target: "read_slack_message", turns: 1 },
      { target: "agent", turns: 1 },
    ],
    baseline: { turns: 2, corrections: 1, principals: 1 },
  });
  assert.ok(!JSON.stringify(detail).includes("PRIVATE"));
  assert.ok(!JSON.stringify(detail).includes("delegated_tool"));
});
