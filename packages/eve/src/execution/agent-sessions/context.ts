import type {
  ChannelInstrumentationProjection,
  SessionCapabilities,
  SessionParent,
  SessionTraceRoot,
} from "#channel/types.js";
import { ContinuationTokenKey, type LocalDevRequestProvenance } from "#context/keys.js";
import { readSerializedSessionSchedule, type SessionSchedule } from "#context/session-schedule.js";
import type { DynamicSubagentSelections } from "#execution/agent-sessions/target.js";
import type { PreparedCoordinationDispatch } from "#execution/coordination-dispatch-shared.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import type { DurableCompiledArtifactsSource } from "#runtime/durable-compiled-artifacts-source.js";
import type { SessionAgentReference } from "#runtime/sessions/session-agent.js";
import type { SandboxState } from "#sandbox/state.js";
import type { ConversationContext } from "#shared/conversation-context.js";
import { STUB_CONTEXT_KEY, type StubScope } from "#tool-stubs/types.js";
import type { WorkflowAgentMetadata } from "#tools/workflow-definition.js";
import {
  resolveToolCallAgentTrace,
  type AgentChildTraceDispatch,
} from "#tracing/eve/agent-trace-context-store.js";

export interface AgentSessionBundle {
  readonly nodeId?: string;
  readonly source: DurableCompiledArtifactsSource;
}

export interface AgentSessionOwner {
  readonly bundle: AgentSessionBundle;
}

export interface AgentSessionSandbox {
  readonly sessionId: string;
  readonly state?: SandboxState;
}

export interface AgentSessionLineage {
  readonly toolStubs?: StubScope;
  readonly agents: Readonly<Record<string, WorkflowAgentMetadata>>;
  readonly capabilities?: SessionCapabilities;
  readonly schedule?: SessionSchedule;
  readonly channelMetadata?: ChannelInstrumentationProjection;
  readonly continuationToken?: string;
  readonly conversation?: ConversationContext;
  readonly dynamicSelections: DynamicSubagentSelections;
  readonly remoteAgents?: readonly string[];
  readonly delegated?: boolean;
  readonly localDevRequest?: LocalDevRequestProvenance;
  readonly parent: SessionParent;
  readonly traceRoot?: SessionTraceRoot;
  readonly sandbox: AgentSessionSandbox;
  readonly trace: AgentChildTraceDispatch;
}

export type AgentSessionContext = AgentSessionLineage & AgentSessionOwner;

type CallerDispatch = Pick<
  PreparedCoordinationDispatch<unknown>,
  | "batch"
  | "owner"
  | "capabilities"
  | "channelMetadata"
  | "dynamicSubagentSelections"
  | "inheritedConversation"
  | "localDevRequest"
  | "sandboxSessionId"
  | "sandboxState"
  | "serializedContext"
  | "session"
  | "traceRoot"
  | "workflowAgents"
>;

export function agentSessionOwner(reference: SessionAgentReference): AgentSessionOwner {
  return { bundle: { nodeId: reference.nodeId, source: reference.source } };
}

export function ownerFieldsOf(input: AgentSessionOwner): AgentSessionOwner {
  return { bundle: input.bundle };
}

export function ownerReference(owner: AgentSessionOwner): SessionAgentReference {
  return { kind: "bundle", nodeId: owner.bundle.nodeId, source: owner.bundle.source };
}

export function captureAgentSessionContext(
  caller: CallerDispatch,
  callId: string,
): AgentSessionContext {
  const { batch, session } = caller;
  return {
    agents: caller.workflowAgents,
    toolStubs: caller.serializedContext[STUB_CONTEXT_KEY] as StubScope | undefined,
    ...agentSessionOwner(caller.owner.reference),
    capabilities: caller.capabilities,
    schedule: readSerializedSessionSchedule(caller.serializedContext),
    channelMetadata: caller.channelMetadata,
    continuationToken: caller.serializedContext[ContinuationTokenKey.name] as string | undefined,
    conversation: caller.inheritedConversation,
    dynamicSelections: caller.dynamicSubagentSelections,
    remoteAgents: caller.owner.roster(caller.dynamicSubagentSelections).remoteAgentNames(),
    delegated: hasDelegatedSessionContext(caller.serializedContext),
    localDevRequest: caller.localDevRequest,
    parent: {
      callId,
      rootSessionId: session.rootSessionId ?? session.sessionId,
      sessionId: session.sessionId,
      turn: { id: batch.event.turnId, sequence: batch.event.sequence },
    },
    sandbox: { sessionId: caller.sandboxSessionId, state: caller.sandboxState },
    traceRoot: caller.traceRoot,
    trace: resolveToolCallAgentTrace({
      callId,
      conversation: caller.inheritedConversation,
      serializedContext: caller.serializedContext,
      sessionId: session.sessionId,
      turnId: batch.event.turnId,
    }),
  };
}
