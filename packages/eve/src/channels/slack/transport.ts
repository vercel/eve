import { createHash } from "node:crypto";

import { callSlackApi as callSlackApiPrimitive } from "@chat-adapter/slack/api";

/** Fetch implementation used for Slack traffic. */
export type SlackFetch = typeof globalThis.fetch;

/**
 * Slack Web API JSON response envelope. `ok` signals success, `error`
 * carries Slack's error code on failure, and method-specific fields pass
 * through verbatim. Callers inspect `ok` themselves.
 */
export interface SlackApiResponse {
  error?: string;
  needed?: string;
  ok: boolean;
  provided?: string;
  response_metadata?: {
    messages?: string[];
    next_cursor?: string;
    warnings?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface SlackApiRequestOptions {
  apiUrl?: string;
  fetch?: SlackFetch;
  token: string | (() => Promise<string> | string);
}

/**
 * Slack API transport overrides. The base URLs say where a call may go:
 * `apiBaseUrl` defaults to `https://slack.com/api/`, and `fileBaseUrl` falls back to
 * `apiBaseUrl` for attachment downloads. Both are absolute http or https URLs
 * carrying no query string or fragment.
 *
 * `fetch` says how the traffic travels: it replaces the global fetch, which attaches
 * the per-call header a host behind an authenticating proxy requires, and observes or
 * stubs the calls. It is confined to the configured bases' origins, so a wrapper may
 * attach a credential without checking each destination itself. With no base
 * configured every call goes to Slack's own hosts and it sees all of them.
 */
export interface SlackTransportOptions {
  readonly apiBaseUrl?: string;
  readonly fetch?: SlackFetch;
  readonly fileBaseUrl?: string;
}

interface RateLimitCooldown {
  until: number;
  retryReserved: boolean;
}

type RateLimitCooldownStore = Map<string, RateLimitCooldown>;

const resolvedTransports = new WeakSet<object>();
const cooldownsByTransport = new WeakMap<object, RateLimitCooldownStore>();

function createResolvedTransport(api: SlackTransportOptions): SlackTransportOptions {
  if (resolvedTransports.has(api)) return api;
  const apiBaseUrl = slackBaseHref(api.apiBaseUrl, "api.apiBaseUrl");
  const fileBaseUrl =
    api.fileBaseUrl === undefined ? apiBaseUrl : slackBaseHref(api.fileBaseUrl, "api.fileBaseUrl");
  const resolved = {
    apiBaseUrl,
    fetch: confineFetch(api.fetch, apiBaseUrl, fileBaseUrl),
    fileBaseUrl,
  };
  const cooldowns = cooldownsByTransport.get(api) ?? new Map<string, RateLimitCooldown>();
  cooldownsByTransport.set(api, cooldowns);
  cooldownsByTransport.set(resolved, cooldowns);
  resolvedTransports.add(resolved);
  return resolved;
}

export function resolveSlackTransportOptions(
  api: SlackTransportOptions | undefined,
): SlackTransportOptions | undefined {
  if (api === undefined) return undefined;
  return createResolvedTransport(api);
}

export function resolveSlackChannelTransport(
  api: SlackTransportOptions | undefined,
): SlackTransportOptions {
  return createResolvedTransport(api ?? {});
}

function confineFetch(
  custom: SlackFetch | undefined,
  apiBaseUrl: string | undefined,
  fileBaseUrl: string | undefined,
): SlackFetch | undefined {
  if (custom === undefined) return undefined;
  const bases = [apiBaseUrl, fileBaseUrl].filter((base) => base !== undefined);
  if (bases.length === 0) return custom;
  const origins = new Set(bases.map((base) => new URL(base).origin));
  return (target, init) => {
    const origin = URL.parse(target instanceof Request ? target.url : String(target))?.origin;
    return origin !== undefined && origins.has(origin)
      ? custom(target, init)
      : globalThis.fetch(target, init);
  };
}

const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api/";
export const DEFAULT_SLACK_API_TIMEOUT_MS = 15_000;
export const SLACK_UPLOAD_TIMEOUT_MS = 60_000;
const MAX_SLACK_RETRY_AFTER_MS = 10_000;
const MAX_SLACK_READ_RETRY_AFTER_MS = 3_000;
const DEFAULT_SLACK_RETRY_AFTER_MS = 1_000;
const MAX_SLACK_COOLDOWN_MS = 60 * 60 * 1_000;
const MAX_SLACK_COOLDOWN_ENTRIES = 256;
const MAX_SLACK_RATE_LIMIT_RETRIES = 1;
const SLACK_METHOD_PATTERN = /^[a-zA-Z][a-zA-Z0-9.]{1,79}$/u;

const TRANSIENT_STATUS_METHODS = new Set([
  "assistant.threads.setStatus",
  "agents.sessions.setStatus",
]);

const NO_COOLDOWN_RECOVERY_METHODS = new Set([...TRANSIENT_STATUS_METHODS, "chat.getPermalink"]);

const SHARED_COOLDOWN_METHODS = new Set([
  "conversations.info",
  "conversations.replies",
  "conversations.history",
  "conversations.list",
  "users.info",
  "chat.getPermalink",
  ...TRANSIENT_STATUS_METHODS,
]);

export interface SlackApiOptionsOverrides {
  readonly timeoutMs?: number;
}

export function slackApiOptions(
  api: SlackTransportOptions | undefined,
  token: SlackApiRequestOptions["token"],
  overrides?: SlackApiOptionsOverrides,
): SlackApiRequestOptions {
  const resolved = resolveSlackTransportOptions(api);
  const cooldowns = resolved === undefined ? undefined : cooldownsByTransport.get(resolved);
  return {
    apiUrl: resolved?.apiBaseUrl,
    fetch: wrapSlackApiFetch(
      resolved?.fetch,
      overrides?.timeoutMs ?? DEFAULT_SLACK_API_TIMEOUT_MS,
      resolved?.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL,
      cooldowns,
    ),
    token,
  };
}

function slackApiMethod(target: Parameters<SlackFetch>[0], apiBaseUrl: string): string | undefined {
  const url = URL.parse(target instanceof Request ? target.url : String(target));
  if (url === null) return undefined;
  const href = `${url.origin}${url.pathname}`;
  if (!href.startsWith(apiBaseUrl)) return undefined;
  const method = href.slice(apiBaseUrl.length);
  return SLACK_METHOD_PATTERN.test(method) ? method : undefined;
}

function cooldownKeyFor(
  method: string | undefined,
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
): string | undefined {
  if (method === undefined || !SHARED_COOLDOWN_METHODS.has(method)) return undefined;
  const headers = new Headers(
    init?.headers ?? (target instanceof Request ? target.headers : undefined),
  );
  const authorization = headers.get("authorization");
  if (authorization === null || authorization.length === 0) return undefined;
  return `${method}:${createHash("sha256").update(authorization).digest("hex")}`;
}

function rateLimitedResponse(remainingMs: number): Response {
  const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1_000));
  return Response.json(
    { error: "ratelimited", ok: false },
    { headers: { "retry-after": String(retryAfterSeconds) }, status: 429 },
  );
}

