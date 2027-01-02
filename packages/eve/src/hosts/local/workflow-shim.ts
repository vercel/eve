import { randomUUID } from "node:crypto";

import { readBoundedBytes } from "#attachments/limited-read.js";
import {
  contextScopeValue,
  snapshotAsyncContext,
  withContextScopeValue,
  withoutActiveContextScope,
} from "#context/container.js";
import { deliverToHostedHook } from "#execution/hosts.js";
import type { RunHost } from "#execution/run-host.js";
import { workflowToolStep } from "#hosts/workflow/tools/step.js";
import { withWorkflowStepAuthorization } from "#hosts/workflow/tools/step-execution.js";
import { eveGlobal } from "#shared/eve-global.js";
import {
  setInProcessWorkflowShim,
  type InProcessWorkflowShim,
} from "#hosts/in-process-workflow-shim.js";
import { createUlid } from "#shared/ulid.js";
import type { ToolContext } from "#tools/definition.js";

interface RequestWithResponse extends Request {
  respondWith(response: Response): Promise<void>;
}

const IN_PROCESS_WORKFLOW_HOST_KEY = Symbol.for("eve.in-process-workflow-host");
const MAX_IN_PROCESS_LOCK_KEY_BYTES = 512;
const MIN_IN_PROCESS_LOCK_LEASE_MS = 60_000;
const MAX_IN_PROCESS_LOCK_LEASE_MS = 24 * 60 * 60_000;
const DEFAULT_IN_PROCESS_LOCK_LEASE_MS = 60 * 60_000;

interface InProcessLockWaiter {
  readonly ownerRunId: string;
  readonly concurrency: number;
  readonly grantAndResolve: () => void;
  readonly reject: (error: Error) => void;
}

interface InProcessHeldLease {
  readonly leaseExpiresAtMs: number;
  readonly createLostError: () => Error;
  expired: boolean;
}

interface InProcessLockKeyState {
  readonly held: Map<
    number,
    {
      readonly ownerRunId: string;
      readonly leaseExpiresAtMs: number;
      readonly expire: () => void;
      readonly reclaim: () => void;
    }
  >;
  readonly waiters: InProcessLockWaiter[];
}

interface InProcessLockRegistry {
  readonly keys: Map<string, InProcessLockKeyState>;
  readonly leasesByRun: Map<string, Set<InProcessHeldLease>>;
  lastToken: number;
}

const inProcessLocks = eveGlobal<InProcessLockRegistry>("eve.in-process-locks", () => ({
  keys: new Map<string, InProcessLockKeyState>(),
  leasesByRun: new Map<string, Set<InProcessHeldLease>>(),
  lastToken: 0,
}));
const webhooks = eveGlobal(
  "eve.in-process-webhooks",
  () =>
    new Map<
      string,
      {
        readonly respondWith: Response | "manual" | undefined;
        readonly resume: (request: RequestWithResponse) => void;
      }
    >(),
);
const hostStartTimes = new WeakMap<RunHost, Date>();
const DURATION_UNITS: Record<string, number> = {
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 7 * 86_400_000,
  y: 365.25 * 86_400_000,
};
const DURATION_STRING_RE =
  /^(\d+(?:\.\d+)?|\.\d+) *(ms|msecs?|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?|y|yrs?|years?)?$/i;

function currentHost(): RunHost | undefined {
  return contextScopeValue<RunHost>(IN_PROCESS_WORKFLOW_HOST_KEY);
}

function requireHost(api: string): RunHost {
  const host = currentHost();
  if (host === undefined) throw new Error(`${api}() requires an active in-process workflow run.`);
  return host;
}

function parseDurationStringMs(input: string): number | undefined {
  if (input.length > 100) return undefined;
  const match = DURATION_STRING_RE.exec(input);
  if (match === null) return undefined;
  const unit = match[2]?.toLowerCase();
  const multiplier =
    unit === undefined || unit.startsWith("ms") || unit.startsWith("mill")
      ? 1
      : DURATION_UNITS[unit[0]!]!;
  return Number(match[1]) * multiplier;
}

