import { lookup } from "node:dns";
import type { LookupFunction } from "node:net";

import type { Dispatcher1Wrapper } from "undici";

import { readActiveContextKey } from "#context/container.js";
import { ParentSessionKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { isBlockedDestinationHost } from "#shared/network-address.js";

export class UnsafeDestinationError extends Error {
  constructor(
    message = "URL must not target localhost, private, link-local, or reserved IP addresses.",
  ) {
    super(message);
    this.name = "UnsafeDestinationError";
  }
}

export interface PublicDestinationPolicy {
  readonly allowLoopback: boolean;
}

type DispatcherRequestInit = Omit<RequestInit, "dispatcher"> & {
  readonly dispatcher: Dispatcher1Wrapper;
};

export function assertPublicHostname(hostname: string, policy: PublicDestinationPolicy): void {
  if (isBlockedDestinationHost(hostname, policy)) {
    throw new UnsafeDestinationError();
  }
}

export async function createPublicDispatcher(
  policy: PublicDestinationPolicy,
): Promise<Dispatcher1Wrapper> {
  const { Agent, Dispatcher1Wrapper } = await import("undici");
  return new Dispatcher1Wrapper(new Agent({ connect: { lookup: createPublicLookup(policy) } }));
}

export function findUnsafeDestinationError(error: unknown): UnsafeDestinationError | undefined {
  if (error instanceof UnsafeDestinationError) return error;
  return error instanceof Error && error.cause instanceof UnsafeDestinationError
    ? error.cause
    : undefined;
}

export function fetchWithDispatcher(url: string | URL, init: DispatcherRequestInit) {
  const fetchWithUndici = fetch as typeof fetch &
    ((input: string | URL, init: DispatcherRequestInit) => Promise<Response>);
  return fetchWithUndici(url, init);
}

function createPublicLookup(policy: PublicDestinationPolicy): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error !== null) {
        callback(error, "", 0);
        return;
      }

      if (addresses.some(({ address }) => isBlockedDestinationHost(address, policy))) {
        callback(new UnsafeDestinationError(), "", 0);
        return;
      }

      const matchingAddresses =
        lookupOptions.family === undefined || lookupOptions.family === 0
          ? addresses
          : addresses.filter(({ family }) => family === lookupOptions.family);

      if (matchingAddresses.length === 0) {
        const error = new Error(
          `Unable to resolve URL hostname "${hostname}" in the requested IP family.`,
        );
        Object.assign(error, { code: "ENOTFOUND" });
        callback(error, "", 0);
        return;
      }

      if (lookupOptions.all === true) {
        callback(null, matchingAddresses);
        return;
      }

      const selected = matchingAddresses[0]!;
      callback(null, selected.address, selected.family);
    });
  };
}

export interface ReadBoundedResponseOptions {
  readonly idleTimeoutMs?: number;
  readonly scope?: string;
  readonly signal?: AbortSignal;
}

export interface ResponseByteBudgetOptions {
  readonly idleTimeoutMs?: number;
  readonly maxGlobalBytes?: number;
  readonly maxScopeBytes?: number;
  readonly maxWaitMs?: number;
}

export interface ResponseByteBudgetSnapshot {
  readonly globalBytes: number;
  readonly scopeBytes: ReadonlyMap<string, number>;
}

export interface ResponseByteBudget {
  readResponse(
    response: Response,
    maxResponseSize: number,
    options?: ReadBoundedResponseOptions,
  ): Promise<Response>;
  snapshot(): ResponseByteBudgetSnapshot;
}

type AcquireOutcome = "acquired" | "aborted" | "global-exceeded" | "scope-exceeded" | "timed-out";

interface BudgetWaiter {
  readonly bytes: number;
  readonly onAbort: (() => void) | undefined;
  readonly resolve: (outcome: AcquireOutcome) => void;
  readonly scope: string;
  readonly scopeLimit: number;
  settled: boolean;
  readonly signal: AbortSignal | undefined;
  readonly timer: ReturnType<typeof setTimeout>;
}

const MAX_AGGREGATE_IN_FLIGHT_RESPONSE_BYTES = 64 * 1024 * 1024;
const MAX_SCOPE_IN_FLIGHT_RESPONSE_BYTES = 16 * 1024 * 1024;
const DEFAULT_IDLE_READ_TIMEOUT_MS = 15_000;

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref?: () => void }).unref?.();
  }
}

