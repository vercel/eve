import "#runtime/register-eve-host.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { LanguageModel } from "ai";

import { combineApproval } from "#approval/agent.js";
import type { Approval } from "#approval/definition.js";
import { planToCoreAgentLayers, type AgentPlan } from "#compiler/stack/agent-plan.js";
import { memoryLayer, memoryToolsLayer } from "#compiler/stack/compiled-agent.js";
import { connectionLayer } from "#compiler/stack/connections.js";
import { hookLayer } from "#compiler/stack/hooks.js";
import {
  dynamicInstructionsLayer,
  type StaticInstructionEntry,
} from "#compiler/stack/instructions.js";
import { skillLayer, type StaticSkillEntry } from "#compiler/stack/skills.js";
import type { SandboxAccess } from "#shared/sandbox-session.js";
import { isDefinedAgent, type DefinedAgent } from "#definitions/authoring/agent.js";
import { assertHookForm } from "#definitions/authoring/hook.js";
import {
  defineInstructions,
  type InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import { authoredEvaluate, dynamicSlotLayer } from "#definitions/cached-slot.js";
import {
  DynamicModelSelectionError,
  stackOf,
  type HarnessLayer,
  type ModelChoice,
} from "#definitions/harness/stack.js";
import { dynamicEvaluate, isDynamicSentinel } from "#dynamic/definition.js";
import {
  bindCoreAgentStepLifecycle,
  coreAgentStepLifecycleOf,
  type CoreAgentInput,
  type CoreSubagentDefinition,
} from "#embed/core-agent.js";
import { adaptCompactionStrategy } from "#execution/compaction/strategy.js";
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
import {
  normalizeSkillPackage,
  writeSkillPackagesToSandbox,
  type MaterializableSkillPackage,
} from "#sandbox/skill-package.js";
import {
  isDynamicModelDefinition,
  type PublicAgentDynamicModelResult,
  type PublicAgentModelSelectionDefinition,
  type RuntimeModelReference,
} from "#shared/agent-definition.js";
import { defineHarness, type Harness } from "#shared/harness-definition.js";
import { parseJsonValue } from "#shared/json.js";
import type { NamedSkillDefinition, SkillPackageDefinition } from "#shared/skill-definition.js";
import type { ToolDefinition } from "#tools/definition.js";

import type {
  InternalAgentDefinition as AgentDefinition,
  InlineInstructionsDefinition,
  InlineMemoryDefinition,
  InlineSkillsDefinition,
  InlineSubagentDefinition,
} from "./blueprint.js";
import { DEFAULT_SANDBOX_TOOLS, normalizeInlineSandbox } from "./inline-sandbox.js";
import type { RuntimeStepLifecycle } from "./step-lifecycle.js";

const EMPTY_MODEL_METADATA = async () => ({
  fetchedAt: null,
  kind: "eve-model-metadata" as const,
  models: [],
  providerAliases: {},
  version: 1 as const,
});

function normalizeInlineMemory(
  memory: InlineMemoryDefinition | undefined,
  agentName: string,
  hasStableIdentity: boolean,
): readonly ResolvedMemoryDefinition[] {
  if (memory === undefined) return [];
  let entries: readonly [string, MemoryDefinition][];
  if (Array.isArray(memory)) {
    entries = memory.map((item, index) => [index === 0 ? "memory" : `memory_${index}`, item]);
  } else if (
    typeof memory === "object" &&
    memory !== null &&
    "provider" in memory &&
    "scope" in memory
  ) {
    entries = [["memory", memory as MemoryDefinition]];
  } else {
    entries = Object.entries(memory as Readonly<Record<string, MemoryDefinition>>);
  }
  return entries.map(([slot, def]) => {
    if (!hasStableIdentity && def.namespace === undefined) {
      throw new Error(
        `Inline agent "${agentName}" configures memory slot "${slot}" without an explicit \`namespace\` or stable agent identity. ` +
          "Set `namespace` on `defineMemory({ namespace, ... })` (or resolve the agent with a stable `agentKey`) so distinct inline agents do not share default memory keys.",
      );
    }
    return {
      ...def,
      exportName: "default",
      logicalPath: `memory/${slot}.ts`,
      ...(def.provider.tools !== undefined && { offersTools: true as const }),
      slot,
      sourceId: `inline:${agentName}:memory:${slot}`,
      sourceKind: "module",
    };
  });
}

function normalizeInlineSkills(
  skills: InlineSkillsDefinition | undefined,
  agentName: string,
  sandboxProviderName: string | undefined,
): {
  readonly dynamic: readonly HarnessLayer[];
  readonly static: readonly StaticSkillEntry[];
  readonly syncStaticToSandbox?: (access: SandboxAccess) => ReadonlySet<string>;
} {
  if (skills === undefined) return { dynamic: [], static: [] };
  const staticSkills: NamedSkillDefinition[] = [];
  const dynamic: HarnessLayer[] = [];

  if (Array.isArray(skills)) {
    for (let index = 0; index < skills.length; index++) {
      const entry = skills[index]!;
      if (isDynamicSentinel(entry)) {
        const slug = `skill_${index}`;
        const resolver: ResolvedDynamicDefinition<"skill"> = {
          evaluate: dynamicEvaluate(entry) as ResolvedDynamicDefinition<"skill">["evaluate"],
          exportName: "default",
          kind: "skill",
          logicalPath: `skills/${slug}.ts`,
          slug,
          sourceId: `inline:${agentName}:skill:${slug}`,
          sourceKind: "module",
        };
        dynamic.push(skillLayer(resolver, { sandboxProvider: sandboxProviderName }));
      } else {
        const named = entry as NamedSkillDefinition | SkillPackageDefinition;
        const name =
          "name" in named && typeof named.name === "string" && named.name.length > 0
            ? named.name
            : `skill-${index + 1}`;
        staticSkills.push({ ...named, name });
      }
    }
  } else {
    for (const [name, entry] of Object.entries(skills)) {
      if (isDynamicSentinel(entry)) {
        const resolver: ResolvedDynamicDefinition<"skill"> = {
          evaluate: dynamicEvaluate(entry) as ResolvedDynamicDefinition<"skill">["evaluate"],
          exportName: "default",
          kind: "skill",
          logicalPath: `skills/${name}.ts`,
          slug: name,
          sourceId: `inline:${agentName}:skill:${name}`,
          sourceKind: "module",
        };
        dynamic.push(skillLayer(resolver, { sandboxProvider: sandboxProviderName }));
      } else {
        staticSkills.push({ ...(entry as SkillPackageDefinition), name });
      }
    }
  }

  const packages: readonly MaterializableSkillPackage[] = staticSkills.map((skill) =>
    normalizeSkillPackage(skill),
  );
  const withFiles = packages.filter((pkg) => pkg.files.length > 1);
  const withFilesNames = new Set(withFiles.map((pkg) => pkg.name));
  const materialized = new WeakSet<object>();
  const syncStaticToSandbox = (access: SandboxAccess): ReadonlySet<string> => {
    if (withFiles.length > 0 && !materialized.has(access)) {
      materialized.add(access);
      access.prepare(async (open) => {
        const sandbox = await open();
        await writeSkillPackagesToSandbox({ sandbox, skills: withFiles });
      });
    }
    return withFilesNames;
  };

  return {
    dynamic,
    static: staticSkills,
    syncStaticToSandbox,
  };
}

function normalizeInlineInstructions(
  instructions: InlineInstructionsDefinition | undefined,
  agentName: string,
): {
  readonly dynamic: readonly HarnessLayer[];
  readonly staticSystem: readonly string[];
  readonly staticUser: readonly StaticInstructionEntry[];
} {
  if (instructions === undefined) return { dynamic: [], staticSystem: [], staticUser: [] };
  const entries = Array.isArray(instructions) ? instructions : [instructions];
  const staticSystem: string[] = [];
  const staticUser: StaticInstructionEntry[] = [];
  const dynamic: HarnessLayer[] = [];

  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index]!;
    if (typeof entry === "string") {
      staticSystem.push(entry);
      continue;
    }
    if (isDynamicSentinel(entry)) {
      const slug = `instructions_${index}`;
      const rawEvaluate = dynamicEvaluate(entry);
      const resolver: ResolvedDynamicDefinition<"instructions"> = {
        evaluate: (async (ctx: never) => {
          const result = await rawEvaluate(ctx);
          if (typeof result === "string") {
            const trimmed = result.trim();
            return trimmed.length === 0 ? null : defineInstructions({ content: trimmed });
          }
          return result;
        }) as ResolvedDynamicDefinition<"instructions">["evaluate"],
        exportName: "default",
        kind: "instructions",
        logicalPath: `instructions/${slug}.ts`,
        slug,
        sourceId: `inline:${agentName}:instructions:${slug}`,
        sourceKind: "module",
      };
      dynamic.push(dynamicInstructionsLayer(resolver));
      continue;
    }
    const def = entry as InstructionsDefinition;
    const content = def.content.trim();
    if (content.length === 0) continue;
    if (def.role === "user") {
      staticUser.push({ content, name: `inline_${index}`, role: "user" });
    } else {
      staticSystem.push(content);
    }
  }

  return { dynamic, staticSystem, staticUser };
}

