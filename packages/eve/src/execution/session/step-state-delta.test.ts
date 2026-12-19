import { afterEach, describe, expect, it, vi } from "vitest";

import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import { applyValueDelta, diffValue } from "#execution/session/value-delta.js";

function deeplyFrozen(value: unknown): boolean {
  if (value === null || typeof value !== "object") return true;
  if (!Object.isFrozen(value)) return false;
  return Object.values(value).every(deeplyFrozen);
}

function dictionary(entries: Record<string, unknown>): Record<string, unknown> {
  return Object.assign(Object.create(null) as Record<string, unknown>, entries);
}

const message = (role: string, content: string) => ({ role, content });

async function run(
  input: Record<string, unknown>,
  work: (input: any) => Promise<Record<string, unknown>>,
): Promise<{ readonly stateDelta: Record<string, any> }> {
  return withSessionStateDelta(input as never, work as never);
}

describe("withSessionStateDelta", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("returns each changed value as the next frozen version of the given one", async () => {
    const kept = message("user", "hello");
    const history = Object.freeze([kept, message("assistant", "hi")]);
    const sessionState = { turn: 1, tables: dictionary({ a: { n: 1 }, b: { n: 2 } }) };
    const result = await run({ history, sessionState }, async (input) => ({
      history: [...(input.history ?? []), message("user", "next")],
      sessionState: { turn: 2, tables: dictionary({ b: { n: 3 }, a: { n: 1 } }) },
    }));

    const next = result.stateDelta.history;
    expect(next?.kind).toBe("value");
    const value = (next as { value: typeof history }).value;
    expect(value).toEqual([...history, message("user", "next")]);
    expect(value[0]).toBe(kept);
    expect(deeplyFrozen(value)).toBe(true);

    const state = (result.stateDelta.sessionState as { value: typeof sessionState }).value;
    const expected = applyValueDelta(
      sessionState,
      diffValue(sessionState, { turn: 2, tables: dictionary({ b: { n: 3 }, a: { n: 1 } }) }),
    );
    expect(state).toEqual(expected);
    expect(Object.keys(state.tables)).toEqual(["b", "a"]);
    expect(Object.getPrototypeOf(state.tables)).toBe(null);
    expect(state.tables.a).toBe(sessionState.tables.a);
    expect(deeplyFrozen(state)).toBe(true);
    expect(sessionState.turn).toBe(1);
    expect(Object.isFrozen(sessionState)).toBe(false);
  });

  it("leaves unchanged values out", async () => {
    const history = Object.freeze([message("user", "hello")]);
    const result = await run({ history }, async (input) => ({
      history: input.history,
    }));
    expect(result.stateDelta).toEqual({});
  });

  it("passes frozen session values to step code by reference", async () => {
    const kept = Object.freeze({ n: 1 });
    const history = Object.freeze([Object.freeze(message("user", "hello"))]);
    const sessionState = Object.freeze({ turn: 1, kept });
    const serializedContext = Object.freeze({ memos: Object.freeze({ a: 1 }) });
    const result = await run({ history, serializedContext, sessionState }, async (input) => {
      expect(input.history).toBe(history);
      expect(input.sessionState).toBe(sessionState);
      expect(input.serializedContext).toBe(serializedContext);
      return {
        history: input.history,
        serializedContext: input.serializedContext,
        sessionState: { ...input.sessionState, turn: 2 },
      };
    });

    expect(result.stateDelta.history).toBeUndefined();
    expect(result.stateDelta.serializedContext).toBeUndefined();
    const next = applyValueDelta(sessionState, result.stateDelta.sessionState);
    expect(next).toEqual({ turn: 2, kept: { n: 1 } });
    expect(next.kept).toBe(kept);
  });

  it("also returns frozen next versions under WORKFLOW_VM=quickjs", async () => {
    vi.stubEnv("WORKFLOW_VM", "quickjs");
    const kept = message("user", "hello");
    const history = Object.freeze([kept]);
    const next = [...history, message("assistant", "hi")];
    const result = await run({ history }, async () => ({ history: next }));
    const delta = result.stateDelta.history;
    expect(delta?.kind).toBe("value");
    const value = (delta as { value: typeof history }).value;
    expect(value).toEqual(next);
    expect(value[0]).toBe(kept);
    expect(deeplyFrozen(value)).toBe(true);
  });
});
