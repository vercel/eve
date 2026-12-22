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
  generation: number;
  reservedBy: symbol | undefined;
  until: number;
}

interface RateLimitCooldownStore {
  cooldowns: Map<string, RateLimitCooldown>;
  nextGeneration: number;
}

const resolvedTransports = new WeakSet<object>();
const cooldownsByTransport = new WeakMap<object, RateLimitCooldownStore>();

function createCooldownStore(): RateLimitCooldownStore {
  return { cooldowns: new Map<string, RateLimitCooldown>(), nextGeneration: 0 };
}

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
  const store = cooldownsByTransport.get(api) ?? createCooldownStore();
  cooldownsByTransport.set(api, store);
  cooldownsByTransport.set(resolved, store);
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

function parseUrl(input: string): URL | null {
  try {
    return new URL(input);
  } catch {
    return null;
  }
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
    const origin = parseUrl(target instanceof Request ? target.url : String(target))?.origin;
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
const MAX_STATUS_INSPECT_BYTES = 64 * 1024;
const AGENTS_SESSIONS_SET_STATUS = "agents.sessions.setStatus";
const SLACK_METHOD_PATTERN = /^[a-zA-Z][a-zA-Z0-9.]{1,79}$/u;
const MULTIPART_BOUNDARY_PATTERN = /boundary=(?:"([^"]+)"|([^;\s]+))/iu;
const MULTIPART_STATUS_FIELD_PATTERN =
  /^content-disposition:[^\r\n]*\bname=(?:"status"|status)(?![^\r\n]*\bfilename=)/imu;