function parseDurationMs(input: number | string | Date): number {
  if (input instanceof Date) return Math.max(0, input.getTime() - Date.now());
  if (typeof input === "number") return Math.max(0, input);
  const parsed = parseDurationStringMs(input.trim());
  if (parsed === undefined) throw new Error(`Unsupported sleep duration "${input}".`);
  return Math.max(0, Math.round(parsed));
}

function parseLockLeaseMs(lease: string | number | undefined): number {
  if (lease === undefined) return DEFAULT_IN_PROCESS_LOCK_LEASE_MS;
  const parsed =
    typeof lease === "number"
      ? lease
      : typeof lease === "string"
        ? parseDurationStringMs(lease)
        : undefined;
  if (parsed === undefined || !Number.isFinite(parsed)) {
    throw new RangeError(
      'lock(): invalid lease. Expected a duration like "10m" or "1h", or milliseconds.',
    );
  }
  const rounded = Math.round(parsed);
  if (rounded < MIN_IN_PROCESS_LOCK_LEASE_MS || rounded > MAX_IN_PROCESS_LOCK_LEASE_MS) {
    throw new RangeError(`lock(): lock lease must be from 1 minute to 1 day, got ${rounded} ms.`);
  }
  return rounded;
}

function lostInProcessLockLease(ownerRunId: string): Error | undefined {
  const leases = inProcessLocks.leasesByRun.get(ownerRunId);
  if (leases === undefined || leases.size === 0) return undefined;
  const now = Date.now();
  for (const lease of leases) {
    if (lease.expired || now >= lease.leaseExpiresAtMs) return lease.createLostError();
  }
  return undefined;
}

function assertNoLostLockLease(ownerRunId: string): void {
  const lost = lostInProcessLockLease(ownerRunId);
  if (lost !== undefined) throw lost;
}

function drainInProcessLockWaiters(lockKey: string, keyState: InProcessLockKeyState): void {
  while (keyState.waiters.length > 0) {
    const next = keyState.waiters[0]!;
    const lost = lostInProcessLockLease(next.ownerRunId);
    if (lost !== undefined) {
      keyState.waiters.shift();
      next.reject(lost);
      continue;
    }
    if (keyState.held.size >= next.concurrency) break;
    keyState.waiters.shift();
    next.grantAndResolve();
  }
  if (keyState.held.size === 0 && keyState.waiters.length === 0) {
    inProcessLocks.keys.delete(lockKey);
  }
}

function expireOverdueInProcessLocks(state: InProcessLockKeyState): void {
  const now = Date.now();
  for (const slot of Array.from(state.held.values())) {
    if (now >= slot.leaseExpiresAtMs) slot.expire();
  }
}

function reclaimInProcessLocks(ownerRunId: string): void {
  inProcessLocks.leasesByRun.delete(ownerRunId);
  if (inProcessLocks.keys.size === 0) return;
  for (const [key, state] of Array.from(inProcessLocks.keys)) {
    let removedWaiter = false;
    for (let index = state.waiters.length - 1; index >= 0; index--) {
      if (state.waiters[index]!.ownerRunId === ownerRunId) {
        state.waiters.splice(index, 1);
        removedWaiter = true;
      }
    }
    const toReclaim = [...state.held.values()].filter((slot) => slot.ownerRunId === ownerRunId);
    for (const slot of toReclaim) slot.reclaim();
    if (removedWaiter && toReclaim.length === 0) drainInProcessLockWaiters(key, state);
  }
}

