import { ContextContainer, contextStorage } from "#context/container.js";
import { HistoryStateKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { ConnectionRegistryKey } from "#context/keys.js";
import {
  defineDynamic,
  type DynamicContext,
  type DynamicLifetime,
  type DynamicModelContext,
} from "#dynamic/definition.js";
import type { RuntimeModelReference } from "#runtime/agent/bootstrap.js";
import type { DynamicDefinitionKind } from "#runtime/types.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { createModelMetadata } from "#internal/model-catalog.js";
import { sessionHarness } from "#definitions/agent.js";
import {
  evaluateStepValues,
  stepDraft,
  stepMessages,
  type ValueRun,
} from "#definitions/harness/stack.js";
import type { CatalogSkill } from "#execution/catalog/skills.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import { fromCompiledBundle } from "#compiler/stack/compiled-agent.js";
import { SessionAgentKey } from "#runtime/sessions/runtime-context-keys.js";
import type { ResolvedConnectionDefinition } from "#runtime/types.js";

export const evaluateValues = async (ctx: ContextContainer, run: ValueRun) =>
  evaluateStepValues(
    {
      config: { harness: await sessionHarness(ctx) },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: ctx.get(SessionIdKey) ?? "" },
    },
    run,
  );

type Evaluate = (ctx: DynamicContext) => unknown;

const MODEL_METADATA = createModelMetadata({
  catalog: {
    models: [
      {
        slug: "openai/gpt-5.4",
        providers: [
          { contextWindowTokens: 400_000, provider: "openai", providerModelId: "gpt-5.4" },
        ],
      },
      {
        slug: "openai/gpt-5.4-mini",
        providers: [
          { contextWindowTokens: 400_000, provider: "openai", providerModelId: "gpt-5.4-mini" },
        ],
      },
    ],
    providerAliases: {},
  },
  fetchedAt: "2026-01-01T00:00:00.000Z",
});

export interface DynamicSource {
  readonly evaluate: Evaluate;
  readonly lifetime?: DynamicLifetime;
  readonly slug: string;
  readonly extensionNamespace?: string;
}

export interface DynamicSubagentSource {
  readonly evaluate: Evaluate;
  readonly lifetime?: DynamicLifetime;
  readonly name: string;
  readonly tool?: false;
}

function resolver<K extends DynamicDefinitionKind>(kind: K, source: DynamicSource) {
  const logicalPath = `${kind === "instructions" ? kind : `${kind}s`}/${source.slug}.ts`;
  return { ...source, kind, logicalPath, sourceId: logicalPath, sourceKind: "module" as const };
}

