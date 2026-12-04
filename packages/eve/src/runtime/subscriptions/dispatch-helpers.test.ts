import { describe, expect, it, vi } from "vitest";
import { isCompiledChannel } from "#channel/compiled-channel.js";
import type { Runtime } from "#channel/types.js";
import { defineChannel, POST } from "#public/definitions/channel.js";
import type { ResolvedChannelDefinition } from "#runtime/types.js";
import { createConnectionEventDispatchers } from "./dispatch-helpers.js";

function createTestRuntime() {
  const dispatched: Array<{ sessionId: string; command: { idempotencyKey?: string } }> = [];
  const dispatchSession = vi.fn(
    async (input: { sessionId: string; command: { idempotencyKey?: string } }) => {
      dispatched.push(input);
      return { status: "accepted" as const, sessionId: "s-1" };
    },
  );
  const dispatchContinuation = vi.fn(async () => ({
    status: "accepted" as const,
    sessionId: "s-2",
  }));
  const runtime = {
    dispatchSession,
    dispatchContinuation,
  } as Partial<Runtime> as Runtime;
  return { runtime, dispatched };
}

function createTargetChannel(name: string) {
  const received: Array<{ message: unknown; idempotencyKey?: string }> = [];
  const channel = defineChannel<undefined, void, { channelId: string; threadTs?: string }>({
    routes: [POST(`/eve/v1/${name}`, async () => new Response("ok"))],
    async receive({ message, idempotencyKey }) {
      received.push({ message, idempotencyKey });
      return {
        deliveryId: "d-1",
        sessionId: "s-target",
        result: async () => ({
          deliveryId: "d-1",
          sessionId: "s-target",
          outcome: "handled",
          status: "completed",
          sessionEnded: false,
          reply: undefined,
          data: undefined,
          interactions: [],
        }),
        stream: async function* () {},
      };
    },
  });
  if (!isCompiledChannel(channel)) throw new Error("Expected compiled channel");
  const compiled = channel;
  const resolved: ResolvedChannelDefinition = {
    adapter: compiled.adapter,
    definition: compiled,
    fetch: async () => new Response("ok"),
    logicalPath: `agent/channels/${name}.ts`,
    method: "POST",
    name,
    receive: compiled.receive,
    sourceId: `channel:${name}`,
    sourceKind: "module",
    urlPath: `/eve/v1/${name}`,
  };
  return { channel, resolved, received };
}

describe("createConnectionEventDispatchers", () => {
  it("routes to() to an authored channel and derives a deterministic default idempotencyKey", async () => {
    const { runtime } = createTestRuntime();
    const slack = createTargetChannel("slack");

    const first = createConnectionEventDispatchers({
      runtime,
      channels: [slack.resolved],
      connectionName: "stripe",
      deliveryId: "evt_123",
    });
    const retry = createConnectionEventDispatchers({
      runtime,
      channels: [slack.resolved],
      connectionName: "stripe",
      deliveryId: "evt_123",
    });

    await first.to(slack.channel, { channelId: "C1", threadTs: "1.0" }).send("Payment failed", {
      auth: null,
    });
    await retry.to(slack.channel, { threadTs: "1.0", channelId: "C1" }).send("Payment failed", {
      auth: null,
    });

    const firstKey = slack.received[0]?.idempotencyKey;
    const retryKey = slack.received[1]?.idempotencyKey;
    expect(firstKey).toMatch(/^eve-conn-event:[a-f0-9]{64}$/);
    expect(retryKey).toBe(firstKey);
  });

  it("distinguishes repeated sends, different targets, and different deliveries while honoring explicit keys", async () => {
    const { runtime } = createTestRuntime();
    const slack = createTargetChannel("slack");
    const linear = createTargetChannel("linear");

    const dispatchers = createConnectionEventDispatchers({
      runtime,
      channels: [slack.resolved, linear.resolved],
      connectionName: "stripe",
      deliveryId: "evt_123",
    });

    await dispatchers.to(slack.channel, { channelId: "C1" }).send("Alert", { auth: null });
    await dispatchers.to(slack.channel, { channelId: "C1" }).send("Alert", { auth: null });
    await dispatchers.to(linear.channel, { channelId: "C1" }).send("Alert", { auth: null });
    await dispatchers.to(slack.channel, { channelId: "C1" }).send("Alert", {
      auth: null,
      idempotencyKey: "custom-key",
    });

    const otherDelivery = createConnectionEventDispatchers({
      runtime,
      channels: [slack.resolved],
      connectionName: "stripe",
      deliveryId: "evt_456",
    });
    await otherDelivery.to(slack.channel, { channelId: "C1" }).send("Alert", { auth: null });

    const key1 = slack.received[0]?.idempotencyKey;
    const key2 = slack.received[1]?.idempotencyKey;
    const keyLinear = linear.received[0]?.idempotencyKey;
    const keyCustom = slack.received[2]?.idempotencyKey;
    const keyOtherDelivery = slack.received[3]?.idempotencyKey;

    expect(new Set([key1, key2, keyLinear, keyOtherDelivery]).size).toBe(4);
    expect(keyCustom).toBe("custom-key");
  });

  it("defaults idempotencyKey on attachSession().send() and preserves explicit keys", async () => {
    const { runtime, dispatched } = createTestRuntime();
    const first = createConnectionEventDispatchers({
      runtime,
      channels: [],
      connectionName: "bird",
      deliveryId: "del_1",
    });
    const retry = createConnectionEventDispatchers({
      runtime,
      channels: [],
      connectionName: "bird",
      deliveryId: "del_1",
    });

    await first.attachSession("sess-1").send("New email", { auth: null });
    await retry.attachSession("sess-1").send("New email", { auth: null });
    await first.attachSession("sess-1").send("New email", {
      auth: null,
      idempotencyKey: "explicit-session-key",
    });

    expect(dispatched[0]?.command.idempotencyKey).toMatch(/^eve-conn-event:[a-f0-9]{64}$/);
    expect(dispatched[1]?.command.idempotencyKey).toBe(dispatched[0]?.command.idempotencyKey);
    expect(dispatched[2]?.command.idempotencyKey).toBe("explicit-session-key");
  });
});
