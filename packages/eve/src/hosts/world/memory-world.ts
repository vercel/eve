import { createUlid } from "#shared/ulid.js";
import type {
  WorldEvent,
  WorldEventCreate,
  WorldPort,
  WorldQueueHandler,
  WorldQueueOptions,
  WorldQueueResult,
  WorldRun,
} from "./world-port.js";

export interface MemoryWorldOptions {
  readonly now?: () => number;
  readonly onRunCreated?: (run: WorldRun) => void;
}

export interface MemoryWorld extends WorldPort {
  close(): Promise<void>;
  drain(): Promise<void>;
  hasHook(token: string): boolean;
  idle(): Promise<void>;
  listActiveRunIds(): readonly string[];
  runStatus(runId: string): string | undefined;
}

interface MemoryRun {
  readonly runId: string;
  readonly attributes?: Readonly<Record<string, string>>;
  readonly createdAt: Date;
  readonly deploymentId: string;
  readonly events: WorldEvent[];
  readonly executionContext: Record<string, unknown>;
  readonly hookTokens: Set<string>;
  seqInBand: number;
  readonly startHook?: { readonly token: string };
  status: string;
  readonly steps: Map<string, { readonly input?: unknown }>;
  readonly workflowName: string;
}

interface MemoryHook {
  readonly hookId: string;
  readonly metadata?: unknown;
  readonly runId: string;
  readonly token: string;
}

interface MemoryStream {
  readonly chunks: Uint8Array[];
  done: boolean;
  readonly waiters: Set<() => void>;
}

const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const namedError = (name: string, message: string, extra?: Readonly<Record<string, unknown>>) =>
  Object.assign(new Error(message), { name, ...extra });

const slotId = (slot: number) => `evnt_${String(slot).padStart(26, "0")}`;

