import type { AgentSessionRuntimeOverrides } from "#shared/agent-definition.js";
import type { BackgroundTaskOutputObserver as TaskOutputObserver } from "#harness/types.js";

import type {
  ChannelInstrumentationProjection,
  CrossChannelToFn,
} from "#shared/channel-context.js";
import type {
  ChannelDeliveryMetadata,
  SessionAuthContext,
  SessionCallback,
  SessionCapabilities,
  SessionParent,
  SessionTraceSeed,
  SessionTraceRoot,
  SessionTurn,
} from "#shared/session-types.js";
import { ContextKey } from "#context/key.js";
import type { StubScope } from "#shared/tool-stubs.js";
import {
  SESSION_INBOX_CONTEXT_KEY,
  type SessionInboxAddress,
} from "#shared/session-inbox-address.js";
import {
  EARLIER_REMOTE_CALLER_CONTEXT_KEY_NAME,
  SESSION_CALLBACK_CONTEXT_KEY_NAME,
  STUB_CONTEXT_KEY,
} from "#context/key-names.js";
import type { HandleEventFn } from "#harness/types.js";
import type { UploadPolicy } from "#shared/upload-policy.js";
import type { Scope } from "#protocol/session-events/envelope.js";
import type { DataEmittedData } from "#protocol/session-events/families/data.js";
import type { InstrumentationChannel } from "#shared/instrumentation-channel.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";
import type { SandboxAccess, SandboxSessionEndReason } from "#shared/sandbox-session.js";
import type { RuntimeModel, RuntimeModelReference } from "#shared/agent-definition.js";
import type { SessionPredecessor } from "#protocol/session-events/families/session.js";
import type { ConnectionRegistry } from "#shared/connection-registry.js";

export type {
  SessionAuthContext,
  SessionParent,
  SessionTraceRoot,
  SessionTraceSeed,
  SessionTurn,
} from "#shared/session-types.js";
export type { SessionPredecessor } from "#protocol/session-events/families/session.js";

/**
 * Auth metadata on the active session.
 *
 * `current` is the caller of the most recent request.
 * `initiator` is the caller who originally created the session.
 * `steeredBy` holds the people whose messages joined the running turn.
 */
export interface SessionAuth {
  readonly current: SessionAuthContext | null;
  readonly initiator: SessionAuthContext | null;
  /**
   * The people other than `current` whose messages joined the running turn since `current` last
   * sent a message or approved a call. Set only while there is at least one; absent otherwise,
   * including in a session with one person.
   */
  readonly steeredBy?: readonly SessionAuthContext[];
}

export interface Session {
  readonly auth: SessionAuth;
  readonly parent?: SessionParent;
  readonly predecessor?: SessionPredecessor;
  readonly sessionId: string;
  readonly turn: SessionTurn;
}

export interface AgentIdentity {
  readonly defaultModelId?: string;
  readonly id: string;
  readonly name?: string;
  readonly nodeId?: string;
}

export const AgentIdentityKey = /*#__PURE__*/ new ContextKey<AgentIdentity>("eve.agentIdentity");
export const AuthKey = /*#__PURE__*/ new ContextKey<SessionAuthContext | null>("eve.auth");
export const ToolStubsKey = /*#__PURE__*/ new ContextKey<StubScope>(STUB_CONTEXT_KEY);

export const TaskOutputObserverKey = /*#__PURE__*/ new ContextKey<TaskOutputObserver>(
  "eve.taskOutputObserver",
);
export const InitiatorAuthKey = /*#__PURE__*/ new ContextKey<SessionAuthContext | null>(
  "eve.initiatorAuth",
);
export const SteeredByKey = /*#__PURE__*/ new ContextKey<readonly SessionAuthContext[]>(
  "eve.steeredBy",
);
export const SessionIdKey = /*#__PURE__*/ new ContextKey<string>("eve.sessionId");
export const LiveCacheScopeKey = /*#__PURE__*/ new ContextKey<string>("eve.liveCacheScope");
export const ConversationIdKey = /*#__PURE__*/ new ContextKey<string>("eve.conversationId");
export const SessionInboxKey = /*#__PURE__*/ new ContextKey<SessionInboxAddress>(
  SESSION_INBOX_CONTEXT_KEY,
);
export const ContinuationTokenKey = /*#__PURE__*/ new ContextKey<string>("eve.continuationToken");
export const ContinuationHookTokensKey = /*#__PURE__*/ new ContextKey<readonly string[]>(
  "eve.continuationHookTokens",
);
export const ChannelRequestIdKey = /*#__PURE__*/ new ContextKey<string>("eve.channelRequestId");
export interface LocalDevRequestProvenance {
  readonly address: string;
  readonly interactiveClient: boolean;
  readonly signature: string;
}
export const LocalDevRequestKey = /*#__PURE__*/ new ContextKey<LocalDevRequestProvenance>(
  "eve.internal.localDevRequest",
);
export const OccurrenceIdKey = /*#__PURE__*/ new ContextKey<string>("eve.scheduleOccurrenceId");
export const ScheduleIdKey = /*#__PURE__*/ new ContextKey<string>("eve.scheduleId");
export const ScheduleInstanceKey = /*#__PURE__*/ new ContextKey<string>("eve.scheduleInstance");
export const SessionTitleKey = /*#__PURE__*/ new ContextKey<string>("eve.sessionTitle");
export const ChannelDeliveryKey = /*#__PURE__*/ new ContextKey<ChannelDeliveryMetadata>(
  "eve.channelDelivery",
);
export const TurnDeliveryIdsKey = /*#__PURE__*/ new ContextKey<readonly string[]>(
  "eve.turnDeliveryIds",
);
export interface HistoryState {
  readonly announcements?: Readonly<Record<string, string>>;
  readonly messages?: Readonly<Record<string, string>>;
}
export const HistoryStateKey = /*#__PURE__*/ new ContextKey<HistoryState>("eve.historyState");
export interface OfferedCatalogTools {
  readonly connections: boolean;
  readonly searchableSkills: boolean;
  readonly skills: boolean;
  readonly subscriptions: boolean;
  readonly tools: boolean;
}
export const ChannelInstrumentationKey =
  /*#__PURE__*/ new ContextKey<ChannelInstrumentationProjection>("eve.channelInstrumentation");
