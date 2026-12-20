import { randomUUID } from "node:crypto";

import {
  contextScopeValue,
  withContextScopeValue,
  withoutActiveContextScope,
} from "#context/container.js";
import type {
  DurableToolAskOutcome,
  ResumableToolContext,
  ResumableToolSpec,
  ToolQuestion,
  ToolTransition,
} from "#execution/core/tool-registration.js";
import { deliverToHostedHook, registerHost } from "#execution/hosts.js";
import { renderTaskReceipt } from "#execution/tasks/render.js";
import {
  setInProcessWorkflowShim,
  type InProcessWorkflowShim,
} from "#hosts/in-process-workflow-shim.js";
import { workflowToolStep } from "#hosts/workflow/tools/step.js";
import { withWorkflowStepAuthorization } from "#hosts/workflow/tools/step-execution.js";
import { isAsyncIterable } from "#shared/async-iterable.js";
import { eveGlobal } from "#shared/eve-global.js";
import type { JsonValue } from "#shared/json.js";
import { createUlid } from "#shared/ulid.js";
import type { ToolContext } from "#tools/definition.js";

type Req = Request & { respondWith(r: Response): Promise<void> };
type Q<T> = { readonly q: T[]; readonly w: ((v: T) => void)[] };
type Hook = { readonly respondWith?: Response | "manual"; readonly resume: (r: Req) => void };
type RunHostLike = {
  readonly runId: () => string;
  readonly createHook?: <T = unknown>(
    token?: string,
  ) => {
    readonly token: string;
    dispose(): void;
    [Symbol.asyncIterator](): AsyncIterator<T>;
  };
  readonly sleep?: (ms: number) => Promise<void>;
};
type Run = {
  next: number;
  readonly id: string;
  readonly sig: AbortSignal;
  readonly at: Date;
  readonly host?: RunHostLike;
};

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

const RUN_KEY = Symbol.for("eve.in-process-workflow-host");
const MAX_LOCK_KEY_BYTES = 512;
const MIN_LOCK_LEASE_MS = 60_000;
const MAX_LOCK_LEASE_MS = 24 * 60 * 60_000;
const DEFAULT_LOCK_LEASE_MS = 60 * 60_000;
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

const inProcessLocks = eveGlobal<InProcessLockRegistry>("eve.in-process-locks", () => ({
  keys: new Map<string, InProcessLockKeyState>(),
  leasesByRun: new Map<string, Set<InProcessHeldLease>>(),
  lastToken: 0,
}));
const webhooks = eveGlobal("eve.in-process-webhooks", () => new Map<string, Hook>());
const hooksMap = eveGlobal("eve.in-process-workflow-hooks", () => new Map<string, Q<unknown>>());
let routed = false;

const activeRun = () => contextScopeValue<Run>(RUN_KEY);
const needRun = (api: string) => {
  const r = activeRun();
  if (!r) throw new Error(`${api}() requires an active in-process workflow run.`);
  return r;
};
const push = <T>(s: Q<T>, v: T) => (s.w.length ? s.w.shift()!(v) : void s.q.push(v));
const pull = <T>(s: Q<T>) =>
  s.q.length ? Promise.resolve(s.q.shift()!) : new Promise<T>((r) => s.w.push(r));