const TRAILING_LINE_BREAK_PATTERN = /\r?\n$/u;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const TRANSIENT_STATUS_METHODS = new Set([
  "assistant.threads.setStatus",
  AGENTS_SESSIONS_SET_STATUS,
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

const noop: () => void = () => undefined;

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
  const store = resolved === undefined ? undefined : cooldownsByTransport.get(resolved);
  return {
    apiUrl: resolved?.apiBaseUrl,
    fetch: wrapSlackApiFetch(
      resolved?.fetch,
      overrides?.timeoutMs ?? DEFAULT_SLACK_API_TIMEOUT_MS,
      resolved?.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL,
      store,
      overrides?.signal,
    ),
    token,
  };
}

function slackApiMethod(target: Parameters<SlackFetch>[0], apiBaseUrl: string): string | undefined {
  const url = parseUrl(target instanceof Request ? target.url : String(target));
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

function releaseReservation(entry: RateLimitCooldown, owner: symbol): void {
  if (entry.reservedBy === owner) {
    entry.reservedBy = undefined;
  }
}

function recordCooldown(
  store: RateLimitCooldownStore,
  key: string,
  retryAfterMs: number,
  reserveOwner: symbol | undefined,
  now: number,
): RateLimitCooldown | undefined {
  const boundedMs = Math.min(MAX_SLACK_COOLDOWN_MS, retryAfterMs);
  if (boundedMs <= 0) return undefined;
  const until = now + boundedMs;
  const existing = store.cooldowns.get(key);
  if (existing !== undefined && existing.until > now) {
    if (until > existing.until) {
      existing.until = until;
      store.nextGeneration += 1;
      existing.generation = store.nextGeneration;
    }
    if (reserveOwner !== undefined) {
      existing.reservedBy = reserveOwner;
    }
    return existing;
  }
  if (existing === undefined && store.cooldowns.size >= MAX_SLACK_COOLDOWN_ENTRIES) {
    for (const [entryKey, entry] of store.cooldowns) {
      if (entry.until <= now) store.cooldowns.delete(entryKey);
    }
    if (store.cooldowns.size >= MAX_SLACK_COOLDOWN_ENTRIES) {
      const oldest = store.cooldowns.keys().next().value;
      if (oldest !== undefined) store.cooldowns.delete(oldest);
    }
  }
  store.nextGeneration += 1;
  const next: RateLimitCooldown = {
    generation: store.nextGeneration,
    reservedBy: reserveOwner,
    until,
  };
  store.cooldowns.set(key, next);
  return next;
}

function shouldRetrySharedCooldown(
  store: RateLimitCooldownStore | undefined,
  key: string | undefined,
  retryAfterMs: number,
  now: number,
): boolean {
  if (store === undefined || key === undefined) return true;
  const existing = store.cooldowns.get(key);
  if (existing === undefined || existing.until <= now) return true;
  if (existing.reservedBy !== undefined) return false;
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
  terminalSessionStatus: boolean,
): boolean {
  if (attempt >= MAX_SLACK_RATE_LIMIT_RETRIES) return false;
  if (terminalSessionStatus) return retryAfterMs <= MAX_SLACK_RETRY_AFTER_MS;
  if (method !== undefined && TRANSIENT_STATUS_METHODS.has(method)) return false;
  const maxWaitMs =
    method !== undefined && SHARED_COOLDOWN_METHODS.has(method)
      ? MAX_SLACK_READ_RETRY_AFTER_MS
      : MAX_SLACK_RETRY_AFTER_MS;
  return retryAfterMs <= maxWaitMs;
}

function isBodyReplayable(
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
): boolean {
  const initBody = init?.body;
  if (initBody !== undefined && initBody !== null) {
    if (typeof ReadableStream !== "undefined" && initBody instanceof ReadableStream) {
      return false;
    }
    if (typeof initBody === "object") {
      if (
        "getReader" in initBody &&
        typeof (initBody as { getReader?: unknown }).getReader === "function"
      ) {
        return false;
      }
      if (
        Symbol.asyncIterator in initBody &&
        typeof (initBody as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] ===
          "function"
      ) {
        return false;
      }
    }
    return true;
  }
  if (target instanceof Request) {
    return target.body === null;
  }
  return true;
}

function collectCallerSignals(
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
): AbortSignal[] {
  const signals: AbortSignal[] = [];
  if (init?.signal !== undefined && init.signal !== null) {
    signals.push(init.signal);
  }
  if (
    target instanceof Request &&
    target.signal !== undefined &&
    !signals.includes(target.signal)
  ) {
    signals.push(target.signal);
  }
  return signals;
}

function combineSignals(
  signals: readonly AbortSignal[],
): { readonly cleanup: () => void; readonly signal: AbortSignal } | undefined {
  if (signals.length === 0) return undefined;
  if (signals.length === 1) {
    return { cleanup: noop, signal: signals[0] as AbortSignal };
  }
  const controller = new AbortController();
  const listeners: Array<() => void> = [];
  const cleanup = () => {
    for (const remove of listeners) remove();
    listeners.length = 0;
  };
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      cleanup();
      return { cleanup: noop, signal: controller.signal };
    }
    const onAbort = () => {
      cleanup();
      controller.abort(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    listeners.push(() => signal.removeEventListener("abort", onAbort));
  }
  return { cleanup, signal: controller.signal };
}

function extractContentType(
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
): string | undefined {
  const headers = new Headers(
    init?.headers ?? (target instanceof Request ? target.headers : undefined),
  );
  return headers.get("content-type") ?? undefined;
}

function parseStatusFromMultipart(body: string, contentType: string): string | undefined {
  const match = MULTIPART_BOUNDARY_PATTERN.exec(contentType);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary) return undefined;
  const parts = body.split(`--${boundary}`);
  for (const part of parts) {
    if (part.startsWith("--")) continue;
    const crlfIndex = part.indexOf("\r\n\r\n");
    const lfIndex = crlfIndex === -1 ? part.indexOf("\n\n") : -1;
    const sepIndex = crlfIndex !== -1 ? crlfIndex : lfIndex;
    const sepLen = crlfIndex !== -1 ? 4 : 2;
    if (sepIndex === -1) continue;
    const partHeaders = part.slice(0, sepIndex);
    if (!MULTIPART_STATUS_FIELD_PATTERN.test(partHeaders)) continue;
    return part.slice(sepIndex + sepLen).replace(TRAILING_LINE_BREAK_PATTERN, "");
  }
  return undefined;
}

function parseStatusFromString(body: string, contentType?: string): string | undefined {
  const trimmed = body.trim();
  if (trimmed.length === 0) return undefined;
  if (contentType?.toLowerCase().includes("multipart/form-data")) {
    return parseStatusFromMultipart(body, contentType);
  }
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as { status?: unknown };
      return typeof parsed.status === "string" ? parsed.status : undefined;
    } catch {
      return undefined;
    }
  }
  return new URLSearchParams(trimmed).get("status") ?? undefined;
}

