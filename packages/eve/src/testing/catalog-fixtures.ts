import { ConnectionAuthorizationRequiredError } from "#connections/errors.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import type { StepCatalog } from "#execution/catalog/step-catalog.js";
import { withCompiledStaticTools } from "#compiler/stack/tools.js";
import { sessionHarness } from "#definitions/agent.js";
import { harnessContext } from "#definitions/harness/context.js";
import {
  hasStage,
  runRequestStage,
  stepCatalog,
  type HarnessStack,
} from "#definitions/harness/stack.js";
import {
  ensureSessionProjection,
  enterSessionProjection,
} from "#harness/session-machine/current.js";
import type { HarnessToolMap } from "#harness/types.js";
import { CallbackBaseUrlKey } from "#execution/hitl/authorization-attempts.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";
import { activeAlsContext } from "#context/container.js";
import { assembleAgentPlanLayers } from "#compiler/stack/agent-plan.js";
import { connectionsLayer } from "#compiler/stack/connections.js";
import { createCoreAgent } from "#embed/core-agent.js";
import { subagentLayerFor } from "#execution/subagents/layer.js";
import {
  createSubscriptionsHarness,
  createSubscriptionsSearchSource,
  readSubscriptionAccessFromContext,
} from "#execution/subscriptions/harness.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import { sessionAgentFromConfig } from "#hosts/runtime/session-agent-from-config.js";
import type { Harness } from "#shared/harness-definition.js";
import type { ResolvedConnectionDefinition } from "#compiler/types.js";
import {
  type ConnectionClient,
  type ConnectionToolMetadata,
  defineInteractiveAuthorization,
} from "#shared/connection-types.js";
import type { JsonObject } from "#shared/json.js";
import { defineJsonSchema, toInputSchema } from "#tools/schema.js";

const OBJECT_SCHEMA: JsonObject = { type: "object", additionalProperties: false };

export function inlineTool(
  name: string,
  overrides: Partial<HarnessToolDefinition> & { readonly schema?: JsonObject } = {},
): HarnessToolDefinition {
  const { schema = OBJECT_SCHEMA, ...rest } = overrides;
  return {
    description: `${name} description`,
    execute: async (input: unknown) => ({ ran: name, input }),
    inputSchema: toInputSchema(schema),
    name,
    ...rest,
  };
}

export function workflowTool(
  name: string,
  entryPoint: "execute" | "task" = "execute",
  overrides: Partial<HarnessToolDefinition> = {},
): HarnessToolDefinition {
  const workflowId = `workflow//./agent/tools/${name}//${entryPoint}`;
  return {
    behavior: {
      availability: [],
      handling: {
        kind: "dispatch",
        target: { entryPoint, kind: "workflow-tool-call", workflowId },
      },
    },
    description: `${name} description`,
    inputSchema: toInputSchema({ type: "object" }),
    name,
    workflowId,
    ...overrides,
  };
}

export function subagentTool(
  name: string,
  overrides: Partial<HarnessToolDefinition> = {},
): HarnessToolDefinition {
  return {
    behavior: {
      availability: [],
      handling: {
        kind: "dispatch",
        target: { kind: "subagent-call", nodeId: `subagents/${name}`, subagentName: name },
      },
    },
    description: `${name} description`,
    inputSchema: toInputSchema({
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    }),
    name,
    workflowId: `workflow//./agent/subagents/${name}//execute`,
    ...overrides,
  };
}

export function toolMap(...tools: readonly HarnessToolDefinition[]) {
  return new Map(tools.map((tool) => [tool.name, tool]));
}

export interface CatalogSkillSource {
  readonly deferred?: boolean;
  readonly description?: string;
  readonly markdown?: string;
  readonly name: string;
}

