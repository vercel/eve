/** Structured classification of a model-call failure surfaced to harness `call` layers. */
export type ModelErrorReason =
  | { readonly kind: "rate_limit"; readonly retryAfterMs?: number; readonly status?: number }
  | { readonly kind: "transient"; readonly status?: number }
  | { readonly kind: "context_overflow" }
  | { readonly kind: "empty_response"; readonly finishReason?: string }
  | { readonly kind: "content_filtered" }
  | { readonly kind: "auth"; readonly status?: number }
  | {
      readonly kind: "request_rejected";
      readonly status?: number;
      readonly unsupportedTools?: readonly string[];
      readonly imageRejected?: true;
      readonly maxOutputTokensLimit?: number;
    }
  | { readonly kind: "unknown"; readonly status?: number };

/** Normalized error thrown by a model call, carrying retryability and a {@link ModelErrorReason}. */
export interface ModelCallError extends Error {
  readonly kind: "eve.model_error";
  readonly retryable: boolean;
  readonly reason: ModelErrorReason;
}

const MODEL_ERROR_REASON_KINDS: ReadonlySet<string> = /*#__PURE__*/ new Set<
  ModelErrorReason["kind"]
>([
  "rate_limit",
  "transient",
  "context_overflow",
  "empty_response",
  "content_filtered",
  "auth",
  "request_rejected",
  "unknown",
]);

/** Type guard checking whether an unknown error is a {@link ModelCallError}. */
export function isModelCallError(error: unknown): error is ModelCallError {
  const reasonKind = (error as { readonly reason?: { readonly kind?: unknown } } | null)?.reason
    ?.kind;
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly kind?: unknown }).kind === "eve.model_error" &&
    typeof (error as { readonly retryable?: unknown }).retryable === "boolean" &&
    typeof reasonKind === "string" &&
    MODEL_ERROR_REASON_KINDS.has(reasonKind)
  );
}

export function createModelCallError(input: {
  readonly message: string;
  readonly reason: ModelErrorReason;
  readonly retryable: boolean;
  readonly cause?: unknown;
}): ModelCallError {
  const error = new Error(
    input.message,
    input.cause !== undefined ? { cause: input.cause } : undefined,
  );
  error.name = "ModelCallError";
  return Object.assign(error, {
    kind: "eve.model_error" as const,
    reason: input.reason,
    retryable: input.retryable,
  });
}
