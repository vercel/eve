import type { AgentWorkflowRetentionDefinition } from "#shared/agent-definition.js";

export const DEFAULT_SESSION_TIMEOUT_MS = 30 * 24 * 60 * 60 * 1_000;

export interface SessionTimeoutControl {
  getDeadline(): Date;
  dispose(): Promise<void>;
  handleTimerElapsed(): Promise<"expired" | "extended">;
  recordActivity(): void;
  start(): Promise<void>;
}

export interface SessionTimeoutInput {
  readonly deadline?: Date;
  readonly retention?: AgentWorkflowRetentionDefinition;
  readonly sessionId: string;
  readonly timeoutMs: number | false;
}

export type SessionTimeouts = (input: SessionTimeoutInput) => SessionTimeoutControl | undefined;
