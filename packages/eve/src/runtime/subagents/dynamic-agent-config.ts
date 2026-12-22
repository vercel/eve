import { normalizeAgentDefinition } from "#internal/authored-definition/core.js";
import { isDefinedAgent } from "#definitions/authoring/agent.js";
import type { ContextAccessor } from "#context/key.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import { evaluateBoundDynamicSubagent } from "#execution/agent-sessions/remote-credentials.js";
import {
  createMaxStepsHarness,
  staticMaxStepsHarnessSpecOf,
} from "#execution/core/max-steps-harness.js";
import type {
  DynamicSubagentAgentConfig,
  DynamicSubagentExperimentalConfig,
  DynamicSubagentHarnessConfig,
  DynamicSubagentModelReference,
} from "#shared/dynamic-agent-config.js";
import { resolveHarnessMount, type HarnessMount } from "#shared/harness-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { currentModel } from "#definitions/harness/stack.js";
import { inheritsParentModel } from "#runtime/subagents/inherit-parent-model.js";
import type { ResolvedDynamicSubagentResolver } from "#runtime/subagents/registry.js";
import { compiledBundleOf, type CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import { resolveRuntimeModelSelection } from "#runtime/agent/resolve-model.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import {
  isDynamicModelDefinition,
  type AgentReasoningDefinition,
  type AgentToolExposure,
  type RuntimeModelReference,
} from "#shared/agent-definition.js";

export {
  assertDynamicSubagentConfigSelected,
  type DynamicSubagentAgentConfig,
  type DynamicSubagentModelReference,
} from "#shared/dynamic-agent-config.js";

export async function normalizeDynamicSubagentAgentConfig(input: {
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly name: string;
  readonly parentModel?: RuntimeModelReference;
  readonly parentNodeId?: string;
  readonly state: ContextAccessor;
  readonly value: unknown;
}): Promise<DynamicSubagentAgentConfig> {
  const message = `Dynamic subagent "${input.name}" must return defineAgent(...), defineRemoteAgent(...), or null.`;
  const definition = parseDefinedAgent(input.value, message);

  if (!definition.description) {
    throw new Error(`${message} The "description" field is required.`);
  }
  if (definition.build !== undefined) {
    throw new Error(
      `${message} The "build" field cannot be selected at runtime. Declare packaging configuration such as build.externalDependencies on the root agent in agent/agent.ts.`,
    );
  }
  if (definition.defaultTools !== undefined) {
    throw new Error(`${message} The "defaultTools" field cannot be selected at runtime.`);
  }
  if (definition.experimental?.workflow !== undefined) {
    throw new Error(`${message} The "experimental.workflow" field cannot be selected at runtime.`);
  }
  if (isDynamicModelDefinition(definition.model)) {
    throw new Error(`${message} The returned "model" must be static.`);
  }
  if (definition.limits?.sessionUsage !== undefined) {
    throw new Error(
      `${message} The "limits.sessionUsage" field cannot be selected at runtime; the root agent's \`sessionUsage\` applies.`,
    );
  }
  if (definition.approval !== undefined) {
    throw new Error(
      `${message} The "approval" field cannot be selected at runtime; the root agent's \`approval\` applies.`,
    );
  }

  const config: {
    compaction?: DynamicSubagentAgentConfig["compaction"];
    description: string;
    experimental?: DynamicSubagentExperimentalConfig;
    limits?: DynamicSubagentAgentConfig["limits"];
    model: DynamicSubagentModelReference;
    reasoning?: AgentReasoningDefinition;
    tool?: AgentToolExposure;
  } = {
    description: definition.description,
    model:
      parentProviderModel(input.state, input.value, input.parentModel, input.parentNodeId) ??
      (await normalizeDurableModelSelection({
        modelMetadata: input.modelMetadata,
        selection: {
          model: definition.model,
          modelContextWindowTokens:
            definition.modelContextWindowTokens ??
            parentContextWindow(input.state, definition.model, input.parentModel),
          modelOptions: definition.modelOptions,
        },
      })),
  };

  if (definition.compaction !== undefined) {
    const compaction: {
      model?: DynamicSubagentModelReference;
      thresholdPercent?: number;
    } = {};
    if (definition.compaction.model !== undefined) {
      compaction.model = await normalizeDurableModelSelection({
        modelMetadata: input.modelMetadata,
        selection: {
          model: definition.compaction.model,
          modelContextWindowTokens: definition.compaction.modelContextWindowTokens,
          modelOptions: definition.modelOptions,
        },
      });
    }
    if (definition.compaction.threshold !== undefined) {
      compaction.thresholdPercent = definition.compaction.threshold;
    }
    config.compaction = compaction;
  }
  if (definition.experimental !== undefined) {
    const experimental: {
      eagerToolExecution?: boolean;
      harness?: DynamicSubagentHarnessConfig;
    } = {};
    if (definition.experimental.eagerToolExecution !== undefined) {
      experimental.eagerToolExecution = definition.experimental.eagerToolExecution;
    }
    if (definition.experimental.harness !== undefined) {
      experimental.harness = serializeDynamicSubagentHarness(definition.experimental.harness);
    }
    if (Object.keys(experimental).length > 0) {
      config.experimental = experimental;
    }
  }
  if (definition.limits !== undefined) {
    config.limits = definition.limits;
  }
  if (definition.reasoning !== undefined) {
    config.reasoning = definition.reasoning;
  }
  if (definition.tool !== undefined) {
    config.tool = definition.tool;
  }

  return config;
}