const baseUrl = () =>
  (process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000").replace(/\/+$/, "");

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

function parseMs(d: number | string | Date): number {
  if (d instanceof Date) return Math.max(0, d.getTime() - Date.now());
  if (typeof d === "number") return Math.max(0, d);
  const parsed = parseDurationStringMs(d.trim());
  if (parsed === undefined) throw new Error(`Unsupported sleep duration "${d}".`);
  return Math.max(0, Math.round(parsed));
}

function parseLockLeaseMs(lease: string | number | undefined): number {
  if (lease === undefined) return DEFAULT_LOCK_LEASE_MS;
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
  if (rounded < MIN_LOCK_LEASE_MS || rounded > MAX_LOCK_LEASE_MS) {
    throw new RangeError(`lock(): lock lease must be from 1 minute to 1 day, got ${rounded} ms.`);
  }
  return rounded;
}

function lostLockLease(ownerRunId: string): Error | undefined {
  const leases = inProcessLocks.leasesByRun.get(ownerRunId);
  if (!leases || leases.size === 0) return undefined;
  const now = Date.now();
  for (const lease of leases) {
    if (lease.expired || now >= lease.leaseExpiresAtMs) return lease.createLostError();
  }
  return undefined;
}

function assertNoLostLockLease(ownerRunId: string): void {
  const lost = lostLockLease(ownerRunId);
  if (lost !== undefined) throw lost;
}

function drainLockWaiters(lockKey: string, keyState: InProcessLockKeyState): void {
  while (keyState.waiters.length > 0) {
    const next = keyState.waiters[0]!;
    const lost = lostLockLease(next.ownerRunId);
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

function expireOverdueLocks(state: InProcessLockKeyState): void {
  const now = Date.now();
  for (const slot of Array.from(state.held.values())) {
    if (now >= slot.leaseExpiresAtMs) slot.expire();
  }
}

function reclaimLocks(ownerRunId: string): void {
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
    if (removedWaiter && toReclaim.length === 0) drainLockWaiters(key, state);
  }
}

async function acquireLock(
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
  if (keyBytes > MAX_LOCK_KEY_BYTES) {
    throw new RangeError(
      `lock(): lock key is ${keyBytes} bytes, over the limit of ${MAX_LOCK_KEY_BYTES}`,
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
  if (existing !== undefined) expireOverdueLocks(existing);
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
      drainLockWaiters(key, state);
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

  if (state.waiters.length === 0 && state.held.size < concurrency) return grant();
  return await new Promise((resolve, reject) => {
    state.waiters.push({
      ownerRunId,
      concurrency,
      grantAndResolve: () => resolve(grant()),
      reject,
    });
  });
}

const makeHook = <T>(
  token: string,
  q: Q<T>,
  dispose: () => unknown,
  url?: string,
  beforeAwait?: () => void,
) =>
  Object.defineProperty(
    {
      ...(url && { url }),
      async *[Symbol.asyncIterator]() {
        try {
          while (true) {
            beforeAwait?.();
            yield await pull(q);
          }
        } finally {
          dispose();
        }
      },
      [Symbol.dispose]: () => void dispose(),
      dispose,
      token,
    },
    ["th", "en"].join(""),
    {
      configurable: true,
      value: (f?: ((v: T) => unknown) | null, r?: ((e: unknown) => unknown) | null) => {
        try {
          beforeAwait?.();
        } catch (error) {
          return Promise.reject(error).then(f, r);
        }
        return pull(q).finally(dispose).then(f, r);
      },
    },
  );

const runBodyStep = workflowToolStep(
  async () => undefined,
  withWorkflowStepAuthorization(
    (s: ToolContext, t: { readonly ctx: ToolContext }, run: Run, fn: () => Promise<unknown>) =>
      withRun(run, () => {
        Object.assign(t.ctx, {
          getSandbox: s.getSandbox,
          getToken: s.getToken,
          requireAuth: s.requireAuth,
          to: s.to,
        });
        return fn();
      }),
  ),
);

const shim: InProcessWorkflowShim = {
  createHook<T = unknown>(o?: { readonly token?: string }) {
    const run = needRun("createHook");
    assertNoLostLockLease(run.id);
    if (run.host?.createHook !== undefined) {
      const hook = run.host.createHook<T>(o?.token);
      const iter = hook[Symbol.asyncIterator]();
      const guarded: AsyncIterator<T> = {
        next: () => {
          const lost = lostLockLease(run.id);
          return lost === undefined ? iter.next() : Promise.reject(lost);
        },
        ...(iter.return !== undefined && { return: iter.return.bind(iter) }),
        ...(iter.throw !== undefined && { throw: iter.throw.bind(iter) }),
      };
      return Object.defineProperty(
        {
          [Symbol.asyncIterator]: () => guarded,
          [Symbol.dispose]: () => hook.dispose(),
          dispose: () => hook.dispose(),
          token: hook.token,
        },
        ["th", "en"].join(""),
        {
          configurable: true,
          value: (f?: ((v: T) => unknown) | null, r?: ((e: unknown) => unknown) | null) => {
            try {
              assertNoLostLockLease(run.id);
            } catch (error) {
              return Promise.reject(error).then(f, r);
            }
            return guarded
              .next()
              .then((res) => res.value)
              .finally(() => hook.dispose())
              .then(f, r);
          },
        },
      );
    }
    const token = o?.token ?? `eve:in-process:${run.id}:${String(run.next++)}`;
    const q: Q<unknown> = { q: [], w: [] };
    hooksMap.set(token, q);
    return makeHook<T>(
      token,
      q as Q<T>,
      () => hooksMap.delete(token),
      undefined,
      () => assertNoLostLockLease(run.id),
    );
  },
  createWebhook(o) {
    const ownerRunId = activeRun()?.id;
    if (ownerRunId !== undefined) assertNoLostLockLease(ownerRunId);
    const token = o?.token ?? `whk_${randomUUID()}`;
    const q: Q<Req> = { q: [], w: [] };
    webhooks.set(token, { respondWith: o?.respondWith, resume: (req) => push(q, req) });
    return makeHook(
      token,
      q,
      () => webhooks.delete(token),
      `${baseUrl()}/.well-known/workflow/v1/webhook/${encodeURIComponent(token)}`,
      ownerRunId === undefined ? undefined : () => assertNoLostLockLease(ownerRunId),
    );
  },
  getWorkflowMetadata() {
    const r = needRun("getWorkflowMetadata");
    return {
      url: baseUrl(),
      workflowName: "in-process",
      workflowRunId: r.id,
      workflowStartedAt: r.at,
    };
  },
  hasHost: () => activeRun() !== undefined,
  lock: async (key, options, createLostError) =>
    await acquireLock(needRun("lock").id, key, options, createLostError),
  resumeHook: deliverToHostedHook,
  resumeWebhook: dispatchInProcessWebhook,
  runBody: async <T>(ctx: ToolContext, fn: () => Promise<T>) => {
    const run = needRun("runBody");
    assertNoLostLockLease(run.id);
    return (await runBodyStep(ctx, { ctx }, run, fn)) as T;
  },
  async sleep(d) {
    const run = needRun("sleep");
    assertNoLostLockLease(run.id);
    if (run.host?.sleep !== undefined) return await run.host.sleep(parseMs(d));
    const sig = run.sig;
    return await new Promise<void>((res, rej) => {
      if (sig.aborted) return rej(sig.reason);
      const onA = () => (clearTimeout(t), rej(sig.reason));
      const t = setTimeout(() => (sig.removeEventListener("abort", onA), res()), parseMs(d));
      t.unref?.();
      sig.addEventListener("abort", onA, { once: true });
    });
  },
  async start(workflow, args) {
    const parent = activeRun();
    if (parent !== undefined) assertNoLostLockLease(parent.id);
    const runId = `wrun_in_process_${createUlid()}`;
    let status: "running" | "completed" | "failed" | "cancelled" = "running";
    let rej!: (e: Error) => void;
    const childRun: Run | undefined =
      parent === undefined ? undefined : { at: new Date(), id: runId, next: 0, sig: parent.sig };
    const returnValue = new Promise<unknown>((res, r) => {
      rej = r;
      const go = () => {
        if (status === "cancelled") {
          return Promise.reject(new Error(`Workflow run "${runId}" was cancelled.`));
        }
        return Promise.resolve().then(() => workflow(...(args ?? [])));
      };
      void Promise.resolve()
        .then(() => withoutActiveContextScope(() => (childRun ? withRun(childRun, go) : go())))
        .then(
          (v) => status !== "cancelled" && ((status = "completed"), res(v)),
          (e) => status !== "cancelled" && ((status = "failed"), r(e)),
        );
    });
    void returnValue.catch(() => {});
    return {
      cancel: async () => {
        if (status === "running") {
          status = "cancelled";
          reclaimLocks(runId);
          rej(new Error(`Workflow run "${runId}" was cancelled.`));
        }
      },
      returnValue,
      runId,
      get status() {
        return Promise.resolve(status);
      },
    };
  },
};

export async function runWithInProcessWorkflowHost<T>(
  host: RunHostLike,
  fn: () => Promise<T>,
): Promise<T> {
  return await withRun(
    { at: new Date(), host, id: host.runId(), next: 0, sig: new AbortController().signal },
    fn,
  );
}

async function withRun<T>(run: Run, fn: () => Promise<T>): Promise<T> {
  setInProcessWorkflowShim(shim);
  const isTopLevel = activeRun() !== run;
  try {
    return await withContextScopeValue(RUN_KEY, run, fn);
  } finally {
    if (isTopLevel) reclaimLocks(run.id);
  }
}

export async function dispatchInProcessWebhook(
  token: string,
  request: Request,
): Promise<Response | undefined> {
  const e = webhooks.get(token);
  if (!e) return undefined;
  if (e.respondWith === "manual")
    return new Promise((r) =>
      e.resume(Object.assign(request, { respondWith: async (res: Response) => r(res) })),
    );
  e.resume(Object.assign(request, { respondWith: async () => {} }));
  return e.respondWith instanceof Response
    ? e.respondWith.clone()
    : new Response(null, { status: 202 });
}

const toToolAnswer = (a: DurableToolAskOutcome) =>
  a.unavailable
    ? ({ status: "unavailable" } as const)
    : ({
        ...(a.optionId !== undefined && { optionId: a.optionId }),
        status: "answered" as const,
        ...(a.text !== undefined && { text: a.text }),
      } as const);

export function createLocalWorkflowToolSpec(
  fn: (...args: readonly unknown[]) => unknown,
  entryPoint: "execute" | "task" | "serve",
  toolName: string,
): ResumableToolSpec<unknown, JsonValue, JsonValue> {
  const invoke = async (
    input: unknown,
    rCtx: ResumableToolContext,
    answers: readonly JsonValue[] = [],
  ): Promise<ToolTransition<JsonValue, JsonValue>> => {
    if (!routed && (routed = true)) {
      registerHost({
        cancelRun: () => undefined,
        deliver: async (t, p) =>
          hooksMap.has(t) ? (push(hooksMap.get(t)!, p), "delivered") : undefined,
        runEnded: () => undefined,
      });
    }
    const stepOnly = () => {
      throw new Error('Only available inside a "use step" helper.');
    };
    let cursor = 0;
    const pendingAsks: ToolQuestion[] = [];
    let flushAsks: (() => void) | undefined;
    const asksFlushed = new Promise<void>((r) => {
      flushAsks = r;
    });
    let flushScheduled = false;
    const wfCtx = {
      abortSignal: rCtx.signal,
      agent: (agent: string) => ({
        async send(msg: unknown) {
          const c = `wf_${createUlid()}`;
          await rCtx.sessions?.open(c, { agent, onSettle: "manual", relayApprovals: "human" });
          await rCtx.sessions?.send(c, typeof msg === "string" ? msg : JSON.stringify(msg));
          const ev = (await rCtx.sessions?.ready([c]))?.[0];
          await rCtx.sessions?.close(c).catch(() => {});
          const data = ev?.kind === "failed" ? undefined : ev?.output;
          const status = ev?.kind === "settled" ? "completed" : (ev?.kind ?? "completed");
          const res = {
            data,
            ...(ev?.kind === "failed" && { error: { message: ev.error ?? "Failed." } }),
            reply: typeof data === "string" ? data : undefined,
            sessionEnded: false,
            status,
          };
          return { result: async () => res };
        },
      }),
      ask: (q: ToolQuestion) => {
        if (cursor < answers.length) return Promise.resolve(answers[cursor++]);
        pendingAsks.push(q);
        if (!flushScheduled) {
          flushScheduled = true;
          queueMicrotask(() => flushAsks?.());
        }
        return new Promise<never>(() => {});
      },
      callId: rCtx.callId,
      getSandbox: stepOnly,
      getToken: stepOnly,
      requireAuth: stepOnly,
      to: stepOnly,
      toolName,
    };
    try {
      const work = withRun(
        { at: new Date(), id: `wrun_in_process_${createUlid()}`, next: 0, sig: rCtx.signal },
        async () => {
          let replied: JsonValue | undefined;
          let got = false;
          const req = { abortSignal: rCtx.signal, callId: rCtx.callId, input };
          const next = () =>
            got ? new Promise<never>(() => {}) : ((got = true), Promise.resolve(req));
          const res =
            entryPoint === "serve"
              ? await fn(next, { ...wfCtx, reply: (v: JsonValue) => (replied = v) })
              : await fn(input, wfCtx);
          if (replied !== undefined) return replied;
          if (!isAsyncIterable(res)) return (res ?? null) as JsonValue;
          let last: unknown = null;
          for await (const item of res) last = item;
          return (last ?? null) as JsonValue;
        },
      );
      const outcome = await Promise.race([
        work.then((done) => ({ done, kind: "done" as const })),
        asksFlushed.then(() => ({ kind: "asks" as const })),
      ]);
      if (outcome.kind === "asks") {
        void work.catch(() => {});
        const state = { answers: [...answers], input: (input ?? null) as JsonValue };
        return {
          state,
          wait: pendingAsks.length === 1 ? { ask: pendingAsks[0]! } : { asks: pendingAsks },
        };
      }
      return { done: outcome.done };
    } catch (e) {
      return { done: (e instanceof Error ? e.message : String(e)) as JsonValue, isError: true };
    }
  };
  return {
    onCancel: () => ({ interrupted: true }),
    resume: (state, ev, rCtx) => {
      const prev =
        typeof state === "object" && state !== null && "answers" in state
          ? (state as { readonly answers: readonly JsonValue[]; readonly input: JsonValue })
          : { answers: [], input: state };
      const next =
        ev.kind === "answer"
          ? [...prev.answers, ...(ev.answers ?? [ev.answer]).map(toToolAnswer)]
          : prev.answers;
      return invoke(prev.input, rCtx, next);
    },
    start: (input, rCtx) => {
      if (entryPoint === "execute") return invoke(input, rCtx);
      const receipt = renderTaskReceipt({
        id: rCtx.callId,
        resumable: entryPoint === "serve",
        tool: toolName,
      });
      return {
        detach: {
          receipt,
          state: { answers: [], input: (input ?? null) as JsonValue },
          wait: { wakeAt: rCtx.now() },
        },
      };
    },
  };
}
