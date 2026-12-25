import { ContextContainer, contextStorage } from "#context/container.js";
import {
  AgentIdentityKey,
  ConnectionRegistryKey,
  HistoryStateKey,
  SessionIdKey,
  SessionKey,
} from "#context/keys.js";
import {
  defineDynamic,
  dynamicEvaluate,
  type DynamicContext,
  type DynamicModelContext,
} from "#dynamic/definition.js";
import type { RuntimeModelReference } from "#models/bootstrap.js";
import type { DynamicDefinitionKind, ResolvedConnectionDefinition } from "#compiler/types.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { authoredEvaluate, dynamicLayer } from "#definitions/cached-slot.js";
import { sessionHarness } from "#definitions/agent.js";
import { harnessObserverContext, toPublicTools } from "#definitions/harness/context.js";
import {
  DynamicModelSelectionError,
  resolveStep,
  runCallStage,
  runRequestStage,
  stepCatalogFromTable,
  stepMessages,
  type HarnessLayer,
  type HarnessStack,
  type ModelChoice,
  type ValueRun,
} from "#definitions/harness/stack.js";
import { announce } from "#definitions/messages.js";
import type { Announcement } from "#harness/announcements.js";
import type { HarnessAnnouncementInput, HarnessRequest } from "#shared/harness-definition.js";
import type { CatalogSkill } from "#execution/catalog/skills.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { ConnectionRegistryImpl } from "#connections/runtime/registry.js";
import {
  buildAgentStack,
  parentModelLayerFor,
  resolveEveDynamicModel,
  staticModelLayer,
} from "#compiler/stack/compiled-stack.js";
import { connectionLayerFor } from "#compiler/stack/connections.js";
import { dynamicInstructionsLayer } from "#execution/instructions/layer.js";
import { createSkillFileSync, skillLayer } from "#execution/skills/layer.js";
import { subagentLayerFor } from "#execution/subagents/layer.js";
import { staticToolsLayer, toolLayerFor } from "#compiler/stack/tools.js";
import type { PublicAgentDynamicModelResult } from "#shared/agent-definition.js";
import { parseJsonValue } from "#shared/json.js";

const sessionHarnesses = new WeakMap<ContextContainer, HarnessStack>();

export function definitionHarnessOf(ctx: ContextContainer): HarnessStack | undefined {
  return sessionHarnesses.get(ctx);
}

async function requireHarness(
  ctx: ContextContainer,
  harness?: HarnessStack,
): Promise<HarnessStack> {
  return harness ?? sessionHarnesses.get(ctx) ?? (await sessionHarness(ctx));
}

export const evaluateValues = async (
  ctx: ContextContainer,
  run: ValueRun,
  harness?: HarnessStack,
) =>
  (
    await resolveStep(
      {
        config: { harness: await requireHarness(ctx, harness) },
        ctx,
        finalReplyOnly: false,
        session: { rootSessionId: ctx.get(SessionIdKey) ?? "" },
      },
      { evaluate: run },
    )
  ).turnContext;

type Evaluate = (ctx: DynamicContext) => unknown;

const MODEL_METADATA = {
  fetchedAt: "2026-01-01T00:00:00.000Z",
  kind: "eve-model-metadata" as const,
  models: [
    {
      providers: [{ contextWindowTokens: 400_000, provider: "openai", providerModelId: "gpt-5.4" }],
      slug: "openai/gpt-5.4",
    },
  ],
  providerAliases: {},
  version: 1 as const,
};

const loadModelMetadata = async () => MODEL_METADATA;

export interface DynamicSource {
  readonly evaluate: Evaluate;
  readonly slug: string;
  readonly extensionNamespace?: string;
}

export interface DynamicSubagentSource {
  readonly evaluate: Evaluate;
  readonly name: string;
  readonly tool?: false;
}

function resolver<K extends DynamicDefinitionKind>(kind: K, source: DynamicSource) {
  const logicalPath = `${kind === "instructions" ? kind : `${kind}s`}/${source.slug}.ts`;
  return { ...source, kind, logicalPath, sourceId: logicalPath, sourceKind: "module" as const };
}

