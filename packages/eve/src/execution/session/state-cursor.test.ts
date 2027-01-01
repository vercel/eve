import { createTestSessionState } from "#testing/session-state.js";
import { describe, expect, it, vi } from "vitest";

import { ContinuationHookTokensKey } from "#context/keys.js";

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value as Record<string, unknown>)) {
    deepFreeze(child);
  }
  return value;
}
import type { DurableSessionState } from "#execution/durable-session-store.js";
import { SessionStateCursor } from "#execution/session/state-cursor.js";
import { withSessionStateDelta } from "#execution/session/step-state-delta.js";
import type { HarnessModelMessage } from "#harness/messages.js";

describe("SessionStateCursor", () => {
  it("claims every new continuation address recorded during a step", async () => {
    const claimSessionHooks = vi.fn(async () => {});
    const inbox = {
      claimSessionHooks,
    };
    const initialState = state("channel:initial");
    const cursor = new SessionStateCursor({
      history: [],
      inbox,
      sessionWritable: new WritableStream<Uint8Array>(),
      serializedContext: {
        [ContinuationHookTokensKey.name]: ["channel:initial"],
      },
      sessionState: initialState,
    });
    const nextState = state("channel:third");

    await cursor.advance((input) =>
      withSessionStateDelta(input, async () => ({
        serializedContext: {
          [ContinuationHookTokensKey.name]: ["channel:initial", "channel:second", "channel:third"],
        },
        sessionState: nextState,
      })),
    );

    expect(claimSessionHooks.mock.calls).toEqual([[["channel:second", "channel:third"]]]);
    expect(cursor.sessionState).toEqual(nextState);
  });

  it("claims the current continuation when no address history was recorded", async () => {
    const claimSessionHooks = vi.fn(async () => {});
    const cursor = new SessionStateCursor({
      history: [],
      inbox: {
        claimSessionHooks,
      },
      sessionWritable: new WritableStream<Uint8Array>(),
      serializedContext: {},
      sessionState: state(""),
    });

    await cursor.advance((input) =>
      withSessionStateDelta(input, async () => ({ sessionState: state("channel:current") })),
    );

    expect(claimSessionHooks).toHaveBeenCalledWith(["channel:current"]);
  });

  it("does not re-claim existing continuation addresses when a step adds none", async () => {
    const claimSessionHooks = vi.fn(async () => {});
    const cursor = new SessionStateCursor({
      history: [],
      inbox: { claimSessionHooks },
      sessionWritable: new WritableStream<Uint8Array>(),
      serializedContext: {
        [ContinuationHookTokensKey.name]: ["channel:initial"],
      },
      sessionState: state("channel:initial"),
    });

    await cursor.advance((input) =>
      withSessionStateDelta(input, async () => ({ sessionState: state("channel:initial") })),
    );

    expect(claimSessionHooks).not.toHaveBeenCalled();
  });

  it("adopts exactly the values a step returned, including edits it made to its input in place", async () => {
    const cursor = new SessionStateCursor({
      history: [{ content: "Alice asks for the status.", kind: "user", role: "user" }],
      inbox: { claimSessionHooks: vi.fn(async () => {}) },
      sessionWritable: new WritableStream<Uint8Array>(),
      serializedContext: { "eve.channel": { kind: "slack", state: { threadTs: "1.0" } } },
      sessionState: state("channel:initial"),
    });
    let returned: unknown;

    await cursor.advanceWithHistory(async ({ history, serializedContext, sessionState }) => {
      const input = structuredClone({ history, serializedContext, sessionState });
      const result = await withSessionStateDelta(input, async (values) => {
        const channel = values.serializedContext["eve.channel"] as {
          state: Record<string, unknown>;
        };
        channel.state.threadTs = "2.0";
        const next = {
          history: [...values.history, { content: "Bob's reply", role: "assistant" as const }],
          serializedContext: values.serializedContext,
          sessionState: { ...values.sessionState, continuationToken: "channel:next" },
        };
        returned = structuredClone(next);
        return next;
      });
      return structuredClone(result);
    });

    expect({
      history: cursor.history,
      serializedContext: cursor.serializedContext,
      sessionState: cursor.sessionState,
    }).toStrictEqual(returned);
  });

  it("carries deeply frozen values by reference across steps while sharing unchanged subtrees", async () => {
    const firstMessage = deepFreeze({
      content: "Alice asks for the status.",
      kind: "user" as const,
      role: "user" as const,
    });
    const keptContext = deepFreeze({ memos: { a: "cached" } });
    const initialHistory = deepFreeze([firstMessage]) as HarnessModelMessage[];
    const initialContext = deepFreeze({ "eve.reactions": keptContext, turn: 1 });
    const initialState = deepFreeze(state("channel:initial"));
    const cursor = new SessionStateCursor({
      history: initialHistory,
      inbox: { claimSessionHooks: vi.fn(async () => {}) },
      sessionWritable: new WritableStream<Uint8Array>(),
      serializedContext: initialContext,
      sessionState: initialState,
    });

    await cursor.advanceWithHistory((input) =>
      withSessionStateDelta(input, async (values) => {
        expect(values.history).toBe(initialHistory);
        expect(values.sessionState).toBe(initialState);
        expect(values.serializedContext).toBe(initialContext);
        return {
          history: [...values.history, { content: "Bob's reply", role: "assistant" as const }],
          serializedContext: { ...values.serializedContext, turn: 2 },
          sessionState: { ...values.sessionState, continuationToken: "channel:next" },
        };
      }),
    );

    const afterFirst = {
      history: cursor.history,
      serializedContext: cursor.serializedContext,
      sessionState: cursor.sessionState,
    };
    expect(Object.isFrozen(afterFirst.history)).toBe(true);
    expect(Object.isFrozen(afterFirst.serializedContext)).toBe(true);
    expect(Object.isFrozen(afterFirst.sessionState)).toBe(true);
    expect(afterFirst.history[0]).toBe(firstMessage);
    expect(afterFirst.serializedContext["eve.reactions"]).toBe(keptContext);
    expect(afterFirst.sessionState.snapshot).toBe(initialState.snapshot);

    await cursor.advanceWithHistory((input) =>
      withSessionStateDelta(input, async (values) => {
        expect(values.history).toBe(afterFirst.history);
        expect(values.sessionState).toBe(afterFirst.sessionState);
        expect(values.serializedContext).toBe(afterFirst.serializedContext);
        return {
          history: values.history,
          serializedContext: values.serializedContext,
          sessionState: values.sessionState,
        };
      }),
    );

    expect(cursor.history).toBe(afterFirst.history);
    expect(cursor.serializedContext).toBe(afterFirst.serializedContext);
    expect(cursor.sessionState).toBe(afterFirst.sessionState);
  });

  it("rejects a history change from a step that was not given the history", async () => {
    const history = [
      { content: "Alice asks for the status.", kind: "user" as const, role: "user" as const },
    ];
    const cursor = new SessionStateCursor({
      history,
      inbox: { claimSessionHooks: vi.fn(async () => {}) },
      sessionWritable: new WritableStream<Uint8Array>(),
      serializedContext: {},
      sessionState: state("channel:initial"),
    });

    await expect(
      cursor.advance((input) => withSessionStateDelta(input, async () => ({ history: [] }))),
    ).rejects.toThrow("not given the history cannot change it");
    expect(cursor.history).toBe(history);
  });

  it("rejects a step's delta when another step changed the state while it ran", async () => {
    const cursor = new SessionStateCursor({
      history: [],
      inbox: { claimSessionHooks: vi.fn(async () => {}) },
      sessionWritable: new WritableStream<Uint8Array>(),
      serializedContext: {},
      sessionState: state("channel:initial"),
    });
    const { promise: released, resolve: release } = Promise.withResolvers<void>();

    const slow = cursor.advance((input) =>
      withSessionStateDelta(input, async () => {
        await released;
        return { sessionState: state("channel:slow") };
      }),
    );
    await cursor.advance((input) =>
      withSessionStateDelta(input, async () => ({ sessionState: state("channel:fast") })),
    );
    release();

    await expect(slow).rejects.toThrow("Session state changed while a step ran");
    expect(cursor.sessionState.continuationToken).toBe("channel:fast");
  });

  it.each([
    { meanwhile: "nothing", adopted: true },
    { meanwhile: "a completed step", adopted: false },
    { meanwhile: "a running step", adopted: false },
    { meanwhile: "losing interest", adopted: false },
    { meanwhile: "a new session address in its delta", adopted: false },
  ])(
    "adopts a step run beside the others only after $meanwhile",
    async ({ meanwhile, adopted }) => {
      const claimSessionHooks = vi.fn(async () => {});
      const cursor = new SessionStateCursor({
        history: [],
        inbox: { claimSessionHooks },
        sessionWritable: new WritableStream<Uint8Array>(),
        serializedContext: {},
        sessionState: state("channel:initial"),
      });
      const beside = Promise.withResolvers<void>();
      const step = Promise.withResolvers<void>();
      let wanted = true;
      const besideState =
        meanwhile === "a new session address in its delta"
          ? state("channel:beside")
          : { ...state("channel:initial"), hasProxyInputRequests: true };
      const result = cursor.advanceBeside(
        (input) =>
          withSessionStateDelta(input, async () => {
            await beside.promise;
            return { sessionState: besideState };
          }),
        () => wanted,
      );
      const ownStep = () =>
        cursor.advance((input) =>
          withSessionStateDelta(input, async () => {
            await step.promise;
            return { sessionState: state("channel:step") };
          }),
        );

      let running: Promise<unknown> | undefined;
      if (meanwhile === "a completed step") {
        step.resolve();
        await ownStep();
      }
      if (meanwhile === "a running step") running = ownStep();
      if (meanwhile === "losing interest") wanted = false;
      beside.resolve();

      await expect(result).resolves.toBe(adopted);
      step.resolve();
      await running;
      expect(cursor.sessionState.hasProxyInputRequests).toBe(adopted);
      if (meanwhile === "nothing") expect(claimSessionHooks).not.toHaveBeenCalled();
    },
  );
});

function state(continuationToken: string): DurableSessionState {
  return createTestSessionState({
    continuationToken,
    hasProxyInputRequests: false,
    sessionId: "session-1",
  });
}
