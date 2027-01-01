import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import type {
  ChannelInstrumentationProjection,
  SessionCapabilities,
  SessionParent,
  SessionTraceRoot,
} from "#channel/types.js";
import type { ContextContainer } from "#context/container.js";
import { ConversationContextKey, type ConversationContext } from "#context/conversation-context.js";
import type { ContextReader } from "#context/key.js";
import {
  CapabilitiesKey,
  ChannelInstrumentationKey,
  ContinuationTokenKey,
  LocalDevRequestKey,
  ParentSessionKey,
  SessionCallbackKey,
  TraceRootKey,
  type LocalDevRequestProvenance,
} from "#context/keys.js";
import { snapshotUrlGrants } from "#execution/core/seen-urls.js";
import { LiveStepScopeKey } from "#context/live-step-scope.js";
import type { HarnessSession } from "#harness/types.js";
import type { UrlGrant } from "#shared/url-grant.js";
import { readSerializedSessionSchedule, type SessionSchedule } from "#context/session-schedule.js";
import { resolveTraceRootSessionId } from "#context/trace-root.js";
import { readDynamicSubagentSelections } from "#execution/subagents/layer.js";
import { sessionAgent } from "#definitions/agent.js";
import { agentSessionOwner, type AgentSessionOwner } from "#execution/agent-sessions/owner.js";
import type { DynamicSubagentSelections } from "#execution/agent-sessions/target.js";
import type { HarnessSessionBase } from "#harness/types.js";
import {
  resolveToolCallAgentTrace,
  type AgentChildTraceDispatch,
} from "#instrumentation/tracing/eve/agent-invocation-coordinator.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";
import { serializeContext } from "#execution/session/serialize-context.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { SandboxState } from "#sandbox/state.js";
import { SUBAGENT_ADAPTER_KIND } from "#subagents/adapter-state.js";
import { STUB_CONTEXT_KEY, type StubScope } from "#tool-stubs/types.js";
import type { WorkflowAgentMetadata } from "#tools/workflow-definition.js";

export type AgentSessionContext = AgentSessionLineage & AgentSessionOwner;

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
  readonly urlGrants?: readonly UrlGrant[];
}

export interface AgentSessionSandbox {
  readonly sessionId: string;
  readonly state?: SandboxState;
}

export interface AgentSessionCallerDispatch {
  readonly batch: {
    readonly event: {
      readonly sequence: number;
      readonly stepIndex: number;
      readonly turnId: string;
    };
  };
  readonly capabilities?: SessionCapabilities;
  readonly channelMetadata?: ChannelInstrumentationProjection;
  readonly dynamicSubagentSelections: DynamicSubagentSelections;
  readonly inheritedConversation?: ConversationContext;
  readonly localDevRequest?: LocalDevRequestProvenance;
  readonly owner: SessionAgent;
  readonly sandboxSessionId: string;
  readonly sandboxState?: SandboxState;
  readonly serializedContext: Record<string, unknown>;
  readonly session: HarnessSessionBase;
  readonly traceRoot?: SessionTraceRoot;
  readonly urlGrants?: readonly UrlGrant[];
  readonly workflowAgents: Readonly<Record<string, WorkflowAgentMetadata>>;
}

export function resolveSessionSandboxTarget(
  adapterState: unknown,
  session: { readonly sandboxState?: SandboxState; readonly sessionId: string },
  adapterKind?: string,
): { readonly sandboxSessionId: string; readonly sandboxState: SandboxState | undefined } {
  const isSubagent = adapterKind === SUBAGENT_ADAPTER_KIND;
  const rawSessionId =
    isSubagent && typeof adapterState === "object" && adapterState !== null
      ? (adapterState as Record<string, unknown>).sandboxSessionId
      : undefined;
  const parentState =
    isSubagent && typeof adapterState === "object" && adapterState !== null
      ? ((adapterState as Record<string, unknown>).parentSandboxState as SandboxState | undefined)
      : undefined;
  return {
    sandboxSessionId:
      typeof rawSessionId === "string" && rawSessionId.length > 0
        ? rawSessionId
        : session.sessionId,
    sandboxState: session.sandboxState ?? parentState,
  };
}

function childTraceRoot(ctx: ContextReader, sessionId: string): SessionTraceRoot | undefined {
  if (ctx.get(TraceRootKey) === undefined) return undefined;
  return { kind: "inherited", sessionId: resolveTraceRootSessionId(ctx, sessionId) };
}

export function captureAgentSessionContextFromContainer(input: {
  readonly callId: string;
  readonly ctx: ContextContainer;
  readonly includeUrlGrants?: boolean;
  readonly sequence: number;
  readonly session: HarnessSessionBase;
  readonly turnId: string;
}): AgentSessionContext {
  const { callId, ctx, includeUrlGrants = false, sequence, session, turnId } = input;
  const owner = sessionAgent(ctx);
  const adapter = ctx.require(ChannelKey);
  const { sandboxSessionId, sandboxState } = resolveSessionSandboxTarget(
    adapter.state,
    session,
    adapter.kind,
  );
  const serializedContext = serializeContext(ctx);
  const liveHistory =
    ctx.get(LiveStepScopeKey)?.store.session().history ??
    (session as Partial<HarnessSession>).history ??
    [];
  const urlGrants = includeUrlGrants
    ? snapshotUrlGrants({
        ctx,
        isSubagent:
          ctx.get(ParentSessionKey) !== undefined ||
          ctx.get(SessionCallbackKey) !== undefined ||
          (session.rootSessionId !== undefined && session.rootSessionId !== session.sessionId),
        messages: liveHistory,
      })
    : [];
  return captureAgentSessionContext(
    {
      batch: { event: { sequence, stepIndex: 0, turnId } },
      capabilities: ctx.get(CapabilitiesKey),
      channelMetadata: ctx.get(ChannelInstrumentationKey),
      dynamicSubagentSelections: readDynamicSubagentSelections(ctx),
      inheritedConversation: ctx.get(ConversationContextKey),
      localDevRequest: ctx.get(LocalDevRequestKey),
      owner,
      sandboxSessionId,
      sandboxState,
      serializedContext,
      session,
      traceRoot: childTraceRoot(ctx, session.sessionId),
      ...(urlGrants.length > 0 && { urlGrants }),
      workflowAgents: owner.delegates(ctx),
    },
    callId,
  );
}

export function captureAgentSessionContext(
  caller: AgentSessionCallerDispatch,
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
    ...(caller.urlGrants !== undefined &&
      caller.urlGrants.length > 0 && { urlGrants: caller.urlGrants }),
  };
}
