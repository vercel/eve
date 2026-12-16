import { RetryableError } from "#hosts/workflow/retryable-error.js";
import { errorMessage } from "#sandbox/runtime/bindings/vercel-options.js";
import { walkCauseChain } from "#shared/errors.js";
import { isObject } from "#shared/guards.js";
import { SandboxSessionGoneError } from "#shared/sandbox-session-gone-error.js";

const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

export function isVercelSandboxConnectionUnhealthyError(error: unknown): boolean {
  if (SandboxSessionGoneError.is(error)) return true;
  for (const candidate of walkCauseChain(error)) {
    if (candidate instanceof TypeError) return true;
    const status = readErrorStatus(candidate);
    if (
      status === 401 ||
      status === 403 ||
      status === 404 ||
      status === 408 ||
      status === 410 ||
      status === 429 ||
      (status !== undefined && status >= 500)
    ) {
      return true;
    }
    if (
      isObject(candidate) &&
      typeof candidate.code === "string" &&
      TRANSIENT_NETWORK_CODES.has(candidate.code)
    ) {
      return true;
    }
  }
  return false;
}

export function toVercelRateLimitRetryableError(
  error: unknown,
  message?: string,
): RetryableError | undefined {
  const retryAfter = readVercelRateLimitRetryAfter(error);
  if (retryAfter === undefined) return undefined;
  const resolvedMessage = message ?? (errorMessage(error) || "Vercel Sandbox rate limited");
  const retryable = new RetryableError(resolvedMessage, { retryAfter });
  retryable.cause = error;
  return retryable;
}

export function isVercelSnapshotUnavailableError(error: unknown): boolean {
  return errorChainContainsStatus(error, 410);
}

export function isVercelSnapshotNotFoundError(error: unknown): boolean {
  for (const candidate of walkCauseChain(error)) {
    if (readErrorStatus(candidate) !== 410 || !isObject(candidate)) continue;
    const body =
      isObject(candidate.json) && isObject(candidate.json.error) ? candidate.json.error : undefined;
    if (body?.code === "snapshot_not_found") return true;
  }
  return false;
}

export function isVercelSandboxNameConflictError(error: unknown): boolean {
  for (const candidate of walkCauseChain(error)) {
    const status = readErrorStatus(candidate);
    if (status === 409) return true;
    if (
      status === 400 &&
      /\bsandbox with the name\b.*\balready exists\b/is.test(readErrorText(candidate))
    ) {
      return true;
    }
  }
  return false;
}

function readErrorText(value: unknown): string {
  if (!isObject(value)) return "";
  const parts: string[] = [];
  if (typeof value.message === "string") parts.push(value.message);
  if (typeof value.text === "string") parts.push(value.text);
  const body = isObject(value.json) && isObject(value.json.error) ? value.json.error : undefined;
  if (body !== undefined && typeof body.message === "string") parts.push(body.message);
  return parts.join("\n");
}

export function isVercelSandboxMissingError(error: unknown): boolean {
  return errorChainContainsStatus(error, 404);
}

function errorChainContainsStatus(error: unknown, expectedStatus: number): boolean {
  for (const candidate of walkCauseChain(error)) {
    if (readErrorStatus(candidate) === expectedStatus) return true;
  }
  return false;
}

const VERCEL_RETRY_HINT_PATTERN = /\bRetry:\s*wait\s+about\s+(\d+)\s+seconds?\b/i;
const MAX_RETRY_HINT_SECONDS = 3_600;

export function readVercelRateLimitRetryAfter(error: unknown): Date | undefined {
  for (const candidate of walkCauseChain(error)) {
    if (readErrorStatus(candidate) !== 429 || !isObject(candidate)) continue;
    for (const headers of [
      isObject(candidate.response) ? candidate.response.headers : undefined,
      candidate.headers,
      candidate.responseHeaders,
    ]) {
      const retryAfter = parseRetryAfter(readRetryAfterHeader(headers));
      if (retryAfter !== undefined) return retryAfter;
    }
    const hintRetryAfter = parseRetryAfterHint(readErrorText(candidate));
    if (hintRetryAfter !== undefined) return hintRetryAfter;
  }
  return undefined;
}

function parseRetryAfterHint(text: string): Date | undefined {
  const match = VERCEL_RETRY_HINT_PATTERN.exec(text);
  if (match === null) return undefined;
  const seconds = Number(match[1]);
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > MAX_RETRY_HINT_SECONDS) {
    return undefined;
  }
  return new Date(Date.now() + seconds * 1_000);
}

function readRetryAfterHeader(headers: unknown): unknown {
  if (!isObject(headers)) return undefined;
  const get = Reflect.get(headers, "get");
  if (typeof get === "function") {
    return (
      Reflect.apply(get, headers, ["retry-after"]) ?? Reflect.apply(get, headers, ["Retry-After"])
    );
  }
  return Object.entries(headers).find(([key]) => key.toLowerCase() === "retry-after")?.[1];
}

function parseRetryAfter(value: unknown): Date | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  const timestamp = /^\d+$/.test(trimmed)
    ? Date.now() + Number(trimmed) * 1_000
    : /[A-Za-z].*\d{2}:\d{2}:\d{2}/.test(trimmed)
      ? Date.parse(trimmed)
      : Number.NaN;
  const date = new Date(timestamp);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

function readErrorStatus(value: unknown): number | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value.status === "number") return value.status;
  if (typeof value.statusCode === "number") return value.statusCode;
  return isObject(value.response) && typeof value.response.status === "number"
    ? value.response.status
    : undefined;
}
