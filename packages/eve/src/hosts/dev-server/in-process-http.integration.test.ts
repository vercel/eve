import { MockLanguageModelV4 } from "ai/test";
import { afterEach, describe, expect, it } from "vitest";

import { startInProcessHttpServer } from "#hosts/dev-server/in-process-http.js";
import { Client } from "#client/index.js";
import { defineChannel, POST, WS } from "#definitions/authoring/channel.js";
import { createAgent } from "#embed/create-agent.js";
import { installedDurableHost, installedInProcessRuntime } from "#execution/hosts.js";
import { runWithInProcessWorkflowHost } from "#hosts/workflow/tools/in-process-shim.js";
import { createWebhook } from "#hosts/workflow/runtime/index.js";
import { DEVELOPMENT_PROXY_PEER_HEADER } from "#services/dev-client/address.js";
import { markMockModel } from "#internal/mock-model-identity.js";
import { EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH } from "#protocol/routes.js";
import { sessions } from "#public/server/index.js";
import { JustBashSandbox } from "#sandbox/providers/just-bash.js";
import { resetTestRealm } from "#testing/reset-test-realm.js";
import { textStreamResult } from "#testing/scripted-model.js";

describe("in-process HTTP dev server", () => {
  afterEach(() => {
    resetTestRealm();
  });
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
        const reply = await created.delivery.result();
        expect(reply.reply).toBe("Hello over plain Node HTTP.");
        await created.session.end();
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

  it("keeps the in-process runtime registered while disposing parked sessions on close", async () => {
    const observed = new Map<string, string[]>();
    const hookErrors: unknown[] = [];
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "in-process-http-teardown",
        provider: "eve-test",
      }),
    );
    const agent = await createAgent({
      channels: {
        teardown: defineChannel({
          events: {
            "session.ended": async (_event, ctx) => {
              try {
                const types: string[] = [];
                for await (const item of sessions.attach(ctx.session.id).stream({
                  follow: false,
                })) {
                  types.push(item.type);
                }
                observed.set(ctx.session.id, types);
              } catch (error) {
                hookErrors.push(error);
              }
            },
          },
          routes: [
            POST("/teardown/start", async (request, { from }) => {
              const { key } = (await request.json()) as { key: string };
              const delivery = await from(key).send("Hello", { auth: null });
              await delivery.result();
              return Response.json({ sessionId: delivery.sessionId });
            }),
          ],
        }),
      },
      model,
      modelContextWindowTokens: 200_000,
      name: "http-teardown-agent",
      sandbox: JustBashSandbox.environment(),
    });

    const previousEveDev = process.env.EVE_DEV;
    process.env.EVE_DEV = "1";
    try {
      const server = await startInProcessHttpServer({ agent });
      const first = (await (
        await fetch(`${server.url}/teardown/start`, {
          body: JSON.stringify({ key: "one" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
      ).json()) as { sessionId: string };
      const second = (await (
        await fetch(`${server.url}/teardown/start`, {
          body: JSON.stringify({ key: "two" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        })
      ).json()) as { sessionId: string };

      await server.close();

      expect(hookErrors).toEqual([]);
      expect(observed.get(first.sessionId)).toContain("session.started");
      expect(observed.get(first.sessionId)).toContain("session.ended");
      expect(observed.get(second.sessionId)).toContain("session.started");
      expect(observed.get(second.sessionId)).toContain("session.ended");
      expect(installedDurableHost()).toBeUndefined();
      expect(installedInProcessRuntime()).toBeUndefined();
    } finally {
      if (previousEveDev === undefined) {
        delete process.env.EVE_DEV;
      } else {
        process.env.EVE_DEV = previousEveDev;
      }
    }
  });

  it("preserves POST JSON body on in-process workflow webhooks after a 202 response completes", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "in-process-webhook-scripted",
        provider: "eve-test",
      }),
    );
    const agent = await createAgent({
      model,
      modelContextWindowTokens: 200_000,
      name: "webhook-dev-agent",
      sandbox: JustBashSandbox.environment(),
    });

    const server = await startInProcessHttpServer({ agent });
    const previousBaseUrl = process.env.WORKFLOW_LOCAL_BASE_URL;
    process.env.WORKFLOW_LOCAL_BASE_URL = server.url;
    try {
      const payload = await runWithInProcessWorkflowHost(
        {
          dispatch: async () => {
            throw new Error("unused");
          },
          runId: () => "run-webhook-test",
        } as never,
        async () => {
          using webhook = createWebhook({
            respondWith: new Response("callback accepted", { status: 202 }),
          });
          const response = await fetch(webhook.url, {
            body: JSON.stringify({ service: "api", status: "deployed" }),
            headers: { "content-type": "application/json" },
            method: "POST",
          });
          expect(response.status).toBe(202);
          expect(await response.text()).toBe("callback accepted");
          const webhookRequest = await webhook;
          return (await webhookRequest.json()) as Record<string, unknown>;
        },
      );
      expect(payload).toEqual({ service: "api", status: "deployed" });
    } finally {
      if (previousBaseUrl === undefined) delete process.env.WORKFLOW_LOCAL_BASE_URL;
      else process.env.WORKFLOW_LOCAL_BASE_URL = previousBaseUrl;
      await server.close();
    }
  });

  it("guards GET /eve/v1/dev/runtime-artifacts to local development callers", async () => {
    const model = markMockModel(
      new MockLanguageModelV4({
        doStream: async () => textStreamResult("ok"),
        modelId: "in-process-artifacts-guard",
        provider: "eve-test",
      }),
    );
    const agent = await createAgent({
      model,
      modelContextWindowTokens: 200_000,
      name: "artifacts-guard-agent",
      sandbox: JustBashSandbox.environment(),
    });

    const previousEveDev = process.env.EVE_DEV;
    process.env.EVE_DEV = "1";
    const server = await startInProcessHttpServer({ agent, serverId: "dev-srv-1" });
    try {
      const artifactsUrl = `${server.url}${EVE_DEV_RUNTIME_ARTIFACTS_ROUTE_PATH}`;

      const localResponse = await fetch(artifactsUrl);
      expect(localResponse.status).toBe(200);
      await expect(localResponse.json()).resolves.toMatchObject({
        revision: expect.any(String),
        serverId: "dev-srv-1",
      });

      const crossSiteResponse = await fetch(artifactsUrl, {
        headers: { origin: "https://other.example" },
      });
      expect(crossSiteResponse.status).toBe(403);

      const remotePeerResponse = await fetch(artifactsUrl, {
        headers: { [DEVELOPMENT_PROXY_PEER_HEADER]: "192.0.2.10" },
      });
      expect(remotePeerResponse.status).toBe(403);
    } finally {
      if (previousEveDev === undefined) {
        delete process.env.EVE_DEV;
      } else {
        process.env.EVE_DEV = previousEveDev;
      }
      await server.close();
    }
  });
});