async function readStreamTextWithDeadline(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  maxBytes: number,
): Promise<string | undefined> {
  if (signal?.aborted) {
    void stream.cancel(signal.reason).catch(noop);
    throw signal.reason;
  }
  const reader = stream.getReader();
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onCallerAbort = () => controller.abort(signal?.reason);
  const onAbort = () => {
    void reader.cancel(controller.signal.reason).catch(noop);
  };
  signal?.addEventListener("abort", onCallerAbort, { once: true });
  controller.signal.addEventListener("abort", onAbort, { once: true });
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new DOMException("The Slack API request timed out.", "TimeoutError"));
    }, timeoutMs);
    timer.unref?.();
  }
  const decoder = new TextDecoder();
  let text = "";
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (controller.signal.aborted) throw controller.signal.reason;
      if (done) {
        text += decoder.decode();
        return text;
      }
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        void reader.cancel().catch(noop);
        return undefined;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    if (controller.signal.aborted) throw controller.signal.reason;
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
    controller.signal.removeEventListener("abort", onAbort);
  }
}

async function isTerminalAgentSessionStatusRequest(
  method: string,
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<boolean> {
  if (method !== AGENTS_SESSIONS_SET_STATUS) return false;
  const body = init?.body;
  let status: string | undefined;
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    const value = body.get("status");
    status = typeof value === "string" ? value : undefined;
  } else if (body instanceof URLSearchParams) {
    status = body.get("status") ?? undefined;
  } else {
    const contentType = extractContentType(target, init);
    if (typeof body === "string") {
      status = parseStatusFromString(body, contentType);
    } else if (target instanceof Request && !target.bodyUsed) {
      signal?.throwIfAborted();
      const clone = target.clone();
      if (clone.body !== null) {
        const text = await readStreamTextWithDeadline(
          clone.body,
          signal,
          timeoutMs,
          MAX_STATUS_INSPECT_BYTES,
        );
        status = text === undefined ? undefined : parseStatusFromString(text, contentType);
      }
    }
  }
  return typeof status === "string" && status.length > 0 && status !== "processing";
}

async function normalizeRateLimitedResponse(response: Response): Promise<Response> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("json")) return response;
  await response.body?.cancel();
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("content-type");
  return Response.json({ error: "ratelimited", ok: false }, { headers, status: 429 });
}

