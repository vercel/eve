import { describe, expect, it } from "vitest";

import { createChannelOperations } from "#channel/channel-operations.js";
import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { createAgent } from "#embed/create-agent.js";
import { createLocalRuntime } from "#hosts/local/runtime.js";
import { workflowStepHost } from "#testing/session-host/in-process-host.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createScriptedModel } from "#testing/scripted-model.js";

describe("answerText", () => {
  it("reaches the deliver hook on the message that starts a session and on later ones", async () => {
    const seen: (string | undefined)[] = [];
    const channel = defineChannel({
      routes: [POST("/messages", async () => new Response(null, { status: 204 }))],
      state: {},
      deliver(payload) {
        seen.push(payload.answerText);
      },
    });
    const agent = await createAgent({
      appRoot: "/virtual/eve-memory-app",
      channels: { chat: channel },
      limits: { sessionTimeoutMs: false },
      model: markMockModel(createScriptedModel(() => "ok").model),
      modelContextWindowTokens: 200_000,
      name: "answer-text",
      sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
    });
    const runtime = createLocalRuntime({ agent }, { stepHost: workflowStepHost() });
    try {
      const { from } = createChannelOperations({
        adapter: { kind: "channel:chat" },
        channelName: "chat",
        runtime,
      });
      const address = from(crypto.randomUUID());
      await (await address.send("Alice: hello", { answerText: "hello", auth: null })).result();
      await (await address.send("Alice: thanks", { answerText: "thanks", auth: null })).result();
      expect(seen).toEqual(["hello", "thanks"]);
    } finally {
      await runtime.dispose();
    }
  });
});
