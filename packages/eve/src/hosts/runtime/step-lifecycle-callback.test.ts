import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextContainer } from "#context/container.js";
import { SessionCallbackKey, SessionIdKey } from "#context/keys.js";
import { eveChannel } from "#eve-channel/index.js";
import { requestPublicDestination } from "#execution/public-destination.js";
import { commitOf } from "#harness/session-machine/commit.js";
import { stepProjection } from "#harness/session-machine/current.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { memory } from "#hosts/runtime/fenced-strategy.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { createRuntimeStepLifecycle } from "#hosts/runtime/step-lifecycle.js";
import { emptySessionView } from "#protocol/session-projection/fold.js";
import { createScriptedModel } from "#testing/scripted-model.js";

vi.mock("#execution/public-destination.js", () => ({
  UnsafeDestinationError: class UnsafeDestinationError extends Error {},
  requestPublicDestination: vi.fn(),
}));

describe("remote turn completion callbacks in runtime step lifecycle", () => {
  afterEach(() => {
    vi.mocked(requestPublicDestination).mockReset();
  });

  it("retries 404 CALLBACK_NOT_PENDING and reports per-turn usageDelta", async () => {
    const posted: Array<Record<string, unknown>> = [];
    let attempt = 0;
    vi.mocked(requestPublicDestination).mockImplementation(async (_url, _policy, init) => {
      attempt += 1;
      if (attempt <= 2) {
        return Response.json(
          {
            code: "CALLBACK_NOT_PENDING",
            error: "Session callback not pending.",
            ok: false,
          },
          { status: 404 },
        );
      }
      posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(null, { status: 202 });
    });

    const scripted = createScriptedModel([
      {
        text: "Turn 1 reply",
        usage: { inputTokens: 10, outputTokens: 5 },
      },
      {
        text: "Turn 2 reply",
        usage: { inputTokens: 20, outputTokens: 7 },
      },
    ]);
    const agent = createAgent(
      {
        instructions: "Answer briefly.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      { channels: { eve: eveChannel({ auth: () => null }) }, storage: memory() },
    );
    const embedded = createEmbeddedRuntime(agent, { channelName: "eve" });
    try {
      const created = await embedded.createSession({
        adapter: { kind: "eve" },
        auth: null,
        callback: {
          callId: "call-remote-1",
          subagentName: "remote_worker",
          token: "tok-remote-1",
          url: "https://parent.example.com/eve/v1/callback/tok-remote-1",
        },
        input: { message: "First" },
      });
      await expect.poll(() => posted.length, { timeout: 5_000 }).toBe(1);

      await embedded.dispatchSession({
        command: {
          auth: null,
          caller: {
            callId: "call-remote-2",
            replyTo: {
              kind: "callback",
              token: "tok-remote-2",
              url: "https://parent.example.com/eve/v1/callback/tok-remote-2",
            },
            subagentName: "remote_worker",
          },
          kind: "send",
          payload: { message: "Second" },
        },
        sessionId: created.sessionId,
      });
      await expect.poll(() => posted.length, { timeout: 5_000 }).toBe(2);

      expect(attempt).toBe(4);
      expect((posted[0]?.outcome as { usageDelta?: unknown })?.usageDelta).toMatchObject({
        inputTokens: 10,
        outputTokens: 5,
      });
      expect((posted[1]?.outcome as { usageDelta?: unknown })?.usageDelta).toMatchObject({
        inputTokens: 20,
        outputTokens: 7,
      });
    } finally {
      await agent.close();
    }
  });

  it("includes ownerless session spend in per-turn remote completion usageDelta", async () => {
    const posted: Array<Record<string, unknown>> = [];
    vi.mocked(requestPublicDestination).mockImplementation(async (_url, _policy, init) => {
      posted.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return new Response(null, { status: 202 });
    });
    const lifecycle = createRuntimeStepLifecycle();
    try {
      const ctx = new ContextContainer();
      stepProjection(ctx, undefined);
      ctx.set(SessionIdKey, "sess-ownerless");
      ctx.set(SessionCallbackKey, {
        callId: "call-ownerless",
        subagentName: "remote_worker",
        token: "tok-ownerless",
        url: "https://parent.example.com/eve/v1/callback",
      });
      const baseView = emptySessionView();
      const turn1View = {
        ...baseView,
        usage: {
          ...baseView.usage,
          total: {
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            inputTokens: 17,
            outputTokens: 6,
          },
        },
      };
      await lifecycle.port.onPublish?.({
        ctx,
        harness: { layers: [] } as never,
        history: [],
        publication: commitOf([
          {
            data: { outcome: "completed", turnId: "turn_1" },
            scope: { turnId: "turn_1" },
            type: "turn.settled",
          },
        ]),
        view: turn1View,
      });
      const turn2View = {
        ...baseView,
        usage: {
          ...baseView.usage,
          total: {
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            inputTokens: 37,
            outputTokens: 13,
          },
        },
      };
      await lifecycle.port.onPublish?.({
        ctx,
        harness: { layers: [] } as never,
        history: [],
        publication: commitOf([
          {
            data: { outcome: "completed", turnId: "turn_2" },
            scope: { turnId: "turn_2" },
            type: "turn.settled",
          },
        ]),
        view: turn2View,
      });

      expect(posted).toHaveLength(2);
      expect((posted[0]?.outcome as { usageDelta?: unknown })?.usageDelta).toMatchObject({
        inputTokens: 17,
        outputTokens: 6,
      });
      expect((posted[1]?.outcome as { usageDelta?: unknown })?.usageDelta).toMatchObject({
        inputTokens: 20,
        outputTokens: 7,
      });
    } finally {
      await lifecycle.close();
    }
  });

  it("retires in-process subscriptions when an embedded session ends", async () => {
    const retired: string[] = [];
    const symbol = Symbol.for("eve.in-process-subscriptions");
    const globals = globalThis as Record<PropertyKey, unknown>;
    const previous = globals[symbol];
    globals[symbol] = {
      retireSession: async (sessionId: string) => {
        retired.push(sessionId);
      },
    };
    const scripted = createScriptedModel(["Done."]);
    const agent = createAgent(
      {
        instructions: "Answer briefly.",
        model: scripted.model,
        modelContextWindowTokens: 128_000,
      },
      { storage: memory() },
    );
    try {
      await (await agent.session("sess-sub-retire").send("Hello")).result();
      await (await agent.session("sess-sub-retire").end()).result();
      expect(retired).toEqual(["sess-sub-retire"]);
    } finally {
      await agent.close();
      if (previous === undefined) {
        delete globals[symbol];
      } else {
        globals[symbol] = previous;
      }
    }
  });
});
