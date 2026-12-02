import { type AlsContext, ContextContainer, contextStorage } from "#context/container.js";
import { ContextKey } from "#context/key.js";
import { deliverToHostedHook } from "#execution/hosts.js";
import type { RunHost } from "#execution/run-host.js";
import { workflowToolStep } from "#execution/tools/workflow/step.js";
import { withWorkflowStepAuthorization } from "#execution/tools/workflow/step-execution.js";
import { eveGlobal } from "#shared/eve-global.js";
import { NonRetryableError } from "#shared/run-errors.js";
import { createUlid } from "#shared/ulid.js";
import type { ToolContext } from "#tools/definition.js";

const InProcessWorkflowHostKey = new ContextKey<RunHost>("eve.in-process-workflow-host");

interface WebhookEntry {
  readonly respondWith?: Response | "manual";
  readonly resume: (request: RequestWithResponse) => void;
}

interface RequestWithResponse extends Request {
  respondWith(response: Response): Promise<void>;
}

function webhookRegistry(): Map<string, WebhookEntry> {
  return eveGlobal("eve.in-process-webhooks", () => new Map<string, WebhookEntry>());
}

function activeRunHost(): RunHost | undefined {
  return contextStorage.getStore()?.get(InProcessWorkflowHostKey);
}

function requireHost(api: string): RunHost {
  const host = activeRunHost();
  if (host === undefined) {
    throw new Error(`\`${api}()\` can only be called inside a workflow function`);
  }
  return host;
}

function parseDurationMs(input: number | string | Date): number {
  if (input instanceof Date) return Math.max(0, input.getTime() - Date.now());
  if (typeof input === "number") return Math.max(0, input);
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/i.exec(input);
  if (match === null) throw new Error(`Invalid sleep duration: "${input}"`);
  const amount = Number(match[1]);
  const unit = (match[2] ?? "ms").toLowerCase();
  const scale =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1_000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000;
  return Math.max(0, Math.round(amount * scale));
}

export class InProcessFatalError extends NonRetryableError {
  constructor(message: string) {
    super(message);
  }
}

export class InProcessRetryableError extends Error {
  readonly retryAfter?: number | string | Date;

  constructor(message: string, options?: { readonly retryAfter?: number | string | Date }) {
    super(message);
    this.name = "RetryableError";
    this.retryAfter = options?.retryAfter;
  }
}

function sleep(duration: number | string | Date): Promise<void> {
  const host = requireHost("sleep");
  return host.sleep(parseDurationMs(duration));
}

function createHook<T = unknown>(options?: { readonly token?: string }) {
  const host = requireHost("createHook");
  const hook = host.createHook<T>(options?.token);
  const iterator = hook[Symbol.asyncIterator]();
  const nextValue = async (): Promise<T> => {
    const result = await iterator.next();
    return result.value;
  };
  return {
    dispose: () => hook.dispose(),
    token: hook.token,
    then<TResult1 = T, TResult2 = never>(
      onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      return nextValue()
        .finally(() => hook.dispose())
        .then(onfulfilled, onrejected);
    },
    [Symbol.asyncIterator](): AsyncIterator<T> {
      return iterator;
    },
  };
}

function createWebhook(options?: {
  readonly respondWith?: Response | "manual";
  readonly token?: string;
}) {
  const host = requireHost("createWebhook");
  const hook = host.createHook<RequestWithResponse>(options?.token);
  const baseUrl = (process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000").replace(
    /\/$/,
    "",
  );
  const url = `${baseUrl}/.well-known/workflow/v1/webhook/${encodeURIComponent(hook.token)}`;
  const queue: RequestWithResponse[] = [];
  let waiting: ((request: RequestWithResponse) => void) | undefined;
  const entry: WebhookEntry = {
    respondWith: options?.respondWith,
    resume(request) {
      if (waiting !== undefined) {
        const resolve = waiting;
        waiting = undefined;
        resolve(request);
      } else {
        queue.push(request);
      }
    },
  };
  webhookRegistry().set(hook.token, entry);

  const nextRequest = (): Promise<RequestWithResponse> => {
    const queued = queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise<RequestWithResponse>((resolve) => {
      waiting = resolve;
    });
  };
  const dispose = (): void => {
    if (webhookRegistry().get(hook.token) === entry) {
      webhookRegistry().delete(hook.token);
    }
    hook.dispose();
  };

  return {
    dispose,
    token: hook.token,
    url,
    then<TResult1 = RequestWithResponse, TResult2 = never>(
      onfulfilled?: ((value: RequestWithResponse) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      return nextRequest()
        .finally(() => dispose())
        .then(onfulfilled, onrejected);
    },
    [Symbol.asyncIterator](): AsyncIterator<RequestWithResponse, void> {
      return {
        async next(): Promise<IteratorResult<RequestWithResponse, void>> {
          return { done: false, value: await nextRequest() };
        },
        async return(): Promise<IteratorResult<RequestWithResponse, void>> {
          dispose();
          return { done: true, value: undefined };
        },
      };
    },
  };
}

export function hasInProcessWorkflowHost(): boolean {
  return activeRunHost() !== undefined;
}

export function inProcessSleep(duration: number | string | Date): Promise<void> {
  return sleep(duration);
}

export function inProcessCreateHook<T = unknown>(options?: { readonly token?: string }) {
  const hook = createHook<T>(options);
  return {
    ...hook,
    async getConflict(): Promise<{ readonly runId: string } | null> {
      return null;
    },
    [Symbol.dispose](): void {
      void hook.dispose();
    },
  };
}

export function inProcessCreateWebhook(options?: {
  readonly respondWith?: Response | "manual";
  readonly token?: string;
}) {
  const hook = createWebhook(options);
  return {
    ...hook,
    async getConflict(): Promise<{ readonly runId: string } | null> {
      return null;
    },
    [Symbol.dispose](): void {
      hook.dispose();
    },
  };
}

const hostStartTimes = new WeakMap<RunHost, Date>();

export function inProcessWorkflowMetadata() {
  const host = requireHost("getWorkflowMetadata");
  let startedAt = hostStartTimes.get(host);
  if (startedAt === undefined) {
    startedAt = new Date();
    hostStartTimes.set(host, startedAt);
  }
  return {
    url: process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000",
    workflowName: "in-process",
    workflowRunId: host.runId(),
    workflowStartedAt: startedAt,
  };
}

const WORKFLOW_SHIM_SYMBOL = Symbol.for("eve.in-process-workflow-shim");

export interface InProcessWorkflowShim {
  readonly runBody: <T>(ctx: ToolContext, fn: () => Promise<T>) => Promise<T>;
  readonly hasHost: () => boolean;
  readonly createHook: typeof inProcessCreateHook;
  readonly createWebhook: typeof inProcessCreateWebhook;
  readonly sleep: typeof inProcessSleep;
  readonly getWorkflowMetadata: typeof inProcessWorkflowMetadata;
  readonly resumeHook: (token: string, payload: unknown) => Promise<boolean>;
  readonly resumeWebhook: typeof dispatchInProcessWebhook;
  readonly start: <TArgs extends unknown[], TResult>(
    workflow: (...args: TArgs) => Promise<TResult>,
    args?: TArgs,
  ) => Promise<{
    readonly runId: string;
    readonly status: Promise<"pending" | "running" | "completed" | "failed" | "cancelled">;
    readonly returnValue: Promise<TResult>;
    cancel(): Promise<void>;
  }>;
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
      const mutable = target.ctx as {
        getSandbox: ToolContext["getSandbox"];
        getToken: ToolContext["getToken"];
        requireAuth: ToolContext["requireAuth"];
        to: ToolContext["to"];
      };
      mutable.getSandbox = stepCtx.getSandbox;
      mutable.getToken = stepCtx.getToken;
      mutable.requireAuth = stepCtx.requireAuth;
      mutable.to = stepCtx.to;
      return await runWithInProcessWorkflowHost(host, fn);
    },
  ),
);

