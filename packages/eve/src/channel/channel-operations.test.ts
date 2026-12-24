import { describe, expect, it, vi } from "vitest";

import { createChannelOperations, type ChannelSource } from "#channel/channel-operations.js";
import type { Runtime } from "#channel/types.js";
import { createSession } from "#channel/session.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { createAgent } from "#embed/create-agent.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { type Answer, parseAnswers } from "#shared/input.js";
import { readInputText } from "#shared/input-text.js";
import { createScriptedModel } from "#testing/scripted-model.js";
import { workflowStepHost } from "#testing/session-host/in-process-host.js";

function authoredChannelRespondTypeChecks(source: ChannelSource): void {
  const responseWithMetadata = {
    kind: "tool-approval",
    optionId: "approve",
    interactionId: "approval-1",
  } as const;
  const responsesWithMetadata = [responseWithMetadata] as const;

  // @ts-expect-error channel-local metadata is not part of the input-response contract.
  void source.respond([responseWithMetadata], { auth: null });
  // @ts-expect-error exactness must survive a preassembled response array.
  void source.respond(responsesWithMetadata, { auth: null });

  const widenedResponses: readonly Answer[] = responsesWithMetadata;
  // @ts-expect-error widened responses must be schema-validated before delivery.
  void source.respond(widenedResponses, { auth: null });

  const validatedResponses = parseAnswers([{ optionId: "approve", interactionId: "approval-1" }]);
  void source.respond(validatedResponses, { auth: null });
}

void authoredChannelRespondTypeChecks;

function createRuntime(): Runtime {
  return {
    createSession: vi.fn(),
    dispatchContinuation: vi.fn().mockResolvedValue({
      sessionId: "sess_1",
      status: "accepted",
    }),
    dispatchSession: vi.fn().mockResolvedValue({ sessionId: "sess_1", status: "accepted" }),
    getEventStream: vi.fn(),
    getLineStream: vi.fn().mockResolvedValue(new ReadableStream()),
    getStreamTailIndex: vi.fn(),
    resolveContinuation: vi.fn(),
  };
}

