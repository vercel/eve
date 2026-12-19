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
  readonly leaseMs: number;
  readonly resolve: (slot: unknown) => void;
}

interface InProcessLockKeyState {
  readonly held: Set<number>;
  readonly waiters: InProcessLockWaiter[];
}

interface InProcessLockRegistry {
  readonly keys: Map<string, InProcessLockKeyState>;
  lastToken: number;
}

const inProcessLocks = eveGlobal<InProcessLockRegistry>("eve.in-process-locks", () => ({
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

function parseLockLeaseMs(lease: string | number | undefined): number {
  if (lease === undefined) return DEFAULT_IN_PROCESS_LOCK_LEASE_MS;
  let parsed: number;
  if (typeof lease === "number") {
    parsed = lease;
  } else if (typeof lease === "string") {
    const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i.exec(lease.trim());
    if (match === null) {
      throw new RangeError(
        `lock(): invalid lease ${JSON.stringify(lease)}. Expected a duration like "10m" or "1h", or milliseconds.`,
      );
    }
    parsed = Number(match[1]) * DURATION_UNITS[(match[2] ?? "ms").toLowerCase()]!;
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

function acquireInProcessLock(
  key: string,
  options?: { readonly concurrency?: number; readonly lease?: string | number },
): Promise<unknown> {
  if (typeof key !== "string" || key.length === 0) {
    throw new RangeError("lock(): lock key must be a non-empty string");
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

  const grant = (keyState: InProcessLockKeyState, grantedConcurrency: number, ttlMs: number) => {
    const fencingToken = ++inProcessLocks.lastToken;
    const leaseExpiresAt = new Date(Date.now() + ttlMs);
    keyState.held.add(fencingToken);
    let closed = false;
    let expired = false;

    const cleanup = () => {
      keyState.held.delete(fencingToken);
      drainInProcessLockWaiters(key, keyState);
    };

    const timer = setTimeout(() => {
      if (closed) return;
      closed = true;
      expired = true;
      cleanup();
    }, ttlMs);
    timer.unref?.();

    const release = async () => {
      if (closed) return { released: false, leaseExpired: expired };
      closed = true;
      clearTimeout(timer);
      cleanup();
      return { released: true, leaseExpired: false };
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

  const drainInProcessLockWaiters = (lockKey: string, keyState: InProcessLockKeyState) => {
    while (keyState.waiters.length > 0) {
      const next = keyState.waiters[0]!;
      if (keyState.held.size >= next.concurrency) break;
      keyState.waiters.shift();
      next.resolve(grant(keyState, next.concurrency, next.leaseMs));
    }
    if (keyState.held.size === 0 && keyState.waiters.length === 0) {
      inProcessLocks.keys.delete(lockKey);
    }
  };

  if (state.waiters.length === 0 && state.held.size < concurrency) {
    return Promise.resolve(grant(state, concurrency, leaseMs));
  }
  return new Promise((resolve) => {
    state.waiters.push({ concurrency, leaseMs, resolve });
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
  lock: (key, options) => {
    requireHost("lock");
    return acquireInProcessLock(key, options);
  },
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
    const runWorkflow = async () => {
      if (status === "cancelled") throw new Error(`Workflow run "${runId}" was cancelled.`);
      return await workflow(...(args ?? []));
    };
    const execution = Promise.resolve()
      .then(() =>
        withoutActiveContextScope(() =>
          host === undefined ? runWorkflow() : runWithInProcessWorkflowHost(host, runWorkflow),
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
        rejectCancel(new Error(`Workflow run "${runId}" was cancelled.`));
      },
    };
  },
};

export function runWithInProcessWorkflowHost<T>(host: RunHost, fn: () => Promise<T>): Promise<T> {
  setInProcessWorkflowShim(workflowShim);
  return withContextScopeValue(IN_PROCESS_WORKFLOW_HOST_KEY, host, fn);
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
