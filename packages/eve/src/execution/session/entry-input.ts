import type { TokenUsage } from "#shared/token-usage.js";
import type { DeliverHookPayload, RunInput, SessionCommand } from "#channel/types.js";
import type { SessionCheckpoint } from "#execution/session/checkpoint.js";
import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";

export interface HandoffPortalResumeContext {
  readonly deploymentId: string;
  readonly workflowName: string;
  readonly runSpecVersion?: number;
  readonly workflowCoreVersion?: string;
  readonly nodeVersion?: string;
  readonly traceCarrier?: Record<string, string>;
  readonly encryptionPublicKey?: string;
  readonly hookResumeInputVersion?: number;
}

export interface HandoffPortalHookHandle {
  readonly runId: string;
  readonly hookId: string;
  readonly token: string;
  readonly ownerId: string;
  readonly projectId: string;
  readonly environment: string;
  readonly createdAt: Date;
  readonly specVersion?: number;
  readonly isWebhook?: boolean;
  readonly resumeContext: HandoffPortalResumeContext;
}

export interface HandoffPortalDescriptor {
  readonly hook: HandoffPortalHookHandle;
  readonly retention?: AgentWorkflowRetentionDefinition;
}

export function handoffLeaseToken(attemptKey: string): string {
  return `eve:handoff:lease:${attemptKey}`;
}

export const SESSION_HANDOFF_VERSION = 3;

export interface InitialWorkflowEntryInput {
  readonly idempotencyKey?: string;
  readonly startClaim?: "continuation" | "inbox";
  readonly continuationConflictCommand?: Extract<SessionCommand, { readonly kind: "send" }>;
  readonly input: RunInput["input"];
  readonly kind: "initial";
  readonly ownerDeploymentId: string;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly sessionTimeoutMs?: number | false;
  readonly serializedContext: Record<string, unknown>;
}

export type SessionHandoffStart =
  | {
      readonly delivery: DeliverHookPayload;
      readonly reason?: undefined;
    }
  | {
      readonly reason: "compaction" | "prewarm";
      readonly delivery?: undefined;
      readonly sessionTimeoutDeadline?: Date;
    };

export type HandoffWorkflowEntryInput = SessionHandoffStart & {
  readonly activationToken: string;
  readonly attemptKey?: string;
  readonly checkpoint: SessionCheckpoint;
  readonly handoffVersion?: number;
  readonly hookTokens?: readonly string[];
  readonly leaseClaimedAtStart?: boolean;
  readonly sourceEveVersion?: string;
  readonly sourceRunId?: string;
  readonly kind: "handoff";
  readonly ownerDeploymentId: string;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly sessionId: string;
};

export interface HandoffPortalWorkflowEntryInput {
  readonly kind: "handoff-portal";
  readonly ownerDeploymentId: string;
  readonly portalToken: string;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly sessionId?: string;
}

export type HandoffPortalTransferMessage = SessionHandoffStart & {
  readonly activationToken: string;
  readonly attemptKey: string;
  readonly checkpoint: SessionCheckpoint;
  readonly handoffVersion: number;
  readonly hookTokens: readonly string[];
  readonly kind: "transfer";
  readonly sessionId: string;
  readonly sessionWritable: WritableStream<Uint8Array>;
  readonly sourceEveVersion?: string;
  readonly sourceRunId: string;
};

export type HandoffPortalMessage = HandoffPortalTransferMessage | { readonly kind: "abort" };

export type WorkflowEntryInput =
  | InitialWorkflowEntryInput
  | HandoffWorkflowEntryInput
  | HandoffPortalWorkflowEntryInput;

export function withoutHandoffPortal(delivery: DeliverHookPayload): DeliverHookPayload {
  if (delivery.handoffPortal === undefined) return delivery;
  const { handoffPortal: _portal, ...clean } = delivery;
  return clean;
}

export interface WorkflowEntryResult {
  readonly isError?: boolean;
  readonly usage?: TokenUsage;
  readonly usageDelta?: TokenUsage;
  readonly output: unknown;
}