function parseDefinedAgent(value: unknown, message: string) {
  if (!isDefinedAgent(value)) {
    throw new Error(`${message} Wrap a returned agent object in defineAgent({...}) from "eve".`);
  }
  return normalizeAgentDefinition(value, message);
}

export async function resolveDynamicSubagentHarness(input: {
  readonly abortSignal?: AbortSignal;
  readonly bundle: CompiledBundle;
  readonly harness: DynamicSubagentHarnessConfig;
}): Promise<HarnessMount> {
  const { bundle, harness } = input;
  if (harness === false) return false;
  if (harness.kind === "max-steps") {
    const built = createMaxStepsHarness(harness.limit, {
      ...(harness.onExceed !== undefined && { onExceed: harness.onExceed }),
    });
    return harness.replace === true ? { replace: built } : built;
  }
  const resolver = findDynamicSubagentResolver(bundle);
  const binding = harness.binding as DynamicRemoteBinding | undefined;
  if (resolver === undefined || binding === undefined) {
    throw new Error(
      `Dynamic subagent "${bundle.turnAgent.id}" selected a custom experimental.harness, but this deployment cannot rebuild it from what the parent session kept for its child.`,
    );
  }
  const value = await evaluateBoundDynamicSubagent({
    abortSignal: input.abortSignal,
    binding,
    purpose: "a dynamic subagent's experimental.harness",
    resolver,
  });
  const message = `Dynamic subagent "${resolver.name}" must return defineAgent(...) with experimental.harness.`;
  const resolvedHarness = parseDefinedAgent(value, message).experimental?.harness;
  if (resolvedHarness === undefined) {
    throw new Error(
      `Dynamic subagent "${resolver.name}" no longer resolves an experimental.harness for its child session.`,
    );
  }
  return resolvedHarness;
}

function findDynamicSubagentResolver(
  bundle: CompiledBundle,
): ResolvedDynamicSubagentResolver | undefined {
  if (bundle.nodeId === undefined) return undefined;
  for (const node of bundle.graph.nodesByNodeId.values()) {
    const match = node.subagentRegistry.dynamicResolvers.find(
      (resolver) => resolver.nodeId === bundle.nodeId,
    );
    if (match !== undefined) return match;
  }
  return undefined;
}

function serializeDynamicSubagentHarness(mount: HarnessMount): DynamicSubagentHarnessConfig {
  const { harness, replaceDefaults } = resolveHarnessMount(mount);
  if (harness === undefined) return false;
  const spec = staticMaxStepsHarnessSpecOf(harness);
  if (spec === undefined) return { kind: "resolver" };
  return replaceDefaults ? { ...spec, replace: true } : spec;
}

async function normalizeDurableModelSelection(input: {
  readonly modelMetadata: () => Promise<ModelMetadata>;
  readonly selection: Parameters<typeof resolveRuntimeModelSelection>[0]["selection"];
}): Promise<DynamicSubagentModelReference> {
  const resolved = await resolveRuntimeModelSelection({
    durability: "durable",
    modelMetadata: input.modelMetadata,
    selection: input.selection,
  });
  return resolved.reference;
}

function parentProviderModel(
  state: ContextAccessor,
  definition: unknown,
  parentModel?: RuntimeModelReference,
  parentNodeId?: string,
): DynamicSubagentModelReference | undefined {
  if (!inheritsParentModel(definition)) return undefined;
  const parent = currentModel(state) ?? parentModel ?? compiledBundleOf(state)?.turnAgent.model;
  if (parent?.source === undefined) return undefined;
  const { liveModelId: _liveModelId, reasoning: _reasoning, ...reference } = parent;
  return {
    ...reference,
    sourceNodeId:
      reference.sourceNodeId ??
      parentNodeId ??
      compiledBundleOf(state)?.nodeId ??
      ROOT_COMPILED_AGENT_NODE_ID,
  };
}

function parentContextWindow(
  state: ContextAccessor,
  model: unknown,
  parentModel?: RuntimeModelReference,
): number | undefined {
  if (typeof model !== "string") return undefined;
  const parent = currentModel(state) ?? parentModel ?? compiledBundleOf(state)?.turnAgent.model;
  return parent?.id === model ? parent.contextWindowTokens : undefined;
}
