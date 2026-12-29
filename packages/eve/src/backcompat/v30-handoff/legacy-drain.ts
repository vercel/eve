import {
  createLegacyPrewarmPayload,
  isLegacyPre31Metadata,
} from "#backcompat/v30-handoff/index.js";
import type {
  DispatchContinuationInput,
  DispatchSessionInput,
  LineStreamOptions,
  Runtime,
  SessionCommand,
  SessionCommandResult,
  SessionStreamOptions,
} from "#channel/types.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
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
import type { WorldPort } from "#hosts/world/world-port.js";
import { resolveInstalledOrDefaultWorld } from "#hosts/world/world-resolve.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { resolveServingCodeRevision } from "#shared/code-revision.js";
import { isObject } from "#shared/guards.js";
import { isRunInactive, isRunTargetGone } from "#shared/run-errors.js";
import {
  SESSION_INBOX_SESSION_ID_METADATA_KEY,
  sessionCommandHookToken,
  sessionInboxHookToken,
} from "#shared/session-inbox-address.js";

const LEGACY_OWNER_CACHE_LIMIT = 4_096;
const text = new TextDecoder();

export interface LegacyWorkflowDrainOptions {
  readonly resumeHook?: (token: string, payload: unknown) => Promise<unknown>;
  readonly servedAgent?: string;
  readonly world?: WorldPort;
}

function isHookNotFoundError(error: unknown): boolean {
  return error instanceof Error && error.name === "HookNotFoundError";
}

function isEndedRunStatus(status: string | undefined): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

function decodeHookMetadata(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  if (raw instanceof Uint8Array || typeof raw === "string") {
    try {
      return JSON.parse(raw instanceof Uint8Array ? text.decode(raw) : raw);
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
  ): Promise<SessionCommandResult<TCommand>> => {
    const command = identifyCommand(rawCommand);
    const physicalToken = sessionInboxHookToken(logicalToken);
    let dispatchedCommand: SessionCommand = command;
    let observedRevision: string | undefined;
    if (command.kind === "send") {
      if (command.delivery !== undefined) {
        observedRevision =
          command.delivery.observedRevision ??
          (!command.delivery.channelKind.startsWith("channel:") &&
          command.delivery.channelKind !== "subagent"
            ? resolveServingCodeRevision()
            : undefined);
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

    let hook: {
      readonly hookId?: string;
      readonly metadata?: unknown;
      readonly runId: string;
      readonly token?: string;
    };
    try {
      hook = await withWorld((world) => world.hooks.getByToken(physicalToken));
    } catch (error) {
      if (isHookNotFoundError(error) || isRunTargetGone(error) || isRunInactive(error)) {
        return inactiveCommandResult(command);
      }
      throw error;
    }

    const metadata = decodeHookMetadata(hook.metadata);
    const sessionId = knownSessionId ?? extractSessionId(metadata, hook.runId);
    try {
      await resumeHookTarget(physicalToken, dispatchedCommand);
    } catch (error) {
      if (isHookNotFoundError(error) || isRunTargetGone(error) || isRunInactive(error)) {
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
      return await dispatchToToken(input.continuationToken, input.command);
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
      return await withWorld(async (world) => {
        let hook: { readonly runId: string };
        try {
          hook = await world.hooks.getByToken(physicalToken);
        } catch (error) {
          if (isHookNotFoundError(error)) return false;
          throw error;
        }
        const run = await world.runs
          .get(hook.runId, { resolveData: "none" })
          .catch(() => undefined);
        return run !== undefined && !isEndedRunStatus(run.status);
      });
    },

    readChildBinding: (sessionId, childSessionId) =>
      readRemoteChildBinding(sessionId, childSessionId),

    async resolveContinuation(
      continuationToken: string,
      resolveOptions?: { readonly runnable?: boolean },
    ): Promise<{ sessionId: string } | undefined> {
      const physicalToken = sessionInboxHookToken(continuationToken);
      return await withWorld(async (world) => {
        let hook: { readonly metadata?: unknown; readonly runId: string };
        try {
          hook = await world.hooks.getByToken(physicalToken);
        } catch (error) {
          if (isHookNotFoundError(error)) return undefined;
          throw error;
        }
        if (resolveOptions?.runnable === true) {
          const run = await world.runs
            .get(hook.runId, { resolveData: "none" })
            .catch(() => undefined);
          if (run === undefined || isEndedRunStatus(run.status)) return undefined;
        }
        return { sessionId: extractSessionId(decodeHookMetadata(hook.metadata), hook.runId) };
      });
    },
  };

  return options.servedAgent === undefined
    ? runtime
    : scopeRuntimeContinuations(runtime, options.servedAgent);
}