function testDynamicModelLayer(
  evaluate: (ctx: DynamicModelContext) => string | Promise<string>,
): HarnessLayer {
  const choose = authoredEvaluate(dynamicEvaluate(defineDynamic(evaluate)));
  return dynamicLayer(
    { id: "model:agent", label: "agent.ts#model" },
    async (evaluation) => {
      const result = await choose(evaluation);
      try {
        const { choice, live } = await resolveEveDynamicModel(
          result as PublicAgentDynamicModelResult,
          { modelMetadata: loadModelMetadata },
        );
        return {
          ...(live !== undefined && { live }),
          value: parseJsonValue({ reference: choice.reference }),
        };
      } catch (error) {
        throw new DynamicModelSelectionError(error);
      }
    },
    {
      choosesModel: true,
      model: async (below, kept) => {
        const value = kept?.value as
          | { readonly reference: ModelChoice["reference"] }
          | null
          | undefined;
        if (value == null) return await below();
        return (kept?.live as ModelChoice | undefined) ?? { reference: value.reference };
      },
    },
  );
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
    readonly instructions?: readonly DynamicSource[];
    readonly model?: RuntimeModelReference;
    readonly sandboxProvider?: string;
    readonly skills?: readonly DynamicSource[];
    readonly staticConnections?: readonly ResolvedConnectionDefinition[];
    readonly subagents?: readonly DynamicSubagentSource[];
    readonly tools?: readonly DynamicSource[];
    readonly toolNames?: readonly (string | { readonly name: string; readonly workflow: true })[];
  } = {},
) {
  const ctx = new ContextContainer();
  const sessionId = `session-${Math.random()}`;
  const nodeId = "root";
  ctx.set(SessionIdKey, sessionId);
  ctx.set(SessionKey, {
    auth: { current: null, initiator: null },
    sessionId,
  } as never);
  ctx.setVirtualContext(AgentIdentityKey, {
    ...(input.model?.id !== undefined && { defaultModelId: input.model.id }),
    id: "agent",
    nodeId,
  });

  const staticToolNames = new Set(
    (input.toolNames ?? []).map((tool) => (typeof tool === "string" ? tool : tool.name)),
  );
  const subagentResolvers = (input.subagents ?? []).map((source) => ({
    ...source,
    kind: "subagent" as const,
    logicalPath: `subagents/${source.name}/agent.ts`,
    nodeId: `subagents/${source.name}`,
    sourceId: `subagents/${source.name}/agent.ts`,
    sourceKind: "module" as const,
  }));
  const reservedWorkflowNames = new Set([
    ...(input.toolNames ?? []).flatMap((tool) => (typeof tool === "string" ? [] : [tool.name])),
    ...subagentResolvers.map((subagent) => subagent.name),
  ]);
  const toolNode = { reservedWorkflowNames, staticToolNames };
  const connectionNode = {
    staticEntryNames: [...staticToolNames, ...subagentResolvers.map((subagent) => subagent.name)],
  };
  const subagentNode = {
    modelMetadata: loadModelMetadata,
    nodeId,
    ...(input.model !== undefined && { parentModel: input.model }),
    staticToolNames,
  };
  const staticInstructions = (input.userInstructions ?? []).map((content, index) => ({
    content,
    name: `instructions/user-${index}`,
    role: "user" as const,
  }));
  const skillResolvers = (input.skills ?? []).map((source) => resolver("skill", source));
  const installSkills = createSkillFileSync(skillResolvers);
  const modelLayers = [
    staticModelLayer({ turnAgent: { model: input.model } }),
    input.dynamicModel === undefined ? undefined : testDynamicModelLayer(input.dynamicModel),
  ].filter((layer): layer is HarnessLayer => layer !== undefined);

  const harness = buildAgentStack({
    channels: [],
    connections: {
      dynamic: (input.connections ?? []).map((source) =>
        connectionLayerFor(resolver("connection", source), connectionNode),
      ),
      hasAny: true,
    },
    hooks: [],
    instructions: {
      dynamic: (input.instructions ?? []).map((source) =>
        dynamicInstructionsLayer(resolver("instructions", source)),
      ),
      static: staticInstructions,
    },
    memory: [],
    model: {
      layers: modelLayers,
      parent: parentModelLayerFor(),
    },
    nodeId,
    resolveHarnessModel: (result) =>
      resolveEveDynamicModel(result, { modelMetadata: loadModelMetadata }),
    ...(input.sandboxProvider !== undefined && { sandboxProvider: input.sandboxProvider }),
    schedules: [],
    skills: {
      dynamic: skillResolvers.map((source) =>
        skillLayer(source, { install: installSkills, sandboxProvider: input.sandboxProvider }),
      ),
      static: (input.authoredSkills ?? []) as never,
    },
    subagents: subagentResolvers.map((source) => subagentLayerFor(source, subagentNode)),
    tools: {
      dynamic: (input.tools ?? []).map((source) =>
        toolLayerFor(resolver("tool", source), toolNode),
      ),
      staticLayer: staticToolsLayer,
    },
  });

  sessionHarnesses.set(ctx, harness);
  const registry = new ConnectionRegistryImpl(input.staticConnections ?? []);
  ctx.set(ConnectionRegistryKey, registry);
  enterSessionProjection(ctx, undefined);
  return { ctx, harness, registry };
}