export function createMemoryWorld(options: MemoryWorldOptions = {}): MemoryWorld {
  const now = options.now ?? Date.now;
  const runs = new Map<string, MemoryRun>();
  const hooks = new Map<string, MemoryHook>();
  const streams = new Map<string, MemoryStream>();
  const handlers = new Map<string, (request: Request) => Promise<Response>>();
  const directHandlers = new WeakMap<(request: Request) => Promise<Response>, WorldQueueHandler>();
  const pendingKeys = new Set<string>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();
  const idleWaiters = new Set<() => void>();
  let immediatePending = 0;
  let inFlight = 0;
  let closed = false;

  const wakeIdle = () => {
    if (immediatePending === 0 && inFlight === 0) {
      for (const resolve of idleWaiters) resolve();
      idleWaiters.clear();
    }
  };

  const runOf = (runId: string): MemoryRun => {
    const run = runs.get(runId);
    if (run === undefined) {
      throw namedError("WorkflowRunNotFoundError", `Run "${runId}" not found.`);
    }
    return run;
  };

  const streamOf = (runId: string, name: string): MemoryStream => {
    const key = `${runId}\u0000${name}`;
    let stream = streams.get(key);
    if (stream === undefined) {
      stream = { chunks: [], done: false, waiters: new Set() };
      streams.set(key, stream);
    }
    return stream;
  };

  const wakeStream = (stream: MemoryStream) => {
    for (const waiter of stream.waiters) waiter();
    stream.waiters.clear();
  };

  const appendEvent = (run: MemoryRun, data: WorldEventCreate): WorldEvent => {
    const event: {
      correlationId?: string;
      eventData?: Readonly<Record<string, unknown>>;
      eventId: string;
      eventType: string;
    } = {
      eventId: slotId(run.events.length + 1),
      eventType: data.eventType,
    };
    if ("correlationId" in data && data.correlationId !== undefined) {
      event.correlationId = data.correlationId;
    }
    if ("eventData" in data && data.eventData !== undefined) {
      event.eventData = data.eventData as Readonly<Record<string, unknown>>;
    }
    run.events.push(event);
    return event;
  };

  const findHandler = (topic: string): ((request: Request) => Promise<Response>) | undefined => {
    let matchedPrefix = "";
    let matched: ((request: Request) => Promise<Response>) | undefined;
    for (const [prefix, handler] of handlers) {
      if (topic.startsWith(prefix) && prefix.length >= matchedPrefix.length) {
        matchedPrefix = prefix;
        matched = handler;
      }
    }
    return matched;
  };

  const invokeDelivery = (
    topic: string,
    message: unknown,
    deliveryCount: number,
    key?: string,
  ): void => {
    if (closed) {
      if (key !== undefined) pendingKeys.delete(key);
      return;
    }
    const httpHandler = findHandler(topic);
    if (httpHandler === undefined) {
      if (key !== undefined) pendingKeys.delete(key);
      return;
    }
    inFlight += 1;
    const meta = { deliveryCount, invocationStartedAt: now() };
    const direct = directHandlers.get(httpHandler);
    const run =
      direct !== undefined
        ? direct(message, meta)
        : httpHandler(
            new Request(`http://memory-world.local/${encodeURIComponent(topic)}`, {
              body: JSON.stringify({ message, meta }),
              headers: { "content-type": "application/json" },
              method: "POST",
            }),
          ).then(async (response) => {
            if (response.status === 204) return undefined;
            const text = await response.text();
            return text.length > 0 ? (JSON.parse(text) as unknown) : undefined;
          });
    void Promise.resolve(run)
      .then((result) => {
        if (closed) return;
        const timeoutSeconds =
          typeof result === "object" && result !== null
            ? (result as { readonly timeoutSeconds?: unknown }).timeoutSeconds
            : undefined;
        if (typeof timeoutSeconds === "number" && Number.isFinite(timeoutSeconds)) {
          scheduleDelivery(topic, message, timeoutSeconds, deliveryCount + 1, key);
          return;
        }
        if (key !== undefined) pendingKeys.delete(key);
      })
      .catch(() => {
        if (key !== undefined) pendingKeys.delete(key);
      })
      .finally(() => {
        inFlight -= 1;
        wakeIdle();
      });
  };

  const scheduleDelivery = (
    topic: string,
    message: unknown,
    delaySeconds: number,
    deliveryCount: number,
    key?: string,
  ): void => {
    if (closed) {
      if (key !== undefined) pendingKeys.delete(key);
      return;
    }
    if (delaySeconds <= 0) {
      immediatePending += 1;
      queueMicrotask(() => {
        immediatePending -= 1;
        invokeDelivery(topic, message, deliveryCount, key);
        wakeIdle();
      });
      return;
    }
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      invokeDelivery(topic, message, deliveryCount, key);
    }, delaySeconds * 1000);
    timer.unref?.();
    pendingTimers.add(timer);
  };

  const waitForQuiescence = async (): Promise<void> => {
    while (immediatePending > 0 || inFlight > 0) {
      await new Promise<void>((resolve) => idleWaiters.add(resolve));
    }
  };

  return {
    capabilities: {
      experimental_queueHold: false,
      inBandFence: true,
      queueFollowRouting: true,
    },
    specVersion: 9,
    createRunId: () => `wrun_${createUlid()}`,
    getDeploymentId: async () => "dpl_local",

    events: {
      async create(runId, data, params) {
        if (data.eventType === "run_created") {
          const token = data.eventData.startHook.token;
          const existingHook = hooks.get(token);
          if (existingHook !== undefined) {
            throw namedError("HookConflictError", `Hook token "${token}" is already in use.`, {
              conflictingRunId: existingHook.runId,
              token,
            });
          }
          if (runs.has(runId)) {
            throw namedError("EntityConflictError", `Run "${runId}" already exists.`);
          }
          const run: MemoryRun = {
            ...(data.eventData.attributes !== undefined && {
              attributes: { ...data.eventData.attributes },
            }),
            createdAt: new Date(now()),
            deploymentId: data.eventData.deploymentId,
            events: [],
            executionContext: { ...data.eventData.executionContext },
            hookTokens: new Set([token]),
            runId,
            seqInBand: 1,
            startHook: { token },
            status: "pending",
            steps: new Map(),
            workflowName: data.eventData.workflowName,
          };
          runs.set(runId, run);
          hooks.set(token, {
            hookId: `hook_${runId.slice("wrun_".length)}`,
            runId,
            token,
          });
          const event = appendEvent(run, data);
          options.onRunCreated?.(run);
          return { event };
        }

        const run = runOf(runId);
        if (params?.inBand === true) {
          if (
            params.expectedSeqInBand !== undefined &&
            params.expectedSeqInBand !== run.seqInBand
          ) {
            throw namedError(
              "InBandSupersededError",
              `In-band write expected seqInBand ${params.expectedSeqInBand}, run is at ${run.seqInBand}.`,
              { seq: run.events.length, seqInBand: run.seqInBand },
            );
          }
        }

        if (data.eventType === "step_started") {
          if (run.steps.has(data.correlationId)) {
            throw namedError("EntityConflictError", `Step "${data.correlationId}" already exists.`);
          }
          run.steps.set(data.correlationId, { input: data.eventData.input });
        } else if (data.eventType === "hook_created") {
          const { token, metadata } = data.eventData;
          const existing = hooks.get(token);
          if (existing !== undefined) {
            if (existing.runId === runId) {
              throw namedError("EntityConflictError", `Hook "${token}" already exists on run.`);
            }
            throw namedError("HookConflictError", `Hook token "${token}" is already in use.`, {
              conflictingRunId: existing.runId,
              token,
            });
          }
          hooks.set(token, {
            hookId: data.correlationId,
            ...(metadata !== undefined && { metadata }),
            runId,
            token,
          });
          run.hookTokens.add(token);
        } else if (data.eventType === "run_started") {
          run.status = "running";
        } else if (data.eventType === "run_completed" || data.eventType === "run_failed") {
          run.status = data.eventType === "run_completed" ? "completed" : "failed";
          for (const token of run.hookTokens) {
            if (hooks.get(token)?.runId === runId) hooks.delete(token);
          }
          run.hookTokens.clear();
        }

        if (params?.inBand === true) run.seqInBand += 1;
        const since = params?.eventCount ?? run.events.length;
        const event = appendEvent(run, data);
        return {
          event,
          events: run.events.slice(since, run.events.length - 1),
          hasMore: false,
        };
      },

      async list(params) {
        const run = runOf(params.runId);
        const ordered =
          params.pagination.sortOrder === "desc" ? [...run.events].reverse() : [...run.events];
        const start = Number(params.pagination.cursor ?? 0);
        const limit = params.pagination.limit;
        const data = ordered.slice(start, start + limit);
        const hasMore = start + limit < ordered.length;
        return {
          cursor: hasMore ? String(start + limit) : null,
          data,
          hasMore,
          snapshot: { seq: run.events.length, seqInBand: run.seqInBand },
        };
      },
    },

    hooks: {
      async getByToken(token) {
        const hook = hooks.get(token);
        if (hook === undefined) {
          throw namedError("HookNotFoundError", `No hook for "${token}".`);
        }
        return hook;
      },
    },

    runs: {
      async get(runId) {
        return runOf(runId);
      },
      async list(params) {
        const all = [...runs.values()].filter((run) => run.workflowName === params.workflowName);
        const start = Number(params.pagination.cursor ?? 0);
        const limit = params.pagination.limit;
        const hasMore = start + limit < all.length;
        return {
          cursor: hasMore ? String(start + limit) : null,
          data: all.slice(start, start + limit),
          hasMore,
        };
      },
    },

    steps: {
      async get(runId, stepId) {
        const step = runOf(runId).steps.get(stepId);
        if (step === undefined) {
          throw namedError("StepNotFoundError", `Step "${stepId}" not found.`);
        }
        return step;
      },
    },

    streams: {
      async close(runId, name) {
        const stream = streamOf(runId, name);
        stream.done = true;
        wakeStream(stream);
      },

      async get(runId, name, startIndex = 0) {
        const stream = streamOf(runId, name);
        let index = startIndex;
        let cancelled = false;
        let activeWaiter: (() => void) | undefined;
        return new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
            if (activeWaiter !== undefined) {
              stream.waiters.delete(activeWaiter);
              const wake = activeWaiter;
              activeWaiter = undefined;
              wake();
            }
          },
          async pull(controller) {
            while (!cancelled) {
              if (index < stream.chunks.length) {
                controller.enqueue(stream.chunks[index]!);
                index += 1;
                return;
              }
              if (stream.done) {
                controller.close();
                return;
              }
              await new Promise<void>((resolve) => {
                activeWaiter = () => {
                  activeWaiter = undefined;
                  resolve();
                };
                stream.waiters.add(activeWaiter);
              });
            }
          },
        });
      },

      async getChunks(runId, name, opts) {
        const stream = streamOf(runId, name);
        const start = Number(opts.cursor ?? 0);
        const limit = opts.limit;
        const data = stream.chunks.slice(start, start + limit).map((chunk) => ({ data: chunk }));
        const hasMore = start + limit < stream.chunks.length;
        return {
          cursor: hasMore ? String(start + limit) : null,
          data,
          hasMore,
        };
      },

      async getInfo(runId, name) {
        const stream = streamOf(runId, name);
        return { done: stream.done, tailIndex: stream.chunks.length - 1 };
      },

      async write(runId, name, chunk) {
        const stream = streamOf(runId, name);
        stream.chunks.push(chunk);
        wakeStream(stream);
      },

      async writeMulti(runId, name, chunks) {
        const stream = streamOf(runId, name);
        stream.chunks.push(...chunks);
        wakeStream(stream);
      },
    },

    async queue(
      topic: string,
      message: unknown,
      opts?: WorldQueueOptions,
    ): Promise<WorldQueueResult> {
      if (closed) return {};
      const key = opts?.idempotencyKey;
      if (key !== undefined) {
        if (pendingKeys.has(key)) return {};
        pendingKeys.add(key);
      }
      scheduleDelivery(topic, message, opts?.delaySeconds ?? 0, 1, key);
      return {};
    },

    createQueueHandler(_prefix: string, handler: WorldQueueHandler) {
      const httpHandler = async (request: Request): Promise<Response> => {
        const parsed = (await request.json()) as {
          readonly message?: unknown;
          readonly meta?: {
            readonly deliveryCount?: number;
            readonly invocationStartedAt?: number;
          };
        };
        const result = await handler(parsed.message, parsed.meta ?? {});
        if (result === undefined) return new Response(null, { status: 204 });
        return Response.json(result);
      };
      directHandlers.set(httpHandler, handler);
      return httpHandler;
    },

    registerHandler(prefix: string, handler: (request: Request) => Promise<Response>) {
      handlers.set(prefix, handler);
    },

    hasHook: (token: string) => hooks.has(token),

    listActiveRunIds: () =>
      [...runs.values()]
        .filter((run) => run.status !== "completed" && run.status !== "failed")
        .map((run) => run.runId),

    runStatus: (runId: string) => runs.get(runId)?.status,

    drain: waitForQuiescence,

    async idle() {
      for (let quiet = 0; quiet < 3;) {
        if (immediatePending > 0 || inFlight > 0) {
          quiet = 0;
          await waitForQuiescence();
        }
        await nextMacrotask();
        quiet = immediatePending === 0 && inFlight === 0 ? quiet + 1 : 0;
      }
    },

    async close() {
      closed = true;
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      pendingKeys.clear();
      await waitForQuiescence();
    },
  };
}
