/** Structured classification for a failed model call. */
export type ModelErrorReason =
  | { readonly kind: "rate_limit"; readonly retryAfterMs?: number; readonly status?: number }
  | { readonly kind: "transient"; readonly status?: number }
  | { readonly kind: "context_overflow" }
  | { readonly kind: "empty_response"; readonly finishReason?: string }
  | { readonly kind: "content_filtered" }
  | { readonly kind: "auth"; readonly status?: number }
  | { readonly kind: "request_rejected"; readonly status?: number }
  | { readonly kind: "unknown"; readonly status?: number };

/** Structured error thrown when a model call attempt fails. */
export interface ModelCallError extends Error {
  readonly kind: "eve.model_error";
  readonly retryable: boolean;
  readonly reason: ModelErrorReason;
}

/** Returns `true` when `error` is a structured {@link ModelCallError}. */
export function isModelCallError(error: unknown): error is ModelCallError {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly kind?: unknown }).kind === "eve.model_error" &&
    typeof (error as { readonly retryable?: unknown }).retryable === "boolean" &&
    typeof (error as { readonly reason?: { readonly kind?: unknown } }).reason?.kind === "string"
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
