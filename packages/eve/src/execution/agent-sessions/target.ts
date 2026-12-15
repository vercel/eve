import { normalizeAgentMessage } from "#execution/agent-sessions/message.js";
import type { MessageContent } from "#shared/message-content.js";
import { NonRetryableError } from "#shared/run-errors.js";

import { createLogger } from "#context/logging.js";
import type { DynamicRemoteBinding } from "#definitions/remote.js";
import { ROOT_RUNTIME_AGENT_NODE_ID } from "#runtime/graph.js";
import type { CompiledBundle } from "#runtime/sessions/runtime-context-keys.js";
import type { PreparedRuntimeDelegationTool } from "#runtime/sessions/turn.js";
import type { DynamicSubagentAgentConfig } from "#runtime/subagents/dynamic-agent-config.js";
import type { DynamicRemoteAgentConfig } from "#runtime/subagents/dynamic-remote-agent-config.js";
import type {
  RuntimeAgentDispatchRequest,
  RuntimeRemoteAgentDispatchRequest,
  RuntimeSubagentDispatchRequest,
} from "#shared/action-types.js";
import type { JsonObject } from "#shared/json.js";
import type { SubagentInputSource } from "#subagents/tool.js";
import { AGENT_TOOL_DESCRIPTION, AGENT_TOOL_NAME } from "#tools/framework/agent-contract.js";

const log = createLogger("execution.agent-target");

export type DurableDynamicSubagentSelection =
  | {
      readonly agentConfig: DynamicSubagentAgentConfig;
      readonly kind: "subagent";
      readonly prepared: PreparedRuntimeDelegationTool;
      readonly remoteAgent?: never;
    }
  | {
      readonly agentConfig?: never;
      readonly kind: "remote";
      readonly prepared: PreparedRuntimeDelegationTool;
      readonly remoteAgent: DynamicRemoteAgentConfig;
      readonly binding?: DynamicRemoteBinding;
    }
  | null;

export type DynamicSubagentSelections = Readonly<Record<string, DurableDynamicSubagentSelection>>;

export interface AgentActionInput {
  readonly message: MessageContent<string | URL>;
  readonly outputSchema?: JsonObject;
  readonly target: string;
}

export type SubagentStartTarget =
  | {
      readonly kind: "local";
      readonly action: RuntimeSubagentDispatchRequest;
      readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
      readonly source: SubagentInputSource;
    }
  | {
      readonly kind: "remote";
      readonly action: RuntimeRemoteAgentDispatchRequest;
      readonly dynamicRemoteAgent?: DynamicRemoteAgentConfig;
    };

export function resolveAgentAction(input: {
  readonly bundle: CompiledBundle;
  readonly callId: string;
  readonly dynamicSelections: DynamicSubagentSelections;
  readonly input: AgentActionInput;
}): RuntimeAgentDispatchRequest {
  const definition = findAgentDefinition(input.bundle, input.dynamicSelections, input.input.target);
  if (definition === undefined) {
    throw new NonRetryableError(
      `Agent target "${input.input.target}" is not available to this agent.`,
    );
  }
  const common = {
    callId: input.callId,
    description: definition.description ?? "",
    input: agentActionInput(input.input),
    name: definition.name,
    nodeId: definition.nodeId,
  };
  return definition.kind === "remote"
    ? { ...common, kind: "remote-agent-call", remoteAgentName: definition.name }
    : { ...common, kind: "subagent-call", subagentName: definition.name };
}

export function remoteAgentNames(
  bundle: CompiledBundle,
  dynamicSelections: DynamicSubagentSelections,
): readonly string[] {
  const names = new Set(bundle.subagentRegistry.subagentsByName.keys());
  for (const selection of Object.values(dynamicSelections)) {
    if (selection !== null) names.add(selection.prepared.name);
  }
  return [...names].filter(
    (name) => findAgentDefinition(bundle, dynamicSelections, name)?.kind === "remote",
  );
}

function agentActionInput(input: AgentActionInput): JsonObject {
  return {
    message: normalizeAgentMessage(input.message),
    ...(input.outputSchema !== undefined && { outputSchema: input.outputSchema }),
  };
}

function findAgentDefinition(
  bundle: CompiledBundle,
  dynamicSelections: DynamicSubagentSelections,
  name: string,
) {
  const registered = bundle.subagentRegistry.subagentsByName.get(name);
  if (registered !== undefined) return registered.definition;
  const dynamic = Object.values(dynamicSelections).find(
    (selection) => selection !== null && selection.prepared.name === name,
  );
  if (dynamic != null) return dynamic.prepared;
  if (name === AGENT_TOOL_NAME && bundle.nodeId === undefined) {
    return {
      description: AGENT_TOOL_DESCRIPTION,
      kind: "subagent" as const,
      name: AGENT_TOOL_NAME,
      nodeId: ROOT_RUNTIME_AGENT_NODE_ID,
    };
  }
  return undefined;
}

export function resolveAgentStartTarget(input: {
  readonly action: RuntimeAgentDispatchRequest;
  readonly bundle: CompiledBundle;
  readonly dynamicSelections: DynamicSubagentSelections;
  readonly isRootSession: boolean;
}): SubagentStartTarget {
  const { action } = input;
  const registry = input.bundle.subagentRegistry.subagentsByNodeId;
  const isDynamicSubagent = input.bundle.subagentRegistry.dynamicNodeIds.has(action.nodeId);
  const dynamicSubagentSelection = isDynamicSubagent
    ? (input.dynamicSelections[action.nodeId] ?? undefined)
    : undefined;
  if (
    isDynamicSubagent &&
    (dynamicSubagentSelection === undefined ||
      (action.kind === "subagent-call" && dynamicSubagentSelection.kind !== "subagent") ||
      (action.kind === "remote-agent-call" && dynamicSubagentSelection.kind !== "remote"))
  ) {
    log.warn("dynamic subagent call blocked after availability changed", {
      callId: action.callId,
      nodeId: action.nodeId,
      subagentName: action.name,
    });
    throw new NonRetryableError(
      `Subagent "${action.name}" is not available in the current session context.`,
    );
  }
  if (isRecursiveAgentAction(action, registry) && !input.isRootSession) {
    log.warn("recursive agent call blocked outside the root session", {
      callId: action.callId,
      nodeId: action.nodeId,
      subagentName: action.subagentName,
    });
    throw new NonRetryableError('The built-in "agent" tool is only available to the root session.');
  }
  if (action.kind === "remote-agent-call") {
    return {
      action,
      dynamicRemoteAgent:
        dynamicSubagentSelection?.kind === "remote"
          ? dynamicSubagentSelection.remoteAgent
          : undefined,
      kind: "remote",
    };
  }
  const dynamicAgentConfig =
    dynamicSubagentSelection?.kind === "subagent"
      ? dynamicSubagentSelection.agentConfig
      : undefined;
  const registered = registry.get(action.nodeId);
  const description =
    dynamicAgentConfig?.description ??
    (registered?.definition.kind === "subagent" ? registered.definition.description : undefined);
  const source: SubagentInputSource =
    description === undefined ? { type: "runtime" } : { description, type: "local" };
  return { action, dynamicSubagentAgentConfig: dynamicAgentConfig, kind: "local", source };
}

function isRecursiveAgentAction(
  action: RuntimeAgentDispatchRequest,
  subagentsByNodeId: ReadonlyMap<string, unknown>,
): action is RuntimeSubagentDispatchRequest {
  return (
    action.kind === "subagent-call" &&
    action.subagentName === AGENT_TOOL_NAME &&
    !subagentsByNodeId.has(action.nodeId)
  );
}
