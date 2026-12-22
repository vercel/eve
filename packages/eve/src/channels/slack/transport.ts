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

const resolvedTransports = new WeakSet<object>();

export function resolveSlackTransportOptions(
  api: SlackTransportOptions | undefined,
): SlackTransportOptions | undefined {
  if (api === undefined) return undefined;
  if (resolvedTransports.has(api)) return api;
  const apiBaseUrl = slackBaseHref(api.apiBaseUrl, "api.apiBaseUrl");
  const fileBaseUrl =
    api.fileBaseUrl === undefined ? apiBaseUrl : slackBaseHref(api.fileBaseUrl, "api.fileBaseUrl");
  const resolved = {
    apiBaseUrl,
    fetch: confineFetch(api.fetch, apiBaseUrl, fileBaseUrl),
    fileBaseUrl,
  };
  resolvedTransports.add(resolved);
  return resolved;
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

export const DEFAULT_SLACK_API_TIMEOUT_MS = 15_000;
export const SLACK_UPLOAD_TIMEOUT_MS = 60_000;
const MAX_SLACK_RETRY_AFTER_MS = 10_000;
const DEFAULT_SLACK_RETRY_AFTER_MS = 1_000;
const MAX_SLACK_RATE_LIMIT_RETRIES = 1;

export interface SlackApiOptionsOverrides {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export function slackApiOptions(
  api: SlackTransportOptions | undefined,
  token: SlackApiRequestOptions["token"],
  overrides?: SlackApiOptionsOverrides,
): SlackApiRequestOptions {
  const resolved = resolveSlackTransportOptions(api);
  return {
    apiUrl: resolved?.apiBaseUrl,
    fetch: wrapSlackApiFetch(
      resolved?.fetch,
      overrides?.timeoutMs ?? DEFAULT_SLACK_API_TIMEOUT_MS,
      overrides?.signal,
    ),
    token,
  };
}

function combineSignals(
  callerSignal: AbortSignal | undefined,
  overrideSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (callerSignal === undefined) return overrideSignal;
  if (overrideSignal === undefined) return callerSignal;
  return AbortSignal.any([callerSignal, overrideSignal]);
}

function wrapSlackApiFetch(
  baseFetch: SlackFetch | undefined,
  timeoutMs: number,
  overrideSignal?: AbortSignal,
): SlackFetch {
  return async (target, init) => {
    const rawFetch = baseFetch ?? globalThis.fetch;
    const effectiveSignal = combineSignals(init?.signal ?? undefined, overrideSignal);
    const effectiveInit =
      effectiveSignal === undefined ? init : { ...init, signal: effectiveSignal };
    for (let attempt = 0; ; attempt += 1) {
      const response = await fetchWithTimeout(rawFetch, target, effectiveInit, timeoutMs);
      if (response.status !== 429) return response;

      const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
      if (attempt < MAX_SLACK_RATE_LIMIT_RETRIES && retryAfterMs <= MAX_SLACK_RETRY_AFTER_MS) {
        await response.body?.cancel();
        await waitWithSignal(retryAfterMs, effectiveSignal);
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

export function waitWithSignal(ms: number, signal: AbortSignal | undefined): Promise<void> {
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
