import { normalizeAgentDefinition } from "#internal/authored-definition/core.js";
import { isDefinedAgent } from "#definitions/authoring/agent.js";
import type { ContextAccessor } from "#context/key.js";
import type {
  DynamicSubagentAgentConfig,
  DynamicSubagentModelReference,
} from "#shared/dynamic-agent-config.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#shared/agent-node-id.js";
import { currentModel } from "#definitions/harness/stack.js";
import { inheritsParentModel } from "#runtime/subagents/inherit-parent-model.js";
import { compiledBundleOf } from "#runtime/sessions/runtime-context-keys.js";
import { resolveRuntimeModelSelection } from "#runtime/agent/resolve-model.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { isDynamicSentinel } from "#dynamic/definition.js";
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
  if (definition.experimental !== undefined) {
    throw new Error(`${message} The "experimental" field cannot be selected at runtime.`);
  }
  if (isDynamicModelDefinition(definition.model)) {
    throw new Error(`${message} The returned "model" must be static.`);
  }
  const compactionModel = definition.compaction?.model;
  if (isDynamicSentinel(compactionModel)) {
    throw new Error(`${message} The returned "compaction.model" must be static.`);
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
    if (compactionModel !== undefined) {
      compaction.model = await normalizeDurableModelSelection({
        modelMetadata: input.modelMetadata,
        selection: {
          model: compactionModel,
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