export function catalogAgent(
  input: {
    readonly approval?: ApprovalPolicy;
    readonly channels?: readonly unknown[];
    readonly connections?: readonly ResolvedConnectionDefinition[];
    readonly dynamicSubagents?: readonly string[];
    readonly harness?: Harness;
    readonly skills?: readonly CatalogSkillSource[];
  } = {},
) {
  const base = sessionAgentFromConfig({
    ...(input.approval !== undefined && { approval: input.approval }),
    ...(input.harness !== undefined && { harness: input.harness }),
    id: "test-agent",
    model: "openai/gpt-5.4",
    name: "test-agent",
  });
  const hasConnections = (input.connections?.length ?? 0) > 0;
  const hasChannels = (input.channels?.length ?? 0) > 0;
  const staticSkills = (input.skills ?? []).map((skill) => ({
    ...(skill.deferred !== undefined && { deferred: skill.deferred }),
    content: skill.markdown ?? `# ${skill.name}`,
    description: skill.description ?? `${skill.name} skill`,
    name: skill.name,
  }));
  const dynamicSubagents = (input.dynamicSubagents ?? []).map((name) =>
    subagentLayerFor({
      evaluate: async () => null,
      exportName: "default",
      kind: "subagent",
      logicalPath: `subagents/${name}.ts`,
      name,
      nodeId: `subagents/${name}`,
      sourceId: `inline:test-agent:subagent:${name}`,
      sourceKind: "module",
    }),
  );
  const subscriptionConfig = {
    ...(input.approval !== undefined && { agentApproval: input.approval }),
    ...(hasChannels && { channels: input.channels as never }),
  };
  const readSubscriptions = (overrides?: Parameters<typeof readSubscriptionAccessFromContext>[2]) =>
    readSubscriptionAccessFromContext(subscriptionConfig, activeAlsContext(), overrides);
  const { harness, postLayers, preLayers } = assembleAgentPlanLayers({
    ...(input.approval !== undefined && { agentApproval: input.approval }),
    capabilityHarnesses: [createSubscriptionsHarness({ access: readSubscriptions })],
    ...(hasChannels && { channels: input.channels as never }),
    connections: {
      dynamic: [],
      hasAny: hasConnections,
      ...(hasConnections && { layer: connectionsLayer }),
    },
    ...(input.harness !== undefined && { harness: input.harness }),
    hooks: [],
    id: "test-agent",
    instructions: { dynamic: [] },
    memory: [],
    model: { layers: [] },
    nodeId: "__root__",
    schedules: [],
    searchSources: [createSubscriptionsSearchSource({ access: readSubscriptions })],
    skills: {
      dynamic: [],
      ...(staticSkills.length > 0 && { static: staticSkills }),
    },
    subagents: dynamicSubagents,
    tools: { dynamic: [] },
  });
  return {
    ...base,
    ...(hasChannels && { channels: () => input.channels as never }),
    ...(hasConnections && { connections: () => input.connections }),
    harness: async () =>
      createCoreAgent({
        harness,
        id: "test-agent",
        model: "openai/gpt-5.4",
        name: "test-agent",
        postLayers,
        preLayers,
      }).harness,
  };
}

export type ConnectionListing = "listed" | "sign-in" | Error;

export interface FakeConnection {
  readonly calls: { readonly input: unknown; readonly tool: string }[];
  readonly client: ConnectionClient;
  readonly eventCalls: { readonly input: unknown; readonly name: string }[];
  readonly eventListCalls: number[];
  readonly definition: ResolvedConnectionDefinition;
  listing: ConnectionListing;
  readonly signIns: string[];
}

