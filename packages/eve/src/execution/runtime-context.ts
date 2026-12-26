import type { RunInput, SessionAuthContext } from "#channel/types.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { setChannelContext } from "#execution/channel-context.js";
import {
  AgentIdentityKey,
  AgentSessionRuntimeOverridesKey,
  AuthKey,
  ToolStubsKey,
  CapabilitiesKey,
  ChannelInstrumentationKey,
  ChannelDeliveryKey,
  ChannelRequestIdKey,
  ContinuationHookTokensKey,
  ContinuationTokenKey,
  ConversationIdKey,
  DynamicSubagentAgentConfigKey,
  InitiatorAuthKey,
  OccurrenceIdKey,
  ParentSessionKey,
  ParentTraceContextKey,
  ScheduleIdKey,
  ScheduleInstanceKey,
  ScheduleNamespaceKey,
  EarlierRemoteCallerKey,
  SessionCallbackKey,
  SessionTitleKey,
  SteeredByKey,
  TraceRootKey,
} from "#context/keys.js";
import { deriveSessionTitle } from "#execution/eve-workflow-attributes.js";
import { SessionAgentKey } from "#execution/session/runtime-context-keys.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type { AgentSessionRuntimeOverrides } from "#shared/agent-definition.js";
import type { DynamicSubagentAgentConfig } from "#subagents/dynamic-agent-config.js";
import { readConversationId } from "#context/conversation-identity.js";
import { buildConversationContext } from "#channel/conversation-context.js";
import { ConversationContextKey } from "#context/conversation-context.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import { configuredModelIdOf } from "#models/options.js";

export function buildRunContext(input: {
  readonly agent: SessionAgent;
  readonly agentSessionRuntimeOverrides?: AgentSessionRuntimeOverrides;
  readonly dynamicSubagentAgentConfig?: DynamicSubagentAgentConfig;
  readonly run: RunInput;
}): ContextContainer {
  const { agent, run } = input;
  const ctx = new ContextContainer();
  const auth: SessionAuthContext | null = run.auth;
  const conversationId = readConversationId(run.conversationId);
  if (conversationId !== undefined) ctx.set(ConversationIdKey, conversationId);

  ctx.set(SessionAgentKey, agent);
  const defaultModelId = configuredModelIdOf(agent.config?.model);
  ctx.setVirtualContext(AgentIdentityKey, {
    ...(defaultModelId !== undefined && { defaultModelId }),
    id: agent.id,
    ...(agent.name !== undefined && { name: agent.name }),
    ...(agent.nodeId !== undefined && { nodeId: agent.nodeId }),
  });
  setChannelContext(ctx, run.adapter, { channelName: run.channelName });
  ctx.set(
    ConversationContextKey,
    buildConversationContext(run, resolveInstrumentationEnvironment()),
  );
  if (run.parent === undefined || run.traceRoot?.kind === "own") {
    const title = deriveSessionTitle(run.title ?? run.input.message);
    if (title !== undefined) ctx.set(SessionTitleKey, title);
  }

  if (run.channelMetadata !== undefined) {
    const existing = ctx.get(ChannelInstrumentationKey);
    ctx.set(ChannelInstrumentationKey, {
      channelType: existing?.channelType ?? run.channelMetadata.channelType,
      kind: existing?.kind ?? run.channelMetadata.kind,
      metadata: run.channelMetadata.metadata,
    });
  }

  if (run.continuationToken !== undefined) {
    ctx.set(ContinuationTokenKey, run.continuationToken);
    ctx.set(ContinuationHookTokensKey, [run.continuationToken]);
  }
  const ambient = contextStorage.getStore();
  const occurrenceId = run.schedule?.occurrenceId ?? ambient?.get(OccurrenceIdKey);
  if (occurrenceId !== undefined) ctx.set(OccurrenceIdKey, occurrenceId);
  ctx.set(AuthKey, auth);
  if (run.steeredBy !== undefined && run.steeredBy.length > 0) ctx.set(SteeredByKey, run.steeredBy);
  if (run.toolStubs !== undefined) ctx.set(ToolStubsKey, run.toolStubs);
  if (run.initiatorAuth !== undefined || run.input.message !== undefined) {
    ctx.set(InitiatorAuthKey, run.initiatorAuth ?? auth);
  }

  if (input.dynamicSubagentAgentConfig !== undefined) {
    ctx.set(DynamicSubagentAgentConfigKey, input.dynamicSubagentAgentConfig);
  }
  if (input.agentSessionRuntimeOverrides !== undefined) {
    ctx.set(AgentSessionRuntimeOverridesKey, input.agentSessionRuntimeOverrides);
  }

  if (run.capabilities !== undefined) {
    ctx.set(CapabilitiesKey, run.capabilities);
  }

  if (run.requestId !== undefined) {
    ctx.set(ChannelRequestIdKey, run.requestId);
  }

  const instance = run.schedule?.instance ?? ambient?.get(ScheduleInstanceKey);
  if (instance !== undefined) ctx.set(ScheduleInstanceKey, instance);
  const scheduleNamespace =
    run.parent !== undefined
      ? undefined
      : (run.scheduleNamespace ?? ambient?.get(ScheduleNamespaceKey));
  if (scheduleNamespace !== undefined) ctx.set(ScheduleNamespaceKey, scheduleNamespace);
  const scheduleId = run.schedule?.definition ?? ambient?.get(ScheduleIdKey);
  if (scheduleId !== undefined) {
    ctx.set(ScheduleIdKey, scheduleId);
  }

  if (run.delivery !== undefined) {
    ctx.set(ChannelDeliveryKey, run.delivery);
  }

  if (run.callback !== undefined) {
    ctx.set(SessionCallbackKey, run.callback);
  }
  if (run.callback !== undefined && run.earlierCallerProtocol !== undefined) {
    ctx.set(EarlierRemoteCallerKey, run.earlierCallerProtocol);
  }

  if (run.parent !== undefined) {
    ctx.set(ParentSessionKey, run.parent);
  }
  if (run.traceRoot !== undefined) {
    ctx.set(TraceRootKey, run.traceRoot);
  }

  if (run.parentTraceContext !== undefined) {
    ctx.set(ParentTraceContextKey, run.parentTraceContext);
  }

  return ctx;
}