async function acquireInProcessLock(
  ownerRunId: string,
  key: string,
  options: { readonly concurrency?: number; readonly lease?: string | number } | undefined,
  createLostError: (key: string, fencingToken: number, leaseExpiresAt: Date) => Error,
): Promise<unknown> {
  if (typeof key !== "string" || key.length === 0) {
    throw new RangeError("lock(): lock key must be a non-empty string");
  }
  if (!key.isWellFormed()) {
    throw new RangeError(
      "lock(): lock key must be well-formed UTF-16 (it contains a lone surrogate)",
    );
  }
  const keyBytes = new TextEncoder().encode(key).length;
  if (keyBytes > MAX_IN_PROCESS_LOCK_KEY_BYTES) {
    throw new RangeError(
      `lock(): lock key is ${keyBytes} bytes, over the limit of ${MAX_IN_PROCESS_LOCK_KEY_BYTES}`,
    );
  }
  if (key.startsWith("$")) {
    throw new RangeError(
      `lock(): lock key ${JSON.stringify(key.slice(0, 64))} starts with the reserved prefix "$".`,
    );
  }
  const concurrency = options?.concurrency === undefined ? 1 : options.concurrency;
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new RangeError("lock(): lock concurrency must be a whole number of at least 1");
  }
  const leaseMs = parseLockLeaseMs(options?.lease);
  assertNoLostLockLease(ownerRunId);

  const existing = inProcessLocks.keys.get(key);
  if (existing !== undefined) expireOverdueInProcessLocks(existing);

  let state = inProcessLocks.keys.get(key);
  if (state === undefined) {
    state = { held: new Map(), waiters: [] };
    inProcessLocks.keys.set(key, state);
  }

  const grant = () => {
    const fencingToken = ++inProcessLocks.lastToken;
    const leaseExpiresAt = new Date(Date.now() + leaseMs);
    const heldLease: InProcessHeldLease = {
      leaseExpiresAtMs: leaseExpiresAt.getTime(),
      createLostError: () => createLostError(key, fencingToken, leaseExpiresAt),
      expired: false,
    };
    let runLeases = inProcessLocks.leasesByRun.get(ownerRunId);
    if (runLeases === undefined)
      inProcessLocks.leasesByRun.set(ownerRunId, (runLeases = new Set()));
    runLeases.add(heldLease);
    const removeHeldLease = () => {
      runLeases.delete(heldLease);
      if (runLeases.size === 0 && inProcessLocks.leasesByRun.get(ownerRunId) === runLeases) {
        inProcessLocks.leasesByRun.delete(ownerRunId);
      }
    };

    let closed = false;
    let releasePromise:
      | Promise<{ readonly released: boolean; readonly leaseExpired: boolean }>
      | undefined;

    const closeSlot = (markExpired: boolean): boolean => {
      if (closed) return false;
      closed = true;
      clearTimeout(timer);
      if (markExpired) heldLease.expired = true;
      else removeHeldLease();
      state.held.delete(fencingToken);
      drainInProcessLockWaiters(key, state);
      return true;
    };

    const timer = setTimeout(() => void closeSlot(true), leaseMs);
    timer.unref?.();
    state.held.set(fencingToken, {
      ownerRunId,
      leaseExpiresAtMs: heldLease.leaseExpiresAtMs,
      expire: () => void closeSlot(true),
      reclaim: () => void closeSlot(false),
    });

    const release = () => {
      if (releasePromise === undefined) {
        if (!closed && Date.now() >= heldLease.leaseExpiresAtMs) closeSlot(true);
        removeHeldLease();
        const result = closeSlot(false)
          ? { released: true, leaseExpired: false }
          : { released: false, leaseExpired: heldLease.expired };
        releasePromise = Promise.resolve(result);
      }
      return releasePromise;
    };

    const slot = {
      key,
      concurrency,
      fencingToken,
      leaseExpiresAt,
      release,
      async [Symbol.asyncDispose]() {
        await release();
      },
    };
    const fallbackAsyncDispose = Symbol.for("Symbol.asyncDispose");
    if (!(fallbackAsyncDispose in slot)) {
      Object.defineProperty(slot, fallbackAsyncDispose, {
        value: slot[Symbol.asyncDispose],
        configurable: true,
      });
    }
    return slot;
  };

  if (state.waiters.length === 0 && state.held.size < concurrency) {
    return grant();
  }
  return await new Promise((resolve, reject) => {
    state.waiters.push({
      ownerRunId,
      concurrency,
      grantAndResolve: () => resolve(grant()),
      reject,
    });
  });
}