export function fakeConnection(input: {
  readonly approval?: ResolvedConnectionDefinition["approval"];
  readonly description?: string;
  readonly events?: readonly string[];
  readonly listing?: ConnectionListing;
  readonly name: string;
  readonly rejectsToken?: boolean;
  readonly signIn?: boolean;
  readonly toolCall?: ResolvedConnectionDefinition["toolCall"];
  readonly tools: readonly ConnectionToolMetadata[];
}): FakeConnection {
  const calls: FakeConnection["calls"] = [];
  const eventCalls: FakeConnection["eventCalls"] = [];
  const eventListCalls: number[] = [];
  const signIns: string[] = [];
  const eventDefinitions = (input.events ?? []).map((event) => ({
    description: `Watch ${event}.`,
    inputSchema: defineJsonSchema({ type: "object" }),
    name: event,
  }));
  const definition: ResolvedConnectionDefinition = {
    approval: input.approval,
    connectionName: input.name,
    description: input.description ?? `${input.name} service`,
    logicalPath: `connections/${input.name}.ts`,
    protocol: "mcp",
    sourceId: `connections/${input.name}.ts`,
    sourceKind: "module",
    toolCall: input.toolCall,
    url: `https://${input.name}.example.com/mcp`,
    ...(input.events !== undefined && { experimental_events: {} as never }),
  };
  const connection: FakeConnection = {
    calls,
    eventCalls,
    eventListCalls,
    client: {
      close: async () => {},
      connect: async () => {},
      ...(input.events !== undefined && {
        eventActions: {
          execute: async (name: string, args: unknown) => {
            eventCalls.push({ input: args, name });
            return { id: "subscription-1", status: "active" };
          },
          getEvents: async () => {
            eventListCalls.push(eventListCalls.length + 1);
            if (connection.listing === "sign-in") {
              throw new ConnectionAuthorizationRequiredError(input.name);
            }
            return eventDefinitions;
          },
        },
      }),
      executeTool: async (tool, args) => {
        calls.push({ input: args, tool });
        return { content: [{ type: "text", text: JSON.stringify({ tool, args }) }] };
      },
      getToolMetadata: async () => {
        if (connection.listing === "sign-in") {
          throw new ConnectionAuthorizationRequiredError(input.name);
        }
        if (connection.listing instanceof Error) throw connection.listing;
        return input.tools;
      },
    },
    definition:
      input.signIn === true
        ? {
            ...definition,
            authorization: defineInteractiveAuthorization({
              getToken: async () => {
                throw new ConnectionAuthorizationRequiredError(input.name);
              },
              startAuthorization: async ({ callbackUrl }) => {
                signIns.push(callbackUrl);
                return {
                  challenge: { url: `https://idp.example.com/authorize?redirect=${callbackUrl}` },
                };
              },
              completeAuthorization: async () => {
                if (input.rejectsToken !== true) connection.listing = "listed";
                return { token: `${input.name}-token` };
              },
            }),
          }
        : definition,
    listing: input.listing ?? "listed",
    signIns,
  };
  return connection;
}

export function connectionRegistry(connections: readonly FakeConnection[]): ConnectionRegistry {
  const find = (name: string) => {
    const connection = connections.find((entry) => entry.definition.connectionName === name);
    if (connection === undefined) throw new Error(`No connection named "${name}".`);
    return connection;
  };
  return {
    dispose: async () => {},
    getClient: (name) => find(name).client,
    getConnectionApproval: (name) => find(name).definition.approval,
    getConnectionNames: () => connections.map((entry) => entry.definition.connectionName),
    getConnections: () => connections.map((entry) => entry.definition),
  };
}

export function connectionTool(
  name: string,
  inputSchema: JsonObject = { type: "object", properties: {} },
  description = `${name} description`,
): ConnectionToolMetadata {
  return { description, inputSchema, name };
}

export async function catalogContext(
  input: {
    readonly approval?: ApprovalPolicy;
    readonly channels?: readonly unknown[];
    readonly connections?: readonly FakeConnection[];
    readonly dynamicSubagents?: readonly string[];
    readonly session?: { readonly rootSessionId?: string };
    readonly skills?: readonly CatalogSkillSource[];
    readonly tasks?: Readonly<Record<string, { readonly status: "running" | "ended" }>>;
    readonly tools?: readonly HarnessToolDefinition[];
  } = {},
) {
  const ctx = new ContextContainer();
  const auth = {
    attributes: {},
    authenticator: "test",
    principalId: "alice",
    principalType: "user",
  };
  ctx.set(AuthKey, auth);
  ctx.set(SessionIdKey, "catalog-session");
  ctx.setVirtualContext(SessionKey, {
    auth: { current: auth, initiator: auth },
    sessionId: "catalog-session",
    turn: { id: "turn-1", index: 0, mode: "user" },
  } as never);
  enterSessionProjection(ctx, undefined);
  ctx.set(CallbackBaseUrlKey, "https://agent.example.com");
  ctx.set(
    SessionAgentKey,
    catalogAgent({
      approval: input.approval,
      channels: input.channels,
      connections: input.connections?.map((connection) => connection.definition),
      dynamicSubagents: input.dynamicSubagents,
      skills: input.skills,
    }),
  );
  if (input.connections !== undefined) {
    ctx.set(ConnectionRegistryKey, connectionRegistry(input.connections));
  }
  const catalog = await nativeCatalog({
    agentTools: toolMap(...(input.tools ?? [])),
    ctx,
    endsTurn: true,
    session: input.session ?? {},
    ...(input.tasks !== undefined && { tasks: input.tasks }),
  });
  return { catalog, ctx, run: <T>(fn: () => T) => contextStorage.run(ctx, fn) };
}

