const failures = {
  invalid_input: [
    "input",
    "change_input",
    "Input rejected before execution. Correct the input instead of repeating the call.",
  ],
  repeat_blocked: [
    "input",
    "change_input",
    "This input already failed validation this turn. No operation ran. Change the input or report the blocker.",
  ],
  permission: [
    "authorization",
    "stop",
    "Access denied. Stop this operation and report the access requirement.",
  ],
  lease_timeout: [
    "acquire",
    "wait",
    "The resource stayed busy. This operation did not start. Do not repeat immediately.",
  ],
  rate_limit: [
    "provider",
    "wait",
    "Rate limit reached. Respect the provider's wait period. Do not automatically repeat a write.",
  ],
  conflict: [
    "provider",
    "refresh_state",
    "State changed. Check the current state before deciding what to do next.",
  ],
  outcome_unknown: [
    "execution",
    "verify_outcome",
    "The operation may have taken effect. Verify the outcome before considering another attempt.",
  ],
  invalid_result: [
    "result",
    "verify_outcome",
    "The result could not be interpreted. Check the operation's outcome instead of replaying it.",
  ],
} as const;

/** A tool-owned failure condition. Only invalid_input denotes deterministic rejection before execution. */
export type ToolFailureKind = Exclude<keyof typeof failures, "repeat_blocked">;

class DeclaredFailure extends Error {
  constructor(readonly kind: keyof typeof failures) {
    if (typeof kind !== "string" || !Object.hasOwn(failures, kind))
      throw new TypeError("Unknown tool failure kind");
    super(failures[kind][2]);
    this.name = `EveToolFailure.${kind}`;
  }
}

/**
 * Create a tool error with a fixed, model-visible recovery hint. Throw it at the source instead
 * of including provider data. Do not replace authorization, cancellation or approval signals.
 */
export function toolFailure(kind: ToolFailureKind): Error {
  if ((kind as string) === "repeat_blocked") throw new TypeError("Reserved tool failure kind");
  return new DeclaredFailure(kind);
}

export function blockedInput() {
  return new DeclaredFailure("repeat_blocked");
}

export function isInputFailure(error: unknown): boolean {
  return error instanceof DeclaredFailure && error.kind === "invalid_input";
}

export function declaredFailure(error?: { name?: string; message?: string }) {
  if (typeof error?.name !== "string" || !error.name.startsWith("EveToolFailure.")) return;
  const kind = error.name.slice("EveToolFailure.".length) as keyof typeof failures;
  if (!Object.hasOwn(failures, kind)) return;
  const [stage, recovery, message] = failures[kind];
  if (error.message !== message) return;
  return { kind, stage, recovery };
}
