import "#hosts/register-eve-host.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Approval } from "#approval/definition.js";
import { resolveAgentApproval } from "#approval/resolve-approval.js";
import {
  getChannelBuildMetadata,
  isCompiledChannel,
  setChannelInstrumentationKind,
  type CompiledChannel,
} from "#channel/compiled-channel.js";
import { HTTP_ADAPTER_KIND } from "#channel/http.js";
import { createRuntimeAdapterRegistry } from "#channel/registry.js";
import { isHttpRouteDefinition, isWebSocketRouteDefinition } from "#channel/routes.js";
import { extractSandboxProviderName } from "#compiler/assemble-agent-config.js";
import { createCompiledChannelRoutePlan } from "#compiler/channel-route-plan.js";
import { createDefaultRootChannels } from "#compiler/default-channels.js";
import {
  lookupCatalogModelByProviderModelId,
  lookupCatalogModelBySlug,
} from "#internal/model-catalog.js";
import {
  createCompiledRuntimeModelCatalogLoader,
  type ModelMetadata,
} from "#compiler/model-catalog.js";
import {
  dynamicModelSlotLayer,
  memoryLayer,
  memoryToolsLayer,
  parentModelLayerFor,
  resolveEveDynamicModel,
  settingsOf,
} from "#compiler/stack/compiled-stack.js";
import { renderInstructionsBlock } from "#compiler/stack/compose-prompt.js";
import { resolveConnectionValue } from "#compiler/stack/connection-definition.js";
import { connectionLayer, connectionsLayer } from "#compiler/stack/connections.js";
import { hookLayer } from "#compiler/stack/hooks.js";
import {
  staticToolsLayerFor,
  toolLayerFor,
  type DynamicToolNodeInfo,
} from "#compiler/stack/tools.js";
import type {
  MemoryDefinition,
  ResolvedChannelDefinition,
  ResolvedConnectionDefinition,
  ResolvedDynamicDefinition,
  ResolvedHookDefinition,
  ResolvedMemoryDefinition,
  ResolvedRuntimeDelegationNode,
  ResolvedToolDefinition,
} from "#compiler/types.js";
import { activeAlsContext } from "#context/container.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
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
import {
  coreToolDefinition,
  webSearchHarnessToolDefinition,
} from "#definitions/harness/context.js";
import type { HarnessLayer, ModelChoice, ToolEntry } from "#definitions/harness/stack.js";
import { createSessionAgent } from "#definitions/session-agent.js";
import { dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import { createCoreAgent, type CoreAgentInput } from "#embed/core-agent.js";
import { agentConfigRoster, createDirectChildRuntime } from "#execution/agent-sessions/roster.js";
import { codeModeTool, programFields } from "#execution/code-mode/harness.js";
import {
  dynamicInstructionsLayer,
  type StaticInstructionEntry,
} from "#execution/instructions/layer.js";
import {
  createMemoryRuntimeCompiledArtifactsSource,
  EMPTY_MODEL_METADATA,
  readBundledCompiledArtifacts,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent, SessionAgentReference } from "#execution/session/session-agent.js";
import { skillLayer, type StaticSkillEntry } from "#execution/skills/layer.js";
import { readDynamicSubagentSelections, subagentLayerFor } from "#execution/subagents/layer.js";
import {
  createSubscriptionsHarness,
  createSubscriptionsSearchSource,
  readSubscriptionAccessFromContext,
} from "#execution/subscriptions/harness.js";
import {
  createPreparedWorkflowToolHarnessDefinition,
  createWorkflowToolHarnessDefinition,
} from "#execution/tools/workflow/harness-definition.js";
import type { HarnessToolDefinition } from "#harness/execute-tool.js";
import { registerCodeWorkflow } from "#hosts/local/code-workflows.js";
import { isDefinedModel } from "#models/definition.js";
import { configuredModelIdOf, matchConfiguredModel, selectionModel } from "#models/options.js";
import {
  formatLanguageModelGatewayId,
  isRuntimeLanguageModel,
  resolveRuntimeModelReference,
  resolveRuntimeModelSelection,
  toAiSdkLanguageModel,
} from "#models/resolve-model.js";
import { normalizeSkillPackage, writeSkillPackagesToSandbox } from "#sandbox/skill-package.js";
import { resolveInlineScheduleCollections, scheduleToolsLayers } from "#schedules/tools/layers.js";
import {
  isDynamicModelDefinition,
  type EveLanguageModel,
  type PublicAgentModelSelectionDefinition,
  type RuntimeModelReference,
} from "#shared/agent-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { isObject } from "#shared/guards.js";
import type { ChannelRouteDescriptor, HostBuildMetadata } from "#shared/host-metadata.js";
import { definedFields } from "#shared/objects.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import type { SandboxPreparedArtifactsManifest } from "#shared/sandbox-prepared-artifacts.js";
import type { SandboxAccess } from "#shared/sandbox-session.js";
import { scheduleCollectionToolSlot } from "#shared/schedule-collection-tools.js";
import type { NamedSkillDefinition, SkillPackageDefinition } from "#shared/skill-definition.js";
import { extractVercelConnectMetadata } from "#shared/vercel-connect-metadata.js";
import { validateWebSearchSelectionWithOptions } from "#shared/web-search-exa.js";
import { readWorkflowFunctionId } from "#shared/workflow-function-id.js";
import { workflowCallbackErrorMessage } from "#shared/workflow-tool-context.js";
import {
  assertDynamicSubagentConfigSelected,
  type DynamicSubagentAgentConfig,
} from "#subagents/dynamic-agent-config.js";
import {
  createPreparedRuntimeSubagentTool,
  createRuntimeSubagentRegistry,
  type RuntimeSubagentRegistry,
} from "#subagents/registry.js";
import { workflowIdForHandling } from "#subagents/workflow-reference.js";
import { restoreDynamicSlot } from "#definitions/restore-dynamic.js";
import { registrationOf } from "#execution/core/tool-registration.js";
import {
  attachAgentToolStaticSource,
  extractAgentToolModelsFromDynamicResult,
  readAgentToolModels,
} from "#tools/agent-models.js";
import { lowerPortableTool } from "#tools/core-default-tools.js";
import {
  isDisabledToolSentinel,
  registerStaticToolSource,
  type ToolDefinition,
} from "#tools/definition.js";
import { AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";
import { agent as defaultAgentTool } from "#tools/framework/agent-entry.js";
import { isFrameworkTool } from "#tools/provided/framework-tool.js";
import { isWebSearchToolDefinition } from "#tools/provided/web-search.js";
import {
  PORTABLE_BUILTIN_TOOL,
  toInputSchema,
  toOutputSchema,
  UNSPECIFIED_INPUT_SCHEMA,
} from "#tools/schema.js";
import {
  isWorkflowToolDefinition,
  readWorkflowToolEntryPoints,
  type WorkflowAgentMetadata,
} from "#tools/workflow-definition.js";
import {
  createWorkflowProgramExecuteInput,
  readWorkflowProgramOptions,
} from "#tools/workflow-program-input.js";
import {
  flattenAgentConfigExtensions,
  hookListOf,
  instructionEntriesOf,
  lowerAgentConfigNode,
  skillEntriesOf,
  type InlineInstructionsDefinition,
  type InlineMemoryDefinition,
  type InlineSkillsDefinition,
  type LowerAgentNodeHooks,
  type PreparedAgentNode,
  type RuntimeAgentDefinition as AgentDefinition,
} from "./blueprint.js";
import {
  DEFAULT_SANDBOX_TOOLS,
  isParentSandboxConfig,
  normalizeInlineSandbox,
  type ParentSandboxRef,
} from "./inline-sandbox.js";
import type { RuntimeStepLifecycle } from "./step-lifecycle.js";
import type { RuntimeChannelInput } from "./types.js";

export { flattenAgentConfigExtensions, hookListOf, instructionEntriesOf, skillEntriesOf };

let inlineCatalogLoader: ReturnType<typeof createCompiledRuntimeModelCatalogLoader> | undefined;

export const loadInlineModelMetadata = async (): Promise<ModelMetadata> => {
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

export function configSubagentNodeId(parentNodeId: string | undefined, subName: string): string {
  const parent =
    parentNodeId === undefined ||
    parentNodeId === ROOT_RUNTIME_AGENT_NODE_ID ||
    parentNodeId.startsWith("inline:")
      ? undefined
      : parentNodeId;
  return parent !== undefined ? `${parent}/subagents/${subName}` : `subagents/${subName}`;
}

export function subagentNodeIdSegments(nodeId: string | undefined): readonly string[] {
  if (nodeId === undefined || nodeId === ROOT_RUNTIME_AGENT_NODE_ID || nodeId === "root") return [];
  const rawParts = nodeId.includes("::") ? nodeId.split("::") : nodeId.split("/subagents/");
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
    const nested = rest
      .replace(/^subagents\//, "")
      .replace(/^subagent:/, "")
      .split("/subagents/")
      .filter(Boolean);
    nested.forEach((seg, i) => {
      if (i === 0 && extNamespaces.length > 0) {
        const prefix = `${extNamespaces.join("__")}__`;
        segments.push(seg.startsWith(prefix) ? seg : `${prefix}${seg}`);
      } else {
        segments.push(seg);
      }
    });
  }
  return segments;
}

export const canonicalSubagentNodeId = (nodeId: string | undefined): string => {
  const segments = subagentNodeIdSegments(nodeId);
  return segments.length === 0
    ? ROOT_RUNTIME_AGENT_NODE_ID
    : segments.map((s) => `subagents/${s}`).join("/");
};

const inlineMeta = (logicalPath: string) => ({
  exportName: "default" as const,
  logicalPath,
  sourceId: logicalPath,
  sourceKind: "module" as const,
});

const extensionNamespaceOf = (name: string): string | undefined => {
  const sep = name.indexOf("__");
  return sep > 0 ? name.slice(0, sep) : undefined;
};

export function resolveChannelsFromConfig(
  channels: Readonly<Record<string, RuntimeChannelInput>> | undefined,
  _agentName = "agent",
): readonly ResolvedChannelDefinition[] {
  if (channels === undefined) return [];
  const out: ResolvedChannelDefinition[] = [];
  for (const [channelName, rawInput] of Object.entries(channels)) {
    const input =
      typeof rawInput === "function" ? (rawInput as () => RuntimeChannelInput)() : rawInput;
    if (isDisabledRouteSentinel(input)) continue;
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
    const vercelConnect = extractVercelConnectMetadata(
      (compiled as { readonly vercelConnect?: unknown }).vercelConnect ??
        buildMeta?.externalCredentials,
    );
    const base = definedFields({
      ...inlineMeta(`channels/${channelName}.ts`),
      adapter,
      adapterKind: adapter?.kind ?? channelKind,
      definition: compiled,
      manifest: buildMeta?.manifest,
      name: channelName,
      receive: compiled.receive,
      turnPolicy: compiled.turnPolicy,
      vercelConnect,
    });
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
      if (readWorkflowFunctionId(route.handler) !== undefined) {
        throw new Error(
          `channels/${channelName}.ts (${route.method} ${route.path}): ${workflowCallbackErrorMessage("channel")}`,
        );
      }
      const httpRoute =
        route.method !== "WEBSOCKET" && isHttpRouteDefinition(route) ? route : undefined;
      const wsRoute =
        route.method === "WEBSOCKET" && isWebSocketRouteDefinition(route) ? route : undefined;
      out.push(
        definedFields({
          ...base,
          cors:
            (route as { readonly cors?: ResolvedChannelDefinition["cors"] }).cors ?? compiled.cors,
          fetch: async (req: Request, ctx: any) =>
            httpRoute
              ? httpRoute.handler(req, ctx)
              : Response.json({ error: "No matching route handler.", ok: false }, { status: 404 }),
          handler: httpRoute?.handler,
          method: route.method,
          urlPath: route.path,
          websocket: wsRoute?.handler,
        }),
      );
    }
  }
  return out;
}

export function toChannelRouteDescriptors(
  channels: readonly ResolvedChannelDefinition[],
  bindings?: Readonly<Record<string, { readonly logicalPath: string }>>,
  channelSlotSourceIds?: Readonly<Record<string, string>>,
): ChannelRouteDescriptor[] {
  return channels.map((ch) => {
    const sid = channelSlotSourceIds?.[ch.name] ?? ch.sourceId;
    return definedFields<ChannelRouteDescriptor>({
      adapterKind: ch.adapter?.kind,
      cors: ch.cors,
      exportName: ch.exportName ?? "default",
      kind: "channel",
      logicalPath: bindings?.[sid]?.logicalPath ?? ch.logicalPath,
      manifest: ch.manifest,
      method: ch.method,
      name: ch.name,
      sourceId: sid,
      sourceKind: "module",
      urlPath: ch.urlPath,
      vercelConnect: ch.vercelConnect,
    });
  });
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
      ...inlineMeta(`memory/${slot}.ts`),
      offersTools: true as const,
      slot,
    };
  });
}