function isModelSelectionObject(value: unknown): value is PublicAgentModelSelectionDefinition<any> {
  return typeof value === "object" && value !== null && "model" in value;
}

async function resolveInlineDynamicModelChoice(
  result: PublicAgentDynamicModelResult,
  defaults: {
    readonly contextWindowTokens?: number;
    readonly reasoning?: AgentDefinition["reasoning"];
  },
): Promise<{ readonly choice: ModelChoice; readonly live?: ModelChoice }> {
  const rawModel = isModelSelectionObject(result) ? result.model : result;
  if (isRuntimeLanguageModel(rawModel) && !isDefinedModel(rawModel)) {
    const model = toAiSdkLanguageModel(rawModel);
    const selectionObj = isModelSelectionObject(result) ? result : undefined;
    const waits = selectionObj?.modelOptions?.experimentalCacheAwareWaits;
    if (waits !== undefined && typeof waits !== "boolean") {
      throw new Error(
        'Dynamic model resolver returned an invalid selection. "modelOptions.experimentalCacheAwareWaits" must be a boolean.',
      );
    }
    const reference: RuntimeModelReference = {
      id: String(rawModel.modelId || "custom-model"),
      ...((selectionObj?.modelContextWindowTokens ?? defaults.contextWindowTokens) !==
        undefined && {
        contextWindowTokens: selectionObj?.modelContextWindowTokens ?? defaults.contextWindowTokens,
      }),
      ...((selectionObj?.reasoning ?? defaults.reasoning) !== undefined && {
        reasoning: selectionObj?.reasoning ?? defaults.reasoning,
      }),
      ...(selectionObj?.modelOptions?.providerOptions !== undefined && {
        providerOptions: selectionObj.modelOptions.providerOptions,
      }),
      ...(selectionObj?.modelOptions?.promptCache !== undefined && {
        promptCache: selectionObj.modelOptions.promptCache,
      }),
      ...(selectionObj?.modelOptions?.experimentalCacheAwareWaits !== undefined && {
        experimentalCacheAwareWaits: selectionObj.modelOptions.experimentalCacheAwareWaits,
      }),
    };
    const choice: ModelChoice = { model, reference };
    return { choice, live: choice };
  }
  const selection = await resolveRuntimeModelSelection({
    durability: "live",
    modelMetadata: EMPTY_MODEL_METADATA,
    selection: result,
  });
  const reference: RuntimeModelReference = {
    ...selection.reference,
    ...(selection.reference.contextWindowTokens === undefined &&
      defaults.contextWindowTokens !== undefined && {
        contextWindowTokens: defaults.contextWindowTokens,
      }),
    ...(selection.reference.reasoning === undefined &&
      defaults.reasoning !== undefined && {
        reasoning: defaults.reasoning,
      }),
  };
  const choice: ModelChoice =
    selection.model === undefined
      ? { reference }
      : { model: selection.model as ModelChoice["model"], reference };
  return { choice, ...(choice.model !== undefined && { live: choice }) };
}

