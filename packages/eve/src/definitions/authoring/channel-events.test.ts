import { afterEach, describe, expect, it, vi } from "vitest";

import { buildAdapterContext } from "#channel/adapter-context.js";
import { callAdapterEventHandler, type ChannelAdapter } from "#channel/adapter.js";
import { isCompiledChannel, type CompiledChannel } from "#channel/compiled-channel.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { SessionKey } from "#context/keys.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import type { SessionEvent } from "#protocol/session-event.js";
import { emptySessionView, foldLine } from "#protocol/session-projection/fold.js";
import { turn } from "#protocol/session-projection/public-view.js";
import { defineChannel, type ChannelEventContext } from "#definitions/authoring/channel.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function adapterOf(channel: unknown): ChannelAdapter<any> {
  return (channel as CompiledChannel<any, any, any>).adapter;
}

function sessionContext(): ContextContainer {
  const ctx = new ContextContainer();
  ctx.setVirtualContext(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: "session_1",
    turn: { id: "turn_0", sequence: 0 },
  });
  enterSessionProjection(ctx, undefined);
  return ctx;
}

const SETTLED: SessionEvent = {
  data: { outcome: "completed", turnId: "turn_0" },
  scope: { turnId: "turn_0" },
  type: "turn.settled",
} as SessionEvent;

describe("defineChannel delivery", () => {
  it.each([false, true])("preserves input when a %s async hook returns void", async (asyncHook) => {
    const merge = (
      payload: import("#shared/channel-delivery.js").ChannelDelivery<{ count: number }>,
      channel: { state: { count: number } },
    ) => {
      channel.state.count += payload.state?.count ?? 0;
    };
    const channel = defineChannel<{ count: number }, { state: { count: number } }>({
      state: { count: 0 },
      context: (state) => ({ state }),
      deliver: asyncHook ? async (payload, channel) => merge(payload, channel) : merge,
      routes: [],
    });
    const adapter = adapterOf(channel);
    const ctx = sessionContext();
    const adapterCtx = buildAdapterContext(adapter, ctx);
    const payload = attachClientContext(
      attachInputText(
        {
          message: "A wrapped message",
          answers: [{ interactionId: "question_1", text: "yes" }],
          context: ["Saved context"],
          outputSchema: { type: "object" },
          state: { count: 2 },
        },
        "yes",
      ),
      ["Turn-only context"],
    );
    const result = await adapter.deliver!(payload, adapterCtx);
    expect(result).toMatchObject({
      message: payload.message,
      answers: payload.answers,
      context: payload.context,
      outputSchema: payload.outputSchema,
    });
    expect(adapterCtx.state.count).toBe(2);
    expect(readInputText(result ?? undefined)).toBe("yes");
    expect(readClientContext(result ?? undefined)).toEqual(["Turn-only context"]);
  });

  it("ignores an empty replacement even when the input has private context", async () => {
    const adapter = adapterOf(defineChannel({ routes: [], deliver: () => ({}) }));
    const payload = attachClientContext(attachInputText({ message: "Alice's notes" }, "yes"), [
      "Turn-only context",
    ]);
    expect(
      await adapter.deliver!(payload, buildAdapterContext(adapter, sessionContext())),
    ).toBeUndefined();
  });

  it("runs a deliver-only channel and preserves private context and metadata on a replacement", async () => {
    const adapter = adapterOf(
      defineChannel({
        routes: [],
        deliver: () => ({ message: "Transformed message", metadata: undefined }) as never,
      }),
    );
    const payload = attachClientContext(
      attachInputText({ message: "Original message", metadata: { prNumber: 42 } }, "yes"),
      ["Turn-only context"],
    );
    const result = await adapter.deliver!(payload, buildAdapterContext(adapter, sessionContext()));
    expect(result?.message).toBe("Transformed message");
    expect(result?.metadata).toEqual({ prNumber: 42 });
    expect(readInputText(result ?? undefined)).toBe("yes");
    expect(readClientContext(result ?? undefined)).toEqual(["Turn-only context"]);
  });
  it("shows a deliver hook the answer text, and lets a replacement change it", async () => {
    const seen: (string | undefined)[] = [];
    const adapter = adapterOf(
      defineChannel({
        routes: [],
        deliver: (payload) => {
          seen.push(payload.answerText);
          return { message: payload.message, answerText: "2" };
        },
      }),
    );
    const payload = attachInputText({ message: "Alice: the second one" }, "the second one");
    const result = await adapter.deliver!(payload, buildAdapterContext(adapter, sessionContext()));
    expect(seen).toEqual(["the second one"]);
    expect(result?.message).toBe("Alice: the second one");
    expect(readInputText(result ?? undefined)).toBe("2");
  });
});

