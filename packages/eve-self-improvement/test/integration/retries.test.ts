import assert from "node:assert/strict";
import { test } from "node:test";
import { retryOutcomes } from "../../extension/lib/retries.js";
import type { Observation } from "../../extension/lib/types.js";
import { observation } from "./fixtures.js";

const attempt = (at: number, overrides: Partial<Observation> = {}) =>
  observation(at, {
    session: "session",
    turn: "turn",
    principal: "caller",
    fingerprint: "input",
    at,
    durationMs: 1,
    ...overrides,
  });

test("a degraded retry repeats the first failure and only the second failure recovers", () => {
  const first = attempt(10, { outcome: "failed" });
  const second = attempt(20, { degraded: true });
  const calls = [attempt(30), second, attempt(15, { fingerprint: "other" }), first];
  const { retried, recovered, repeatedFailures } = retryOutcomes(calls);
  assert.equal(retried.size, 2);
  assert.ok(retried.has(first) && retried.has(second));
  assert.equal(recovered.size, 1);
  assert.ok(recovered.has(second));
  assert.equal(repeatedFailures.size, 1);
  assert.ok(repeatedFailures.has(first));
});

test("retries require the same tool, session, turn, caller and nonempty fingerprint", () => {
  const first = attempt(10, { outcome: "failed" });
  const calls = [
    first,
    attempt(20, { target: "other" }),
    attempt(30, { session: "other" }),
    attempt(40, { turn: "other" }),
    attempt(50, { principal: "other" }),
    attempt(60, { fingerprint: "other" }),
    attempt(70, { kind: "turn" }),
    attempt(80, { fingerprint: undefined, outcome: "failed" }),
    attempt(90, { fingerprint: undefined }),
    attempt(100, { fingerprint: "", outcome: "failed" }),
    attempt(110, { fingerprint: "" }),
  ];
  assert.equal(retryOutcomes(calls).retried.size, 0);
});

test("uncertain or unexecuted attempts cannot bridge a failure to a later success", () => {
  for (const barrier of [
    attempt(20, { outcome: "rejected" }),
    attempt(20, { outcome: "abandoned" }),
    attempt(20, { outcome: "interrupted", degraded: true }),
    attempt(20, { durationMs: undefined }),
    attempt(20, { durationMs: 11 }),
  ]) {
    const calls = [attempt(10, { outcome: "failed" }), barrier, attempt(30)];
    assert.equal(retryOutcomes(calls).retried.size, 0);
  }
});

test("tied or overlapping attempts cannot receive or confer retry credit", () => {
  const last = attempt(60, { outcome: "failed" });
  const calls = [
    attempt(10, { outcome: "failed" }),
    attempt(20),
    attempt(21, { at: 20, outcome: "failed" }),
    attempt(30),
    attempt(40, { outcome: "failed" }),
    attempt(45),
    attempt(50, { outcome: "failed" }),
    attempt(55, { durationMs: 13 }),
    last,
    attempt(70),
  ];
  const { retried, recovered } = retryOutcomes(calls);
  assert.deepEqual([...retried], [last]);
  assert.ok(recovered.has(last));
});

test("a blocked repeat is not an execution and cannot hide the next real retry", () => {
  const first = attempt(10, { outcome: "failed" });
  const suppressed = attempt(15, { outcome: "failed", repeatBlocked: true });
  assert.equal(retryOutcomes([first, suppressed]).retried.size, 0);
  const result = retryOutcomes([first, suppressed, attempt(20)]);
  assert.deepEqual([...result.recovered], [first]);
  assert.equal(result.repeatedFailures.size, 0);
});

test("back-to-back executions can recover, but equal completion timestamps cannot establish order", () => {
  const failed = attempt(10, { outcome: "failed" });
  const retried = attempt(20, { durationMs: 10, outcome: "failed" });
  const result = retryOutcomes([attempt(30, { durationMs: 10 }), failed, retried]);
  assert.deepEqual([...result.repeatedFailures], [failed]);
  assert.deepEqual([...result.recovered], [retried]);
  const tied = attempt(10, { durationMs: 0 });
  for (const calls of [
    [tied, failed],
    [failed, tied],
  ]) {
    assert.equal(
      retryOutcomes([attempt(5, { outcome: "failed" }), ...calls, attempt(20)]).retried.size,
      0,
    );
  }
});

test("separates adjusted-input self-healing and later-turn human recovery from same-input retries", () => {
  const sameInput = attempt(10, { outcome: "failed", fingerprint: "a" });
  const adjusted = attempt(30, { outcome: "failed", fingerprint: "bad-flag" });
  const humanLater = attempt(50, {
    turn: "turn-1",
    outcome: "failed",
    fingerprint: "stuck",
  });
  const delegatedUnrecovered = attempt(60, {
    turn: "child-1",
    outcome: "failed",
    fingerprint: "child",
    delegated: { parent: "session", root: "session" },
  });
  const overlappingFail = attempt(70, {
    session: "session-overlap",
    turn: "turn-overlap",
    outcome: "failed",
    fingerprint: "ov-1",
  });
  const calls = [
    sameInput,
    attempt(20, { fingerprint: "a" }),
    adjusted,
    attempt(40, { fingerprint: "good-flag" }),
    humanLater,
    attempt(90, { turn: "turn-2", fingerprint: "fixed-after-human" }),
    delegatedUnrecovered,
    attempt(100, {
      turn: "child-2",
      fingerprint: "child-ok",
      delegated: { parent: "session", root: "session" },
    }),
    overlappingFail,
    attempt(75, {
      session: "session-overlap",
      turn: "turn-overlap",
      durationMs: 10,
      fingerprint: "ov-2",
    }),
  ];
  const result = retryOutcomes(calls);
  assert.deepEqual([...result.recovered], [sameInput]);
  assert.deepEqual([...result.selfHealedAdjusted], [adjusted]);
  assert.deepEqual([...result.recoveredAfterHuman], [humanLater]);
  assert.equal(result.selfHealedAdjusted.has(sameInput), false);
  assert.equal(result.selfHealedAdjusted.has(overlappingFail), false);
  assert.equal(result.recoveredAfterHuman.has(delegatedUnrecovered), false);
});

test("recovery sweep scales linearly-logarithmically on 50,000 calls and preserves zero-duration tie exclusions", () => {
  const zeroDurationTie = attempt(100, {
    session: "tie-session",
    turn: "t1",
    outcome: "failed",
    fingerprint: "f1",
  });
  const tieResult = retryOutcomes([
    zeroDurationTie,
    attempt(100, {
      session: "tie-session",
      turn: "t1",
      durationMs: 0,
      fingerprint: "f2",
    }),
    attempt(100, {
      session: "tie-session",
      turn: "t2",
      durationMs: 0,
      fingerprint: "f3",
    }),
  ]);
  assert.equal(tieResult.selfHealedAdjusted.size, 0);
  assert.equal(tieResult.recoveredAfterHuman.size, 0);

  const calls: Observation[] = [];
  for (let i = 0; i < 25_000; i++)
    calls.push(attempt(10 + i * 2, { turn: `ok-${i}`, fingerprint: `ok-${i}` }));
  for (let i = 0; i < 25_000; i++)
    calls.push(
      attempt(100_000 + i * 2, {
        turn: `fail-${i}`,
        fingerprint: `fail-${i}`,
        outcome: "failed",
      }),
    );
  const large = retryOutcomes(calls);
  assert.equal(large.selfHealedAdjusted.size, 0);
  assert.equal(large.recoveredAfterHuman.size, 0);
});