function abortErrorOf(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function resolveActiveBudgetScope(): string {
  const parent = readActiveContextKey(ParentSessionKey) ?? readActiveContextKey(SessionKey)?.parent;
  const rootSessionId = parent?.rootSessionId;
  if (rootSessionId !== undefined && rootSessionId.length > 0) {
    return `session:${rootSessionId}`;
  }
  const sessionId = readActiveContextKey(SessionIdKey);
  if (sessionId !== undefined && sessionId.length > 0) {
    return `session:${sessionId}`;
  }
  return "unscoped";
}

function parseContentLength(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

async function readChunkWithDeadline<T extends Uint8Array>(
  reader: Pick<ReadableStreamDefaultReader<T>, "read">,
  remainingMs: number,
  idleTimeoutMs: number,
  signal?: AbortSignal,
): ReturnType<ReadableStreamDefaultReader<T>["read"]> {
  if (signal?.aborted) {
    throw abortErrorOf(signal);
  }
  if (remainingMs <= 0) {
    throw new ResponseReadTimeoutError(idleTimeoutMs);
  }

  return await new Promise<Awaited<ReturnType<ReadableStreamDefaultReader<T>["read"]>>>(
    (resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      const onTimeout = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new ResponseReadTimeoutError(idleTimeoutMs));
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(abortErrorOf(signal!));
      };
      const timer = setTimeout(onTimeout, remainingMs);
      unrefTimer(timer);
      signal?.addEventListener("abort", onAbort, { once: true });
      reader.read().then(
        (result) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(result);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(error);
        },
      );
    },
  );
}

