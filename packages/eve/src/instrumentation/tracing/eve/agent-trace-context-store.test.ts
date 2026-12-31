import { describe, expect, it } from "vitest";

import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionTraceSeedKey } from "#context/keys.js";
import { deserializeContext, serializeContext } from "#execution/session/serialize-context.js";
import {
  ContextAgentTraceStateStore,
  preserveSerializedAgentTraceState,
  readActionTraceContext,
  readTurnTraceContext,
} from "#instrumentation/tracing/eve/agent-trace-context-store.js";

describe("ContextAgentTraceStateStore", () => {
  it("restores serializable session and turn context", async () => {
    const context = new ContextContainer();
    await contextStorage.run(context, () => {
      const store = new ContextAgentTraceStateStore(context);
      store.set("session", "session-1", {
        agentName: "weather",
        channelType: "http",
        context: spanContext("1", "2"),
        rootSessionId: "session-1",
        traceSessionId: "session-1",
      });
      store.set("turn", JSON.stringify(["session-1", "turn-1"]), {
        channelDelivery: {
          channelKind: "channel:slack",
          channelName: "slack",
          deliveryId: "delivery-1",
          inputAttribute: '{"message":"hello"}',
          requestId: "request-1",
          requestTraceContext: { ...spanContext("5", "6"), isRemote: true },
        },
        context: spanContext("1", "3"),
        currentPrincipal: { id: "user-123", type: "user" },
        initiatorPrincipal: { type: "none" },
        caller: { ...spanContext("4", "2"), isRemote: true },
        rootSessionId: "session-1",
        traceSessionId: "session-1",
        sequence: 0,
        startTimeMs: 1_700_000_000_000,
        subagentName: "researcher",
      });
    });

    const serialized = await serializeContext(context);
    const restored = await deserializeContext(serialized);
    await contextStorage.run(restored, () => {
      const store = new ContextAgentTraceStateStore(restored);
      expect(store.get("session", "session-1")).toMatchObject({
        channelType: "http",
        context: spanContext("1", "2"),
      });
      expect(store.get("turn", JSON.stringify(["session-1", "turn-1"]))?.context).toEqual(
        spanContext("1", "3"),
      );
      expect(store.get("turn", JSON.stringify(["session-1", "turn-1"]))).toMatchObject({
        channelDelivery: {
          channelKind: "channel:slack",
          channelName: "slack",
          deliveryId: "delivery-1",
          inputAttribute: '{"message":"hello"}',
          requestId: "request-1",
          requestTraceContext: { ...spanContext("5", "6"), isRemote: true },
        },
        currentPrincipal: { id: "user-123", type: "user" },
        initiatorPrincipal: { type: "none" },
        caller: { ...spanContext("4", "2"), isRemote: true },
        startTimeMs: 1_700_000_000_000,
        subagentName: "researcher",
      });
      expect(
        store.get("turn", JSON.stringify(["session-1", "turn-1"]))?.initiatorPrincipal,
      ).toStrictEqual({
        type: "none",
      });
      expect(
        JSON.stringify(store.get("turn", JSON.stringify(["session-1", "turn-1"]))),
      ).not.toContain("attributes");
    });
  });

  it("removes terminal state", () => {
    const ctx = new ContextContainer();
    const store = new ContextAgentTraceStateStore(ctx);
    store.set("session", "session-1", {
      context: spanContext("1", "2"),
      rootSessionId: "session-1",
      traceSessionId: "session-1",
    });
    store.set("turn", JSON.stringify(["session-1", "turn-1"]), {
      context: spanContext("1", "3"),
      caller: spanContext("4", "2"),
      rootSessionId: "session-1",
      traceSessionId: "session-1",
      sequence: 0,
      startTimeMs: 1_700_000_000_000,
    });

    store.delete("turn", JSON.stringify(["session-1", "turn-1"]));
    store.delete("session", "session-1");

    expect(store.get("turn", JSON.stringify(["session-1", "turn-1"]))).toBeUndefined();
    expect(store.get("session", "session-1")).toBeUndefined();
  });

  it("composes atomic turn updates without recreating deleted turns", () => {
    const ctx = new ContextContainer();
    const store = new ContextAgentTraceStateStore(ctx);
    store.set("turn", JSON.stringify(["session-1", "turn-1"]), {
      context: spanContext("1", "3"),
      caller: spanContext("4", "2"),
      rootSessionId: "session-1",
      traceSessionId: "session-1",
      sequence: 0,
      startTimeMs: 1_700_000_000_000,
    });

    store.update("turn", JSON.stringify(["session-1", "turn-1"]), (turn) => ({
      ...turn,
      subagentName: "researcher",
    }));
    store.update("turn", JSON.stringify(["session-1", "turn-1"]), (turn) => ({
      ...turn,
      channelDelivery: { channelKind: "http", channelName: "http", deliveryId: "delivery" },
    }));

    expect(store.get("turn", JSON.stringify(["session-1", "turn-1"]))).toMatchObject({
      subagentName: "researcher",
      channelDelivery: { deliveryId: "delivery" },
    });
    store.delete("turn", JSON.stringify(["session-1", "turn-1"]));
    store.update("turn", JSON.stringify(["session-1", "turn-1"]), (turn) => ({
      ...turn,
      subagentName: "reviewer",
    }));
    expect(store.get("turn", JSON.stringify(["session-1", "turn-1"]))).toBeUndefined();
  });

  it("preserves only trace state from an interrupted context", async () => {
    const context = new ContextContainer();
    await contextStorage.run(context, () => {
      new ContextAgentTraceStateStore(context).set("session", "session-1", {
        context: spanContext("1", "2"),
        rootSessionId: "session-1",
        traceSessionId: "session-1",
      });
    });

    const interrupted = await serializeContext(context);
    const preserved = preserveSerializedAgentTraceState({ authored: "original" }, interrupted);

    expect(preserved.authored).toBe("original");
    expect(preserved["eve.harness.agentTrace"]).toBeDefined();
  });

  it("binds an unbound store to the active session ALS scope for activation checkpoints", async () => {
    const context = new ContextContainer();
    const unbound = new ContextAgentTraceStateStore();
    const snapshot = {
      capture: { emit: true, recordInputs: false, recordOutputs: false },
      children: [],
      identity: { conversationId: "conv-1", runId: "session-1", turnId: "turn-1" },
      name: "agent.turn",
      operationId: "turn-1",
      reference: spanContext("1", "3"),
      revision: 1,
      startTimeMs: 1_700_000_000_000,
      type: "turn",
    } as never;

    await contextStorage.run(context, () => {
      unbound.set("checkpoint", "turn:session-1:turn-1", snapshot);
      expect(unbound.get("checkpoint", "turn:session-1:turn-1")).toEqual(snapshot);
      unbound.delete("checkpoint", "turn:session-1:turn-1");
      expect(unbound.get("checkpoint", "turn:session-1:turn-1")).toBeUndefined();
    });
  });
});