export const ParentSessionKey = /*#__PURE__*/ new ContextKey<SessionParent>("eve.parentSession");
export const SessionPredecessorKey = /*#__PURE__*/ new ContextKey<SessionPredecessor>(
  "eve.sessionPredecessor",
);
export const TraceRootKey = /*#__PURE__*/ new ContextKey<SessionTraceRoot>("eve.traceRoot");
export const ParentTraceContextKey = /*#__PURE__*/ new ContextKey<SessionTraceSeed>(
  "eve.parentTraceContext",
);

export const SessionTraceSeedKey = /*#__PURE__*/ new ContextKey<SessionTraceSeed>(
  "eve.sessionTraceSeed",
);
export const OtelTraceEnabledKey = /*#__PURE__*/ new ContextKey<boolean>("eve.otelTraceEnabled");

export const CapabilitiesKey = /*#__PURE__*/ new ContextKey<SessionCapabilities>(
  "eve.capabilities",
);

export const SessionCallbackKey = /*#__PURE__*/ new ContextKey<SessionCallback>(
  SESSION_CALLBACK_CONTEXT_KEY_NAME,
);

export const EarlierRemoteCallerKey = /*#__PURE__*/ new ContextKey<number>(
  EARLIER_REMOTE_CALLER_CONTEXT_KEY_NAME,
);

export const SessionKey = /*#__PURE__*/ new ContextKey<Session>("eve.session");
export const SandboxKey = /*#__PURE__*/ new ContextKey<SandboxAccess>("eve.sandbox");
export const SandboxTerminalCleanupKey = /*#__PURE__*/ new ContextKey<
  (reason: SandboxSessionEndReason) => Promise<void>
>("eve.internal.sandboxTerminalCleanup");
export const HandleEventKey = /*#__PURE__*/ new ContextKey<HandleEventFn>(
  "eve.internal.handleEvent",
);
export const ToolChannelKey = /*#__PURE__*/ new ContextKey<{
  readonly channel: InstrumentationChannel;
  readonly to: CrossChannelToFn;
}>("eve.internal.toolChannel");

export interface LiveDynamicModelSelection {
  readonly model?: RuntimeModel;
  readonly reference: RuntimeModelReference;
}

export const DynamicSubagentAgentConfigKey =
  /*#__PURE__*/ new ContextKey<DynamicSubagentAgentConfig>("eve.dynamicSubagentAgentConfig");

export const AgentSessionRuntimeOverridesKey =
  /*#__PURE__*/ new ContextKey<AgentSessionRuntimeOverrides>("eve.agentSessionRuntimeOverrides");

export interface DurableDynamicSkillMetadata {
  readonly name: string;
  readonly deferred?: true;
  readonly description: string;
  readonly markdown: string;
  readonly revision?: string;
}

export const DynamicSkillSandboxKey = /*#__PURE__*/ new ContextKey<
  Readonly<Record<string, string>>
>("eve.dynamicSkillSandbox");

export const PendingDataPublicationsKey = /*#__PURE__*/ new ContextKey<
  { readonly data: DataEmittedData; readonly scope?: Scope }[]
>("eve.pendingDataPublications");

export const ConnectionRegistryKey = /*#__PURE__*/ new ContextKey<ConnectionRegistry>(
  "eve.connectionRegistry",
);
export const UploadPolicyKey = /*#__PURE__*/ new ContextKey<UploadPolicy>("eve.uploadPolicy");
export const AnswerRespondersKey = /*#__PURE__*/ new ContextKey<
  Readonly<Record<string, SessionAuthContext | null>>
>("eve.answerResponders");