async function runInProcessBody<T>(ctx: ToolContext, fn: () => Promise<T>): Promise<T> {
  const host = requireHost("runBody");
  return (await runBodyStep(ctx, { ctx }, host, fn)) as T;
}

export function installInProcessWorkflowShim(
  resumeHook: (token: string, payload: unknown) => Promise<boolean>,
): void {
  const shim: InProcessWorkflowShim = {
    runBody: runInProcessBody,
    createHook: inProcessCreateHook,
    createWebhook: inProcessCreateWebhook,
    getWorkflowMetadata: inProcessWorkflowMetadata,
    hasHost: hasInProcessWorkflowHost,
    resumeHook,
    resumeWebhook: dispatchInProcessWebhook,
    sleep: inProcessSleep,
    async start(workflow, args) {
      const runId = `wrun_in_process_${createUlid()}`;
      let status: "pending" | "running" | "completed" | "failed" | "cancelled" = "running";
      const returnValue = Promise.resolve()
        .then(() => workflow(...((args ?? []) as Parameters<typeof workflow>)))
        .then(
          (value) => {
            if (status !== "cancelled") status = "completed";
            return value;
          },
          (error) => {
            if (status !== "cancelled") status = "failed";
            throw error;
          },
        );
      void returnValue.catch(() => undefined);
      return {
        runId,
        get status() {
          return Promise.resolve(status);
        },
        returnValue,
        async cancel() {
          status = "cancelled";
        },
      };
    },
  };
  (globalThis as Record<PropertyKey, unknown>)[WORKFLOW_SHIM_SYMBOL] = shim;
}

export function runWithInProcessWorkflowHost<T>(host: RunHost, fn: () => Promise<T>): Promise<T> {
  installInProcessWorkflowShim((token, payload) => deliverToHostedHook(token, payload));
  const current = contextStorage.getStore();
  if (current === undefined) {
    const container = new ContextContainer();
    container.setVirtualContext(InProcessWorkflowHostKey, host);
    return contextStorage.run(container, fn);
  }
  const scoped: AlsContext = {
    get localDevRequest() {
      return current.localDevRequest;
    },
    delete: (key) => current.delete(key),
    ensure: (key, initial) => current.ensure(key, initial),
    entries: () => current.entries(),
    get: <V>(key: ContextKey<V>): V | undefined =>
      key.name === InProcessWorkflowHostKey.name ? (host as V) : current.get(key),
    has: (key) => key.name === InProcessWorkflowHostKey.name || current.has(key),
    require: <V>(key: ContextKey<V>): V =>
      key.name === InProcessWorkflowHostKey.name ? (host as V) : current.require(key),
    set: (key, value) => current.set(key, value),
    setVirtualContext: (key, value) => current.setVirtualContext(key, value),
  };
  return contextStorage.run(scoped, fn);
}

export async function dispatchInProcessWebhook(
  token: string,
  request: Request,
): Promise<Response | undefined> {
  const entry = webhookRegistry().get(token);
  if (entry === undefined) return undefined;
  if (entry.respondWith === "manual") {
    let resolveResponse!: (response: Response) => void;
    const responsePromise = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    const req = Object.assign(request, {
      async respondWith(response: Response): Promise<void> {
        resolveResponse(response);
      },
    });
    entry.resume(req);
    return await responsePromise;
  }
  const req = Object.assign(request, {
    async respondWith(): Promise<void> {},
  });
  entry.resume(req);
  return entry.respondWith instanceof Response
    ? entry.respondWith.clone()
    : new Response(null, { status: 202 });
}
