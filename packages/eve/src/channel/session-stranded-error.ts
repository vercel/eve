interface StrandedSessionOwner {
  readonly eveVersion?: string;
}

/** Thrown when mutating or live-following a session owned by an unavailable eve build. */
export class SessionStrandedError extends Error {
  readonly owner: StrandedSessionOwner;

  constructor(owner: StrandedSessionOwner, message?: string) {
    super(message ?? describeStrandedSession(owner));
    this.name = "SessionStrandedError";
    this.owner = owner;
  }

  /** Narrows stranded-session errors across bundle boundaries. */
  static is(error: unknown): error is SessionStrandedError {
    return (
      error instanceof SessionStrandedError ||
      (typeof error === "object" &&
        error !== null &&
        Reflect.get(error, "name") === "SessionStrandedError" &&
        typeof Reflect.get(error, "owner") === "object")
    );
  }
}

export const describeStrandedSession = (owner: StrandedSessionOwner, nextStep?: string): string =>
  `This session is stranded: ${owner.eveVersion === undefined ? "it was created by an earlier eve release" : `it was created by eve ${owner.eveVersion}`} on a deployment that is no longer available, so it cannot process messages. ${nextStep ?? "Reset the session to start fresh."}`;
