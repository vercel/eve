import { buildAdapterContext } from "#channel/adapter-context.js";
import { type ChannelAdapter, type ChannelAdapterContext } from "#channel/adapter.js";
import type { SandboxState } from "#sandbox/state.js";
import {
  AuthKey,
  CapabilitiesKey,
  ChannelInstrumentationKey,
  InitiatorAuthKey,
  LocalDevRequestKey,
  type LocalDevRequestProvenance,
  ParentSessionKey,
  SteeredByKey,
  TraceRootKey,
} from "#context/keys.js";
import { ConversationContextKey } from "#context/conversation-context.js";
import { ContextContainer } from "#context/container.js";
import { ChannelKey } from "#runtime/sessions/runtime-context-keys.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";
import { sessionAgent } from "#definitions/agent.js";
import { deserializeContext } from "#runtime/sessions/serialize-context.js";
import type { HarnessSessionBase } from "#harness/types.js";
import { enterSessionProjection } from "#harness/session-machine/current.js";
import { assertUniqueCoordinationCallIds } from "#execution/tool-port/coordination.js";
import {
  activeTurnId,
  runtimeWait,
  storedProjection,
  turnPosition,
} from "#harness/session-machine/view.js";
import type { RuntimeActionResult, RuntimeWorkflowTaskRequest } from "#shared/action-types.js";
import type { SessionAuthContext, SessionParent, SessionTraceRoot } from "#channel/types.js";
import type { ContextReader } from "#context/key.js";
import { resolveTraceRootSessionId } from "#context/trace-root.js";
import { type DurableSessionState, readDurableSession } from "#execution/durable-session-store.js";
import { hydrateDurableSession } from "#execution/session.js";
import { buildSubagentRunInput } from "#subagents/tool.js";
import type { WorkflowToolRunOwner } from "#execution/tools/workflow/messages.js";
import { readDynamicSubagentSelections } from "#compiler/stack/subagents.js";
import type { DynamicSubagentSelections } from "#execution/agent-sessions/target.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import type { WorkflowAgentMetadata } from "#tools/workflow-definition.js";

export interface CoordinationDispatchInput {
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly workflowToolRunOwner: WorkflowToolRunOwner;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
}

export interface CoordinationDispatchResult {
  readonly results: readonly RuntimeActionResult[];
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
  readonly pending: PendingDispatch;
}

import type { PendingDispatch } from "#harness/session-machine/host-transitions.js";
export type { PendingDispatch };

export interface PreparedCoordinationDispatch<PlanEntry = RuntimeWorkflowTaskRequest> {
  readonly adapter: ChannelAdapter;
  readonly adapterCtx: ChannelAdapterContext;
  readonly auth: Parameters<typeof buildSubagentRunInput>[0]["auth"];
  readonly batch: DispatchBatch;
  readonly owner: SessionAgent;
  readonly capabilities: Parameters<typeof buildSubagentRunInput>[0]["capabilities"];
  readonly channelMetadata: Parameters<typeof buildSubagentRunInput>[0]["channelMetadata"];
  readonly dynamicSubagentSelections: DynamicSubagentSelections;
  readonly inheritedConversation: Parameters<
    typeof buildSubagentRunInput
  >[0]["inheritedConversation"];
  readonly initiatorAuth: Parameters<typeof buildSubagentRunInput>[0]["initiatorAuth"];
  readonly localDevRequest?: LocalDevRequestProvenance;
  readonly parentSession: SessionParent | undefined;
  readonly sandboxSessionId: string;
  readonly sandboxState?: SandboxState;
  readonly serializedContext: Record<string, unknown>;
  readonly plan: readonly PlanEntry[];
  readonly session: HarnessSessionBase;
  readonly sessionState: DurableSessionState;
  readonly steeredBy: readonly SessionAuthContext[];
  readonly traceRoot?: SessionTraceRoot;
  readonly workflowAgents: Readonly<Record<string, WorkflowAgentMetadata>>;
}

