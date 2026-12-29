import {
  createLegacyPrewarmPayload,
  isLegacyPre31Metadata,
} from "#backcompat/v30-handoff/index.js";
import type {
  DispatchContinuationInput,
  DispatchSessionInput,
  LineStreamOptions,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
  SessionStreamOptions,
} from "#channel/types.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
import { EVE_SESSION_ATTRIBUTE } from "#execution/eve-workflow-attributes.js";
import { scopeRuntimeContinuations } from "#execution/request-agent.js";
import {
  activeCommandResult,
  identifyCommand,
  inactiveCommandResult,
} from "#execution/session-commands.js";
import {
  readSessionActiveTurn,
  readSessionEventHistory,
  readSessionEventStream,
  readSessionRecordHistory,
  readSessionRecords,
  readSessionStreamTailIndex,
  readSessionStreamTailInfo,
  readSessionStreamVersion,
} from "#execution/session-event-stream.js";
import { workflowCallbacks } from "#hosts/runtime/workflow-host.js";
import type { WorldEventCreate, WorldPort } from "#hosts/world/world-port.js";
import { resolveInstalledOrDefaultWorld } from "#hosts/world/world-resolve.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { resolveServingCodeRevision } from "#shared/code-revision.js";
import { isObject } from "#shared/guards.js";
import { isHookNotFound, isRunInactive, isRunTargetGone } from "#shared/run-errors.js";
import {
  SESSION_INBOX_SESSION_ID_METADATA_KEY,
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#shared/session-inbox-address.js";
import { describeStrandedSession, SessionStrandedError } from "#shared/session-stranded-error.js";

const LEGACY_OWNER_CACHE_LIMIT = 4_096;
const ENCR_PREFIX_BYTES = 4;
const AES_GCM_NONCE_BYTES = 12;
const AES_GCM_TAG_BITS = 128;
const text = new TextDecoder();

export interface LegacyWorkflowDrainOptions {
  readonly resumeHook?: (token: string, payload: unknown) => Promise<unknown>;
  readonly servedAgent?: string;
  readonly world?: WorldPort;
}

interface ResolvedHookRecord {
  readonly hookId?: string;
  readonly metadata?: unknown;
  readonly resumeContext?: { readonly deploymentId?: string };
  readonly runId: string;
  readonly token?: string;
}

interface StrandedOwnerLikeError extends Error {
  readonly eveVersion?: string;
  readonly hook?: { readonly metadata?: unknown };
  readonly ownerRun: {
    readonly attributes?: Readonly<Record<string, string | undefined>>;
    readonly runId: string;
  };
  readonly ownerRunId: string;
}

type DrainWorldEventCreate =
  | WorldEventCreate
  | {
      readonly eventData: { readonly cancelReason: string };
      readonly eventType: "run_cancelled";
      readonly specVersion: number;
    };

type DrainEventCreator = (
  runId: string,
  data: DrainWorldEventCreate,
  params?: Parameters<WorldPort["events"]["create"]>[2],
) => ReturnType<WorldPort["events"]["create"]>;

function isEndedRunStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function isStrandedOwnerError(error: unknown): error is StrandedOwnerLikeError {
  if (!(error instanceof Error) || error.name !== "StrandedSessionOwnerError") return false;
  const candidate = error as Partial<StrandedOwnerLikeError>;
  return isObject(candidate.ownerRun) && typeof candidate.ownerRun.runId === "string";
}

function hasAsciiPrefix(bytes: Uint8Array, prefix: string): boolean {
  if (bytes.byteLength < prefix.length) return false;
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[i] !== prefix.charCodeAt(i)) return false;
  }
  return true;
}

