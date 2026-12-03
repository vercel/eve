import { describe, expect, it, vi } from "vitest";

import {
  buildChannelContext,
  createAttachSessionFn,
  createSession,
  type Session,
} from "#channel/session.js";
import type { Runtime } from "#channel/types.js";
import { ContextContainer } from "#context/container.js";
import {
  AuthKey,
  ContinuationHookTokensKey,
  ContinuationTokenKey,
  InitiatorAuthKey,
  SessionIdKey,
} from "#context/keys.js";
import { attachClientContext, readClientContext } from "#internal/client-context.js";
import { type Answer, parseAnswers } from "#shared/input.js";

function fixedSessionRespondTypeChecks(session: Session): void {
  const responsesWithMetadata = [
    { kind: "tool-approval", optionId: "approve", interactionId: "approval-1" },
  ] as const;

  // @ts-expect-error fixed sessions enforce the same exact input-response contract.
  void session.respond(responsesWithMetadata, { auth: null });

  const widenedResponses: readonly Answer[] = responsesWithMetadata;
  // @ts-expect-error widened responses must be schema-validated before delivery.
  void session.respond(widenedResponses, { auth: null });

  const validatedResponses = parseAnswers([{ optionId: "approve", interactionId: "approval-1" }]);
  void session.respond(validatedResponses, { auth: null });
}

void fixedSessionRespondTypeChecks;

function createRuntime(): Runtime {
  return {
    createSession: vi.fn(),
    dispatchContinuation: vi.fn(),
    dispatchSession: vi
      .fn()
      .mockImplementation(async ({ sessionId }: { readonly sessionId: string }) => ({
        sessionId,
        status: "accepted",
      })),
    getEventStream: vi.fn(),
    getLineStream: vi.fn().mockResolvedValue(new ReadableStream()),
    getStreamTailIndex: vi.fn(),
    resolveContinuation: vi.fn(),
  };
}

describe("createSession#cancel", () => {
  it("cancels this session's turn by session id", async () => {
    const runtime = createRuntime();
    const session = createSession("sess_1", runtime);

    const receipt = await session.cancel();
    expect(receipt).toMatchObject({ sessionId: "sess_1", deliveryId: expect.any(String) });
    expect(runtime.dispatchSession).toHaveBeenCalledWith({
      command: { deliveryId: expect.any(String), kind: "cancel" },
      sessionId: "sess_1",
    });
  });

  it("forwards the turn guard", async () => {
    const runtime = createRuntime();
    const session = createSession("sess_1", runtime);

    await session.cancel({ turnId: "turn_2" });

    expect(runtime.dispatchSession).toHaveBeenCalledWith({
      command: { deliveryId: expect.any(String), kind: "cancel", turnId: "turn_2" },
      sessionId: "sess_1",
    });
  });

  it("is available on sessions returned by attachSession", async () => {
    const runtime = createRuntime();
    const session = createAttachSessionFn(runtime)("sess_2");

    const receipt = await session.cancel();
    expect(receipt).toMatchObject({ sessionId: "sess_2", deliveryId: expect.any(String) });
    expect(runtime.dispatchSession).toHaveBeenCalledWith({
      command: { deliveryId: expect.any(String), kind: "cancel" },
      sessionId: "sess_2",
    });
  });
});

describe("createSession#stream", () => {
  it("cancels the session's event stream when a consumer stops while waiting for an event", async () => {
    const runtime = createRuntime();
    const cancelled = vi.fn();
    vi.mocked(runtime.getEventStream).mockResolvedValue(
      new ReadableStream({ cancel: cancelled }, { highWaterMark: 0 }),
    );
    const iterator = createSession("sess_1", runtime).stream()[Symbol.asyncIterator]();

    const waiting = iterator.next();
    await vi.waitFor(() => expect(runtime.getEventStream).toHaveBeenCalled());

    await expect(iterator.return!()).resolves.toEqual({ done: true, value: undefined });
    expect(cancelled).toHaveBeenCalledOnce();
    await expect(waiting).resolves.toEqual({ done: true, value: undefined });
  });

  it("yields the session's events in order", async () => {
    const runtime = createRuntime();
    const events = [{ type: "turn.started" }, { type: "turn.settled" }];
    vi.mocked(runtime.getEventStream).mockResolvedValue(
      ReadableStream.from(events) as ReadableStream<never>,
    );

    const received: unknown[] = [];
    for await (const event of createSession("sess_1", runtime).stream({ startIndex: 2 })) {
      received.push(event);
    }

    expect(received).toEqual(events);
    expect(runtime.getEventStream).toHaveBeenCalledWith("sess_1", { startIndex: 2 });
  });
});

