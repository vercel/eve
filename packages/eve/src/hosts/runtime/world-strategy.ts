import { createLogger } from "#context/logging.js";
import { STUB_CONTEXT_KEY } from "#context/key-names.js";
import { EVE_SESSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { withPendingHistory } from "#execution/session/pending-history.js";
import { SUBAGENT_SESSION_MARKER } from "#execution/core/sessions-port.js";
import { createInitialSessionRecord } from "#hosts/fenced/session-record.js";
import { wrapWorldCipherBlobs } from "#hosts/storage/encryption.js";
import { worldStreamBlobs, type BlobRef, type PlatformBlobStore } from "#hosts/storage/blobs.js";
import { acquireDefaultWorld } from "#hosts/workflow/default-world.js";
import {
  isWakeInput,
  scanWorldAlarmEntries,
  type WorldQueueMeta,
} from "#hosts/world/world-actor.js";
import {
  createEventsChannelPool,
  createRunIo,
  httpQueueHandler,
  queuePrefixOf,
  registerWorldQueueHandler,
  requireFencedWorld,
  resolveBareWakeFromRun,
  resolveWorldContinuationSessionId,
  type EventsChannelPool,
  type QueueMessageHandler,
} from "#hosts/world/world-actor-io.js";
import {
  installWorkflowHandoffWorld,
  migrateLegacyWorkflowRunToWorld,
  resumeWorkflowHandoffHook,
} from "#hosts/workflow/world-migration.js";
import type { WorldPort } from "#hosts/world/world-port.js";
import {
  createWorldAgentRuntime,
  type WorldAgentOptions,
  type WorldAgentRuntime,
} from "#hosts/world/world-subagents.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import type { SessionStreamOptions } from "#shared/session.js";
import type { RuntimeBlobBackend, StoredBlobRecord } from "./attachments.js";
import { toCoreAgentInput } from "#lowering/blueprint.js";
import { sanitizeMediaType } from "./http-security.js";
import {
  registerSessionStrategy,
  SessionNotActiveError,
  type ReadRecordOptions,
  type RuntimeBackend,
  type RuntimeLineStreamOptions,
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
  importRuntimePendingHistory,
  runRuntimeControl,
} from "./strategy-shared.js";
import type { RuntimeAgentInput, SessionStrategy } from "./types.js";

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

/** Encryption mode or key configuration accepted by `vercel()`. */
export type VercelEncryptionConfig =
  | "auto"
  | "required"
  | "off"
  | {
      /** 32-byte raw AES/HKDF key material or pre-imported HKDF `CryptoKey`. */
      readonly key: Uint8Array | CryptoKey;
      readonly getKey?: never;
    }
  | {
      readonly key?: never;
      /** Asynchronous per-run 32-byte key resolver. */
      readonly getKey: (id: string) => Promise<Uint8Array | undefined>;
    };

/** Options accepted by `vercel()`. */
export interface VercelStrategyOptions {
  /** Optional custom blob store for spilling binary attachments. Defaults to encrypted `worldStreamBlobs`. */
  readonly blobs?: PlatformBlobStore;
  /** Explicit Workflow World instance. Defaults to Vercel World on Vercel or a cached local World in development. */
  readonly world?: WorldLike;
  /** Local data directory used by the default local World. Defaults to `WORKFLOW_LOCAL_DATA_DIR` or `".eve/world-data"`. */
  readonly dataDir?: string;
  /** Encryption mode (`"auto"`, `"required"`, `"off"`) or explicit key configuration. Defaults to `"auto"`. */
  readonly encryption?: VercelEncryptionConfig;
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
  /** Lazily trigger Workflow → WorldActor handoff when a legacy Workflow session still owns the token/sessionId. */
  readonly lazyWorkflowHandoff?: boolean;
  /** Timeout in ms to wait for a lazy Workflow → WorldActor export to land. Defaults to 15000. */
  readonly lazyWorkflowHandoffTimeoutMs?: number;
  /** Platform `waitUntil` hook for detached background work. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

function toWorldEncryptionConfig(
  encryption: VercelStrategyOptions["encryption"],
): Pick<WorldAgentOptions, "encryption" | "getEncryptionKeyForRun" | "requireEncryption"> {
  if (encryption === undefined) return {};
  if (typeof encryption === "string") {
    if (encryption !== "auto" && encryption !== "required" && encryption !== "off") {
      throw new Error(
        `vercel({ encryption }) mode must be "auto", "required", or "off" (received ${JSON.stringify(encryption)}).`,
      );
    }
    return { encryption };
  }
  if (typeof encryption !== "object" || encryption === null || Array.isArray(encryption)) {
    throw new Error(
      'vercel({ encryption }) must be "auto", "required", "off", `{ key }`, or `{ getKey }`.',
    );
  }
  if (!("required" in encryption)) {
    if (encryption.key != null && encryption.getKey === undefined)
      return { encryption: { key: encryption.key } };
    if (encryption.key === undefined && typeof encryption.getKey === "function")
      return { getEncryptionKeyForRun: encryption.getKey };
  }
  throw new Error("vercel({ encryption }) expects either { key } or { getKey }.");
}

async function buildWorldRuntime(
  agentInput: RuntimeAgentInput,
  options: WorldAgentOptions,
  init: StrategyInit,
): Promise<WorldAgentRuntime> {
  const coreInput = await (init.toCoreAgent ?? toCoreAgentInput)(agentInput);
  return createWorldAgentRuntime(coreInput, {
    ...options,
    hostPorts: init.hostPorts,
    resolveModel: init.resolveModel,
  });
}

function vercelTriggerConsumerGroup(functionPattern: string): string {
  return functionPattern.replace(/[^A-Za-z0-9-]/g, (ch) =>
    ch === "_" ? "__" : ch === "/" ? "_S" : ch === "." ? "_D" : `_${ch.charCodeAt(0).toString(16)}`,
  );
}

const log = createLogger("hosts.world-strategy");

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
  const encryptionConfig = toWorldEncryptionConfig(options.encryption);
  return registerSessionStrategy({
    createBackend(init: StrategyInit): RuntimeBackend {
      const inflight = createInflightTracker(options.waitUntil);

      let worldInit:
        | Promise<{
            readonly world: WorldPort;
            readonly channelPool?: EventsChannelPool;
            readonly openEventsChannel?: (runId: string) => (() => void) | undefined;
            readonly specVersion: number;
            readonly prefix: string;
            readonly io: ReturnType<typeof createRunIo>;
            readonly queueHandler: (request: Request) => Promise<Response>;
            readonly release?: () => Promise<void>;
          }>
        | undefined;

      const handleQueueMessage: QueueMessageHandler = async (message, meta) => {
        const rawInput = (message as { readonly input?: unknown } | null)?.input;
        const { world: resolvedWorld } = await ensureWorld();
        const input = isWakeInput(rawInput)
          ? rawInput
          : await resolveBareWakeFromRun(resolvedWorld, message);
        if (input === undefined) return undefined;
        const normalizedMessage = isWakeInput(rawInput)
          ? message
          : {
              ...(typeof message === "object" && message !== null
                ? (message as Record<string, unknown>)
                : {}),
              input,
            };
        const rootId = input.sessionId.split(SUBAGENT_SESSION_MARKER)[0]!;
        let rt: WorldAgentRuntime = await cache.runtimeFor(rootId);
        for (const step of input.route ?? []) {
          const child = rt.subagent?.(step) as WorldAgentRuntime | undefined;
          if (child === undefined) return undefined;
          rt = child;
        }
        return await rt.handleQueueMessage(normalizedMessage, meta as WorldQueueMeta);
      };

      const ensureWorld = () => {
        worldInit ??= (async () => {
          let resolvedWorld: WorldPort;
          let channelPool: EventsChannelPool | undefined;
          let openEventsChannel: ((runId: string) => (() => void) | undefined) | undefined;
          let release: (() => Promise<void>) | undefined;
          if (options.world !== undefined) {
            resolvedWorld = options.world as WorldPort;
          } else {
            const acquired = await acquireDefaultWorld({ dataDir: options.dataDir });
            resolvedWorld = acquired.world;
            if (acquired.openEventsChannel !== undefined) {
              channelPool = createEventsChannelPool(acquired.openEventsChannel);
              openEventsChannel = channelPool.acquire;
            }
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
            if (queueRoute !== undefined && resolvedWorld.registerRoute !== undefined) {
              resolvedWorld.registerRoute(prefix, queueRoute);
            } else {
              registerWorldQueueHandler(resolvedWorld, prefix, handleQueueMessage);
            }
            if (options.lazyWorkflowHandoff === true) {
              installWorkflowHandoffWorld(resolvedWorld);
            }
            return {
              ...(channelPool !== undefined && { channelPool }),
              io,
              ...(openEventsChannel !== undefined && { openEventsChannel }),
              prefix,
              queueHandler,
              release,
              specVersion,
              world: resolvedWorld,
            };
          } catch (error) {
            channelPool?.close();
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

      let cachedIo: ReturnType<typeof createRunIo> | undefined;
      const cache = createAgentRuntimeCache(init, rootOf, async (resolvedAgent) => {
        const { io, openEventsChannel, world: resolvedWorld } = await ensureWorld();
        cachedIo = io;
        const baseOptions: WorldAgentOptions = {
          ...encryptionConfig,
          capabilities: init.capabilities,
          ...(init.channelHost !== undefined && { channelHost: init.channelHost }),
          handoverReserveMs: options.handoverReserveMs,
          importPendingHistory: importRuntimePendingHistory,
          io,
          maxDurationMs: options.maxDurationMs,
          now: init.now,
          ...(openEventsChannel !== undefined && { openEventsChannel }),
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
      ): AsyncIterable<SessionStreamEvent> => ({
        async *[Symbol.asyncIterator]() {
          const rt = await cache.runtimeFor(sessionId);
          if (streamOptions?.follow !== false) {
            const exists = await waitForSession(rt, sessionId, streamOptions?.signal);
            if (!exists) return;
          }
          yield* rt.stream(sessionId, streamOptions);
        },
      });

      const sessionHandle = (sessionId: string) =>
        createStrategySessionHandle({
          afterEnd: (id) => cache.forget(id),
          fallbackStartIndex: async () => 0,
          openStream: openEventStream,
          runtimeFor: cache.runtimeFor,
          sessionId,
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

      const waitForSeededSession = async (
        io: ReturnType<typeof createRunIo>,
        sessionId: string,
        timeoutMs: number,
      ): Promise<boolean> => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline && !closeAbort.signal.aborted) {
          const handle = await io.open(sessionId, false);
          if (handle !== undefined && (await io.load(handle)).record !== undefined) return true;
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 100);
            timer.unref?.();
          });
        }
        return false;
      };

      const triggerLegacyWorkflowHandoff = async (
        hookToken: string,
        fallbackSessionId?: string,
      ): Promise<string | undefined> => {
        if (options.lazyWorkflowHandoff !== true) return undefined;
        const { io, world: resolvedWorld } = await ensureWorld();
        const holder = await resolvedWorld.hooks.getByToken(hookToken).catch(() => undefined);
        if (holder === undefined) return undefined;
        const run = await resolvedWorld.runs
          .get(holder.runId, { resolveData: "none" })
          .catch(() => undefined);
        const attrSessionId = run?.attributes?.[EVE_SESSION_ATTRIBUTE];
        const targetSessionId =
          typeof attrSessionId === "string" && attrSessionId.length > 0
            ? attrSessionId
            : (fallbackSessionId ?? holder.runId);
        const existingHandle = await io.open(targetSessionId, false);
        if (existingHandle !== undefined && (await io.load(existingHandle)).record !== undefined) {
          return targetSessionId;
        }
        const migrated = await migrateLegacyWorkflowRunToWorld(resolvedWorld, {
          legacyRunId: holder.runId,
          ...(options.queueNamespace !== undefined && {
            queueNamespace: options.queueNamespace,
          }),
          targetSessionId,
        }).catch((error: unknown) => {
          log.warn("direct legacy workflow migration threw; falling back to handoff hook", {
            deploymentId: run?.deploymentId,
            err: error instanceof Error ? error.message : String(error),
            legacyRunId: holder.runId,
            targetSessionId,
          });
          return undefined;
        });
        if (migrated !== undefined) {
          return migrated.sessionId;
        }
        log.warn(
          "direct legacy workflow migration returned no state; falling back to handoff-to-world hook",
          {
            deploymentId: run?.deploymentId,
            legacyRunId: holder.runId,
            targetSessionId,
          },
        );
        try {
          await resumeWorkflowHandoffHook(resolvedWorld, hookToken, {
            kind: "handoff-to-world",
            ...(options.queueNamespace !== undefined && {
              queueNamespace: options.queueNamespace,
            }),
            targetSessionId,
          });
        } catch (error) {
          log.warn("legacy workflow handoff-to-world hook fallback failed", {
            deploymentId: run?.deploymentId,
            err: error instanceof Error ? error.message : String(error),
            legacyRunId: holder.runId,
            targetSessionId,
          });
          return undefined;
        }
        const seeded = await waitForSeededSession(
          io,
          targetSessionId,
          options.lazyWorkflowHandoffTimeoutMs ?? 15_000,
        );
        if (!seeded) {
          log.warn("legacy workflow handoff-to-world hook fallback timed out waiting for seed", {
            deploymentId: run?.deploymentId,
            legacyRunId: holder.runId,
            targetSessionId,
          });
        }
        return seeded ? targetSessionId : undefined;
      };

      const readRecord = async (sid: string, readOptions?: ReadRecordOptions) => {
        if (readOptions?.fresh === false) {
          const cached = cachedIo?.peekRecord(sid, readOptions.maxAgeMs);
          if (cached !== undefined) return cached;
        }
        const { io } = await ensureWorld();
        cachedIo = io;
        if (readOptions?.fresh === false) {
          const cached = io.peekRecord(sid, readOptions.maxAgeMs);
          if (cached !== undefined) return cached;
        }
        let handle = await io.open(sid, false);
        if (
          handle === undefined &&
          options.lazyWorkflowHandoff === true &&
          readOptions?.allowHandoff !== false
        ) {
          const migrated = await triggerLegacyWorkflowHandoff(
            sessionInboxHookToken(sessionCommandHookToken(sid)),
            sid,
          );
          if (migrated !== undefined) handle = await io.open(migrated, false);
        }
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
            resolved?.io.close();
            resolved?.channelPool?.close();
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
        deliverStepInput: async (sessionId, stepInput) => {
          try {
            return await deliverRuntimeStepInput({
              input: stepInput,
              runtimeFor: cache.runtimeFor,
              sessionId,
              streamEvents: openEventStream,
              track: inflight.track,
            });
          } catch (error) {
            if (
              !(error instanceof SessionNotActiveError) ||
              stepInput.requireExisting !== true ||
              options.lazyWorkflowHandoff !== true
            ) {
              throw error;
            }
            const { io } = await ensureWorld();
            cachedIo = io;
            if ((await io.open(sessionId, false)) !== undefined) throw error;
            const migrated = await triggerLegacyWorkflowHandoff(
              sessionInboxHookToken(sessionCommandHookToken(sessionId)),
              sessionId,
            );
            if (migrated === undefined) throw error;
            return await deliverRuntimeStepInput({
              input: stepInput,
              runtimeFor: cache.runtimeFor,
              sessionId: migrated,
              streamEvents: openEventStream,
              track: inflight.track,
            });
          }
        },
        runControl: (sessionId, control) =>
          runRuntimeControl({
            control,
            openStream: openEventStream,
            runtimeFor: cache.runtimeFor,
            sessionId,
            startIndexForControl: async (id, rt) => (await rt.getRecord(id))?.nextLineSeq ?? 0,
            track: inflight.track,
          }),
        readRecord,
        async patchChannelState(sessionId, patch) {
          const { io } = await ensureWorld();
          const handle = await io.open(sessionId, false);
          if (handle === undefined) return;
          await io.cas(handle, (existing) => {
            if (existing === undefined || existing.linesClosed === true) {
              return { kind: "done", result: undefined };
            }
            const currentChannel = existing.channel;
            if (currentChannel !== undefined && currentChannel.channelKey !== patch.channelKey) {
              return { kind: "done", result: undefined };
            }
            const nextChannel =
              patch.statePatch !== undefined
                ? {
                    auth: currentChannel?.auth ?? null,
                    channelKey: patch.channelKey,
                    ...(patch.continuationToken !== undefined
                      ? { continuationToken: patch.continuationToken }
                      : currentChannel?.continuationToken !== undefined
                        ? { continuationToken: currentChannel.continuationToken }
                        : {}),
                    dispatchedSeq: currentChannel?.dispatchedSeq ?? (existing.nextLineSeq ?? 0) - 1,
                    state: { ...currentChannel?.state, ...patch.statePatch },
                    ...(currentChannel?.turnId !== undefined && { turnId: currentChannel.turnId }),
                  }
                : currentChannel;
            const nextUserState =
              patch.userStatePatch !== undefined
                ? { ...existing.userState, ...patch.userStatePatch }
                : existing.userState;
            return {
              kind: "write",
              record: {
                ...existing,
                ...(nextChannel !== undefined && { channel: nextChannel }),
                ...(nextUserState !== undefined && { userState: nextUserState }),
                updatedAt: init.now(),
              },
              result: undefined,
            };
          });
        },
        async seedHistory(sessionId, history, channel, toolStubs, auth, seedOptions) {
          const pendingState = withPendingHistory(undefined, history);
          const { channelPool, io } = await ensureWorld();
          cachedIo = io;
          const handle = (await io.open(sessionId, true, { knownNew: seedOptions?.knownNew }))!;
          const outcome = await io.cas(handle, (existing) =>
            existing !== undefined
              ? { kind: "done", result: false }
              : {
                  kind: "write",
                  record: {
                    ...createInitialSessionRecord(sessionId, init.now()),
                    ...(auth !== undefined && { auth }),
                    ...(channel !== undefined && { channel }),
                    ...(toolStubs !== undefined && {
                      harnessState: { [STUB_CONTEXT_KEY]: toolStubs },
                    }),
                    ...(pendingState !== undefined && { state: pendingState }),
                  },
                  result: true,
                },
          );
          if (outcome.result) channelPool?.warm(handle.runId);
          return outcome.result;
        },
        async handleQueueRequest(request) {
          const { queueHandler } = await ensureWorld();
          return await queueHandler(request);
        },
        hasPendingSignIn: (sessionId, connectionName, attemptId, token) =>
          hasRuntimePendingSignIn({
            attemptId,
            connectionName,
            readRecord,
            runtimeFor: cache.runtimeFor,
            sessionId,
            ...(token !== undefined && { token }),
          }),
        async info() {
          return agentIdentity(init.agent);
        },
        async prewarm(sessionId) {
          await cache.runtimeFor(sessionId);
          return { sessionId };
        },
        async resolveContinuationAlias(continuationToken) {
          const { world: resolvedWorld } = await ensureWorld();
          const aliased = await resolveWorldContinuationSessionId(resolvedWorld, continuationToken);
          if (aliased !== undefined) return aliased;
          if (options.lazyWorkflowHandoff === true) {
            return await triggerLegacyWorkflowHandoff(sessionInboxHookToken(continuationToken));
          }
          return undefined;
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
          const roots = [...new Set(due.map((entry) => rootOf(entry.sessionId)))];
          const woken: string[] = [];
          for (const id of roots) {
            try {
              const rt = await cache.runtimeFor(id);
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
