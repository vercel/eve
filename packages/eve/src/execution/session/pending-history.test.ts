import { describe, expect, it } from "vitest";

import { defineChannel, POST } from "#definitions/authoring/channel.js";
import { createChannelHandler } from "#hosts/runtime/channel-route.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { createScriptedModel } from "#testing/scripted-model.js";

const channel = defineChannel({
  routes: [
    POST("/create", async (req, { from }) => {
      const { history, token } = (await req.json()) as {
        history: readonly { readonly role: "user" | "assistant"; readonly text: string }[];
        token: string;
      };
      const created = await from(token).create({ auth: null, history });
      return Response.json({ sessionId: created.session.id });
    }),
    POST("/send", async (req, { from }) => {
      const { message, token } = (await req.json()) as { message: string; token: string };
      const delivery = await from(token).send(message, { auth: null });
      await delivery.result();
      return Response.json({ sessionId: delivery.sessionId });
    }),
  ],
  state: {},
  deliver(payload) {
    return payload.message === "drop me" ? {} : { message: payload.message };
  },
});

describe("pending session history", () => {
  it("keeps history from create() until a message the channel accepts", async () => {
    const continuationToken = "drop-history-session";
    const scripted = createScriptedModel(() => "ok");
    const agent = createAgent(
      {
        defaultTools: false,
        model: markMockModel(scripted.model),
        modelContextWindowTokens: 200_000,
        name: "pending-history",
      },
      { channels: { drop: channel } },
    );
    const handle = createChannelHandler(agent, "drop");
    try {
      const createResponse = await handle(
        new Request("https://agent.example.com/create", {
          body: JSON.stringify({
            history: [
              { role: "user", text: "Earlier question" },
              { role: "assistant", text: "Earlier answer" },
            ],
            token: continuationToken,
          }),
          headers: { "content-type": "application/json" },
          method: "POST",
        }),
      );
      expect(createResponse.status).toBe(200);
      const created = (await createResponse.json()) as { readonly sessionId: string };
      const send = async (message: string) => {
        const pending: Promise<unknown>[] = [];
        const response = await handle(
          new Request("https://agent.example.com/send", {
            body: JSON.stringify({ message, token: continuationToken }),
            headers: { "content-type": "application/json" },
            method: "POST",
          }),
          { waitUntil: (promise) => void pending.push(promise) },
        );
        expect(response.status).toBe(200);
        while (pending.length > 0) {
          await Promise.all(pending.splice(0));
        }
      };
      await send("drop me");
      await send("hello");

      expect(scripted.calls).toHaveLength(1);
      expect(JSON.stringify(scripted.calls[0]!.prompt)).toContain("Earlier question");
      expect(JSON.stringify(scripted.calls[0]!.prompt)).toContain("Earlier answer");
      expect(JSON.stringify(scripted.calls[0]!.prompt)).toContain("hello");
      expect(JSON.stringify(scripted.calls[0]!.prompt)).not.toContain("drop me");

      const events: SessionStreamEvent[] = [];
      for await (const event of agent.session(created.sessionId).stream({ follow: false })) {
        events.push(event);
      }
      expect(
        events.filter(({ type }) => type === "delivery.consumed").map(({ data }) => data),
      ).toEqual([
        expect.objectContaining({
          parts: [{ kind: "text", text: "hello" }],
        }),
      ]);
    } finally {
      await agent.close();
    }
  });
});