function wrapSlackApiFetch(
  baseFetch: SlackFetch | undefined,
  timeoutMs: number,
  apiBaseUrl: string,
  store: RateLimitCooldownStore | undefined,
  overrideSignal?: AbortSignal,
): SlackFetch {
  return async (target, init) => {
    const rawFetch = baseFetch ?? globalThis.fetch;
    const method = slackApiMethod(target, apiBaseUrl);
    const key = store === undefined ? undefined : cooldownKeyFor(method, target, init);
    const callerSignals = [
      ...collectCallerSignals(target, init),
      ...(overrideSignal !== undefined ? [overrideSignal] : []),
    ];
    const combinedSignal = combineSignals(callerSignals);
    const canReplay = isBodyReplayable(target, init);
    let attempt = 0;
    let callGeneration = store?.nextGeneration ?? 0;
    let releaseCurrentReservation: () => void = noop;
    let terminalSessionStatus: boolean | undefined;

    const resolveTerminalSessionStatus = async (): Promise<boolean> => {
      if (terminalSessionStatus !== undefined) return terminalSessionStatus;
      terminalSessionStatus =
        method === AGENTS_SESSIONS_SET_STATUS
          ? await isTerminalAgentSessionStatusRequest(
              method,
              target,
              init,
              combinedSignal?.signal,
              timeoutMs,
            )
          : false;
      return terminalSessionStatus;
    };

    try {
      if (store !== undefined && key !== undefined && method !== undefined) {
        const active = store.cooldowns.get(key);
        if (active !== undefined) {
          const initialRemainingMs = active.until - Date.now();
          if (initialRemainingMs <= 0) {
            store.cooldowns.delete(key);
            callGeneration = store.nextGeneration;
          } else {
            combinedSignal?.signal.throwIfAborted();
            const bypassCooldown = await resolveTerminalSessionStatus();
            const current = store.cooldowns.get(key);
            const remainingMs = current === undefined ? 0 : current.until - Date.now();
            if (current === undefined || remainingMs <= 0) {
              if (current !== undefined) store.cooldowns.delete(key);
              callGeneration = store.nextGeneration;
            } else if (bypassCooldown) {
              callGeneration = current.generation;
            } else if (
              NO_COOLDOWN_RECOVERY_METHODS.has(method) ||
              current.reservedBy !== undefined ||
              remainingMs > MAX_SLACK_READ_RETRY_AFTER_MS
            ) {
              return rateLimitedResponse(remainingMs);
            } else {
              const owner = Symbol("probe");
              const expectedUntil = current.until;
              current.reservedBy = owner;
              try {
                await waitUntilTimestamp(expectedUntil, combinedSignal?.signal);
              } catch (error) {
                releaseReservation(current, owner);
                throw error;
              }
              const latest = store.cooldowns.get(key);
              if (latest !== undefined) {
                const postSleepRemainingMs = latest.until - Date.now();
                if (latest.until > expectedUntil && postSleepRemainingMs > 0) {
                  releaseReservation(latest, owner);
                  return rateLimitedResponse(postSleepRemainingMs);
                }
              }
              callGeneration = latest?.generation ?? current.generation;
              releaseCurrentReservation = () => {
                releaseReservation(current, owner);
                if (latest !== undefined && latest !== current) {
                  releaseReservation(latest, owner);
                }
              };
              attempt = MAX_SLACK_RATE_LIMIT_RETRIES;
            }
          }
        }
      }

      for (; ; attempt += 1) {
        let response: Response;
        try {
          response = await fetchWithDeadline(rawFetch, target, init, callerSignals, timeoutMs);
        } catch (error) {
          releaseCurrentReservation();
          throw error;
        }

        if (response.status !== 429) {
          releaseCurrentReservation();
          if (response.ok && store !== undefined && key !== undefined) {
            const existing = store.cooldowns.get(key);
            if (existing !== undefined && existing.generation <= callGeneration) {
              store.cooldowns.delete(key);
            }
          }
          return response;
        }

        releaseCurrentReservation();
        releaseCurrentReservation = noop;

        const isTerminal =
          method === AGENTS_SESSIONS_SET_STATUS ? await resolveTerminalSessionStatus() : false;
        const now = Date.now();
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        const willRetry =
          canReplay &&
          canRetryRateLimit(method, attempt, retryAfterMs, isTerminal) &&
          (isTerminal || shouldRetrySharedCooldown(store, key, retryAfterMs, now));
        const owner = willRetry && !isTerminal ? Symbol("retry") : undefined;
        const stored =
          store !== undefined && key !== undefined
            ? recordCooldown(store, key, retryAfterMs, owner, now)
            : undefined;
        const expectedUntil = isTerminal
          ? now + retryAfterMs
          : stored === undefined
            ? now + retryAfterMs
            : stored.until;

        if (willRetry) {
          callGeneration = stored?.generation ?? callGeneration;
          releaseCurrentReservation =
            stored === undefined || owner === undefined
              ? noop
              : () => releaseReservation(stored, owner);
          await response.body?.cancel();
          if (!isTerminal && store !== undefined && key !== undefined) {
            const afterCancel = store.cooldowns.get(key);
            if (afterCancel !== undefined) {
              const afterCancelRemainingMs = afterCancel.until - Date.now();
              if (afterCancel.until > expectedUntil && afterCancelRemainingMs > 0) {
                releaseCurrentReservation();
                return rateLimitedResponse(afterCancelRemainingMs);
              }
            }
          }
          try {
            await waitUntilTimestamp(expectedUntil, combinedSignal?.signal);
          } catch (error) {
            releaseCurrentReservation();
            throw error;
          }
          if (!isTerminal && store !== undefined && key !== undefined) {
            const latest = store.cooldowns.get(key);
            if (latest !== undefined) {
              const remainingMs = latest.until - Date.now();
              if (latest.until > expectedUntil && remainingMs > 0) {
                releaseCurrentReservation();
                return rateLimitedResponse(remainingMs);
              }
              callGeneration = latest.generation;
            }
          }
          continue;
        }

        return normalizeRateLimitedResponse(response);
      }
    } finally {
      combinedSignal?.cleanup();
    }
  };
}