function resolveDevalueNode(table: readonly unknown[], value: unknown, depth = 0): unknown {
  if (depth > 8 || typeof value !== "number") return value;
  if (value < 0 || value >= table.length) return undefined;
  const entry = table[value];
  if (Array.isArray(entry)) {
    return entry.map((item) => resolveDevalueNode(table, item, depth + 1));
  }
  if (isObject(entry)) {
    const resolved: Record<string, unknown> = {};
    for (const [key, ref] of Object.entries(entry)) {
      resolved[key] = resolveDevalueNode(table, ref, depth + 1);
    }
    return resolved;
  }
  return entry;
}

function decodeDevlMetadata(bytes: Uint8Array): unknown {
  if (!hasAsciiPrefix(bytes, "devl") || bytes.byteLength < 5) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.decode(bytes.subarray(4)));
    if (!Array.isArray(parsed) || parsed.length === 0) return undefined;
    return resolveDevalueNode(parsed, 0);
  } catch {
    return undefined;
  }
}

async function decryptEncrMetadata(
  world: WorldPort,
  hook: ResolvedHookRecord,
  bytes: Uint8Array,
): Promise<Uint8Array | undefined> {
  if (
    bytes.byteLength <= ENCR_PREFIX_BYTES + AES_GCM_NONCE_BYTES + AES_GCM_TAG_BITS / 8 ||
    world.getEncryptionKeyForRun === undefined
  ) {
    return undefined;
  }
  const deploymentId =
    hook.resumeContext?.deploymentId ??
    (await world.runs.get(hook.runId, { resolveData: "none" }).catch(() => undefined))
      ?.deploymentId;
  const rawKey = await world.getEncryptionKeyForRun(hook.runId, {
    ...(deploymentId !== undefined && { deploymentId }),
  });
  if (rawKey === undefined || rawKey.byteLength !== 32) return undefined;
  const aesKey = await crypto.subtle.importKey("raw", new Uint8Array(rawKey), "AES-GCM", false, [
    "decrypt",
  ]);
  const plain = await crypto.subtle.decrypt(
    {
      iv: new Uint8Array(
        bytes.subarray(ENCR_PREFIX_BYTES, ENCR_PREFIX_BYTES + AES_GCM_NONCE_BYTES),
      ),
      name: "AES-GCM",
      tagLength: AES_GCM_TAG_BITS,
    },
    aesKey,
    new Uint8Array(bytes.subarray(ENCR_PREFIX_BYTES + AES_GCM_NONCE_BYTES)),
  );
  return new Uint8Array(plain);
}

async function decodeHookMetadata(world: WorldPort, hook: ResolvedHookRecord): Promise<unknown> {
  const raw = await Promise.resolve(hook.metadata);
  if (raw === undefined || raw === null) return undefined;
  if (raw instanceof Uint8Array) {
    const payload = hasAsciiPrefix(raw, "encr")
      ? await decryptEncrMetadata(world, hook, raw).catch(() => undefined)
      : raw;
    if (payload === undefined) return undefined;
    const devl = decodeDevlMetadata(payload);
    if (devl !== undefined) return devl;
    try {
      return JSON.parse(text.decode(payload));
    } catch {
      return undefined;
    }
  }
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  return raw;
}

function extractSessionId(metadata: unknown, fallbackRunId: string): string {
  if (isObject(metadata)) {
    const candidate = metadata[SESSION_INBOX_SESSION_ID_METADATA_KEY];
    if (typeof candidate === "string" && candidate.length > 0) return candidate;
  }
  return fallbackRunId;
}

function sessionStrandedError(
  stranded: StrandedOwnerLikeError,
  nextStep?: string,
): SessionStrandedError {
  const owner = stranded.eveVersion === undefined ? {} : { eveVersion: stranded.eveVersion };
  return new SessionStrandedError(owner, describeStrandedSession(owner, nextStep));
}

