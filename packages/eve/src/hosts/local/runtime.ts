import { buildConversationContext } from "#channel/conversation-context.js";
import type {
  DeliverHookPayload,
  LineStreamOptions,
  RunHandle,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
  SessionStreamOptions,
} from "#channel/types.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import { mcpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { ContextContainer } from "#context/container.js";
import { ConversationContextKey } from "#context/conversation-context.js";
import { AuthKey, ChannelInstrumentationKey, ParentTraceContextKey } from "#context/keys.js";
import { forgetSessionLive } from "#definitions/cached-slot.js";
import {
  registerHost,
  registerInProcessRemoteBinding,
  registerInProcessRun,
  registerSessionLineStore,
  resumeRoutedHook,
  resumeRoutedSessionInbox,
  type DurableHost,
  type SignInCallbacks,
} from "#execution/hosts.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
import type { SessionRuntimeConfig } from "#execution/initial-entry.js";
import { scopeContinuationToken } from "#execution/request-agent.js";
import { identifyCommand, inactiveCommandResult } from "#execution/session-commands.js";
import {
  holdSessionAgent,
  resolveHeldSessionAgent,
  type SessionAgent,
} from "#execution/session/session-agent.js";
import { readBundledCompiledArtifacts } from "#execution/session/runtime-artifacts-source.js";
import { createStoredLineStore, type StoredLineStore } from "#hosts/fenced/session-lines.js";
import type { SessionStorage } from "#hosts/fenced/storage.js";
import {
  createHostedWorldActorRuntime,
  type HostedWorldActorRuntime,
} from "#hosts/world/hosted-runtime.js";
import { createMemoryWorld, type MemoryWorld } from "#hosts/world/memory-world.js";
import { isWakeInput } from "#hosts/world/world-actor.js";
import {
  ALIAS_TOKEN_PREFIX,
  parseStreamEntry,
  queuePrefixOf,
  registerWorldQueueHandler,
  unwrapSingleFrame,
} from "#hosts/world/world-actor-io.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import { initializeSessionInstrumentation } from "#instrumentation/runtime.js";
import { resolveInstrumentationEnvironment } from "#internal/application/dev-environment.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import { createEventReader } from "#protocol/session-lines.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import type { JsonObject } from "#shared/json.js";
import { isHookNotFound } from "#shared/run-errors.js";
import {
  isSessionCommandHookToken,
  logicalSessionInboxToken,
} from "#shared/session-inbox-address.js";
import { createUlid } from "#shared/ulid.js";
import { createActorMailbox, createActorTimers, type DeliveryScheduler } from "./actor.js";
import { createInProcessRuns, type WorkflowFunction } from "./runs.js";
import { createInProcessToolStubs } from "./tool-stubs.js";

export interface StepHost {
  cross<T>(value: T): Promise<T>;
  attempt(): number | undefined;
  readonly deliveries?: DeliveryScheduler;
}

export interface LocalAgentRevision {
  readonly agent: SessionAgent;
  readonly revision: string;
}

export interface LocalRuntimeOptions {
  readonly agentSource?: () => LocalAgentRevision;
  readonly callbackBaseUrl?: string;
  readonly disposeGraceMs?: number;
  readonly now?: () => number;
  readonly storage?: SessionStorage;
  readonly stepHost?: StepHost;
}

export interface LocalRuntime extends Runtime {
  settled(sessionId: string): Promise<void>;
  holds(token: string): boolean;
  stepsRunning(sessionId: string): number;
  idle(): Promise<void>;
  registerWorkflow(workflowId: string, body: WorkflowFunction): void;
  dispose(): Promise<void>;
}

const SESSION_COMMAND_PREFIX = "eve:session:";
const SESSION_COMMAND_SUFFIX = ":inbox";
const utf8 = new TextEncoder();
const textDecoder = new TextDecoder();

const unavailable = (what: string): never => {
  throw new Error(
    `${what} needs a deployment, which an in-process session doesn't have. Run the agent with \`eve dev\` or deploy it.`,
  );
};

const deliverRouted: DurableHost["deliver"] = async (to, payload) => {
  if ("hook" in to) return await resumeRoutedHook(to.hook, payload);
  if ("session" in to)
    return await resumeRoutedSessionInbox(to.session, payload as DeliverHookPayload);
  await resumeRoutedHook(to.signIn, payload).catch((e) => {
    if (!isHookNotFound(e)) throw e;
  });
};