export async function prepareCoordinationDispatch(input: {
  readonly serializedContext: Record<string, unknown>;
  readonly sessionState: DurableSessionState;
}): Promise<PreparedCoordinationDispatch | undefined> {
  const durableSession = readDurableSession(input.sessionState);
  const waiting = runtimeWait(durableSession.state);
  if (waiting === undefined) return undefined;
  const requests = waiting.tasks;
  if (requests.length === 0) return undefined;
  const turnId =
    waiting.event.turnId || activeTurnId(turnPosition(storedProjection(durableSession.state)));
  const ctx = await deserializeContext(input.serializedContext);
  const prepared = await prepareActionDispatch({
    batch: { event: { ...waiting.event, turnId }, requests },
    ctx,
    durableSession,
    plan: () => requests,
    serializedContext: input.serializedContext,
  });
  return { ...prepared, sessionState: input.sessionState };
}

interface DispatchBatch {
  readonly event: {
    readonly sequence: number;
    readonly stepIndex: number;
    readonly turnId: string;
  };
  readonly requests: readonly { readonly callId: string }[];
}

export async function prepareActionDispatch<PlanEntry>(input: {
  readonly batch: DispatchBatch;
  readonly ctx: ContextContainer;
  readonly durableSession: Awaited<ReturnType<typeof readDurableSession>>;
  readonly plan: (input: {
    readonly ctx: ContextContainer;
    readonly requests: DispatchBatch["requests"];
    readonly session: HarnessSessionBase;
  }) => readonly PlanEntry[];
  readonly serializedContext: Record<string, unknown>;
}): Promise<Omit<PreparedCoordinationDispatch<PlanEntry>, "sessionState">> {
  const { batch, durableSession } = input;
  assertUniqueCoordinationCallIds(batch.requests);

  const ctx = input.ctx;
  enterSessionProjection(ctx, durableSession.state);
  const owner = sessionAgent(ctx);
  const session = hydrateDurableSession(durableSession);
  const adapter = ctx.require(ChannelKey);

  const plan = input.plan({
    ctx,
    requests: batch.requests,
    session,
  });

  const { sandboxSessionId, sandboxState } = resolveSessionSandboxTarget(adapter.state, session);

  return {
    adapter,
    adapterCtx: buildAdapterContext(adapter, ctx),
    auth: ctx.get(AuthKey) ?? null,
    batch,
    capabilities: ctx.get(CapabilitiesKey),
    channelMetadata: ctx.get(ChannelInstrumentationKey),
    dynamicSubagentSelections: readDynamicSubagentSelections(ctx),
    inheritedConversation: ctx.get(ConversationContextKey),
    initiatorAuth: ctx.get(InitiatorAuthKey) ?? null,
    localDevRequest: ctx.get(LocalDevRequestKey),
    owner,
    parentSession: ctx.get(ParentSessionKey),
    plan,
    sandboxSessionId,
    sandboxState,
    serializedContext: input.serializedContext,
    session,
    steeredBy: ctx.get(SteeredByKey) ?? [],
    traceRoot: childTraceRoot(ctx, session.sessionId),
    workflowAgents: owner.delegates(ctx),
  };
}

function childTraceRoot(ctx: ContextReader, sessionId: string): SessionTraceRoot | undefined {
  if (ctx.get(TraceRootKey) === undefined) return undefined;
  return { kind: "inherited", sessionId: resolveTraceRootSessionId(ctx, sessionId) };
}

export function resolveSessionSandboxTarget(
  adapterState: unknown,
  session: { readonly sandboxState?: SandboxState; readonly sessionId: string },
): { readonly sandboxSessionId: string; readonly sandboxState: SandboxState | undefined } {
  const rawSessionId =
    typeof adapterState === "object" && adapterState !== null
      ? (adapterState as Record<string, unknown>).sandboxSessionId
      : undefined;
  const parentState =
    typeof adapterState === "object" && adapterState !== null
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
