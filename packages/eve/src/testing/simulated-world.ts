import type { QueueHandler, QueueResult, World } from "@workflow/world";

type MessageId = NonNullable<QueueResult["messageId"]>;

export type SimulatedOp =
  | "events.create"
  | "events.list"
  | "hooks.getByToken"
  | "runs.get"
  | "runs.list"
  | "steps.get"
  | "streams.write"
  | "streams.read"
  | "queue";

export type SimulatedFault = "transient" | "ambiguous" | undefined;

export interface SimulatedQueueMessage {
  readonly id: MessageId;
  readonly queueName: string;
  readonly message: unknown;
  readonly key?: string;
  deliverAt: number;
  deliveries: number;
}

export interface SimulatedWorldOptions {
  readonly now: () => number;
  readonly queueHold?: boolean;
  readonly key?: (runId: string) => Uint8Array | undefined;
  readonly fault?: (op: SimulatedOp, detail: string) => SimulatedFault;
  readonly onCommitted?: (op: SimulatedOp, detail: string) => void;
}

interface SimEvent {
  readonly eventId: string;
  readonly runId: string;
  readonly eventType: string;
  readonly correlationId?: string;
  readonly eventData?: Record<string, unknown>;
  readonly createdAt: Date;
  readonly specVersion?: number;
}

interface SimRun {
  readonly runId: string;
  readonly deploymentId: string;
  readonly attributes: Record<string, string>;
  readonly status: "running";
  readonly updatedAt: Date;
  readonly input: undefined;
  readonly output: undefined;
  readonly workflowName: string;
  readonly executionContext?: Record<string, unknown>;
  readonly startHook?: { readonly token: string };
  readonly createdAt: Date;
  readonly events: SimEvent[];
  readonly steps: Map<string, SimStep>;
  seqInBand: number;
}

