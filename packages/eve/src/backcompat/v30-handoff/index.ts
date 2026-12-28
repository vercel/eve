import type { DeliverHookPayload, SessionCapabilities } from "#channel/types.js";
import { DURABLE_SESSION_VERSION } from "#execution/durable-session-read.js";
import type { DurableSessionState } from "#execution/durable-session-store.js";
import type { HarnessModelMessage } from "#harness/messages.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";
import { isObject } from "#shared/guards.js";
import { sessionCommandHookToken } from "#shared/session-inbox-address.js";

export const SESSION_INBOX_CODE_UPGRADE_METADATA_KEY = "codeUpgrade";

export interface LegacyV30HandoffInput {
  readonly activationToken: string;
  readonly attemptKey?: string;
  readonly checkpoint?: unknown;
  readonly delivery?: DeliverHookPayload;
  readonly hookTokens?: readonly string[];
  readonly kind: "handoff";
  readonly reason?: "compaction" | "prewarm";
  readonly sessionId: string;
  readonly sessionTimeoutDeadline?: Date | string;
  readonly sessionWritable: WritableStream<Uint8Array>;
}

export interface ParsedLegacyV30Handoff {
  readonly admittedDeliveryKeys: readonly string[];
  readonly anchorToken: string;
  readonly capabilities?: SessionCapabilities;
  readonly delivery?: DeliverHookPayload;
  readonly history: HarnessModelMessage[];
  readonly hookTokens: readonly string[];
  readonly remainingTimeoutMs?: number | false;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly serializedContext: Record<string, unknown>;
  readonly sessionId: string;
  readonly sessionState: DurableSessionState;
  readonly sessionWritable: WritableStream<Uint8Array>;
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
  return !isObject(metadata) || metadata[SESSION_INBOX_CODE_UPGRADE_METADATA_KEY] !== "1";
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

export function parseLegacyV30Handoff(
  input: LegacyV30HandoffInput,
  now: number,
): ParsedLegacyV30Handoff | undefined {
  const checkpoint = input.checkpoint;
  if (!isObject(checkpoint)) return undefined;
  const sessionState = checkpoint.sessionState;
  if (
    !isObject(sessionState) ||
    sessionState.version !== DURABLE_SESSION_VERSION ||
    !Array.isArray(checkpoint.history) ||
    !isObject(checkpoint.serializedContext)
  ) {
    return undefined;
  }
  const admittedDeliveryKeys = Array.isArray(checkpoint.admittedDeliveryKeys)
    ? checkpoint.admittedDeliveryKeys.filter((k): k is string => typeof k === "string")
    : [];
  const stableToken = sessionCommandHookToken(input.sessionId);
  const hookTokens = Array.isArray(input.hookTokens)
    ? [
        ...input.hookTokens.filter(
          (t): t is string => typeof t === "string" && t.length > 0 && t !== stableToken,
        ),
        stableToken,
      ]
    : [stableToken];
  let remainingTimeoutMs: number | false | undefined;
  if (input.sessionTimeoutDeadline !== undefined) {
    const deadlineMs = new Date(input.sessionTimeoutDeadline).getTime();
    remainingTimeoutMs = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - now) : undefined;
  } else if (
    checkpoint.sessionTimeoutMs === false ||
    typeof checkpoint.sessionTimeoutMs === "number"
  ) {
    remainingTimeoutMs = checkpoint.sessionTimeoutMs;
  }
  return {
    admittedDeliveryKeys,
    anchorToken: `${input.sessionId}:anchor`,
    ...(isObject(checkpoint.capabilities) && {
      capabilities: checkpoint.capabilities as SessionCapabilities,
    }),
    ...(input.delivery !== undefined && { delivery: input.delivery }),
    history: checkpoint.history as HarnessModelMessage[],
    hookTokens,
    ...(remainingTimeoutMs !== undefined && { remainingTimeoutMs }),
    ...(checkpoint.retention !== undefined && {
      retention: checkpoint.retention as AgentWorkflowRetentionDefinition,
    }),
    serializedContext: checkpoint.serializedContext as Record<string, unknown>,
    sessionId: input.sessionId,
    sessionState: sessionState as unknown as DurableSessionState,
    sessionWritable: input.sessionWritable,
  };
}