export function createResponseByteBudget(
  options: ResponseByteBudgetOptions = {},
): ResponseByteBudget {
  const maxGlobalBytes = options.maxGlobalBytes ?? MAX_AGGREGATE_IN_FLIGHT_RESPONSE_BYTES;
  const maxScopeBytes = Math.min(
    maxGlobalBytes,
    options.maxScopeBytes ?? MAX_SCOPE_IN_FLIGHT_RESPONSE_BYTES,
  );
  const defaultIdleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_READ_TIMEOUT_MS;
  const maxWaitMs = options.maxWaitMs ?? defaultIdleTimeoutMs;

  let globalInFlight = 0;
  let globalCommitted = 0;
  const scopeInFlight = new Map<string, number>();
  const scopeCommitted = new Map<string, number>();
  const waiters: BudgetWaiter[] = [];

  const settleWaiter = (waiter: BudgetWaiter, outcome: AcquireOutcome): void => {
    if (waiter.settled) return;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    if (waiter.signal !== undefined && waiter.onAbort !== undefined) {
      waiter.signal.removeEventListener("abort", waiter.onAbort);
    }
    const index = waiters.indexOf(waiter);
    if (index !== -1) {
      waiters.splice(index, 1);
    }
    waiter.resolve(outcome);
  };

  const drainWaiters = (): void => {
    let i = 0;
    while (i < waiters.length) {
      const waiter = waiters[i]!;
      if (waiter.bytes > waiter.scopeLimit) {
        settleWaiter(waiter, "scope-exceeded");
        continue;
      }
      const currentScopeCommitted = scopeCommitted.get(waiter.scope) ?? 0;
      if (
        currentScopeCommitted + waiter.bytes <= waiter.scopeLimit &&
        globalCommitted + waiter.bytes <= maxGlobalBytes
      ) {
        globalCommitted += waiter.bytes;
        scopeCommitted.set(waiter.scope, currentScopeCommitted + waiter.bytes);
        settleWaiter(waiter, "acquired");
        continue;
      }
      i += 1;
    }
  };

  const acquireReservation = (
    scope: string,
    bytes: number,
    scopeLimit: number,
    signal?: AbortSignal,
  ): Promise<AcquireOutcome> => {
    if (bytes <= 0) return Promise.resolve("acquired");
    if (signal?.aborted) return Promise.resolve("aborted");
    if (bytes > maxGlobalBytes) return Promise.resolve("global-exceeded");
    if (bytes > scopeLimit) return Promise.resolve("scope-exceeded");

    const currentScopeCommitted = scopeCommitted.get(scope) ?? 0;
    const hasScopedWaiter = waiters.some((w) => w.scope === scope);
    if (
      !hasScopedWaiter &&
      currentScopeCommitted + bytes <= scopeLimit &&
      globalCommitted + bytes <= maxGlobalBytes
    ) {
      globalCommitted += bytes;
      scopeCommitted.set(scope, currentScopeCommitted + bytes);
      return Promise.resolve("acquired");
    }

    return new Promise<AcquireOutcome>((resolve) => {
      const onAbort = () => {
        settleWaiter(waiter, "aborted");
        drainWaiters();
      };
      const timer = setTimeout(() => {
        settleWaiter(waiter, "timed-out");
        drainWaiters();
      }, maxWaitMs);
      unrefTimer(timer);
      const waiter: BudgetWaiter = {
        bytes,
        onAbort: signal !== undefined ? onAbort : undefined,
        resolve,
        scope,
        scopeLimit,
        settled: false,
        signal,
        timer,
      };
      waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  const release = (scope: string, heldBytes: number, committedBytes: number): void => {
    if (heldBytes > 0) {
      globalInFlight = Math.max(0, globalInFlight - heldBytes);
      const nextScope = (scopeInFlight.get(scope) ?? 0) - heldBytes;
      if (nextScope <= 0) {
        scopeInFlight.delete(scope);
      } else {
        scopeInFlight.set(scope, nextScope);
      }
    }
    if (committedBytes > 0) {
      globalCommitted = Math.max(0, globalCommitted - committedBytes);
      const nextScopeCommitted = (scopeCommitted.get(scope) ?? 0) - committedBytes;
      if (nextScopeCommitted <= 0) {
        scopeCommitted.delete(scope);
      } else {
        scopeCommitted.set(scope, nextScopeCommitted);
      }
      drainWaiters();
    }
  };

  const readBoundedBody = async (
    response: Response,
    maxResponseSize: number,
    readOptions?: ReadBoundedResponseOptions,
  ): Promise<Uint8Array> => {
    if (response.body === null) {
      return new Uint8Array();
    }

    const idleTimeoutMs = readOptions?.idleTimeoutMs ?? defaultIdleTimeoutMs;
    const scope = readOptions?.scope ?? resolveActiveBudgetScope();
    const scopeLimit = Math.min(maxGlobalBytes, Math.max(maxScopeBytes, maxResponseSize));
    const reservationBytes = Math.min(maxResponseSize, maxGlobalBytes);
    const signal = readOptions?.signal;
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let byteLength = 0;
    let heldBytes = 0;
    let committedBytes = 0;
    let completed = false;

    try {
      const outcome = await acquireReservation(scope, reservationBytes, scopeLimit, signal);
      if (outcome === "aborted") {
        throw abortErrorOf(signal!);
      }
      if (outcome !== "acquired") {
        throw new ResponseTooLargeError(maxResponseSize);
      }
      committedBytes = reservationBytes;

      let deadlineAt = Date.now() + idleTimeoutMs;
      while (true) {
        const remainingMs = Math.max(0, deadlineAt - Date.now());
        const { done, value } = await readChunkWithDeadline(
          reader,
          remainingMs,
          idleTimeoutMs,
          signal,
        );
        if (done) {
          completed = true;
          break;
        }
        if (value.byteLength === 0) {
          continue;
        }
        deadlineAt = Date.now() + idleTimeoutMs;

        if (
          byteLength + value.byteLength > maxResponseSize ||
          byteLength + value.byteLength > reservationBytes
        ) {
          throw new ResponseTooLargeError(maxResponseSize);
        }

        const currentScope = scopeInFlight.get(scope) ?? 0;
        if (currentScope + value.byteLength > scopeLimit) {
          throw new ResponseTooLargeError(maxResponseSize);
        }

        globalInFlight += value.byteLength;
        scopeInFlight.set(scope, currentScope + value.byteLength);
        heldBytes += value.byteLength;
        byteLength += value.byteLength;
        chunks.push(value);
      }
    } finally {
      if (heldBytes > 0 || committedBytes > 0) {
        release(scope, heldBytes, committedBytes);
      }
      if (!completed) {
        await reader.cancel().catch(() => {});
      }
      reader.releaseLock();
    }

    const body = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  };

  return {
    async readResponse(response, maxResponseSize, readOptions) {
      const declaredLength = parseContentLength(response.headers.get("content-length"));

      if (declaredLength !== undefined && declaredLength > maxResponseSize) {
        await cancelResponseBody(response);
        throw new ResponseTooLargeError(maxResponseSize);
      }

      const body = await readBoundedBody(response, maxResponseSize, readOptions);
      const responseBody = body.byteLength === 0 ? null : Uint8Array.from(body).buffer;

      return new Response(responseBody, {
        headers: response.headers,
        status: response.status,
        statusText: response.statusText,
      });
    },
    snapshot() {
      return {
        globalBytes: globalInFlight,
        scopeBytes: new Map(scopeInFlight),
      };
    },
  };
}

const DEFAULT_RESPONSE_BYTE_BUDGET = /*#__PURE__*/ createResponseByteBudget();

export async function readBoundedResponse(
  response: Response,
  maxResponseSize: number,
  options?: ReadBoundedResponseOptions,
): Promise<Response> {
  return await DEFAULT_RESPONSE_BYTE_BUDGET.readResponse(response, maxResponseSize, options);
}

export async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {}
}

export class ResponseTooLargeError extends Error {
  constructor(maxResponseSize: number) {
    super(`Response too large (exceeds ${maxResponseSize} bytes).`);
    this.name = "ResponseTooLargeError";
  }
}

export class ResponseReadTimeoutError extends Error {
  constructor(idleTimeoutMs: number) {
    super(`Response body read stalled for more than ${idleTimeoutMs}ms.`);
    this.name = "ResponseReadTimeoutError";
  }
}
