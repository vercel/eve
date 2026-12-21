import "#runtime/register-eve-host.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModel } from "ai";

import { combineApproval } from "#approval/agent.js";
import type { Approval } from "#approval/definition.js";
import { assembleAgentPlanLayers, type AgentPlan } from "#compiler/stack/agent-plan.js";
import { memoryLayer, memoryToolsLayer } from "#compiler/stack/compiled-agent.js";
import { dynamicModelSlotLayer } from "#compiler/stack/compiled-stack.js";
import { connectionLayer } from "#compiler/stack/connections.js";
import { hookLayer } from "#compiler/stack/hooks.js";
import {
  dynamicInstructionsLayer,
  type StaticInstructionEntry,
} from "#compiler/stack/instructions.js";
import { skillLayer } from "#compiler/stack/skills.js";
import { isDefinedAgent, type DefinedAgent } from "#definitions/authoring/agent.js";
import { assertHookForm } from "#definitions/authoring/hook.js";
import {
  defineInstructions,
  type InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import { authoredEvaluate } from "#definitions/cached-slot.js";
import type { HarnessLayer, ModelChoice } from "#definitions/harness/stack.js";
import { dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import {
  bindCoreAgentStepLifecycle,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import {
  isWebSearchToolDefinition,
  resolveWebSearchActivityLabel,
  WEB_SEARCH_TOOL_DESCRIPTION,
} from "#tools/provided/web-search.js";
import { validateWebSearchSelectionWithOptions } from "#shared/web-search-exa.js";
import type { ToolEntry } from "#definitions/harness/stack.js";
import { UNSPECIFIED_INPUT_SCHEMA } from "#tools/schema.js";
import { isDefinedModel } from "#models/definition.js";
import {
  isRuntimeLanguageModel,
  resolveRuntimeModelReference,
  resolveRuntimeModelSelection,
  toAiSdkLanguageModel,
} from "#runtime/agent/resolve-model.js";
import { resolveConnectionValue } from "#runtime/resolve-resources.js";
import type {
  MemoryDefinition,
  ResolvedConnectionDefinition,
  ResolvedDynamicDefinition,
  ResolvedHookDefinition,
  ResolvedMemoryDefinition,
} from "#runtime/types.js";
import { normalizeSkillPackage, writeSkillPackagesToSandbox } from "#sandbox/skill-package.js";
import {
  isDynamicModelDefinition,
  type PublicAgentDynamicModelResult,
  type PublicAgentModelSelectionDefinition,
  type RuntimeModelReference,
} from "#shared/agent-definition.js";
import { definedFields } from "#shared/objects.js";
import type { SandboxAccess } from "#shared/sandbox-session.js";
import type { NamedSkillDefinition, SkillPackageDefinition } from "#shared/skill-definition.js";
import { lowerPortableTool } from "#tools/core-default-tools.js";
import type { ToolDefinition } from "#tools/definition.js";

import type {
  InlineInstructionsDefinition,
  InlineMemoryDefinition,
  InlineSkillsDefinition,
  RuntimeAgentDefinition as AgentDefinition,
} from "./blueprint.js";
import { DEFAULT_SANDBOX_TOOLS, normalizeInlineSandbox } from "./inline-sandbox.js";
import type { RuntimeStepLifecycle } from "./step-lifecycle.js";

const EMPTY_MODEL_METADATA = {
  fetchedAt: null,
  kind: "eve-model-metadata" as const,
  models: [],
  providerAliases: {},
  version: 1 as const,
};

let inlineCatalogLoader: ReturnType<typeof createCompiledRuntimeModelCatalogLoader> | undefined;

const loadInlineModelMetadata = async () => {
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
  const entries: readonly [string, unknown][] = Array.isArray(skills)
    ? skills.map((entry, i) => {
        if (isDynamicSentinel(entry)) return [`skill_${i}`, entry];
        const n = (entry as NamedSkillDefinition).name;
        return [typeof n === "string" && n.length > 0 ? n : `skill-${i + 1}`, entry];
      })
    : Object.entries(skills);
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
  if (instructions === undefined) return { dynamic, staticSystem, staticUser };
  const entries = Array.isArray(instructions) ? instructions : [instructions];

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
      resolveModel: async () => (await resolveSelectionChoice(definedSelection, defaults)).choice,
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

type InheritedUsage = NonNullable<CoreAgentInput["limits"]>["sessionUsage"];

function lowerInlineNode(
  agent: DefinedAgent<any> | AgentDefinition,
  name: string,
  lifecycle: RuntimeStepLifecycle | undefined,
  inherited?: {
    readonly approval?: Approval;
    readonly description?: string;
    readonly hasStableIdentity: boolean;
    readonly nodeId: string;
    readonly runtimeInstanceId: string;
    readonly sessionUsage?: InheritedUsage;
  },
): CoreAgentInput | CoreSubagentDefinition {
  if (!isDefinedAgent(agent) && typeof (agent as { model?: unknown })?.model === "undefined") {
    throw new Error(
      `Expected an agent created with defineAgent({...}) or loadAgent(dir) for "${name}".`,
    );
  }
  const def = agent as AgentDefinition;
  const effectiveApproval = combineApproval(inherited?.approval, def.approval);
  const effectiveSessionUsage =
    def.limits?.sessionUsage !== undefined ? def.limits.sessionUsage : inherited?.sessionUsage;
  const resolvedNodeId = inherited?.nodeId ?? `inline:${name}`;
  const runtimeInstanceId = inherited?.runtimeInstanceId ?? crypto.randomUUID();
  const hasStableIdentity = inherited?.hasStableIdentity ?? name !== "agent";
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
  const tools: Record<string, ToolDefinition<any, any>> = {};
  const webSearchEntries: [string, ToolEntry["definition"]][] = [];
  for (const [toolName, entry] of Object.entries(rawTools)) {
    if (isWebSearchToolDefinition(entry)) {
      const selection = validateWebSearchSelectionWithOptions(
        entry,
        `Inline agent "${name}" tool "${toolName}":`,
      );
      webSearchEntries.push([
        toolName,
        {
          behavior: {
            availability: [],
            handling: {
              ...(selection.exa !== undefined && { exa: selection.exa }),
              ...(selection.fallback !== undefined && { fallback: selection.fallback }),
              kind: "provider-tool",
              provider: selection.provider,
            },
          },
          description: WEB_SEARCH_TOOL_DESCRIPTION,
          frameworkTool: true,
          inputSchema: UNSPECIFIED_INPUT_SCHEMA,
          label: { start: resolveWebSearchActivityLabel },
          name: toolName,
        },
      ]);
    } else if (entry !== undefined) {
      tools[toolName] = lowerPortableTool(toolName, entry) ?? (entry as ToolDefinition<any, any>);
    }
  }
  const webSearchLayer: HarnessLayer | undefined =
    webSearchEntries.length === 0
      ? undefined
      : {
          id: `inline:${name}:web-search`,
          label: `${name}#web-search`,
          resolveTools: async (_run, below) => {
            const lower = await below();
            const entries = new Map(lower.entries);
            for (const [toolName, definition] of webSearchEntries) {
              entries.set(toolName, { definition, source: "tool" });
            }
            return { ...lower, entries };
          },
        };

  const agentId = `inline:${name}:${runtimeInstanceId}`;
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
  const dynamicConnectionLayers: HarnessLayer[] = [];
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
      dynamicConnectionLayers.push(connectionLayer(resolved.definition));
    else staticConnections.push(resolved.definition);
  }
  const hasConnections = staticConnections.length > 0 || dynamicConnectionLayers.length > 0;

  if (def.harness !== undefined && def.experimental?.harness !== undefined) {
    throw new Error(
      `Agent "${name}" cannot set both "harness" and "experimental.harness". Pass only one.`,
    );
  }
  const { harness, postLayers, preLayers } = assembleAgentPlanLayers(
    definedFields<AgentPlan>({
      agentApproval: effectiveApproval,
      connections: { dynamic: dynamicConnectionLayers, hasAny: hasConnections },
      harness: def.harness ?? def.experimental?.harness,
      hooks: (def.hooks ?? []).map((hook, i) => {
        assertHookForm(hook, `defineAgent().hooks[${i}]`);
        const resolved: ResolvedHookDefinition = {
          ...inlineMeta(name, "hook", String(i), `hooks/hook-${i}.ts`),
          events: hook.events as ResolvedHookDefinition["events"],
          slug: `hook-${i}`,
        };
        return hookLayer(resolved, { name: agentId, nodeId: resolvedNodeId });
      }),
      id: name,
      instructions: definedFields({
        dynamic: dynamicInstructions,
        static: staticUser.length ? staticUser : undefined,
      }),
      memory: [
        ...resolvedMemory.map((e) => memoryLayer(e, { nodeId: resolvedNodeId })),
        ...resolvedMemory
          .filter((e) => e.offersTools === true)
          .map((e) => memoryToolsLayer(e, { nodeId: resolvedNodeId })),
      ],
      model: { layers: modelLayers },
      nodeId: resolvedNodeId,
      sandboxProvider,
      schedules: [],
      skills: skillsInfo.static.length
        ? {
            dynamic: skillsInfo.dynamic,
            static: skillsInfo.static,
            syncStaticToSandbox: skillsInfo.syncStaticToSandbox,
          }
        : { dynamic: skillsInfo.dynamic },
      subagents: [],
      tools: { dynamic: [] },
    }),
    def.subagents !== undefined &&
      Object.values(def.subagents).some((s) => s.tool !== false) &&
      def.tool !== false
      ? { skipTaskTools: true }
      : undefined,
  );

  const subagentEntries: (readonly [string, CoreSubagentDefinition])[] = [];
  if (def.subagents && def.tool !== false) {
    for (const [subName, subDef] of Object.entries(def.subagents) as [string, AgentDefinition][]) {
      if (subDef.tool === false) continue;
      const deferred = (subDef as { readonly tool?: unknown }).tool === "deferred";
      const loweredSubagent = lowerInlineNode(subDef, subName, lifecycle, {
        approval: effectiveApproval,
        description: subDef.description ?? `Subagent ${subName}.`,
        hasStableIdentity,
        nodeId: `${resolvedNodeId}/subagent:${subName}`,
        runtimeInstanceId,
        sessionUsage: effectiveSessionUsage,
      }) as CoreSubagentDefinition;
      subagentEntries.push([
        subName,
        deferred ? Object.assign(loweredSubagent, { deferred: true as const }) : loweredSubagent,
      ]);
    }
  }

  const limits = definedFields({
    sessionTimeoutMs: def.limits?.sessionTimeoutMs,
    sessionUsage: effectiveSessionUsage,
  });
  const stepLifecycle =
    lifecycle && (hasConnections || sandboxInfo)
      ? lifecycle.bindNode(
          definedFields({
            agentId,
            agentName: name,
            connections: hasConnections ? () => staticConnections : undefined,
            nodeId: resolvedNodeId,
            sandbox: sandboxInfo
              ? async () => {
                  const manifest = await sandboxInfo.prepare();
                  return {
                    registry: sandboxInfo.registry,
                    template: {
                      appRoot: isolatedSandboxAppRoot!,
                      preparedArtifacts: () => manifest,
                    },
                  };
                }
              : undefined,
          }),
        )
      : undefined;

  const coreInput = definedFields<CoreAgentInput>({
    approval: effectiveApproval,
    compaction:
      def.compaction?.threshold !== undefined ? { threshold: def.compaction.threshold } : undefined,
    defaultTools: def.defaultTools,
    harness,
    id: agentId,
    instructions: staticSystem.length ? staticSystem : undefined,
    limits: Object.keys(limits).length ? limits : undefined,
    model: modelLayers.length ? undefined : (def.model as string | LanguageModel),
    modelContextWindowTokens: def.modelContextWindowTokens,
    modelOptions: def.modelOptions,
    name,
    nodeId: resolvedNodeId,
    postLayers: [...(webSearchLayer !== undefined ? [webSearchLayer] : []), ...postLayers],
    preLayers: preLayers.length ? preLayers : undefined,
    reasoning: def.reasoning,
    resolveModel: async (ref) =>
      ref.liveModelId !== undefined || ref.credentialed === true
        ? await resolveRuntimeModelReference(ref)
        : ref.id,
    subagents: subagentEntries.length ? Object.fromEntries(subagentEntries) : undefined,
    tools: Object.keys(tools).length ? tools : undefined,
  });

  return bindCoreAgentStepLifecycle(
    inherited?.description === undefined
      ? coreInput
      : ({ ...coreInput, description: inherited.description } as CoreSubagentDefinition),
    stepLifecycle,
  );
}

export const toServerCoreAgentInput = (
  agent: DefinedAgent<any> | AgentDefinition,
  name = "agent",
  lifecycle?: RuntimeStepLifecycle,
): CoreAgentInput => lowerInlineNode(agent, name, lifecycle);
