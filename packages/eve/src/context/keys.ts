import type { AgentSessionRuntimeOverrides } from "#shared/agent-definition.js";

export type TaskOutputObserver = <T>(
  tool: string,
  calls: readonly { readonly callId: string; readonly turnId?: string }[],
  project: () => T | Promise<T>,
  recover?: (error: unknown) => T,
) => Promise<T>;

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
import type { StubPlaybackSnapshot, StubScope } from "#shared/tool-stubs.js";
import {
  SESSION_INBOX_CONTEXT_KEY,
  type SessionInboxAddress,
} from "#shared/session-inbox-address.js";
import {
  EARLIER_REMOTE_CALLER_CONTEXT_KEY_NAME,
  SESSION_CALLBACK_CONTEXT_KEY_NAME,
  STUB_CONTEXT_KEY,
  STUB_STATE_CONTEXT_KEY,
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

export const AgentIdentityKey = new ContextKey<AgentIdentity>("eve.agentIdentity", {
  persistence: "virtual",
});
export const AuthKey = new ContextKey<SessionAuthContext | null>("eve.auth", {
  persistence: "durable",
});
export const ToolStubsKey = new ContextKey<StubScope>(STUB_CONTEXT_KEY, {
  persistence: "durable",
});
export const ToolStubStateKey = new ContextKey<StubPlaybackSnapshot>(STUB_STATE_CONTEXT_KEY, {
  persistence: "durable",
});

export const TaskOutputObserverKey = new ContextKey<TaskOutputObserver>("eve.taskOutputObserver", {
  persistence: "virtual",
});
export const InitiatorAuthKey = new ContextKey<SessionAuthContext | null>("eve.initiatorAuth", {
  persistence: "durable",
});
export const SteeredByKey = new ContextKey<readonly SessionAuthContext[]>("eve.steeredBy", {
  persistence: "durable",
});
export const SessionIdKey = new ContextKey<string>("eve.sessionId", {
  persistence: "durable",
});
export const LiveCacheScopeKey = new ContextKey<string>("eve.liveCacheScope", {
  persistence: "virtual",
});
export const ConversationIdKey = new ContextKey<string>("eve.conversationId", {
  persistence: "durable",
});
export const SessionInboxKey = new ContextKey<SessionInboxAddress>(SESSION_INBOX_CONTEXT_KEY, {
  persistence: "durable",
});
export const ContinuationTokenKey = new ContextKey<string>("eve.continuationToken", {
  persistence: "durable",
});
export const ContinuationHookTokensKey = new ContextKey<readonly string[]>(
  "eve.continuationHookTokens",
  { persistence: "durable" },
);
export const ChannelRequestIdKey = new ContextKey<string>("eve.channelRequestId", {
  persistence: "durable",
});
export interface LocalDevRequestProvenance {
  readonly address: string;
  readonly interactiveClient: boolean;
  readonly signature: string;
}
export const LocalDevRequestKey = new ContextKey<LocalDevRequestProvenance>(
  "eve.internal.localDevRequest",
  { persistence: "durable" },
);
export const OccurrenceIdKey = new ContextKey<string>("eve.scheduleOccurrenceId", {
  persistence: "durable",
});
export const ScheduleIdKey = new ContextKey<string>("eve.scheduleId", {
  persistence: "durable",
});
export const ScheduleInstanceKey = new ContextKey<string>("eve.scheduleInstance", {
  persistence: "durable",
});
export const SessionTitleKey = new ContextKey<string>("eve.sessionTitle", {
  persistence: "durable",
});
export const ChannelDeliveryKey = new ContextKey<ChannelDeliveryMetadata>("eve.channelDelivery", {
  persistence: "durable",
});
export const TurnDeliveryIdsKey = new ContextKey<readonly string[]>("eve.turnDeliveryIds", {
  persistence: "durable",
});
export interface HistoryState {
  readonly announcements?: Readonly<Record<string, string>>;
  readonly messages?: Readonly<Record<string, string>>;
}
export const HistoryStateKey = new ContextKey<HistoryState>("eve.historyState", {
  persistence: "durable",
});
export const ChannelInstrumentationKey = new ContextKey<ChannelInstrumentationProjection>(
  "eve.channelInstrumentation",
  { persistence: "durable" },
);
export const ParentSessionKey = new ContextKey<SessionParent>("eve.parentSession", {
  persistence: "durable",
});
export const SessionPredecessorKey = new ContextKey<SessionPredecessor>("eve.sessionPredecessor", {
  persistence: "durable",
});
export const TraceRootKey = new ContextKey<SessionTraceRoot>("eve.traceRoot", {
  persistence: "durable",
});
export const ParentTraceContextKey = new ContextKey<SessionTraceSeed>("eve.parentTraceContext", {
  persistence: "durable",
});

export const SessionTraceSeedKey = new ContextKey<SessionTraceSeed>("eve.sessionTraceSeed", {
  persistence: "durable",
});
export const OtelTraceEnabledKey = new ContextKey<boolean>("eve.otelTraceEnabled", {
  persistence: "durable",
});

export const CapabilitiesKey = new ContextKey<SessionCapabilities>("eve.capabilities", {
  persistence: "durable",
});

export const SessionCallbackKey = new ContextKey<SessionCallback>(
  SESSION_CALLBACK_CONTEXT_KEY_NAME,
  { persistence: "durable" },
);

export const EarlierRemoteCallerKey = new ContextKey<number>(
  EARLIER_REMOTE_CALLER_CONTEXT_KEY_NAME,
  { persistence: "durable" },
);

export const SessionKey = new ContextKey<Session>("eve.session", { persistence: "virtual" });
export const SandboxKey = new ContextKey<SandboxAccess>("eve.sandbox", { persistence: "virtual" });
export const SandboxTerminalCleanupKey = new ContextKey<
  (reason: SandboxSessionEndReason) => Promise<void>
>("eve.internal.sandboxTerminalCleanup", { persistence: "virtual" });
export const HandleEventKey = new ContextKey<HandleEventFn>("eve.internal.handleEvent", {
  persistence: "virtual",
});
export const ToolChannelKey = new ContextKey<{
  readonly channel: InstrumentationChannel;
  readonly to: CrossChannelToFn;
}>("eve.internal.toolChannel", { persistence: "virtual" });

export interface LiveDynamicModelSelection {
  readonly model?: RuntimeModel;
  readonly reference: RuntimeModelReference;
}

export const DynamicSubagentAgentConfigKey = new ContextKey<DynamicSubagentAgentConfig>(
  "eve.dynamicSubagentAgentConfig",
  { persistence: "durable" },
);

export const AgentSessionRuntimeOverridesKey = new ContextKey<AgentSessionRuntimeOverrides>(
  "eve.agentSessionRuntimeOverrides",
  { persistence: "durable" },
);

export interface DurableDynamicSkillMetadata {
  readonly name: string;
  readonly deferred?: true;
  readonly description: string;
  readonly markdown: string;
  readonly revision?: string;
}

export const DynamicSkillSandboxKey = new ContextKey<Readonly<Record<string, string>>>(
  "eve.dynamicSkillSandbox",
  { persistence: "durable" },
);

export const PendingDataPublicationsKey = new ContextKey<
  { readonly data: DataEmittedData; readonly scope?: Scope }[]
>("eve.pendingDataPublications", { persistence: "virtual" });

export const ConnectionRegistryKey = new ContextKey<ConnectionRegistry>("eve.connectionRegistry", {
  persistence: "virtual",
});
export const UploadPolicyKey = new ContextKey<UploadPolicy>("eve.uploadPolicy", {
  persistence: "virtual",
});
export const AnswerRespondersKey = new ContextKey<
  Readonly<Record<string, SessionAuthContext | null>>
>("eve.answerResponders", { persistence: "durable" });