function buildInlineDynamicModelLayer(
  def: AgentDefinition,
  agentName: string,
): HarnessLayer | undefined {
  if (!isDynamicModelDefinition(def.model)) return undefined;
  const choose = authoredEvaluate(dynamicEvaluate(def.model));
  const defaults = {
    contextWindowTokens: def.modelContextWindowTokens,
    reasoning: def.reasoning,
  };
  return dynamicSlotLayer(
    { id: "model:agent", label: `${agentName}#model` },
    async (evaluation) => {
      const result = await choose(evaluation);
      try {
        const { choice, live } = await resolveInlineDynamicModelChoice(
          result as PublicAgentDynamicModelResult,
          defaults,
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

function buildInlineDefinedModelLayer(
  def: AgentDefinition,
  agentName: string,
): HarnessLayer | undefined {
  if (!isDefinedModel(def.model)) return undefined;
  const definedModel = def.model;
  return {
    id: "eve.model.defined",
    label: `${agentName}#model`,
    resolveModel: async () => {
      const selection = await resolveRuntimeModelSelection({
        durability: "live",
        modelMetadata: EMPTY_MODEL_METADATA,
        selection: definedModel,
      });
      const reference: RuntimeModelReference = {
        ...selection.reference,
        ...(selection.reference.contextWindowTokens === undefined &&
          def.modelContextWindowTokens !== undefined && {
            contextWindowTokens: def.modelContextWindowTokens,
          }),
        ...(selection.reference.reasoning === undefined &&
          def.reasoning !== undefined && {
            reasoning: def.reasoning,
          }),
      };
      return selection.model === undefined
        ? { reference }
        : { model: selection.model as ModelChoice["model"], reference };
    },
  };
}

function buildInlineHookLayers(
  hooks: AgentDefinition["hooks"],
  agentName: string,
  agentId: string,
  nodeId: string,
): readonly HarnessLayer[] {
  if (hooks === undefined || hooks.length === 0) return [];
  return hooks.map((hook, index) => {
    assertHookForm(hook, `defineAgent().hooks[${index}]`);
    const resolved: ResolvedHookDefinition = {
      events: hook.events as ResolvedHookDefinition["events"],
      exportName: "default",
      logicalPath: `hooks/hook-${index}.ts`,
      slug: `hook-${index}`,
      sourceId: `inline:${agentName}:hook:${index}`,
      sourceKind: "module",
    };
    return hookLayer(resolved, { name: agentId, nodeId });
  });
}

function buildInlineConnections(
  connections: AgentDefinition["connections"],
  agentName: string,
): {
  readonly dynamicLayers: readonly HarnessLayer[];
  readonly hasConnections: boolean;
  readonly staticConnections: readonly ResolvedConnectionDefinition[];
} {
  if (connections === undefined) {
    return { dynamicLayers: [], hasConnections: false, staticConnections: [] };
  }
  const staticConnections: ResolvedConnectionDefinition[] = [];
  const dynamicLayers: HarnessLayer[] = [];

  for (const [connectionName, entry] of Object.entries(connections)) {
    const resolved = resolveConnectionValue(
      {
        connectionName,
        exportName: "default",
        logicalPath: `connections/${connectionName}.ts`,
        sourceId: `inline:${agentName}:connection:${connectionName}`,
        sourceKind: "module",
      },
      entry,
      { kind: "application" },
    );
    if (resolved.kind === "dynamic") {
      dynamicLayers.push(connectionLayer(resolved.definition));
    } else {
      staticConnections.push(resolved.definition);
    }
  }

  return {
    dynamicLayers,
    hasConnections: staticConnections.length > 0 || dynamicLayers.length > 0,
    staticConnections,
  };
}

function composeInlineHarness(def: AgentDefinition): Harness | undefined {
  const compactionStrategy = def.experimental?.compaction;
  const compactionHarness =
    compactionStrategy === undefined
      ? undefined
      : defineHarness({ compact: adaptCompactionStrategy(compactionStrategy) });
  if (def.harness === undefined) return compactionHarness;
  if (compactionHarness === undefined) return def.harness;
  return stackOf([{ harness: def.harness, label: "inline" }]).naked
    ? def.harness
    : defineHarness({ use: [def.harness, compactionHarness] });
}

type InheritedServerSessionUsage = NonNullable<CoreAgentInput["limits"]>["sessionUsage"];

function toServerSubagentInput(
  name: string,
  def: InlineSubagentDefinition,
  lifecycle?: RuntimeStepLifecycle,
  inheritedApproval?: Approval,
  parentNodeId = "inline:agent",
  runtimeInstanceId?: string,
  inheritedSessionUsage?: InheritedServerSessionUsage,
  parentHasStableIdentity = false,
): CoreSubagentDefinition {
  const base = toServerCoreAgentInput(
    def,
    name,
    lifecycle,
    inheritedApproval,
    `${parentNodeId}/subagent:${name}`,
    runtimeInstanceId,
    inheritedSessionUsage,
    parentHasStableIdentity,
  );
  return bindCoreAgentStepLifecycle(
    {
      ...base,
      description: def.description ?? `Subagent ${name}.`,
    },
    coreAgentStepLifecycleOf(base),
  );
}

export function toServerCoreAgentInput(
  agent: DefinedAgent<any> | AgentDefinition,
  name = "agent",
  lifecycle?: RuntimeStepLifecycle,
  inheritedApproval?: Approval,
  nodeId?: string,
  runtimeInstanceId: string = crypto.randomUUID(),
  inheritedSessionUsage?: InheritedServerSessionUsage,
  parentHasStableIdentity?: boolean,
): CoreAgentInput {
  if (!isDefinedAgent(agent) && typeof (agent as { model?: unknown })?.model === "undefined") {
    throw new Error(
      `Expected an agent created with defineAgent({...}) or loadAgent(dir) for "${name}".`,
    );
  }
  const def = agent as AgentDefinition;
  const effectiveApproval = combineApproval(inheritedApproval, def.approval);
  const effectiveSessionUsage =
    def.limits?.sessionUsage !== undefined ? def.limits.sessionUsage : inheritedSessionUsage;
  const resolvedNodeId = nodeId ?? `inline:${name}`;
  const hasStableIdentity =
    parentHasStableIdentity !== undefined ? parentHasStableIdentity : name !== "agent";
  const safeAgent = name.replace(/[^a-zA-Z0-9._-]+/g, "_") || "agent";
  const isolatedSandboxAppRoot =
    def.sandbox === undefined
      ? undefined
      : join(tmpdir(), `eve-inline-sandbox-${safeAgent}-${crypto.randomUUID()}`);
  const sandboxInfo =
    def.sandbox === undefined
      ? undefined
      : normalizeInlineSandbox(def.sandbox, name, resolvedNodeId, isolatedSandboxAppRoot!);

  const tools: Record<string, ToolDefinition<any, any>> = { ...def.tools };
  if (sandboxInfo !== undefined && def.defaultTools !== false) {
    for (const [toolName, toolDef] of Object.entries(DEFAULT_SANDBOX_TOOLS)) {
      if (tools[toolName] === undefined) {
        tools[toolName] = toolDef;
      }
    }
  }

  const agentId = `inline:${name}:${runtimeInstanceId}`;
  const resolvedMemory = normalizeInlineMemory(def.memory, name, hasStableIdentity);
  const memoryLayers: HarnessLayer[] = [
    ...resolvedMemory.map((entry) => memoryLayer(entry, { nodeId: resolvedNodeId })),
    ...resolvedMemory
      .filter((entry) => entry.offersTools === true)
      .map((entry) => memoryToolsLayer(entry, { nodeId: resolvedNodeId })),
  ];

  const sandboxProvider = sandboxInfo?.environment.provider;
  const skillsInfo = normalizeInlineSkills(def.skills, name, sandboxProvider);
  const {
    dynamic: dynamicInstructionLayers,
    staticSystem,
    staticUser,
  } = normalizeInlineInstructions(def.instructions, name);
  const dynamicModelLayer = buildInlineDynamicModelLayer(def, name);
  const definedModelLayer = buildInlineDefinedModelLayer(def, name);
  const hookLayers = buildInlineHookLayers(def.hooks, name, agentId, resolvedNodeId);
  const connectionInfo = buildInlineConnections(def.connections, name);
  const userHarness = composeInlineHarness(def);

  const plan: AgentPlan = {
    ...(effectiveApproval !== undefined && { agentApproval: effectiveApproval }),
    connections: {
      dynamic: connectionInfo.dynamicLayers,
      hasAny: connectionInfo.hasConnections,
    },
    ...(userHarness !== undefined && { harness: userHarness }),
    hooks: hookLayers,
    id: name,
    instructions: {
      dynamic: dynamicInstructionLayers,
      ...(staticUser.length > 0 && { static: staticUser }),
    },
    memory: memoryLayers,
    model: {
      layers: [
        ...(definedModelLayer === undefined ? [] : [definedModelLayer]),
        ...(dynamicModelLayer === undefined ? [] : [dynamicModelLayer]),
      ],
    },
    nodeId: resolvedNodeId,
    ...(sandboxProvider !== undefined && { sandboxProvider }),
    schedules: [],
    skills: {
      dynamic: skillsInfo.dynamic,
      ...(skillsInfo.static.length > 0 && {
        static: skillsInfo.static,
        syncStaticToSandbox: skillsInfo.syncStaticToSandbox,
      }),
    },
    subagents: [],
    tools: { dynamic: [] },
  };

  const { harness, postLayers, preLayers } = planToCoreAgentLayers(plan);

  if (def.tool === "deferred") {
    throw new Error(
      `Agent "${name}" uses tool: "deferred", which is not supported by the inline embedded runtime.`,
    );
  }

  const subagents =
    def.subagents === undefined || def.tool === false
      ? undefined
      : Object.fromEntries(
          Object.entries(def.subagents).flatMap(([subName, subDef]) => {
            if (subDef.tool === "deferred") {
              throw new Error(
                `Subagent "${subName}" uses tool: "deferred", which is not supported by the inline embedded runtime.`,
              );
            }
            if (subDef.tool === false) return [];
            return [
              [
                subName,
                toServerSubagentInput(
                  subName,
                  subDef,
                  lifecycle,
                  effectiveApproval,
                  resolvedNodeId,
                  runtimeInstanceId,
                  effectiveSessionUsage,
                  hasStableIdentity,
                ),
              ] as const,
            ];
          }),
        );

  const staticModel =
    dynamicModelLayer === undefined && definedModelLayer === undefined
      ? (def.model as string | LanguageModel)
      : undefined;
  const hasLimits =
    def.limits?.sessionTimeoutMs !== undefined || effectiveSessionUsage !== undefined;

  const stepLifecycle =
    lifecycle !== undefined && (connectionInfo.hasConnections || sandboxInfo !== undefined)
      ? lifecycle.bindNode({
          agentId,
          agentName: name,
          ...(connectionInfo.hasConnections && {
            connections: () => connectionInfo.staticConnections,
          }),
          nodeId: resolvedNodeId,
          ...(sandboxInfo !== undefined && {
            sandbox: async () => {
              const manifest = await sandboxInfo.prepare();
              return {
                registry: sandboxInfo.registry,
                template: {
                  appRoot: isolatedSandboxAppRoot!,
                  preparedArtifacts: () => manifest,
                },
              };
            },
          }),
        })
      : undefined;

  return bindCoreAgentStepLifecycle(
    {
      ...(effectiveApproval !== undefined && { approval: effectiveApproval }),
      ...(def.compaction?.threshold !== undefined && {
        compaction: { threshold: def.compaction.threshold },
      }),
      ...(def.defaultTools !== undefined && { defaultTools: def.defaultTools }),
      harness,
      id: agentId,
      ...(staticSystem.length > 0 && { instructions: staticSystem }),
      ...(hasLimits && {
        limits: {
          ...(def.limits?.sessionTimeoutMs !== undefined && {
            sessionTimeoutMs: def.limits.sessionTimeoutMs,
          }),
          ...(effectiveSessionUsage !== undefined && {
            sessionUsage: effectiveSessionUsage,
          }),
        },
      }),
      ...(staticModel !== undefined && { model: staticModel }),
      ...(def.modelContextWindowTokens !== undefined && {
        modelContextWindowTokens: def.modelContextWindowTokens,
      }),
      name,
      nodeId: resolvedNodeId,
      ...(postLayers.length > 0 && { postLayers }),
      ...(preLayers.length > 0 && { preLayers }),
      ...(def.reasoning !== undefined && { reasoning: def.reasoning }),
      resolveModel: async (reference) => {
        if (reference.liveModelId !== undefined || reference.credentialed === true) {
          return await resolveRuntimeModelReference(reference);
        }
        return reference.id;
      },
      ...(subagents !== undefined && Object.keys(subagents).length > 0 && { subagents }),
      ...(Object.keys(tools).length > 0 && { tools }),
    },
    stepLifecycle,
  );
}
