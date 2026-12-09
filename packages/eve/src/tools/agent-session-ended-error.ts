/**
 * Thrown by `AgentSession.send` when the agent's session has ended, so the
 * message was not delivered. Narrow with {@link AgentSessionEndedError.is}.
 */
export class AgentSessionEndedError extends Error {
  readonly fatal = true;

  constructor(message: string) {
    super(message);
    this.name = "AgentSessionEndedError";
  }

  /** Narrows ended-session errors across bundle boundaries, where `instanceof` can miss. */
  static is(error: unknown): error is AgentSessionEndedError {
    return (
      error instanceof AgentSessionEndedError ||
      (typeof error === "object" &&
        error !== null &&
        Reflect.get(error, "name") === "AgentSessionEndedError" &&
        Reflect.get(error, "fatal") === true)
    );
  }
}
