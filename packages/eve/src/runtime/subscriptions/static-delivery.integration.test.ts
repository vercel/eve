// @linux-only: static connection webhook delivery
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { defineChannel, POST } from "#public/definitions/channel.js";
import { defineOpenAPIConnection } from "#public/definitions/connections/openapi.js";
import { defineWebhookConnection } from "#public/definitions/connections/webhook.js";
import { ConnectionRegistryImpl } from "#runtime/connections/registry.js";
import type { SessionAuthContext } from "#channel/types.js";
import { compileFromMemory } from "#internal/testing/compile-from-memory.js";
import { eventTracing } from "#internal/testing/event-tracing.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import type { CompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import {
  connectionAppAuth,
  dispatchStaticConnectionEvent,
  type StaticConnectionEventDeliveryInput,
} from "#runtime/subscriptions/static-delivery.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("dispatches static OpenAPI webhook events with appAuth fallback, verified auth override, to() idempotency, and tracing", async () => {
  const tracing = eventTracing();
  tracing.enable();
  onTestFinished(() => tracing.close());

  const received: Array<{
    target: unknown;
    message: unknown;
    auth: SessionAuthContext | null;
    idempotencyKey?: string;
  }> = [];
  const slack = defineChannel<undefined, void, { channelId: string }>({
    routes: [POST("/eve/v1/slack", async () => new Response("ok"))],
    async receive({ message, target, auth, idempotencyKey }) {
      received.push({ target, message, auth, idempotencyKey });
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

  const observed: Array<{
    connectionName: string;
    auth: SessionAuthContext | null;
    appAuth: SessionAuthContext;
  }> = [];
  const { manifest, moduleMap } = await compileFromMemory({
    model: "openai/gpt-5.4",
    channels: { slack },
    connections: {
      jira: defineOpenAPIConnection({
        spec: { openapi: "3.0.0", info: { title: "Jira", version: "1" }, paths: {} },
        baseUrl: "https://api.atlassian.com/ex/jira/123",
        description: "Jira workspace",
        events: {
          verify: () => ({ ok: false }),
          async onEvent({ connectionName, event, auth, appAuth, to }) {
            observed.push({ connectionName, auth, appAuth });
            await to(slack, { channelId: "C_OPS" }).send(
              `${event.name}: ${String(event.data.key)}`,
              { auth },
            );
          },
        },
      }),
    },
  });
  const graph = await resolveRuntimeAgentGraph({ manifest, moduleMap });
  const root = graph.root;
  const bundle: CompiledRuntimeAgentBundle = {
    adapterRegistry: createRuntimeAdapterRegistry({ channels: root.channels }),
    compiledArtifactsSource: { kind: "disk", appRoot: "/virtual/static-webhook" },
    graph,
    modelMetadata: undefined as never,
    moduleMap,
    resolvedAgent: root.agent,
    subagentRegistry: root.subagentRegistry,
    toolRegistry: root.toolRegistry,
    turnAgent: root.turnAgent,
  };

  const baseInput: StaticConnectionEventDeliveryInput = {
    kind: "static-connection-event",
    connectionName: "jira",
    deliveryId: "wh_1",
    auth: undefined,
    event: {
      eventId: "wh_1",
      name: "jira:issue_created",
      timestamp: "2026-12-04T00:00:00.000Z",
      data: { key: "OPS-42" },
      cursor: null,
    },
    requestTraceContext: { traceId: "1".repeat(32), spanId: "2".repeat(16), traceFlags: 1 },
    origin: {
      compiledArtifactsSource: bundle.compiledArtifactsSource,
      deploymentId: "dpl_1",
    },
  };

  await dispatchStaticConnectionEvent(baseInput, bundle);
  await dispatchStaticConnectionEvent(baseInput, bundle);

  const verifiedAuth: SessionAuthContext = {
    attributes: { tenant: "acme" },
    authenticator: "jira-webhook",
    principalId: "acme",
    principalType: "service",
  };
  await dispatchStaticConnectionEvent(
    { ...baseInput, deliveryId: "wh_2", auth: verifiedAuth },
    bundle,
  );

  expect(observed[0]).toEqual({
    connectionName: "jira",
    auth: connectionAppAuth("jira"),
    appAuth: connectionAppAuth("jira"),
  });
  expect(observed[2]).toEqual({
    connectionName: "jira",
    auth: verifiedAuth,
    appAuth: connectionAppAuth("jira"),
  });

  expect(received).toHaveLength(3);
  expect(received[0]!.idempotencyKey).toMatch(/^eve-conn-event:[a-f0-9]{64}$/);
  expect(received[1]!.idempotencyKey).toBe(received[0]!.idempotencyKey);
  expect(received[2]!.idempotencyKey).not.toBe(received[0]!.idempotencyKey);
  expect(received[2]!.auth).toEqual(verifiedAuth);

  const spans = tracing.exporter
    .getFinishedSpans()
    .filter((span) => span.name === "agent.connection.event.onEvent");
  expect(spans).toHaveLength(3);
  expect(spans[0]!.attributes).toMatchObject({
    "eve.connection.name": "jira",
    "connect.delivery.id": "wh_1",
  });
});

it("compiles and dispatches defineWebhookConnection end to end without exposing it in ConnectionRegistry", async () => {
  const seen: string[] = [];
  const { manifest, moduleMap } = await compileFromMemory({
    model: "openai/gpt-5.4",
    connections: {
      stripe: defineWebhookConnection({
        events: {
          verify: () => ({ ok: false }),
          onEvent({ connectionName, event }) {
            seen.push(`${connectionName}:${event.name}:${String(event.data.customer)}`);
          },
        },
      }),
    },
  });
  const graph = await resolveRuntimeAgentGraph({ manifest, moduleMap });
  const root = graph.root;
  const registry = new ConnectionRegistryImpl(root.agent.connections);
  expect(registry.getConnections()).toEqual([]);

  const bundle: CompiledRuntimeAgentBundle = {
    adapterRegistry: createRuntimeAdapterRegistry({ channels: root.channels }),
    compiledArtifactsSource: { kind: "disk", appRoot: "/virtual/webhook-only" },
    graph,
    modelMetadata: undefined as never,
    moduleMap,
    resolvedAgent: root.agent,
    subagentRegistry: root.subagentRegistry,
    toolRegistry: root.toolRegistry,
    turnAgent: root.turnAgent,
  };
  await dispatchStaticConnectionEvent(
    {
      kind: "static-connection-event",
      connectionName: "stripe",
      deliveryId: "evt_stripe_1",
      auth: undefined,
      event: {
        eventId: "evt_stripe_1",
        name: "invoice.payment_failed",
        timestamp: "2026-12-04T00:00:00.000Z",
        data: { customer: "cus_123" },
        cursor: null,
      },
      origin: {
        compiledArtifactsSource: bundle.compiledArtifactsSource,
        deploymentId: "dpl_1",
      },
    },
    bundle,
  );
  expect(seen).toEqual(["stripe:invoice.payment_failed:cus_123"]);
});
