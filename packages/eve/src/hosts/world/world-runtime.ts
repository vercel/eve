import { createLogger } from "#internal/logging.js";
import type {
  WorldDeliverResult,
  WorldQueueRouterOptions,
  WorldRuntime,
  WorldRuntimeOptions,
  WorldSessionHandle,
  WorldSessionReader,
  WorldStreamOptions,
} from "#public/experimental/world/index.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { eveGlobal } from "#shared/eve-global.js";
import { SUBAGENT_SESSION_MARKER } from "#hosts/fenced/core-subagents.js";
import {
  isWakeInput,
  scanWorldAlarms,
  WorldAgentKeyMismatchError,
  type WorldActorRuntime,
  type WorldQueueMeta,
} from "./world-actor.js";
import {
  createRunIo,
  httpQueueHandler,
  queuePrefixOf,
  registerWorldQueueHandler,
  requireFencedWorld,
  type QueueMessageHandler,
  type WorldSessionRecord,
} from "./world-actor-io.js";
import {
  createWorldAgentRuntime,
  type WorldAgentOptions,
  type WorldAgentRuntime,
} from "./world-subagents.js";
import type { WorldPort } from "./world-port.js";

export type InternalWorld = WorldPort;

const log = createLogger("execution.world-runtime");
const DEFAULT_KEY = "\u0000";

interface QueueRoute {
  readonly world: WorldPort;
  readonly prefix: string;
  readonly handleQueueMessage: QueueMessageHandler;
}

const routes = new WeakMap<object, QueueRoute>();

