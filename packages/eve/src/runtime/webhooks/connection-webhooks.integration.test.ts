// @linux-only: connection webhooks driving local eve__subscribe subscriptions
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import * as sameEnvOidc from "#public/channels/same-environment-oidc.js";
import type { Runtime, SessionAuthContext } from "#channel/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionIdKey } from "#context/keys.js";
import { fromCompiledBundle } from "#definitions/compiled-agent.js";
import { subscriptionSources } from "#execution/catalog/subscription-tools.js";
import {
  registerInProcessRuntime,
  registerInProcessSubscriptions,
  registerInProcessWebhooks,
} from "#execution/hosts.js";
import { createInProcessSubscriptionOwners } from "#execution/in-process/subscriptions.js";
import { createInProcessWebhookDispatcher } from "#execution/in-process/webhooks.js";
import { handleConnectionEventRequest } from "#internal/nitro/routes/connection-events.js";
import { compileFromMemory } from "#internal/testing/compile-from-memory.js";
import { defineOpenAPIConnection } from "#public/definitions/connections/openapi.js";
import { createRuntimeAdapterRegistry } from "#runtime/channels/registry.js";
import { resolveRuntimeAgentGraph } from "#runtime/resolve-agent-graph.js";
import type { CompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import { subscribeToChannel } from "#runtime/subscriptions/tools.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

it("lets a session subscribe to an OpenAPI connection webhook and receive emitted occurrences", async () => {
  const dispatched: Array<{
    sessionId: string;
    command: { kind: string; payload?: { message?: unknown }; auth?: SessionAuthContext | null };
  }> = [];
  const runtime = {
    dispatchSession: vi.fn(
      async (input: {
        sessionId: string;
        command: {
          kind: string;
          payload?: { message?: unknown };
          auth?: SessionAuthContext | null;
        };
      }) => {
        dispatched.push(input);
        return { status: "accepted" as const, sessionId: input.sessionId };
      },
    ),
  } as Partial<Runtime> as Runtime;

  const subscriptions = createInProcessSubscriptionOwners();
  const unregisterRuntime = registerInProcessRuntime(runtime);
  const unregisterSubs = registerInProcessSubscriptions(subscriptions.owners);
  const unregisterWebhooks = registerInProcessWebhooks(createInProcessWebhookDispatcher());
  onTestFinished(() => {
    unregisterWebhooks();
    unregisterSubs();
    subscriptions.close();
    unregisterRuntime();
  });

  const onSubscribe = vi.fn(
    ({ subscription }: { subscription: { input: { project: string } } }) => ({
      input: { project: subscription.input.project.toUpperCase() },
    }),
  );

  const { manifest, moduleMap } = await compileFromMemory({
    model: "openai/gpt-5.4",
    connections: {
      jira: defineOpenAPIConnection({
        spec: { openapi: "3.0.0", info: { title: "Jira", version: "1" }, paths: {} },
        baseUrl: "https://api.atlassian.com/ex/jira/123",
        description: "Jira issues",
        experimental: {
          webhooks: {
            async verify(request) {
              if (request.headers.get("x-secret") !== "ok") return { ok: false, status: 401 };
              const body = (await request.json()) as {
                id: string;
                project: string;
                summary: string;
              };
              return {
                ok: true,
                occurrence: {
                  id: body.id,
                  name: "jira:issue_updated",
                  data: { project: body.project, summary: body.summary },
                },
              };
            },
            subscriptions: {
              catalog: [
                {
                  name: "jira:issue_updated",
                  description: "A Jira issue was updated.",
                  inputSchema: z.strictObject({ project: z.string() }),
                },
              ],
              onSubscribe: ({ subscription }) =>
                onSubscribe({
                  subscription: {
                    input: { project: String(subscription.input.project) },
                  },
                }),
              onEvent: ({ event, subscription }) =>
                `[${String(subscription.input.project)}] ${String(event.data.summary)}`,
            },
            async handle({ occurrence, emit }) {
              await emit?.(
                occurrence.name,
                { project: String(occurrence.data.project).toUpperCase() },
                { id: occurrence.id, data: occurrence.data },
              );
            },
          },
        },
      }),
    },
  });

  const graph = await resolveRuntimeAgentGraph({ manifest, moduleMap });
  const root = graph.root;
  const bundle: CompiledRuntimeAgentBundle = {
    adapterRegistry: createRuntimeAdapterRegistry({ channels: root.channels }),
    compiledArtifactsSource: { kind: "disk", appRoot: "/virtual/jira-subs" },
    graph,
    modelMetadata: undefined as never,
    moduleMap,
    resolvedAgent: root.agent,
    subagentRegistry: root.subagentRegistry,
    toolRegistry: root.toolRegistry,
    turnAgent: root.turnAgent,
  };

  const sources = subscriptionSources({
    channels: root.channels,
    connections: root.agent.connections,
    subagent: false,
  });
  expect(sources.channels.map((s) => s.channelName)).toEqual(["jira"]);

  const aliceAuth: SessionAuthContext = {
    attributes: {},
    authenticator: "slack",
    principalId: "alice",
    principalType: "user",
  };
  const ctx = new ContextContainer();
  ctx.set(SessionAgentKey, fromCompiledBundle(bundle));
  ctx.set(SessionIdKey, "sess-alice");
  ctx.set(AuthKey, aliceAuth);

  await contextStorage.run(ctx, async () => {
    const sub = await subscribeToChannel(
      sources.channels,
      {
        source: "jira",
        event: "jira:issue_updated",
        input: { project: "ops" },
        ttlMs: 3_600_000,
      },
      undefined,
    );
    expect(sub.status).toBe("active");
    expect(sub.input).toEqual({ project: "OPS" });
  });
  expect(onSubscribe).toHaveBeenCalledTimes(1);

  const response = await handleConnectionEventRequest(
    {
      artifactsConfig: {
        appRoot: "/virtual/jira-subs",
        inProcess: {
          getAgent: () => ({ compiled: bundle }) as never,
          runtime: runtime as never,
        },
        kind: "development",
      },
      connectionName: "jira",
    },
    new Request("https://agent.example/eve/v1/hooks/jira", {
      method: "POST",
      headers: { "x-secret": "ok", "content-type": "application/json" },
      body: JSON.stringify({ id: "wh_jira_1", project: "ops", summary: "Fix deploy" }),
    }),
  );

  expect(response.status).toBe(202);
  expect(dispatched).toHaveLength(1);
  expect(dispatched[0]).toMatchObject({
    sessionId: "sess-alice",
    command: {
      kind: "send",
      auth: aliceAuth,
      payload: { message: "[OPS] Fix deploy" },
    },
  });
});

it("verifies same-environment Vercel OIDC before running parse when trigger is 'connect'", async () => {
  const oidcCheck = vi.fn();
  vi.spyOn(sameEnvOidc, "sameEnvironmentVercelOidc").mockReturnValue(oidcCheck);

  const unregisterWebhooks = registerInProcessWebhooks(createInProcessWebhookDispatcher());
  onTestFinished(() => unregisterWebhooks());

  const handled: string[] = [];
  const parse = vi.fn(async (request: Request) => {
    const body = (await request.json()) as { id: string; event: string };
    return {
      ok: true as const,
      occurrence: { id: body.id, name: body.event, data: {} },
    };
  });

  const { manifest, moduleMap } = await compileFromMemory({
    model: "openai/gpt-5.4",
    connections: {
      jira: defineOpenAPIConnection({
        spec: { openapi: "3.0.0", info: { title: "Jira", version: "1" }, paths: {} },
        baseUrl: "https://api.atlassian.com/ex/jira/123",
        description: "Jira issues",
        auth: {
          getToken: async () => ({ token: "tok" }),
          vercelConnect: { connector: "jira/ops" },
        } as never,
        experimental: {
          webhooks: {
            trigger: "connect",
            parse,
            handle({ occurrence }) {
              handled.push(`${occurrence.id}:${occurrence.name}`);
            },
          },
        },
      }),
    },
  });
  const graph = await resolveRuntimeAgentGraph({ manifest, moduleMap });
  const root = graph.root;
  const bundle: CompiledRuntimeAgentBundle = {
    adapterRegistry: createRuntimeAdapterRegistry({ channels: root.channels }),
    compiledArtifactsSource: { kind: "disk", appRoot: "/virtual/jira-connect" },
    graph,
    modelMetadata: undefined as never,
    moduleMap,
    resolvedAgent: root.agent,
    subagentRegistry: root.subagentRegistry,
    toolRegistry: root.toolRegistry,
    turnAgent: root.turnAgent,
  };
  const artifactsConfig = {
    appRoot: "/virtual/jira-connect",
    inProcess: { getAgent: () => ({ compiled: bundle }) as never, runtime: {} as never },
    kind: "development" as const,
  };

  oidcCheck.mockResolvedValueOnce(null);
  const denied = await handleConnectionEventRequest(
    { artifactsConfig, connectionName: "jira" },
    new Request("https://agent.example/eve/v1/hooks/jira", {
      method: "POST",
      body: JSON.stringify({ id: "wh_1", event: "jira:issue_created" }),
    }),
  );
  expect(denied.status).toBe(401);
  expect(parse).not.toHaveBeenCalled();
  expect(handled).toEqual([]);

  oidcCheck.mockResolvedValueOnce({ principalType: "runtime", principalId: "prj_1" });
  const accepted = await handleConnectionEventRequest(
    { artifactsConfig, connectionName: "jira" },
    new Request("https://agent.example/eve/v1/hooks/jira", {
      method: "POST",
      body: JSON.stringify({ id: "wh_1", event: "jira:issue_created" }),
    }),
  );
  expect(accepted.status).toBe(202);
  expect(parse).toHaveBeenCalledTimes(1);
  expect(handled).toEqual(["wh_1:jira:issue_created"]);
});
