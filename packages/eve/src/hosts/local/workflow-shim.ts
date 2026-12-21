import { randomUUID } from "node:crypto";

import {
  contextScopeValue,
  contextStorage,
  withContextScopeValue,
  withoutActiveContextScope,
} from "#context/container.js";
import { SandboxKey, SessionKey, ToolChannelKey } from "#context/keys.js";
import type {
  DurableToolAskOutcome,
  ResumableToolContext,
  ResumableToolSpec,
  ToolQuestion,
  ToolTransition,
} from "#execution/core/tool-registration.js";
import { runInWorkflowStep, runOutsideWorkflowStep } from "#context/workflow-step.js";
import { deliverToHostedHook, registerHost } from "#execution/hosts.js";
import { renderTaskReceipt, renderTaskSentReceipt } from "#execution/tasks/render.js";
import { signalExternalHook } from "#hosts/fenced/durable-tools.js";
import { isObject } from "#shared/guards.js";
import {
  setInProcessWorkflowShim,
  type InProcessWorkflowShim,
} from "#hosts/in-process-workflow-shim.js";
import { workflowToolStep } from "#hosts/workflow/tools/step.js";
import { withWorkflowStepAuthorization } from "#hosts/workflow/tools/step-execution.js";
import { isAsyncIterable } from "#shared/async-iterable.js";
import { eveGlobal } from "#shared/eve-global.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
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
      getConflict: async () => null,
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

interface LiveWorkflowAsk {
  readonly q: ToolQuestion;
  readonly resolve: (answer: ReturnType<typeof toToolAnswer>) => void;
}

interface ServeRequestItem {
  readonly abortSignal: AbortSignal;
  readonly callId: string;
  readonly input: unknown;
}

interface LiveWorkflowChildWait {
  readonly name: string;
  readonly resolve: (
    ev: import("#execution/core/sessions-port.js").ChildSessionEvent | undefined,
  ) => void;
}

interface LiveWorkflowRun {
  readonly abort: AbortController;
  readonly entryPoint: "execute" | "task" | "serve";
  readonly hookToken: string;
  readonly liveId: string;
  readonly sessionId?: string;
  readonly toolName: string;
  readonly serveQueue?: Q<ServeRequestItem>;
  readonly serveReplies?: Map<
    string,
    { readonly hookToken: string; value?: JsonValue; replied: boolean }
  >;
  activeServeCallId?: string;
  error?: string;
  notify?: () => void;
  readonly pendingAsks: LiveWorkflowAsk[];
  readonly pendingChildren: Map<string, LiveWorkflowChildWait>;
  progressFn?: (update: JsonValue) => Promise<void>;
  result?: JsonValue;
  sessions?: ResumableToolContext["sessions"];
  status: "running" | "settled" | "failed";
}

const liveWorkflowRuns = new Map<string, LiveWorkflowRun>();

function wakeLiveWaiter(live: LiveWorkflowRun): void {
  const fn = live.notify;
  if (fn !== undefined) {
    live.notify = undefined;
    fn();
  }
}

function notifyLiveRun(live: LiveWorkflowRun, hookToken = live.hookToken): void {
  if (live.notify !== undefined) {
    wakeLiveWaiter(live);
  } else {
    signalExternalHook(hookToken, live.sessionId);
  }
}

async function waitLiveTurnPoint(live: LiveWorkflowRun): Promise<void> {
  if (live.status !== "running" || live.pendingAsks.length > 0 || live.pendingChildren.size > 0) {
    await Promise.resolve();
    return;
  }
  await new Promise<void>((resolve) => {
    live.notify = resolve;
  });
}

