import { ContextKey } from "#context/key.js";
import type { LocalDevRequestProvenance, Session, SessionAuthContext } from "#context/keys.js";
import type { Scope } from "#protocol/session-events/envelope.js";
import type { DataEmittedData } from "#protocol/session-events/families/data.js";
import type { DynamicSubagentAgentConfig } from "#shared/dynamic-agent-config.js";
import type { SandboxAccess } from "#shared/sandbox-session.js";

export const AuthKey = new ContextKey<SessionAuthContext | null>("eve.auth");
export const LocalDevRequestKey = new ContextKey<LocalDevRequestProvenance>(
  "eve.internal.localDevRequest",
);
export const OccurrenceIdKey = new ContextKey<string>("eve.scheduleOccurrenceId");
export const ScheduleIdKey = new ContextKey<string>("eve.scheduleId");
export const ScheduleInstanceKey = new ContextKey<string>("eve.scheduleInstance");
export const SessionKey = new ContextKey<Session>("eve.session");
export const SandboxKey = new ContextKey<SandboxAccess>("eve.sandbox");
export const DynamicSubagentAgentConfigKey = new ContextKey<DynamicSubagentAgentConfig>(
  "eve.dynamicSubagentAgentConfig",
);
export const PendingDataPublicationsKey = new ContextKey<
  { readonly data: DataEmittedData; readonly scope?: Scope }[]
>("eve.pendingDataPublications");
