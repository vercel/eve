import type { DeliverHookPayload, SessionCapabilities } from "#channel/types.js";
import { DURABLE_SESSION_VERSION } from "#execution/durable-session-read.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import type { SessionInboxPayload } from "#execution/session-inbox/inbox.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";

export const SESSION_INBOX_CODE_UPGRADE_METADATA_KEY = "codeUpgrade";

const LEGACY_V30_CHECKPOINT_VERSION = 21;

export interface LegacyV30HandoffInput {
  readonly activationToken: string;
  readonly attemptKey?: string;
  readonly bufferedPayloads?: unknown;
  readonly checkpoint?: unknown;
  readonly confirmToken?: string;
  readonly delivery?: DeliverHookPayload;
  readonly hookTokens?: readonly string[];
  readonly kind: "handoff";
  readonly reason?: "compaction" | "prewarm";
  readonly sessionId: string;
  readonly sessionTimeoutDeadline?: Date | string;
  readonly sessionWritable?: WritableStream<Uint8Array>;
}

export interface ParsedLegacyV30Handoff {
  readonly admittedDeliveryKeys: readonly string[];
  readonly anchorToken: string;
  readonly bufferedPayloads?: unknown;
  readonly capabilities?: SessionCapabilities;
  readonly confirmToken: string;
  readonly continuationTokens: readonly string[];
  readonly delivery?: DeliverHookPayload;
  readonly history: HarnessModelMessage[];
  readonly hookTokens: readonly string[];
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionId: string;
  readonly sessionState: DurableSessionState;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly timeoutDeadline?: Date;
  readonly timeoutMs?: number | false;
}

function isDurableSessionState(value: unknown): value is DurableSessionState {
  return (
    isObject(value) &&
    value.version === DURABLE_SESSION_VERSION &&
    typeof value.sessionId === "string" &&
    isObject(value.snapshot) &&
    isObject(value.snapshot.session)
  );
}

export function isLegacyV30HandoffEntry(input: unknown): input is LegacyV30HandoffInput {
  return (
    isObject(input) &&
    input.kind === "handoff" &&
    typeof input.sessionId === "string" &&
    typeof input.activationToken === "string"
  );
}

export function isLegacyPre31Metadata(metadata: unknown): boolean {
  return isObject(metadata) && metadata[SESSION_INBOX_CODE_UPGRADE_METADATA_KEY] !== "1";
}

export function createLegacyPrewarmPayload(
  expectedOwnerRunId: string,
  targetDeploymentId: string,
): {
  readonly expectedOwnerRunId: string;
  readonly kind: "session-prewarm";
  readonly targetDeploymentId: string;
} {
  return {
    expectedOwnerRunId,
    kind: "session-prewarm",
    targetDeploymentId,
  };
}

export function legacyHandoverPayloads(value: unknown): readonly SessionInboxPayload[] | undefined {
  if (isObject(value) && value.kind === "handover" && Array.isArray(value.payloads)) {
    return value.payloads as readonly SessionInboxPayload[];
  }
  return undefined;
}

export function parseLegacyV30Handoff(
  input: LegacyV30HandoffInput,
): ParsedLegacyV30Handoff | undefined {
  const checkpoint = input.checkpoint;
  if (!isObject(checkpoint) || checkpoint.version !== LEGACY_V30_CHECKPOINT_VERSION) {
    return undefined;
  }
  const sessionState = checkpoint.sessionState;
  if (
    !isDurableSessionState(sessionState) ||
    !Array.isArray(checkpoint.history) ||
    !isObject(checkpoint.serializedContext)
  ) {
    return undefined;
  }
  const admittedDeliveryKeys = Array.isArray(checkpoint.admittedDeliveryKeys)
    ? checkpoint.admittedDeliveryKeys.filter((k): k is string => typeof k === "string")
    : [];
  const stableToken = sessionCommandHookToken(input.sessionId);
  const continuationTokenSet = new Set<string>();
  if (Array.isArray(input.hookTokens)) {
    for (const token of input.hookTokens) {
      if (typeof token === "string" && token.length > 0 && token !== stableToken) {
        continuationTokenSet.add(token);
      }
    }
  }
  const stateToken = sessionState.continuationToken;
  if (
    typeof stateToken === "string" &&
    stateToken.length > 0 &&
    stateToken !== stableToken &&
    !stateToken.startsWith("actor:")
  ) {
    continuationTokenSet.add(stateToken);
  }
  const continuationTokens = [...continuationTokenSet];
  const hookTokens = [...continuationTokens, stableToken];
  const timeoutMs =
    checkpoint.sessionTimeoutMs === false || typeof checkpoint.sessionTimeoutMs === "number"
      ? checkpoint.sessionTimeoutMs
      : undefined;
  const parsedDeadline =
    input.sessionTimeoutDeadline !== undefined ? new Date(input.sessionTimeoutDeadline) : undefined;
  const timeoutDeadline =
    parsedDeadline !== undefined && Number.isFinite(parsedDeadline.getTime())
      ? parsedDeadline
      : undefined;
  return {
    admittedDeliveryKeys,
    anchorToken: `${input.sessionId}:anchor`,
    ...(input.bufferedPayloads !== undefined && { bufferedPayloads: input.bufferedPayloads }),
    ...(isObject(checkpoint.capabilities) && {
      capabilities: checkpoint.capabilities as SessionCapabilities,
    }),
    confirmToken: input.confirmToken ?? input.activationToken,
    continuationTokens,
    ...(input.delivery !== undefined && { delivery: input.delivery }),
    history: checkpoint.history as HarnessModelMessage[],
    hookTokens,
    ...(checkpoint.retention !== undefined && {
      retention: checkpoint.retention as AgentWorkflowRetentionDefinition,
    }),
    serializedContext: checkpoint.serializedContext as Record<string, unknown>,
    sessionId: input.sessionId,
    sessionState,
    sessionWritable: input.sessionWritable ?? new WritableStream<Uint8Array>(),
    ...(timeoutDeadline !== undefined && { timeoutDeadline }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  };
}
