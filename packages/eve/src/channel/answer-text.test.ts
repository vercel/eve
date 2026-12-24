import { describe, expect, it } from "vitest";

import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { createChannelHandler } from "#hosts/runtime/channel-route.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { createScriptedModel } from "#testing/scripted-model.js";

describe("answerText", () => {
  it("reaches the deliver hook on the message that starts a session and on later ones", async () => {
    const seen: (string | undefined)[] = [];
    const channel = defineChannel({
      routes: [
        POST("/messages", async (req, { from }) => {
          const { answerText, message, token } = (await req.json()) as {
            answerText: string;
            message: string;
            token: string;
          };
          await (await from(token).send(message, { answerText, auth: null })).result();
          return new Response(null, { status: 204 });
        }),
      ],
      state: {},
      deliver(payload) {
        seen.push(payload.answerText);
      },
    });
    const agent = createAgent(
      {
        limits: { sessionTimeoutMs: false },
        model: markMockModel(createScriptedModel(() => "ok").model),
        modelContextWindowTokens: 200_000,
        name: "answer-text",
        sandbox: JustBashSandbox.environment({ idleTimeoutMs: 0 }),
      },
      { channels: { chat: channel } },
    );
    const handle = createChannelHandler(agent, "chat");
    const token = crypto.randomUUID();
    try {
      await handle(
        new Request("https://agent.example.com/messages", {
          body: JSON.stringify({ answerText: "hello", message: "Alice: hello", token }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      await handle(
        new Request("https://agent.example.com/messages", {
          body: JSON.stringify({ answerText: "thanks", message: "Alice: thanks", token }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(seen).toEqual(["hello", "thanks"]);
    } finally {
      await agent.close();
    }
  });
});
