import { describe, expect, it } from "vitest";

import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { ResponseSegment } from "#client/session-utils.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { createAgent } from "#embed/create-agent.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { workflowStepHost } from "#testing/session-host/in-process-host.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const channel = defineChannel({
  routes: [POST("/drop", async () => new Response("ok"))],
  state: {},
  deliver(payload) {
    return payload.message === "drop me" ? {} : undefined;
  },
});

async function nextTurn(reader: ReadableStreamDefaultReader<SessionStreamEvent>) {
  const segment = new ResponseSegment();
  const events: SessionStreamEvent[] = [];
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    events.push(next.value);
    if (segment.observe(next.value)) return events;
  }
  throw new Error("Session stream closed before turn settled.");
}

describe("pending session history", () => {
  it("keeps history from create() until a message the channel accepts", async () => {
    const continuationToken = "drop-history-session";
    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      channels: { drop: channel },
      model: markMockModel(createScriptedModel(() => "ok").model),
      modelContextWindowTokens: 200_000,
      name: "pending-history",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
    });
    const runtime = createLocalRuntime({ agent }, { stepHost: workflowStepHost() });
    try {
      const handle = await runtime.createSession({
        adapter: { kind: "channel:drop", state: {} },
        auth: null,
        channelName: "drop",
        continuationToken,
        input: {
          history: [
            { role: "user", text: "Earlier question" },
            { role: "assistant", text: "Earlier answer" },
          ],
        },
      });
      const reader = handle.events.getReader();
      try {
        const send = (message: string) =>
          runtime.dispatchContinuation({
            command: {
              delivery: createChannelDeliveryMetadata({
                channelKind: "channel:drop",
                channelName: "drop",
              }),
              kind: "send",
              payload: { message },
            },
            continuationToken,
          });
        await send("drop me");
        await send("hello");

        const turn = await nextTurn(reader);
        expect(
          turn.filter(({ type }) => type === "delivery.consumed").map(({ data }) => data),
        ).toEqual([
          expect.objectContaining({
            history: [
              { role: "user", text: "Earlier question" },
              { role: "assistant", text: "Earlier answer" },
            ],
            parts: [{ kind: "text", text: "hello" }],
          }),
        ]);
      } finally {
        reader.releaseLock();
      }
    } finally {
      await runtime.dispose();
    }
  });
});