function makeThenableHook<T>(
  token: string,
  next: () => Promise<T>,
  iterator: () => AsyncIterator<T>,
  dispose: () => unknown,
  extra?: { readonly url: string },
  beforeAwait?: () => void,
) {
  return {
    token,
    ...extra,
    dispose,
    getConflict: async (): Promise<{ readonly runId: string } | null> => null,
    then<TResult1 = T, TResult2 = never>(
      onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      try {
        beforeAwait?.();
      } catch (error) {
        return Promise.reject(error).then(onfulfilled, onrejected);
      }
      return next()
        .finally(() => {
          dispose();
        })
        .then(onfulfilled, onrejected);
    },
    [Symbol.asyncIterator]: iterator,
    [Symbol.dispose](): void {
      dispose();
    },
  };
}

const runBodyStep = workflowToolStep(
  async () => undefined,
  withWorkflowStepAuthorization(
    async (
      stepCtx: ToolContext,
      target: { readonly ctx: ToolContext },
      host: RunHost,
      fn: () => Promise<unknown>,
    ) => {
      Object.assign(target.ctx, {
        getSandbox: stepCtx.getSandbox,
        getToken: stepCtx.getToken,
        requireAuth: stepCtx.requireAuth,
        to: stepCtx.to,
      });
      return await runWithInProcessWorkflowHost(host, fn);
    },
  ),
);

const FORCED_SANDBOX_RELEASE_TIMEOUT_MS = 1_000;

function waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    void promise.then(finish, finish);
  });
}

interface SandboxLease {
  readonly callId: string;
  pendingOpens: number;
  readonly ready: Promise<<R>(fn: () => R) => R>;
  readonly released: boolean;
  readonly target: { readonly ctx: ToolContext };
  release(options?: { readonly force?: boolean }): Promise<void> | undefined;
}

function openSandboxLease(ctx: ToolContext, host: RunHost): SandboxLease {
  const target = { ctx: {} as ToolContext };
  let isReleased = false;
  let letGo!: () => void;
  const released = new Promise<void>((resolve) => (letGo = resolve));
  let markReady!: (runIn: <R>(fn: () => R) => R) => void;
  const ready = new Promise<<R>(fn: () => R) => R>((resolve) => (markReady = resolve));
  const step = runBodyStep(ctx, target, host, async () => {
    markReady(snapshotAsyncContext());
    await released;
  });
  const settled = step.then(
    () => undefined,
    () => undefined,
  );
  const lease: SandboxLease = {
    callId: ctx.callId,
    pendingOpens: 0,
    ready: Promise.race([ready, step.then(() => ready)]),
    get released() {
      return isReleased;
    },
    target,
    release(options) {
      isReleased = true;
      letGo();
      if (lease.pendingOpens > 0) return undefined;
      if (options?.force === true) {
        return waitWithTimeout(settled, FORCED_SANDBOX_RELEASE_TIMEOUT_MS);
      }
      return settled;
    },
  };
  return lease;
}

function attachStepCapabilities(ctx: ToolContext): {
  readonly release: (options?: { readonly force?: boolean }) => Promise<void> | undefined;
} {
  const host = requireHost("attachStepCapabilities");
  let lease: SandboxLease | undefined;
  let closed = false;
  const release = (options?: { readonly force?: boolean }): Promise<void> | undefined => {
    if (options?.force === true) closed = true;
    const current = lease;
    lease = undefined;
    return current?.release(options);
  };
  const assertOpen = (): void => {
    if (!closed) return;
    ctx.abortSignal.throwIfAborted();
    throw new Error(`ctx.getSandbox() was called after tool "${ctx.toolName}" closed.`);
  };
  const runStep = async <T>(use: (stepCtx: ToolContext) => Promise<T>): Promise<T> => {
    assertNoLostLockLease(host.runId());
    const target = { ctx: {} as ToolContext };
    return (await runBodyStep(ctx, target, host, () => use(target.ctx))) as T;
  };
  Object.assign(ctx, {
    getSandbox: (async (...args: Parameters<ToolContext["getSandbox"]>) => {
      assertOpen();
      if (lease !== undefined && lease.callId !== ctx.callId) await release();
      assertOpen();
      if (lease === undefined) {
        assertNoLostLockLease(host.runId());
        lease = openSandboxLease(ctx, host);
      }
      const current = lease;
      current.pendingOpens += 1;
      try {
        const runIn = await current.ready;
        if (current.released) {
          ctx.abortSignal.throwIfAborted();
          throw new Error(
            `ctx.getSandbox() was called after the sandbox lease for tool "${ctx.toolName}" was released.`,
          );
        }
        return await runIn(() => current.target.ctx.getSandbox(...args));
      } finally {
        current.pendingOpens -= 1;
      }
    }) as ToolContext["getSandbox"],
    getToken: (async (...args: Parameters<ToolContext["getToken"]>) =>
      await runStep((stepCtx) => stepCtx.getToken(...args))) as ToolContext["getToken"],
    to: ((...args: Parameters<ToolContext["to"]>) => ({
      send: async (...sendArgs: Parameters<ReturnType<ToolContext["to"]>["send"]>) =>
        await runStep((stepCtx) => stepCtx.to(...args).send(...sendArgs)),
    })) as ToolContext["to"],
  });
  return { release };
}