export const EVE_NAMESPACE_NAMES = ["eve", "eve__search", "eve__anything"];

export const NAMES_OUTSIDE_EVE_NAMESPACE = [
  "search",
  "execute",
  "task_wait",
  "task_cancel",
  "final_output",
  "steve",
  "eve_tool",
  "my__eve__x",
];

export const EVE_NAMESPACE_RESERVATION = 'eve reserves the "eve" namespace for its built-in tools';

export async function nativeCatalog(input: {
  readonly agentTools: HarnessToolMap;
  readonly ctx: ContextContainer;
  readonly endsTurn: boolean;
  readonly harness?: HarnessStack;
  readonly session: { readonly rootSessionId?: string };
  readonly tasks?: Readonly<Record<string, { readonly status: "running" | "ended" }>>;
}): Promise<StepCatalog> {
  if (!input.ctx.has(SessionIdKey)) input.ctx.set(SessionIdKey, "catalog-session");
  if (!input.ctx.has(SessionKey)) {
    const auth = input.ctx.get(AuthKey) ?? null;
    input.ctx.setVirtualContext(SessionKey, {
      auth: { current: auth, initiator: auth },
      sessionId: input.ctx.require(SessionIdKey),
      turn: { id: "turn-1", index: 0, mode: "user" },
    } as never);
  }
  ensureSessionProjection(input.ctx, undefined);
  const baseHarness = input.harness ?? (await sessionHarness(input.ctx));
  const harness = withCompiledStaticTools(baseHarness, input.agentTools);
  return await contextStorage.run(input.ctx, async () => {
    const view =
      input.tasks !== undefined
        ? ({ projection: { view: { session: { startedAt: 0 }, tasks: input.tasks } } } as never)
        : undefined;
    let catalog = await stepCatalog({
      config: { harness },
      ctx: input.ctx,
      endsTurn: input.endsTurn,
      finalReplyOnly: false,
      session: input.session,
      ...(view !== undefined && { view: () => view }),
    });
    if (!hasStage(harness, "request")) return catalog;
    const baseTools = Object.fromEntries(
      [...catalog.advertised].map(([name, def]) => [
        name,
        {
          description: def.description,
          name,
          ...(def.source !== undefined && { source: def.source }),
          visibility: "direct" as const,
        },
      ]),
    );
    const shaped = await runRequestStage(
      harness,
      () => ({
        ...harnessContext(input.ctx, { history: [], instructions: [], tools: baseTools }),
        announce: () => {},
        attempt: 1,
        model: { id: "catalog-test" },
        purpose: "turn",
        step: 0,
        toolDirectory: catalog.directory,
      }),
      async () => ({ instructions: [], messages: [], tools: baseTools }),
    );
    const removed = new Set(
      [...catalog.advertised.keys()].filter((name) => !Object.hasOwn(shaped.tools, name)),
    );
    if (removed.size > 0) catalog = catalog.narrow(removed);
    for (const [name, tool] of Object.entries(shaped.tools)) {
      const existing = catalog.advertised.get(name);
      if (existing !== undefined && existing.description !== tool.description) {
        (catalog.advertised as Map<string, HarnessToolDefinition>).set(name, {
          ...existing,
          description: tool.description,
        });
      }
    }
    return catalog;
  });
}
