import assert from "node:assert/strict";
import { test } from "node:test";

import { expectCacheReuse } from "../src/cache-checks.ts";

function makeTurn(runs) {
  return {
    events: runs.map((usage, index) => ({
      type: "usage.recorded",
      data: {
        kind: "model",
        owner: { runId: `run-${index}` },
        usage,
      },
    })),
  };
}

function runChecks(turn, options) {
  const checks = [];
  const ctx = {
    log() {},
    check(value, matcher) {
      const result = matcher.evaluate(value);
      const score = typeof result === "number" ? result : result.score;
      checks.push({
        name: matcher.name,
        pass: score === 1,
        message: typeof result === "number" ? undefined : result.message,
      });
    },
  };
  expectCacheReuse(ctx, [turn], options);
  return checks;
}

test("accepts 128-token block-aligned cache reads as full hits", () => {
  const turn = makeTurn([
    { inputTokens: 4_200, cacheReadTokens: 0 },
    { inputTokens: 4_500, cacheReadTokens: 4_096 },
  ]);
  const checks = runChecks(turn);
  assert.equal(checks.length, 1);
  assert.equal(checks[0].pass, true);
});

test("rejects genuine mid-prefix busts that do not align with any prior prefix", () => {
  const turn = makeTurn([
    { inputTokens: 4_200, cacheReadTokens: 0 },
    { inputTokens: 4_800, cacheReadTokens: 4_200 },
    { inputTokens: 5_400, cacheReadTokens: 2_800 },
  ]);
  const checks = runChecks(turn, { allowedMisses: 1 });
  assert.equal(checks[0].pass, false);
});

test("allows replica lag on the final request when allowedMisses permits it", () => {
  const turn = makeTurn([
    { inputTokens: 4_200, cacheReadTokens: 0 },
    { inputTokens: 5_000, cacheReadTokens: 4_200 },
    { inputTokens: 6_000, cacheReadTokens: 5_000 },
    { inputTokens: 6_800, cacheReadTokens: 4_992 },
  ]);
  const checks = runChecks(turn, { allowedMisses: 1 });
  assert.equal(
    checks.every((check) => check.pass),
    true,
  );
});

test("still fails when replica lag is followed by an unrecovered miss", () => {
  const turn = makeTurn([
    { inputTokens: 4_200, cacheReadTokens: 0 },
    { inputTokens: 5_000, cacheReadTokens: 4_200 },
    { inputTokens: 6_000, cacheReadTokens: 4_200 },
    { inputTokens: 6_800, cacheReadTokens: 0 },
  ]);
  const checks = runChecks(turn, { allowedMisses: 1 });
  assert.equal(checks[0].pass, false);
  assert.equal(checks[1].pass, false);
});

test("allowedReplicaLag permits replica lag while still rejecting complete cache misses", () => {
  const lagging = makeTurn([
    { inputTokens: 4_200, cacheReadTokens: 0 },
    { inputTokens: 5_000, cacheReadTokens: 4_200 },
    { inputTokens: 6_000, cacheReadTokens: 5_000 },
    { inputTokens: 6_800, cacheReadTokens: 4_992 },
  ]);
  const lagChecks = runChecks(lagging, { allowedReplicaLag: 1 });
  assert.equal(
    lagChecks.every((check) => check.pass),
    true,
  );

  const missed = makeTurn([
    { inputTokens: 10_000, cacheReadTokens: 0 },
    { inputTokens: 11_000, cacheReadTokens: 0 },
    { inputTokens: 12_000, cacheReadTokens: 11_008 },
  ]);
  const missChecks = runChecks(missed, { allowedReplicaLag: 1 });
  assert.equal(missChecks[0].pass, true);
  assert.equal(missChecks[1].pass, false);
});