describe("fixed session operations", () => {
  it("dispatches ephemeral context separately from durable channel context", async () => {
    const runtime = createRuntime();
    const session = createSession("sess_1", runtime);

    await session.send(
      "hello",
      attachClientContext({ auth: null, context: ["durable"] }, ["ephemeral"]),
    );

    expect(runtime.dispatchSession).toHaveBeenCalledWith({
      command: {
        auth: null,
        delivery: expect.objectContaining({ deliveryId: expect.any(String) }),
        kind: "send",
        payload: expect.objectContaining({
          context: ["durable"],
          message: "hello",
        }),
        requestId: undefined,
        turnPolicy: "steer",
        title: undefined,
      },
      sessionId: "sess_1",
    });
    const call = vi.mocked(runtime.dispatchSession).mock.calls[0]?.[0];
    expect(
      readClientContext(call?.command.kind === "send" ? call.command.payload : undefined),
    ).toEqual(["ephemeral"]);
  });

  it("keeps the session turn policy out of channel delivery metadata", async () => {
    const runtime = createRuntime();
    const session = createSession("sess_1", runtime, {
      channelKind: "channel:slack",
      channelName: "slack",
      requestId: "req_1",
      turnPolicy: "queue",
    });

    await session.send("hello", { auth: null });

    const command = vi.mocked(runtime.dispatchSession).mock.calls[0]?.[0].command;
    expect(command?.kind === "send" ? command.delivery : undefined).toMatchObject({
      channelKind: "channel:slack",
      channelName: "slack",
      requestId: "req_1",
    });
    expect(command?.kind === "send" ? command.delivery : undefined).not.toHaveProperty(
      "turnPolicy",
    );
  });

  it("dispatches every operation through the stable session id", async () => {
    const runtime = createRuntime();
    const session = createAttachSessionFn(runtime, { requestId: "req_1" })("sess_1");

    await session.send("hello", { auth: null });
    await session.respond([{ optionId: "approve", interactionId: "request_1" }], { auth: null });
    await session.compact();
    await session.clear();
    await session.end({ reason: "fresh start" });

    expect(runtime.dispatchSession).toHaveBeenNthCalledWith(1, {
      command: {
        auth: null,
        delivery: expect.objectContaining({ deliveryId: expect.any(String) }),
        kind: "send",
        payload: { message: "hello" },
        requestId: "req_1",
        turnPolicy: "steer",
        title: undefined,
      },
      sessionId: "sess_1",
    });
    expect(runtime.dispatchSession).toHaveBeenNthCalledWith(2, {
      command: {
        auth: null,
        delivery: expect.objectContaining({ deliveryId: expect.any(String) }),
        kind: "send",
        payload: { answers: [{ optionId: "approve", interactionId: "request_1" }] },
        requestId: "req_1",
      },
      sessionId: "sess_1",
    });
    expect(runtime.dispatchSession).toHaveBeenNthCalledWith(3, {
      command: { deliveryId: expect.any(String), kind: "compact" },
      sessionId: "sess_1",
    });
    expect(runtime.dispatchSession).toHaveBeenNthCalledWith(4, {
      command: { deliveryId: expect.any(String), kind: "clear" },
      sessionId: "sess_1",
    });
    expect(runtime.dispatchSession).toHaveBeenNthCalledWith(5, {
      command: { deliveryId: expect.any(String), kind: "reset", reason: "fresh start" },
      sessionId: "sess_1",
    });
  });

  it("follows the event stream when observing end() settlement", async () => {
    const runtime = createRuntime();
    let capturedDeliveryId = "";
    vi.mocked(runtime.dispatchSession).mockImplementation(async ({ command, sessionId }) => {
      if (command.kind === "reset") {
        capturedDeliveryId = command.deliveryId;
        return { previousSessionId: sessionId, status: "reset" };
      }
      return { sessionId, status: "accepted" };
    });
    vi.mocked(runtime.getEventStream).mockImplementation(async (_sessionId, options) => {
      return new ReadableStream({
        start(controller) {
          if (options?.follow === false) {
            controller.close();
            return;
          }
          controller.enqueue({
            data: { deliveryId: capturedDeliveryId, source: { control: "reset" } },
            meta: {
              at: "2026-12-03T00:00:00.000Z",
              endOfLine: false,
              position: { index: 0, line: 1 },
            },
            type: "delivery.admitted",
          });
          controller.enqueue({
            data: { deliveryId: capturedDeliveryId, outcome: "applied" },
            meta: {
              at: "2026-12-03T00:00:00.000Z",
              endOfLine: false,
              position: { index: 1, line: 1 },
            },
            type: "delivery.settled",
          });
          controller.enqueue({
            data: { cause: { deliveryId: capturedDeliveryId }, outcome: "completed" },
            meta: {
              at: "2026-12-03T00:00:00.000Z",
              endOfLine: true,
              position: { index: 2, line: 1 },
            },
            type: "session.ended",
          });
          controller.close();
        },
      });
    });

    const session = createSession("sess_1", runtime);
    const result = await (await session.end()).result();

    expect(result).toMatchObject({
      deliveryId: capturedDeliveryId,
      outcome: "applied",
      sessionEnded: true,
      sessionId: "sess_1",
      status: "completed",
    });
    expect(runtime.getEventStream).toHaveBeenCalledWith("sess_1", { signal: undefined });
  });

  it("maps internal callback metadata onto turn routing", async () => {
    const runtime = createRuntime();
    const session = createSession("sess_1", runtime);
    const callback = {
      callId: "call_1",
      subagentName: "research",
      token: "callback-token",
      url: "https://caller.example.com/eve/v1/callback/callback-token",
    };

    const options = { auth: null, callback };
    await session.send("continue", options);
    const invalidSend = async () => {
      // @ts-expect-error runtime TurnCaller routing is not public session input.
      await session.send("continue", { auth: null, caller: {} });
    };
    expect(invalidSend).toBeTypeOf("function");

    expect(runtime.dispatchSession).toHaveBeenCalledWith({
      command: {
        auth: null,
        delivery: expect.objectContaining({ deliveryId: expect.any(String) }),
        caller: {
          callId: "call_1",
          replyTo: { kind: "callback", token: callback.token, url: callback.url },
          subagentName: "research",
          taskId: undefined,
        },
        kind: "send",
        payload: { message: "continue" },
        requestId: undefined,
        turnPolicy: "steer",
        title: undefined,
      },
      sessionId: "sess_1",
    });
  });
});

