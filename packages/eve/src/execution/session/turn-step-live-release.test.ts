import { describe, expect, it } from "vitest";
import { z } from "zod";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { createAgent } from "#embed/create-agent.js";
import { mockModel } from "#evals/mock-model.js";
import { createInitialSessionValues } from "#execution/initial-session-values.js";
import { stampSessionIdentity } from "#execution/session/owner-boot.js";
import { turnStepOn, type SessionStepHost } from "#execution/session/turn-step.js";
import { applySessionStateDelta } from "#execution/session/state-delta.js";
import { eveGlobalRegistry } from "#shared/eve-global.js";
import { askQuestion } from "#public/tools/ask-question.js";
import { defineDynamic as defineDynamicTool } from "#tools/dynamic.js";
import { holdSessionAgent, type SessionAgent } from "#execution/session/session-agent.js";
import { writeAgentReference } from "#execution/session/session-agent-key.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { defineTool } from "#tools/definition.js";

const routes = [POST("/messages", async () => new Response(null, { status: 204 }))];

function createSinkWritable(): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    write() {},
  });
}

function createTurnStepInput(
  agent: SessionAgent,
  sessionId: string,
  message: string,
  channelKind = "channel:chat",
) {
  const continuationToken = `${channelKind}:${sessionId}`;
  const initial = createInitialSessionValues({ continuationToken, sessionId });
  const [refKey, refValue] = writeAgentReference(agent.reference);
  return {
    history: initial.history,
    input: {
      delivery: {
        deliveryMetadata: [
          {
            ...createChannelDeliveryMetadata({
              channelKind,
              channelName: "chat",
            }),
            payloadIndex: 0,
          },
        ],
        kind: "deliver" as const,
        payloads: [{ message }],
      },
    },
    serializedContext: stampSessionIdentity(
      {
        [refKey]: refValue,
        "eve.auth": null,
        "eve.capabilities": { requestInput: true },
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
    ),
    sessionState: initial.state,
    sessionWritable: createSinkWritable(),
  };
}

function createStepHost(): SessionStepHost {
  return {
    createRuntime: () => {
      throw new Error("Unexpected createRuntime call in turnStepOn live-release test");
    },
    setAttributes: async () => undefined,
  };
}

function liveEntriesFor(sessionId: string): number {
  const table = eveGlobalRegistry().get("eve.cached-slot.live-sessions") as
    | Map<string, Map<string, unknown>>
    | undefined;
  let count = 0;
  for (const [key, entries] of table ?? []) {
    if (key.split("\0")[1] === sessionId) count += entries.size;
  }
  return count;
}

describe("turnStepOn live dynamic definitions", () => {
  it("releases live definitions when the step pauses waiting for the user", async () => {
    const lookup = defineTool({
      description: "Look up an item",
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => ({ found: id }),
    });

    const agent = await createAgent({
      appRoot: "/virtual/eve-live-release-app",
      channels: { chat: defineChannel({ events: { "turn.settled"() {} }, routes }) },
      defaultTools: false,
      experimental: { workflow: { modelCallsPerStep: 8 } },
      model: mockModel(({ toolResults }) => {
        if (toolResults.length === 0) {
          return { toolCalls: [{ id: "call-1", input: { id: "a" }, name: "lookup" }] };
        }
        return {
          toolCalls: [
            {
              id: "ask-1",
              input: {
                options: [
                  { description: "First", label: "A" },
                  { description: "Second", label: "B" },
                ],
                question: "Which one?",
              },
              name: "ask_question",
            },
          ],
        };
      }),
      name: "live-release-paused",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      tools: {
        ask_question: askQuestion,
        dyn: defineDynamicTool(() => ({ lookup })),
      },
    });

    const release = holdSessionAgent(agent);
    try {
      const sessionId = "sess-live-release-paused";
      const runStep = turnStepOn(createStepHost());
      let input: Parameters<typeof runStep>[0] = createTurnStepInput(
        agent,
        sessionId,
        "Look it up, then ask me.",
      );
      let result = await runStep(input);
      for (let steps = 0; result.action === "continue" && steps < 10; steps++) {
        input = { ...input, ...applySessionStateDelta(input, result.stateDelta), input: undefined };
        result = await runStep(input);
      }
      expect(result).toMatchObject({ action: "paused", on: "interaction" });
      expect(liveEntriesFor(sessionId)).toBe(0);
    } finally {
      release();
    }
  });
});