export function createLocalWorkflowToolSpec(
  fn: (...args: readonly unknown[]) => unknown,
  entryPoint: "execute" | "task" | "serve",
  toolName: string,
  resolveAgent?: (name: string, options?: { readonly model?: unknown }) => unknown,
  agents?: Readonly<Record<string, { readonly description: string }>>,
): ResumableToolSpec<unknown, JsonValue, JsonValue> {
  const ensureHost = () => {
    if (!routed && (routed = true)) {
      registerHost({
        cancelRun: () => undefined,
        deliver: async (t, p) =>
          hooksMap.has(t) ? (push(hooksMap.get(t)!, p), "delivered") : undefined,
        runEnded: () => undefined,
      });
    }
  };

  const stepOnly = () => {
    throw new Error('Only available inside a "use step" helper.');
  };

  const startLive = (liveId: string, initialInput: unknown, rCtx: ResumableToolContext) => {
    ensureHost();
    const activeStore = contextStorage.getStore();
    const capturedSandboxAccess = activeStore?.get(SandboxKey);
    const capturedSession = activeStore?.get(SessionKey);
    const capturedToolChannel = activeStore?.get(ToolChannelKey);
    const abort = new AbortController();
    const hookToken = `eve:wf-live:${liveId}`;
    const serveQueue: Q<ServeRequestItem> | undefined =
      entryPoint === "serve" ? { q: [], w: [] } : undefined;
    const serveReplies =
      entryPoint === "serve"
        ? new Map<string, { readonly hookToken: string; value?: JsonValue; replied: boolean }>()
        : undefined;
    const live: LiveWorkflowRun = {
      abort,
      entryPoint,
      hookToken,
      liveId,
      pendingAsks: [],
      pendingChildren: new Map(),
      progressFn: rCtx.progress,
      serveQueue,
      serveReplies,
      sessionId: rCtx.sessionId,
      sessions: rCtx.sessions,
      status: "running",
      toolName,
    };
    liveWorkflowRuns.set(liveId, live);

    const wfCtx = {
      abortSignal: abort.signal,
      agents: agents ?? {},
      agent: (agentName: string, options?: { readonly model?: unknown }) => ({
        async send(msg: unknown) {
          return await runOutsideWorkflowStep(async () => {
            const c = `wf_${createUlid()}`;
            const sessions = live.sessions;
            const resolved = resolveAgent?.(agentName, options) ?? agentName;
            await sessions?.open(c, {
              agent: resolved as never,
              onSettle: "manual",
              relayApprovals: "human",
              target: agentName,
            });
            await sessions?.send(c, typeof msg === "string" ? msg : JSON.stringify(msg));
            let ev = (await sessions?.ready([c]))?.[0];
            if (ev === undefined && sessions !== undefined) {
              ev = await new Promise((resolve) => {
                live.pendingChildren.set(c, { name: c, resolve });
                notifyLiveRun(live);
              });
            }
            await live.sessions?.close(c).catch(() => {});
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
          });
        },
      }),
      ask: (q: ToolQuestion) =>
        new Promise<ReturnType<typeof toToolAnswer>>((resolve) => {
          live.pendingAsks.push({ q, resolve });
          queueMicrotask(() => wakeLiveWaiter(live));
        }),
      callId: rCtx.callId,
      ...(capturedToolChannel?.channel !== undefined && { channel: capturedToolChannel.channel }),
      session: capturedSession ?? { auth: { current: null, initiator: null }, id: rCtx.sessionId },
      getSandbox: async () => {
        const sb = await capturedSandboxAccess?.get();
        if (!sb) throw new Error("No sandbox is configured for this session.");
        return sb;
      },
      getToken: stepOnly,
      requireAuth: stepOnly,
      to: capturedToolChannel?.to ?? stepOnly,
      toolName,
    };

    const runWork = async () => {
      try {
        const res = await runInWorkflowStep(() =>
          withRun(
            { at: new Date(), id: `wrun_in_process_${createUlid()}`, next: 0, sig: abort.signal },
            async () => {
              if (entryPoint === "serve") {
                const next = async () => {
                  const req = await pull(serveQueue!);
                  live.activeServeCallId = req.callId;
                  return req;
                };
                const reply = (v: JsonValue) => {
                  const cid = live.activeServeCallId;
                  if (cid === undefined) return;
                  const slot = serveReplies?.get(cid);
                  if (slot !== undefined && !slot.replied) {
                    slot.replied = true;
                    slot.value = (v ?? null) as JsonValue;
                    signalExternalHook(slot.hookToken, live.sessionId);
                  }
                };
                return await fn(next, { ...wfCtx, reply });
              }
              const out = await fn(initialInput, wfCtx);
              if (!isAsyncIterable(out)) return (out ?? null) as JsonValue;
              const iter = (out as AsyncIterable<unknown>)[Symbol.asyncIterator]();
              while (true) {
                const step = await iter.next();
                if (step.done) return (step.value ?? null) as JsonValue;
                if (step.value !== undefined) {
                  await live.progressFn?.(step.value as JsonValue).catch(() => undefined);
                }
              }
            },
          ),
        );
        live.status = "settled";
        live.result = (res ?? null) as JsonValue;
        live.pendingAsks.length = 0;
        if (serveReplies !== undefined) {
          for (const slot of serveReplies.values()) {
            if (!slot.replied) {
              slot.replied = true;
              slot.value = live.result;
              signalExternalHook(slot.hookToken, live.sessionId);
            }
          }
        }
        notifyLiveRun(live);
      } catch (e) {
        live.status = "failed";
        live.error = e instanceof Error ? e.message : String(e);
        live.pendingAsks.length = 0;
        if (serveReplies !== undefined) {
          for (const slot of serveReplies.values()) {
            if (!slot.replied) {
              slot.replied = true;
              slot.value = live.error;
              signalExternalHook(slot.hookToken, live.sessionId);
            }
          }
        }
        notifyLiveRun(live);
      }
    };
    void runWork();
    return live;
  };

  const inspectLive = (
    live: LiveWorkflowRun,
    state: JsonObject,
    callId: string,
  ): ToolTransition<JsonValue, JsonValue> => {
    if (entryPoint === "serve") {
      const slot = live.serveReplies?.get(callId);
      if (slot?.replied) {
        live.serveReplies?.delete(callId);
        if (live.status === "failed") {
          liveWorkflowRuns.delete(live.liveId);
          return { done: live.error ?? "Failed.", isError: true };
        }
        return { done: slot.value ?? null };
      }
      if (live.pendingAsks.length > 0) {
        const wakeHook = slot?.hookToken ?? live.hookToken;
        return {
          state,
          wait:
            live.pendingAsks.length === 1
              ? { ask: live.pendingAsks[0]!.q, wakeHook }
              : { asks: live.pendingAsks.map((a) => a.q), wakeHook },
        };
      }
      if (live.status === "failed") {
        liveWorkflowRuns.delete(live.liveId);
        return { done: live.error ?? "Failed.", isError: true };
      }
      if (live.status === "settled") {
        liveWorkflowRuns.delete(live.liveId);
        return { done: live.result ?? null };
      }
      return { state, wait: { hook: slot?.hookToken ?? live.hookToken } };
    }
    if (live.status === "settled") {
      liveWorkflowRuns.delete(live.liveId);
      return { done: live.result ?? null };
    }
    if (live.status === "failed") {
      liveWorkflowRuns.delete(live.liveId);
      return { done: live.error ?? "Failed.", isError: true };
    }
    if (live.pendingAsks.length > 0) {
      return {
        state,
        wait:
          live.pendingAsks.length === 1
            ? { ask: live.pendingAsks[0]!.q, wakeHook: live.hookToken }
            : { asks: live.pendingAsks.map((a) => a.q), wakeHook: live.hookToken },
      };
    }
    if (live.pendingChildren.size > 0) {
      return { state, wait: { child: [...live.pendingChildren.keys()] } };
    }
    return { state, wait: { hook: live.hookToken } };
  };

  return {
    onCancel: (state) => {
      const rec = isObject(state) ? state : undefined;
      const liveId = typeof rec?.liveId === "string" ? rec.liveId : undefined;
      const live = liveId !== undefined ? liveWorkflowRuns.get(liveId) : undefined;
      if (live !== undefined) {
        live.abort.abort();
        liveWorkflowRuns.delete(liveId!);
      }
      return { interrupted: true };
    },
    resume: async (state, ev, rCtx) => {
      const rec = isObject(state) ? (state as JsonObject) : {};
      const liveId = typeof rec.liveId === "string" ? rec.liveId : rCtx.callId;
      const live = liveWorkflowRuns.get(liveId);
      if (live === undefined) {
        return { done: "Workflow task state was lost before completion.", isError: true };
      }
      live.progressFn = rCtx.progress;
      live.sessions = rCtx.sessions;
      if (ev.kind === "answer" && live.pendingAsks.length > 0) {
        const asks = live.pendingAsks.splice(0, live.pendingAsks.length);
        const answers = ev.answers ?? [ev.answer];
        for (let i = 0; i < asks.length; i += 1) {
          asks[i]!.resolve(toToolAnswer(answers[i] ?? answers[0]!));
        }
        if (entryPoint === "execute") {
          await waitLiveTurnPoint(live);
        }
      } else if (ev.kind === "child" && ev.childEvents.length > 0) {
        for (const childEv of ev.childEvents) {
          const waiter = live.pendingChildren.get(childEv.name);
          if (waiter !== undefined) {
            live.pendingChildren.delete(childEv.name);
            waiter.resolve(childEv);
          }
        }
        if (entryPoint === "execute") {
          await waitLiveTurnPoint(live);
        }
      }
      return inspectLive(live, rec, rCtx.callId);
    },
    start: async (input, rCtx) => {
      if (entryPoint === "execute") {
        const live = startLive(rCtx.callId, input, rCtx);
        await waitLiveTurnPoint(live);
        return inspectLive(live, { liveId: rCtx.callId }, rCtx.callId);
      }
      if (entryPoint === "serve") {
        const requestedTaskId =
          isObject(input) && typeof input.taskId === "string" ? input.taskId : undefined;
        const candidate =
          requestedTaskId !== undefined ? liveWorkflowRuns.get(requestedTaskId) : undefined;
        if (
          candidate !== undefined &&
          (candidate.sessionId !== rCtx.sessionId ||
            candidate.toolName !== toolName ||
            candidate.entryPoint !== "serve")
        ) {
          throw new Error(`Unknown workflow task "${requestedTaskId}" for tool "${toolName}".`);
        }
        const existing = candidate;
        const taskId = existing !== undefined ? existing.liveId : rCtx.callId;
        const live = existing ?? startLive(taskId, input, rCtx);
        live.progressFn = rCtx.progress;
        live.sessions = rCtx.sessions;
        const callHook = `eve:wf-serve:${taskId}:${rCtx.callId}`;
        live.serveReplies!.set(rCtx.callId, { hookToken: callHook, replied: false });
        push(live.serveQueue!, { abortSignal: live.abort.signal, callId: rCtx.callId, input });
        const receipt =
          existing !== undefined
            ? renderTaskSentReceipt(taskId)
            : renderTaskReceipt({ id: taskId, resumable: true, tool: toolName });
        return {
          detach: {
            receipt,
            state: {
              holdsTurn: true,
              keepTaskOpen: true,
              liveId: taskId,
              ...(existing !== undefined && { reuseTask: true }),
              taskId,
              taskKind: "tool",
            },
            wait: { hook: callHook },
          },
        };
      }
      const live = startLive(rCtx.callId, input, rCtx);
      const receipt = renderTaskReceipt({
        id: rCtx.callId,
        resumable: false,
        tool: toolName,
      });
      return {
        detach: {
          receipt,
          state: { holdsTurn: true, liveId: rCtx.callId, taskId: rCtx.callId, taskKind: "tool" },
          wait: { hook: live.hookToken },
        },
      };
    },
  };
}