async function retireStrandedRuns(world: WorldPort, runIds: readonly string[]): Promise<void> {
  const createEvent = world.events.create as DrainEventCreator;
  for (const runId of new Set(runIds)) {
    const run = await world.runs.get(runId, { resolveData: "none" }).catch(() => undefined);
    if (run === undefined || isEndedRunStatus(run.status)) continue;
    const specVersion =
      (run as { readonly specVersion?: number }).specVersion ?? world.specVersion ?? 9;
    try {
      await createEvent(
        runId,
        {
          eventData: { cancelReason: "Session ended: its deployment was retired" },
          eventType: "run_cancelled",
          specVersion,
        },
        { inBand: false },
      );
    } catch (error) {
      if (isRunInactive(error)) continue;
      throw error;
    }
    const after = await world.runs.get(runId, { resolveData: "none" }).catch(() => undefined);
    if (after !== undefined && !isEndedRunStatus(after.status)) {
      await world.events
        .create(
          runId,
          {
            eventData: {},
            eventType: "run_completed",
            specVersion,
          },
          { inBand: false },
        )
        .catch((fallbackError: unknown) => {
          if (!isRunInactive(fallbackError)) throw fallbackError;
        });
    }
  }
}

export function createLegacyWorkflowDrainRuntime(
  options: LegacyWorkflowDrainOptions = {},
): Runtime {
  const nativeUpgradeOwners = new Set<string>();

  const withWorld = async <T>(fn: (world: WorldPort) => Promise<T>): Promise<T> => {
    const resolved = await resolveInstalledOrDefaultWorld(options.world);
    try {
      return await fn(resolved.world);
    } finally {
      await resolved.release?.();
    }
  };

  const resumeHookTarget = async (token: string, payload: unknown): Promise<void> => {
    if (options.resumeHook !== undefined) {
      await options.resumeHook(token, payload);
      return;
    }
    await workflowCallbacks.resumeRunnableHook(token, payload);
  };

  const resolveStrandedSessionId = async (
    world: WorldPort,
    stranded: StrandedOwnerLikeError,
    knownSessionId: string | undefined,
    metadata: unknown,
  ): Promise<string> => {
    if (knownSessionId !== undefined && knownSessionId.length > 0) return knownSessionId;
    const recorded = stranded.ownerRun.attributes?.[EVE_SESSION_ATTRIBUTE];
    if (typeof recorded === "string" && recorded.length > 0) return recorded;
    const fromMetadata = extractSessionId(metadata, "");
    if (fromMetadata.length > 0) return fromMetadata;
    if (stranded.hook !== undefined) {
      try {
        const hookMeta = await decodeHookMetadata(world, {
          metadata: stranded.hook.metadata,
          runId: stranded.ownerRunId,
        });
        const fromHook = extractSessionId(hookMeta, "");
        if (fromHook.length > 0) return fromHook;
      } catch {}
    }
    return stranded.ownerRunId;
  };

  const settleStrandedCommand = async <TCommand extends SessionCommand>(
    command: TCommand,
    stranded: StrandedOwnerLikeError,
    knownSessionId: string | undefined,
    metadata: unknown,
    successor: RunInput | undefined,
  ): Promise<SessionCommandResult<TCommand>> => {
    const sessionId = await withWorld((world) =>
      resolveStrandedSessionId(world, stranded, knownSessionId, metadata),
    );
    if (command.kind === "reset") {
      await withWorld((world) => retireStrandedRuns(world, [stranded.ownerRunId, sessionId]));
      return { previousSessionId: sessionId, status: "reset" } as SessionCommandResult<TCommand>;
    }
    if (command.kind === "send" && successor !== undefined) {
      if ((command.payload.answers?.length ?? 0) > 0) {
        throw sessionStrandedError(
          stranded,
          "Its pending requests can no longer be answered; send a new message to start a fresh session.",
        );
      }
      await withWorld((world) => retireStrandedRuns(world, [stranded.ownerRunId, sessionId]));
      return inactiveCommandResult(command);
    }
    if (command.kind === "send" || command.kind === "clear") {
      throw sessionStrandedError(stranded);
    }
    return inactiveCommandResult(command);
  };

  const triggerLegacyPrewarm = async (
    ownerRunId: string,
    sessionId: string,
    metadata: unknown,
    targetDeploymentId: string,
  ): Promise<void> => {
    if (nativeUpgradeOwners.has(ownerRunId)) return;
    if (metadata !== undefined && !isLegacyPre31Metadata(metadata)) {
      if (nativeUpgradeOwners.size >= LEGACY_OWNER_CACHE_LIMIT) nativeUpgradeOwners.clear();
      nativeUpgradeOwners.add(ownerRunId);
      return;
    }
    try {
      await withWorld(async (world) => {
        const ownerRun = await world.runs
          .get(ownerRunId, { resolveData: "none" })
          .catch(() => undefined);
        if (ownerRun?.deploymentId === undefined || ownerRun.deploymentId === targetDeploymentId) {
          return;
        }
        await resumeHookTarget(
          sessionInboxHookToken(sessionCommandHookToken(sessionId)),
          createLegacyPrewarmPayload(ownerRunId, targetDeploymentId),
        );
      });
    } catch {}
  };

  const dispatchToToken = async <TCommand extends SessionCommand>(
    logicalToken: string,
    rawCommand: TCommand,
    knownSessionId?: string,
    successor?: RunInput,
  ): Promise<SessionCommandResult<TCommand>> => {
    const command = identifyCommand(rawCommand);
    const physicalToken = sessionInboxHookToken(logicalToken);
    let dispatchedCommand: SessionCommand = command;
    let observedRevision: string | undefined;
    if (command.kind === "send") {
      if (command.delivery !== undefined) {
        observedRevision =
          command.delivery.observedRevision ??
          (command.delivery.channelKind !== "subagent" ? resolveServingCodeRevision() : undefined);
        if (command.delivery.observedRevision === undefined && observedRevision !== undefined) {
          dispatchedCommand = {
            ...command,
            delivery: { ...command.delivery, observedRevision },
          };
        }
      } else {
        observedRevision = resolveServingCodeRevision();
      }
    }

    let lookedUp: { readonly hook: ResolvedHookRecord; readonly metadata: unknown };
    try {
      lookedUp = await withWorld(async (world) => {
        const hook = await world.hooks.getByToken(physicalToken);
        const metadata = await decodeHookMetadata(world, hook).catch(() => undefined);
        return { hook, metadata };
      });
    } catch (error) {
      if (isHookNotFound(error) || isRunTargetGone(error) || isRunInactive(error)) {
        return inactiveCommandResult(command);
      }
      throw error;
    }

    const { hook, metadata } = lookedUp;
    const sessionId = knownSessionId ?? extractSessionId(metadata, hook.runId);
    try {
      await resumeHookTarget(physicalToken, dispatchedCommand);
    } catch (error) {
      if (isStrandedOwnerError(error)) {
        return await settleStrandedCommand(command, error, knownSessionId, metadata, successor);
      }
      if (isHookNotFound(error) || isRunTargetGone(error) || isRunInactive(error)) {
        return inactiveCommandResult(command);
      }
      throw error;
    }

    if (command.kind === "send" && observedRevision !== undefined) {
      await triggerLegacyPrewarm(hook.runId, sessionId, metadata, observedRevision);
    }

    return activeCommandResult(command, sessionId);
  };

  const resolveFollowMode = async (sessionId: string): Promise<"live" | "history"> => {
    const run = await withWorld((world) => world.runs.get(sessionId, { resolveData: "none" }));
    if (isEndedRunStatus(run?.status)) return "history";
    await workflowCallbacks.assertRunnableSessionInbox(
      sessionInboxHookToken(sessionCommandHookToken(sessionId)),
    );
    return "live";
  };

  const runtime: Runtime = {
    async createSession() {
      throw new Error(
        "Legacy Workflow drain runtime cannot create new sessions; create new sessions on WorldActor.",
      );
    },

    async dispatchContinuation<TCommand extends SessionCommand>(
      input: DispatchContinuationInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      return await dispatchToToken(
        input.continuationToken,
        input.command,
        undefined,
        input.successor,
      );
    },

    async dispatchSession<TCommand extends SessionCommand>(
      input: DispatchSessionInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      return await dispatchToToken(
        sessionCommandHookToken(input.sessionId),
        input.command,
        input.sessionId,
      );
    },

    async getEventStream(
      sessionId: string,
      streamOptions?: SessionStreamOptions,
    ): Promise<ReadableStream<SessionStreamEvent>> {
      if (streamOptions?.follow === false || (await resolveFollowMode(sessionId)) === "history") {
        return readSessionEventHistory(sessionId, streamOptions?.startIndex, streamOptions?.signal);
      }
      return readSessionEventStream(sessionId, streamOptions?.startIndex, streamOptions?.signal);
    },

    async getLineStream(
      sessionId: string,
      streamOptions?: LineStreamOptions,
    ): Promise<ReadableStream<unknown>> {
      if (streamOptions?.follow === false || (await resolveFollowMode(sessionId)) === "history") {
        return readSessionRecordHistory(
          sessionId,
          streamOptions?.startIndex,
          streamOptions?.tailIndex,
        );
      }
      return readSessionRecords(sessionId, streamOptions?.startIndex);
    },

    getStreamTailIndex: (sessionId) => readSessionStreamTailIndex(sessionId),

    getStreamTailInfo: (sessionId) => readSessionStreamTailInfo(sessionId),

    getStreamVersion: (sessionId) => readSessionStreamVersion(sessionId),

    getTurnState: (sessionId) => readSessionActiveTurn(sessionId),

    async hasRunnableOwner(sessionId: string): Promise<boolean> {
      const physicalToken = sessionInboxHookToken(sessionCommandHookToken(sessionId));
      const alive = await withWorld(async (world) => {
        let hook: ResolvedHookRecord;
        try {
          hook = await world.hooks.getByToken(physicalToken);
        } catch (error) {
          if (isHookNotFound(error)) return false;
          throw error;
        }
        const run = await world.runs
          .get(hook.runId, { resolveData: "none" })
          .catch(() => undefined);
        return run !== undefined && !isEndedRunStatus(run.status);
      });
      if (!alive) return false;
      if (options.world === undefined) {
        try {
          await workflowCallbacks.assertRunnableSessionInbox(physicalToken);
        } catch (error) {
          if (SessionStrandedError.is(error)) return false;
          throw error;
        }
      }
      return true;
    },

    readChildBinding: (sessionId, childSessionId) =>
      readRemoteChildBinding(sessionId, childSessionId),

    async resolveContinuation(
      continuationToken: string,
      resolveOptions?: { readonly runnable?: boolean },
    ): Promise<{ sessionId: string } | undefined> {
      const physicalToken = sessionInboxHookToken(continuationToken);
      const resolved = await withWorld(async (world) => {
        let hook: ResolvedHookRecord;
        try {
          hook = await world.hooks.getByToken(physicalToken);
        } catch (error) {
          if (isHookNotFound(error)) return undefined;
          throw error;
        }
        if (resolveOptions?.runnable === true) {
          const run = await world.runs
            .get(hook.runId, { resolveData: "none" })
            .catch(() => undefined);
          if (run === undefined || isEndedRunStatus(run.status)) return undefined;
        }
        const metadata = await decodeHookMetadata(world, hook).catch(() => undefined);
        return { sessionId: extractSessionId(metadata, hook.runId) };
      });
      if (
        resolved !== undefined &&
        resolveOptions?.runnable === true &&
        options.world === undefined
      ) {
        await workflowCallbacks.assertRunnableSessionInbox(physicalToken);
      }
      return resolved;
    },
  };

  return options.servedAgent === undefined
    ? runtime
    : scopeRuntimeContinuations(runtime, options.servedAgent);
}
