import { composeModelResolver } from "#embed/core-agent.js";
import { SUBAGENT_SESSION_MARKER, withSubagentTasks } from "#embed/core-subagents.js";
import { createImportedHistoryMessages } from "#harness/messages.js";
import { createInitialSessionRecord } from "#hosts/fenced/session-record.js";
import { wrapWorldCipherBlobs, type WorldEncryption } from "#hosts/storage/encryption.js";
import { worldStreamBlobs, type BlobRef, type PlatformBlobStore } from "#hosts/storage/blobs.js";
import { acquireDefaultWorld } from "#hosts/workflow/default-world.js";
import {
  createWorldActorRuntime,
  isWakeInput,
  scanWorldAlarmEntries,
  type WorldActorRuntime,
  type WorldQueueMeta,
} from "#hosts/world/world-actor.js";
import {
  createRunIo,
  httpQueueHandler,
  queuePrefixOf,
  registerWorldQueueHandler,
  requireFencedWorld,
  type QueueMessageHandler,
} from "#hosts/world/world-actor-io.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import {
  createWorldAgentRuntime,
  type WorldAgentOptions,
  type WorldAgentRuntime,
} from "#hosts/world/world-subagents.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { SessionStreamOptions } from "#shared/session.js";
import type { RuntimeBlobBackend, StoredBlobRecord } from "./attachments.js";
import { toCoreAgentInput } from "./blueprint.js";
import { sanitizeMediaType } from "./http-security.js";
import {
  getLoadedAgentInternals,
  registerSessionStrategy,
  type RuntimeBackend,
  type RuntimeLineStreamOptions,
  type RuntimeSessionOpenOptions,
  type StrategyInit,
} from "./internal.js";
import {
  agentIdentity,
  createAgentRuntimeCache,
  createInflightTracker,
  createStrategySessionHandle,
  deliverRuntimeAuthorizationCallback,
  deliverRuntimeStepInput,
  hasRuntimePendingSignIn,
} from "./strategy-shared.js";
import type { EncryptionConfig, RuntimeAgentInput, SessionStrategy } from "./types.js";

/** Structural handle for any Workflow Spec 9 World (`@workflow/world-local`, `@workflow/world-vercel`, `@workflow/world-postgres`, etc.). */
export interface WorldLike {
  readonly specVersion?: number;
  readonly capabilities?: {
    readonly experimental_queueHold?: boolean;
    readonly inBandFence?: boolean;
  };
  readonly events: unknown;
  readonly hooks: unknown;
  readonly runs: unknown;
  readonly steps: unknown;
  readonly streams: unknown;
  queue(...args: never[]): Promise<unknown>;
}