function normalizeInlineSkills(
  skills: InlineSkillsDefinition | undefined,
  _agentName: string,
  sandboxProvider: string | undefined,
) {
  if (!skills) return { dynamic: [] as HarnessLayer[], static: [] as StaticSkillEntry[] };
  const staticSkills: StaticSkillEntry[] = [];
  const dynamic: HarnessLayer[] = [];
  for (const [name, entry] of skillEntriesOf(skills)) {
    if (isDynamicSentinel(entry)) {
      const extensionNamespace = extensionNamespaceOf(name);
      dynamic.push(
        skillLayer(
          {
            ...inlineMeta(`skills/${name}.ts`),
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
  _agentName: string,
) {
  const staticSystem: string[] = [];
  const staticUser: StaticInstructionEntry[] = [];
  const dynamic: HarnessLayer[] = [];
  instructionEntriesOf(instructions).forEach(([entryName, entry], i) => {
    const blockName =
      entryName === undefined
        ? undefined
        : entryName === "instructions" || entryName.startsWith("instructions/")
          ? entryName
          : `instructions/${entryName}`;
    if (typeof entry === "string") {
      const trimmed = entry.trim();
      if (trimmed) {
        staticSystem.push(
          blockName !== undefined
            ? renderInstructionsBlock({ content: trimmed, name: blockName })
            : entry,
        );
      }
    } else if (isDynamicSentinel(entry)) {
      const slug = entryName ?? `instructions_${i}`;
      const rawEvaluate = dynamicEvaluate(entry);
      dynamic.push(
        dynamicInstructionsLayer({
          ...inlineMeta(`instructions/${slug}.ts`),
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
      if (!content) return;
      if (def.role === "user") {
        staticUser.push({ content, name: blockName ?? `inline_${i}`, role: "user" });
      } else {
        staticSystem.push(
          blockName !== undefined ? renderInstructionsBlock({ content, name: blockName }) : content,
        );
      }
    }
  });
  return { dynamic, staticSystem, staticUser };
}

function staticModelIdOf(target: string | EveLanguageModel): string {
  if (typeof target === "string") return target;
  return target.provider.split(".")[0] === "gateway"
    ? String(target.modelId || "custom-model")
    : formatLanguageModelGatewayId(target);
}

function resolveCompactionModelReference(
  compaction: AgentDefinition["compaction"],
): RuntimeModelReference | undefined {
  const target = compaction?.model;
  if (target === undefined) return undefined;
  const contextWindowTokens = compaction?.modelContextWindowTokens;
  if (typeof target === "string") {
    return definedFields<RuntimeModelReference>({ contextWindowTokens, id: target });
  }
  if (!isDefinedModel(target) && isRuntimeLanguageModel(target)) {
    return definedFields<RuntimeModelReference>({
      contextWindowTokens,
      id: staticModelIdOf(target),
      sourceField: "compaction.model",
    });
  }
  return undefined;
}

function collectAgentModelRosterTools(
  def: AgentDefinition,
  ownerName: string,
): readonly ResolvedToolDefinition[] {
  const rosterTools: ResolvedToolDefinition[] = [];
  for (const [toolName, toolEntry] of Object.entries(def.tools ?? {})) {
    if (
      toolEntry === undefined ||
      isDisabledToolSentinel(toolEntry) ||
      isDynamicSentinel(toolEntry)
    )
      continue;
    const agentToolModels = readAgentToolModels(toolEntry);
    if (agentToolModels === undefined) continue;
    const sourceId = `inline:${ownerName}:tool:${toolName}`;
    const logicalPath = `tools/${toolName}.ts`;
    attachAgentToolStaticSource(toolEntry, {
      exportName: "default",
      logicalPath,
      sourceId,
      sourceKind: "module",
    });
    rosterTools.push({
      agentToolModels,
      behavior: {
        availability: ["root-session"],
      },
      description:
        typeof (toolEntry as { readonly description?: unknown }).description === "string"
          ? (toolEntry as { readonly description: string }).description
          : `Delegate a task to "${toolName}".`,
      exportName: "default",
      inputSchema:
        toInputSchema((toolEntry as { readonly inputSchema?: unknown }).inputSchema as never) ??
        UNSPECIFIED_INPUT_SCHEMA,
      logicalPath,
      name: toolName,
      owner: { kind: "application" },
      sourceId,
      sourceKind: "module",
    });
  }
  return rosterTools;
}

function hydratedStaticModelLayer(input: {
  readonly base: RuntimeModelReference;
  readonly id: string;
  readonly label: string;
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly purpose: "compaction" | "turn";
  readonly target: string | EveLanguageModel;
}): HarnessLayer {
  const { base, id, label, modelMetadata, purpose, target } = input;
  const model = typeof target === "string" ? undefined : toAiSdkLanguageModel(target);
  let cached: Promise<RuntimeModelReference> | undefined;
  const hydrate = (): Promise<RuntimeModelReference> => {
    if (base.contextWindowTokens !== undefined) return Promise.resolve(base);
    if (cached !== undefined) return cached;
    const pending = Promise.resolve()
      .then(() => modelMetadata())
      .then(
        (metadata) => {
          if (metadata.models.length === 0) {
            if (cached === pending) cached = undefined;
            return base;
          }
          const entry =
            typeof target === "string"
              ? lookupCatalogModelBySlug(metadata, target)
              : target.provider.split(".")[0] === "gateway"
                ? lookupCatalogModelBySlug(metadata, target.modelId)
                : lookupCatalogModelByProviderModelId(metadata, target.provider, target.modelId);
          if (entry === null) return base;
          return definedFields<RuntimeModelReference>({
            ...base,
            contextWindowTokens: entry.contextWindowTokens,
            maxOutputTokens: base.maxOutputTokens ?? entry.maxOutputTokens,
          });
        },
        () => {
          if (cached === pending) cached = undefined;
          return base;
        },
      );
    cached = pending;
    return pending;
  };
  return {
    id,
    label,
    resolveModel: async (run, below) => {
      if ((purpose === "compaction") !== (run.where.model?.purpose === "compaction")) {
        return await below();
      }
      const reference = await hydrate();
      return model === undefined ? { reference } : { model, reference };
    },
  };
}

function buildInlineModelLayers(
  def: AgentDefinition,
  _agentName: string,
  modelMetadata: () => Promise<ModelMetadata>,
  rosterTools: readonly ResolvedToolDefinition[],
  dynamicTools: readonly ResolvedDynamicDefinition<"tool">[] = [],
): readonly HarnessLayer[] {
  const defaults = { contextWindowTokens: def.modelContextWindowTokens, reasoning: def.reasoning };
  const resolveChoice = async (
    selection: Parameters<typeof resolveRuntimeModelSelection>[0]["selection"],
    selDefaults: {
      readonly contextWindowTokens?: number;
      readonly reasoning?: AgentDefinition["reasoning"];
    },
  ) => {
    const resolved = await resolveRuntimeModelSelection({
      durability: "live",
      modelMetadata,
      selection,
    });
    const reference = definedFields<RuntimeModelReference>({
      ...resolved.reference,
      contextWindowTokens:
        resolved.reference.contextWindowTokens ?? selDefaults.contextWindowTokens,
      reasoning: resolved.reference.reasoning ?? selDefaults.reasoning,
    });
    const choice: ModelChoice =
      resolved.model === undefined
        ? { reference }
        : { model: resolved.model as ModelChoice["model"], reference };
    return choice.model !== undefined ? { choice, live: choice } : { choice };
  };
  const layers: HarnessLayer[] = [];
  const compactionModelRef = resolveCompactionModelReference(def.compaction);
  if (compactionModelRef !== undefined) {
    layers.push(
      hydratedStaticModelLayer({
        base: compactionModelRef,
        id: "eve.model.compaction",
        label: "agent.ts#compaction.model",
        modelMetadata,
        purpose: "compaction",
        target: def.compaction!.model as string | EveLanguageModel,
      }),
    );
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
      label: "agent.ts#model",
      resolveModel: async (run, below) =>
        run.where.model?.purpose === "compaction"
          ? await below()
          : (await resolveChoice(definedSelection, defaults)).choice,
    });
  } else if (
    typeof def.model === "string" ||
    (!isDynamicModelDefinition(def.model) && isRuntimeLanguageModel(def.model))
  ) {
    layers.push(
      hydratedStaticModelLayer({
        base: definedFields<RuntimeModelReference>({
          ...def.modelOptions,
          contextWindowTokens: def.modelContextWindowTokens,
          id: staticModelIdOf(def.model),
          reasoning: def.reasoning,
        }),
        id: "eve.model",
        label: "agent.ts#model",
        modelMetadata,
        purpose: "turn",
        target: def.model,
      }),
    );
  }
  if (isDynamicModelDefinition(def.model)) {
    layers.push(
      dynamicModelSlotLayer(
        { id: "model:agent", label: "agent.ts#model" },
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
            const sel =
              typeof result === "object" && result !== null && "model" in result
                ? (result as PublicAgentModelSelectionDefinition<any>)
                : undefined;
            const raw = sel ? sel.model : result;
            if (isRuntimeLanguageModel(raw) && !isDefinedModel(raw)) {
              const rawModelId = String(raw.modelId || "custom-model");
              const rawProvider =
                typeof raw.provider === "string" && raw.provider
                  ? raw.provider.split(".")[0]
                  : undefined;
              const choice: ModelChoice = {
                model: toAiSdkLanguageModel(raw),
                reference: definedFields<RuntimeModelReference>({
                  contextWindowTokens:
                    sel?.modelContextWindowTokens ?? defaults.contextWindowTokens,
                  gatewayAgentTag: sel?.modelOptions?.gatewayAgentTag,
                  id:
                    rawProvider && !rawModelId.includes("/")
                      ? `${rawProvider}/${rawModelId}`
                      : rawModelId,
                  promptCache: sel?.modelOptions?.promptCache,
                  providerOptions: sel?.modelOptions?.providerOptions,
                  reasoning: sel?.reasoning ?? defaults.reasoning,
                }),
              };
              return { choice, live: choice };
            }
            throw error;
          }
        },
      ),
      parentModelLayerFor({ dynamicTools, modelMetadata, tools: rosterTools }),
    );
  }
  return layers;
}

function lowerServerWorkflowTool(
  toolName: string,
  entry: unknown,
  agentName: string,
): HarnessToolDefinition | undefined {
  if (!isObject(entry) || !isWorkflowToolDefinition(entry)) return undefined;
  const workflowProgram = readWorkflowProgramOptions(entry);
  if (workflowProgram?.tools === true) {
    const approval = Reflect.get(entry, "approval") as ToolDefinition["approval"] | undefined;
    const availableInSubagents = Reflect.get(entry, "availableInSubagents") as boolean | undefined;
    const deferred = Reflect.get(entry, "deferred") === true ? (true as const) : undefined;
    const label = Reflect.get(entry, "label") as HarnessToolDefinition["label"] | undefined;
    const toModelOutput = Reflect.get(entry, "toModelOutput") as
      | ToolDefinition["toModelOutput"]
      | undefined;
    const base = coreToolDefinition(
      toolName,
      codeModeTool({
        ...(workflowProgram.exclude !== undefined && { exclude: workflowProgram.exclude }),
        maxSubagents: workflowProgram.maxSubagents,
      }),
    );
    return definedFields({
      ...base,
      approval: approval ?? base.approval,
      availableInSubagents: availableInSubagents ?? base.availableInSubagents,
      deferred: deferred ?? base.deferred,
      label: label ?? base.label,
      toModelOutput: toModelOutput ?? base.toModelOutput,
      ...(availableInSubagents === false && { rootOnly: true as const }),
    });
  }
  const ep = readWorkflowToolEntryPoints(entry)[0];
  const fn = ep ? Reflect.get(entry, ep) : undefined;
  if (!ep || typeof fn !== "function") return undefined;
  let workflowId = readWorkflowFunctionId(fn);
  if (workflowId === undefined) {
    workflowId = `code-workflow:inline:${agentName}:${toolName}:${ep}:${crypto.randomUUID()}`;
    registerCodeWorkflow(workflowId, fn as (...args: readonly unknown[]) => Promise<unknown>);
  }
  const availableInSubagents = Reflect.get(entry, "availableInSubagents") as boolean | undefined;
  const endsTurn = Reflect.get(entry, "endsTurn") as HarnessToolDefinition["endsTurn"];
  if (endsTurn !== undefined && ep !== "execute") {
    throw new Error(`Tool "${toolName}": "endsTurn" applies only to execute().`);
  }
  const description = Reflect.get(entry, "description");
  return createWorkflowToolHarnessDefinition({
    definition: definedFields({
      approval: Reflect.get(entry, "approval") as ToolDefinition["approval"] | undefined,
      availableInSubagents,
      behavior: {
        availability: availableInSubagents === false ? (["root-session"] as const) : ([] as const),
        handling: {
          kind: "dispatch" as const,
          target: { entryPoint: ep, kind: "workflow-tool-call" as const, workflowId },
        },
      },
      deferred: Reflect.get(entry, "deferred") === true ? (true as const) : undefined,
      description: typeof description === "string" ? description : `Workflow tool ${toolName}.`,
      endsTurn: Reflect.get(entry, "endsTurn") as HarnessToolDefinition["endsTurn"],
      frameworkTool: isFrameworkTool(entry),
      inputSchema:
        toInputSchema(Reflect.get(entry, "inputSchema") as ToolDefinition["inputSchema"]) ??
        UNSPECIFIED_INPUT_SCHEMA,
      label: Reflect.get(entry, "label") as HarnessToolDefinition["label"] | undefined,
      name: toolName,
      outputSchema: toOutputSchema(
        Reflect.get(entry, "outputSchema") as ToolDefinition["outputSchema"] | undefined,
      ),
      rootOnly: availableInSubagents === false ? (true as const) : undefined,
      toModelOutput: Reflect.get(entry, "toModelOutput") as
        | ToolDefinition["toModelOutput"]
        | undefined,
      ...programFields(workflowProgram),
    }),
    ...(workflowProgram !== undefined && {
      executeInput: (input) => createWorkflowProgramExecuteInput(workflowProgram, input),
    }),
    workflowId,
  });
}

function lowerSubagentNodes(
  def: AgentDefinition,
  agentName: string,
  parentNodeId: string | undefined,
) {
  const childConfigs = new Map<string, AgentDefinition>();
  const delegationNodes: ResolvedRuntimeDelegationNode[] = [];
  for (const [subName, entry] of Object.entries(def.subagents ?? {})) {
    const childNodeId = configSubagentNodeId(parentNodeId, subName);
    const baseMeta = {
      exportName: "default" as const,
      logicalPath: `${childNodeId}.ts`,
      name: subName,
      nodeId: childNodeId,
      sourceId: `inline:${agentName}:subagent:${subName}`,
      sourceKind: "module" as const,
    };
    if (isDynamicSentinel(entry)) {
      delegationNodes.push({
        ...baseMeta,
        dynamic: {
          evaluate: dynamicEvaluate(entry),
          logicalPath: baseMeta.logicalPath,
          sourceId: baseMeta.sourceId,
          sourceKind: "module",
        },
        kind: "subagent",
      });
    } else if (isRemoteAgentDefinition(entry)) {
      delegationNodes.push(
        definedFields({
          ...baseMeta,
          auth: entry.auth,
          description: entry.description ?? `Remote agent ${subName}.`,
          forwardPrincipal: entry.forwardPrincipal,
          headers: entry.headers,
          kind: "remote" as const,
          path: entry.path ?? "/api/eve",
          resolveUrl: typeof entry.url === "function" ? entry.url : undefined,
          tool: entry.tool,
          url: typeof entry.url === "string" ? entry.url : "",
        }),
      );
    } else {
      childConfigs.set(childNodeId, entry);
      delegationNodes.push(
        definedFields({
          ...baseMeta,
          description: entry.description ?? `Subagent ${subName}.`,
          kind: "subagent" as const,
          tool: entry.tool,
        }),
      );
    }
  }
  return {
    childConfigs,
    delegationNodes,
    registry: createRuntimeSubagentRegistry({ subagents: delegationNodes }),
  };
}

export function collectSubagentRegistries(
  rootConfig: AgentDefinition | undefined,
  agentName = "agent",
): readonly RuntimeSubagentRegistry[] {
  if (rootConfig === undefined) return [];
  const registries: RuntimeSubagentRegistry[] = [];
  const walk = (cfg: AgentDefinition, nodeId: string): void => {
    const flat = flattenAgentConfigExtensions(cfg);
    const lowered = lowerSubagentNodes(flat, flat.name ?? agentName, nodeId);
    registries.push(lowered.registry);
    for (const [subName, sub] of Object.entries(flat.subagents ?? {})) {
      if (isRemoteAgentDefinition(sub)) continue;
      if (isDynamicSentinel(sub)) {
        const container: object = sub;
        const raw = container as Partial<AgentDefinition>;
        if (raw.subagents !== undefined) {
          walk(raw as AgentDefinition, configSubagentNodeId(nodeId, subName));
        }
        continue;
      }
      walk(sub, configSubagentNodeId(nodeId, subName));
    }
  };
  walk(rootConfig, ROOT_RUNTIME_AGENT_NODE_ID);
  return registries;
}

function lowerNodeBase(
  def: AgentDefinition,
  agentName: string,
  resolvedNodeId: string,
  sandboxAppRoot: string,
  parentSandbox?: ParentSandboxRef,
  sandboxRevisionHash?: string,
) {
  const channels = resolveChannelsFromConfig(def.channels, agentName);
  const staticConnections: ResolvedConnectionDefinition[] = [];
  const dynamicConnections: HarnessLayer[] = [];
  for (const [connectionName, entry] of Object.entries(def.connections ?? {})) {
    const resolved = resolveConnectionValue(
      {
        ...inlineMeta(`connections/${connectionName}.ts`),
        connectionName,
      },
      entry,
      { kind: "application" },
    );
    if (resolved.kind === "dynamic") dynamicConnections.push(connectionLayer(resolved.definition));
    else staticConnections.push(resolved.definition);
  }
  let resolvedStaticSkills: readonly NamedSkillDefinition[] = [];
  const sandboxInfo =
    def.sandbox === undefined
      ? undefined
      : normalizeInlineSandbox(
          def.sandbox,
          agentName,
          resolvedNodeId,
          sandboxAppRoot,
          () => resolvedStaticSkills,
          parentSandbox,
          def.workspaceSpec?.sourcePaths,
          sandboxRevisionHash,
        );
  const skillsInfo = normalizeInlineSkills(
    def.skills,
    agentName,
    sandboxInfo?.environment?.provider,
  );
  resolvedStaticSkills = skillsInfo.static;
  const subagents = lowerSubagentNodes(def, agentName, resolvedNodeId);
  return {
    channels,
    dynamicConnections,
    hasConnections: staticConnections.length > 0 || dynamicConnections.length > 0,
    sandboxInfo,
    skillsInfo,
    staticConnections,
    subagents,
  };
}

function createServerLoweringHooks(
  lifecycle: RuntimeStepLifecycle | undefined,
  options: {
    readonly appRoot?: string;
    readonly modelMetadata?: () => Promise<ModelMetadata>;
    readonly resolveModel?: CoreAgentInput["resolveModel"];
    readonly sandboxAppRoot?: string;
    readonly workflowRuns?: boolean;
  } = {},
): LowerAgentNodeHooks {
  const workflowRuns = options.workflowRuns === true;
  const durableWorkflow = lifecycle === undefined;
  const modelMetadata = options.modelMetadata ?? loadInlineModelMetadata;
  const sandboxByNode = new Map<string, ParentSandboxRef>();

  const findParentSandbox = (nodeId: string): ParentSandboxRef | undefined => {
    let cursor = nodeId;
    while (true) {
      const idx = cursor.lastIndexOf("/subagent:");
      if (idx === -1) return undefined;
      cursor = cursor.slice(0, idx);
      const found = sandboxByNode.get(cursor);
      if (found !== undefined) return found;
    }
  };

  return {
    prepareNode({
      def: rawDef,
      effectiveApproval,
      hasStableIdentity,
      name,
      nodeId: resolvedNodeId,
      runtimeInstanceId,
    }): PreparedAgentNode {
      const def = flattenAgentConfigExtensions(rawDef);
      const isolatedSandboxAppRoot =
        options.sandboxAppRoot ??
        join(
          tmpdir(),
          `eve-inline-sandbox-${name.replace(/[^a-zA-Z0-9._-]+/g, "_")}-${runtimeInstanceId}`,
        );
      const base = lowerNodeBase(
        def,
        name,
        resolvedNodeId,
        isolatedSandboxAppRoot,
        findParentSandbox(resolvedNodeId),
      );
      if (base.sandboxInfo !== undefined) {
        sandboxByNode.set(resolvedNodeId, {
          nodeId: resolvedNodeId,
          prepare: base.sandboxInfo.prepare,
          registry: base.sandboxInfo.registry,
        });
      }

      const isRootNode =
        resolvedNodeId === ROOT_RUNTIME_AGENT_NODE_ID ||
        (resolvedNodeId.startsWith("inline:") && !resolvedNodeId.includes("/subagent:"));
      const rawTools: Record<string, unknown> = {
        ...(base.sandboxInfo && def.defaultTools !== false ? DEFAULT_SANDBOX_TOOLS : {}),
        ...(workflowRuns &&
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
      const staticHarnessTools = new Map<string, HarnessToolDefinition>();
      const pendingDynamicTools: ResolvedDynamicDefinition<"tool">[] = [];
      const extraStaticToolEntries: [string, ToolEntry["definition"]][] = [];

      for (const [toolName, entry] of Object.entries(rawTools)) {
        if (entry === undefined) continue;
        if (isDisabledToolSentinel(entry)) {
          disabledToolNames.push(toolName);
          continue;
        }
        if (isDynamicSentinel(entry)) {
          const extensionNamespace = extensionNamespaceOf(toolName);
          pendingDynamicTools.push({
            ...inlineMeta(`tools/${toolName}.ts`),
            evaluate: dynamicEvaluate(entry) as ResolvedDynamicDefinition<"tool">["evaluate"],
            ...(extensionNamespace !== undefined && { extensionNamespace }),
            kind: "tool",
            slug: toolName,
          });
          continue;
        }
        if (isWebSearchToolDefinition(entry)) {
          const selection = validateWebSearchSelectionWithOptions(
            entry,
            `Inline agent "${name}" tool "${toolName}":`,
          );
          const webSearchTool = webSearchHarnessToolDefinition(toolName, selection);
          if (workflowRuns) staticHarnessTools.set(toolName, webSearchTool);
          else extraStaticToolEntries.push([toolName, webSearchTool]);
          continue;
        }
        const entryReg = isObject(entry) ? registrationOf(entry) : undefined;
        const isSelfAgentBuiltin =
          entryReg?.kind === "durable" && entryReg.builtinId === "eve:agent";
        if (isSelfAgentBuiltin) {
          if (def.tool === false || !isRootNode) continue;
          const resolvedTool = entry as ToolDefinition<any, any>;
          registerStaticToolSource(toolName, entry);
          const deferredTool =
            def.tool === "deferred" && resolvedTool.deferred === undefined
              ? { ...coreToolDefinition(toolName, resolvedTool), deferred: true as const }
              : undefined;
          if (deferredTool !== undefined) {
            if (workflowRuns) staticHarnessTools.set(toolName, deferredTool);
            else extraStaticToolEntries.push([toolName, deferredTool]);
            continue;
          }
          staticTools[toolName] = resolvedTool;
          if (workflowRuns) {
            staticHarnessTools.set(toolName, coreToolDefinition(toolName, resolvedTool));
          }
          continue;
        }
        const isPortableBuiltin =
          isObject(entry) && Reflect.get(entry, PORTABLE_BUILTIN_TOOL) !== undefined;
        if (!isPortableBuiltin && (workflowRuns || durableWorkflow)) {
          if (
            isObject(entry) &&
            !isWorkflowToolDefinition(entry) &&
            readWorkflowFunctionId(Reflect.get(entry, "execute")) !== undefined
          ) {
            throw new Error(
              `Tool "${toolName}": Workflow executors require defineWorkflowTool() from "eve/tools".`,
            );
          }
          const workflowLowered = lowerServerWorkflowTool(toolName, entry, name);
          if (workflowLowered !== undefined) {
            registerStaticToolSource(toolName, entry);
            if (workflowRuns) staticHarnessTools.set(toolName, workflowLowered);
            else extraStaticToolEntries.push([toolName, workflowLowered]);
            continue;
          }
        }
        const resolvedTool =
          lowerPortableTool(toolName, entry, true) ?? (entry as ToolDefinition<any, any>);
        registerStaticToolSource(toolName, entry);
        staticTools[toolName] = resolvedTool;
        if (workflowRuns)
          staticHarnessTools.set(toolName, coreToolDefinition(toolName, resolvedTool));
      }

      const staticToolNames = new Set([
        ...Object.keys(staticTools),
        ...staticHarnessTools.keys(),
        ...extraStaticToolEntries.map(([t]) => t),
      ]);
      const reservedWorkflowNames = new Set([
        ...[...staticHarnessTools.values(), ...extraStaticToolEntries.map(([, d]) => d)]
          .filter((d) => workflowIdForHandling(d.behavior?.handling) !== undefined)
          .map((d) => d.name),
        ...base.subagents.registry.preparedTools.map((tool) => tool.name),
        ...base.subagents.registry.dynamicResolvers.map((dynamic) => dynamic.name),
      ]);
      const dynamicToolNode: DynamicToolNodeInfo = {
        nodeId: resolvedNodeId,
        reservedWorkflowNames,
        staticToolNames,
      };
      const dynamicTools: HarnessLayer[] = pendingDynamicTools.map((resolver) =>
        toolLayerFor(resolver, dynamicToolNode),
      );
      const extraToolsLayer: HarnessLayer | undefined =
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
      const toolPolicyLayer: HarnessLayer | undefined =
        def.tool === false
          ? {
              id: "eve.self-agent-policy",
              label: "agent.tool: false",
              resolveTools: async (_run, below) => {
                const lower = await below();
                const filtered = new Map(lower.entries);
                for (const [entryName, entry] of filtered) {
                  const reg = registrationOf(entry.definition);
                  if (reg?.kind === "durable" && reg.builtinId === "eve:agent") {
                    filtered.delete(entryName);
                  }
                }
                return { ...lower, entries: filtered };
              },
            }
          : def.tool === "deferred"
            ? {
                id: "eve.self-agent-policy",
                label: "agent.tool: deferred",
                resolveTools: async (_run, below) => {
                  const lower = await below();
                  const updated = new Map(lower.entries);
                  for (const [entryName, entry] of updated) {
                    const reg = registrationOf(entry.definition);
                    if (
                      reg?.kind === "durable" &&
                      reg.builtinId === "eve:agent" &&
                      entry.definition.deferred === undefined
                    ) {
                      updated.set(entryName, {
                        ...entry,
                        definition: { ...entry.definition, deferred: true },
                      });
                    }
                  }
                  return { ...lower, entries: updated };
                },
              }
            : undefined;
      const postLayers: HarnessLayer[] = [
        ...(extraToolsLayer !== undefined ? [extraToolsLayer] : []),
        ...(toolPolicyLayer !== undefined ? [toolPolicyLayer] : []),
      ];

      const agentId = def.id ?? `inline:${name}:${runtimeInstanceId}`;
      const compactionModel = resolveCompactionModelReference(def.compaction);
      const defaultModelId = configuredModelIdOf(def.model);
      const resolvedMemory = normalizeInlineMemory(
        def.memory,
        name,
        hasStableIdentity || options.appRoot !== undefined,
      );
      const memoryOptions = {
        ...(options.appRoot !== undefined && { appRoot: options.appRoot }),
        ...(compactionModel !== undefined && { compactionModelId: compactionModel.id }),
        ...(defaultModelId !== undefined && { defaultModelId }),
        nodeId: resolvedNodeId,
      };
      const {
        dynamic: dynamicInstructions,
        staticSystem,
        staticUser,
      } = normalizeInlineInstructions(def.instructions, name);
      const occupiedToolSlots = new Set<string>([
        ...Object.keys(def.tools ?? {}),
        ...disabledToolNames,
      ]);
      const scheduleCollections = resolveInlineScheduleCollections(def.schedules, name);

      const localSubagents: Record<string, AgentDefinition> = {};
      const dynamicSubagents: HarnessLayer[] = [];
      if (def.tool !== false) {
        for (const node of base.subagents.delegationNodes) {
          if (node.kind === "subagent" && node.dynamic !== undefined) {
            dynamicSubagents.push(
              subagentLayerFor(
                { ...node.dynamic, kind: "subagent", name: node.name, nodeId: node.nodeId },
                { modelMetadata, nodeId: resolvedNodeId, staticToolNames },
              ),
            );
          } else if (node.kind === "remote" || workflowRuns || durableWorkflow) {
            if (node.tool === false) continue;
            const definition = createPreparedWorkflowToolHarnessDefinition(
              createPreparedRuntimeSubagentTool(node),
            );
            if (workflowRuns && node.kind === "subagent") {
              staticHarnessTools.set(definition.name, definition);
            } else {
              const source = `subagent:${node.nodeId}`;
              dynamicSubagents.push({
                id: source,
                label: `${node.nodeId}.ts`,
                resolveTools: async (_run, below) => {
                  const lower = await below();
                  const entries = new Map(lower.entries);
                  if (!entries.has(definition.name))
                    entries.set(definition.name, { definition, source });
                  return { ...lower, catalog: undefined, entries };
                },
                staticTools: new Map([[definition.name, { definition, source }]]),
              });
            }
          } else {
            const child = base.subagents.childConfigs.get(node.nodeId);
            if (child !== undefined) localSubagents[node.name] = child;
          }
        }
      }

      const hookLayers = hookListOf(def.hooks).map(([slug, hook]) => {
        assertHookForm(hook, `defineAgent().hooks[${slug}]`);
        const resolved: ResolvedHookDefinition = {
          ...inlineMeta(`hooks/${slug}.ts`),
          events: hook.events as ResolvedHookDefinition["events"],
          slug,
        };
        return hookLayer(resolved, { name: agentId, nodeId: resolvedNodeId });
      });

      const subscriptionConfig = definedFields({
        agentApproval: effectiveApproval,
        channels: base.channels.length > 0 ? base.channels : undefined,
      });
      const readSubscriptions = (
        overrides?: Parameters<typeof readSubscriptionAccessFromContext>[2],
      ) => readSubscriptionAccessFromContext(subscriptionConfig, activeAlsContext(), overrides);

      let inlineSandboxManifest: SandboxPreparedArtifactsManifest | null = null;
      const stepLifecycle =
        lifecycle &&
        (base.hasConnections ||
          base.sandboxInfo ||
          base.channels.length > 0 ||
          scheduleCollections.length > 0)
          ? lifecycle.bindNode(
              definedFields({
                agentId,
                agentName: def.name ?? name,
                channels: base.channels.length > 0 ? base.channels : undefined,
                connections: base.hasConnections ? () => base.staticConnections : undefined,
                nodeId: resolvedNodeId,
                sandbox: base.sandboxInfo
                  ? async () => ({
                      registry: base.sandboxInfo!.registry,
                      template: {
                        appRoot: isolatedSandboxAppRoot,
                        prepareSandboxes: async () => {
                          inlineSandboxManifest = await base.sandboxInfo!.prepare();
                        },
                        preparedArtifacts: () => inlineSandboxManifest,
                      },
                    })
                  : undefined,
                scheduleCollections:
                  scheduleCollections.length > 0 ? scheduleCollections : undefined,
              }),
            )
          : undefined;

      const rosterTools = collectAgentModelRosterTools(def, name);
      return definedFields({
        agentId,
        capabilityHarnesses: [createSubscriptionsHarness({ access: readSubscriptions })],
        channels: base.channels.length > 0 ? base.channels : undefined,
        compactionModel: typeof def.compaction?.model === "string" ? compactionModel : undefined,
        connectionsLayer: base.hasConnections ? connectionsLayer : undefined,
        disabledTools: disabledToolNames.length > 0 ? disabledToolNames : undefined,
        dynamicConnections: base.dynamicConnections,
        dynamicInstructions,
        dynamicSkills: base.skillsInfo.dynamic,
        dynamicSubagents,
        dynamicTools,
        hasConnections: base.hasConnections,
        hooks: hookLayers,
        memory: [
          ...resolvedMemory.map((e) => memoryLayer(e, memoryOptions)),
          ...resolvedMemory
            .filter((e) => e.offersTools === true && !occupiedToolSlots.has(e.slot))
            .map((e) => memoryToolsLayer(e, memoryOptions)),
        ],
        modelLayers: buildInlineModelLayers(
          def,
          name,
          modelMetadata,
          rosterTools,
          pendingDynamicTools,
        ),
        parentModelLayer: parentModelLayerFor({
          dynamicTools: pendingDynamicTools,
          modelMetadata,
          tools: rosterTools,
        }),
        postLayers: postLayers.length > 0 ? postLayers : undefined,
        resolveModel:
          options.resolveModel ??
          (async (ref) =>
            ref.liveModelId !== undefined || ref.credentialed === true
              ? await resolveRuntimeModelReference(ref)
              : ref.id),
        sandboxProvider: base.sandboxInfo?.environment?.provider,
        schedules: scheduleToolsLayers(
          scheduleCollections.filter(
            (c) => c.offersTools === true && !occupiedToolSlots.has(scheduleCollectionToolSlot(c)),
          ),
          { staticToolNames },
        ),
        searchSources: [createSubscriptionsSearchSource({ access: readSubscriptions })],
        staticInstructionsSystem: staticSystem,
        staticInstructionsUser: staticUser,
        staticSkills: base.skillsInfo.static,
        staticTools,
        staticToolsLayer:
          workflowRuns && staticHarnessTools.size > 0
            ? { ...staticToolsLayerFor(staticHarnessTools), id: "eve.compiled-tools" }
            : undefined,
        stepLifecycle,
        subagents: Object.keys(localSubagents).length > 0 ? localSubagents : undefined,
        syncStaticSkillsToSandbox:
          workflowRuns || durableWorkflow ? undefined : base.skillsInfo.syncStaticToSandbox,
        workspaceSpec: def.workspaceSpec,
      });
    },
  };
}

export const toServerCoreAgentInput = (
  agent: DefinedAgent<any> | AgentDefinition,
  name = "agent",
  lifecycle?: RuntimeStepLifecycle,
  nodeId?: string,
  options?: {
    readonly appRoot?: string;
    readonly modelMetadata?: () => Promise<ModelMetadata>;
    readonly resolveModel?: CoreAgentInput["resolveModel"];
    readonly sandboxAppRoot?: string;
    readonly workflowRuns?: boolean;
  },
): CoreAgentInput => {
  if (!isDefinedAgent(agent) && typeof (agent as { model?: unknown })?.model === "undefined") {
    throw new Error(
      `Expected an agent created with defineAgent({...}) or loadAgent(dir) for "${name}".`,
    );
  }
  const def = agent as AgentDefinition;
  return lowerAgentConfigNode(
    def,
    def.name ?? name,
    createServerLoweringHooks(lifecycle, options),
    nodeId !== undefined
      ? {
          hasStableIdentity: def.name !== undefined || name !== "agent",
          nodeId,
          runtimeInstanceId: crypto.randomUUID(),
        }
      : undefined,
  );
};

export interface SessionAgentFromConfigOptions {
  readonly appRoot?: string;
  readonly compiledArtifactsSource?: RuntimeCompiledArtifactsSource;
  readonly configResolver?: boolean;
  readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
  readonly hostMetadata?: HostBuildMetadata;
  readonly id?: string;
  readonly isTargetConfig?: boolean;
  readonly modelMetadata?: () => Promise<ModelMetadata>;
  readonly name?: string;
  readonly nodeId?: string;
  readonly parentSandbox?: ParentSandboxRef;
  readonly preparedArtifacts?: () => SandboxPreparedArtifactsManifest | null;
  readonly revision?: string;
  readonly rootApproval?: Approval;
  readonly rootSessionUsage?: NonNullable<AgentDefinition["limits"]>["sessionUsage"];
  readonly runtimeReferenceId?: string;
  readonly sandboxAppRoot?: string;
}

function sandboxRevisionHashForNode(
  hostMetadata: HostBuildMetadata | undefined,
  nodeId: string,
): string | undefined {
  if (hostMetadata === undefined) return undefined;
  const direct = hostMetadata.nodes[nodeId];
  if (direct !== undefined) return direct.sandboxRevisionHash;
  const canonical = canonicalSubagentNodeId(nodeId);
  for (const [metaId, meta] of Object.entries(hostMetadata.nodes)) {
    if (canonicalSubagentNodeId(metaId) === canonical) return meta.sandboxRevisionHash;
  }
  return undefined;
}

function buildDynamicSubagentDefinition(
  parentDef: AgentDefinition,
  childName: string,
  dynamicConfig: DynamicSubagentAgentConfig,
  effectiveApproval: Approval | undefined,
): AgentDefinition {
  const rawSub = parentDef.subagents?.[childName];
  const siblingObj =
    typeof rawSub === "object" && rawSub !== null
      ? (rawSub as Partial<AgentDefinition>)
      : undefined;
  const inheritedModel = isDefinedModel(parentDef.model)
    ? parentDef.model.id === dynamicConfig.model.id &&
      (dynamicConfig.model.credentialed === true || dynamicConfig.model.source !== undefined)
      ? parentDef.model
      : undefined
    : matchConfiguredModel(
        parentDef.model,
        { id: dynamicConfig.model.id },
        { allowDefinedModel: false },
      );
  return {
    ...definedFields({
      channels: siblingObj?.channels,
      connections: siblingObj?.connections,
      defaultTools: siblingObj?.defaultTools,
      disabledTools: siblingObj?.disabledTools,
      extensions: siblingObj?.extensions,
      hooks: siblingObj?.hooks,
      instructions: siblingObj?.instructions,
      memory: siblingObj?.memory,
      name: siblingObj?.name ?? childName,
      sandbox: siblingObj?.sandbox,
      schedules: siblingObj?.schedules,
      skills: siblingObj?.skills,
      subagents: siblingObj?.subagents,
      tools: siblingObj?.tools,
      workspaceSpec: siblingObj?.workspaceSpec,
      approval: effectiveApproval,
      compaction:
        dynamicConfig.compaction !== undefined
          ? definedFields({
              model: dynamicConfig.compaction.model?.id,
              threshold: dynamicConfig.compaction.thresholdPercent,
            })
          : undefined,
      limits: dynamicConfig.limits,
      modelContextWindowTokens: dynamicConfig.model.contextWindowTokens,
      reasoning: dynamicConfig.reasoning,
      tool: dynamicConfig.tool,
    }),
    description: dynamicConfig.description,
    model: (inheritedModel ?? dynamicConfig.model.id) as AgentDefinition["model"],
  } as AgentDefinition;
}

interface ResolvedNodeTarget {
  readonly config: AgentDefinition;
  readonly configResolver?: true;
  readonly effectiveApproval?: Approval;
}

function resolveConfigForNodeId(
  root: AgentDefinition,
  nodeId: string | undefined,
  dynamicConfig: DynamicSubagentAgentConfig | undefined,
  initialApproval: Approval | undefined,
): ResolvedNodeTarget {
  const segments = subagentNodeIdSegments(nodeId);
  let current = root;
  let approval = initialApproval;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const next = current.subagents?.[segment];
    if (next === undefined || isRemoteAgentDefinition(next)) {
      throw new Error(`Subagent node "${nodeId}" could not be found in agent config.`);
    }
    if (isDynamicSentinel(next)) {
      if (i === segments.length - 1) {
        assertDynamicSubagentConfigSelected(true, dynamicConfig);
        return {
          config: buildDynamicSubagentDefinition(current, segment, dynamicConfig!, approval),
          configResolver: true,
          effectiveApproval: approval,
        };
      }
      if (typeof next !== "object" || next === null) {
        throw new Error(`Subagent node "${nodeId}" could not be found in agent config.`);
      }
      const nextContainer: object = next;
      current = flattenAgentConfigExtensions(nextContainer as AgentDefinition);
      continue;
    }
    current = flattenAgentConfigExtensions(next);
    approval = resolveAgentApproval(approval, current.approval);
  }
  return { config: current, effectiveApproval: approval };
}

export function sessionAgentFromConfig(
  rawConfig: AgentDefinition,
  options: SessionAgentFromConfigOptions = {},
): SessionAgent {
  const rootDef = flattenAgentConfigExtensions(rawConfig);
  const initialApproval = options.rootApproval ?? rootDef.approval;
  const resolvedTarget: ResolvedNodeTarget =
    options.nodeId !== undefined && options.isTargetConfig !== true
      ? resolveConfigForNodeId(
          rootDef,
          options.nodeId,
          options.dynamicSubagentAgentConfig,
          initialApproval,
        )
      : {
          config: rootDef,
          effectiveApproval: resolveAgentApproval(
            initialApproval,
            options.nodeId !== undefined ? rootDef.approval : undefined,
          ),
        };
  const targetConfig = resolvedTarget.config;
  const effectiveApproval = resolvedTarget.effectiveApproval;
  const effectiveConfigResolver = resolvedTarget.configResolver ?? options.configResolver;
  const effectiveSessionUsage =
    targetConfig.limits?.sessionUsage ?? options.rootSessionUsage ?? rootDef.limits?.sessionUsage;
  const def: AgentDefinition = {
    ...targetConfig,
    ...(effectiveApproval !== undefined && { approval: effectiveApproval }),
    ...(effectiveSessionUsage !== undefined &&
      effectiveSessionUsage !== targetConfig.limits?.sessionUsage && {
        limits: { ...targetConfig.limits, sessionUsage: effectiveSessionUsage },
      }),
  };
  const name = options.name ?? def.name ?? options.id ?? def.id ?? "agent";
  const instanceId = crypto.randomUUID();
  const id = options.id ?? def.id ?? `config:${name}:${instanceId}`;
  const nodeId = options.nodeId;
  const resolvedNodeId = nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID;
  const revision = options.revision ?? `config:${id}:${instanceId}`;
  const sandboxAppRoot =
    options.sandboxAppRoot ??
    options.appRoot ??
    join(tmpdir(), `eve-config-sandbox-${name.replace(/[^a-zA-Z0-9._-]+/g, "_")}-${instanceId}`);

  const parentSandbox: ParentSandboxRef | undefined = (() => {
    if (options.parentSandbox !== undefined) return options.parentSandbox;
    if (options.isTargetConfig === true || resolvedNodeId === ROOT_RUNTIME_AGENT_NODE_ID)
      return undefined;
    let cursorDef = rootDef;
    let cursorNodeId: string = ROOT_RUNTIME_AGENT_NODE_ID;
    let inherited: ParentSandboxRef | undefined;
    for (const seg of subagentNodeIdSegments(resolvedNodeId)) {
      if (cursorDef.sandbox !== undefined) {
        const info = normalizeInlineSandbox(
          cursorDef.sandbox,
          cursorDef.name ?? name,
          cursorNodeId,
          sandboxAppRoot,
          undefined,
          inherited,
          undefined,
          sandboxRevisionHashForNode(options.hostMetadata, cursorNodeId),
        );
        inherited = { nodeId: cursorNodeId, prepare: info.prepare, registry: info.registry };
      }
      const nextSub = cursorDef.subagents?.[seg];
      if (!nextSub || typeof nextSub !== "object" || isRemoteAgentDefinition(nextSub)) break;
      cursorDef = flattenAgentConfigExtensions(nextSub as AgentDefinition);
      cursorNodeId = configSubagentNodeId(cursorNodeId, seg);
    }
    return inherited;
  })();

  const base = lowerNodeBase(
    def,
    name,
    resolvedNodeId,
    sandboxAppRoot,
    parentSandbox,
    sandboxRevisionHashForNode(options.hostMetadata, resolvedNodeId),
  );
  const adapters = createRuntimeAdapterRegistry({ channels: base.channels });
  const rosterTools = collectAgentModelRosterTools(def, def.name ?? name);

  const sandboxGraph = {
    nodesByNodeId: new Map(
      [...base.subagents.childConfigs.entries()].map(([childNodeId, childDef]) => [
        childNodeId,
        {
          sandboxRegistry: {
            sandbox:
              childDef.sandbox !== undefined
                ? {
                    definition: {
                      kind: isParentSandboxConfig(childDef.sandbox)
                        ? ("parent" as const)
                        : ("independent" as const),
                    },
                  }
                : null,
          },
        },
      ]),
    ),
  };

  let preparedSandboxManifest: SandboxPreparedArtifactsManifest | null = null;
  const childAgentCache = new Map<string, SessionAgent>();
  const makeChildOptions = (childNodeId: string, childName: string, isTarget = false) =>
    definedFields<SessionAgentFromConfigOptions>({
      appRoot: options.appRoot,
      compiledArtifactsSource: options.compiledArtifactsSource,
      hostMetadata: options.hostMetadata,
      id: `${id}:${childNodeId}`,
      isTargetConfig: isTarget ? true : undefined,
      modelMetadata: options.modelMetadata,
      name: childName,
      nodeId: childNodeId,
      parentSandbox:
        base.sandboxInfo !== undefined
          ? {
              nodeId: resolvedNodeId,
              prepare: base.sandboxInfo.prepare,
              registry: base.sandboxInfo.registry,
            }
          : parentSandbox,
      preparedArtifacts: options.preparedArtifacts,
      revision,
      rootApproval: effectiveApproval,
      rootSessionUsage: effectiveSessionUsage,
      sandboxAppRoot,
    });

  const resolveChildAgent = (
    childNodeId: string,
    dynamicConfig?: DynamicSubagentAgentConfig,
  ): SessionAgent | undefined => {
    if (childNodeId === ROOT_RUNTIME_AGENT_NODE_ID || childNodeId === resolvedNodeId) return agent;
    const existing = childAgentCache.get(childNodeId);
    if (existing !== undefined) return existing;
    const childDef = base.subagents.childConfigs.get(childNodeId);
    const childName = childNodeId.split("/").at(-1) ?? "subagent";
    if (childDef !== undefined) {
      const child = sessionAgentFromConfig(
        rawConfig,
        makeChildOptions(childNodeId, childDef.name ?? childName),
      );
      childAgentCache.set(childNodeId, child);
      return child;
    }
    if (dynamicConfig !== undefined) {
      const dynamicDef = buildDynamicSubagentDefinition(
        def,
        childName,
        dynamicConfig,
        effectiveApproval,
      );
      return sessionAgentFromConfig(dynamicDef, {
        ...makeChildOptions(childNodeId, childName, true),
        configResolver: true,
      });
    }
    return undefined;
  };

  const durableSource =
    options.compiledArtifactsSource !== undefined &&
    options.compiledArtifactsSource.kind !== "memory"
      ? options.compiledArtifactsSource
      : undefined;
  const reference: SessionAgentReference =
    options.runtimeReferenceId !== undefined
      ? { id: options.runtimeReferenceId, kind: "runtime" }
      : durableSource !== undefined
        ? { kind: "bundle", ...(nodeId !== undefined && { nodeId }), source: durableSource }
        : { id: `config:${id}:${nodeId ?? ROOT_RUNTIME_AGENT_NODE_ID}`, kind: "runtime" };

  const agent = createSessionAgent({
    adapters,
    ...(options.appRoot !== undefined && { appRoot: options.appRoot }),
    channels: () => base.channels,
    config: def,
    ...(effectiveConfigResolver !== undefined && { configResolver: effectiveConfigResolver }),
    connections: () => (base.hasConnections ? base.staticConnections : undefined),
    delegates: (ctx) => {
      const result: Record<string, WorkflowAgentMetadata> = {};
      if (resolvedNodeId === ROOT_RUNTIME_AGENT_NODE_ID) {
        result[AGENT_TOOL_NAME] = {
          description:
            def.description ??
            `Delegate a subtask to a fresh ${name} session with its own context.`,
        };
      }
      for (const [subName, entry] of base.subagents.registry.subagentsByName) {
        result[subName] = { description: entry.prepared?.description ?? "" };
      }
      for (const selection of Object.values(readDynamicSubagentSelections(ctx))) {
        result[selection.prepared.name] = {
          description:
            selection.prepared.description ??
            (selection.kind === "remote" ? selection.remoteAgent.description : undefined) ??
            "",
        };
      }
      return result;
    },
    harness: async () =>
      createCoreAgent(
        toServerCoreAgentInput(def, name, undefined, nodeId, {
          ...(options.appRoot !== undefined && { appRoot: options.appRoot }),
          modelMetadata: options.modelMetadata,
          sandboxAppRoot,
          workflowRuns: true,
        }),
      ).harness,
    ...(options.hostMetadata !== undefined && { hostMetadata: options.hostMetadata }),
    id: () => id,
    ...(options.modelMetadata !== undefined && { modelMetadata: options.modelMetadata }),
    name: () => def.name ?? options.name ?? name,
    nodeId: () => nodeId,
    reference: () => reference,
    resolveModel: async (ref) => {
      if (ref.sourceModelOption !== undefined) {
        if (ref.dynamicBinding !== undefined && ref.dynamicSlotScope !== undefined) {
          for (const [toolName, entry] of Object.entries(def.tools ?? {})) {
            if (!isDynamicSentinel(entry)) continue;
            const logicalPath = `tools/${toolName}.ts`;
            if (ref.source?.logicalPath !== undefined && ref.source.logicalPath !== logicalPath) {
              continue;
            }
            const restored = await restoreDynamicSlot({
              binding: ref.dynamicBinding,
              evaluate: (ctx) => (dynamicEvaluate(entry) as (c: unknown) => unknown)(ctx),
              label: logicalPath,
              purpose: "an agent({ models }) option",
              restoring:
                "an agent({ models }) option is built from the memos its child was opened with, and this memo isn't one of them. Key the memo on what the child was opened with",
              scope: ref.dynamicSlotScope,
            });
            const models = extractAgentToolModelsFromDynamicResult(restored, ref.dynamicToolName);
            const option =
              models?.kind === "static" ? models.options.get(ref.sourceModelOption) : undefined;
            if (option === undefined) continue;
            const model = selectionModel(option.selection);
            const matched = matchConfiguredModel(model, { ...ref, source: ref.source ?? true });
            if (matched !== undefined) return matched;
          }
        }
        for (const entry of Object.values(def.tools ?? {})) {
          const models = readAgentToolModels(entry);
          const option =
            models?.kind === "static" ? models.options.get(ref.sourceModelOption) : undefined;
          if (option === undefined) continue;
          const model = selectionModel(option.selection);
          const matched = matchConfiguredModel(model, { ...ref, source: ref.source ?? true });
          if (matched !== undefined) {
            return matched;
          }
        }
      } else {
        const raw = ref.sourceField === "compaction.model" ? def.compaction?.model : def.model;
        const matched = matchConfiguredModel(raw, ref, {
          allowDefinedModel: ref.sourceField !== "compaction.model",
        });
        if (matched !== undefined) {
          return matched;
        }
      }
      return await resolveRuntimeModelReference(ref);
    },
    revision: async () => {
      const deploymentId = process.env.VERCEL_DEPLOYMENT_ID?.trim();
      return deploymentId ? `deployment:${deploymentId}` : revision;
    },
    roster: (dynamicSelections) =>
      agentConfigRoster(
        {
          graph: sandboxGraph,
          ...(options.modelMetadata !== undefined && { modelMetadata: options.modelMetadata }),
          nodeId,
          resolveChildRuntime:
            durableSource !== undefined
              ? (target, overrides) => ({
                  agentSessionRuntimeOverrides: overrides,
                  compiledArtifactsSource: durableSource,
                  dynamicSubagentAgentConfig: target.dynamicSubagentAgentConfig,
                  nodeId: target.action.nodeId,
                })
              : createDirectChildRuntime(resolveChildAgent),
          subagentRegistry: base.subagents.registry,
          ...(rosterTools.length > 0 && { tools: rosterTools }),
        },
        dynamicSelections,
      ),
    sandbox: async () =>
      base.sandboxInfo === undefined
        ? undefined
        : {
            registry: base.sandboxInfo.registry,
            template: {
              appRoot: sandboxAppRoot,
              ...(options.compiledArtifactsSource !== undefined && {
                compiledArtifactsSource: options.compiledArtifactsSource,
              }),
              ...(durableSource === undefined &&
                options.preparedArtifacts === undefined && {
                  prepareSandboxes: async () => {
                    preparedSandboxManifest = await base.sandboxInfo!.prepare();
                  },
                }),
              ...(durableSource !== undefined
                ? options.preparedArtifacts !== undefined
                  ? { preparedArtifacts: options.preparedArtifacts }
                  : {}
                : {
                    preparedArtifacts: () =>
                      options.preparedArtifacts?.() ?? preparedSandboxManifest,
                  }),
            },
          },
    settings: () =>
      settingsOf({
        compactionModel: resolveCompactionModelReference(def.compaction),
        compactionThresholdPercent: def.compaction?.threshold,
        eagerToolExecution: def.experimental?.eagerToolExecution,
        modelCallsPerStep: def.experimental?.workflow?.modelCallsPerStep,
        reasoning: def.reasoning,
        retention: def.experimental?.workflow?.retention,
        sessionTimeoutMs: def.limits?.sessionTimeoutMs,
        sessionUsage: () => def.limits?.sessionUsage,
        workflowVm: def.experimental?.workflow?.vm ?? rootDef.experimental?.workflow?.vm,
      }),
    source:
      options.compiledArtifactsSource ??
      createMemoryRuntimeCompiledArtifactsSource({
        agentConfig: rootDef,
        appRoot: sandboxAppRoot,
        hostMetadata:
          options.hostMetadata ??
          createMinimalHostMetadata({
            agentConfig: rootDef,
            agentName: def.name ?? options.name ?? name,
            appRoot: sandboxAppRoot,
          }),
        id: `memory:${options.id ?? name}:${revision}`,
        metadata: null,
        modelMetadata: EMPTY_MODEL_METADATA,
        sandboxAppRoot,
      }),
  });
  return agent;
}

export function createMinimalHostMetadata(input: {
  readonly agentConfig?: AgentDefinition;
  readonly agentName: string;
  readonly agentRoot?: string;
  readonly appRoot: string;
}): HostBuildMetadata {
  const agentRoot = input.agentRoot ?? `${input.appRoot}/agent`;
  const sandboxProviderName = extractSandboxProviderName(input.agentConfig?.sandbox);
  const channels = resolveChannelsFromConfig(
    { ...createDefaultRootChannels(), ...input.agentConfig?.channels },
    input.agentName,
  );
  const externalDependencies = [
    ...((
      input.agentConfig as
        | { readonly build?: { readonly externalDependencies?: readonly string[] } }
        | undefined
    )?.build?.externalDependencies ?? []),
  ];
  const progBacking = (moduleId: string) => ({
    kind: "programmatic" as const,
    moduleId,
    registryId: input.agentName,
    revision: "inline",
  });
  const toolEntries = Object.entries(input.agentConfig?.tools ?? {});
  const bindings = Object.fromEntries([
    ...channels.map((ch) => [
      ch.sourceId,
      {
        backing: progBacking(ch.sourceId),
        logicalPath: ch.logicalPath,
        owner:
          ch.name === "eve" || ch.name === "home"
            ? ({ feature: ch.name, kind: "framework" } as const)
            : ({ kind: "application" } as const),
        usage: { compile: false, runtimeEntry: true },
      },
    ]),
    ...toolEntries.map(([toolName, toolEntry]) => [
      `tool:${toolName}`,
      {
        backing: progBacking(`tool:${toolName}`),
        logicalPath: `tools/${toolName}.ts`,
        owner: isFrameworkTool(toolEntry)
          ? ({ feature: "default-tools", kind: "framework" } as const)
          : ({ kind: "application" } as const),
        usage: { compile: false, runtimeEntry: true },
      },
    ]),
  ]);
  const disabledToolEntries = toolEntries
    .filter(([, entry]) => isDisabledToolSentinel(entry))
    .map(([toolName]) => ({
      kind: "disabled" as const,
      source: {
        backing: progBacking(`tool:${toolName}`),
        form: "direct" as const,
        layer: "application" as const,
        logicalPath: `tools/${toolName}.ts`,
        owner: { kind: "application" as const },
        sourceId: `tool:${toolName}`,
      },
    }));
  return {
    agentName: input.agentName,
    agentRoot,
    appRoot: input.appRoot,
    diagnosticsSummary: { errors: 0, warnings: 0 },
    extensionMounts: [],
    externalDependencies,
    nodes: {
      [ROOT_COMPILED_AGENT_NODE_ID]: {
        agentRoot,
        appRoot: input.appRoot,
        bindings,
        channelRoutes: createCompiledChannelRoutePlan({
          channels: toChannelRouteDescriptors(channels),
          nodeId: ROOT_COMPILED_AGENT_NODE_ID,
        }),
        extensionMounts: [],
        externalDependencies,
        remoteAgents: [],
        ...(sandboxProviderName !== undefined && { sandboxProviderName }),
        sandboxWorkspaces: [],
        sourceComposition: { entries: disabledToolEntries },
        workspaceResourceRoot: { logicalPath: "", rootEntries: [] },
      },
    },
    subagents: [],
  };
}
