import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import type { SessionAuth } from "eve/context";
import { toolFailure } from "../../extension/lib/failure.js";

let saved: unknown;
beforeEach(() => {
  saved = undefined;
});
mock.module("eve/context", {
  exports: {
    defineState: <T>(_name: string, initial: () => T) => {
      const get = () => (saved ??= initial()) as T;
      return {
        get,
        update: (fn: (value: T) => T) => {
          saved = fn(get());
        },
      };
    },
  },
});
const { guardToolInput } = await import("../../extension/lib/guard.js");

const caller = {
  principalType: "user",
  principalId: "PRIVATE-user",
  authenticator: "PRIVATE-provider",
  issuer: "PRIVATE-issuer",
  attributes: {},
};
const session = {
  id: "PRIVATE-session",
  turn: { id: "PRIVATE-turn", sequence: 1 },
  auth: { current: caller, initiator: caller },
};
const first = { session, callId: "PRIVATE-first", toolName: "one__lookup" };
const next = { ...first, callId: "PRIVATE-next" };
const input = { query: "PRIVATE-query", filters: [true, null, 3] };
const invalid = toolFailure("invalid_input");
const reject = async () => {
  throw invalid;
};
const accept = async () => "ok";

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [Array.from(items)];
  return items.flatMap((item, index) =>
    permutations(items.filter((_, current) => current !== index)).map((rest) => [item, ...rest]),
  );
}

test("a declared rejection survives a checkpoint, blocks a fresh call, and allows replay", async () => {
  const execute = mock.fn(reject);
  await assert.rejects(guardToolInput(first, input, execute), (error) => error === invalid);
  const checkpoint = JSON.stringify(saved);
  assert.doesNotMatch(checkpoint, /PRIVATE|invalid_input|Input rejected/);
  saved = JSON.parse(checkpoint);
  await assert.rejects(guardToolInput(next, structuredClone(input), execute), {
    name: "EveToolFailure.repeat_blocked",
  });
  assert.equal(execute.mock.callCount(), 1);
  await assert.rejects(guardToolInput(first, input, execute), (error) => error === invalid);
  assert.equal(execute.mock.callCount(), 2);
});

test("changed arguments, fully qualified tool, principal, session or turn still execute", async () => {
  await assert.rejects(guardToolInput(first, input, reject), invalid);
  assert.equal(await guardToolInput(next, { ...input, filters: [true, null, 4] }, accept), "ok");
  assert.equal(await guardToolInput(next, { ...input, filters: [null, true, 3] }, accept), "ok");
  assert.equal(await guardToolInput({ ...next, toolName: "two__lookup" }, input, accept), "ok");
  for (const change of [
    { principalId: "other" },
    { issuer: "other" },
    { authenticator: "other" },
    { principalType: "service" },
  ]) {
    const auth = { ...session.auth, current: { ...caller, ...change } };
    assert.equal(
      await guardToolInput({ ...next, session: { ...session, auth } }, input, accept),
      "ok",
    );
  }
  for (const change of [{ id: "other" }, { turn: { id: "new", sequence: 2 } }]) {
    assert.equal(
      await guardToolInput({ ...next, session: { ...session, ...change } }, input, accept),
      "ok",
    );
  }
});

test("returned failures, provider errors and imitations never suppress later calls", async () => {
  const result = { exitCode: 1, stderr: "PRIVATE" };
  assert.equal(await guardToolInput(first, input, async () => result), result);
  const imitation = Object.assign(new Error(invalid.message), {
    name: invalid.name,
    kind: "invalid_input",
  });
  for (const error of [imitation, toolFailure("permission"), toolFailure("outcome_unknown")]) {
    await assert.rejects(
      guardToolInput(next, input, async () => {
        throw error;
      }),
      (e) => e === error,
    );
  }
  assert.equal(await guardToolInput({ ...next, callId: "last" }, input, accept), "ok");
  assert.doesNotMatch(JSON.stringify(saved), /PRIVATE/);
});

test("ambiguous callers and lossy or unsafe JSON never seed a block", async () => {
  const ambiguous: SessionAuth[] = [
    { current: null, initiator: null },
    { ...session.auth, current: { ...caller, principalType: "anonymous" } },
    { ...session.auth, steeredBy: [{ ...caller, principalId: "other" }] },
  ];
  for (const auth of ambiguous) {
    const scoped = { ...session, auth };
    await assert.rejects(guardToolInput({ ...first, session: scoped }, input, reject), invalid);
    assert.equal(await guardToolInput({ ...next, session: scoped }, input, accept), "ok");
  }
  const cycle: unknown[] = [];
  cycle.push(cycle);
  const getter = mock.fn(() => 1);
  for (const value of [
    cycle,
    { x: undefined },
    [NaN],
    1n,
    Object.defineProperty({}, "x", { enumerable: true, get: getter }),
  ]) {
    await assert.rejects(guardToolInput(first, value, reject), invalid);
    assert.equal(await guardToolInput(next, value, accept), "ok");
  }
  assert.equal(getter.mock.callCount(), 0);
  assert.equal(saved, undefined);
});

test("canonicalizes dictionary key order before matching a rejected input", async () => {
  const entries = [
    ["alpha", 1],
    ["bravo", "two"],
    ["charlie", true],
    ["delta", null],
    ["echo", [1, 2, 3]],
  ] as const;
  const execute = mock.fn(reject);
  await assert.rejects(
    guardToolInput(first, Object.fromEntries(entries), execute),
    (error) => error === invalid,
  );

  for (const permuted of permutations(entries)) {
    await assert.rejects(guardToolInput(next, Object.fromEntries(permuted), execute), {
      name: "EveToolFailure.repeat_blocked",
    });
  }

  assert.equal(execute.mock.callCount(), 1);
});

test("canonicalizes nested dictionaries without changing array order", async () => {
  const nested = [
    ["left", 1],
    ["middle", 2],
    ["right", 3],
  ] as const;
  await assert.rejects(
    guardToolInput(first, { filters: Object.fromEntries(nested), values: [1, 2, 3] }, reject),
    invalid,
  );

  for (const permuted of permutations(nested)) {
    await assert.rejects(
      guardToolInput(next, { filters: Object.fromEntries(permuted), values: [1, 2, 3] }, accept),
      {
        name: "EveToolFailure.repeat_blocked",
      },
    );
  }

  assert.equal(
    await guardToolInput(next, { filters: Object.fromEntries(nested), values: [3, 2, 1] }, accept),
    "ok",
  );
});

test("only a bounded window of rejected inputs stays blocked", async () => {
  for (let i = 0; i < 33; i++) {
    await assert.rejects(guardToolInput({ ...first, callId: String(i) }, { i }, reject), invalid);
  }
  assert.equal(await guardToolInput(next, { i: 0 }, accept), "ok");
  await assert.rejects(guardToolInput(next, { i: 32 }, accept), {
    name: "EveToolFailure.repeat_blocked",
  });
});