/** Options accepted by `vercel()`. */
export interface VercelStrategyOptions {
  /** Optional custom blob store for spilling binary attachments. Defaults to encrypted `worldStreamBlobs`. */
  readonly blobs?: PlatformBlobStore;
  /** Explicit Workflow World instance. Defaults to Vercel World on Vercel or a cached local World in development. */
  readonly world?: WorldLike;
  /** Local data directory used by the default local World. Defaults to `WORKFLOW_LOCAL_DATA_DIR` or `".eve/world-data"`. */
  readonly dataDir?: string;
  /** Encryption mode (`"auto"`, `"required"`, `"off"`) or explicit key configuration. Defaults to `"auto"`. */
  readonly encryption?: "auto" | "required" | "off" | EncryptionConfig;
  /** Maximum serverless invocation duration in milliseconds before graceful handover. */
  readonly maxDurationMs?: number;
  /** Safety reserve in milliseconds before `maxDurationMs` for graceful handover. */
  readonly handoverReserveMs?: number;
  /** AbortSignal triggering graceful slice-boundary handover (for example on `SIGTERM`). */
  readonly shutdownSignal?: AbortSignal;
  /** Subscription hook registering a graceful shutdown trigger (returns optional unsubscribe). */
  readonly onShutdown?: (notify: () => void) => (() => void) | void;
  /** Optional hard cutoff grace period in milliseconds after shutdown is requested. */
  readonly shutdownGraceMs?: number;
  /** Queue namespace prefix for World wake messages. Defaults to `"eve"`. */
  readonly queueNamespace?: string;
  /**
   * Optional custom HTTP route path for durable queue deliveries (for example `"/api/agent/queue"`).
   * Registers the isolated `__eve_wkf_workflow_` prefix on compatible Worlds so apps using `withWorkflow()`
   * avoid colliding with `/.well-known/workflow/v1/flow`.
   */
  readonly queueRoute?: string;
  /**
   * Consumer group name for Vercel Queue `experimental_hold` requests when subscribing via `vercel.json`
   * `experimentalTriggers`. Defaults to the escaped Next.js App Router pattern for `queueRoute`
   * (for example `"/api/agent/queue"` -> `"app_Sapi_Sagent_Squeue_Sroute_Dts"`).
   */
  readonly queueConsumerGroup?: string;
  /** Run turns inline inside the calling request instead of enqueue-only dispatch. Defaults to `true`. */
  readonly runInRequest?: boolean;
  /** Platform `waitUntil` hook for detached background work. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

function toWorldEncryptionConfig(
  encryption: VercelStrategyOptions["encryption"],
): Pick<WorldAgentOptions, "encryption" | "getEncryptionKeyForRun" | "requireEncryption"> {
  if (encryption === undefined || typeof encryption === "string") {
    return { ...(encryption !== undefined && { encryption }) };
  }
  if (encryption.key !== undefined) {
    const mode: WorldEncryption = {
      key: encryption.key,
      ...(encryption.required !== undefined && { require: encryption.required }),
    };
    return { encryption: mode };
  }
  return {
    ...(encryption.getKey !== undefined && { getEncryptionKeyForRun: encryption.getKey }),
    ...(encryption.required !== undefined && { requireEncryption: encryption.required }),
  };
}

function buildWorldRuntime(
  agentInput: RuntimeAgentInput,
  options: WorldAgentOptions,
  init: StrategyInit,
): WorldAgentRuntime {
  const loaded = getLoadedAgentInternals(agentInput);
  if (loaded !== undefined) {
    const base: WorldActorRuntime = createWorldActorRuntime({
      ...options,
      agent: loaded.sessionAgent,
      hostPorts: init.hostPorts,
      resolveModel: composeModelResolver(loaded.resolveModel, init.resolveModel),
      tools: new Map(),
    });
    return withSubagentTasks(base, {
      now: options.now,
      rootOf: async (id) => id,
      tasksOf: async () => [],
    });
  }
  return createWorldAgentRuntime(
    (init.toCoreAgent ?? toCoreAgentInput)(agentInput, options.agentKey),
    {
      ...options,
      hostPorts: init.hostPorts,
      resolveModel: init.resolveModel,
    },
  );
}

function vercelTriggerConsumerGroup(functionPattern: string): string {
  return functionPattern.replace(/[^A-Za-z0-9-]/g, (ch) =>
    ch === "_" ? "__" : ch === "/" ? "_S" : ch === "." ? "_D" : `_${ch.charCodeAt(0).toString(16)}`,
  );
}

function validateQueueRoute(queueRoute: string | undefined): string | undefined {
  if (queueRoute === undefined) return undefined;
  if (!queueRoute.startsWith("/") || queueRoute.includes("?") || queueRoute.includes("#")) {
    throw new Error(
      `vercel({ queueRoute }) must be an absolute path starting with "/" and containing no query or fragment (received ${JSON.stringify(queueRoute)}).`,
    );
  }
  return queueRoute;
}

/**
 * Serverless Vercel Workflow session strategy backed by `WorldActor`.
 *
 * Defaults to a cached local World in development and Vercel World (with automatic encryption)
 * on Vercel, or accepts any Workflow Spec 9 World instance via `{ world }`.
 */
export function vercel(options: VercelStrategyOptions = {}): SessionStrategy {
  const queueRoute = validateQueueRoute(options.queueRoute);
  return registerSessionStrategy({
    createBackend(init: StrategyInit): RuntimeBackend {
      const inflight = createInflightTracker(options.waitUntil);
      const encryptionConfig = toWorldEncryptionConfig(options.encryption);

      let worldInit:
        | Promise<{
            readonly world: WorldPort;
            readonly specVersion: number;
            readonly prefix: string;
            readonly io: ReturnType<typeof createRunIo>;
            readonly queueHandler: (request: Request) => Promise<Response>;
            readonly release?: () => Promise<void>;
          }>
        | undefined;

      const handleQueueMessage: QueueMessageHandler = async (message, meta) => {
        const input = (message as { readonly input?: unknown } | null)?.input;
        if (!isWakeInput(input)) return undefined;
        const rootId = input.sessionId.split(SUBAGENT_SESSION_MARKER)[0]!;
        let rt: WorldAgentRuntime = await cache.runtimeFor(rootId, input.agentKey);
        for (const step of input.route ?? []) {
          const child = rt.subagent?.(step) as WorldAgentRuntime | undefined;
          if (child === undefined) return undefined;
          rt = child;
        }
        return await rt.handleQueueMessage(message, meta as WorldQueueMeta);
      };

      const ensureWorld = () => {
        worldInit ??= (async () => {
          let resolvedWorld: WorldPort;
          let release: (() => Promise<void>) | undefined;
          if (options.world !== undefined) {
            resolvedWorld = options.world as WorldPort;
          } else {
            const acquired = await acquireDefaultWorld({ dataDir: options.dataDir });
            resolvedWorld = acquired.world;
            release = acquired.release;
          }
          try {
            const specVersion = requireFencedWorld(resolvedWorld);
            const ioConfig = {
              ...encryptionConfig,
              queueNamespace: options.queueNamespace,
              world: resolvedWorld,
            };
            const io = createRunIo(ioConfig, specVersion);
            const prefix = queuePrefixOf(io.topic);
            const queueHandler = httpQueueHandler(resolvedWorld, prefix, handleQueueMessage);
            if (queueRoute !== undefined) {
              resolvedWorld.registerRoute?.(prefix, queueRoute);
            } else {
              registerWorldQueueHandler(resolvedWorld, prefix, handleQueueMessage);
            }
            return { io, prefix, queueHandler, release, specVersion, world: resolvedWorld };
          } catch (error) {
            await release?.().catch(() => undefined);
            throw error;
          }
        })();
        worldInit.catch(() => {
          worldInit = undefined;
        });
        return worldInit;
      };

      const closeAbort = new AbortController();
      const rootOf = (sessionId: string) => sessionId.split(SUBAGENT_SESSION_MARKER)[0]!;

      const cache = createAgentRuntimeCache(init, rootOf, async (resolvedAgent, agentKey) => {
        const { world: resolvedWorld } = await ensureWorld();
        const baseOptions: WorldAgentOptions = {
          ...encryptionConfig,
          ...(agentKey !== undefined && { agentKey }),
          capabilities: init.capabilities,
          ...(init.channelHost !== undefined && { channelHost: init.channelHost }),
          handoverReserveMs: options.handoverReserveMs,
          maxDurationMs: options.maxDurationMs,
          now: init.now,
          onShutdown: options.onShutdown,
          queueConsumerGroup:
            options.queueConsumerGroup ??
            (queueRoute !== undefined
              ? vercelTriggerConsumerGroup(`app${queueRoute.replace(/\/+$/, "")}/route.ts`)
              : undefined),
          queueNamespace: options.queueNamespace,
          runInRequest: options.runInRequest,
          shutdownGraceMs: options.shutdownGraceMs,
          shutdownSignal: options.shutdownSignal,
          waitUntil: (promise) => {
            inflight.track(promise);
          },
          world: resolvedWorld,
        };
        return buildWorldRuntime(resolvedAgent, baseOptions, init);
      });

      const waitForSession = async (
        rt: WorldAgentRuntime,
        sessionId: string,
        signal: AbortSignal | undefined,
      ): Promise<boolean> => {
        while (!signal?.aborted && !closeAbort.signal.aborted) {
          if ((await rt.runIdOf(sessionId)) !== undefined) return true;
          await new Promise<void>((resolve) => {
            const finish = () => {
              clearTimeout(timer);
              signal?.removeEventListener("abort", finish);
              closeAbort.signal.removeEventListener("abort", finish);
              resolve();
            };
            const timer = setTimeout(finish, 20);
            timer.unref?.();
            signal?.addEventListener("abort", finish, { once: true });
            closeAbort.signal.addEventListener("abort", finish, { once: true });
          });
        }
        return false;
      };

      const openEventStream = (
        sessionId: string,
        streamOptions?: SessionStreamOptions,
        agentKey?: string,
      ): AsyncIterable<SessionStreamEvent> => ({
        async *[Symbol.asyncIterator]() {
          const rt = await cache.runtimeFor(sessionId, agentKey);
          if (streamOptions?.follow !== false) {
            const exists = await waitForSession(rt, sessionId, streamOptions?.signal);
            if (!exists) return;
          }
          yield* rt.stream(sessionId, streamOptions);
        },
      });

      const sessionHandle = (sessionId: string, sessionOptions?: RuntimeSessionOpenOptions) =>
        createStrategySessionHandle({
          afterEnd: (id) => cache.forget(id),
          fallbackStartIndex: async () => 0,
          openStream: openEventStream,
          rememberAgentKey: cache.rememberAgentKey,
          runtimeFor: cache.runtimeFor,
          sessionId,
          sessionOptions,
          startIndexForControl: async (id, rt) => (await rt.getRecord(id))?.nextLineSeq ?? 0,
          track: inflight.track,
        });

      const blobBackend: RuntimeBlobBackend = {
        async get({ blobId, ref, sessionId }) {
          const { io, world: resolvedWorld } = await ensureWorld();
          const handle = await io.open(sessionId, false);
          if (handle === undefined) return undefined;
          const metaEntry = await handle.chunks.get(`blobmeta:${blobId}`).catch(() => undefined);
          if (metaEntry === undefined) return undefined;
          const record = JSON.parse(metaEntry.value) as StoredBlobRecord;
          if (ref !== undefined && (ref.sha256 !== record.sha256 || ref.bytes !== record.bytes)) {
            return undefined;
          }
          const verifiedRef: BlobRef = {
            bytes: record.bytes,
            id: record.blobId,
            sha256: record.sha256,
          };
          const store =
            options.blobs !== undefined
              ? wrapWorldCipherBlobs(options.blobs, handle.cipher)
              : worldStreamBlobs(resolvedWorld, handle.cipher);
          try {
            const bytes = await store.get(verifiedRef, {
              context: "attachment",
              runId: handle.runId,
              sessionId,
            });
            return { bytes, record };
          } catch {
            return undefined;
          }
        },
        async put({ bytes, filename, mediaType, sessionId }) {
          const safeMediaType = sanitizeMediaType(mediaType);
          const { io, world: resolvedWorld } = await ensureWorld();
          const handle = await io.open(sessionId, true);
          if (handle === undefined) {
            throw new Error(`Could not open World run for session "${sessionId}".`);
          }
          const store =
            options.blobs !== undefined
              ? wrapWorldCipherBlobs(options.blobs, handle.cipher)
              : worldStreamBlobs(resolvedWorld, handle.cipher);
          const ref = await store.put(bytes, {
            context: "attachment",
            runId: handle.runId,
            sessionId,
          });
          const record: StoredBlobRecord = {
            blobId: ref.id,
            bytes: ref.bytes,
            ...(filename !== undefined && filename.length > 0 && { filename }),
            mediaType: safeMediaType,
            sha256: ref.sha256,
          };
          const metaKey = `blobmeta:${ref.id}`;
          if (
            options.blobs === undefined ||
            (await handle.chunks.get(metaKey).catch(() => undefined)) === undefined
          ) {
            await handle.chunks.cas(metaKey, null, JSON.stringify(record));
          }
          return record;
        },
      };

      const readRecord = async (sid: string) => {
        const { io } = await ensureWorld();
        const handle = await io.open(sid, false);
        if (handle === undefined) return undefined;
        return (await io.load(handle)).record;
      };

      return {
        blobs: blobBackend,
        ...(init.channels !== undefined && { channels: init.channels }),
        async close() {
          closeAbort.abort();
          await inflight.allSettled();
          cache.clear();
          const pending = worldInit;
          worldInit = undefined;
          if (pending !== undefined) {
            const resolved = await pending.catch(() => undefined);
            await resolved?.release?.();
          }
        },
        deliverAuthorizationCallback: (sessionId, callback, deliverOptions) =>
          deliverRuntimeAuthorizationCallback({
            callback,
            deliverOptions,
            runtimeFor: cache.runtimeFor,
            sessionId,
            track: inflight.track,
          }),
        deliverStepInput: (sessionId, stepInput) =>
          deliverRuntimeStepInput({
            input: stepInput,
            runtimeFor: cache.runtimeFor,
            sessionId,
            streamEvents: openEventStream,
            track: inflight.track,
          }),
        readRecord,
        async seedHistory(sessionId, history, channel) {
          const imported = history.length > 0 ? createImportedHistoryMessages(history) : [];
          const { io } = await ensureWorld();
          const handle = (await io.open(sessionId, true))!;
          const outcome = await io.cas(handle, (existing) =>
            existing !== undefined
              ? { kind: "done", result: false }
              : {
                  kind: "write",
                  record: {
                    ...createInitialSessionRecord(sessionId, init.now()),
                    ...(channel !== undefined && { channel }),
                    ...(imported.length > 0 && { historyTail: imported }),
                  },
                  result: true,
                },
          );
          return outcome.result;
        },
        async handleQueueRequest(request) {
          const { queueHandler } = await ensureWorld();
          return await queueHandler(request);
        },
        hasPendingSignIn: (sessionId, connectionName, attemptId) =>
          hasRuntimePendingSignIn({
            attemptId,
            connectionName,
            readRecord,
            runtimeFor: cache.runtimeFor,
            sessionId,
          }),
        async info() {
          return agentIdentity(init.agent);
        },
        async prewarm(sessionId) {
          await cache.runtimeFor(sessionId);
          return { sessionId };
        },
        readStream: openEventStream,
        session: sessionHandle,
        streamLines(sessionId: string, streamOptions?: RuntimeLineStreamOptions) {
          return {
            async *[Symbol.asyncIterator]() {
              const rt = await cache.runtimeFor(sessionId);
              if (streamOptions?.follow !== false) {
                const exists = await waitForSession(rt, sessionId, streamOptions?.signal);
                if (!exists) return;
              }
              yield* rt.lines(sessionId, {
                follow: streamOptions?.follow,
                signal: streamOptions?.signal,
                startIndex: streamOptions?.startIndex,
              });
            },
          };
        },
        async wakeDueSessions() {
          const { io, world: resolvedWorld } = await ensureWorld();
          const due = await scanWorldAlarmEntries(resolvedWorld, io, init.now());
          const roots = new Map<string, string | undefined>();
          for (const entry of due) {
            const root = rootOf(entry.sessionId);
            if (!roots.has(root)) roots.set(root, entry.agentKey);
          }
          const woken: string[] = [];
          for (const [id, entryAgentKey] of roots) {
            try {
              const rt = await cache.runtimeFor(id, entryAgentKey);
              await rt.wake(id);
              woken.push(id);
            } catch {
              continue;
            }
          }
          return woken;
        },
      };
    },
    kind: "vercel",
  });
}
