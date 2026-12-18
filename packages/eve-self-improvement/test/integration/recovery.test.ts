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

test("a new experiment on a different base must replay the same tool's earlier promises, not its earlier verdict", async () => {
  const previous = harness();
  const first = fixture();
  const old = await first.evaluate();
  const rejected = await previous.run({
    ...first,
    evaluate: async () => ({
      ...old,
      results: old.results.map((r, i) => (i === 8 ? { ...r, after: "wrong" as const } : r)),
    }),
  });
  assert.equal(rejected.status, "failed");
  const stored = previous.rounds.at(-1)!;
  const inherited = { head: stored.head, seal: stored.seal };
  const floor = old.results.map((r) => ({ id: r.id, before: r.after }));
  const nextHead = "d".repeat(40);
  async function next(regressions: RecoveryCase[], change = false) {
    const current = fixture(nextHead, cases("unseen"), regressions);
    let evaluated = false;
    const check = await verifyRecovery({
      base: MERGED,
      head: nextHead,
      rounds: [],
      inherited,
      save: async () => {},
      load: async () => ({
        ...current,
        evaluate: async () => {
          evaluated = true;
          const data = await current.evaluate();
          return {
            ...data,
            base: MERGED,
            results: data.results.map((r, i) =>
              i === current.challenge.length + 1 && change ? { ...r, after: "miss" as const } : r,
            ),
          };
        },
      }),
    });
    return [check.status, evaluated];
  }
  assert.deepEqual(await next([]), ["failed", false]);
  assert.deepEqual(await next([...first.challenge]), ["failed", false]);
  assert.deepEqual(await next(floor, true), ["failed", true]);
  assert.deepEqual(await next(floor), ["passed", true]);
});

test("three independent rounds can exceed ten thousand cumulative tasks without dropping regressions", async () => {
  const { run } = harness();
  const retained: RecoveryCase[] = [];
  for (const prefix of ["1", "2", "3"]) {
    const newCases = Array.from({ length: 3600 }, (_, i) => ({
      id: `${prefix}-${i}`,
      before: i === 6 ? ("abstain" as const) : ("miss" as const),
    }));
    const head = prefix.repeat(40);
    const panel = fixture(head, newCases, retained);
    const result = await run(panel, head);
    assert.equal(result.status, "passed", result.reason);
    retained.push(
      ...newCases.map((row, i) => (i < 6 ? { ...row, before: "solved" as const } : row)),
    );
  }
  const incomplete = await run(fixture(HEAD, cases("new"), retained.slice(1)), HEAD);
  assert.equal(incomplete.status, "failed");
});

test("a baseline mistake corrected by abstaining is preserved, but is not a solved task", async () => {
  const { run } = harness();
  const challenge = cases("ambiguous");
  challenge[7] = { id: challenge[7].id, before: "wrong" };
  const panel = fixture(HEAD, challenge);
  const data = await panel.evaluate();
  const result = await run({
    ...panel,
    evaluate: async () => ({
      ...data,
      results: data.results.map((r, i) => (i === 7 ? { ...r, after: "abstain" as const } : r)),
    }),
  });
  assert.equal(result.status, "passed");
  assert.match(result.reason, /6 rescues/);
  assert.match(result.reason, /1 corrected abstention/);
});

test("competing against an existing solver means matching its wins before claiming five new ones", async () => {
  const { run } = harness();
  const trial = fixture();
  const challenge = trial.challenge.map((r, i) => ({
    ...r,
    reference: i >= 1 && i < 6 ? ("solved" as const) : r.before,
  }));
  const decision = await run({ ...trial, challenge });
  assert.equal(decision.status, "unavailable");
  assert.match(decision.reason, /1 rescues vs both references/);
});

test("an incomplete reference is not evidence and a comparator-only win becomes a regression requirement", async () => {
  const old = fixture();
  const compared = old.challenge.map((r, i) => ({
    ...r,
    reference: i === 7 ? ("solved" as const) : r.before,
  }));
  const incomplete = compared.map((r, i) => (i === 2 ? { ...r, reference: undefined } : r));
  const incompleteRun = harness();
  assert.equal((await incompleteRun.run({ ...old, challenge: incomplete })).status, "failed");
  assert.equal(incompleteRun.rounds.length, 0);
  const history = harness();
  const check = await history.run({ ...old, challenge: compared });
  assert.equal(check.status, "failed");
  assert.match(check.reason, /1 disallowed change/);
});

test("an oversized panel signals capacity without discarding evidence or invoking an evaluator", async () => {
  const { run, rounds } = harness();
  const first = fixture();
  let attempted = false;
  const result = await run({
    ...first,
    regressions: Array(50000).fill(first.challenge[0]),
    evaluate: async () => {
      attempted = true;
      return first.evaluate();
    },
  });
  assert.equal(result.status, "unavailable");
  assert.match(result.reason, /capacity/);
  assert.equal(attempted, false);
  assert.equal(rounds.length, 0);
});

test("a relative gain cannot hide unchanged wrong answers in the reported fresh outcomes", async () => {
  const { run } = harness();
  const challenge = Array.from({ length: 1000 }, (_, i) => ({
    id: `sensitive-root-${i}`,
    before: i === 0 ? ("abstain" as const) : ("wrong" as const),
    reference: i === 0 ? ("abstain" as const) : i === 1 ? ("solved" as const) : ("wrong" as const),
  }));
  const decision = await run({
    ...fixture(),
    challenge,
    evaluate: async () => ({
      base: BASE,
      head: HEAD,
      results: challenge.map(({ id, before }, i) => ({
        id,
        after: i > 0 && i <= 6 ? ("solved" as const) : before,
      })),
    }),
  });
  assert.equal(decision.status, "passed");
  assert.match(decision.reason, /5 rescues vs both references/);
  assert.match(decision.reason, /baseline 0 solved, 999 wrong/);
  assert.match(decision.reason, /reference 1 solved, 998 wrong/);
  assert.match(decision.reason, /candidate 6 solved, 993 wrong/);
  assert.doesNotMatch(decision.reason, /sensitive-root/);
});
