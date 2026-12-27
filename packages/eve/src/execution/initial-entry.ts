import { createChannelDeliveryMetadata } from "#channel/delivery-metadata.js";
import { validateDeliveryIdempotencyKey } from "#channel/delivery-idempotency.js";
import type { RunInput } from "#channel/types.js";
import { ContextContainer } from "#context/container.js";
import { SessionPredecessorKey } from "#context/keys.js";
import { serializeContext } from "#execution/session/serialize-context.js";
import type {
  AgentSessionRuntimeOverrides,
  AgentWorkflowRetentionDefinition,
} from "#shared/agent-definition.js";
import { agentLimits } from "#execution/core/effective-agent-config.js";
import { buildRunContext } from "#execution/runtime-context.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { initializeSessionInstrumentation } from "#instrumentation/runtime.js";
import type { SessionPredecessor } from "#protocol/session-events/families/session.js";
import {
  resolveSessionAgentFromSource,
  type RuntimeCompiledArtifactsSource,
} from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import {
  assertDynamicSubagentConfigSelected,
  type DynamicSubagentAgentConfig,
} from "#shared/dynamic-agent-config.js";
import { validateToolStubTargets } from "#tool-stubs/validate-targets.js";

export interface CompiledSessionRuntimeConfig {
  readonly agent?: never;
  readonly agentSessionRuntimeOverrides?: AgentSessionRuntimeOverrides;
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
  readonly nodeId?: string;
}

export interface AgentSessionRuntimeConfig {
  readonly agent: SessionAgent;
  readonly agentSessionRuntimeOverrides?: AgentSessionRuntimeOverrides;
  readonly compiledArtifactsSource?: never;
  readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
  readonly nodeId?: never;
}

export type SessionRuntimeConfig = CompiledSessionRuntimeConfig | AgentSessionRuntimeConfig;

export interface PreparedInitialEntry {
  readonly input: RunInput;
  readonly agent: SessionAgent;
  readonly entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">;
  readonly serializedContext: Record<string, unknown>;
}

export function resolveDefaultSessionRetention(
  agent: Pick<SessionAgent, "id" | "settings">,
): AgentWorkflowRetentionDefinition | undefined {
  if (agent.settings.retention !== undefined) return agent.settings.retention;
  const traceDecision = initializeSessionInstrumentation({
    agentName: agent.id,
    ctx: new ContextContainer(),
  });
  return traceDecision.action === "record" &&
    traceDecision.recordInputs &&
    traceDecision.recordOutputs
    ? undefined
    : 0;
}

export async function prepareInitialEntry(
  config: SessionRuntimeConfig,
  input: RunInput,
  predecessor?: SessionPredecessor,
): Promise<PreparedInitialEntry> {
  validateDeliveryIdempotencyKey(input.idempotencyKey);
  if (input.input.message !== undefined && input.delivery === undefined) {
    input = {
      ...input,
      delivery: createChannelDeliveryMetadata({
        channelKind: input.adapter.kind,
        channelName: input.channelName ?? input.adapter.kind,
        requestId: input.requestId,
      }),
    };
  }
  const conflictCommand = input.continuationConflictCommand;
  if (conflictCommand !== undefined && conflictCommand.delivery === undefined) {
    input = {
      ...input,
      continuationConflictCommand: { ...conflictCommand, delivery: input.delivery },
    };
  }
  const agent =
    config.agent ??
    (await resolveSessionAgentFromSource({
      compiledArtifactsSource: config.compiledArtifactsSource,
      ...(config.dynamicSubagentAgentConfig !== undefined && {
        dynamicSubagentAgentConfig: config.dynamicSubagentAgentConfig,
      }),
      nodeId: config.nodeId,
    }));
  assertDynamicSubagentConfigSelected(agent.configResolver, config.dynamicSubagentAgentConfig);
  if (
    agent.config !== undefined &&
    input.toolStubs !== undefined &&
    input.toolStubs.rootSessionId === undefined &&
    input.parent === undefined &&
    input.adapter.kind !== "subagent"
  ) {
    validateToolStubTargets(input.toolStubs.rules, agent.config);
  }
  const ctx = buildRunContext({
    agent,
    agentSessionRuntimeOverrides: config.agentSessionRuntimeOverrides,
    dynamicSubagentAgentConfig: config.dynamicSubagentAgentConfig,
    run: input,
  });
  if (predecessor !== undefined) ctx.set(SessionPredecessorKey, predecessor);
  const traceDecision = initializeSessionInstrumentation({
    agentName: agent.id,
    ctx,
  });
  const sessionTimeoutMs = agentLimits(agent, ctx)?.sessionTimeoutMs;
  const retention =
    agent.settings.retention ??
    (traceDecision.action === "record" && traceDecision.recordInputs && traceDecision.recordOutputs
      ? undefined
      : 0);
  const serializedContext = serializeContext(ctx);
  const entry: {
    -readonly [K in keyof PreparedInitialEntry["entry"]]: PreparedInitialEntry["entry"][K];
  } = {
    idempotencyKey: input.idempotencyKey,
    kind: "initial",
    input: input.input,
    serializedContext,
  };
  if (input.continuationConflictCommand !== undefined) {
    entry.continuationConflictCommand = input.continuationConflictCommand;
  }
  if (sessionTimeoutMs !== undefined) entry.sessionTimeoutMs = sessionTimeoutMs;
  if (retention !== undefined) entry.retention = retention;
  return { agent, entry, input, serializedContext };
}
