import { RetryableError } from "#compiled/@workflow/errors/index.js";
import { errorMessage } from "#execution/sandbox/bindings/vercel-options.js";
import { isObject } from "#shared/guards.js";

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
  for (const candidate of walkErrorChain(error)) {
    if (readErrorStatus(candidate) !== 410 || !isObject(candidate)) continue;
    const body =
      isObject(candidate.json) && isObject(candidate.json.error) ? candidate.json.error : undefined;
    if (body?.code === "snapshot_not_found") return true;
  }
  return false;
}

export function isVercelSandboxNameConflictError(error: unknown): boolean {
  for (const candidate of walkErrorChain(error)) {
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
  for (const candidate of walkErrorChain(error)) {
    if (readErrorStatus(candidate) === expectedStatus) return true;
  }
  return false;
}

function readVercelRateLimitRetryAfter(error: unknown): Date | undefined {
  for (const candidate of walkErrorChain(error)) {
    if (readErrorStatus(candidate) !== 429) continue;
    const header = readRetryAfterHeader(candidate);
    if (header === undefined) continue;
    const retryAfter = parseRetryAfter(header);
    if (retryAfter !== undefined) return retryAfter;
  }
  return undefined;
}

function readRetryAfterHeader(value: unknown): string | undefined {
  if (!isObject(value)) return undefined;
  const sources = [
    isObject(value.response) ? value.response.headers : undefined,
    value.headers,
    value.responseHeaders,
  ];
  for (const headers of sources) {
    const header = readRetryAfterFromHeaders(headers);
    if (header !== undefined) return header;
  }
  return undefined;
}

function readRetryAfterFromHeaders(headers: unknown): string | undefined {
  if (!isObject(headers)) return undefined;
  const get = Reflect.get(headers, "get");
  if (typeof get === "function") {
    const value: unknown =
      Reflect.apply(get, headers, ["retry-after"]) ?? Reflect.apply(get, headers, ["Retry-After"]);
    return typeof value === "string" && value.trim().length > 0 ? value : undefined;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "retry-after") continue;
    if (typeof value === "string" && value.trim().length > 0) return value;
  }
  return undefined;
}

function parseRetryAfter(value: string): Date | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isSafeInteger(seconds)) return undefined;
    const retryAt = new Date(Date.now() + seconds * 1_000);
    return Number.isNaN(retryAt.getTime()) ? undefined : retryAt;
  }
  if (!/[A-Za-z]/.test(trimmed)) return undefined;
  const timestamp = Date.parse(trimmed);
  return Number.isFinite(timestamp) ? new Date(timestamp) : undefined;
}

function readErrorStatus(value: unknown): number | undefined {
  if (!isObject(value)) return undefined;
  if (typeof value.status === "number") return value.status;
  if (typeof value.statusCode === "number") return value.statusCode;
  return isObject(value.response) && typeof value.response.status === "number"
    ? value.response.status
    : undefined;
}

function* walkErrorChain(error: unknown): Generator<unknown> {
  let current = error;
  const seen = new Set<unknown>();
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    yield current;
    current = isObject(current) ? current.cause : undefined;
  }
}
