import { randomUUID } from "node:crypto";

import {
  contextScopeValue,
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
  readonly concurrency: number;
  readonly grantAndResolve: () => void;
}

interface InProcessLockKeyState {
  readonly held: Set<number>;
  readonly waiters: InProcessLockWaiter[];
}

interface InProcessRunLockCleanups {
  readonly slots: Set<() => void>;
  readonly waiters: Set<() => readonly [string, InProcessLockKeyState]>;
}

interface InProcessLockRegistry {
  readonly byRun: Map<string, InProcessRunLockCleanups>;
  readonly keys: Map<string, InProcessLockKeyState>;
  lastToken: number;
}

const inProcessLocks = eveGlobal<InProcessLockRegistry>("eve.in-process-locks", () => ({
  byRun: new Map<string, InProcessRunLockCleanups>(),
  keys: new Map<string, InProcessLockKeyState>(),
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
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

function currentHost(): RunHost | undefined {
  return contextScopeValue<RunHost>(IN_PROCESS_WORKFLOW_HOST_KEY);
}

function requireHost(api: string): RunHost {
  const host = currentHost();
  if (host === undefined) throw new Error(`${api}() requires an active in-process workflow run.`);
  return host;
}

function parseDurationMs(input: number | string | Date): number {
  if (input instanceof Date) return Math.max(0, input.getTime() - Date.now());
  if (typeof input === "number") return Math.max(0, input);
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i.exec(input.trim());
  if (match === null) throw new Error(`Unsupported sleep duration "${input}".`);
  return Math.max(
    0,
    Math.round(Number(match[1]) * DURATION_UNITS[(match[2] ?? "ms").toLowerCase()]!),
  );
}

const LOCK_LEASE_UNITS: Record<string, number> = {
  ms: 1,
  msec: 1,
  msecs: 1,
  millisecond: 1,
  milliseconds: 1,
  s: 1_000,
  sec: 1_000,
  secs: 1_000,
  second: 1_000,
  seconds: 1_000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
};

function parseLockLeaseMs(lease: string | number | undefined): number {
  if (lease === undefined) return DEFAULT_IN_PROCESS_LOCK_LEASE_MS;
  let parsed: number;
  if (typeof lease === "number") {
    parsed = lease;
  } else if (typeof lease === "string") {
    const match =
      /^(?:\d+(?:\.\d+)?|\.\d+)\s*(ms|msecs?|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)?$/i.exec(
        lease.trim(),
      );
    if (match === null) {
      throw new RangeError(
        'lock(): invalid lease. Expected a duration like "10m" or "1h", or milliseconds.',
      );
    }
    const numeric = Number(/^(?:\d+(?:\.\d+)?|\.\d+)/.exec(lease.trim())![0]);
    const unit = (match[1] ?? "ms").toLowerCase();
    parsed = numeric * LOCK_LEASE_UNITS[unit]!;
  } else {
    throw new RangeError(
      'lock(): invalid lease. Expected a duration like "10m" or "1h", or milliseconds.',
    );
  }
  if (!Number.isFinite(parsed)) {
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

function drainInProcessLockWaiters(lockKey: string, keyState: InProcessLockKeyState): void {
  while (keyState.waiters.length > 0) {
    const next = keyState.waiters[0]!;
    if (keyState.held.size >= next.concurrency) break;
    keyState.waiters.shift();
    next.grantAndResolve();
  }
  if (keyState.held.size === 0 && keyState.waiters.length === 0) {
    inProcessLocks.keys.delete(lockKey);
  }
}

function registerRunLockCleanup<K extends keyof InProcessRunLockCleanups>(
  ownerRunId: string,
  kind: K,
  cleanup: InProcessRunLockCleanups[K] extends Set<infer T> ? T : never,
): () => void {
  let entry = inProcessLocks.byRun.get(ownerRunId);
  if (entry === undefined) {
    entry = { slots: new Set(), waiters: new Set() };
    inProcessLocks.byRun.set(ownerRunId, entry);
  }
  (entry[kind] as Set<unknown>).add(cleanup);
  return () => {
    (entry[kind] as Set<unknown>).delete(cleanup);
    if (
      entry.slots.size === 0 &&
      entry.waiters.size === 0 &&
      inProcessLocks.byRun.get(ownerRunId) === entry
    ) {
      inProcessLocks.byRun.delete(ownerRunId);
    }
  };
}

function reclaimInProcessLocks(ownerRunId: string): void {
  const entry = inProcessLocks.byRun.get(ownerRunId);
  if (entry === undefined) return;
  inProcessLocks.byRun.delete(ownerRunId);
  const touched = new Map<string, InProcessLockKeyState>();
  for (const cleanup of entry.waiters) {
    const [key, state] = cleanup();
    touched.set(key, state);
  }
  for (const [key, state] of touched) drainInProcessLockWaiters(key, state);
  for (const cleanup of entry.slots) cleanup();
}

function acquireInProcessLock(
  ownerRunId: string,
  key: string,
  options?: { readonly concurrency?: number; readonly lease?: string | number },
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

  let state = inProcessLocks.keys.get(key);
  if (state === undefined) {
    state = { held: new Set(), waiters: [] };
    inProcessLocks.keys.set(key, state);
  }

  const grant = (
    keyState: InProcessLockKeyState,
    slotOwnerRunId: string,
    grantedConcurrency: number,
    ttlMs: number,
  ) => {
    const fencingToken = ++inProcessLocks.lastToken;
    const leaseExpiresAt = new Date(Date.now() + ttlMs);
    keyState.held.add(fencingToken);
    let closed = false;
    let expired = false;
    let releasePromise:
      | Promise<{ readonly released: boolean; readonly leaseExpired: boolean }>
      | undefined;

    const closeSlot = () => {
      unregisterRunCleanup();
      keyState.held.delete(fencingToken);
      drainInProcessLockWaiters(key, keyState);
    };

    const timer = setTimeout(() => {
      if (closed) return;
      closed = true;
      expired = true;
      closeSlot();
    }, ttlMs);
    timer.unref?.();

    const unregisterRunCleanup = registerRunLockCleanup(slotOwnerRunId, "slots", () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      closeSlot();
    });

    const release = () => {
      releasePromise ??= Promise.resolve().then(() => {
        if (closed) return { released: false, leaseExpired: expired };
        closed = true;
        clearTimeout(timer);
        closeSlot();
        return { released: true, leaseExpired: false };
      });
      return releasePromise;
    };

    return {
      key,
      concurrency: grantedConcurrency,
      fencingToken,
      leaseExpiresAt,
      release,
      async [Symbol.asyncDispose]() {
        await release();
      },
    };
  };

  if (state.waiters.length === 0 && state.held.size < concurrency) {
    return Promise.resolve(grant(state, ownerRunId, concurrency, leaseMs));
  }
  return new Promise((resolve) => {
    const waiter: InProcessLockWaiter = {
      concurrency,
      grantAndResolve: () => {
        unregisterWaiterCleanup();
        resolve(grant(state, ownerRunId, concurrency, leaseMs));
      },
    };
    const unregisterWaiterCleanup = registerRunLockCleanup(ownerRunId, "waiters", () => {
      const index = state.waiters.indexOf(waiter);
      if (index !== -1) state.waiters.splice(index, 1);
      return [key, state] as const;
    });
    state.waiters.push(waiter);
  });
}

function makeThenableHook<T>(
  token: string,
  next: () => Promise<T>,
  iterator: () => AsyncIterator<T>,
  dispose: () => unknown,
  extra?: { readonly url: string },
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

const workflowShim: InProcessWorkflowShim = {
  createHook<T = unknown>(options?: { readonly token?: string }) {
    const hook = requireHost("createHook").createHook<T>(options?.token);
    const iter = hook[Symbol.asyncIterator]();
    return makeThenableHook(
      hook.token,
      async () => (await iter.next()).value,
      () => iter,
      () => hook.dispose(),
    );
  },
  createWebhook(options) {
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
    const next = () =>
      queue.length > 0
        ? Promise.resolve(queue.shift()!)
        : new Promise<RequestWithResponse>((r) => waiting.push(r));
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
  lock: (key, options) => acquireInProcessLock(requireHost("lock").runId(), key, options),
  resumeHook: (token, payload) => deliverToHostedHook(token, payload),
  resumeWebhook: dispatchInProcessWebhook,
  runBody: async <T>(ctx: ToolContext, fn: () => Promise<T>): Promise<T> =>
    (await runBodyStep(ctx, { ctx }, requireHost("runBody"), fn)) as T,
  sleep: (duration) => requireHost("sleep").sleep(parseDurationMs(duration)),
  async start(workflow, args) {
    const runId = `wrun_in_process_${createUlid()}`;
    let status: "pending" | "running" | "completed" | "failed" | "cancelled" = "running";
    let rejectCancel!: (error: Error) => void;
    const cancelled = new Promise<never>((_r, reject) => (rejectCancel = reject));
    void cancelled.catch(() => {});
    const host = currentHost();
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

export function runWithInProcessWorkflowHost<T>(host: RunHost, fn: () => Promise<T>): Promise<T> {
  setInProcessWorkflowShim(workflowShim);
  const isTopLevel = currentHost() !== host;
  const result = withContextScopeValue(IN_PROCESS_WORKFLOW_HOST_KEY, host, fn);
  return isTopLevel
    ? result.finally(() => {
        reclaimInProcessLocks(host.runId());
      })
    : result;
}

export async function dispatchInProcessWebhook(
  token: string,
  request: Request,
): Promise<Response | undefined> {
  const entry = webhooks.get(token);
  if (entry === undefined) return undefined;
  if (entry.respondWith === "manual") {
    return await new Promise<Response>((resolve) => {
      entry.resume(
        Object.assign(request, {
          respondWith: async (response: Response) => resolve(response),
        }),
      );
    });
  }
  entry.resume(Object.assign(request, { respondWith: async () => {} }));
  return entry.respondWith instanceof Response
    ? entry.respondWith.clone()
    : new Response(null, { status: 202 });
}
