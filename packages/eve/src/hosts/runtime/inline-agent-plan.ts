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
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import { resolveConnectionValue } from "#compiler/stack/connection-definition.js";
import {
  compactionModelLayer,
  dynamicModelSlotLayer,
  memoryLayer,
  memoryToolsLayer,
} from "#compiler/stack/compiled-stack.js";
import { connectionLayer, connectionsLayer } from "#compiler/stack/connections.js";
import { hookLayer } from "#compiler/stack/hooks.js";
import { toolLayerFor } from "#compiler/stack/tools.js";
import type {
  MemoryDefinition,
  ResolvedChannelDefinition,
  ResolvedConnectionDefinition,
  ResolvedDynamicDefinition,
  ResolvedHookDefinition,
  ResolvedMemoryDefinition,
} from "#compiler/types.js";
import { activeAlsContext } from "#context/container.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#context/key-names.js";
import { isDefinedAgent, type DefinedAgent } from "#definitions/authoring/agent.js";
import {
  defineChannel,
  isDisabledRouteSentinel,
  type ChannelDefinition,
} from "#definitions/authoring/channel.js";
import { assertHookForm, type HookDefinition } from "#definitions/authoring/hook.js";
import {
  defineInstructions,
  type InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import { authoredEvaluate } from "#definitions/cached-slot.js";
import {
  stackOf,
  type HarnessLayer,
  type ModelChoice,
  type ToolEntry,
} from "#definitions/harness/stack.js";
import { dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import type { CoreAgentInput } from "#embed/core-agent.js";
import { liveRegistrationFields } from "#execution/core/tool-registration.js";
import {
  dynamicInstructionsLayer,
  type StaticInstructionEntry,
} from "#execution/instructions/layer.js";
import { skillLayer } from "#execution/skills/layer.js";
import { subagentLayerFor } from "#execution/subagents/layer.js";
import {
  createPreparedWorkflowToolHarnessDefinition,
  createWorkflowToolHarnessDefinition,
} from "#execution/tools/workflow/harness-definition.js";
import { programFields } from "#execution/code-mode/harness.js";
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
  type PublicAgentDynamicModelResult,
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
import type { ToolDefinition } from "#tools/definition.js";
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

import { compiledSubagentTaskToolsHarness } from "./compiled-task-subagents.js";
import { markCompiledTaskSubagentAgent } from "./internal.js";
import {
  lowerAgentConfigNode,
  type InlineExtensionEntry,
  type InlineExtensionSpec,
  type InlineHooksDefinition,
  type InlineInstructionsDefinition,
  type InlineInstructionsEntry,
  type InlineMemoryDefinition,
  type InlineSkillsDefinition,
  type InlineSubagentEntry,
  type LowerAgentNodeHooks,
  type RuntimeAgentDefinition as AgentDefinition,
} from "./blueprint.js";
import { DEFAULT_SANDBOX_TOOLS, normalizeInlineSandbox } from "./inline-sandbox.js";
import type { RuntimeStepLifecycle } from "./step-lifecycle.js";
import type { RuntimeChannelInput } from "./types.js";

const MOUNTED_EXTENSION = Symbol.for("eve.mounted-extension");

const EMPTY_MODEL_METADATA = {
  fetchedAt: null,
  kind: "eve-model-metadata" as const,
  models: [],
  providerAliases: {},
  version: 1 as const,
};

let inlineCatalogLoader: ReturnType<typeof createCompiledRuntimeModelCatalogLoader> | undefined;

export const loadInlineModelMetadata = async () => {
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

function isInlineExtensionSpec(entry: InlineExtensionEntry): entry is InlineExtensionSpec {
  return (
    typeof entry === "object" &&
    entry !== null &&
    Reflect.get(entry, MOUNTED_EXTENSION) !== true &&
    !("schema" in entry && "config" in entry)
  );
}

function instructionListOf(
  instructions: InlineInstructionsDefinition | undefined,
): readonly InlineInstructionsEntry[] {
  if (instructions === undefined) return [];
  if (Array.isArray(instructions)) return instructions;
  if (
    typeof instructions === "object" &&
    instructions !== null &&
    !("content" in instructions) &&
    !isDynamicSentinel(instructions)
  ) {
    return Object.values(instructions);
  }
  return [instructions as InlineInstructionsEntry];
}

function hookListOf(
  hooks: InlineHooksDefinition | undefined,
): readonly (readonly [string, HookDefinition<any>])[] {
  if (hooks === undefined) return [];
  if (Array.isArray(hooks)) return hooks.map((hook, i) => [`hook-${i}`, hook] as const);
  return Object.entries(hooks);
}

function skillEntriesOf(
  skills: InlineSkillsDefinition | undefined,
  prefix = "",
): readonly (readonly [string, unknown])[] {
  if (skills === undefined) return [];
  const raw: readonly (readonly [string, unknown])[] = Array.isArray(skills)
    ? skills.map((entry, i) => {
        if (isDynamicSentinel(entry)) return [`skill_${i}`, entry] as const;
        const n = (entry as NamedSkillDefinition).name;
        return [typeof n === "string" && n.length > 0 ? n : `skill-${i + 1}`, entry] as const;
      })
    : Object.entries(skills);
  return prefix === ""
    ? raw
    : raw.map(([name, entry]) =>
        isDynamicSentinel(entry)
          ? ([`${prefix}${name}`, entry] as const)
          : ([`${prefix}${name}`, entry] as const),
      );
}

export function flattenAgentConfigExtensions(def: AgentDefinition): AgentDefinition {
  if (def.extensions === undefined || Object.keys(def.extensions).length === 0) return def;
  const instructions: InlineInstructionsEntry[] = [...instructionListOf(def.instructions)];
  const tools: Record<string, NonNullable<AgentDefinition["tools"]>[string]> = { ...def.tools };
  const dynamicToolNamespaces = new Map<string, string>();
  const skills: Record<string, unknown> = Object.fromEntries(skillEntriesOf(def.skills));
  const hooks: Record<string, HookDefinition<any>> = Object.fromEntries(hookListOf(def.hooks));
  const connections: Record<string, NonNullable<AgentDefinition["connections"]>[string]> = {
    ...def.connections,
  };
  const channels: Record<string, RuntimeChannelInput> = { ...def.channels };
  const schedules: Record<string, NonNullable<AgentDefinition["schedules"]>[string]> = {
    ...def.schedules,
  };
  const subagents: Record<string, InlineSubagentEntry> = { ...def.subagents };

  for (const [namespace, entry] of Object.entries(def.extensions)) {
    if (!isInlineExtensionSpec(entry)) continue;
    const prefix = `${namespace}__`;
    instructions.push(...instructionListOf(entry.instructions));
    for (const [toolName, toolDef] of Object.entries(entry.tools ?? {})) {
      const namespaced = `${prefix}${toolName}`;
      if (isDynamicSentinel(toolDef)) dynamicToolNamespaces.set(namespaced, namespace);
      tools[namespaced] = toolDef;
    }
    for (const [skillName, skillDef] of skillEntriesOf(entry.skills, prefix)) {
      skills[skillName] = skillDef;
    }
    for (const [hookSlug, hookDef] of hookListOf(entry.hooks)) {
      hooks[`${prefix}${hookSlug}`] = hookDef;
    }
    for (const [connName, connDef] of Object.entries(entry.connections ?? {})) {
      connections[`${prefix}${connName}`] = connDef;
    }
    for (const [chName, chDef] of Object.entries(entry.channels ?? {})) {
      channels[chName] ??= chDef;
    }
    for (const [schedName, schedDef] of Object.entries(entry.schedules ?? {})) {
      schedules[`${prefix}${schedName}`] = schedDef;
    }
    for (const [subName, subDef] of Object.entries(entry.subagents ?? {})) {
      subagents[`${prefix}${subName}`] = subDef;
    }
  }

  return {
    ...def,
    ...(Object.keys(channels).length > 0 && { channels }),
    ...(Object.keys(connections).length > 0 && { connections }),
    ...(Object.keys(hooks).length > 0 && { hooks }),
    ...(instructions.length > 0 && { instructions }),
    ...(Object.keys(schedules).length > 0 && { schedules }),
    ...(Object.keys(skills).length > 0 && { skills: skills as InlineSkillsDefinition }),
    ...(Object.keys(subagents).length > 0 && { subagents }),
    ...(Object.keys(tools).length > 0 && { tools }),
  };
}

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

function normalizeInlineSkills(
  skills: InlineSkillsDefinition | undefined,
  agentName: string,
  sandboxProvider: string | undefined,
) {
  if (!skills) return { dynamic: [] as HarnessLayer[], static: [] as NamedSkillDefinition[] };
  const entries = skillEntriesOf(skills);
  const staticSkills: NamedSkillDefinition[] = [];
  const dynamic: HarnessLayer[] = [];

  for (const [name, entry] of entries) {
    if (isDynamicSentinel(entry)) {
      dynamic.push(
        skillLayer(
          {
            ...inlineMeta(agentName, "skill", name, `skills/${name}.ts`),
            evaluate: dynamicEvaluate(entry) as ResolvedDynamicDefinition<"skill">["evaluate"],
            kind: "skill",
            slug: name,
          },
          { sandboxProvider },
        ),
      );
    } else {
      staticSkills.push({ ...(entry as SkillPackageDefinition), name });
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
  const entries = instructionListOf(instructions);

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    if (typeof entry === "string") {
      staticSystem.push(entry);
    } else if (isDynamicSentinel(entry)) {
      const slug = `instructions_${i}`;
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
      if (def.role === "user") staticUser.push({ content, name: `inline_${i}`, role: "user" });
      else staticSystem.push(content);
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

async function resolveDynamicChoice(
  result: PublicAgentDynamicModelResult,
  defaults: ModelDefaults,
) {
  const isSel = typeof result === "object" && result !== null && "model" in result;
  const sel = isSel ? (result as PublicAgentModelSelectionDefinition<any>) : undefined;
  const raw = sel ? sel.model : result;
  if (isRuntimeLanguageModel(raw) && !isDefinedModel(raw)) {
    const waits = sel?.modelOptions?.experimentalCacheAwareWaits;
    if (waits !== undefined && typeof waits !== "boolean") {
      throw new Error(
        'Dynamic model resolver returned an invalid selection. "modelOptions.experimentalCacheAwareWaits" must be a boolean.',
      );
    }
    const reference = definedFields<RuntimeModelReference>({
      contextWindowTokens: sel?.modelContextWindowTokens ?? defaults.contextWindowTokens,
      experimentalCacheAwareWaits: waits,
      gatewayAgentTag: sel?.modelOptions?.gatewayAgentTag,
      id: String(raw.modelId || "custom-model"),
      promptCache: sel?.modelOptions?.promptCache,
      providerOptions: sel?.modelOptions?.providerOptions,
      reasoning: sel?.reasoning ?? defaults.reasoning,
    });
    const choice: ModelChoice = { model: toAiSdkLanguageModel(raw), reference };
    return { choice, live: choice };
  }
  return await resolveSelectionChoice(result, defaults);
}

function buildInlineModelLayers(def: AgentDefinition, agentName: string): readonly HarnessLayer[] {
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
        (result) => resolveDynamicChoice(result, defaults),
      ),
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
): ToolDefinition<any, any> | undefined {
  if (!isObject(entry) || !isWorkflowToolDefinition(entry)) return undefined;
  const ep = readWorkflowToolEntryPoints(entry)[0];
  const fn = ep ? Reflect.get(entry, ep) : undefined;
  if (!ep || typeof fn !== "function") return undefined;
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
  return {
    ...(approval !== undefined && { approval }),
    ...(availableInSubagents !== undefined && { availableInSubagents }),
    ...(deferred === true && { deferred: true }),
    description: typeof description === "string" ? description : `Workflow tool ${toolName}.`,
    ...(endsTurn !== undefined && { endsTurn }),
    inputSchema,
    ...(label !== undefined && { label }),
    ...(outputSchema !== undefined && { outputSchema }),
    ...(toModelOutput !== undefined && { toModelOutput }),
    ...liveRegistrationFields({
      build: withStackResumableContinuation,
      kind: "durable",
      onSteer: ep === "execute" ? "cancel" : "keep",
      spec: createLocalWorkflowToolSpec(
        fn as (...args: readonly unknown[]) => unknown,
        ep,
        toolName,
      ),
    }),
  } as ToolDefinition<any, any>;
}

function createServerLoweringHooks(
  lifecycle: RuntimeStepLifecycle | undefined,
  resolveModelOverride?: CoreAgentInput["resolveModel"],
): LowerAgentNodeHooks {
  const durableWorkflow = lifecycle === undefined;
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
          : join(tmpdir(), `eve-inline-sandbox-${safeAgent}-${crypto.randomUUID()}`);
      const sandboxInfo =
        def.sandbox === undefined
          ? undefined
          : normalizeInlineSandbox(def.sandbox, name, resolvedNodeId, isolatedSandboxAppRoot!);

      const rawTools: Record<string, unknown> =
        sandboxInfo && def.defaultTools !== false
          ? { ...DEFAULT_SANDBOX_TOOLS, ...def.tools }
          : { ...def.tools };
      const staticTools: Record<string, ToolDefinition<any, any>> = {};
      const dynamicTools: HarnessLayer[] = [];
      const webSearchEntries: [string, ToolEntry["definition"]][] = [];
      const compiledWorkflowEntries: [string, ToolEntry["definition"]][] = [];

      for (const [toolName, entry] of Object.entries(rawTools)) {
        if (entry === undefined) continue;
        if (isDynamicSentinel(entry)) {
          dynamicTools.push(
            toolLayerFor({
              ...inlineMeta(name, "tool", toolName, `tools/${toolName}.ts`),
              evaluate: dynamicEvaluate(entry) as ResolvedDynamicDefinition<"tool">["evaluate"],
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
            Object.keys(def.subagents ?? {}).length > 0,
          );
          if (selfAgentTool !== undefined) {
            if (durableWorkflow) {
              compiledWorkflowEntries.push([toolName, selfAgentTool]);
            }
          } else {
            const compiledWorkflow = durableWorkflow
              ? lowerCompiledWorkflowTool(toolName, entry)
              : undefined;
            if (compiledWorkflow !== undefined) {
              compiledWorkflowEntries.push([toolName, compiledWorkflow]);
            } else {
              const workflowLowered = lowerServerWorkflowTool(toolName, entry);
              if (workflowLowered !== undefined) {
                staticTools[toolName] = workflowLowered;
              } else {
                const portable = lowerPortableTool(toolName, entry);
                staticTools[toolName] = portable ?? (entry as ToolDefinition<any, any>);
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
      const sandboxProvider = sandboxInfo?.environment.provider;
      const skillsInfo = normalizeInlineSkills(def.skills, name, sandboxProvider);
      const {
        dynamic: dynamicInstructions,
        staticSystem,
        staticUser,
      } = normalizeInlineInstructions(def.instructions, name);
      const modelLayers = buildInlineModelLayers(def, name);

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
      for (const [subName, subEntry] of Object.entries(def.subagents ?? {})) {
        const childNodeId = configSubagentNodeId(resolvedNodeId, subName);
        if (isDynamicSentinel(subEntry)) {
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
            const prepared = createPreparedRuntimeSubagentTool({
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
            });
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
                          appRoot: isolatedSandboxAppRoot!,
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

      return definedFields({
        agentId,
        capabilityHarnesses: [createSubscriptionsHarness({ access: readSubscriptions })],
        channels: resolvedChannels.length > 0 ? resolvedChannels : undefined,
        connectionsLayer: hasConnections ? connectionsLayer : undefined,
        disabledTools: def.disabledTools,
        dynamicConnections,
        dynamicInstructions,
        dynamicSkills: skillsInfo.dynamic,
        dynamicSubagents,
        dynamicTools,
        hasConnections,
        hooks: hookLayers,
        memory: [
          ...resolvedMemory.map((e) => memoryLayer(e, { nodeId: resolvedNodeId })),
          ...resolvedMemory
            .filter((e) => e.offersTools === true)
            .map((e) => memoryToolsLayer(e, { nodeId: resolvedNodeId })),
        ],
        modelLayers,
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
        stepLifecycle,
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

export const toServerCoreAgentInput = (
  agent: DefinedAgent<any> | AgentDefinition,
  name = "agent",
  lifecycle?: RuntimeStepLifecycle,
  nodeId?: string,
  options?: {
    readonly compiledTaskSubagents?: boolean;
    readonly resolveModel?: CoreAgentInput["resolveModel"];
  },
): CoreAgentInput => {
  if (!isDefinedAgent(agent) && typeof (agent as { model?: unknown })?.model === "undefined") {
    throw new Error(
      `Expected an agent created with defineAgent({...}) or loadAgent(dir) for "${name}".`,
    );
  }
  const def = agent as AgentDefinition;
  const baseHooks = createServerLoweringHooks(lifecycle, options?.resolveModel);
  const hooks: LowerAgentNodeHooks =
    options?.compiledTaskSubagents === true
      ? {
          ...baseHooks,
          onLowered: (bound) => markCompiledTaskSubagentAgent(bound),
          wrapSubagents: (subagents) =>
            stackOf([
              {
                harness: compiledSubagentTaskToolsHarness(subagents),
                label: "eve.compiled-subagents",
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