async function* iterJsonLines(
  readable: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<string> {
  const reader = readable.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal?.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line.length > 0) yield line;
      }
    }
    const tail = (buffer + decoder.decode()).trim();
    if (tail.length > 0 && !signal?.aborted) yield tail;
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function readStoredLines<T>(
  store: StoredLineStore,
  sessionId: string,
  opts: LineStreamOptions | SessionStreamOptions | undefined,
  createEmit: () => (parsed: unknown, seq: number, enqueue: (value: T) => void) => void,
): ReadableStream<T> {
  const follow = opts?.follow !== false;
  const startIndex = opts?.startIndex ?? 0;
  const signal = opts?.signal;
  const tailIndex = opts !== undefined && "tailIndex" in opts ? opts.tailIndex : undefined;
  return new ReadableStream<T>({
    async start(controller) {
      const tail = follow
        ? undefined
        : tailIndex !== undefined
          ? await tailIndex
          : await store.tail(sessionId);
      if (tail !== undefined && (tail < 0 || startIndex > tail)) {
        controller.close();
        return;
      }
      const emit = createEmit();
      const enqueue = (value: T) => controller.enqueue(value);
      let index = startIndex;
      try {
        for await (const raw of iterJsonLines(store.readable(sessionId, startIndex), signal)) {
          if (signal?.aborted) break;
          const seq = index;
          index += 1;
          emit(JSON.parse(raw), seq, enqueue);
          if (tail !== undefined && seq >= tail) break;
        }
        controller.close();
      } catch (error) {
        if (!signal?.aborted) controller.error(error);
        else controller.close();
      }
    },
  });
}

function streamExpiredError(sessionId: string): Error {
  return Object.assign(new Error(`Session "${sessionId}" has expired.`), {
    name: "StreamExpiredError",
  });
}

function readHeldAgent(id: string, fallback: SessionAgent): SessionAgent {
  try {
    return resolveHeldSessionAgent(id);
  } catch {
    return fallback;
  }
}

function isZeroRetentionSession(agent: SessionAgent | undefined, input: RunInput): boolean {
  if (agent?.settings.retention === 0) return true;
  if (agent?.settings.retention === "default") return false;
  const ctx = new ContextContainer();
  ctx.set(AuthKey, input.auth);
  ctx.set(
    ConversationContextKey,
    buildConversationContext(input, resolveInstrumentationEnvironment()),
  );
  if (input.channelMetadata !== undefined) {
    ctx.set(ChannelInstrumentationKey, input.channelMetadata);
  }
  if (input.parentTraceContext !== undefined) {
    ctx.set(ParentTraceContextKey, input.parentTraceContext);
  }
  const decision = initializeSessionInstrumentation({
    agentName: agent?.id ?? "agent",
    ctx,
  });
  return !(decision.action === "record" && decision.recordInputs && decision.recordOutputs);
}

