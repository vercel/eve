import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { defineDynamic } from "#dynamic/definition.js";
import { createAgent } from "#embed/create-agent.js";
import { mockModel } from "#evals/mock-model.js";
import { createInitialSessionValues } from "#execution/initial-session-values.js";
import { stampSessionIdentity } from "#execution/session/owner-boot.js";
import { applySessionStateDelta } from "#execution/session/state-delta.js";
import { holdSessionAgent } from "#execution/session/session-agent.js";
import { writeAgentReference } from "#execution/session/session-agent-key.js";
import { turnStepOn, type SessionStepHost } from "#execution/session/turn-step.js";
import { TurnCancelledError } from "#harness/turn-cancellation.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";

const host: SessionStepHost = {
  createRuntime: () => {
    throw new Error("Unexpected createRuntime call");
  },
  setAttributes: async () => undefined,
};

function sink(): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({ write() {} });
}

describe("turnStep cancelled while it restores live definitions", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("settles the turn as cancelled instead of throwing", async () => {
    const sessionId = "sess-restore-cancel";
    const channelKind = "channel:chat";
    const continuationToken = `${channelKind}:${sessionId}`;
    let modelCalls = 0;
    const loading = Promise.withResolvers<void>();
    const finishLoading = Promise.withResolvers<void>();
    let gateLoads = false;

    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      channels: {
        chat: defineChannel({
          events: { "turn.started"() {} },
          routes: [POST("/messages", async () => new Response(null, { status: 204 }))],
        }),
      },
      defaultTools: false,
      experimental: { workflow: { modelCallsPerStep: 1 } },
      model: mockModel(() => {
        modelCalls += 1;
        if (modelCalls === 1) {
          return { toolCalls: [{ id: "call-1", input: { id: "a" }, name: "lookup" }] };
        }
        return { text: "Done." };
      }),
      name: "restore-cancel",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: {
        lookup: defineDynamic(async () => {
          if (gateLoads) {
            loading.resolve();
            await finishLoading.promise;
          }
          return defineTool({
            description: "Look up an item",
            inputSchema: z.object({ id: z.string() }),
            execute: async ({ id }) => ({ found: id }),
          });
        }),
      },
    });

    const release = holdSessionAgent(agent);
    try {
      const runStep = turnStepOn(host);
      const initial = createInitialSessionValues({ continuationToken, sessionId });
      const [refKey, refValue] = writeAgentReference(agent.reference);
      const initialSerializedContext = stampSessionIdentity(
        {
          [refKey]: refValue,
          "eve.auth": null,
          "eve.stateLayout": 1,
          "eve.channel": { kind: channelKind, state: {} },
          "eve.channelDelivery": {
            channelKind,
            channelName: "chat",
            deliveryId: "delivery-initial",
          },
          "eve.continuationToken": continuationToken,
        },
        sessionId,
      );
      const first = await runStep({
        history: initial.history,
        input: {
          delivery: {
            deliveryMetadata: [
              {
                ...createChannelDeliveryMetadata({ channelKind, channelName: "chat" }),
                payloadIndex: 0,
              },
            ],
            kind: "deliver",
            payloads: [{ message: "Look it up." }],
          },
        },
        serializedContext: initialSerializedContext,
        sessionState: initial.state,
        sessionWritable: sink(),
      });
      expect(first.action).toBe("continue");
      const values = applySessionStateDelta(
        {
          history: initial.history,
          serializedContext: initialSerializedContext,
          sessionState: initial.state,
        },
        first.stateDelta,
      );

      // The next step runs as if in a fresh process: live definitions are gone
      // and are evaluated again. A cancel lands while they load.
      vi.stubEnv("EVE_DEFINITIONS_COLD", "1");
      gateLoads = true;
      const cancel = new AbortController();
      const second = runStep({
        abortSignal: cancel.signal,
        ...values,
        input: undefined,
        sessionWritable: sink(),
      });
      await loading.promise;
      cancel.abort(new TurnCancelledError());
      finishLoading.resolve();

      const result = await second;
      expect(result.action).toBe("cancelled");
      expect(modelCalls).toBe(1);
    } finally {
      finishLoading.resolve();
      release();
    }
  });
});