export async function beforeModelCall(
  ctx: ContextContainer,
  harness?: HarnessStack,
): Promise<void> {
  await contextStorage.run(ctx, () => evaluateValues(ctx, { conversation: [] }, harness));
}

export async function announcedNext(
  ctx: ContextContainer,
  harness?: HarnessStack,
): Promise<readonly string[]> {
  const activeHarness = await requireHarness(ctx, harness);
  await beforeModelCall(ctx, activeHarness);
  return await contextStorage.run(ctx, async () => {
    const call = {
      currentInput: new Set<never>(),
      historyState: ctx.get(HistoryStateKey) ?? {},
      record: [],
    };
    const { draft } = await resolveStep(
      {
        config: { harness: activeHarness },
        ctx,
        finalReplyOnly: false,
        session: { rootSessionId: "" },
      },
      { call },
    );
    const base = await stepMessages(draft, { call, project: (r) => [...r] });
    const pending: HarnessAnnouncementInput[] = [];
    const toolTable = await draft.tools();
    const catalog = stepCatalogFromTable(toolTable, true);
    const tools = toPublicTools(toolTable);
    const baseRequest: HarnessRequest = { instructions: [], messages: [], tools };
    const shaped = await runRequestStage(
      activeHarness,
      () => ({
        ...harnessObserverContext(ctx, { history: base.record }),
        announce: (entry) => {
          pending.push(entry);
        },
        attempt: 1,
        getToolDirectory: async () => catalog.directory,
        model: { id: "test-model" },
        purpose: "turn",
        step: 0,
      }),
      async () => baseRequest,
    );
    await runCallStage(
      activeHarness,
      {
        ...harnessObserverContext(ctx, { history: base.record }),
        compact: async () => false,
        getEstimatedInputTokens: async () => undefined,
        hasEmittedOutput: false,
        model: { id: "test-model" },
        purpose: "turn",
        request: shaped,
        rewriteHistory: async () => false,
        sessionId: ctx.get(SessionIdKey) ?? "test-session",
        step: 0,
        turnId: "turn-1",
      },
      async () => undefined,
    );
    const requestAnnouncements: Record<string, Announcement> = {};
    for (const entry of pending) {
      const resolved = typeof entry === "function" ? entry(shaped) : entry;
      if (resolved === undefined) continue;
      const { key, metadata, ...rest } = resolved;
      requestAnnouncements[key] = {
        ...rest,
        ...(metadata !== undefined && { metadata: { ...metadata } }),
      };
    }
    const { historyState, record } =
      Object.keys(requestAnnouncements).length > 0
        ? announce(
            { historyState: base.historyState, record: base.record },
            call.currentInput,
            requestAnnouncements,
          )
        : base;
    ctx.set(HistoryStateKey, historyState);
    return record.map(({ content }) => (typeof content === "string" ? content : ""));
  });
}

export async function evaluationError(
  ctx: ContextContainer,
  harness?: HarnessStack,
): Promise<string> {
  try {
    await beforeModelCall(ctx, harness);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("Expected the evaluation to fail.");
}

export async function callSkills(
  ctx: ContextContainer,
  harness?: HarnessStack,
): Promise<ReadonlyMap<string, CatalogSkill>> {
  const activeHarness = await requireHarness(ctx, harness);
  return await contextStorage.run(ctx, async () => {
    const { draft } = await resolveStep({
      config: { harness: activeHarness },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: "" },
    });
    return (await draft.tools()).skills;
  });
}

export async function dynamicTools(
  ctx: ContextContainer,
  harness?: HarnessStack,
): Promise<HarnessToolDefinition[]> {
  const activeHarness = await requireHarness(ctx, harness);
  const tools = await contextStorage.run(ctx, async () => {
    const { draft } = await resolveStep({
      config: { harness: activeHarness },
      ctx,
      finalReplyOnly: false,
      session: { rootSessionId: "" },
    });
    return await draft.tools();
  });
  return [...tools.entries.values()]
    .filter(
      ({ source }) =>
        source !== undefined && (source.startsWith("tool:") || source.startsWith("subagent:")),
    )
    .map(({ definition }) => definition);
}