const workflowShim: InProcessWorkflowShim = {
  attachStepCapabilities: attachStepCapabilities as InProcessWorkflowShim["attachStepCapabilities"],
  createHook<T = unknown>(options?: { readonly token?: string }) {
    const host = requireHost("createHook");
    const ownerRunId = host.runId();
    assertNoLostLockLease(ownerRunId);
    const hook = host.createHook<T>(options?.token);
    const iter = hook[Symbol.asyncIterator]();
    const guardedIter: AsyncIterator<T> = {
      next: () => {
        const lost = lostInProcessLockLease(ownerRunId);
        return lost === undefined ? iter.next() : Promise.reject(lost);
      },
      ...(iter.return !== undefined && { return: iter.return.bind(iter) }),
      ...(iter.throw !== undefined && { throw: iter.throw.bind(iter) }),
    };
    return makeThenableHook(
      hook.token,
      async () => (await guardedIter.next()).value,
      () => guardedIter,
      () => hook.dispose(),
      undefined,
      () => assertNoLostLockLease(ownerRunId),
    );
  },
  createWebhook(options) {
    const ownerRunId = currentHost()?.runId();
    if (ownerRunId !== undefined) assertNoLostLockLease(ownerRunId);
    const token = options?.token ?? `whk_${randomUUID()}`;
    const baseUrl = (process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000").replace(
      /\/+$/,
      "",
    );
    const queue: RequestWithResponse[] = [];
    const waiting: ((req: RequestWithResponse) => void)[] = [];
    const dispose = () => void webhooks.delete(token);
    webhooks.set(token, {
      respondWith: options?.respondWith,
      resume: (req) => {
        const waiter = waiting.shift();
        if (waiter !== undefined) waiter(req);
        else queue.push(req);
      },
    });
    const next = () => {
      const lost = ownerRunId === undefined ? undefined : lostInProcessLockLease(ownerRunId);
      if (lost !== undefined) return Promise.reject(lost);
      return queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<RequestWithResponse>((r) => waiting.push(r));
    };
    return makeThenableHook(
      token,
      next,
      async function* () {
        try {
          while (true) yield await next();
        } finally {
          dispose();
        }
      },
      dispose,
      { url: `${baseUrl}/.well-known/workflow/v1/webhook/${encodeURIComponent(token)}` },
      ownerRunId === undefined ? undefined : () => assertNoLostLockLease(ownerRunId),
    );
  },
  getWorkflowMetadata() {
    const host = requireHost("getWorkflowMetadata");
    let startedAt = hostStartTimes.get(host);
    if (startedAt === undefined) hostStartTimes.set(host, (startedAt = new Date()));
    return {
      url: process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000",
      workflowName: "in-process",
      workflowRunId: host.runId(),
      workflowStartedAt: startedAt,
    };
  },
  hasHost: () => currentHost() !== undefined,
  lock: async (key, options, createLostError) =>
    await acquireInProcessLock(requireHost("lock").runId(), key, options, createLostError),
  resumeHook: (token, payload) => deliverToHostedHook(token, payload),
  resumeWebhook: dispatchInProcessWebhook,
  runBody: async <T>(ctx: ToolContext, fn: () => Promise<T>): Promise<T> => {
    const host = requireHost("runBody");
    assertNoLostLockLease(host.runId());
    return (await runBodyStep(ctx, { ctx }, host, fn)) as T;
  },
  sleep: async (duration) => {
    const host = requireHost("sleep");
    assertNoLostLockLease(host.runId());
    await host.sleep(parseDurationMs(duration));
  },
  async start(workflow, args) {
    const host = currentHost();
    if (host !== undefined) assertNoLostLockLease(host.runId());
    const runId = `wrun_in_process_${createUlid()}`;
    let status: "pending" | "running" | "completed" | "failed" | "cancelled" = "running";
    let rejectCancel!: (error: Error) => void;
    const cancelled = new Promise<never>((_r, reject) => (rejectCancel = reject));
    void cancelled.catch(() => {});
    const childHost: RunHost | undefined =
      host === undefined
        ? undefined
        : Object.create(host, {
            runId: { configurable: true, enumerable: true, value: () => runId },
          });
    const runWorkflow = async () => {
      if (status === "cancelled") throw new Error(`Workflow run "${runId}" was cancelled.`);
      return await workflow(...(args ?? []));
    };
    const execution = Promise.resolve()
      .then(() =>
        withoutActiveContextScope(() =>
          childHost === undefined
            ? runWorkflow()
            : runWithInProcessWorkflowHost(childHost, runWorkflow),
        ),
      )
      .then(
        (value) => (status !== "cancelled" && (status = "completed"), value),
        (error) => {
          if (status !== "cancelled") status = "failed";
          throw error;
        },
      );
    void execution.catch(() => {});
    const returnValue = Promise.race([execution, cancelled]);
    void returnValue.catch(() => {});
    return {
      runId,
      get status() {
        return Promise.resolve(status);
      },
      returnValue,
      async cancel() {
        if (status === "completed" || status === "failed" || status === "cancelled") return;
        status = "cancelled";
        reclaimInProcessLocks(runId);
        rejectCancel(new Error(`Workflow run "${runId}" was cancelled.`));
      },
    };
  },
};

