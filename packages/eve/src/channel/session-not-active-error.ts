import { EveError } from "#shared/eve-error.js";
import { SessionStrandedError } from "#channel/session-stranded-error.js";

/** Error thrown when a session cannot accept a command (`session_not_active` or `session_not_ready`). */
export class SessionNotActiveError extends EveError {
  static override readonly errorName = "SessionNotActiveError";
  declare readonly code: "session_not_active" | "session_not_ready";
  readonly retryable: boolean;

  constructor(options: { readonly retryable?: boolean } = {}) {
    const retryable = options.retryable === true;
    super(
      retryable ? "session_not_ready" : "session_not_active",
      retryable
        ? "The session is not ready to accept commands. Retry shortly."
        : "The session is no longer active. Start a new session.",
    );
    this.retryable = retryable;
  }
}

export const isUnanswerableResponseError = (error: unknown): boolean =>
  SessionNotActiveError.is(error) || SessionStrandedError.is(error);