describe("readTurnTraceContext", () => {
  it("reads one active turn's trace context out of a serialized context", async () => {
    const context = new ContextContainer();
    await contextStorage.run(context, () => {
      context.set(SessionTraceSeedKey, {
        decision: { action: "record", recordInputs: true, recordOutputs: false },
        forwardedTracePolicy: {
          ceiling: { recordInputs: true, recordOutputs: true },
          originAudience: "private",
        },
        spanId: "2".repeat(16),
        traceFlags: 1,
        traceId: "1".repeat(32),
      });
      new ContextAgentTraceStateStore(context).set("session", "session-1", {
        context: spanContext("1", "2"),
        decision: { action: "record", recordInputs: true, recordOutputs: false },
        rootSessionId: "session-1",
        traceSessionId: "session-1",
      });
      new ContextAgentTraceStateStore(context).set(
        "turn",
        JSON.stringify(["session-1", "turn-1"]),
        {
          context: spanContext("3", "4"),
          rootSessionId: "session-1",
          traceSessionId: "session-1",
          sequence: 0,
          startTimeMs: 1,
        },
      );
    });
    const serialized = await serializeContext(context);

    expect(readTurnTraceContext(serialized, "session-1", "turn-1")).toEqual({
      ...spanContext("3", "4"),
      decision: { action: "record", recordInputs: true, recordOutputs: false },
      forwardedTracePolicy: {
        ceiling: { recordInputs: true, recordOutputs: false },
        originAudience: "private",
      },
    });
    expect(readTurnTraceContext(serialized, "session-1", "turn-2")).toBeUndefined();
    expect(readTurnTraceContext({}, "session-1", "turn-1")).toBeUndefined();
  });

  it("preserves a stored decision when the context has no trace seed", async () => {
    const context = new ContextContainer();
    await contextStorage.run(context, () => {
      const store = new ContextAgentTraceStateStore(context);
      store.set("session", "session-1", {
        context: spanContext("1", "2"),
        decision: { action: "record", recordInputs: false, recordOutputs: true },
        rootSessionId: "session-1",
        traceSessionId: "session-1",
      });
      store.set("turn", JSON.stringify(["session-1", "turn-1"]), {
        context: spanContext("3", "4"),
        rootSessionId: "session-1",
        traceSessionId: "session-1",
        sequence: 0,
        startTimeMs: 1,
      });
    });

    expect(readTurnTraceContext(await serializeContext(context), "session-1", "turn-1")).toEqual({
      ...spanContext("3", "4"),
      decision: { action: "record", recordInputs: false, recordOutputs: true },
    });
  });
});

