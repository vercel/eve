import { createLogger } from "#context/logging.js";
import {
  classifyModelCallError,
  extractModelCallErrorDetails,
  extractRetryAfterMs,
} from "#execution/model-port/call/errors.js";
import { summarizeKnownError } from "#execution/model-port/semantic-errors/index.js";
import { walkCauseChain } from "#shared/errors.js";
import { isModelCallError } from "#shared/model-error.js";
import { sleep } from "#shared/wait-with-signal.js";

const log = /*#__PURE__*/ createLogger("harness.tool-loop");
const MODEL_CALL_MAX_ATTEMPTS = 5;
const GATEWAY_STREAM_TIMEOUT_MAX_ATTEMPTS = 2;
const MODEL_STREAM_STALLED_MAX_ATTEMPTS = 2;
const MODEL_CALL_RETRY_BASE_DELAY_MS = 500;
const MODEL_CALL_RETRY_MAX_DELAY_MS = 30_000;

function isModelStreamStalledError(error: unknown): boolean {
  for (const link of walkCauseChain(error)) {
    if ((link as { readonly name?: unknown }).name === "ModelStreamStalledError") return true;
  }
  return false;
}

export async function retryTransientError(
  error: unknown,
  attempt: number,
  diag: { readonly sessionId: string; readonly turnId: string },
  signal?: AbortSignal,
): Promise<boolean> {
  const retryable = isModelCallError(error)
    ? error.reason.kind === "rate_limit" || error.reason.kind === "transient"
    : classifyModelCallError(error) === "retry";
  if (!retryable || attempt >= MODEL_CALL_MAX_ATTEMPTS) return false;
  if (
    attempt >= GATEWAY_STREAM_TIMEOUT_MAX_ATTEMPTS &&
    summarizeKnownError(error)?.id === "gateway-stream-timeout"
  ) {
    return false;
  }
  if (attempt >= MODEL_STREAM_STALLED_MAX_ATTEMPTS && isModelStreamStalledError(error)) {
    return false;
  }
  const backoff = Math.min(
    MODEL_CALL_RETRY_MAX_DELAY_MS,
    MODEL_CALL_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 250),
  );
  const retryAfter = extractRetryAfterMs(error);
  const delayMs =
    retryAfter !== undefined
      ? Math.min(MODEL_CALL_RETRY_MAX_DELAY_MS, Math.max(backoff, retryAfter))
      : backoff;
  const statusCode = extractModelCallErrorDetails(error).statusCode;
  log.warn("model call failed transiently — retrying", {
    attempt,
    delayMs,
    reason: isModelCallError(error) ? error.reason.kind : "transient",
    sessionId: diag.sessionId,
    ...(statusCode !== undefined && { statusCode }),
    turnId: diag.turnId,
  });
  await sleep(delayMs, signal);
  return true;
}