export function definitionSession(
  input: {
    readonly userInstructions?: readonly string[];
    readonly authoredSkills?: readonly {
      readonly content: string;
      readonly description: string;
      readonly name: string;
    }[];
    readonly connections?: readonly DynamicSource[];
    readonly dynamicModel?: (ctx: DynamicModelContext) => string | Promise<string>;
    readonly dynamicModelLifetime?: DynamicLifetime;
    readonly instructions?: readonly DynamicSource[];
    readonly model?: RuntimeModelReference;
    readonly skills?: readonly DynamicSource[];
    readonly staticConnections?: readonly ResolvedConnectionDefinition[];
    readonly subagents?: readonly DynamicSubagentSource[];
    readonly tools?: readonly DynamicSource[];
    readonly toolNames?: readonly (string | { readonly name: string; readonly workflow: true })[];
  } = {},
) {
  const ctx = new ContextContainer();
  ctx.set(SessionIdKey, `session-${Math.random()}`);
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId: ctx.get(SessionIdKey),
  } as never);
  const toolsByName = new Map(
    (input.toolNames ?? []).map((tool) => {
      const name = typeof tool === "string" ? tool : tool.name;
      const behavior =
        typeof tool === "string"
          ? undefined
          : {
              availability: [],
              handling: {
                kind: "dispatch",
                target: { entryPoint: "execute", kind: "workflow-tool-call", workflowId: name },
              },
            };
      return [name, { prepared: { behavior, name } }];
    }),
  );
  const modelSource = {
    exportName: "default",
    logicalPath: "agent.ts",
    sourceId: "agent.ts",
    sourceKind: "module" as const,
  };
  const resolvedAgent = {
    channels: [],
    config:
      input.dynamicModel === undefined
        ? undefined
        : {
            dynamicModel: {
              ...modelSource,
              definition: defineDynamic(
                input.dynamicModel,
                input.dynamicModelLifetime === undefined
                  ? undefined
                  : { lifetime: input.dynamicModelLifetime },
              ),
            },
          },
    connections: input.staticConnections ?? [],
    definitions: [
      ...(input.instructions ?? []).map((source) => resolver("instructions", source)),
      ...(input.tools ?? []).map((source) => resolver("tool", source)),
      ...(input.skills ?? []).map((source) => resolver("skill", source)),
      ...(input.connections ?? []).map((source) => resolver("connection", source)),
    ],
    instructions: (input.userInstructions ?? []).map((content, index) => ({
      content,
      name: `instructions/user-${index}`,
      role: "user",
    })),
    skills: input.authoredSkills ?? [],
  };
  const nodeId = "root";
  const root = { agent: resolvedAgent };
  ctx.set(
    SessionAgentKey,
    fromCompiledBundle({
      graph: { nodesByNodeId: new Map([[nodeId, root]]), root },
      modelMetadata: async () => MODEL_METADATA,
      nodeId,
      resolvedAgent,
      subagentRegistry: {
        dynamicResolvers: (input.subagents ?? []).map((source) => ({
          ...source,
          kind: "subagent",
          logicalPath: `subagents/${source.name}/agent.ts`,
          nodeId: `subagents/${source.name}`,
          sourceId: `subagents/${source.name}/agent.ts`,
          sourceKind: "module",
        })),
        preparedTools: [],
        subagentsByName: new Map(),
      },
      toolRegistry: { toolsByName },
      turnAgent: {
        dynamicModel: input.dynamicModel === undefined ? undefined : modelSource,
        id: "agent",
        model: input.model,
      },
    } as never),
  );
  const registry = new ConnectionRegistryImpl(input.staticConnections ?? []);
  ctx.set(ConnectionRegistryKey, registry);
  enterSessionProjection(ctx, undefined);
  return { ctx, registry };
}

export async function beforeModelCall(ctx: ContextContainer): Promise<void> {
  await contextStorage.run(ctx, () => evaluateValues(ctx, { conversation: [] }));
}

export async function announcedNext(ctx: ContextContainer): Promise<readonly string[]> {
  await beforeModelCall(ctx);
  return await contextStorage.run(ctx, async () => {
    const call = {
      currentInput: new Set<never>(),
      historyState: ctx.get(HistoryStateKey) ?? {},
      record: [],
    };
    const draft = await stepDraft(
      {
        config: { harness: await sessionHarness(ctx) },
        ctx,
        finalReplyOnly: false,
        session: { rootSessionId: "" },
      },
      call,
    );
    const { historyState, record } = await stepMessages(draft, { call, project: (r) => [...r] });
    ctx.set(HistoryStateKey, historyState);
    return record.map(({ content }) => (typeof content === "string" ? content : ""));
  });
}

export async function evaluationError(ctx: ContextContainer): Promise<string> {
  try {
    await beforeModelCall(ctx);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("Expected the evaluation to fail.");
}

export async function callSkills(
  ctx: ContextContainer,
): Promise<ReadonlyMap<string, CatalogSkill>> {
  return await contextStorage.run(ctx, async () => {
    const draft = await stepDraft({
      config: { harness: await sessionHarness(ctx) },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: "" },
    });
    return (await draft.tools()).skills;
  });
}

export async function dynamicTools(ctx: ContextContainer): Promise<HarnessToolDefinition[]> {
  const tools = await contextStorage.run(ctx, async () => {
    const draft = await stepDraft({
      config: { harness: await sessionHarness(ctx) },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: "" },
    });
    return await draft.tools();
  });
  return [...tools.entries.values()]
    .filter(({ source }) => source !== undefined)
    .map(({ definition }) => definition);
}
