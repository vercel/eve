import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";

import { startInProcessHttpServer } from "#cli/dev/in-process-http.js";
import { Client } from "#client/index.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { defineDynamic } from "#dynamic/definition.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { textStreamResult } from "#internal/testing/approval-resume.js";
import { createTestRuntime } from "#internal/testing/app-harness.js";
import { defineAgent } from "#public/definitions/agent.js";
import { defineChannel, WS } from "#public/definitions/channel.js";
import { createBundledRuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";

describe("in-process HTTP dev server", () => {
  it("serves eve/client over H3 + createHostRouteTable with zero Nitro", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("Hello over plain Node HTTP."),
        modelId: "in-process-http-scripted",
        provider: "eve-test",
      }),
    );
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "http-dev-agent",
      },
    });

    const previousEveDev = process.env.EVE_DEV;
    process.env.EVE_DEV = "1";
    try {
      await test.run(async () => {
        const bundle = await getCompiledRuntimeAgentBundle({
          compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
        });
        const agent = fromCompiledBundle(bundle);
        const server = await startInProcessHttpServer({ agent });
        try {
          const client = new Client({ baseUrl: server.url });
          const health = await client.health();
          expect(health.ok).toBe(true);

          const created = await client.sessions.create({ message: "Say hello." });
          const reply = await created.delivery.result();
          expect(reply.reply).toBe("Hello over plain Node HTTP.");
          await created.session.end();
        } finally {
          await server.close();
        }
      });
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
    const test = await createTestRuntime({
      agent: {
        definition: defineAgent({
          model: defineDynamic(() => ({ model, modelContextWindowTokens: 200_000 })),
        }),
        name: "ws-dev-agent",
      },
      modules: [
        {
          loadNamespace: async () => ({
            default: defineChannel({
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
          }),
          logicalPath: "channels/rooms.ts",
        },
      ],
    });

    await test.run(async () => {
      const bundle = await getCompiledRuntimeAgentBundle({
        compiledArtifactsSource: createBundledRuntimeCompiledArtifactsSource(),
      });
      const agent = fromCompiledBundle(bundle);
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
  });
});
