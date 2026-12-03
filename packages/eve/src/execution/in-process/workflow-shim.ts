import { randomUUID } from "node:crypto";

import { contextScopeValue, withContextScopeValue } from "#context/container.js";
import { deliverToHostedHook } from "#execution/hosts.js";
import type { RunHost } from "#execution/run-host.js";
import { workflowToolStep } from "#execution/tools/workflow/step.js";
import { withWorkflowStepAuthorization } from "#execution/tools/workflow/step-execution.js";
import { eveGlobal } from "#shared/eve-global.js";
import {
  setInProcessWorkflowShim,
  type InProcessWorkflowShim,
} from "#shared/in-process-workflow-shim.js";
import { createUlid } from "#shared/ulid.js";
import type { ToolContext } from "#tools/definition.js";

interface WebhookEntry {
  readonly respondWith: Response | "manual" | undefined;
  readonly resume: (request: RequestWithResponse) => void;
}

interface RequestWithResponse extends Request {
  respondWith(response: Response): Promise<void>;
}

const IN_PROCESS_WORKFLOW_HOST_KEY = Symbol.for("eve.in-process-workflow-host");
const webhooks = eveGlobal("eve.in-process-webhooks", () => new Map<string, WebhookEntry>());
const hostStartTimes = new WeakMap<RunHost, Date>();

function activeRunHost(): RunHost | undefined {
  return contextScopeValue<RunHost>(IN_PROCESS_WORKFLOW_HOST_KEY);
}

function requireHost(api: string): RunHost {
  const host = activeRunHost();
  if (host === undefined) {
    throw new Error(`${api}() requires an active in-process workflow run.`);
  }
  return host;
}

function parseDurationMs(input: number | string | Date): number {
  if (input instanceof Date) return Math.max(0, input.getTime() - Date.now());
  if (typeof input === "number") return Math.max(0, input);
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i.exec(input.trim());
  if (match === null) throw new Error(`Unsupported sleep duration "${input}".`);
  const amount = Number(match[1]);
  const unit = (match[2] ?? "ms").toLowerCase();
  const multiplier =
    unit === "ms"
      ? 1
      : unit === "s"
        ? 1_000
        : unit === "m"
          ? 60_000
          : unit === "h"
            ? 3_600_000
            : 86_400_000;
  return Math.max(0, Math.round(amount * multiplier));
}

export function hasInProcessWorkflowHost(): boolean {
  return activeRunHost() !== undefined;
}

export function inProcessSleep(duration: number | string | Date): Promise<void> {
  return requireHost("sleep").sleep(parseDurationMs(duration));
}

export function inProcessCreateHook<T = unknown>(options?: { readonly token?: string }) {
  const hook = requireHost("createHook").createHook<T>(options?.token);
  const iterator = hook[Symbol.asyncIterator]();
  const next = async (): Promise<T> => (await iterator.next()).value;
  return {
    token: hook.token,
    dispose: () => hook.dispose(),
    async getConflict(): Promise<{ readonly runId: string } | null> {
      return null;
    },
    then<TResult1 = T, TResult2 = never>(
      onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      return next()
        .finally(() => hook.dispose())
        .then(onfulfilled, onrejected);
    },
    [Symbol.asyncIterator](): AsyncIterator<T> {
      return iterator;
    },
    [Symbol.dispose](): void {
      hook.dispose();
    },
  };
}

export function inProcessCreateWebhook(options?: {
  readonly respondWith?: Response | "manual";
  readonly token?: string;
}) {
  const token = options?.token ?? `whk_${randomUUID()}`;
  const baseUrl = (process.env.WORKFLOW_LOCAL_BASE_URL ?? "http://127.0.0.1:3000").replace(
    /\/+$/,
    "",
  );
  const url = `${baseUrl}/.well-known/workflow/v1/webhook/${encodeURIComponent(token)}`;
  const queue: RequestWithResponse[] = [];
  const waiting: ((request: RequestWithResponse) => void)[] = [];
  const dispose = () => {
    webhooks.delete(token);
  };
  webhooks.set(token, {
    respondWith: options?.respondWith,
    resume(request) {
      const waiter = waiting.shift();
      if (waiter !== undefined) waiter(request);
      else queue.push(request);
    },
  });
  const next = (): Promise<RequestWithResponse> => {
    const queued = queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    return new Promise<RequestWithResponse>((resolve) => waiting.push(resolve));
  };
  return {
    token,
    url,
    dispose,
    async getConflict(): Promise<{ readonly runId: string } | null> {
      return null;
    },
    then<TResult1 = RequestWithResponse, TResult2 = never>(
      onfulfilled?: ((value: RequestWithResponse) => TResult1 | PromiseLike<TResult1>) | null,
      onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ): Promise<TResult1 | TResult2> {
      return next().finally(dispose).then(onfulfilled, onrejected);
    },
    async *[Symbol.asyncIterator](): AsyncGenerator<RequestWithResponse, void, void> {
      try {
        while (true) yield await next();
      } finally {
        dispose();
      }
    },
    [Symbol.dispose](): void {
      dispose();
    },
  };
}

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

const workflowShim: InProcessWorkflowShim = {
  createHook: inProcessCreateHook,
  createWebhook: inProcessCreateWebhook,
  getWorkflowMetadata: inProcessWorkflowMetadata,
  hasHost: hasInProcessWorkflowHost,
  resumeHook: (token, payload) => deliverToHostedHook(token, payload),
  resumeWebhook: dispatchInProcessWebhook,
  runBody: async <T>(ctx: ToolContext, fn: () => Promise<T>): Promise<T> =>
    (await runBodyStep(ctx, { ctx }, requireHost("runBody"), fn)) as T,
  sleep: inProcessSleep,
  async start(workflow, args) {
    const runId = `wrun_in_process_${createUlid()}`;
    let status: "pending" | "running" | "completed" | "failed" | "cancelled" = "running";
    let rejectCancel!: (error: Error) => void;
    const cancelled = new Promise<never>((_resolve, reject) => {
      rejectCancel = reject;
    });
    void cancelled.catch(() => undefined);
    const execution = Promise.resolve()
      .then(() => {
        if (status === "cancelled") throw new Error(`Workflow run "${runId}" was cancelled.`);
        return workflow(...(args ?? []));
      })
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
    void execution.catch(() => undefined);
    const returnValue = Promise.race([execution, cancelled]);
    void returnValue.catch(() => undefined);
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
    let resolveResponse!: (response: Response) => void;
    const responsePromise = new Promise<Response>((resolve) => {
      resolveResponse = resolve;
    });
    entry.resume(
      Object.assign(request, {
        async respondWith(response: Response): Promise<void> {
          resolveResponse(response);
        },
      }),
    );
    return await responsePromise;
  }
  entry.resume(Object.assign(request, { async respondWith(): Promise<void> {} }));
  return entry.respondWith instanceof Response
    ? entry.respondWith.clone()
    : new Response(null, { status: 202 });
}
