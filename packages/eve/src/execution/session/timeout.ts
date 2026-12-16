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
  readonly sessionId: string;
  readonly timeoutMs: number | false;
}

export type SessionTimeouts = (input: SessionTimeoutInput) => SessionTimeoutControl | undefined;