export async function runWithInProcessWorkflowHost<T>(
  host: RunHost,
  fn: () => Promise<T>,
): Promise<T> {
  setInProcessWorkflowShim(workflowShim);
  const isTopLevel = currentHost() !== host;
  try {
    return await withContextScopeValue(IN_PROCESS_WORKFLOW_HOST_KEY, host, fn);
  } finally {
    if (isTopLevel) reclaimInProcessLocks(host.runId());
  }
}

const MAX_IN_PROCESS_WEBHOOK_BODY_BYTES = 10 * 1024 * 1024;

class WebhookBodyLimitError extends Error {}

async function snapshotWebhookRequest(request: Request): Promise<Request> {
  const headers = new Headers(request.headers);
  if (request.method === "GET" || request.method === "HEAD" || request.body === null) {
    return new Request(request.url, { headers, method: request.method });
  }
  const bytes = await readBoundedBytes(
    request,
    MAX_IN_PROCESS_WEBHOOK_BODY_BYTES,
    () => new WebhookBodyLimitError("Webhook body exceeds limit."),
  );
  return new Request(request.url, {
    body: new Uint8Array(bytes),
    headers,
    method: request.method,
  });
}

export async function dispatchInProcessWebhook(
  token: string,
  request: Request,
): Promise<Response | undefined> {
  const entry = webhooks.get(token);
  if (entry === undefined) return undefined;
  let detachedRequest: Request;
  try {
    detachedRequest = await snapshotWebhookRequest(request);
  } catch (error) {
    if (error instanceof WebhookBodyLimitError) {
      return Response.json({ error: error.message, ok: false }, { status: 413 });
    }
    throw error;
  }
  if (webhooks.get(token) !== entry) return undefined;
  if (entry.respondWith === "manual") {
    return await new Promise<Response>((resolve) => {
      entry.resume(
        Object.assign(detachedRequest, {
          respondWith: async (response: Response) => resolve(response),
        }),
      );
    });
  }
  entry.resume(Object.assign(detachedRequest, { respondWith: async () => {} }));
  return entry.respondWith instanceof Response
    ? entry.respondWith.clone()
    : new Response(null, { status: 202 });
}
