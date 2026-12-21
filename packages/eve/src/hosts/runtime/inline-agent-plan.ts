import "#hosts/register-eve-host.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getChannelBuildMetadata,
  isCompiledChannel,
  setChannelInstrumentationKind,
  type CompiledChannel,
} from "#channel/compiled-channel.js";
import { HTTP_ADAPTER_KIND } from "#channel/http.js";
import { isHttpRouteDefinition, isWebSocketRouteDefinition } from "#channel/routes.js";
import { extractVercelConnectMetadata } from "#shared/vercel-connect-metadata.js";
import { readBundledCompiledArtifacts } from "#execution/session/runtime-artifacts-source.js";
import {
  createCompiledRuntimeModelCatalogLoader,
  type ModelMetadata,
} from "#compiler/model-catalog.js";
import { resolveConnectionValue } from "#compiler/stack/connection-definition.js";
import { renderInstructionsBlock } from "#compiler/stack/compose-prompt.js";
import {
  compactionModelLayer,
  dynamicModelSlotLayer,
  memoryLayer,
  memoryToolsLayer,
  parentModelLayerFor,
  resolveEveDynamicModel,
} from "#compiler/stack/compiled-stack.js";
import { connectionLayer, connectionsLayer } from "#compiler/stack/connections.js";
import { hookLayer } from "#compiler/stack/hooks.js";
import { staticToolsLayerFor, toolLayerFor } from "#compiler/stack/tools.js";
import type {
  MemoryDefinition,
  ResolvedChannelDefinition,
  ResolvedConnectionDefinition,
  ResolvedDynamicDefinition,
  ResolvedHookDefinition,
  ResolvedMemoryDefinition,
} from "#compiler/types.js";
import type { StepLifecyclePort } from "#context/core-host.js";
import { activeAlsContext } from "#context/container.js";
import type { Runtime } from "#channel/types.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { ParentSessionKey, SessionCallbackKey, ToolChannelKey } from "#context/keys.js";
import { channelOf } from "#definitions/frame.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { createToolChannelTo } from "#execution/tools/channel-to.js";
import { isDefinedAgent, type DefinedAgent } from "#definitions/authoring/agent.js";
import {
  defineChannel,
  isDisabledRouteSentinel,
  type ChannelDefinition,
} from "#definitions/authoring/channel.js";
import { assertHookForm } from "#definitions/authoring/hook.js";
import {
  defineInstructions,
  type InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import { authoredEvaluate } from "#definitions/cached-slot.js";
import { coreToolDefinition } from "#definitions/harness/context.js";
import {
  stackOf,
  type HarnessLayer,
  type ModelChoice,
  type ToolEntry,
} from "#definitions/harness/stack.js";
import { dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import {
  bindCoreAgentStepLifecycle,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import { liveRegistrationFields, registrationOf } from "#execution/core/tool-registration.js";
import {
  dynamicInstructionsLayer,
  type StaticInstructionEntry,
} from "#execution/instructions/layer.js";
import { skillLayer, type StaticSkillEntry } from "#execution/skills/layer.js";
import { readDynamicSubagentSelections, subagentLayerFor } from "#execution/subagents/layer.js";
import {
  createPreparedWorkflowToolHarnessDefinition,
  createWorkflowToolHarnessDefinition,
} from "#execution/tools/workflow/harness-definition.js";
import { codeModeTool, programFields } from "#execution/code-mode/harness.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { isFrameworkTool } from "#tools/provided/framework-tool.js";
import {
  createWorkflowProgramExecuteInput,
  readWorkflowProgramOptions,
} from "#tools/workflow-program-input.js";
import {
  createSubscriptionsHarness,
  createSubscriptionsSearchSource,
  readSubscriptionAccessFromContext,
} from "#execution/subscriptions/harness.js";
import { createPreparedRuntimeSubagentTool } from "#subagents/registry.js";
import { withStackResumableContinuation } from "#hosts/fenced/durable-tools.js";
import { createLocalWorkflowToolSpec } from "#hosts/local/workflow-shim.js";
import { isDefinedModel } from "#models/definition.js";
import {
  isRuntimeLanguageModel,
  resolveRuntimeModelReference,
  resolveRuntimeModelSelection,
  toAiSdkLanguageModel,
} from "#models/resolve-model.js";
import { normalizeSkillPackage, writeSkillPackagesToSandbox } from "#sandbox/skill-package.js";
import { resolveInlineScheduleCollections, scheduleToolsLayers } from "#schedules/tools/layers.js";
import {
  isDynamicModelDefinition,
  type PublicAgentModelSelectionDefinition,
  type RuntimeModelReference,
} from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import { definedFields } from "#shared/objects.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import type { SandboxAccess } from "#shared/sandbox-session.js";
import type { NamedSkillDefinition, SkillPackageDefinition } from "#shared/skill-definition.js";
import { readToolBehavior } from "#tools/behavior.js";
import { lowerPortableTool } from "#tools/core-default-tools.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";
import {
  serializeInputSchema,
  serializeOutputSchema,
  toInputSchema,
  toOutputSchema,
  type ToolSchemaSource,
} from "#tools/schema.js";
import { isDisabledToolSentinel, type ToolDefinition } from "#tools/definition.js";
import {
  isWebSearchToolDefinition,
  resolveWebSearchActivityLabel,
  WEB_SEARCH_TOOL_DESCRIPTION,
} from "#tools/provided/web-search.js";
import { UNSPECIFIED_INPUT_SCHEMA } from "#tools/schema.js";
import {
  isWorkflowToolDefinition,
  readWorkflowToolEntryPoints,
} from "#tools/workflow-definition.js";

import { withTaskIdSchema } from "#execution/tasks/task-id-input.js";
import { isToolSchema } from "#tools/schema.js";
import { agent as defaultAgentTool } from "#tools/framework/agent-entry.js";
import { readAgentToolModels } from "#tools/agent-models.js";
import { createRemoteSubagentResumableTool } from "./remote-subagent-tool.js";
import {
  compiledSubagentTaskToolsHarness,
  createCompiledSubagentResumableTool,
  createSelfAgentResumableTool,
} from "./compiled-task-subagents.js";
import { markCompiledTaskSubagentAgent } from "./internal.js";
import {
  lowerAgentConfigNode,
  type InlineInstructionsDefinition,
  type InlineMemoryDefinition,
  type InlineSkillsDefinition,
  type LowerAgentNodeHooks,
  type RuntimeAgentDefinition as AgentDefinition,
} from "./blueprint.js";
import {
  flattenAgentConfigExtensions,
  hookListOf,
  instructionEntriesOf,
  skillEntriesOf,
} from "./flatten-extensions.js";
export { flattenAgentConfigExtensions };
import { DEFAULT_SANDBOX_TOOLS, normalizeInlineSandbox } from "./inline-sandbox.js";
import type { RuntimeStepLifecycle } from "./step-lifecycle.js";
import type { RuntimeChannelInput } from "./types.js";

const EMPTY_MODEL_METADATA = {
  fetchedAt: null,
  kind: "eve-model-metadata" as const,
  models: [],
  providerAliases: {},
  version: 1 as const,
};

let inlineCatalogLoader: ReturnType<typeof createCompiledRuntimeModelCatalogLoader> | undefined;

export const loadInlineModelMetadata = async () => {
  const bundled = readBundledCompiledArtifacts()?.modelMetadata;
  if (bundled !== undefined) return bundled;
  try {
    inlineCatalogLoader ??= createCompiledRuntimeModelCatalogLoader(process.cwd());
    return await inlineCatalogLoader.loadModelMetadata();
  } catch {
    inlineCatalogLoader = undefined;
    return EMPTY_MODEL_METADATA;
  }
};

const inlineMeta = (agentName: string, kind: string, slug: string, logicalPath: string) => ({
  exportName: "default" as const,
  logicalPath,
  sourceId: `inline:${agentName}:${kind}:${slug}`,
  sourceKind: "module" as const,
});

export function resolveChannelsFromConfig(
  channels: Readonly<Record<string, RuntimeChannelInput>> | undefined,
  agentName = "agent",
): readonly ResolvedChannelDefinition[] {
  if (channels === undefined) return [];
  const out: ResolvedChannelDefinition[] = [];
  for (const [channelName, rawInput] of Object.entries(channels)) {
    const input =
      typeof rawInput === "function" ? (rawInput as () => RuntimeChannelInput)() : rawInput;
    const compiled: CompiledChannel<any, any, any> = isCompiledChannel(input)
      ? input
      : (defineChannel(input as ChannelDefinition<any, any, any, any>) as CompiledChannel<
          any,
          any,
          any
        >);
    const channelKind = `channel:${channelName}`;
    setChannelInstrumentationKind(compiled, channelKind);
    const adapter =
      compiled.adapter && compiled.adapter.kind !== HTTP_ADAPTER_KIND
        ? Object.assign(Object.create(Object.getPrototypeOf(compiled.adapter)), compiled.adapter, {
            kind: channelKind,
          })
        : compiled.adapter;
    const buildMeta = getChannelBuildMetadata(compiled, channelName);
    const rawConnect =
      (compiled as { readonly vercelConnect?: unknown }).vercelConnect ??
      (buildMeta as { readonly vercelConnect?: unknown } | undefined)?.vercelConnect;
    const vercelConnect = extractVercelConnectMetadata(rawConnect);
    const base = {
      ...inlineMeta(agentName, "channel", channelName, `channels/${channelName}.ts`),
      adapter,
      adapterKind: adapter?.kind ?? channelKind,
      definition: compiled,
      ...(buildMeta?.manifest !== undefined && { manifest: buildMeta.manifest }),
      name: channelName,
      ...(compiled.receive !== undefined && { receive: compiled.receive }),
      ...(compiled.turnPolicy !== undefined && { turnPolicy: compiled.turnPolicy }),
      ...(vercelConnect !== undefined && { vercelConnect }),
    };
    const routes = compiled.routes ?? [];
    if (routes.length === 0) {
      out.push({
        ...base,
        fetch: async () => new Response(null, { status: 404 }),
        method: "POST",
        urlPath: "/",
      });
      continue;
    }
    for (const route of routes) {
      if (isDisabledRouteSentinel(route)) continue;
      const httpRoute =
        route.method !== "WEBSOCKET" && isHttpRouteDefinition(route) ? route : undefined;
      const wsRoute =
        route.method === "WEBSOCKET" && isWebSocketRouteDefinition(route) ? route : undefined;
      const cors =
        (route as { readonly cors?: ResolvedChannelDefinition["cors"] }).cors ?? compiled.cors;
      out.push({
        ...base,
        ...(cors !== undefined && { cors }),
        fetch: async (req: Request, ctx: any) =>
          httpRoute
            ? httpRoute.handler(req, ctx)
            : Response.json({ error: "No matching route handler.", ok: false }, { status: 404 }),
        ...(httpRoute !== undefined && { handler: httpRoute.handler }),
        method: route.method,
        urlPath: route.path,
        ...(wsRoute !== undefined && { websocket: wsRoute.handler }),
      });
    }
  }
  return out;
}

function normalizeInlineMemory(
  memory: InlineMemoryDefinition | undefined,
  agentName: string,
  hasStableIdentity: boolean,
): readonly ResolvedMemoryDefinition[] {
  if (!memory) return [];
  const entries: readonly [string, MemoryDefinition][] = Array.isArray(memory)
    ? memory.map((item, i) => [i === 0 ? "memory" : `memory_${i}`, item])
    : typeof memory === "object" && memory !== null && "provider" in memory && "scope" in memory
      ? [["memory", memory as MemoryDefinition]]
      : Object.entries(memory as Readonly<Record<string, MemoryDefinition>>);
  return entries.map(([slot, def]) => {
    if (!hasStableIdentity && def.namespace === undefined) {
      throw new Error(
        `Inline agent "${agentName}" configures memory slot "${slot}" without an explicit \`namespace\` or stable agent identity. ` +
          "Set `namespace` on `defineMemory({ namespace, ... })` so distinct inline agents do not share default memory keys.",
      );
    }
    return {
      ...def,
      ...inlineMeta(agentName, "memory", slot, `memory/${slot}.ts`),
      ...(def.provider.tools !== undefined && { offersTools: true as const }),
      slot,
    };
  });
}

function extensionNamespaceOf(name: string): string | undefined {
  const sep = name.indexOf("__");
  return sep > 0 ? name.slice(0, sep) : undefined;
}

function normalizeInlineSkills(
  skills: InlineSkillsDefinition | undefined,
  agentName: string,
  sandboxProvider: string | undefined,
) {
  if (!skills) return { dynamic: [] as HarnessLayer[], static: [] as StaticSkillEntry[] };
  const entries = skillEntriesOf(skills);
  const staticSkills: StaticSkillEntry[] = [];
  const dynamic: HarnessLayer[] = [];

  for (const [name, entry] of entries) {
    if (isDynamicSentinel(entry)) {
      const extensionNamespace = extensionNamespaceOf(name);
      dynamic.push(
        skillLayer(
          {
            ...inlineMeta(agentName, "skill", name, `skills/${name}.ts`),
            evaluate: dynamicEvaluate(entry) as ResolvedDynamicDefinition<"skill">["evaluate"],
            ...(extensionNamespace !== undefined && { extensionNamespace }),
            kind: "skill",
            slug: name,
          },
          { sandboxProvider },
        ),
      );
    } else {
      const raw = entry as SkillPackageDefinition & {
        readonly owner?: import("#shared/agent-source.js").AgentSourceOwner;
        readonly sourceId?: string;
      };
      staticSkills.push({
        ...raw,
        name,
        owner: raw.owner ?? { kind: "application" },
        sourceId: raw.sourceId ?? `skills/${name}/SKILL.md`,
      });
    }
  }

  const withFiles = staticSkills.map(normalizeSkillPackage).filter((p) => p.files.length > 1);
  const withFilesNames = new Set(withFiles.map((p) => p.name));
  const materialized = new WeakSet<object>();
  return {
    dynamic,
    static: staticSkills,
    syncStaticToSandbox: (access: SandboxAccess): ReadonlySet<string> => {
      if (withFiles.length && !materialized.has(access)) {
        materialized.add(access);
        access.prepare(async (open) => {
          await writeSkillPackagesToSandbox({ sandbox: await open(), skills: withFiles });
        });
      }
      return withFilesNames;
    },
  };
}

function normalizeInlineInstructions(
  instructions: InlineInstructionsDefinition | undefined,
  agentName: string,
) {
  const staticSystem: string[] = [];
  const staticUser: StaticInstructionEntry[] = [];
  const dynamic: HarnessLayer[] = [];
  const entries = instructionEntriesOf(instructions);

  for (let i = 0; i < entries.length; i++) {
    const [entryName, entry] = entries[i]!;
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (!trimmed) continue;
      staticSystem.push(
        entryName !== undefined
          ? renderInstructionsBlock({ content: trimmed, name: entryName })
          : entry,
      );
    } else if (isDynamicSentinel(entry)) {
      const slug = entryName ?? `instructions_${i}`;
      const rawEvaluate = dynamicEvaluate(entry);
      dynamic.push(
        dynamicInstructionsLayer({
          ...inlineMeta(agentName, "instructions", slug, `instructions/${slug}.ts`),
          evaluate: (async (ctx: never) => {
            const r = await rawEvaluate(ctx);
            if (typeof r !== "string") return r;
            const trimmed = r.trim();
            return trimmed ? defineInstructions({ content: trimmed }) : null;
          }) as ResolvedDynamicDefinition<"instructions">["evaluate"],
          kind: "instructions",
          slug,
        }),
      );
    } else {
      const def = entry as InstructionsDefinition;
      const content = def.content.trim();
      if (!content) continue;
      if (def.role === "user") {
        staticUser.push({ content, name: entryName ?? `inline_${i}`, role: "user" });
      } else {
        staticSystem.push(
          entryName !== undefined ? renderInstructionsBlock({ content, name: entryName }) : content,
        );
      }
    }
  }
  return { dynamic, staticSystem, staticUser };
}

type ModelDefaults = {
  readonly contextWindowTokens?: number;
  readonly reasoning?: AgentDefinition["reasoning"];
};

async function resolveSelectionChoice(
  selection: Parameters<typeof resolveRuntimeModelSelection>[0]["selection"],
  defaults: ModelDefaults,
) {
  const resolved = await resolveRuntimeModelSelection({
    durability: "live",
    modelMetadata: loadInlineModelMetadata,
    selection,
  });
  const reference = definedFields<RuntimeModelReference>({
    ...resolved.reference,
    contextWindowTokens: resolved.reference.contextWindowTokens ?? defaults.contextWindowTokens,
    reasoning: resolved.reference.reasoning ?? defaults.reasoning,
  });
  const choice: ModelChoice =
    resolved.model === undefined
      ? { reference }
      : { model: resolved.model as ModelChoice["model"], reference };
  return choice.model !== undefined ? { choice, live: choice } : { choice };
}

function buildInlineModelLayers(
  def: AgentDefinition,
  agentName: string,
  modelMetadata: () => Promise<ModelMetadata>,
): readonly HarnessLayer[] {
  const defaults: ModelDefaults = {
    contextWindowTokens: def.modelContextWindowTokens,
    reasoning: def.reasoning,
  };
  const layers: HarnessLayer[] = [];
  if (def.compaction?.model !== undefined) {
    const compactionTarget = def.compaction.model;
    if (typeof compactionTarget === "string") {
      const layer = compactionModelLayer({ id: compactionTarget });
      if (layer !== undefined) layers.push(layer);
    } else if (isDefinedModel(compactionTarget)) {
      layers.push({
        id: "eve.model.compaction",
        label: `${agentName}#compaction.model`,
        resolveModel: async (run, below) =>
          run.where.model?.purpose === "compaction"
            ? (await resolveSelectionChoice(compactionTarget, {})).choice
            : await below(),
      });
    } else if (isRuntimeLanguageModel(compactionTarget)) {
      layers.push({
        id: "eve.model.compaction",
        label: `${agentName}#compaction.model`,
        resolveModel: (run, below) =>
          run.where.model?.purpose === "compaction"
            ? {
                model: toAiSdkLanguageModel(compactionTarget),
                reference: { id: String(compactionTarget.modelId || "compaction-model") },
              }
            : below(),
      });
    }
  }
  if (isDefinedModel(def.model)) {
    const definedSelection = definedFields<PublicAgentModelSelectionDefinition<any>>({
      model: def.model,
      modelContextWindowTokens: def.modelContextWindowTokens,
      modelOptions: def.modelOptions,
      reasoning: def.reasoning,
    });
    layers.push({
      id: "eve.model.defined",
      label: `${agentName}#model`,
      resolveModel: async (run, below) =>
        run.where.model?.purpose === "compaction"
          ? await below()
          : (await resolveSelectionChoice(definedSelection, defaults)).choice,
    });
  }
  if (isDynamicModelDefinition(def.model)) {
    layers.push(
      dynamicModelSlotLayer(
        { id: "model:agent", label: `${agentName}#model` },
        authoredEvaluate(dynamicEvaluate(def.model)),
        async (result) => {
          try {
            return await resolveEveDynamicModel(
              result,
              { modelMetadata },
              {
                contextWindowTokens: defaults.contextWindowTokens,
                id: typeof def.model === "string" ? def.model : "custom-model",
                reasoning: defaults.reasoning,
              },
            );
          } catch (error) {
            const isSel = typeof result === "object" && result !== null && "model" in result;
            const sel = isSel ? (result as PublicAgentModelSelectionDefinition<any>) : undefined;
            const raw = sel ? sel.model : result;
            if (isRuntimeLanguageModel(raw) && !isDefinedModel(raw)) {
              const rawModelId = String(raw.modelId || "custom-model");
              const rawProvider =
                typeof raw.provider === "string" && raw.provider.length > 0
                  ? raw.provider.split(".")[0]!
                  : undefined;
              const qualifiedId =
                rawProvider !== undefined && !rawModelId.includes("/")
                  ? `${rawProvider}/${rawModelId}`
                  : rawModelId;
              const reference = definedFields<RuntimeModelReference>({
                contextWindowTokens: sel?.modelContextWindowTokens ?? defaults.contextWindowTokens,
                gatewayAgentTag: sel?.modelOptions?.gatewayAgentTag,
                id: qualifiedId,
                promptCache: sel?.modelOptions?.promptCache,
                providerOptions: sel?.modelOptions?.providerOptions,
                reasoning: sel?.reasoning ?? defaults.reasoning,
              });
              const model = toAiSdkLanguageModel(raw);
              const choice: ModelChoice = { model, reference };
              return { choice, live: choice };
            }
            throw error;
          }
        },
      ),
      parentModelLayerFor(),
    );
  }
  return layers;
}

function lowerSelfAgentFrameworkTool(
  toolName: string,
  entry: unknown,
  nodeId: string,
  deferSelfAgent: boolean,
): ToolEntry["definition"] | undefined {
  if (!isObject(entry)) return undefined;
  const behavior = readToolBehavior(entry);
  if (behavior?.handling?.kind !== "dispatch" || behavior.handling.action !== "self-agent") {
    return undefined;
  }
  const description = Reflect.get(entry, "description");
  const deferred = Reflect.get(entry, "deferred") as boolean | undefined;
  const inputSchema = Reflect.get(entry, "inputSchema") as ToolSchemaSource | undefined;
  const outputSchema = Reflect.get(entry, "outputSchema") as ToolSchemaSource | undefined;
  const normalizedNodeId = nodeId.startsWith("inline:") ? ROOT_RUNTIME_AGENT_NODE_ID : nodeId;
  return createPreparedWorkflowToolHarnessDefinition({
    behavior: {
      availability: behavior.availability,
      handling: {
        kind: "dispatch",
        target: {
          kind: "self-agent-call",
          nodeId: normalizedNodeId,
          subagentName: AGENT_TOOL_NAME,
        },
      },
    },
    deferred: deferred ?? (deferSelfAgent || undefined),
    description: typeof description === "string" ? description : `Self-agent tool ${toolName}.`,
    inputSchema: serializeInputSchema(inputSchema) ?? null,
    kind: "authored-tool",
    logicalPath: `tools/${toolName}.ts`,
    name: toolName,
    outputSchema: outputSchema !== undefined ? serializeOutputSchema(outputSchema) : undefined,
    owner: { feature: "eve:defaults", kind: "framework" },
    rootOnly: true,
    sourceId: `framework:tools/${toolName}.ts`,
  });
}

function lowerCompiledWorkflowTool(
  toolName: string,
  entry: unknown,
): ToolEntry["definition"] | undefined {
  if (!isObject(entry) || !isWorkflowToolDefinition(entry)) return undefined;
  const ep = readWorkflowToolEntryPoints(entry)[0];
  const fn = ep ? Reflect.get(entry, ep) : undefined;
  if (!ep || typeof fn !== "function") return undefined;
  const workflowId = readWorkflowFunctionId(fn);
  if (workflowId === undefined) return undefined;
  const approval = Reflect.get(entry, "approval") as
    | ToolEntry["definition"]["approval"]
    | undefined;
  const availableInSubagents = Reflect.get(entry, "availableInSubagents") as boolean | undefined;
  const deferred = Reflect.get(entry, "deferred");
  const description = Reflect.get(entry, "description");
  const endsTurn = Reflect.get(entry, "endsTurn") as ToolEntry["definition"]["endsTurn"];
  const inputSchema = Reflect.get(entry, "inputSchema") as ToolSchemaSource | undefined;
  const label = Reflect.get(entry, "label") as ToolEntry["definition"]["label"] | undefined;
  const outputSchema = Reflect.get(entry, "outputSchema") as ToolSchemaSource | undefined;
  const toModelOutput = Reflect.get(entry, "toModelOutput") as
    | ToolEntry["definition"]["toModelOutput"]
    | undefined;
  const workflowProgram = readWorkflowProgramOptions(entry);
  const rootOnly = availableInSubagents === false ? true : undefined;
  return createWorkflowToolHarnessDefinition({
    definition: {
      ...(approval !== undefined && { approval }),
      ...(availableInSubagents !== undefined && { availableInSubagents }),
      behavior: {
        availability: rootOnly === true ? ["root-session"] : [],
        handling: {
          kind: "dispatch",
          target: {
            entryPoint: ep,
            kind: "workflow-tool-call",
            workflowId,
          },
        },
      },
      ...(deferred === true && { deferred: true }),
      description: typeof description === "string" ? description : `Workflow tool ${toolName}.`,
      ...(endsTurn !== undefined && { endsTurn }),
      ...(isFrameworkTool(entry) && { frameworkTool: true }),
      inputSchema:
        inputSchema === undefined
          ? UNSPECIFIED_INPUT_SCHEMA
          : (toInputSchema(inputSchema) ?? UNSPECIFIED_INPUT_SCHEMA),
      ...(label !== undefined && { label }),
      name: toolName,
      ...(outputSchema !== undefined && { outputSchema: toOutputSchema(outputSchema) }),
      ...(rootOnly === true && { rootOnly: true }),
      ...(toModelOutput !== undefined && { toModelOutput }),
      ...programFields(workflowProgram),
    },
    ...(workflowProgram !== undefined && {
      executeInput: (input: unknown) => createWorkflowProgramExecuteInput(workflowProgram, input),
    }),
    workflowId,
  });
}

function lowerServerWorkflowTool(
  toolName: string,
  entry: unknown,
  resolveAgent?: (name: string, options?: { readonly model?: unknown }) => unknown,
  agents?: Readonly<Record<string, { readonly description: string }>>,
): ToolDefinition<any, any> | undefined {
  if (!isObject(entry) || !isWorkflowToolDefinition(entry)) return undefined;
  const workflowProgram = readWorkflowProgramOptions(entry);
  if (workflowProgram?.tools === true) {
    return codeModeTool({
      ...(workflowProgram.exclude !== undefined && { exclude: workflowProgram.exclude }),
      maxSubagents: workflowProgram.maxSubagents,
    });
  }
  const ep = readWorkflowToolEntryPoints(entry)[0];
  const rawFn = ep ? Reflect.get(entry, ep) : undefined;
  if (!ep || typeof rawFn !== "function") return undefined;
  const fn =
    workflowProgram !== undefined
      ? (input: unknown, ctx: unknown) =>
          (rawFn as (...args: readonly unknown[]) => unknown)(
            createWorkflowProgramExecuteInput(workflowProgram, input),
            ctx,
          )
      : rawFn;
  const approval = Reflect.get(entry, "approval") as ToolDefinition["approval"] | undefined;
  const availableInSubagents = Reflect.get(entry, "availableInSubagents") as boolean | undefined;
  const deferred = Reflect.get(entry, "deferred");
  const description = Reflect.get(entry, "description");
  const endsTurn = Reflect.get(entry, "endsTurn") as ToolDefinition["endsTurn"];
  const inputSchema = Reflect.get(entry, "inputSchema") as ToolDefinition["inputSchema"];
  const label = Reflect.get(entry, "label") as ToolDefinition["label"] | undefined;
  const outputSchema = Reflect.get(entry, "outputSchema") as
    | ToolDefinition["outputSchema"]
    | undefined;
  const toModelOutput = Reflect.get(entry, "toModelOutput") as
    | ToolDefinition["toModelOutput"]
    | undefined;
  const resolvedInputSchema =
    ep === "serve" && isToolSchema(inputSchema) ? withTaskIdSchema(inputSchema) : inputSchema;
  return {
    ...(approval !== undefined && { approval }),
    ...(availableInSubagents !== undefined && { availableInSubagents }),
    ...(deferred === true && { deferred: true }),
    description: typeof description === "string" ? description : `Workflow tool ${toolName}.`,
    ...(endsTurn !== undefined && { endsTurn }),
    inputSchema: resolvedInputSchema,
    ...(label !== undefined && { label }),
    ...(outputSchema !== undefined && { outputSchema }),
    ...(toModelOutput !== undefined && { toModelOutput }),
    ...liveRegistrationFields({
      build: withStackResumableContinuation,
      ...(ep !== "execute" && { detaches: true }),
      kind: "durable",
      onSteer: ep === "execute" ? "cancel" : "keep",
      spec: createLocalWorkflowToolSpec(
        fn as (...args: readonly unknown[]) => unknown,
        ep,
        toolName,
        resolveAgent,
        agents,
      ),
    }),
  } as ToolDefinition<any, any>;
}

function createServerLoweringHooks(
  lifecycle: RuntimeStepLifecycle | undefined,
  resolveModelOverride?: CoreAgentInput["resolveModel"],
  loweringOptions?: {
    readonly compiledTaskSubagents?: boolean;
    readonly createChannelRuntime?: () => Runtime;
    readonly selfTargets?: Map<string, CoreAgentInput>;
    readonly sessionAgent?: () => SessionAgent;
  },
): LowerAgentNodeHooks {
  const compiledTaskSubagents = loweringOptions?.compiledTaskSubagents === true;
  const createChannelRuntime = loweringOptions?.createChannelRuntime;
  const selfTargets = loweringOptions?.selfTargets;
  const sessionAgent = loweringOptions?.sessionAgent;
  const durableWorkflow = lifecycle === undefined;
  const sandboxByNode = new Map<
    string,
    {
      readonly nodeId: string;
      readonly prepare: () => Promise<
        import("#shared/sandbox-prepared-artifacts.js").SandboxPreparedArtifactsManifest
      >;
      readonly registry: import("#sandbox/registry.js").RuntimeSandboxRegistry;
    }
  >();
  const parentNodeIdOf = (id: string): string | undefined => {
    const subIdx = id.lastIndexOf("/subagent:");
    if (subIdx !== -1) return id.slice(0, subIdx);
    const dirIdx = id.lastIndexOf("/subagents/");
    if (dirIdx !== -1) return id.slice(0, dirIdx);
    if (id === ROOT_RUNTIME_AGENT_NODE_ID || id.startsWith("inline:")) return undefined;
    return ROOT_RUNTIME_AGENT_NODE_ID;
  };
  const findParentSandbox = (id: string) => {
    let cursor = parentNodeIdOf(id);
    while (cursor !== undefined) {
      const hit = sandboxByNode.get(cursor);
      if (hit !== undefined) return hit;
      cursor = parentNodeIdOf(cursor);
    }
    return undefined;
  };
  return {
    prepareNode({
      def: rawDef,
      effectiveApproval,
      hasStableIdentity,
      name,
      nodeId: resolvedNodeId,
      runtimeInstanceId,
    }) {
      const def = flattenAgentConfigExtensions(rawDef);
      const safeAgent = name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "agent";
      const isolatedSandboxAppRoot =
        def.sandbox === undefined
          ? undefined
          : compiledTaskSubagents
            ? process.cwd()
            : join(tmpdir(), `eve-inline-sandbox-${safeAgent}-${crypto.randomUUID()}`);
      let resolvedStaticSkills: readonly NamedSkillDefinition[] = [];
      const sandboxInfo =
        def.sandbox === undefined
          ? undefined
          : normalizeInlineSandbox(
              def.sandbox,
              name,
              resolvedNodeId,
              isolatedSandboxAppRoot!,
              () => resolvedStaticSkills,
              findParentSandbox(resolvedNodeId),
              def.workspaceSpec?.sourcePaths,
            );
      if (sandboxInfo !== undefined) {
        sandboxByNode.set(resolvedNodeId, {
          nodeId: resolvedNodeId,
          prepare: sandboxInfo.prepare,
          registry: sandboxInfo.registry,
        });
      }

      const isRootNode =
        resolvedNodeId === ROOT_RUNTIME_AGENT_NODE_ID || resolvedNodeId.startsWith("inline:");
      const rawTools: Record<string, unknown> = {
        ...(sandboxInfo && def.defaultTools !== false ? DEFAULT_SANDBOX_TOOLS : {}),
        ...(compiledTaskSubagents &&
          isRootNode &&
          def.defaultTools !== false &&
          def.tool !== false &&
          !(def.tools !== undefined && AGENT_TOOL_NAME in def.tools) && {
            [AGENT_TOOL_NAME]: defaultAgentTool(),
          }),
        ...def.tools,
      };
      const disabledToolNames: string[] = [...(def.disabledTools ?? [])];
      const staticTools: Record<string, ToolDefinition<any, any>> = {};
      const dynamicTools: HarnessLayer[] = [];
      const webSearchEntries: [string, ToolEntry["definition"]][] = [];
      let hasSelfAgentTool = false;
      let nodeStepLifecycle: StepLifecyclePort | undefined;
      const compiledWorkflowEntries: [string, ToolEntry["definition"]][] = [];

      for (const [toolName, entry] of Object.entries(rawTools)) {
        if (entry === undefined) continue;
        if (isDisabledToolSentinel(entry)) {
          disabledToolNames.push(toolName);
          continue;
        }
        if (isDynamicSentinel(entry)) {
          const extensionNamespace = extensionNamespaceOf(toolName);
          dynamicTools.push(
            toolLayerFor({
              ...inlineMeta(name, "tool", toolName, `tools/${toolName}.ts`),
              evaluate: dynamicEvaluate(entry) as ResolvedDynamicDefinition<"tool">["evaluate"],
              ...(extensionNamespace !== undefined && { extensionNamespace }),
              kind: "tool",
              slug: toolName,
            }),
          );
        } else if (isWebSearchToolDefinition(entry)) {
          webSearchEntries.push([
            toolName,
            {
              behavior: {
                availability: [],
                handling: {
                  ...(entry.fallback !== undefined && { fallback: entry.fallback }),
                  kind: "provider-tool",
                  provider: entry.provider,
                },
              },
              description: WEB_SEARCH_TOOL_DESCRIPTION,
              frameworkTool: true,
              inputSchema: UNSPECIFIED_INPUT_SCHEMA,
              label: { start: resolveWebSearchActivityLabel },
              name: toolName,
            },
          ]);
        } else {
          const selfAgentTool = lowerSelfAgentFrameworkTool(
            toolName,
            entry,
            resolvedNodeId,
            def.tool === "deferred",
          );
          const agentToolModels = readAgentToolModels(entry);
          if (selfAgentTool !== undefined || agentToolModels !== undefined) {
            if (durableWorkflow && selfAgentTool !== undefined) {
              compiledWorkflowEntries.push([toolName, selfAgentTool]);
            } else if (compiledTaskSubagents) {
              const description =
                selfAgentTool?.description ??
                (isObject(entry) && typeof entry.description === "string"
                  ? entry.description
                  : `Delegate a task to "${toolName}".`);
              const deferred =
                selfAgentTool?.deferred === true || (isObject(entry) && entry.deferred === true);
              hasSelfAgentTool = true;
              staticTools[toolName] = createSelfAgentResumableTool({
                ...(agentToolModels !== undefined && { agentToolModels }),
                ...(deferred && { deferred: true }),
                description,
                name: toolName,
                resolveTarget: (modelOverride) => {
                  const target = selfTargets?.get(resolvedNodeId);
                  if (target === undefined) {
                    throw new Error(
                      `Self-agent target for "${resolvedNodeId}" is not initialized.`,
                    );
                  }
                  const aiOverrideModel =
                    modelOverride?.rawModel !== undefined &&
                    isRuntimeLanguageModel(modelOverride.rawModel)
                      ? toAiSdkLanguageModel(modelOverride.rawModel)
                      : undefined;
                  const overrideLayer: HarnessLayer | undefined =
                    modelOverride !== undefined && aiOverrideModel !== undefined
                      ? {
                          id: `eve.agent-model-override:${modelOverride.key}`,
                          label: `agent model override (${modelOverride.key})`,
                          resolveModel: () => ({
                            model: aiOverrideModel,
                            reference: {
                              id:
                                typeof aiOverrideModel === "string"
                                  ? aiOverrideModel
                                  : aiOverrideModel.modelId || modelOverride.key,
                            },
                          }),
                        }
                      : modelOverride?.layer;
                  const modelPatch: Partial<CoreSubagentDefinition> =
                    modelOverride === undefined
                      ? {}
                      : overrideLayer !== undefined
                        ? {
                            id: `${target.id ?? toolName}:${modelOverride.key}`,
                            preLayers: [overrideLayer, ...(target.preLayers ?? [])],
                            ...(aiOverrideModel !== undefined && {
                              model: aiOverrideModel,
                            }),
                          }
                        : {
                            id: `${target.id ?? toolName}:${modelOverride.key}`,
                            model: modelOverride.key,
                          };
                  const baseSubDef: CoreSubagentDefinition = {
                    ...target,
                    ...modelPatch,
                    description,
                  };
                  return nodeStepLifecycle !== undefined
                    ? (bindCoreAgentStepLifecycle(
                        baseSubDef,
                        nodeStepLifecycle,
                      ) as CoreSubagentDefinition)
                    : baseSubDef;
                },
              });
            }
          } else {
            const portable = lowerPortableTool(toolName, entry, true);
            if (portable !== undefined) {
              staticTools[toolName] = portable;
            } else {
              const compiledWorkflow = durableWorkflow
                ? lowerCompiledWorkflowTool(toolName, entry)
                : undefined;
              if (compiledWorkflow !== undefined) {
                compiledWorkflowEntries.push([toolName, compiledWorkflow]);
              } else {
                const workflowAgents: Record<string, { readonly description: string }> = {
                  [AGENT_TOOL_NAME]: {
                    description:
                      def.description ??
                      `Delegate a subtask to a fresh ${name} session with its own context.`,
                  },
                };
                for (const [subName, subEntry] of Object.entries(def.subagents ?? {})) {
                  if (isDynamicSentinel(subEntry)) {
                    workflowAgents[subName] = { description: `Dynamic agent ${subName}.` };
                  } else if (isRemoteAgentDefinition(subEntry)) {
                    workflowAgents[subName] = {
                      description: subEntry.description ?? `Remote agent ${subName}.`,
                    };
                  } else if (isObject(subEntry)) {
                    const desc = Reflect.get(subEntry, "description");
                    workflowAgents[subName] = {
                      description: typeof desc === "string" ? desc : `Subagent ${subName}.`,
                    };
                  }
                }
                const workflowLowered = lowerServerWorkflowTool(
                  toolName,
                  entry,
                  (targetName, opts) => {
                    if (targetName === AGENT_TOOL_NAME) {
                      const target = selfTargets?.get(resolvedNodeId);
                      if (target === undefined) return targetName;
                      const rawOverride = opts?.model;
                      const modelOverride =
                        rawOverride !== undefined
                          ? (() => {
                              if (typeof rawOverride === "string") {
                                return { key: rawOverride, rawModel: rawOverride };
                              }
                              if (
                                isRuntimeLanguageModel(rawOverride) &&
                                !isDefinedModel(rawOverride)
                              ) {
                                return {
                                  key: rawOverride.modelId || "override",
                                  rawModel: rawOverride,
                                };
                              }
                              return undefined;
                            })()
                          : undefined;
                      const aiOverrideModel =
                        modelOverride?.rawModel !== undefined &&
                        isRuntimeLanguageModel(modelOverride.rawModel)
                          ? toAiSdkLanguageModel(modelOverride.rawModel)
                          : undefined;
                      const overrideLayer: HarnessLayer | undefined =
                        modelOverride !== undefined && aiOverrideModel !== undefined
                          ? {
                              id: `eve.agent-model-override:${modelOverride.key}`,
                              label: `agent model override (${modelOverride.key})`,
                              resolveModel: () => ({
                                model: aiOverrideModel,
                                reference: {
                                  id:
                                    typeof aiOverrideModel === "string"
                                      ? aiOverrideModel
                                      : aiOverrideModel.modelId || modelOverride.key,
                                },
                              }),
                            }
                          : undefined;
                      const modelPatch: Partial<CoreSubagentDefinition> =
                        modelOverride === undefined
                          ? {}
                          : overrideLayer !== undefined
                            ? {
                                id: `${target.id ?? AGENT_TOOL_NAME}:${modelOverride.key}`,
                                preLayers: [overrideLayer, ...(target.preLayers ?? [])],
                                model: aiOverrideModel,
                              }
                            : {
                                id: `${target.id ?? AGENT_TOOL_NAME}:${modelOverride.key}`,
                                model: modelOverride.key,
                              };
                      const baseSubDef: CoreSubagentDefinition = {
                        ...target,
                        ...modelPatch,
                        description:
                          def.description ??
                          `Delegate a subtask to a fresh ${name} session with its own context.`,
                      };
                      return nodeStepLifecycle !== undefined
                        ? (bindCoreAgentStepLifecycle(
                            baseSubDef,
                            nodeStepLifecycle,
                          ) as CoreSubagentDefinition)
                        : baseSubDef;
                    }
                    return targetName;
                  },
                  workflowAgents,
                );
                staticTools[toolName] = workflowLowered ?? (entry as ToolDefinition<any, any>);
              }
            }
          }
        }
      }

      const staticToolNames = new Set([
        ...Object.keys(staticTools),
        ...compiledWorkflowEntries.map(([toolName]) => toolName),
      ]);
      const extraStaticToolEntries = [...webSearchEntries, ...compiledWorkflowEntries];
      const webSearchLayer: HarnessLayer | undefined =
        extraStaticToolEntries.length === 0
          ? undefined
          : {
              id: `inline:${name}:web-search`,
              label: `${name}#web-search`,
              resolveTools: async (_run, below) => {
                const lower = await below();
                const entries = new Map(lower.entries);
                for (const [toolName, definition] of extraStaticToolEntries) {
                  entries.set(toolName, { definition, source: "tool" });
                }
                return { ...lower, entries };
              },
            };

      const agentId = def.id ?? `inline:${name}:${runtimeInstanceId}`;
      const resolvedMemory = normalizeInlineMemory(def.memory, name, hasStableIdentity);
      const sandboxProvider = sandboxInfo?.environment?.provider;
      const skillsInfo = normalizeInlineSkills(def.skills, name, sandboxProvider);
      resolvedStaticSkills = skillsInfo.static;
      const {
        dynamic: dynamicInstructions,
        staticSystem,
        staticUser,
      } = normalizeInlineInstructions(def.instructions, name);
      const modelLayers = buildInlineModelLayers(def, name, loadInlineModelMetadata);
      const parentModelLayer = parentModelLayerFor({ modelMetadata: loadInlineModelMetadata });

      const staticConnections: ResolvedConnectionDefinition[] = [];
      const dynamicConnections: HarnessLayer[] = [];
      for (const [connectionName, entry] of Object.entries(def.connections ?? {})) {
        const resolved = resolveConnectionValue(
          {
            ...inlineMeta(name, "connection", connectionName, `connections/${connectionName}.ts`),
            connectionName,
          },
          entry,
          { kind: "application" },
        );
        if (resolved.kind === "dynamic")
          dynamicConnections.push(connectionLayer(resolved.definition));
        else staticConnections.push(resolved.definition);
      }
      const hasConnections = staticConnections.length > 0 || dynamicConnections.length > 0;

      const resolvedChannels = resolveChannelsFromConfig(def.channels, name);
      const scheduleCollections = resolveInlineScheduleCollections(def.schedules, name);
      const scheduleLayers = scheduleToolsLayers(
        scheduleCollections.filter((c) => c.offersTools === true),
        {
          staticToolNames,
        },
      );

      const localSubagents: Record<string, AgentDefinition> = {};
      const dynamicSubagents: HarnessLayer[] = [];
      const inlineRemoteNodes = new Map<
        string,
        import("#subagents/registry.js").RuntimeRegisteredSubagent
      >();
      const dynamicSubagentInfo = new Map<
        string,
        { readonly nodeId: string; readonly siblings: Readonly<Record<string, unknown>> }
      >();
      for (const [subName, subEntry] of Object.entries(
        def.tool === false ? {} : (def.subagents ?? {}),
      )) {
        const childNodeId = configSubagentNodeId(resolvedNodeId, subName);
        if (isDynamicSentinel(subEntry)) {
          const siblings: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(subEntry)) {
            if (value !== undefined) siblings[key] = value;
          }
          dynamicSubagentInfo.set(subName, { nodeId: childNodeId, siblings });
          inlineRemoteNodes.set(childNodeId, {
            definition: {
              description: `Dynamic agent ${subName}.`,
              exportName: "default",
              kind: "remote",
              logicalPath: `${childNodeId}.ts`,
              name: subName,
              nodeId: childNodeId,
              path: "/api/eve",
              sourceId: `inline:${name}:subagent:${subName}`,
              sourceKind: "module",
              url: "",
            },
          });
          dynamicSubagents.push(
            subagentLayerFor(
              {
                evaluate: dynamicEvaluate(subEntry),
                kind: "subagent",
                logicalPath: `${childNodeId}.ts`,
                name: subName,
                nodeId: childNodeId,
                sourceId: `inline:${name}:subagent:${subName}`,
                sourceKind: "module",
              },
              {
                modelMetadata: loadInlineModelMetadata,
                nodeId: resolvedNodeId,
                staticToolNames,
              },
            ),
          );
        } else if (isRemoteAgentDefinition(subEntry)) {
          if (def.tool !== false && subEntry.tool !== false) {
            const source = `subagent:${childNodeId}`;
            const remoteNode: import("#compiler/types.js").ResolvedRuntimeRemoteAgentNode = {
              ...(subEntry.auth !== undefined && { auth: subEntry.auth }),
              description: subEntry.description ?? `Remote agent ${subName}.`,
              exportName: "default",
              ...(subEntry.forwardPrincipal !== undefined && {
                forwardPrincipal: subEntry.forwardPrincipal,
              }),
              ...(subEntry.headers !== undefined && { headers: subEntry.headers }),
              kind: "remote",
              logicalPath: `${childNodeId}.ts`,
              name: subName,
              nodeId: childNodeId,
              path: subEntry.path ?? "/api/eve",
              ...(typeof subEntry.url === "function" && { resolveUrl: subEntry.url }),
              sourceId: `inline:${name}:subagent:${subName}`,
              sourceKind: "module",
              ...(subEntry.tool !== undefined && { tool: subEntry.tool }),
              url: typeof subEntry.url === "string" ? subEntry.url : "",
            };
            inlineRemoteNodes.set(childNodeId, { definition: remoteNode });
            if (compiledTaskSubagents) {
              staticTools[subName] = createRemoteSubagentResumableTool({
                deferred: subEntry.tool === "deferred",
                description: remoteNode.description,
                name: subName,
                nodeId: childNodeId,
                subagentRegistry: { subagentsByNodeId: inlineRemoteNodes },
              });
            } else {
              const prepared = createPreparedRuntimeSubagentTool(remoteNode);
              const definition = createPreparedWorkflowToolHarnessDefinition(prepared);
              const staticEntries = new Map<string, ToolEntry>([
                [definition.name, { definition, source }],
              ]);
              dynamicSubagents.push({
                id: source,
                label: `${childNodeId}.ts`,
                resolveTools: async (_run, below) => {
                  const lower = await below();
                  const entries = new Map(lower.entries);
                  if (!entries.has(definition.name)) {
                    entries.set(definition.name, { definition, source });
                  }
                  return { ...lower, catalog: undefined, entries };
                },
                staticTools: staticEntries,
              });
            }
          }
        } else if (durableWorkflow) {
          if (def.tool !== false && subEntry.tool !== false) {
            const source = `subagent:${childNodeId}`;
            const subNode: import("#compiler/types.js").ResolvedRuntimeDelegationNode = {
              description: subEntry.description ?? `Subagent ${subName}.`,
              exportName: "default",
              kind: "subagent",
              logicalPath: `${childNodeId}.ts`,
              name: subName,
              nodeId: childNodeId,
              sourceId: `inline:${name}:subagent:${subName}`,
              sourceKind: "module",
              ...(subEntry.tool !== undefined && { tool: subEntry.tool }),
            };
            const prepared = createPreparedRuntimeSubagentTool(subNode);
            const definition = createPreparedWorkflowToolHarnessDefinition(prepared);
            const staticEntries = new Map<string, ToolEntry>([
              [definition.name, { definition, source }],
            ]);
            dynamicSubagents.push({
              id: source,
              label: `${childNodeId}.ts`,
              resolveTools: async (_run, below) => {
                const lower = await below();
                const entries = new Map(lower.entries);
                if (!entries.has(definition.name)) {
                  entries.set(definition.name, { definition, source });
                }
                return { ...lower, catalog: undefined, entries };
              },
              staticTools: staticEntries,
            });
          }
        } else {
          localSubagents[subName] = subEntry;
        }
      }
      if (compiledTaskSubagents && dynamicSubagentInfo.size > 0) {
        dynamicSubagents.push({
          id: `inline:${name}:dynamic-subagents`,
          label: "compiled dynamic subagents",
          resolveTools: async (run, below) => {
            const lower = await below();
            const entries = new Map(lower.entries);
            const selections = readDynamicSubagentSelections(run.container);
            let changed = false;
            for (const [subName, info] of dynamicSubagentInfo) {
              const entry = entries.get(subName);
              if (!entry) continue;
              const selection = selections[info.nodeId];
              const isRemote = selection?.kind === "remote";
              const tool = isRemote
                ? createRemoteSubagentResumableTool({
                    deferred: entry.definition.deferred,
                    description: entry.definition.description,
                    dynamic: true,
                    name: subName,
                    nodeId: info.nodeId,
                    subagentRegistry: { subagentsByNodeId: inlineRemoteNodes },
                  })
                : selection?.kind === "subagent"
                  ? (() => {
                      const cfg = selection.agentConfig;
                      const dynamicAgentDef = {
                        ...info.siblings,
                        description: cfg.description,
                        model: cfg.model?.id ?? def.model,
                        ...(cfg.model?.contextWindowTokens !== undefined && {
                          modelContextWindowTokens: cfg.model.contextWindowTokens,
                        }),
                        ...(cfg.reasoning !== undefined && { reasoning: cfg.reasoning }),
                      } as AgentDefinition;
                      const dynamicChildDef = toServerCoreAgentInput(
                        dynamicAgentDef,
                        subName,
                        lifecycle,
                        info.nodeId,
                        { compiledTaskSubagents: true, resolveModel: resolveModelOverride },
                      ) as CoreSubagentDefinition;
                      return createCompiledSubagentResumableTool({
                        deferred: entry.definition.deferred,
                        delegation: { targets: { [subName]: dynamicChildDef } },
                        description: entry.definition.description,
                        dynamicAgentConfig:
                          selection?.kind === "subagent" ? selection.agentConfig : undefined,
                        target: subName,
                      });
                    })()
                  : undefined;
              if (!tool) continue;
              const { behavior: _b, workflowId: _w, ...rest } = entry.definition;
              entries.set(subName, {
                ...entry,
                definition: {
                  ...rest,
                  ...liveRegistrationFields(registrationOf(tool)),
                },
              });
              changed = true;
            }
            return changed ? { ...lower, entries } : lower;
          },
        });
      }

      const hookLayers = hookListOf(def.hooks).map(([slug, hook]) => {
        assertHookForm(hook, `defineAgent().hooks[${slug}]`);
        const resolved: ResolvedHookDefinition = {
          ...inlineMeta(name, "hook", slug, `hooks/${slug}.ts`),
          events: hook.events as ResolvedHookDefinition["events"],
          slug,
        };
        return hookLayer(resolved, { name: agentId, nodeId: resolvedNodeId });
      });

      const subscriptionConfig = {
        ...(effectiveApproval !== undefined && { agentApproval: effectiveApproval }),
        ...(resolvedChannels.length > 0 && { channels: resolvedChannels }),
      };
      const readSubscriptions = (
        overrides?: Parameters<typeof readSubscriptionAccessFromContext>[2],
      ) => readSubscriptionAccessFromContext(subscriptionConfig, activeAlsContext(), overrides);

      const stepLifecycle =
        lifecycle &&
        (hasConnections ||
          sandboxInfo ||
          resolvedChannels.length > 0 ||
          scheduleCollections.length > 0)
          ? lifecycle.bindNode(
              definedFields({
                agentId,
                agentName: def.name ?? name,
                channels: resolvedChannels.length > 0 ? resolvedChannels : undefined,
                connections: hasConnections ? () => staticConnections : undefined,
                nodeId: resolvedNodeId,
                sandbox: sandboxInfo
                  ? async () => {
                      let manifest: Awaited<ReturnType<typeof sandboxInfo.prepare>> | null = null;
                      return {
                        registry: sandboxInfo.registry,
                        template: {
                          appRoot: isolatedSandboxAppRoot ?? process.cwd(),
                          prepareSandboxes: async () => {
                            manifest = await sandboxInfo.prepare();
                          },
                          preparedArtifacts: () => manifest,
                        },
                      };
                    }
                  : undefined,
                scheduleCollections:
                  scheduleCollections.length > 0 ? scheduleCollections : undefined,
              }),
            )
          : undefined;

      const wrappedStepLifecycle: StepLifecyclePort | undefined =
        sessionAgent !== undefined || createChannelRuntime !== undefined
          ? {
              ...(stepLifecycle ?? lifecycle?.port),
              openStep: async (stepArgs) => {
                if (sessionAgent !== undefined) {
                  stepArgs.ctx.setVirtualContext(SessionAgentKey, sessionAgent());
                }
                if (
                  createChannelRuntime !== undefined &&
                  sessionAgent !== undefined &&
                  stepArgs.ctx.get(ToolChannelKey) === undefined
                ) {
                  stepArgs.ctx.setVirtualContext(ToolChannelKey, {
                    channel: channelOf(stepArgs.ctx),
                    to: createToolChannelTo({
                      createRuntime: createChannelRuntime,
                      delegated:
                        !isRootNode ||
                        stepArgs.ctx.get(ParentSessionKey) !== undefined ||
                        stepArgs.ctx.get(SessionCallbackKey) !== undefined ||
                        channelOf(stepArgs.ctx)?.kind === "subagent",
                      loadAgent: sessionAgent,
                    }),
                  });
                }
                const baseLifecycle = stepLifecycle ?? lifecycle?.port;
                return baseLifecycle?.openStep !== undefined
                  ? await baseLifecycle.openStep(stepArgs)
                  : { session: stepArgs.session };
              },
            }
          : stepLifecycle;

      nodeStepLifecycle = wrappedStepLifecycle;
      const staticToolsLayer: HarnessLayer | undefined =
        compiledTaskSubagents && Object.keys(staticTools).length > 0
          ? {
              ...staticToolsLayerFor(
                new Map(
                  Object.entries(staticTools).map(([toolName, toolDef]) => [
                    toolName,
                    coreToolDefinition(toolName, toolDef),
                  ]),
                ),
              ),
              id: "eve.compiled-tools",
            }
          : undefined;

      return definedFields({
        agentId,
        capabilityHarnesses: [createSubscriptionsHarness({ access: readSubscriptions })],
        channels: resolvedChannels.length > 0 ? resolvedChannels : undefined,
        connectionsLayer: hasConnections ? connectionsLayer : undefined,
        disabledTools: disabledToolNames.length > 0 ? disabledToolNames : undefined,
        dynamicConnections,
        dynamicInstructions,
        dynamicSkills: skillsInfo.dynamic,
        dynamicSubagents,
        dynamicTools,
        hasConnections,
        ...(hasSelfAgentTool && { hasSelfAgentTool: true }),
        hooks: hookLayers,
        memory: [
          ...resolvedMemory.map((e) => memoryLayer(e, { nodeId: resolvedNodeId })),
          ...resolvedMemory
            .filter((e) => e.offersTools === true)
            .map((e) => memoryToolsLayer(e, { nodeId: resolvedNodeId })),
        ],
        modelLayers,
        parentModelLayer,
        postLayers: webSearchLayer !== undefined ? [webSearchLayer] : undefined,
        resolveModel:
          resolveModelOverride ??
          (async (ref) =>
            ref.liveModelId !== undefined || ref.credentialed === true
              ? await resolveRuntimeModelReference(ref)
              : ref.id),
        sandboxProvider,
        schedules: scheduleLayers,
        searchSources: [createSubscriptionsSearchSource({ access: readSubscriptions })],
        staticInstructionsSystem: staticSystem,
        staticInstructionsUser: staticUser,
        staticSkills: skillsInfo.static,
        staticTools,
        ...(staticToolsLayer !== undefined && { staticToolsLayer }),
        stepLifecycle: wrappedStepLifecycle,
        subagents: Object.keys(localSubagents).length > 0 ? localSubagents : undefined,
        syncStaticSkillsToSandbox: skillsInfo.syncStaticToSandbox,
        workspaceSpec: def.workspaceSpec,
      });
    },
  };
}

export function configSubagentNodeId(parentNodeId: string | undefined, subName: string): string {
  const normalizedParent =
    parentNodeId === undefined ||
    parentNodeId === ROOT_RUNTIME_AGENT_NODE_ID ||
    parentNodeId.startsWith("inline:")
      ? undefined
      : parentNodeId;
  return normalizedParent !== undefined
    ? `${normalizedParent}/subagents/${subName}`
    : `subagents/${subName}`;
}

export function subagentNodeIdSegments(nodeId: string | undefined): readonly string[] {
  if (nodeId === undefined || nodeId === ROOT_RUNTIME_AGENT_NODE_ID || nodeId === "root") {
    return [];
  }
  const rawParts = nodeId.includes("::")
    ? nodeId.split("::")
    : nodeId.split("/subagents/").flatMap((part, index) => (index === 0 ? [part] : [part]));
  const segments: string[] = [];
  for (const rawPart of rawParts) {
    let rest = rawPart;
    const extNamespaces: string[] = [];
    while (rest.startsWith("ext:")) {
      const match = /^ext:([^:]+):(.*)$/.exec(rest);
      if (match === null) break;
      extNamespaces.push(match[1]!);
      rest = match[2]!;
    }
    rest = rest.replace(/^subagents\//, "").replace(/^subagent:/, "");
    const nested = rest.split("/subagents/").filter((s) => s.length > 0);
    for (let i = 0; i < nested.length; i += 1) {
      const seg = nested[i]!;
      if (i === 0 && extNamespaces.length > 0) {
        const prefix = `${extNamespaces.join("__")}__`;
        segments.push(seg.startsWith(prefix) ? seg : `${prefix}${seg}`);
      } else {
        segments.push(seg);
      }
    }
  }
  return segments;
}

export function canonicalSubagentNodeId(nodeId: string | undefined): string {
  const segments = subagentNodeIdSegments(nodeId);
  if (segments.length === 0) return ROOT_RUNTIME_AGENT_NODE_ID;
  return segments.map((s) => `subagents/${s}`).join("/");
}

export const toServerCoreAgentInput = (
  agent: DefinedAgent<any> | AgentDefinition,
  name = "agent",
  lifecycle?: RuntimeStepLifecycle,
  nodeId?: string,
  options?: {
    readonly compiledTaskSubagents?: boolean;
    readonly createChannelRuntime?: () => Runtime;
    readonly resolveModel?: CoreAgentInput["resolveModel"];
    readonly sessionAgent?: () => SessionAgent;
  },
): CoreAgentInput => {
  if (!isDefinedAgent(agent) && typeof (agent as { model?: unknown })?.model === "undefined") {
    throw new Error(
      `Expected an agent created with defineAgent({...}) or loadAgent(dir) for "${name}".`,
    );
  }
  const def = agent as AgentDefinition;
  const selfTargets = new Map<string, CoreAgentInput>();
  const baseHooks = createServerLoweringHooks(lifecycle, options?.resolveModel, {
    compiledTaskSubagents: options?.compiledTaskSubagents === true,
    ...(options?.createChannelRuntime !== undefined && {
      createChannelRuntime: options.createChannelRuntime,
    }),
    selfTargets,
    ...(options?.sessionAgent !== undefined && { sessionAgent: options.sessionAgent }),
  });
  const hooks: LowerAgentNodeHooks =
    options?.compiledTaskSubagents === true
      ? {
          ...baseHooks,
          onLowered: (bound) => {
            if (bound.nodeId !== undefined) selfTargets.set(bound.nodeId, bound);
            markCompiledTaskSubagentAgent(bound);
          },
          wrapSubagents: (subagents) =>
            stackOf([
              {
                harness: compiledSubagentTaskToolsHarness(subagents),
                label: "subagent:compiled",
              },
            ]).layers,
        }
      : baseHooks;
  return lowerAgentConfigNode(
    def,
    def.name ?? name,
    hooks,
    nodeId !== undefined
      ? {
          hasStableIdentity: def.name !== undefined || name !== "agent",
          nodeId,
          runtimeInstanceId: crypto.randomUUID(),
        }
      : undefined,
  );
};