function normalizeDir(dir: string): string {
  const cwd = globalThis.process?.cwd?.() ?? "";
  const slashed = dir.replaceAll("\\", "/");
  const absolute =
    slashed.startsWith("/") || /^[A-Za-z]:\//.test(slashed) ? slashed : `${cwd}/${slashed}`;
  const parts: string[] = [];
  for (const part of absolute.replaceAll("\\", "/").split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return /^[A-Za-z]:$/.test(parts[0] ?? "") ? parts.join("/") : `/${parts.join("/")}`;
}

export function cachedLocalWorld<T>(dataDir: string, create: () => T): T {
  const worlds = eveGlobal("eve.local-worlds", () => new Map<string, unknown>());
  const key = normalizeDir(dataDir);
  if (!worlds.has(key)) worlds.set(key, create());
  return worlds.get(key) as T;
}

const isEnded = (record: WorldSessionRecord | undefined) =>
  record?.state !== undefined && storedProjection(record.state).view.session.status === "ended";

const rootOf = (sessionId: string) => sessionId.split(SUBAGENT_SESSION_MARKER)[0]!;

export function createWorldRuntime(options: WorldRuntimeOptions): WorldRuntime {
  if ((options.agent === undefined) === (options.resolveAgent === undefined)) {
    throw new Error(
      `createWorldRuntime() needs exactly one of "agent" (one agent for every session) or "resolveAgent" (an agent per agentKey), but got ${options.agent === undefined ? "neither" : "both"}.`,
    );
  }
  const world = options.world as WorldPort;
  const specVersion = requireFencedWorld(world);
  const ioConfig = {
    blobStore: options.blobStore,
    encryption: options.encryption,
    queueNamespace: options.queueNamespace,
    world,
  };
  const reader = createRunIo(ioConfig, specVersion);
  const prefix = queuePrefixOf(reader.topic);
  const inflight = new Set<Promise<unknown>>();
  let closed = false;
  const base: WorldAgentOptions = {
    ...ioConfig,
    capabilities: options.capabilities ?? { requestInput: true },
    handoverReserveMs: options.handoverReserveMs,
    maxDurationMs: options.maxDurationMs,
    openEventsChannel: options.openEventsChannel,
    runInRequest: options.runInRequest,
    waitUntil(promise) {
      inflight.add(promise);
      void promise.finally(() => inflight.delete(promise));
      options.waitUntil?.(promise);
    },
  };
  const runtimes = new Map<string, Promise<WorldAgentRuntime>>();
  const servesOnly = options.agent !== undefined ? options.agentKey : undefined;

  const readRecord = async (sessionId: string) => {
    const handle = await reader.open(sessionId, false);
    return handle === undefined ? undefined : (await reader.load(handle)).record;
  };

  const runtimeFor = (agentKey: string | undefined, sessionId: string) => {
    const key = agentKey ?? DEFAULT_KEY;
    const cached = runtimes.get(key);
    if (cached !== undefined) return cached;
    const created = (async () => {
      const agent =
        options.agent ??
        (await options.resolveAgent!(sessionId, {
          agentKey,
          record: await readRecord(sessionId).catch(() => undefined),
        }));
      return createWorldAgentRuntime(agent, {
        ...base,
        ...(agentKey !== undefined && { agentKey }),
      });
    })();
    created.catch(() => {
      if (runtimes.get(key) === created) runtimes.delete(key);
    });
    runtimes.set(key, created);
    return created;
  };

  const handleQueueMessage: QueueMessageHandler = async (message, meta) => {
    const input = (message as { readonly input?: unknown } | null)?.input;
    if (!isWakeInput(input)) return undefined;
    if (closed) return { timeoutSeconds: 1 };
    if (servesOnly !== undefined && input.agentKey !== servesOnly) {
      log.warn("dropped a queue wake addressed to an agentKey this runtime does not serve", {
        sessionId: input.sessionId,
      });
      return undefined;
    }
    const runtime = await runtimeFor(input.agentKey, input.sessionId);
    return runtime.handleQueueMessage(message, meta as WorldQueueMeta);
  };

  let httpHandler: ((request: Request) => Promise<Response>) | undefined;

  const self: WorldRuntime = {
    async close() {
      while (inflight.size > 0) await Promise.allSettled(inflight);
      closed = true;
    },

    async handleQueue(request) {
      httpHandler ??= httpQueueHandler(world, prefix, handleQueueMessage);
      return httpHandler(request);
    },

    handleQueueMessage: (message, meta) => handleQueueMessage(message, meta ?? {}),

    async scanDueAlarms(at = Date.now()) {
      const due = new Set<string>();
      for (const id of await scanWorldAlarms(world, reader, at)) {
        const root = rootOf(id);
        if (due.has(root)) continue;
        if (root !== id && isEnded(await readRecord(root).catch(() => undefined))) continue;
        due.add(root);
      }
      return [...due];
    },

    session(sessionId = `session_${crypto.randomUUID()}`, sessionOptions) {
      const agentKey = sessionOptions?.agentKey ?? options.agentKey;
      if (servesOnly !== undefined && agentKey !== servesOnly) {
        throw new WorldAgentKeyMismatchError(sessionId);
      }
      return sessionHandle(sessionId, agentKey, () => runtimeFor(agentKey, sessionId), self);
    },
  };

  routes.set(self, { handleQueueMessage, prefix, world });
  if (options.registerQueueHandler !== false) {
    registerWorldQueueHandler(world, prefix, handleQueueMessage);
  }
  return self;
}

function sessionHandle(
  sessionId: string,
  agentKey: string | undefined,
  runtime: () => Promise<WorldAgentRuntime>,
  owner: WorldRuntime,
): WorldSessionHandle {
  async function* streamOf(id: string, streamOptions?: WorldStreamOptions) {
    const current = await runtime();
    await current.getRecord(id);
    yield* current.stream(id, streamOptions);
  }

  const readerOf = (
    target: { readonly data: { readonly sessionId: string } } | string,
  ): WorldSessionReader => {
    const id = typeof target === "string" ? target : target.data.sessionId;
    return { agent: readerOf, id, stream: (streamOptions) => streamOf(id, streamOptions) };
  };

  const stillRunning = async (current: WorldAgentRuntime): Promise<WorldDeliverResult> => {
    const record = await current.getRecord(sessionId);
    const pending = await current.pending(sessionId);
    return {
      fence: record?.fence ?? 0,
      openInteractionIds: pending.map((entry) => entry.row.interactionId),
      queuedOnly: false,
      sessionId,
      status: "running",
      ...(record?.wakeAt !== undefined && { wakeAt: record.wakeAt }),
    };
  };

  return {
    agent: readerOf,
    ...(agentKey !== undefined && { agentKey }),
    async answer(interactionId, answer, deliverOptions) {
      const current = await runtime();
      const deliveryId = `d_${crypto.randomUUID()}`;
      const responseId = `r_${crypto.randomUUID()}`;
      const found = (await current.pending(sessionId)).find(
        (entry) => entry.row.interactionId === interactionId,
      );
      return (found?.runtime ?? current).deliver(
        found?.sessionId ?? sessionId,
        {
          answers: [
            {
              deliveryId,
              interactionId: found?.targetInteractionId ?? interactionId,
              ...(answer.optionId !== undefined && { optionId: answer.optionId }),
              responseId,
              ...(answer.text !== undefined && { text: answer.text }),
            },
          ],
          deliveries: [{ deliveryId, parts: [] }],
        },
        deliverOptions,
      );
    },
    async cancel() {
      const current = await runtime();
      const result = await current.cancel(sessionId);
      if (await current.stopTasks(sessionId)) return result;
      return { ...(result ?? (await stillRunning(current))), status: "running" };
    },
    clear: async () => (await runtime()).clear(sessionId),
    close() {},
    compact: async (compactOptions) => (await runtime()).compact(sessionId, compactOptions),
    async end(reason) {
      const current = await runtime();
      if (!(await current.stopTasks(sessionId))) return await stillRunning(current);
      const result = await current.end(sessionId, reason);
      await current.stopTasks(sessionId);
      return result;
    },
    history: async () => (await runtime()).history(sessionId),
    pending: async () => (await (await runtime()).pending(sessionId)).map((entry) => entry.row),
    scanDueAlarms: (at) => owner.scanDueAlarms(at),
    send: async (message, sendOptions) =>
      (await runtime()).deliver(
        sessionId,
        { message },
        {
          ...(sendOptions?.abortSignal !== undefined && { abortSignal: sendOptions.abortSignal }),
          ...(sendOptions?.detached === true && { detached: true }),
        },
      ),
    sessionId,
    stream: (streamOptions) => streamOf(sessionId, streamOptions),
    wake: async (wakeOptions) => (await runtime()).wake(sessionId, wakeOptions),
  };
}

function routeOf(name: string, runtime: WorldRuntime | WorldActorRuntime): QueueRoute {
  const known = routes.get(runtime);
  if (known !== undefined) return known;
  if ("queueTopic" in runtime && "world" in runtime) {
    return {
      handleQueueMessage: (message, meta) => runtime.handleQueueMessage(message, meta),
      prefix: queuePrefixOf(runtime.queueTopic),
      world: runtime.world,
    };
  }
  throw new Error(
    `createWorldQueueRouter() agent "${name}" is not a runtime created by createWorldRuntime().`,
  );
}

export function createWorldQueueRouter(
  options: Omit<WorldQueueRouterOptions, "agents"> & {
    readonly agents: Readonly<Record<string, WorldRuntime | WorldActorRuntime>>;
  },
): (request: Request) => Promise<Response> {
  const entries = Object.entries(options.agents).map(([key, runtime]) => ({
    key,
    ...routeOf(key, runtime),
  }));
  const [first] = entries;
  if (first === undefined) throw new Error("createWorldQueueRouter() needs at least one agent.");
  const prefixes = [...new Set(entries.map((entry) => entry.prefix))];
  const prefix = options.prefix ?? first.prefix;
  if (entries.some((entry) => entry.prefix !== prefix)) {
    throw new Error(
      `createWorldQueueRouter() serves one queue prefix, but its agents use ${prefixes.join(", ")}${options.prefix === undefined ? "" : ` and the router was given ${options.prefix}`}. Give every runtime the same queueNamespace, or serve each runtime's handleQueue on its own route.`,
    );
  }
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const dispatch: QueueMessageHandler = async (message, meta) => {
    const input = (message as { readonly input?: unknown } | null)?.input;
    const keyed = isWakeInput(input) && input.agentKey !== undefined;
    const target =
      (keyed ? byKey.get(input.agentKey!) : undefined) ??
      (entries.length === 1 ? first : undefined);
    if (target === undefined) {
      log.warn("dropped a queue wake for an agentKey no router agent serves", {
        sessionId: isWakeInput(input) ? input.sessionId : undefined,
      });
      return undefined;
    }
    return target.handleQueueMessage(message, meta);
  };
  let handler: ((request: Request) => Promise<Response>) | undefined;
  return async (request) => {
    handler ??= httpQueueHandler(first.world, prefix, dispatch);
    return handler(request);
  };
}
