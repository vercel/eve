import { describe, expect, it, vi } from "vitest";

import { createChannelAddress, startsNewAddress } from "#channel/channel-address.js";
import { createSession } from "#channel/session.js";
import type { Runtime, SessionAuthContext } from "#channel/types.js";
import { setLogRecordSubscriber, type LogRecord } from "#context/logging.js";
import { sessionOriginAttributes, SessionOriginHopLimitError } from "#shared/session-origin.js";

function createRuntime(): Runtime {
  return {
    createSession: vi.fn(),
    dispatchContinuation: vi.fn().mockResolvedValue({ sessionId: "sess_1", status: "accepted" }),
    dispatchSession: vi.fn().mockResolvedValue({ sessionId: "sess_1", status: "accepted" }),
    getEventStream: vi.fn(),
    getLineStream: vi.fn().mockResolvedValue(new ReadableStream()),
    getStreamTailIndex: vi.fn(),
    resolveContinuation: vi.fn(),
  };
}

describe("createChannelAddress", () => {
  it.each(["", "x".repeat(257)])(
    "rejects an invalid idempotency key before accepting a delivery",
    async (idempotencyKey) => {
      const runtime = createRuntime();
      const address = createChannelAddress({
        adapter: { kind: "http" },
        channelName: "webhook",
        continuationToken: "thread",
        runtime,
      });
      await expect(
        address.send("Alice asks for a report.", { auth: null, idempotencyKey }),
      ).rejects.toThrow("idempotencyKey");
      expect(runtime.dispatchContinuation).not.toHaveBeenCalled();
      expect(runtime.createSession).not.toHaveBeenCalled();
    },
  );

  it("rejects channel addresses in the framework-reserved session namespace", () => {
    expect(() =>
      createChannelAddress({
        adapter: { kind: "http" },
        channelName: "eve",
        continuationToken: "session:wrun_1:inbox",
        runtime: createRuntime(),
      }),
    ).toThrow("reserved session namespace");
  });

  it("sends through the address and attaches a fixed handle separately from its receipt", async () => {
    const runtime = createRuntime();
    const address = createChannelAddress({
      adapter: { kind: "slack" },
      channelName: "slack",
      continuationToken: "C1:T1",
      runtime,
    });

    const session = await address.send("hello", { auth: null });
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
      successor: expect.objectContaining({
        adapter: { kind: "slack", state: {} },
        channelName: "slack",
        continuationToken: "slack:C1:T1",
        input: expect.objectContaining({ message: "hello" }),
      }),
    });
    expect(runtime.resolveContinuation).not.toHaveBeenCalled();
    expect(runtime.createSession).not.toHaveBeenCalled();
    expect(runtime.dispatchSession).toHaveBeenCalledWith({
      command: { deliveryId: expect.any(String), kind: "clear" },
      sessionId: "sess_1",
    });
  });

  it("uses the channel policy unless a send overrides it", async () => {
    const runtime = createRuntime();
    const address = createChannelAddress({
      adapter: { kind: "slack" },
      channelName: "slack",
      continuationToken: "C1:T1",
      runtime,
      turnPolicy: "queue",
    });

    await address.send("queued", { auth: null });
    await address.send("replace", { auth: null, turnPolicy: "steer" });
    await address.respond([{ optionId: "yes", interactionId: "input-1" }], { auth: null });

    expect(runtime.dispatchContinuation).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ command: expect.objectContaining({ turnPolicy: "queue" }) }),
    );
    expect(runtime.dispatchContinuation).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        command: expect.objectContaining({ turnPolicy: "steer" }),
      }),
    );
    expect(runtime.dispatchContinuation).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ command: expect.objectContaining({ turnPolicy: undefined }) }),
    );
  });

  it("stores a steering policy's principal beside the mode, and a send replaces both", async () => {
    const runtime = createRuntime();
    const address = createChannelAddress({
      adapter: { kind: "slack" },
      channelName: "slack",
      continuationToken: "C1:T1",
      runtime,
      turnPolicy: { mode: "steer", principal: "retain" },
    });

    await address.send("channel policy", { auth: null });
    await address.send("string", { auth: null, turnPolicy: "steer" });
    await address.send("queue", { auth: null, turnPolicy: { mode: "queue" } });
    await address.send("match", {
      auth: null,
      turnPolicy: { mode: "steer", principal: "match" },
    });

    const stored = vi
      .mocked(runtime.dispatchContinuation)
      .mock.calls.map(([{ command }]) =>
        command.kind === "send" ? [command.turnPolicy, command.principalPolicy] : undefined,
      );
    expect(stored).toEqual([
      ["steer", "retain"],
      ["steer", undefined],
      ["queue", undefined],
      ["steer", undefined],
    ]);
  });

  it("mints a distinct delivery identity for each channel operation", async () => {
    const runtime = createRuntime();
    const address = createChannelAddress({
      adapter: { kind: "slack" },
      channelName: "slack",
      continuationToken: "C1:T1",
      metadata: {
        channelKind: "channel:slack",
        channelName: "slack",
        requestId: "request-1",
      },
      runtime,
    });

    await address.send("first", { auth: null });
    await address.send("second", { auth: null });

    const calls = vi.mocked(runtime.dispatchContinuation).mock.calls;
    const first = calls[0]?.[0].command;
    const second = calls[1]?.[0].command;
    expect(first?.kind === "send" ? first.delivery : undefined).toMatchObject({
      channelKind: "channel:slack",
      channelName: "slack",
      requestId: "request-1",
    });
    expect(first?.kind === "send" ? first.delivery?.deliveryId : undefined).not.toBe(
      second?.kind === "send" ? second.delivery?.deliveryId : undefined,
    );
  });

  it("binds every control directly to the namespaced continuation token", async () => {
    const runtime = createRuntime();
    const address = createChannelAddress({
      adapter: { kind: "slack" },
      channelName: "slack",
      continuationToken: "C1:T1",
      runtime,
    });

    await address.cancel({ turnId: "turn_1" });
    await address.compact();
    await address.clear();
    await address.end({ reason: "fresh start" });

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
    expect(runtime.resolveContinuation).not.toHaveBeenCalled();
  });

  it("resolves explicitly to a fixed session handle", async () => {
    const runtime = createRuntime();
    vi.mocked(runtime.resolveContinuation).mockResolvedValue({ sessionId: "sess_2" });
    const address = createChannelAddress({
      adapter: { kind: "slack" },
      channelName: "slack",
      continuationToken: "C1:T1",
      runtime,
    });

    const session = await address.resolveSession();
    await session?.clear();

    expect(runtime.resolveContinuation).toHaveBeenCalledWith("slack:C1:T1");
    expect(runtime.dispatchSession).toHaveBeenCalledWith({
      command: { deliveryId: expect.any(String), kind: "clear" },
      sessionId: "sess_2",
    });
  });

  it("starts a session at once for a send marked as opening a new address", async () => {
    const runtime = createRuntime();
    vi.mocked(runtime.createSession).mockResolvedValue({
      events: new ReadableStream(),
      sessionId: "sess_started",
    });
    const address = createChannelAddress({
      adapter: { kind: "slack" },
      channelName: "slack",
      continuationToken: "C1:T1",
      runtime,
    });

    const delivery = await address.send("hello", { auth: null, [startsNewAddress]: true });

    expect(delivery.sessionId).toBe("sess_started");
    expect(runtime.dispatchContinuation).not.toHaveBeenCalled();
    expect(runtime.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        continuationConflictCommand: expect.objectContaining({ kind: "send" }),
        continuationToken: "slack:C1:T1",
      }),
    );
  });

  it("delivers answers marked as opening a new address to the session that asked", async () => {
    const runtime = createRuntime();
    const address = createChannelAddress({
      adapter: { kind: "slack" },
      channelName: "slack",
      continuationToken: "C1:T1",
      runtime,
    });

    const delivery = await address.deliver(
      { answers: [{ optionId: "yes", interactionId: "input-1" }] },
      { auth: null, [startsNewAddress]: true },
    );

    expect(delivery.sessionId).toBe("sess_1");
    expect(runtime.dispatchContinuation).toHaveBeenCalledOnce();
    expect(runtime.createSession).not.toHaveBeenCalled();
  });

  it("reports whether create() started the session that owns the address", async () => {
    const history = [{ text: "Earlier", role: "user" as const }];
    const create = async (
      owner: string | undefined,
      started: { readonly claimedContinuation: boolean; readonly sessionId: string },
    ) => {
      const runtime = createRuntime();
      vi.mocked(runtime.createSession).mockResolvedValue({
        events: new ReadableStream(),
        ...started,
      });
      vi.mocked(runtime.resolveContinuation).mockResolvedValueOnce(
        owner === undefined ? undefined : { sessionId: owner },
      );
      const address = createChannelAddress({
        adapter: { kind: "http" },
        channelName: "app",
        continuationToken: "conversation:1",
        runtime,
      });
      const result = await address.create({ auth: null, history });
      return { created: result.created, runtime, sessionId: result.session.id };
    };

    const won = await create(undefined, { claimedContinuation: true, sessionId: "sess_started" });
    expect(won).toMatchObject({ created: true, sessionId: "sess_started" });
    expect(won.runtime.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ continuationToken: "app:conversation:1", input: { history } }),
    );

    await expect(
      create(undefined, { claimedContinuation: false, sessionId: "sess_other" }),
    ).resolves.toMatchObject({ created: false, sessionId: "sess_other" });

    const owned = await create("sess_owner", { claimedContinuation: true, sessionId: "unused" });
    expect(owned).toMatchObject({ created: false, sessionId: "sess_owner" });
    expect(owned.runtime.createSession).not.toHaveBeenCalled();
  });

  describe("origin hop limit", () => {
    function agentAuth(hops?: number): SessionAuthContext {
      return {
        attributes:
          hops === undefined
            ? {}
            : sessionOriginAttributes({ principal: "person-1", kind: "person", hops }),
        authenticator: "board",
        principalId: "agent-b",
        principalType: "agent",
      };
    }

    function addressFor(runtime: Runtime, maxOriginHops?: number) {
      return createChannelAddress({
        adapter: { kind: "http" },
        channelName: "board",
        continuationToken: "thread",
        runtime,
        ...(maxOriginHops !== undefined && { maxOriginHops }),
      });
    }

    async function captureLogs<T>(run: () => Promise<T>): Promise<readonly LogRecord[]> {
      const records: LogRecord[] = [];
      setLogRecordSubscriber((record) => records.push(record));
      try {
        await run().catch(() => undefined);
      } finally {
        setLogRecordSubscriber(undefined);
      }
      return records;
    }

    it("accepts a wake one hop below the limit and drops one at the limit", async () => {
      const runtime = createRuntime();
      const address = addressFor(runtime);
      await address.send("wake", { auth: agentAuth(7) });
      expect(runtime.dispatchContinuation).toHaveBeenCalledTimes(1);

      const records = await captureLogs(() => address.send("wake", { auth: agentAuth(8) }));
      await expect(address.send("wake", { auth: agentAuth(8) })).rejects.toBeInstanceOf(
        SessionOriginHopLimitError,
      );
      expect(runtime.dispatchContinuation).toHaveBeenCalledTimes(1);
      expect(runtime.createSession).not.toHaveBeenCalled();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        level: "warn",
        namespace: "channel.address",
        message: "origin hop limit reached; wake dropped",
        fields: {
          maxOriginHops: 8,
          originHops: 8,
          originKind: "person",
          originPrincipal: "person-1",
          principalId: "agent-b",
        },
      });
    });

    it("creates no session for a dropped wake that would start one", async () => {
      const runtime = createRuntime();
      (runtime.dispatchContinuation as ReturnType<typeof vi.fn>).mockResolvedValue({
        status: "session_not_active",
      });
      const address = addressFor(runtime);
      await expect(
        address.send("wake", { auth: agentAuth(8), [startsNewAddress]: true }),
      ).rejects.toBeInstanceOf(SessionOriginHopLimitError);
      await expect(address.create({ auth: agentAuth(9) })).rejects.toBeInstanceOf(
        SessionOriginHopLimitError,
      );
      expect(runtime.createSession).not.toHaveBeenCalled();
      expect(runtime.dispatchContinuation).not.toHaveBeenCalled();
    });

    it("honors a lower and a higher maxOriginHops", async () => {
      const lower = createRuntime();
      await expect(
        addressFor(lower, 2).send("wake", { auth: agentAuth(2) }),
      ).rejects.toBeInstanceOf(SessionOriginHopLimitError);
      await addressFor(lower, 2).send("wake", { auth: agentAuth(1) });
      expect(lower.dispatchContinuation).toHaveBeenCalledTimes(1);

      const higher = createRuntime();
      await addressFor(higher, 20).send("wake", { auth: agentAuth(8) });
      expect(higher.dispatchContinuation).toHaveBeenCalledTimes(1);
    });

    it("does not affect an auth without origin attributes", async () => {
      const runtime = createRuntime();
      await addressFor(runtime, 1).send("wake", { auth: agentAuth() });
      await addressFor(runtime, 1).send("wake", { auth: null });
      expect(runtime.dispatchContinuation).toHaveBeenCalledTimes(2);
    });
  });
});
