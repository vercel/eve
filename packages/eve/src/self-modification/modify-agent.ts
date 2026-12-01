import {
  defineAgent,
  defineDynamic,
  type AgentReasoningDefinition,
  type AgentStaticModelDefinition,
  type DynamicSubagentResult,
} from "eve";

import type { DynamicSentinel } from "#dynamic/definition.js";
import { inheritParentModel } from "#runtime/subagents/inherit-parent-model.js";
import { DEFAULT_AGENT_MODEL_ID, DEFAULT_AGENT_REASONING } from "#shared/default-agent-model.js";

type AgentDefinitionOptions = Parameters<typeof defineAgent>[0];
type DynamicFactory = Parameters<typeof defineDynamic>[0];
type DynamicContext = Parameters<DynamicFactory>[0];

export interface ModifyAgentActivation {
  readonly explicitModel?: AgentStaticModelDefinition;
  readonly explicitReasoning?: AgentReasoningDefinition;
  readonly boundReasoning?: AgentReasoningDefinition;
}

export interface ModifyAgentBackend {
  readonly approval?: AgentDefinitionOptions["approval"];
  readonly description: string;
  activate(
    ctx: DynamicContext,
  ): ModifyAgentActivation | null | Promise<ModifyAgentActivation | null>;
}

export function defineModifyAgent(
  backend: ModifyAgentBackend,
): DynamicSentinel<DynamicSubagentResult> {
  return defineDynamic(async (ctx) => {
    const activation = await backend.activate(ctx);
    if (activation === null) return null;
    const configuredModel = activation.explicitModel ?? ctx.model.id ?? undefined;
    const reasoning =
      activation.explicitReasoning ??
      activation.boundReasoning ??
      (configuredModel === undefined ? DEFAULT_AGENT_REASONING : undefined);
    const definition = {
      description: backend.description,
      model: configuredModel ?? DEFAULT_AGENT_MODEL_ID,
      reasoning,
    };
    const agent = defineAgent(
      backend.approval === undefined ? definition : { ...definition, approval: backend.approval },
    );
    return activation.explicitModel === undefined ? inheritParentModel(agent) : agent;
  });
}