describe("readActionTraceContext", () => {
  it("reads the invoking action span out of a serialized context", async () => {
    const context = new ContextContainer();
    await contextStorage.run(context, () => {
      context.set(SessionTraceSeedKey, {
        decision: { action: "record", recordInputs: true, recordOutputs: false },
        forwardedTracePolicy: {
          ceiling: { recordInputs: true, recordOutputs: true },
          originAudience: "private",
        },
        spanId: "2".repeat(16),
        traceFlags: 1,
        traceId: "1".repeat(32),
      });
      new ContextAgentTraceStateStore(context).set("action", "action:session-1:turn-1:call-1", {
        ...actionState(),
      });
    });
    const serialized = await serializeContext(context);

    expect(readActionTraceContext(serialized, "session-1", "turn-1", "call-1")).toEqual({
      decision: { action: "record", recordInputs: true, recordOutputs: false },
      forwardedTracePolicy: {
        ceiling: { recordInputs: true, recordOutputs: false },
        originAudience: "private",
      },
      isRemote: false,
      spanId: "3".repeat(16),
      traceFlags: 1,
      traceId: "1".repeat(32),
    });
    expect(readActionTraceContext(serialized, "session-1", "turn-1", "missing")).toBeUndefined();
  });

  it("propagates the stored session decision through an action context", async () => {
    const context = new ContextContainer();
    await contextStorage.run(context, () => {
      const store = new ContextAgentTraceStateStore(context);
      store.set("session", "session-1", {
        context: spanContext("1", "2"),
        decision: { action: "record", recordInputs: true, recordOutputs: false },
        rootSessionId: "session-1",
        traceSessionId: "session-1",
      });
      store.set("action", "action:session-1:turn-1:call-1", {
        ...actionState(),
      });
    });

    expect(
      readActionTraceContext(await serializeContext(context), "session-1", "turn-1", "call-1"),
    ).toMatchObject({
      decision: { action: "record", recordInputs: true, recordOutputs: false },
    });
  });
});

function spanContext(traceId: string, spanId: string) {
  return { spanId: spanId.repeat(16), traceFlags: 1, traceId: traceId.repeat(32) };
}
function actionState() {
  return {
    attemptIndex: 0,
    callId: "call-1",
    context: spanContext("1", "3"),
    name: "researcher",
    sessionId: "session-1",
    stepIndex: 0,
    turnId: "turn-1",
  };
}