describe("defineChannel events", () => {
  it("hands a handler the event and a context holding the channel's own context", async () => {
    const seen: { event?: unknown; ctx?: ChannelEventContext<{ label: string }> } = {};
    const channel = defineChannel<{ count: number }, { label: string }>({
      context: () => ({ label: "thread" }),
      events: {
        "turn.settled"(event, ctx) {
          seen.event = event;
          seen.ctx = ctx;
        },
      },
      routes: [],
      state: { count: 0 },
    });
    const adapter = adapterOf(channel);
    const ctx = sessionContext();
    const view = emptySessionView();
    foldLine(
      view,
      {
        at: "2026-10-19T00:00:00.000Z",
        facts: [
          {
            type: "turn.started",
            data: { turnId: "turn_0", cause: { deliveryId: "d" }, follows: null },
          },
          SETTLED,
        ],
      },
      3,
    );
    await contextStorage.run(ctx, () =>
      callAdapterEventHandler(adapter, SETTLED, {
        ...buildAdapterContext(adapter, ctx),
        position: { index: 0, line: 3 },
        view,
      }),
    );

    expect(seen.event).toBe(SETTLED);
    expect(seen.ctx?.channel.label).toBe("thread");
    expect(seen.ctx?.position).toEqual({ index: 0, line: 3 });
    expect(seen.ctx?.view).not.toHaveProperty("turns");
    expect(turn(seen.ctx!.view, "turn_0")?.outcome).toBe("completed");
    expect(seen.ctx?.session.id).toBe("session_1");
    expect(seen.ctx).not.toHaveProperty("scope");
  });

  it("lets a handler keep state on its channel context across events", async () => {
    const channel = defineChannel<{ count: number }, { state: { count: number } }>({
      context: (state) => ({ state }),
      events: {
        "turn.settled"(_event, { channel }) {
          channel.state.count += 1;
        },
      },
      routes: [],
      state: { count: 0 },
    });
    const adapter = adapterOf(channel);
    const ctx = sessionContext();
    const adapterCtx = buildAdapterContext(adapter, ctx);
    await contextStorage.run(ctx, async () => {
      await callAdapterEventHandler(adapter, SETTLED, adapterCtx);
      await callAdapterEventHandler(adapter, SETTLED, adapterCtx);
    });

    expect(adapterCtx.state).toEqual({ count: 2 });
  });

  it("waits for waitUntil work without a publisher, and logs its rejection instead of throwing", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const channel = defineChannel<{ count: number }, { state: { count: number } }>({
      context: (state) => ({ state }),
      events: {
        "turn.settled"(_event, ctx) {
          ctx.waitUntil(
            (async () => {
              await new Promise((resolve) => setTimeout(resolve, 5));
              ctx.channel.state.count += 1;
            })(),
          );
          ctx.waitUntil(Promise.reject(new Error("Rate limited.")));
        },
      },
      routes: [],
      state: { count: 0 },
    });
    const adapter = adapterOf(channel);
    const ctx = sessionContext();
    const adapterCtx = buildAdapterContext(adapter, ctx);
    const handler = adapter["turn.settled"] as (
      event: SessionEvent,
      ctx: typeof adapterCtx,
    ) => Promise<void>;
    await contextStorage.run(ctx, () => handler(SETTLED, adapterCtx));

    expect(adapterCtx.state).toEqual({ count: 1 });
    expect(errors).toHaveBeenCalledWith(
      expect.stringContaining("a channel event handler's waitUntil work failed"),
      expect.objectContaining({ eventType: "turn.settled" }),
    );
  });

  it.each(["turn.setled", "made.up.name", "*", "toString"])(
    "rejects unknown event key %s while preserving valid and removed-key handling",
    (unknownKey) => {
      const events = {
        "session.started": () => {},
        [unknownKey]: () => {},
      };
      expect(() => defineChannel({ routes: [], events: events as never })).toThrow(
        `A channel handles unknown event "${unknownKey}".`,
      );
    },
  );

  it("keeps the removed-key migration message and accepts committed", () => {
    expect(() =>
      defineChannel({ routes: [], events: { "message.completed": () => {} } as never }),
    ).toThrow("Key on `content.completed`");

    expect(() =>
      defineChannel({
        routes: [],
        events: {
          committed: () => {},
          "turn.settled": () => {},
        },
      }),
    ).not.toThrow();
  });
});

describe("defineChannel subscriptions", () => {
  it.each([
    ["a list", []],
    ["a function", () => []],
    ["an async function", async () => []],
  ])("accepts a catalog that is %s", async (_label, catalog) => {
    const channel = defineChannel({
      routes: [],
      experimental: { subscriptions: { onEvent: () => null, catalog } },
    });
    expect(isCompiledChannel(channel) && channel.catalog).toBe(catalog);
  });

  it("throws when experimental.subscriptions has no catalog", () => {
    expect(() =>
      defineChannel({
        routes: [],
        experimental: { subscriptions: { onEvent: () => null } as never },
      }),
    ).toThrow("experimental.subscriptions requires `catalog`");
  });
});

describe("defineChannel preserveAuthAttributes", () => {
  it("deduplicates keys on the adapter and omits empty lists", () => {
    const channel = defineChannel({
      preserveAuthAttributes: ["action_token", "action_token", "trace_id"],
      routes: [],
    });
    expect(adapterOf(channel).kind).toBe("defineChannel");
    expect(adapterOf(channel).preserveAuthAttributes).toEqual(["action_token", "trace_id"]);

    const empty = defineChannel({ preserveAuthAttributes: [], routes: [] });
    expect(adapterOf(empty).preserveAuthAttributes).toBeUndefined();
  });

  it.each([
    ["empty string", [""], /nonempty strings/],
    ["whitespace string", [" "], /nonempty strings/],
    ["__proto__", ["__proto__"], /cannot include "__proto__"/],
    ["eve:forwarded-by", ["eve:forwarded-by"], /cannot include "eve:forwarded-by"/],
  ])("rejects %s", (_label, preserveAuthAttributes, pattern) => {
    expect(() => defineChannel({ preserveAuthAttributes, routes: [] })).toThrow(pattern);
  });
});