function recordCooldown(
  cooldowns: RateLimitCooldownStore,
  key: string,
  retryAfterMs: number,
  retryReserved: boolean,
  now: number,
): RateLimitCooldown | undefined {
  const boundedMs = Math.min(MAX_SLACK_COOLDOWN_MS, retryAfterMs);
  if (boundedMs <= 0) return undefined;
  const until = now + boundedMs;
  const existing = cooldowns.get(key);
  if (existing !== undefined && existing.until >= until) {
    if (retryReserved) existing.retryReserved = true;
    return existing;
  }
  if (existing === undefined && cooldowns.size >= MAX_SLACK_COOLDOWN_ENTRIES) {
    for (const [entryKey, entry] of cooldowns) {
      if (entry.until <= now) cooldowns.delete(entryKey);
    }
    if (cooldowns.size >= MAX_SLACK_COOLDOWN_ENTRIES) {
      const oldest = cooldowns.keys().next().value;
      if (oldest !== undefined) cooldowns.delete(oldest);
    }
  }
  const next: RateLimitCooldown = { retryReserved, until };
  cooldowns.set(key, next);
  return next;
}

function shouldRetrySharedCooldown(
  cooldowns: RateLimitCooldownStore | undefined,
  key: string | undefined,
  retryAfterMs: number,
  now: number,
): boolean {
  if (cooldowns === undefined || key === undefined) return true;
  const existing = cooldowns.get(key);
  if (existing === undefined || existing.until <= now) return true;
  if (existing.retryReserved) return false;
  const effectiveUntil = Math.max(
    existing.until,
    now + Math.min(MAX_SLACK_COOLDOWN_MS, retryAfterMs),
  );
  return effectiveUntil - now <= MAX_SLACK_READ_RETRY_AFTER_MS;
}

function canRetryRateLimit(
  method: string | undefined,
  attempt: number,
  retryAfterMs: number,
): boolean {
  if (attempt >= MAX_SLACK_RATE_LIMIT_RETRIES) return false;
  if (method !== undefined && TRANSIENT_STATUS_METHODS.has(method)) return false;
  const maxWaitMs =
    method !== undefined && SHARED_COOLDOWN_METHODS.has(method)
      ? MAX_SLACK_READ_RETRY_AFTER_MS
      : MAX_SLACK_RETRY_AFTER_MS;
  return retryAfterMs <= maxWaitMs;
}

