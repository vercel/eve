// @linux-only: durable WEBHOOK channel route integration
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import type { SessionAuthContext } from "#channel/types.js";
import { createChannelRouteArgs } from "#channel/route-args.js";
import { createInProcessWebhookDispatcher } from "#execution/in-process/webhooks.js";
import { registerInProcessWebhooks } from "#execution/hosts.js";
import { compileFromMemory } from "#internal/testing/compile-from-memory.js";
import { eventTracing } from "#internal/testing/event-tracing.js";
import { defineChannel, POST } from "#public/definitions/channel.js";
import { WEBHOOK } from "#public/experimental/channels/index.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import type { CompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { webhookAppAuth } from "#runtime/webhooks/dispatch.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("expands WEBHOOK() routes, deduplicates deliveries, supports dynamic message retries, and exposes emit", async () => {
  const tracing = eventTracing();
  tracing.enable();
  onTestFinished(() => tracing.close());

  const unregisterWebhooks = registerInProcessWebhooks(createInProcessWebhookDispatcher());
  onTestFinished(() => unregisterWebhooks());

  const sentToSlack: Array<{
    target: unknown;
    message: unknown;
    auth: SessionAuthContext | null;
    idempotencyKey?: string;
  }> = [];
  const slack = defineChannel<undefined, void, { channelId: string }>({
    routes: [POST("/eve/v1/slack", async () => new Response("ok"))],
    async receive({ message, target, auth, idempotencyKey }) {
      sentToSlack.push({ target, message, auth, idempotencyKey });
      return {
        deliveryId: "d-1",
        sessionId: "s-1",
        result: async () => ({
          deliveryId: "d-1",
          sessionId: "s-1",
          outcome: "handled",
          status: "completed",
          sessionEnded: false,
          reply: undefined,
          data: undefined,
          interactions: [],
        }),
        stream: async function* () {},
      };
    },
  });

  let callCount = 0;
  let hadEmit = false;
  const stripe = defineChannel({
    experimental: {
      subscriptions: {
        catalog: [
          {
            name: "invoice.failed",
            description: "Invoice payment failed.",
            inputSchema: z.strictObject({ customer: z.string() }),
          },
        ],
        onEvent: ({ event }) => `Invoice failed: ${event.id}`,
      },
    },
    routes: [
      WEBHOOK("/eve/v1/stripe", {
        methods: ["POST", "GET"],
        async verify(request) {
          if (request.method === "GET") {
            return { ok: true, respond: new Response("verified-get", { status: 200 }) };
          }
          const body = (await request.json()) as { id: string; customer: string };
          return {
            ok: true,
            occurrence: {
              id: body.id,
              name: "invoice.failed",
              data: { customer: body.customer },
            },
          };
        },
        async handle({ occurrence, auth, appAuth, to, emit }) {
          callCount += 1;
          hadEmit = typeof emit === "function";
          expect(auth).toEqual(appAuth);
          expect(appAuth).toEqual(webhookAppAuth("stripe"));
          await to(slack, { channelId: "C_BILLING" }).send(
            `Failed ${occurrence.id} at ${Date.now()}`,
            { auth },
          );
        },
      }),
    ],
  });

  expect(stripe.routes.map((route) => `${route.method} ${route.path}`)).toEqual([
    "POST /eve/v1/stripe",
    "GET /eve/v1/stripe",
  ]);

  const { manifest, moduleMap } = await compileFromMemory({
    model: "openai/gpt-5.4",
    channels: { slack, stripe },
  });
  const graph = await resolveRuntimeAgentGraph({ manifest, moduleMap });
  const root = graph.root;
  const bundle: CompiledRuntimeAgentBundle = {
    adapterRegistry: createRuntimeAdapterRegistry({ channels: root.channels }),
    compiledArtifactsSource: { kind: "disk", appRoot: "/virtual/channel-webhook" },
    graph,
    modelMetadata: undefined as never,
    moduleMap,
    resolvedAgent: root.agent,
    subagentRegistry: root.subagentRegistry,
    toolRegistry: root.toolRegistry,
    turnAgent: root.turnAgent,
  };

  const stripeRoute = (method: "POST" | "GET") => {
    const found = stripe.routes.find((r) => r.method === method);
    if (found === undefined || found.transport === "websocket") throw new Error("missing route");
    return found;
  };
  const routeArgs = createChannelRouteArgs({
    adapter: root.channels.find((c) => c.name === "stripe")!.adapter!,
    agent: {
      describe: async () => ({ description: "", name: "test", skills: [], tools: [] }),
      invokeTool: async () => ({ outcome: "rejected", reason: "unused" }),
      listSkillFiles: async () => [],
      readSkill: async () => new Uint8Array(),
    },
    agentInfo: async () => new Response("ok"),
    agentName: "test",
    compiledArtifactsSource: () => bundle.compiledArtifactsSource,
    deliverySource: { channelKind: "channel:stripe", channelName: "stripe" },
    inProcessBundle: () => bundle,
    params: {},
    requestIp: null,
    runtime: {} as never,
    subscriptionCatalog: root.channels.find((c) => c.name === "stripe")!.definition?.catalog,
    to: () => {
      throw new Error("unused");
    },
    waitUntil: () => {},
  });

  const getRes = await stripeRoute("GET").handler(
    new Request("https://agent.example/eve/v1/stripe", { method: "GET" }),
    routeArgs,
  );
  expect(getRes.status).toBe(200);
  expect(await getRes.text()).toBe("verified-get");

  const postPayload = JSON.stringify({ id: "evt_dup_1", customer: "cus_1" });
  const firstPost = await stripeRoute("POST").handler(
    new Request("https://agent.example/eve/v1/stripe", { method: "POST", body: postPayload }),
    routeArgs,
  );
  const duplicatePost = await stripeRoute("POST").handler(
    new Request("https://agent.example/eve/v1/stripe", { method: "POST", body: postPayload }),
    routeArgs,
  );
  expect(firstPost.status).toBe(202);
  expect(duplicatePost.status).toBe(202);
  expect(callCount).toBe(1);
  expect(hadEmit).toBe(true);
  expect(sentToSlack).toHaveLength(1);
  expect(sentToSlack[0]!.idempotencyKey).toMatch(/^eve-webhook:[a-f0-9]{64}$/);
});
