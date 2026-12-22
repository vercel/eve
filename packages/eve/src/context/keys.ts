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

const eveKey = <T>(name: string): ContextKey<T> => new ContextKey<T>(`eve.${name}`);
const internalKey = <T>(name: string): ContextKey<T> => eveKey<T>(`internal.${name}`);

export const AgentIdentityKey = eveKey<AgentIdentity>("agentIdentity");
export const AuthKey = eveKey<SessionAuthContext | null>("auth");
export const ToolStubsKey = new ContextKey<StubScope>(STUB_CONTEXT_KEY);

export const TaskOutputObserverKey = eveKey<TaskOutputObserver>("taskOutputObserver");
export const InitiatorAuthKey = eveKey<SessionAuthContext | null>("initiatorAuth");
export const SteeredByKey = eveKey<readonly SessionAuthContext[]>("steeredBy");
export const SessionIdKey = eveKey<string>("sessionId");
export const LiveCacheScopeKey = eveKey<string>("liveCacheScope");
export const ConversationIdKey = eveKey<string>("conversationId");
export const SessionInboxKey = new ContextKey<SessionInboxAddress>(SESSION_INBOX_CONTEXT_KEY);
export const ContinuationTokenKey = eveKey<string>("continuationToken");
export const ContinuationHookTokensKey = eveKey<readonly string[]>("continuationHookTokens");
export const ChannelRequestIdKey = eveKey<string>("channelRequestId");
export interface LocalDevRequestProvenance {
  readonly address: string;
  readonly interactiveClient: boolean;
  readonly signature: string;
}
export const LocalDevRequestKey = internalKey<LocalDevRequestProvenance>("localDevRequest");
export const OccurrenceIdKey = eveKey<string>("scheduleOccurrenceId");
export const ScheduleIdKey = eveKey<string>("scheduleId");
export const ScheduleInstanceKey = eveKey<string>("scheduleInstance");
export const SessionTitleKey = eveKey<string>("sessionTitle");
export const ChannelDeliveryKey = eveKey<ChannelDeliveryMetadata>("channelDelivery");
export const TurnDeliveryIdsKey = eveKey<readonly string[]>("turnDeliveryIds");
export interface HistoryState {
  readonly announcements?: Readonly<Record<string, string>>;
  readonly messages?: Readonly<Record<string, string>>;
}
export const HistoryStateKey = eveKey<HistoryState>("historyState");
export const ChannelInstrumentationKey =
  eveKey<ChannelInstrumentationProjection>("channelInstrumentation");
export const ParentSessionKey = eveKey<SessionParent>("parentSession");
export const SessionPredecessorKey = eveKey<SessionPredecessor>("sessionPredecessor");
export const TraceRootKey = eveKey<SessionTraceRoot>("traceRoot");
export const ParentTraceContextKey = eveKey<SessionTraceSeed>("parentTraceContext");

export const SessionTraceSeedKey = eveKey<SessionTraceSeed>("sessionTraceSeed");
export const OtelTraceEnabledKey = eveKey<boolean>("otelTraceEnabled");

export const CapabilitiesKey = eveKey<SessionCapabilities>("capabilities");

export const SessionCallbackKey = new ContextKey<SessionCallback>(
  SESSION_CALLBACK_CONTEXT_KEY_NAME,
);

export const EarlierRemoteCallerKey = new ContextKey<number>(
  EARLIER_REMOTE_CALLER_CONTEXT_KEY_NAME,
);

export const SessionKey = eveKey<Session>("session");
export const SandboxKey = eveKey<SandboxAccess>("sandbox");
export const SandboxTerminalCleanupKey =
  internalKey<(reason: SandboxSessionEndReason) => Promise<void>>("sandboxTerminalCleanup");
export const HandleEventKey = internalKey<HandleEventFn>("handleEvent");
export const ToolChannelKey = internalKey<{
  readonly channel: InstrumentationChannel;
  readonly to: CrossChannelToFn;
}>("toolChannel");

export interface LiveDynamicModelSelection {
  readonly model?: RuntimeModel;
  readonly reference: RuntimeModelReference;
}

export const DynamicSubagentAgentConfigKey = eveKey<DynamicSubagentAgentConfig>(
  "dynamicSubagentAgentConfig",
);

export const AgentSessionRuntimeOverridesKey = eveKey<AgentSessionRuntimeOverrides>(
  "agentSessionRuntimeOverrides",
);

export interface DurableDynamicSkillMetadata {
  readonly name: string;
  readonly deferred?: true;
  readonly description: string;
  readonly markdown: string;
  readonly revision?: string;
}

export const DynamicSkillSandboxKey =
  eveKey<Readonly<Record<string, string>>>("dynamicSkillSandbox");

export const PendingDataPublicationsKey =
  eveKey<{ readonly data: DataEmittedData; readonly scope?: Scope }[]>("pendingDataPublications");

export const ConnectionRegistryKey = eveKey<ConnectionRegistry>("connectionRegistry");
export const UploadPolicyKey = eveKey<UploadPolicy>("uploadPolicy");
export const AnswerRespondersKey =
  eveKey<Readonly<Record<string, SessionAuthContext | null>>>("answerResponders");
