import { normalizeAgentDefinition } from "#internal/authored-definition/core.js";
import { isDefinedAgent } from "#definitions/authoring/agent.js";
import type { ContextAccessor } from "#context/key.js";
import { staticMaxStepsHarnessSpecOf } from "#execution/core/max-steps-harness.js";
import type {
  DynamicSubagentAgentConfig,
  DynamicSubagentExperimentalConfig,
  DynamicSubagentHarnessConfig,
  DynamicSubagentModelReference,
} from "#shared/dynamic-agent-config.js";
import { isHarness, type HarnessMount } from "#shared/harness-definition.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { currentModel } from "#definitions/harness/stack.js";
import { inheritsParentModel } from "#runtime/subagents/inherit-parent-model.js";
import { compiledBundleOf } from "#runtime/sessions/runtime-context-keys.js";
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
  if (!isDefinedAgent(input.value)) {
    throw new Error(`${message} Wrap a returned agent object in defineAgent({...}) from "eve".`);
  }
  const definition = normalizeAgentDefinition(input.value, message);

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

export function extractDynamicSubagentHarness(input: {
  readonly name: string;
  readonly value: unknown;
}): HarnessMount | undefined {
  const message = `Dynamic subagent "${input.name}" must return defineAgent(...) with experimental.harness.`;
  if (!isDefinedAgent(input.value)) {
    throw new Error(`${message} Wrap a returned agent object in defineAgent({...}) from "eve".`);
  }
  return normalizeAgentDefinition(input.value, message).experimental?.harness;
}

function serializeDynamicSubagentHarness(mount: HarnessMount): DynamicSubagentHarnessConfig {
  if (mount === false) return false;
  if (isHarness(mount)) {
    return staticMaxStepsHarnessSpecOf(mount) ?? { kind: "resolver" };
  }
  const spec = staticMaxStepsHarnessSpecOf(mount.replace);
  return spec !== undefined ? { replace: spec } : { kind: "resolver" };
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