describe("createChannelOperations", () => {
  it("sends through a channel-local address without serializing operation options", async () => {
    const runtime = createRuntime();
    const { from } = createChannelOperations({
      adapter: { kind: "slack" },
      channelName: "slack",
      runtime,
    });

    const session = await from("C1:T1").send("hello", {
      auth: null,
      title: "Support thread",
    });
    await createSession(session.sessionId, runtime).clear();

    expect(runtime.dispatchContinuation).toHaveBeenCalledWith({
      command: {
        auth: null,
        delivery: {
          channelKind: "channel:slack",
          channelName: "slack",
          deliveryId: expect.any(String),
        },
        kind: "send",
        payload: { message: "hello" },
        requestId: undefined,
        turnPolicy: "steer",
      },
      continuationToken: "slack:C1:T1",
      successor: expect.objectContaining({ title: "Support thread" }),
    });
    expect(runtime.dispatchSession).toHaveBeenCalledWith({
      command: { deliveryId: expect.any(String), kind: "clear" },
      sessionId: "sess_1",
    });
  });

  it("carries the person's answer text beside a wrapped message", async () => {
    const runtime = createRuntime();
    const { from } = createChannelOperations({
      adapter: { kind: "slack" },
      channelName: "slack",
      runtime,
    });

    await from("C1:T1").send("Alice: approve", { answerText: "approve", auth: null });

    const [{ command }] = vi.mocked(runtime.dispatchContinuation).mock.calls[0]!;
    expect(command).toMatchObject({ payload: { message: "Alice: approve" } });
    expect(readInputText((command as { payload: object }).payload)).toBe("approve");
  });

  it("carries send and input-response state through the durable delivery", async () => {
    const runtime = createRuntime();
    const { from } = createChannelOperations<{ responder: string }>({
      adapter: { kind: "slack" },
      channelName: "slack",
      runtime,
    });

    await from("C1:T1").send("hello", { auth: null, state: { responder: "U_AUTHOR" } });
    await from("C1:T1").respond([{ optionId: "approve", interactionId: "approval-1" }], {
      auth: null,
      state: { responder: "U_APPROVER" },
    });

    expect(runtime.dispatchContinuation).toHaveBeenNthCalledWith(1, {
      command: {
        auth: null,
        kind: "send",
        delivery: {
          channelKind: "channel:slack",
          channelName: "slack",
          deliveryId: expect.any(String),
        },
        payload: { message: "hello", state: { responder: "U_AUTHOR" } },
        requestId: undefined,
        turnPolicy: "steer",
      },
      continuationToken: "slack:C1:T1",
      successor: expect.objectContaining({
        adapter: { kind: "slack", state: { responder: "U_AUTHOR" } },
      }),
    });
    expect(runtime.dispatchContinuation).toHaveBeenNthCalledWith(2, {
      command: {
        auth: null,
        kind: "send",
        delivery: {
          channelKind: "channel:slack",
          channelName: "slack",
          deliveryId: expect.any(String),
        },
        payload: {
          answers: [{ optionId: "approve", interactionId: "approval-1" }],
          state: { responder: "U_APPROVER" },
        },
        requestId: undefined,
        turnPolicy: undefined,
      },
      continuationToken: "slack:C1:T1",
      successor: expect.objectContaining({
        adapter: { kind: "slack", state: { responder: "U_APPROVER" } },
      }),
    });
  });

  it("targets every control operation by raw channel-local address", async () => {
    const runtime = createRuntime();
    const { from } = createChannelOperations({
      adapter: { kind: "slack" },
      channelName: "slack",
      runtime,
    });

    const source = from("C1:T1");
    await source.cancel({ turnId: "turn_1" });
    await source.compact();
    await source.clear();
    await source.end({ reason: "fresh start" });

    expect(runtime.dispatchContinuation).toHaveBeenNthCalledWith(1, {
      command: { deliveryId: expect.any(String), kind: "cancel", turnId: "turn_1" },
      continuationToken: "slack:C1:T1",
    });
    expect(runtime.dispatchContinuation).toHaveBeenNthCalledWith(2, {
      command: { deliveryId: expect.any(String), kind: "compact" },
      continuationToken: "slack:C1:T1",
    });
    expect(runtime.dispatchContinuation).toHaveBeenNthCalledWith(3, {
      command: { deliveryId: expect.any(String), kind: "clear" },
      continuationToken: "slack:C1:T1",
    });
    expect(runtime.dispatchContinuation).toHaveBeenNthCalledWith(4, {
      command: { deliveryId: expect.any(String), kind: "reset", reason: "fresh start" },
      continuationToken: "slack:C1:T1",
    });
  });

  it("resolves an address owner only when explicitly requested", async () => {
    const runtime = createRuntime();
    vi.mocked(runtime.resolveContinuation).mockResolvedValue({ sessionId: "sess_2" });
    const { resolveSession } = createChannelOperations({
      adapter: { kind: "slack" },
      channelName: "slack",
      runtime,
    });

    const session = await resolveSession("C1:T1");
    await session?.clear();

    expect(runtime.resolveContinuation).toHaveBeenCalledWith("slack:C1:T1");
    expect(runtime.dispatchSession).toHaveBeenCalledWith({
      command: { deliveryId: expect.any(String), kind: "clear" },
      sessionId: "sess_2",
    });
  });

  it("delivers context-only input without message on ChannelSource and Session and rejects empty send(undefined)", async () => {
    const runtime = createRuntime();
    const { from } = createChannelOperations({
      adapter: { kind: "linq" },
      channelName: "linq",
      runtime,
    });

    await from("chat:1").send(undefined, {
      auth: null,
      context: ["OAuth account connected in browser."],
    });

    expect(runtime.dispatchContinuation).toHaveBeenCalledWith({
      command: {
        auth: null,
        delivery: {
          channelKind: "channel:linq",
          channelName: "linq",
          deliveryId: expect.any(String),
        },
        kind: "send",
        payload: {
          context: ["OAuth account connected in browser."],
          message: undefined,
        },
        requestId: undefined,
        turnPolicy: undefined,
      },
      continuationToken: "linq:chat:1",
      successor: expect.objectContaining({
        input: expect.objectContaining({
          context: ["OAuth account connected in browser."],
        }),
      }),
    });
    const successor = vi.mocked(runtime.dispatchContinuation).mock.calls[0]?.[0]?.successor;
    expect(successor?.input.message).toBeUndefined();

    const session = createSession("sess_ctx", runtime);
    await session.send(undefined, {
      auth: null,
      context: ["Background sync completed."],
    });
    expect(runtime.dispatchSession).toHaveBeenCalledWith({
      command: expect.objectContaining({
        kind: "send",
        payload: {
          context: ["Background sync completed."],
          message: undefined,
        },
        turnPolicy: undefined,
      }),
      inbox: undefined,
      sessionId: "sess_ctx",
    });

    await expect(from("chat:1").send(undefined, { auth: null })).rejects.toThrow(
      /non-empty `context` array/,
    );
    await expect(from("chat:1").send(undefined, { auth: null, context: [] })).rejects.toThrow(
      /non-empty `context` array/,
    );
    await expect(session.send(undefined, { auth: null })).rejects.toThrow(
      /non-empty `context` array/,
    );
    await expect(session.send(undefined, { auth: null, context: [] })).rejects.toThrow(
      /non-empty `context` array/,
    );
  });

  it("creates a session, runs an initial turn, and settles delivery for a context-only channel send on a new address", async () => {
    const scripted = createScriptedModel(["Sync acknowledged."]);
    const channel = defineChannel({
      routes: [POST("/messages", async () => new Response(null, { status: 204 }))],
      state: {},
    });
    const agent = await createAgent({
      appRoot: "/virtual/eve-context-only-app",
      channels: { chat: channel },
      limits: { sessionTimeoutMs: false },
      model: markMockModel(scripted.model),
      modelContextWindowTokens: 200_000,
      name: "context-only",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
    });
    const localRuntime = createLocalRuntime({ agent }, { stepHost: workflowStepHost() });
    try {
      const { from } = createChannelOperations({
        adapter: { kind: "channel:chat" },
        channelName: "chat",
        runtime: localRuntime,
      });

      const delivery = await from("new-context-address").send(undefined, {
        auth: null,
        context: ["sync finished"],
      });
      const result = await delivery.result();

      expect(result.outcome).toBe("handled");
      expect(scripted.calls).toHaveLength(1);
      expect(JSON.stringify(scripted.calls[0]?.prompt)).toContain("sync finished");
    } finally {
      await localRuntime.dispose();
    }
  });
});
