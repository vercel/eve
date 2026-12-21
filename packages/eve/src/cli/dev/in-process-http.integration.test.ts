import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { Client } from "#client/index.js";
import { createAgent } from "#embed/create-agent.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#testing/scripted-model.js";
import { z } from "zod";
import { defineChannel, POST, WS } from "#definitions/authoring/channel.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { mockModel } from "#evals/mock-model.js";

describe("in-process HTTP dev server", () => {
  it("serves eve/client over H3 + createHostRouteTable with zero Nitro", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Hello over plain Node HTTP."),
        modelId: "in-process-http-scripted",
        provider: "eve-test",
      }),
    );
    const agent = await createAgent({
      model,
      modelContextWindowTokens: 200_000,
      name: "http-dev-agent",
      sandbox: JustBashSandbox.environment(),
    });

    const previousEveDev = process.env.EVE_DEV;
    process.env.EVE_DEV = "1";
    try {
      const server = await startInProcessHttpServer({ agent });
      try {
        const client = new Client({ baseUrl: server.url });
        const health = await client.health();
        expect(health.ok).toBe(true);

        const created = await client.sessions.create({ message: "Say hello." });
        const events = [];
        for await (const event of created.delivery.stream()) events.push(event);
        const reply = await created.delivery.result();
        expect(reply.reply).toBe("Hello over plain Node HTTP.");
        expect(events.some((event) => event.type === "content.delta")).toBe(true);
        await created.session.end();

        const delayed = await client.sessions.create({ message: "Say hello again." });
        await new Promise((r) => setTimeout(r, 80));
        const delayedEvents = [];
        for await (const event of delayed.delivery.stream()) delayedEvents.push(event);
        expect(delayedEvents.some((event) => event.type === "content.delta")).toBe(true);
        await delayed.session.end();
      } finally {
        await server.close();
      }
    } finally {
      if (previousEveDev === undefined) {
        delete process.env.EVE_DEV;
      } else {
        process.env.EVE_DEV = previousEveDev;
      }
    }
  });

  it("upgrades and dispatches authored WebSocket WS(...) channel routes", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "in-process-ws-scripted",
        provider: "eve-test",
      }),
    );
    const agent = await createAgent({
      channels: {
        rooms: defineChannel({
          routes: [
            WS("/eve/v1/rooms/:room/ws", async (_request, args) => ({
              open(peer) {
                peer.send(`joined:${args.params.room}`);
              },
              message(peer, message) {
                peer.send(`echo:${args.params.room}:${message.text()}`);
              },
            })),
          ],
        }),
      },
      model,
      modelContextWindowTokens: 200_000,
      name: "ws-dev-agent",
      sandbox: JustBashSandbox.environment(),
    });

    const server = await startInProcessHttpServer({ agent });
    try {
      const ws = new WebSocket(`${server.url.replace("http", "ws")}/eve/v1/rooms/alpha/ws`);
      const received: string[] = [];
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WebSocket timed out")), 5_000);
        ws.addEventListener("message", (event) => {
          received.push(String(event.data));
          if (received.length === 1) {
            ws.send("ping");
          } else {
            clearTimeout(timer);
            resolve();
          }
        });
        ws.addEventListener("error", () => {
          clearTimeout(timer);
          reject(new Error("WebSocket connection failed"));
        });
      });
      ws.close();
      expect(received).toEqual(["joined:alpha", "echo:alpha:ping"]);
    } finally {
      await server.close();
    }
  });

  it("delivers channel subscriptions via experimental.subscriptions.emit over HTTP", async () => {
    const model = mockModel({
      modelId: "in-process-sub-scripted",
      respond(request) {
        const subResult = request.toolResults.find((r) => r.name === "eve__subscribe");
        if (subResult !== undefined) {
          if (subResult.isError) {
            throw new Error(`eve__subscribe failed: ${JSON.stringify(subResult.output)}`);
          }
          return "subscribed";
        }
        if (request.lastUserMessage?.startsWith("SUBSCRIBE ")) {
          return {
            toolCalls: [
              {
                input: {
                  event: "build.failed",
                  input: { project: "web" },
                  source: "events",
                  ttlMs: 600_000,
                },
                name: "eve__subscribe",
              },
            ],
          };
        }
        return `HEARD:${request.lastUserMessage}`;
      },
    });
    const events = defineChannel({
      experimental: {
        subscriptions: {
          catalog: () => [
            {
              description: "Build failed.",
              inputSchema: z.strictObject({ project: z.string() }),
              name: "build.failed",
            },
          ],
          onEvent: ({ event }) => `Build event ${event.id} for ${String(event.data.project)}.`,
        },
      },
      routes: [
        POST("/events/emit", async (request, { experimental }) => {
          const body = (await request.json()) as { event: string; id: string; project: string };
          const delivered = await experimental.subscriptions.emit(
            body.event,
            { project: body.project },
            { data: { project: body.project }, id: body.id },
          );
          return Response.json({ delivered });
        }),
      ],
    });
    const agent = await createAgent({
      channels: { events },
      model: model as never,
      modelContextWindowTokens: 200_000,
      name: "sub-dev-agent",
    });
    const previousEveDev = process.env.EVE_DEV;
    process.env.EVE_DEV = "1";
    const server = await startInProcessHttpServer({ agent });
    try {
      const client = new Client({ baseUrl: server.url });
      const created = await client.sessions.create({ message: "SUBSCRIBE web" });
      const result = await created.delivery.result();
      expect(result.reply).toBe("subscribed");

      const res = await fetch(`${server.url}/events/emit`, {
        body: JSON.stringify({ event: "build.failed", id: "evt-1", project: "web" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      });
      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({ delivered: true });
      await created.session.end();
    } finally {
      await server.close();
      if (previousEveDev === undefined) delete process.env.EVE_DEV;
      else process.env.EVE_DEV = previousEveDev;
    }
  });
});