async function fetchWithDeadline(
  rawFetch: SlackFetch,
  target: Parameters<SlackFetch>[0],
  init: Parameters<SlackFetch>[1],
  callerSignals: readonly AbortSignal[],
  timeoutMs: number,
): Promise<Response> {
  if (timeoutMs <= 0 && callerSignals.length === 0) {
    return rawFetch(target, init);
  }
  const controller = new AbortController();
  const removeListeners: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cleanedUp = false;
  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    for (const remove of removeListeners) remove();
    removeListeners.length = 0;
  };
  for (const callerSignal of callerSignals) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
      break;
    }
    const onAbort = () => controller.abort(callerSignal.reason);
    callerSignal.addEventListener("abort", onAbort, { once: true });
    removeListeners.push(() => callerSignal.removeEventListener("abort", onAbort));
  }
  if (controller.signal.aborted) {
    cleanup();
    throw controller.signal.reason;
  }
  if (timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(new DOMException("The Slack API request timed out.", "TimeoutError"));
    }, timeoutMs);
    timer.unref?.();
  }
  let response: Response;
  try {
    response = await rawFetch(target, { ...init, signal: controller.signal });
  } catch (error) {
    cleanup();
    throw error;
  }
  if (response.body === null || response.body.locked || NULL_BODY_STATUSES.has(response.status)) {
    cleanup();
    return response;
  }
  const reader = response.body.getReader();
  let streamClosed = false;
  const wrappedBody = new ReadableStream<Uint8Array>({
    async cancel(reason) {
      streamClosed = true;
      cleanup();
      await reader.cancel(reason).catch(noop);
    },
    async pull(streamController) {
      try {
        const { done, value } = await reader.read();
        if (streamClosed) return;
        if (done) {
          streamClosed = true;
          cleanup();
          streamController.close();
          return;
        }
        streamController.enqueue(value);
      } catch (error) {
        if (!streamClosed) {
          streamClosed = true;
          cleanup();
          streamController.error(error);
        }
      }
    },
    start(streamController) {
      const onSignalAbort = () => {
        if (streamClosed) return;
        streamClosed = true;
        const reason = controller.signal.reason;
        cleanup();
        void reader.cancel(reason).catch(noop);
        try {
          streamController.error(reason);
        } catch {
          return;
        }
      };
      if (controller.signal.aborted) {
        onSignalAbort();
        return;
      }
      controller.signal.addEventListener("abort", onSignalAbort, { once: true });
      removeListeners.push(() => controller.signal.removeEventListener("abort", onSignalAbort));
    },
  });
  return new Response(wrappedBody, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function parseRetryAfterMs(header: string | null): number {
  if (header === null || header.trim() === "") return DEFAULT_SLACK_RETRY_AFTER_MS;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1_000));
  const atMs = Date.parse(header);
  if (Number.isFinite(atMs)) return Math.max(0, atMs - Date.now());
  return DEFAULT_SLACK_RETRY_AFTER_MS;
}

async function waitUntilTimestamp(untilMs: number, signal: AbortSignal | undefined): Promise<void> {
  for (;;) {
    const remainingMs = untilMs - Date.now();
    if (remainingMs <= 0) {
      signal?.throwIfAborted();
      return;
    }
    await waitWithSignal(remainingMs, signal);
  }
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
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function isConfiguredSlackFileUrl(
  api: SlackTransportOptions | undefined,
  url: string,
): boolean {
  const base = api?.fileBaseUrl;
  if (base === undefined) return false;
  return parseUrl(url)?.href.startsWith(base) === true;
}

function slackBaseHref(base: string | undefined, option: string): string | undefined {
  if (base === undefined) return undefined;
  const parsed = parseUrl(base);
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
