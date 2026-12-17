import { test } from "node:test";
import assert from "node:assert/strict";
import { verifyRecovery } from "../../extension/lib/recovery.js";
import type { RecoveryCase, RecoveryPanel, RecoveryRound } from "../../extension/lib/recovery.js";
import { BASE, HEAD, MERGED } from "./fixtures.js";

function cases(prefix: string): RecoveryCase[] {
  return Array.from({ length: 24 }, (_, i) => ({
    id: `private-${prefix}-${i}`,
    before: i < 8 ? "miss" : i === 8 ? "abstain" : "solved",
  }));
}
function fixture(
  head = HEAD,
  challenge = cases("fresh"),
  regressions: RecoveryCase[] = [],
): RecoveryPanel {
  const results = [...challenge, ...regressions].map(({ id, before }, i) => ({
    id,
    after: i < 6 ? ("solved" as const) : before,
  }));
  return {
    used: cases("dev").map((r) => r.id),
    challenge,
    regressions,
    evaluate: async () => ({ head, base: BASE, results }),
  };
}
function harness() {
  const rounds: RecoveryRound[] = [];
  const run = (panel: RecoveryPanel, head = HEAD) =>
    verifyRecovery({
      base: BASE,
      head,
      rounds,
      load: async () => panel,
      save: async (round) => {
        if (rounds.at(-1)?.head === round.head) rounds.pop();
        rounds.push(structuredClone(round));
      },
    });
  return { rounds, run };
}

test("a single new error vetoes a gain; keeping old rescues is not a fresh improvement", async () => {
  const { rounds, run } = harness();
  const panel = fixture();
  const original = await panel.evaluate();
  const harmful = {
    ...panel,
    evaluate: async () => ({
      ...original,
      results: original.results.map((r, i) => (i === 8 ? { ...r, after: "wrong" as const } : r)),
    }),
  };
  const rejected = await run(harmful);
  assert.equal(rejected.status, "failed");
  assert.match(rejected.reason, /6 rescues/);
  assert.equal(
    (await run(fixture())).status,
    "failed",
    "same head cannot reroll its failed sample",
  );
  assert.equal(rounds.length, 1);
  const fresh = cases("later");
  assert.notEqual(
    (await run(fixture(MERGED, fresh), MERGED)).status,
    "passed",
    "old failures cannot be omitted",
  );
  const floor = panel.challenge.map((row, i) =>
    i < 6 ? { ...row, before: "solved" as const } : row,
  );
  const next = fixture(MERGED, fresh, floor);
  const results = await next.evaluate();
  const passed = await run(
    { ...next, evaluate: async () => ({ ...results, results: results.results.slice().reverse() }) },
    MERGED,
  );
  assert.equal(passed.status, "passed");
  assert.match(passed.reason, /6 rescues/);
  assert.doesNotMatch(JSON.stringify([rounds, rejected, passed]), /private-/);
});

test("replay is bound to the exact revision, prior wins, controls and predeclared case IDs", async () => {
  const panel = fixture();
  const original = await panel.evaluate();
  for (const bad of [
    { ...original, head: MERGED },
    { ...original, base: MERGED },
    { ...original, results: original.results.slice(0, -1) },
    {
      ...original,
      results: original.results.map((r, i) => (i === 15 ? { ...r, id: "substitution" } : r)),
    },
    { ...original, results: original.results.map((r, i) => (i === 15 ? original.results[0] : r)) },
    ...[0, 8, 15].map((index) => ({
      ...original,
      results: original.results.map((r, i) =>
        i === index ? { ...r, after: "wrong" as const } : r,
      ),
    })),
  ]) {
    const { run } = harness();
    const result = await run({ ...panel, evaluate: async () => bad });
    assert.equal(result.status, "failed");
    assert.doesNotMatch(result.reason, /private-/);
  }
  for (const challenge of [
    cases("dev"),
    cases("short").slice(0, 19),
    cases("uncontrolled").filter((r) => r.before !== "abstain"),
    [...panel.challenge, panel.challenge[0]],
  ]) {
    const { run } = harness();
    let evaluations = 0;
    const result = await run({
      ...panel,
      challenge,
      evaluate: async () => {
        evaluations++;
        return original;
      },
    });
    assert.notEqual(result.status, "passed");
    assert.equal(evaluations, 0);
  }
});

test("a thrown evaluation is sealed before executing; it cannot silently start over", async () => {
  const { run, rounds } = harness();
  let attempts = 0;
  const panel = {
    ...fixture(),
    evaluate: async () => {
      attempts++;
      throw new Error("PRIVATE provider text");
    },
  };
  const result = await run(panel);
  assert.equal(result.status, "failed");
  assert.equal((await run(panel)).status, "failed");
  assert.equal(attempts, 1);
  assert.ok(!JSON.stringify(rounds).includes("PRIVATE"));
});

test("a new head has to keep every old win, not only improve on the original baseline", async () => {
  const { run } = harness();
  const first = fixture();
  assert.equal((await run(first)).status, "passed");
  assert.equal(
    (await run(fixture(MERGED, cases("next"), [...first.challenge]), MERGED)).status,
    "failed",
  );
  const previous = first.challenge.map((r, i) => (i < 6 ? { ...r, before: "solved" as const } : r));
  const next = fixture(MERGED, cases("next"), previous);
  const proof = await next.evaluate();
  const result = await run(
    {
      ...next,
      evaluate: async () => ({
        ...proof,
        results: proof.results.map((r, i) =>
          i === next.challenge.length ? { ...r, after: "miss" as const } : r,
        ),
      }),
    },
    MERGED,
  );
  assert.equal(result.status, "failed");
  assert.match(result.reason, /1 disallowed change/);
  assert.equal(
    (await run(first)).status,
    "failed",
    "a superseded head cannot use its earlier result",
  );
});

test("a lost result leaves a sealed, non-rerunnable attempt", async () => {
  const rounds: RecoveryRound[] = [];
  let calls = 0;
  const panel = fixture();
  const run = () =>
    verifyRecovery({
      base: BASE,
      head: HEAD,
      rounds,
      load: async () => ({
        ...panel,
        evaluate: async () => {
          calls++;
          return panel.evaluate();
        },
      }),
      save: async (round) => {
        if (rounds.length) throw new Error("simulated lost commit");
        rounds.push(structuredClone(round));
      },
    });
  await assert.rejects(run(), /simulated lost commit/);
  assert.equal((await run()).status, "unavailable");
  assert.equal(calls, 1);
});
