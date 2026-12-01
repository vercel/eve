import { setTimeout as delay } from "node:timers/promises";

import { createLogger } from "#internal/logging.js";
import { classifyModelCallError } from "#harness/model-call/errors.js";
import { summarizeKnownError } from "#harness/semantic-errors/index.js";
import { throwIfSessionStreamDead } from "#harness/session-stream-write-error.js";
import { walkCauseChain } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";

const log = createLogger("harness.tool-loop");
const MODEL_CALL_MAX_ATTEMPTS = 5;
const GATEWAY_STREAM_TIMEOUT_MAX_ATTEMPTS = 2;
const MODEL_CALL_RETRY_BASE_DELAY_MS = 500;
const MODEL_CALL_RETRY_MAX_DELAY_MS = 30_000;

export type RetryDecision =
  | { readonly retry: false }
  | { readonly retry: true; readonly delayMs: number };

export interface RetryQuestion {
  readonly attempt: number;
  readonly error: unknown;
}

export type RetryPolicy = (question: RetryQuestion) => RetryDecision;

export const ALLOW_RETRY: RetryDecision = { delayMs: 0, retry: true };
export const STOP_RETRY: RetryDecision = { retry: false };

const BUILT_IN_POLICIES: readonly RetryPolicy[] = [
  ({ attempt, error }) => {
    if (classifyModelCallError(error) !== "retry" || attempt >= MODEL_CALL_MAX_ATTEMPTS) {
      return STOP_RETRY;
    }
    if (
      attempt >= GATEWAY_STREAM_TIMEOUT_MAX_ATTEMPTS &&
      summarizeKnownError(error)?.id === "gateway-stream-timeout"
    ) {
      return STOP_RETRY;
    }
    return { delayMs: retryDelayMs(attempt, extractRetryAfterMs(error)), retry: true };
  },
];

function retryDelayMs(attempt: number, retryAfterMs: number | undefined): number {
  const backoff = Math.min(
    MODEL_CALL_RETRY_MAX_DELAY_MS,
    MODEL_CALL_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1) + Math.floor(Math.random() * 250),
  );
  return retryAfterMs === undefined
    ? backoff
    : Math.min(MODEL_CALL_RETRY_MAX_DELAY_MS, Math.max(backoff, retryAfterMs));
}

function moreRestrictive(a: RetryDecision, b: RetryDecision): RetryDecision {
  if (!a.retry) return a;
  if (!b.retry) return b;
  return { delayMs: Math.max(a.delayMs, b.delayMs), retry: true };
}

function retryDecision(policies: readonly RetryPolicy[], question: RetryQuestion): RetryDecision {
  return policies.reduce<RetryDecision>(
    (decision, policy) => moreRestrictive(decision, policy(question)),
    ALLOW_RETRY,
  );
}

function extractRetryAfterMs(error: unknown): number | undefined {
  for (const candidate of walkCauseChain(error)) {
    const headers = isObject(candidate) ? candidate.responseHeaders : undefined;
    if (!isObject(headers)) continue;
    const milliseconds = Number(readHeader(headers, "retry-after-ms"));
    if (Number.isFinite(milliseconds) && milliseconds > 0) return milliseconds;
    const value = readHeader(headers, "retry-after");
    if (value === undefined) continue;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1_000);
    const delta = Date.parse(value) - Date.now();
    if (Number.isFinite(delta) && delta > 0) return delta;
  }
  return undefined;
}

function readHeader(headers: Record<string, unknown>, name: string): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name && typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
  }
  return undefined;
}

export async function runModelCallWithRetries<T>(
  fn: () => Promise<T>,
  diag: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly policies?: readonly RetryPolicy[];
    readonly onRetry?: (error: unknown) => Promise<void>;
  },
  signal?: AbortSignal,
): Promise<T> {
  const policies = [...BUILT_IN_POLICIES, ...(diag.policies ?? [])];
  for (let attempt = 1; ; attempt++) {
    signal?.throwIfAborted();
    try {
      return await fn();
    } catch (error) {
      throwIfSessionStreamDead(error);
      signal?.throwIfAborted();
      const decision = retryDecision(policies, { attempt, error });
      if (!decision.retry) throw error;
      const { delayMs } = decision;
      log.warn("model call failed transiently — retrying", {
        attempt,
        delayMs,
        sessionId: diag.sessionId,
        turnId: diag.turnId,
        error,
      });
      await diag.onRetry?.(error);
      await delay(delayMs, undefined, { signal });
    }
  }
}
