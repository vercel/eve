import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, HistoryStateKey, SteeredByKey } from "#context/keys.js";
import { deserializeContext } from "#execution/session/serialize-context.js";
import { defineMountedState, defineState } from "#definitions/authoring/state.js";
import { createCancelledModelCallBatchResult } from "#execution/cancelled-model-call-batch.js";
import { preserveCancelledTurnMessage } from "#execution/cancelled-turn-message.js";
import { PendingAuthorizationResultKey } from "#harness/authorization.js";
import { markFrameworkStepInput } from "#harness/messages.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import type { HarnessSession } from "#harness/types.js";

function session(): HarnessSession {
  return {
    compaction: {},
    continuationToken: "http:cancelled-turn-message",
    history: [],
    sessionId: "cancelled-turn-message",
  };
}

describe("preserveCancelledTurnMessage", () => {
  it("preserves the framework kind on a cancelled framework delivery", async () => {
    const result = await preserveCancelledTurnMessage(
      session(),
      markFrameworkStepInput(
        { message: "Continue the interrupted turn." },
        "execution.continuation",
      ),
      new ContextContainer(),
    );

    expect(result.history).toEqual([
      {
        content: "Continue the interrupted turn.",
        kind: "execution.continuation",
        role: "user",
      },
    ]);
  });

  it("brands a cancelled real user message as user", async () => {
    const result = await preserveCancelledTurnMessage(
      session(),
      {
        message: "Cancel this turn.",
      },
      new ContextContainer(),
    );

    expect(result.history).toEqual([{ content: "Cancel this turn.", kind: "user", role: "user" }]);
  });
});

describe("createCancelledModelCallBatchResult", () => {
  it("preserves and clears SteeredByKey from the interrupted step context", async () => {
    const alice = {
      attributes: {},
      authenticator: "test",
      principalId: "alice",
      principalType: "user" as const,
    };
    const bob = { ...alice, principalId: "bob" };

    const steeredCtx = new ContextContainer();
    enterSessionProjection(steeredCtx, undefined);
    steeredCtx.set(AuthKey, alice);
    steeredCtx.set(SteeredByKey, [bob]);
    const preserved = await createCancelledModelCallBatchResult({
      beforeBatchContext: { [AuthKey.name]: alice },
      checkpoint: undefined,
      ctx: steeredCtx,
      initialSession: session(),
      sandboxIdleTimeoutMs: undefined,
      stepInput: undefined,
    });
    expect(preserved.serializedContext[SteeredByKey.name]).toEqual([bob]);

    const clearedCtx = new ContextContainer();
    enterSessionProjection(clearedCtx, undefined);
    clearedCtx.set(AuthKey, alice);
    const cleared = await createCancelledModelCallBatchResult({
      beforeBatchContext: { [AuthKey.name]: alice, [SteeredByKey.name]: [bob] },
      checkpoint: undefined,
      ctx: clearedCtx,
      initialSession: session(),
      sandboxIdleTimeoutMs: undefined,
      stepInput: undefined,
    });
    expect(SteeredByKey.name in cleared.serializedContext).toBe(false);
  });

  it("preserves user defineState and mounted extension state while rolling back internal step keys", async () => {
    const status = defineState<"active" | "ended">("test.cancel.status", () => "active");
    const activeId = defineState<string | undefined>("test.cancel.activeId", () => "rec_1");
    const mounted = defineMountedState<number>("extensions/tracker", "count", () => 0);

    const ctx = new ContextContainer();
    enterSessionProjection(ctx, undefined);
    contextStorage.run(ctx, () => {
      status.update(() => "ended");
      activeId.update(() => undefined);
      mounted.update((count) => count + 3);
    });
    ctx.set(HistoryStateKey, { messages: { cut: "discard" } });
    ctx.set(PendingAuthorizationResultKey, [
      {
        callback: { method: "GET", params: {} },
        hookUrl: "https://example.test/callback",
        name: "github",
      },
    ]);

    const result = await createCancelledModelCallBatchResult({
      beforeBatchContext: {
        "test.cancel.status": "active",
        "test.cancel.activeId": "rec_1",
        [HistoryStateKey.name]: { messages: { kept: "before" } },
      },
      checkpoint: undefined,
      ctx,
      initialSession: session(),
      sandboxIdleTimeoutMs: undefined,
      stepInput: undefined,
    });

    expect(result.serializedContext["test.cancel.status"]).toBe("ended");
    expect("test.cancel.activeId" in result.serializedContext).toBe(false);
    expect(result.serializedContext[HistoryStateKey.name]).toEqual({
      messages: { kept: "before" },
    });
    expect(PendingAuthorizationResultKey.name in result.serializedContext).toBe(false);

    const restored = await deserializeContext(result.serializedContext);
    contextStorage.run(restored, () => {
      expect(status.get()).toBe("ended");
      expect(activeId.get()).toBe("rec_1");
      expect(mounted.get()).toBe(3);
    });

    const afterCheckpoint = await createCancelledModelCallBatchResult({
      beforeBatchContext: { "test.cancel.status": "active" },
      checkpoint: {
        result: { outcome: { kind: "continue" }, session: session() },
        serializedContext: {
          "test.cancel.status": "active",
          [HistoryStateKey.name]: { messages: { kept: "from-checkpoint" } },
        },
      },
      ctx,
      initialSession: session(),
      sandboxIdleTimeoutMs: undefined,
      stepInput: undefined,
    });
    expect(afterCheckpoint.serializedContext["test.cancel.status"]).toBe("ended");
    expect(afterCheckpoint.serializedContext[HistoryStateKey.name]).toEqual({
      messages: { kept: "from-checkpoint" },
    });
  });
});