function wrapSlackApiFetch(
  baseFetch: SlackFetch | undefined,
  timeoutMs: number,
  apiBaseUrl: string,
  cooldowns: RateLimitCooldownStore | undefined,
): SlackFetch {
  return async (target, init) => {
    const rawFetch = baseFetch ?? globalThis.fetch;
    const method = slackApiMethod(target, apiBaseUrl);
    const key = cooldowns === undefined ? undefined : cooldownKeyFor(method, target, init);
    let attempt = 0;

    if (cooldowns !== undefined && key !== undefined && method !== undefined) {
      const active = cooldowns.get(key);
      if (active !== undefined) {
        const remainingMs = active.until - Date.now();
        if (remainingMs <= 0) {
          cooldowns.delete(key);
        } else {
          const signal = init?.signal ?? undefined;
          signal?.throwIfAborted();
          if (
            NO_COOLDOWN_RECOVERY_METHODS.has(method) ||
            active.retryReserved ||
            remainingMs > MAX_SLACK_READ_RETRY_AFTER_MS
          ) {
            return rateLimitedResponse(remainingMs);
          }
          active.retryReserved = true;
          try {
            await waitWithSignal(remainingMs, signal);
          } catch (error) {
            active.retryReserved = false;
            throw error;
          }
          attempt = MAX_SLACK_RATE_LIMIT_RETRIES;
        }
      }
    }

    for (; ; attempt += 1) {
      const response = await fetchWithTimeout(rawFetch, target, init, timeoutMs);
      if (response.status !== 429) {
        if (cooldowns !== undefined && key !== undefined) cooldowns.delete(key);
        return response;
      }

      const now = Date.now();
      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      const willRetry =
        canRetryRateLimit(method, attempt, retryAfterMs) &&
        shouldRetrySharedCooldown(cooldowns, key, retryAfterMs, now);
      const stored =
        cooldowns !== undefined && key !== undefined
          ? recordCooldown(cooldowns, key, retryAfterMs, willRetry, now)
          : undefined;

      if (willRetry) {
        await response.body?.cancel();
        const retryWaitMs =
          stored === undefined ? retryAfterMs : Math.max(retryAfterMs, stored.until - now);
        try {
          await waitWithSignal(retryWaitMs, init?.signal ?? undefined);
        } catch (error) {
          if (stored !== undefined) stored.retryReserved = false;
          throw error;
        }
        continue;
      }

      const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
      if (contentType.includes("json")) return response;
      await response.body?.cancel();
      return Response.json(
        { error: "ratelimited", ok: false },
        { headers: response.headers, status: 429 },
      );
    }
  };
}

async function fetchWithTimeout(
  rawFetch: SlackFetch,
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const callerSignal = init?.signal ?? undefined;
  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal !== undefined) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new DOMException("The Slack API request timed out.", "TimeoutError"));
  }, timeoutMs);
  timer.unref?.();
  try {
    return await rawFetch(target, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }
}

function parseRetryAfterMs(header: string | null): number {
  if (header === null || header.trim() === "") return DEFAULT_SLACK_RETRY_AFTER_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1_000));
  const atMs = Date.parse(header);
  if (Number.isFinite(atMs)) return Math.max(0, atMs - Date.now());
  return DEFAULT_SLACK_RETRY_AFTER_MS;
}

function waitWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function isConfiguredSlackFileUrl(
  api: SlackTransportOptions | undefined,
  url: string,
): boolean {
  const base = api?.fileBaseUrl;
  if (base === undefined) return false;
  return URL.parse(url)?.href.startsWith(base) === true;
}

function slackBaseHref(base: string | undefined, option: string): string | undefined {
  if (base === undefined) return undefined;
  const parsed = URL.parse(base);
  if (parsed === null || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    throw new TypeError(`${option} must be an absolute http or https URL. Received: ${base}`);
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    throw new TypeError(`${option} must carry no query string or fragment. Received: ${base}`);
  }
  return parsed.href.endsWith("/") ? parsed.href : `${parsed.href}/`;
}

const slackResponseErrors = new WeakSet<object>();

export async function callSlackApiTrackingResponse(
  operation: string,
  body: Record<string, unknown>,
  options: SlackApiRequestOptions,
): Promise<SlackApiResponse> {
  let responded = false;
  const observe: typeof globalThis.fetch = async (input, init) => {
    const response = await (options.fetch ?? globalThis.fetch)(input, init);
    responded = true;
    return response;
  };
  try {
    return await callSlackApiPrimitive(operation, body, { ...options, fetch: observe });
  } catch (error) {
    if (responded && typeof error === "object" && error !== null) {
      slackResponseErrors.add(error);
    }
    throw error;
  }
}

export function isSlackResponseError(error: unknown): boolean {
  return typeof error === "object" && error !== null && slackResponseErrors.has(error);
}