interface SimStep {
  readonly runId: string;
  readonly stepId: string;
  readonly stepName: string;
  readonly status: "running";
  readonly attempt: number;
  readonly input: unknown;
  readonly output: undefined;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

interface SimStream {
  readonly chunks: Uint8Array[];
  done: boolean;
  readonly waiters: Set<() => void>;
}

const named = (name: string, message: string, extra: Record<string, unknown> = {}) =>
  Object.assign(new Error(message), { name, ...extra });

const unsupported = (name: string) => async (): Promise<never> => {
  throw new Error(`SimulatedWorld does not implement ${name}; WorldActor never calls it.`);
};

const slotId = (slot: number) => `evnt_${String(slot).padStart(26, "0")}`;

export interface SimulatedWorld {
  readonly world: World;
  readonly queued: SimulatedQueueMessage[];
  rawBytes(): Uint8Array[];
  runIds(): string[];
  streamChunks(runId: string, name: string): readonly Uint8Array[];
}

export function createSimulatedWorld(options: SimulatedWorldOptions): SimulatedWorld {
  const runs = new Map<string, SimRun>();
  const tokens = new Map<string, string>();
  const streams = new Map<string, SimStream>();
  const queued: SimulatedQueueMessage[] = [];
  let messageSerial = 0;

  const gate = async <T>(op: SimulatedOp, detail: string, act: () => T): Promise<T> => {
    await Promise.resolve();
    const fault = options.fault?.(op, detail);
    if (fault === "transient") throw new Error(`simulated transient ${op} failure (${detail})`);
    const result = act();
    options.onCommitted?.(op, detail);
    if (fault === "ambiguous") throw new Error(`simulated ambiguous ${op} outcome (${detail})`);
    return result;
  };

  const runOf = (runId: string): SimRun => {
    const run = runs.get(runId);
    if (run === undefined) throw named("WorkflowRunNotFoundError", `Run "${runId}" not found.`);
    return run;
  };

  const streamOf = (runId: string, name: string): SimStream => {
    const key = `${runId}\u0000${name}`;
    let stream = streams.get(key);
    if (stream === undefined) {
      stream = { chunks: [], done: false, waiters: new Set() };
      streams.set(key, stream);
    }
    return stream;
  };

  const wakeStream = (stream: SimStream) => {
    for (const waiter of stream.waiters) waiter();
    stream.waiters.clear();
  };

  const append = (run: SimRun, data: Omit<SimEvent, "eventId" | "runId" | "createdAt">) => {
    const event: SimEvent = {
      ...data,
      createdAt: new Date(options.now()),
      eventId: slotId(run.events.length + 1),
      runId: run.runId,
    };
    run.events.push(event);
    return event;
  };

  const world = {
    capabilities: {
      atomicStartHook: { active: true },
      inBandFence: true,
      ...(options.queueHold === true && { experimental_queueHold: true }),
    },
    specVersion: 9,
    ...(options.key !== undefined && {
      getEncryptionKeyForRun: async (run: string | { runId: string }) =>
        options.key?.(typeof run === "string" ? run : run.runId),
    }),
    events: {
      get: unsupported("events.get"),
      listByCorrelationId: unsupported("events.listByCorrelationId"),
      create: (
        runId: string,
        data: {
          readonly eventType: string;
          readonly correlationId?: string;
          readonly eventData?: Record<string, unknown>;
          readonly specVersion?: number;
        },
        params?: {
          readonly inBand?: boolean;
          readonly expectedSeqInBand?: number;
          readonly eventCount?: number;
        },
      ) =>
        gate("events.create", `${data.eventType}:${String(data.eventData?.stepName ?? "")}`, () => {
          if (data.eventType === "run_created") {
            const token = (data.eventData?.startHook as { token?: string } | undefined)?.token;
            if (token !== undefined && tokens.has(token)) {
              throw named("HookConflictError", `Token "${token}" is taken.`, {
                conflictingRunId: tokens.get(token),
              });
            }
            const run: SimRun = {
              attributes: {},
              createdAt: new Date(options.now()),
              deploymentId: "dpl_simulated",
              input: undefined,
              output: undefined,
              status: "running",
              updatedAt: new Date(options.now()),
              events: [],
              executionContext: data.eventData?.executionContext as Record<string, unknown>,
              runId,
              seqInBand: 1,
              startHook: token === undefined ? undefined : { token },
              steps: new Map(),
              workflowName: String(data.eventData?.workflowName ?? ""),
            };
            runs.set(runId, run);
            if (token !== undefined) tokens.set(token, runId);
            return { event: append(run, data), run };
          }
          const run = runOf(runId);
          if (params?.inBand === true) {
            if (params.expectedSeqInBand !== run.seqInBand) {
              throw named(
                "InBandSupersededError",
                `In-band write expected seqInBand ${params.expectedSeqInBand}, run is at ${run.seqInBand}.`,
                { seq: run.events.length, seqInBand: run.seqInBand },
              );
            }
          }
          if (data.eventType === "step_started" && data.correlationId !== undefined) {
            if (run.steps.has(data.correlationId)) {
              throw named("EntityConflictError", `Step "${data.correlationId}" already exists.`);
            }
            run.steps.set(data.correlationId, {
              attempt: 1,
              createdAt: new Date(options.now()),
              input: data.eventData?.input,
              output: undefined,
              runId,
              status: "running",
              stepId: data.correlationId,
              stepName: String(data.eventData?.stepName ?? ""),
              updatedAt: new Date(options.now()),
            });
          }
          if (data.eventType === "run_started") {
            (run as { status: string }).status = "running";
          }
          if (data.eventType === "hook_created" && typeof data.eventData?.token === "string") {
            const token = data.eventData.token;
            const force = data.eventData.force === true;
            const holder = tokens.get(token);
            if (holder !== undefined && holder !== runId && !force) {
              const error = named("HookConflictError", `Hook token "${token}" already claimed.`);
              (error as { conflictingRunId?: string }).conflictingRunId = holder;
              throw error;
            }
            tokens.set(token, runId);
          }
          if (params?.inBand === true) run.seqInBand += 1;
          const since = params?.eventCount ?? run.events.length;
          const event = append(run, data);
          return {
            event,
            events: run.events.slice(since, run.events.length - 1),
            hasMore: false,
          };
        }),
      list: (params: {
        readonly runId: string;
        readonly pagination?: {
          readonly cursor?: string;
          readonly limit?: number;
          readonly sortOrder?: string;
        };
      }) =>
        gate("events.list", params.runId, () => {
          const run = runOf(params.runId);
          const ordered =
            params.pagination?.sortOrder === "desc" ? [...run.events].reverse() : [...run.events];
          const start = Number(params.pagination?.cursor ?? 0);
          const limit = params.pagination?.limit ?? 100;
          const data = ordered.slice(start, start + limit);
          const hasMore = start + limit < ordered.length;
          return {
            cursor: hasMore ? String(start + limit) : null,
            data,
            hasMore,
            snapshot: { seq: run.events.length, seqInBand: run.seqInBand },
          };
        }),
    },
    hooks: {
      get: unsupported("hooks.get"),
      list: unsupported("hooks.list"),
      getByToken: (token: string) =>
        gate("hooks.getByToken", token, () => {
          const runId = tokens.get(token);
          if (runId === undefined) throw named("HookNotFoundError", `No hook for "${token}".`);
          return {
            createdAt: runOf(runId).createdAt,
            environment: "simulated",
            hookId: `hook_${runId.slice("wrun_".length)}`,
            ownerId: "simulated",
            projectId: "simulated",
            runId,
            token,
          };
        }),
    },
    runs: {
      get: (runId: string) => gate("runs.get", runId, () => runOf(runId)),
      list: (params: {
        readonly workflowName?: string;
        readonly pagination?: { readonly cursor?: string; readonly limit?: number };
      }) =>
        gate("runs.list", "", () => {
          const all = [...runs.values()].filter(
            (run) => params.workflowName === undefined || run.workflowName === params.workflowName,
          );
          const start = Number(params.pagination?.cursor ?? 0);
          const limit = params.pagination?.limit ?? 100;
          const hasMore = start + limit < all.length;
          return {
            cursor: hasMore ? String(start + limit) : null,
            data: all.slice(start, start + limit),
            hasMore,
          };
        }),
    },
    steps: {
      list: unsupported("steps.list"),
      get: (runId: string, stepId: string) =>
        gate("steps.get", stepId, () => {
          const step = runOf(runId).steps.get(stepId);
          if (step === undefined) throw named("StepNotFoundError", `Step "${stepId}" not found.`);
          return step;
        }),
    },
    streams: {
      close: (runId: string, name: string) =>
        gate("streams.write", `close:${name}`, () => {
          const stream = streamOf(runId, name);
          stream.done = true;
          wakeStream(stream);
        }),
      get: async (runId: string, name: string, startIndex = 0) => {
        const stream = streamOf(runId, name);
        let index = startIndex;
        let cancelled = false;
        return new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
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
              await new Promise<void>((resolve) => stream.waiters.add(resolve));
            }
          },
        });
      },
      getChunks: (
        runId: string,
        name: string,
        params?: { readonly cursor?: string; readonly limit?: number },
      ) =>
        gate("streams.read", name, () => {
          const stream = streamOf(runId, name);
          const start = Number(params?.cursor ?? 0);
          const limit = params?.limit ?? 100;
          const data = stream.chunks
            .slice(start, start + limit)
            .map((chunk, offset) => ({ data: chunk, index: start + offset }));
          const hasMore = start + limit < stream.chunks.length;
          return {
            cursor: hasMore ? String(start + limit) : null,
            data,
            done: stream.done && !hasMore,
            hasMore,
          };
        }),
      getInfo: (runId: string, name: string) =>
        gate("streams.read", `info:${name}`, () => {
          const stream = streamOf(runId, name);
          return { done: stream.done, tailIndex: stream.chunks.length - 1 };
        }),
      list: async (runId: string) =>
        [...streams.keys()]
          .filter((key) => key.startsWith(`${runId}\u0000`))
          .map((key) => key.slice(runId.length + 1)),
      write: (runId: string, name: string, chunk: Uint8Array) =>
        gate("streams.write", name, () => {
          const stream = streamOf(runId, name);
          stream.chunks.push(chunk);
          wakeStream(stream);
        }),
      writeMulti: (runId: string, name: string, chunks: Uint8Array[]) =>
        gate("streams.write", name, () => {
          const stream = streamOf(runId, name);
          stream.chunks.push(...chunks);
          wakeStream(stream);
        }),
    },
    queue: (
      queueName: string,
      message: unknown,
      opts?: {
        readonly delaySeconds?: number;
        readonly idempotencyKey?: string;
        readonly experimental_hold?: unknown;
      },
    ): Promise<QueueResult> =>
      gate("queue", queueName, (): QueueResult => {
        const existing =
          opts?.idempotencyKey === undefined
            ? undefined
            : queued.find((entry) => entry.key === opts.idempotencyKey);
        if (existing !== undefined) return { messageId: existing.id };
        messageSerial += 1;
        const entry: SimulatedQueueMessage = {
          deliverAt: options.now() + (opts?.delaySeconds ?? 0) * 1000,
          deliveries: 0,
          id: `msg_${messageSerial}` as MessageId,
          key: opts?.idempotencyKey,
          message,
          queueName,
        };
        if (opts?.experimental_hold !== undefined && options.queueHold === true) {
          entry.deliverAt = options.now() + 30_000;
          queued.push(entry);
          return {
            experimental_hold: {
              async consume(handler: QueueHandler) {
                entry.deliveries += 1;
                const result = (await handler(message, {
                  attempt: 1,
                  deliveryCount: 1,
                  messageId: entry.id,
                  queueName: queueName as Parameters<QueueHandler>[1]["queueName"],
                })) as { timeoutSeconds?: number } | undefined;
                if (typeof result?.timeoutSeconds === "number") {
                  entry.deliverAt = options.now() + result.timeoutSeconds * 1000;
                } else {
                  const index = queued.indexOf(entry);
                  if (index !== -1) queued.splice(index, 1);
                }
              },
              leaseExpiresAt: new Date(options.now() + 30_000),
              messageId: entry.id,
              async release(delaySeconds = 0) {
                entry.deliverAt = options.now() + delaySeconds * 1000;
              },
              status: "held" as const,
            },
            messageId: entry.id,
          };
        }
        queued.push(entry);
        return { messageId: entry.id };
      }),
    createQueueHandler: () => async () => new Response(null, { status: 501 }),
    getDeploymentId: async () => "dpl_simulated",
    start: async () => undefined,
    close: async () => undefined,
  };

  return {
    queued,
    rawBytes() {
      const out: Uint8Array[] = [];
      const encoder = new TextEncoder();
      for (const run of runs.values()) {
        for (const event of run.events) {
          for (const value of Object.values(event.eventData ?? {})) {
            out.push(
              value instanceof Uint8Array ? value : encoder.encode(JSON.stringify(value) ?? ""),
            );
          }
        }
      }
      for (const stream of streams.values()) out.push(...stream.chunks);
      return out;
    },
    runIds: () => [...runs.keys()],
    streamChunks: (runId, name) => streamOf(runId, name).chunks,
    world: world as World,
  };
}