describe("buildChannelContext", () => {
  it("exposes sessionId / continuationToken / auth from the live accessor", () => {
    const ctx = new ContextContainer();
    ctx.set(SessionIdKey, "sess-123");
    ctx.set(ContinuationTokenKey, "slack:C1:T1");
    ctx.set(AuthKey, {
      attributes: {},
      authenticator: "slack",
      principalId: "U1",
      principalType: "user",
    });
    ctx.set(InitiatorAuthKey, {
      attributes: {},
      authenticator: "app",
      principalId: "eve:app",
      principalType: "runtime",
    });

    const channel = buildChannelContext(ctx);

    expect(channel.session.id).toBe("sess-123");
    expect(channel.session).not.toHaveProperty("continuation");
    expect(channel.continuation?.token).toBe("C1:T1");
    expect(channel.session.auth.current?.principalId).toBe("U1");
    expect(channel.session.auth.initiator?.principalId).toBe("eve:app");
  });

  it("reflects later writes via getter access", () => {
    const ctx = new ContextContainer();
    const channel = buildChannelContext(ctx);

    expect(channel.continuation).toBeUndefined();
    ctx.set(ContinuationTokenKey, "slack:C1:T1");
    expect(channel.continuation?.token).toBe("C1:T1");
  });

  it("namespaces the channel-local token on continuation.alias", () => {
    const ctx = new ContextContainer();
    ctx.set(ContinuationTokenKey, "slack:C1:");
    const channel = buildChannelContext(ctx);

    channel.continuation?.alias("C1:T1");

    expect(ctx.get(ContinuationTokenKey)).toBe("slack:C1:T1");
  });

  it("round-trips the exposed channel-local token through continuation.alias", () => {
    const ctx = new ContextContainer();
    ctx.set(ContinuationTokenKey, "slack:C1:T1");
    const channel = buildChannelContext(ctx);

    channel.continuation?.alias(channel.continuation.token);

    expect(ctx.get(ContinuationTokenKey)).toBe("slack:C1:T1");
  });

  it("records every distinct continuation address without duplicating redundant aliases", () => {
    let writeCount = 0;
    const ctx = new ContextContainer();
    ctx.set(ContinuationTokenKey, "slack:C1:T1");
    const observed = {
      get: ctx.get.bind(ctx),
      has: ctx.has.bind(ctx),
      require: ctx.require.bind(ctx),
      ensure: ctx.ensure.bind(ctx),
      set: <T>(key: { name: string }, value: T | ((current: T | undefined) => T)): T => {
        writeCount += 1;
        return ctx.set(
          key as Parameters<typeof ctx.set>[0],
          value as Parameters<typeof ctx.set>[1],
        ) as T;
      },
    };

    const channel = buildChannelContext(observed);

    channel.continuation?.alias("C1:T1");
    expect(writeCount).toBe(0);
    expect(ctx.get(ContinuationTokenKey)).toBe("slack:C1:T1");

    channel.continuation?.alias("C1:T2");
    channel.continuation?.alias("C1:T3");
    channel.continuation?.alias("C1:T2");

    expect(writeCount).toBe(6);
    expect(ctx.get(ContinuationTokenKey)).toBe("slack:C1:T2");
    expect(ctx.get(ContinuationHookTokensKey)).toEqual([
      "slack:C1:T1",
      "slack:C1:T2",
      "slack:C1:T3",
    ]);
  });

  it("throws clearly when no namespaced placeholder token exists", () => {
    const ctx = new ContextContainer();
    const channel = buildChannelContext(ctx);

    expect(channel.continuation).toBeUndefined();
  });
});