function wrapLocalWorld(
  baseWorld: MemoryWorld,
  store: StoredLineStore | undefined,
  zeroRetentionRuns: Set<string>,
  expiredRuns: Set<string>,
  scheduleExpire: (runId: string) => void,
): WorldPort {
  const mirroredSeq = new Map<string, number>();
  const mirrorQueue = new Map<string, Promise<void>>();
  const serialize = (runId: string, fn: () => Promise<void>): Promise<void> => {
    const prev = mirrorQueue.get(runId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tracked = next.catch(() => undefined);
    mirrorQueue.set(runId, tracked);
    void tracked.finally(() => {
      if (mirrorQueue.get(runId) === tracked) mirrorQueue.delete(runId);
    });
    return next;
  };
  const mirrorChunks = (runId: string, name: string, chunks: readonly Uint8Array[]) => {
    if (store === undefined || name !== `strm_${runId.slice("wrun_".length)}_eve`) {
      return Promise.resolve();
    }
    return serialize(runId, async () => {
      let nextSeq = mirroredSeq.get(runId) ?? 0;
      for (const chunk of chunks) {
        const raw = textDecoder.decode(unwrapSingleFrame(chunk));
        const entry = parseStreamEntry(raw);
        if (entry?.kind === "line" && entry.seq >= nextSeq) {
          nextSeq = entry.seq + 1;
          await store.append(runId, utf8.encode(`${entry.json}\n`));
        } else if (entry?.kind === "oob") {
          await store.append(runId, utf8.encode(`${entry.json}\n`));
        }
      }
      mirroredSeq.set(runId, nextSeq);
    });
  };
  return {
    ...baseWorld,
    streams: {
      ...baseWorld.streams,
      async close(runId, name) {
        await baseWorld.streams.close(runId, name);
        if (name !== `strm_${runId.slice("wrun_".length)}_eve`) return;
        const shouldExpire = zeroRetentionRuns.delete(runId);
        if (store !== undefined) {
          await serialize(runId, async () => {
            await store.close(runId);
            mirroredSeq.delete(runId);
          });
        }
        if (shouldExpire) {
          scheduleExpire(runId);
        }
      },
      async get(runId, name, opts) {
        if (expiredRuns.has(runId)) throw streamExpiredError(runId);
        return await baseWorld.streams.get(runId, name, opts);
      },
      async getChunks(runId, name, opts) {
        if (expiredRuns.has(runId)) throw streamExpiredError(runId);
        return await baseWorld.streams.getChunks(runId, name, opts);
      },
      async getInfo(runId, name) {
        if (expiredRuns.has(runId)) throw streamExpiredError(runId);
        return await baseWorld.streams.getInfo(runId, name);
      },
      async write(runId, name, chunk) {
        await baseWorld.streams.write(runId, name, chunk);
        await mirrorChunks(runId, name, [chunk]);
      },
      async writeMulti(runId, name, chunks) {
        await baseWorld.streams.writeMulti!(runId, name, chunks);
        await mirrorChunks(runId, name, chunks);
      },
    },
  };
}

export function createLocalRuntime(
  config: SessionRuntimeConfig,
  options: LocalRuntimeOptions = {},
): LocalRuntime {
  const { stepHost } = options;
  const now = options.now ?? Date.now;
  const cross = stepHost?.cross ?? (async <T>(value: T) => value);
  const callbackBaseUrl = options.callbackBaseUrl?.replace(/\/$/, "");
  const signInCallbacks: SignInCallbacks | undefined =
    callbackBaseUrl === undefined ? undefined : { callbackBaseUrl, deliver: deliverRouted };
  const releases: (() => void)[] = [];
  const allHosted = new Set<HostedWorldActorRuntime>();
  const sessionOwnerHosted = new Map<string, () => HostedWorldActorRuntime>();
  const sessionOwnerLocal = new Map<string, LocalRuntime>();
  const zeroRetentionRuns = new Set<string>();
  const expiredRuns = new Set<string>();
  const storedLines =
    options.storage !== undefined ? createStoredLineStore(options.storage) : undefined;
  const instanceId = createUlid().toLowerCase();
  let namespaceCounter = 0;
  let disposed = false;
  let disposePromise: Promise<void> | undefined;

  let memoryLineStore!: SessionLineStore;
  const baseWorld = createMemoryWorld({
    now,
    onRunCreated: (run) => {
      if (run.attributes?.["$retention"] === "0") {
        zeroRetentionRuns.add(run.runId);
      }
      const createdAt = new Date(now());
      releases.push(
        registerInProcessRun(run.runId, () => {
          const status = baseWorld.runStatus(run.runId);
          return {
            attributes: run.attributes ?? {},
            createdAt,
            runId: run.runId,
            status: status === "completed" || status === "failed" ? "completed" : "running",
          };
        }),
      );
      releases.push(registerSessionLineStore(run.runId, memoryLineStore));
    },
  });
  const ownerLocalFor = (sessionId: string) => sessionOwnerLocal.get(sessionId) ?? rootRuntime;
  memoryLineStore = {
    async assertReadable(sessionId) {
      if (expiredRuns.has(sessionId)) throw streamExpiredError(sessionId);
      if (baseWorld.runStatus(sessionId) !== undefined) return;
      if (storedLines !== undefined && (await storedLines.has(sessionId))) return;
      throw Object.assign(new Error(`Session "${sessionId}" not found.`), {
        name: "WorkflowRunNotFoundError",
      });
    },
    readable(sessionId, startIndex) {
      let innerReader: ReadableStreamDefaultReader<unknown> | undefined;
      return new ReadableStream<Uint8Array>({
        async cancel(reason) {
          await innerReader?.cancel(reason).catch(() => undefined);
        },
        async start(controller) {
          try {
            const encoder = new TextEncoder();
            const stream = await ownerLocalFor(sessionId).getLineStream(sessionId, {
              follow: true,
              ...(startIndex !== undefined && { startIndex }),
            });
            innerReader = stream.getReader();
            while (true) {
              const { done, value } = await innerReader.read();
              if (done) break;
              controller.enqueue(encoder.encode(`${JSON.stringify(value)}\n`));
            }
            controller.close();
          } catch (error) {
            controller.error(error);
          }
        },
      });
    },
    async streamVersion(sessionId) {
      return await ownerLocalFor(sessionId).getStreamVersion?.(sessionId);
    },
    async tail(sessionId) {
      return await ownerLocalFor(sessionId).getStreamTailIndex(sessionId);
    },
    async tailInfo(sessionId) {
      const rt = ownerLocalFor(sessionId);
      if (rt.getStreamTailInfo !== undefined) return await rt.getStreamTailInfo(sessionId);
      return { tailIndex: await rt.getStreamTailIndex(sessionId) };
    },
  };
  const runMailbox = createActorMailbox({ cross, deliveries: stepHost?.deliveries });
  const runTimers = createActorTimers(now);
  const expirations = new Map<string, () => Promise<void>>();
  const expireSoon = (sessionId: string) => {
    let inFlight: Promise<void> | undefined;
    const expire = () =>
      (inFlight ??= Promise.resolve()
        .then(async () => {
          expiredRuns.add(sessionId);
          if (storedLines !== undefined) await storedLines.expire(sessionId);
        })
        .then(
          () => void expirations.delete(sessionId),
          (error: unknown) => {
            inFlight = undefined;
            throw error;
          },
        ));
    expirations.set(sessionId, expire);
    runTimers.schedule(now() + 50, () => void expire().catch(() => undefined));
  };
  const world: WorldPort = wrapLocalWorld(
    baseWorld,
    storedLines,
    zeroRetentionRuns,
    expiredRuns,
    expireSoon,
  );
  const toolStubs = createInProcessToolStubs();
  const runtimes = new Map<string, LocalRuntime>();
  const agentRuntimes = new WeakMap<SessionAgent, LocalRuntime>();
  let rootRuntime!: LocalRuntime;

  const dispatchAnySession: Runtime["dispatchSession"] = (input) =>
    (sessionOwnerLocal.get(input.sessionId) ?? rootRuntime).dispatchSession(input);

  const runs = createInProcessRuns({
    callbackBaseUrl,
    cross,
    dispatchSession: dispatchAnySession,
    mailbox: runMailbox,
    runtimeFor: (child) => runtimeFor(child),
    timers: runTimers,
    toolStubs,
  });

  const recordRemoteBinding =
    callbackBaseUrl === undefined
      ? async () => unavailable("A remote agent")
      : async (parentId: string, binding: JsonObject) => {
          const childSessionId = binding.childSessionId;
          if (typeof childSessionId === "string") {
            registerInProcessRemoteBinding(parentId, childSessionId, binding);
          }
        };

  const idle = async (): Promise<void> => {
    for (let quiet = 0; quiet < 3;) {
      await stepHost?.deliveries?.heard();
      await Promise.all([...allHosted].map((rt) => rt.idle()));
      await baseWorld.idle();
      const anyRunning = [...allHosted].some((rt) =>
        baseWorld.listActiveRunIds().some((id) => rt.stepsRunning(id) > 0),
      );
      quiet = anyRunning ? 0 : quiet + 1;
    }
  };

  releases.push(
    registerHost({
      cancelRun: runs.cancelRun,
      async deliver(token, payload) {
        const direct = await runMailbox.deliver(token, payload);
        if (direct !== undefined) return direct.kind;
        const logical = logicalSessionInboxToken(token);
        if (logical === undefined) return undefined;
        const dispatchPayload = async (sessionId: string): Promise<"delivered" | "gone"> => {
          if (
            typeof payload === "object" &&
            payload !== null &&
            (payload as { readonly kind?: unknown }).kind === "deliver"
          ) {
            const deliver = payload as DeliverHookPayload;
            const payloads = deliver.payloads.length > 0 ? deliver.payloads : [{}];
            for (let i = 0; i < payloads.length; i += 1) {
              const meta = deliver.deliveryMetadata?.[i];
              const result = await dispatchAnySession({
                command: {
                  ...(deliver.auth !== undefined && { auth: deliver.auth }),
                  ...(deliver.caller !== undefined && { caller: deliver.caller }),
                  ...(meta !== undefined && {
                    delivery: {
                      channelKind: meta.channelKind,
                      channelName: meta.channelName,
                      deliveryId: meta.deliveryId,
                    },
                  }),
                  ...(deliver.idempotencyKey !== undefined &&
                    i === 0 && { idempotencyKey: deliver.idempotencyKey }),
                  kind: "send",
                  payload: payloads[i]!,
                  ...(deliver.principalPolicy !== undefined && {
                    principalPolicy: deliver.principalPolicy,
                  }),
                  ...(deliver.preserveAuthAttributes !== undefined && {
                    preserveAuthAttributes: deliver.preserveAuthAttributes,
                  }),
                  ...(deliver.reply !== undefined && { reply: deliver.reply }),
                  ...(deliver.schedule !== undefined && { schedule: deliver.schedule }),
                  ...(deliver.steeredBy !== undefined && { steeredBy: deliver.steeredBy }),
                  ...(deliver.turnPolicy !== undefined && { turnPolicy: deliver.turnPolicy }),
                },
                sessionId,
              });
              if (result.status !== "accepted") return "gone";
            }
            return "delivered";
          }
          const result = await dispatchAnySession({
            command: payload as SessionCommand,
            sessionId,
          });
          return result.status === "accepted" ? "delivered" : "gone";
        };
        if (isSessionCommandHookToken(logical)) {
          if (
            typeof payload === "object" &&
            payload !== null &&
            (payload as { readonly kind?: unknown }).kind === "authorization-callback"
          ) {
            return undefined;
          }
          const sessionId = logical.slice(
            SESSION_COMMAND_PREFIX.length,
            logical.length - SESSION_COMMAND_SUFFIX.length,
          );
          if (baseWorld.runStatus(sessionId) === undefined) return undefined;
          return await dispatchPayload(sessionId);
        }
        const rootAgentId = config.compiledArtifactsSource?.agentId;
        const directAlias = `${ALIAS_TOKEN_PREFIX}${logical}`;
        const scopedAlias =
          rootAgentId !== undefined
            ? `${ALIAS_TOKEN_PREFIX}${scopeContinuationToken(logical, rootAgentId)}`
            : undefined;
        const matchedAlias = baseWorld.hasHook(directAlias)
          ? directAlias
          : scopedAlias !== undefined && baseWorld.hasHook(scopedAlias)
            ? scopedAlias
            : undefined;
        if (matchedAlias !== undefined) {
          const hook = await baseWorld.hooks.getByToken(matchedAlias).catch(() => undefined);
          if (hook === undefined) return "gone";
          return await dispatchPayload(hook.runId);
        }
        return undefined;
      },
      runEnded: runs.runEnded,
      signInCallbacks: (sessionId) => {
        const status = baseWorld.runStatus(sessionId);
        return status !== undefined && status !== "completed" && status !== "failed"
          ? signInCallbacks
          : undefined;
      },
      ...(stepHost !== undefined && { stepAttempt: () => stepHost.attempt() }),
    }),
  );

  const dispose = (): Promise<void> => {
    disposePromise ??= (async () => {
      disposed = true;
      await runs.stopAll("The in-process host is stopping.");
      runMailbox.closeAll();
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        idle().then(() => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), options.disposeGraceMs ?? 5_000);
          timer.unref?.();
        }),
      ]).finally(() => clearTimeout(timer));

      const activeIds = baseWorld.listActiveRunIds();
      await Promise.all(
        activeIds.map((id) =>
          (sessionOwnerHosted.get(id)?.() ?? [...allHosted][0])
            ?.endSession(id, "in-process-dispose")
            .catch(() => undefined),
        ),
      );
      await Promise.all([...allHosted].map((rt) => rt.close().catch(() => undefined)));
      await baseWorld.close();
      try {
        if (zeroRetentionRuns.size > 0) {
          for (const id of zeroRetentionRuns) expiredRuns.add(id);
          if (storedLines !== undefined) {
            await Promise.all([...zeroRetentionRuns].map((id) => storedLines.expire(id)));
          }
          zeroRetentionRuns.clear();
        }
        await Promise.all([...expirations.values()].map((expire) => expire()));
      } finally {
        runTimers.dispose();
        for (const release of releases.splice(0)) release();
        await mcpClientPool.closeIdle();
        sandboxConnectionPool.clear();
        mcpToolCatalogCache.clear();
      }
    })();
    return disposePromise;
  };

  const buildRuntime = (cfg: SessionRuntimeConfig): LocalRuntime => {
    const heldRevisions = new WeakMap<SessionAgent, string>();
    let heldRevisionSeq = 0;
    const heldRevisionOf = (agent: SessionAgent): string => {
      let rev = heldRevisions.get(agent);
      if (rev === undefined) {
        rev = `held:${heldRevisionSeq++}`;
        heldRevisions.set(agent, rev);
      }
      return rev;
    };
    const initialRuntimeRef =
      cfg === config && options.agentSource === undefined && cfg.agent?.reference.kind === "runtime"
        ? { agent: cfg.agent, id: cfg.agent.reference.id }
        : undefined;
    const effectiveAgentSource: (() => LocalAgentRevision) | undefined =
      cfg !== config
        ? undefined
        : options.agentSource !== undefined
          ? options.agentSource
          : initialRuntimeRef !== undefined
            ? () => {
                const currentAgent = readHeldAgent(initialRuntimeRef.id, initialRuntimeRef.agent);
                return { agent: currentAgent, revision: heldRevisionOf(currentAgent) };
              }
            : undefined;
    const usesAgentSource = effectiveAgentSource !== undefined;
    if (cfg.agent?.reference.kind === "runtime") releases.push(holdSessionAgent(cfg.agent));
    const agentId = cfg.compiledArtifactsSource?.agentId;
    const queueNamespace = `local-${instanceId}-${namespaceCounter++}`;

    const createHosted = (
      hostedConfig: SessionRuntimeConfig,
      extra: {
        readonly autoRegisterQueueHandler?: boolean;
        readonly codeRevision?: string;
        readonly observedRevision?: () => string | undefined;
        readonly onCodeUpgraded?: (sessionId: string, targetRevision: string) => void;
      } = {},
    ): HostedWorldActorRuntime => {
      const sourceOptions =
        hostedConfig.agent !== undefined
          ? { agent: hostedConfig.agent }
          : {
              compiledArtifactsSource: hostedConfig.compiledArtifactsSource,
              ...(hostedConfig.nodeId !== undefined && { nodeId: hostedConfig.nodeId }),
            };
      const rt = createHostedWorldActorRuntime({
        ...sourceOptions,
        ...(hostedConfig.agentSessionRuntimeOverrides !== undefined && {
          agentSessionRuntimeOverrides: hostedConfig.agentSessionRuntimeOverrides,
        }),
        ...(hostedConfig.dynamicSubagentAgentConfig !== undefined && {
          dynamicSubagentAgentConfig: hostedConfig.dynamicSubagentAgentConfig,
        }),
        ...(callbackBaseUrl !== undefined && { callbackBaseUrl }),
        ...(extra.autoRegisterQueueHandler !== undefined && {
          autoRegisterQueueHandler: extra.autoRegisterQueueHandler,
        }),
        ...(extra.codeRevision !== undefined && { codeRevision: extra.codeRevision }),
        ...(process.env.EVE_DEFINITIONS_COLD === "1" && { maxStepsPerSlice: 1 }),
        ...(extra.observedRevision !== undefined && { observedRevision: extra.observedRevision }),
        ...(extra.onCodeUpgraded !== undefined && { onCodeUpgraded: extra.onCodeUpgraded }),
        now,
        queueNamespace,
        recordRemoteBinding,
        startWorkflowToolRun: runs.startRun,
        toolStubHost: toolStubs,
        world,
      });
      allHosted.add(rt);
      return rt;
    };

    const revisionRuntimes = new Map<string, HostedWorldActorRuntime>();
    const sessionRevision = new Map<string, string>();
    let staticHosted: HostedWorldActorRuntime | undefined;
    let staticBundledArtifacts: unknown;
    const isBundled = !usesAgentSource && cfg.compiledArtifactsSource?.kind === "bundled";

    const ensureRevisionRuntime = (rev: LocalAgentRevision): HostedWorldActorRuntime => {
      let rt = revisionRuntimes.get(rev.revision);
      if (rt === undefined) {
        const revRef = rev.agent.reference;
        if (
          revRef.kind === "runtime" &&
          (options.agentSource !== undefined || readHeldAgent(revRef.id, rev.agent) === rev.agent)
        ) {
          releases.push(holdSessionAgent(rev.agent));
        }
        rt = createHosted(
          {
            agent: rev.agent,
            ...(cfg.agentSessionRuntimeOverrides !== undefined && {
              agentSessionRuntimeOverrides: cfg.agentSessionRuntimeOverrides,
            }),
            ...(cfg.dynamicSubagentAgentConfig !== undefined && {
              dynamicSubagentAgentConfig: cfg.dynamicSubagentAgentConfig,
            }),
          },
          {
            autoRegisterQueueHandler: false,
            codeRevision: rev.revision,
            observedRevision: () => effectiveAgentSource!().revision,
            onCodeUpgraded: (sessionId, targetRevision) => {
              sessionRevision.set(sessionId, targetRevision);
              forgetSessionLive(sessionId);
              ensureRevisionRuntime(effectiveAgentSource!());
            },
          },
        );
        revisionRuntimes.set(rev.revision, rt);
      }
      return rt;
    };

    if (usesAgentSource) {
      const topicPrefix = queuePrefixOf(`__${queueNamespace}_wkf_workflow_session`);
      registerWorldQueueHandler(world, topicPrefix, async (message, meta) => {
        const input = (message as { readonly input?: unknown } | null)?.input;
        const sessionId = isWakeInput(input) ? input.sessionId : undefined;
        const rev = sessionId !== undefined ? sessionRevision.get(sessionId) : undefined;
        const target =
          (rev !== undefined ? revisionRuntimes.get(rev) : undefined) ??
          (effectiveAgentSource !== undefined
            ? ensureRevisionRuntime(effectiveAgentSource())
            : undefined);
        if (target === undefined) return undefined;
        return await target.handleQueueMessage(message, meta);
      });
    }

    const syncBundledHosted = (): HostedWorldActorRuntime => {
      const currentArtifacts = readBundledCompiledArtifacts();
      if (staticHosted === undefined || currentArtifacts !== staticBundledArtifacts) {
        staticBundledArtifacts = currentArtifacts;
        staticHosted = createHosted(cfg);
      }
      return staticHosted;
    };

    const defaultHosted = (): HostedWorldActorRuntime => {
      if (usesAgentSource) return ensureRevisionRuntime(effectiveAgentSource!());
      if (isBundled) return syncBundledHosted();
      staticHosted ??= createHosted(cfg);
      return staticHosted;
    };

    const hostedForSession = (sessionId: string): HostedWorldActorRuntime => {
      if (isBundled) {
        const prev = staticHosted;
        const next = syncBundledHosted();
        if (next !== prev) {
          sessionOwnerHosted.set(sessionId, () => staticHosted!);
          return next;
        }
      }
      const owner = sessionOwnerHosted.get(sessionId);
      if (owner !== undefined) return owner();
      if (usesAgentSource) {
        const rev = sessionRevision.get(sessionId);
        if (rev !== undefined) {
          const found = revisionRuntimes.get(rev);
          if (found !== undefined) return found;
        }
      }
      return defaultHosted();
    };

    const maybeUpgradeBeforeSend = async (sessionId: string): Promise<void> => {
      if (!usesAgentSource) return;
      const pinnedRev = sessionRevision.get(sessionId);
      const latest = effectiveAgentSource!();
      if (pinnedRev === undefined || pinnedRev === latest.revision) return;
      const pinnedRt = revisionRuntimes.get(pinnedRev);
      if (pinnedRt === undefined || pinnedRt.stepsRunning(sessionId) > 0) return;
      const outcome = await pinnedRt.checkCodeUpgrade(sessionId, latest.revision);
      if (outcome === "upgraded") {
        sessionRevision.set(sessionId, latest.revision);
        forgetSessionLive(sessionId);
        ensureRevisionRuntime(latest);
      }
    };

    const hasFallbackStored = async (sessionId: string): Promise<boolean> =>
      !disposed &&
      storedLines !== undefined &&
      baseWorld.runStatus(sessionId) === undefined &&
      (await storedLines.has(sessionId));

    let exposed!: LocalRuntime;
    const baseRuntime: LocalRuntime = {
      async createSession(input: RunInput): Promise<RunHandle> {
        const latest = usesAgentSource ? effectiveAgentSource!() : undefined;
        const rt = latest !== undefined ? ensureRevisionRuntime(latest) : defaultHosted();
        const handle = await rt.createSession(input);
        if (handle.claimedContinuation !== false) {
          if (latest !== undefined) {
            sessionRevision.set(handle.sessionId, latest.revision);
            sessionOwnerHosted.set(handle.sessionId, () => {
              const rev = sessionRevision.get(handle.sessionId);
              return (
                (rev !== undefined ? revisionRuntimes.get(rev) : undefined) ??
                ensureRevisionRuntime(effectiveAgentSource!())
              );
            });
          } else if (isBundled) {
            sessionOwnerHosted.set(handle.sessionId, () => defaultHosted());
          } else {
            sessionOwnerHosted.set(handle.sessionId, () => rt);
          }
          sessionOwnerLocal.set(handle.sessionId, exposed);
          const effectiveAgent = latest?.agent ?? cfg.agent;
          if (isZeroRetentionSession(effectiveAgent, input)) {
            zeroRetentionRuns.add(handle.sessionId);
          }
        }
        return handle;
      },

      async dispatchContinuation(input) {
        const resolved = await defaultHosted().resolveContinuation(input.continuationToken);
        if (resolved === undefined) return inactiveCommandResult(identifyCommand(input.command));
        return await baseRuntime.dispatchSession({
          command: input.command,
          sessionId: resolved.sessionId,
        });
      },

      async dispatchSession(input) {
        if (stepHost?.deliveries !== undefined && input.command.kind !== "reset") {
          const status = baseWorld.runStatus(input.sessionId);
          if (status === undefined || status === "completed" || status === "failed") {
            return inactiveCommandResult(identifyCommand(input.command));
          }
          const command = identifyCommand(input.command);
          const scheduledInput = { ...input, command };
          stepHost.deliveries.arrive(() =>
            (async () => {
              if (command.kind === "send") {
                await maybeUpgradeBeforeSend(input.sessionId);
              }
              await hostedForSession(input.sessionId).dispatchSession(scheduledInput);
            })().catch(() => undefined),
          );
          if (command.kind === "send") {
            return {
              deliveryId: command.delivery?.deliveryId ?? command.idempotencyKey,
              sessionId: input.sessionId,
              status: "accepted",
            } as SessionCommandResult<typeof input.command>;
          }
          const controlDeliveryId =
            "deliveryId" in command && typeof command.deliveryId === "string"
              ? command.deliveryId
              : undefined;
          return {
            ...(controlDeliveryId !== undefined && { deliveryId: controlDeliveryId }),
            sessionId: input.sessionId,
            status: "accepted",
          } as SessionCommandResult<typeof input.command>;
        }
        if (input.command.kind === "send") {
          await maybeUpgradeBeforeSend(input.sessionId);
        }
        return await hostedForSession(input.sessionId).dispatchSession(input);
      },

      async resolveContinuation(token, resolveOptions) {
        return await defaultHosted().resolveContinuation(token, resolveOptions);
      },

      async prewarmSession(sessionId) {
        return await hostedForSession(sessionId).prewarmSession!(sessionId);
      },

      async getEventStream(sessionId, streamOptions) {
        if (expiredRuns.has(sessionId)) throw streamExpiredError(sessionId);
        if (await hasFallbackStored(sessionId)) {
          return readStoredLines<SessionStreamEvent>(storedLines!, sessionId, streamOptions, () => {
            const reader = createEventReader();
            return (parsed, seq, enqueue) => {
              if (isStoredLine(parsed)) {
                for (const event of reader.read(parsed, seq)) enqueue(event);
              }
            };
          });
        }
        return await hostedForSession(sessionId).getEventStream(sessionId, streamOptions);
      },

      async getLineStream(sessionId, streamOptions) {
        if (expiredRuns.has(sessionId)) throw streamExpiredError(sessionId);
        if (await hasFallbackStored(sessionId)) {
          return readStoredLines<unknown>(
            storedLines!,
            sessionId,
            streamOptions,
            () => (parsed, _seq, enqueue) => enqueue(parsed),
          );
        }
        return await hostedForSession(sessionId).getLineStream(sessionId, streamOptions);
      },

      async getStreamTailIndex(sessionId) {
        if (expiredRuns.has(sessionId)) throw streamExpiredError(sessionId);
        if (await hasFallbackStored(sessionId)) {
          return await storedLines!.tail(sessionId);
        }
        return await hostedForSession(sessionId).getStreamTailIndex(sessionId);
      },

      async getStreamTailInfo(sessionId) {
        if (expiredRuns.has(sessionId)) throw streamExpiredError(sessionId);
        if (await hasFallbackStored(sessionId)) {
          return { tailIndex: await storedLines!.tail(sessionId) };
        }
        return await hostedForSession(sessionId).getStreamTailInfo!(sessionId);
      },

      async getStreamVersion(sessionId) {
        return await hostedForSession(sessionId).getStreamVersion!(sessionId);
      },

      async getTurnState(sessionId) {
        return await hostedForSession(sessionId).getTurnState!(sessionId);
      },

      async hasRunnableOwner(sessionId) {
        return await hostedForSession(sessionId).hasRunnableOwner!(sessionId);
      },

      async readChildBinding(sessionId, childSessionId) {
        return await hostedForSession(sessionId).readChildBinding!(sessionId, childSessionId);
      },

      settled: async (sessionId) => {
        if (disposed) {
          await disposePromise;
          return;
        }
        await hostedForSession(sessionId).idle();
        await baseWorld.drain();
      },

      holds: (token) => baseWorld.hasHook(`${ALIAS_TOKEN_PREFIX}${token}`),

      stepsRunning: (sessionId) => hostedForSession(sessionId).stepsRunning(sessionId),

      idle,

      registerWorkflow: runs.registerWorkflow,

      dispose,
    };

    if (agentId === undefined) {
      exposed = baseRuntime;
      return exposed;
    }
    exposed = {
      ...baseRuntime,
      holds: (token) =>
        baseWorld.hasHook(`${ALIAS_TOKEN_PREFIX}${scopeContinuationToken(token, agentId)}`),
    };
    return exposed;
  };

  const runtimeFor = (child: SessionRuntimeConfig): LocalRuntime => {
    if (child.agent !== undefined) {
      if (child.dynamicSubagentAgentConfig || child.agentSessionRuntimeOverrides) {
        return buildRuntime(child);
      }
      let runtime = agentRuntimes.get(child.agent);
      if (runtime === undefined) agentRuntimes.set(child.agent, (runtime = buildRuntime(child)));
      return runtime;
    }
    if (child.dynamicSubagentAgentConfig || child.agentSessionRuntimeOverrides) {
      return buildRuntime(child);
    }
    const key = JSON.stringify(child);
    let runtime = runtimes.get(key);
    if (runtime === undefined) runtimes.set(key, (runtime = buildRuntime(child)));
    return runtime;
  };

  rootRuntime = runtimeFor(config);
  return rootRuntime;
}
