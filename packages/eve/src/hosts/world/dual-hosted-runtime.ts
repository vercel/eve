import { legacySessionAliasToken } from "#backcompat/v30-handoff/adopt-world-actor.js";
import type {
  DispatchContinuationInput,
  RunHandle,
  RunInput,
  Runtime,
  SessionCommand,
  SessionCommandResult,
} from "#channel/types.js";
import { workflowCallbacks } from "#hosts/runtime/workflow-host.js";
import { isRunInactive, isRunTargetGone } from "#shared/run-errors.js";
import { sessionCommandHookToken, sessionInboxHookToken } from "#shared/session-inbox-address.js";
import type { SessionStreamTailInfo } from "#shared/session-line-store.js";
import {
  assertAllowedContinuationToken,
  createHostedWorldActorRuntimeInternal,
  createLazyEventStreamHandle,
  MAX_SESSION_OWNER_CACHE,
  rememberLru,
  type HostedWorldActorRuntime,
  type HostedWorldActorRuntimeOptions,
} from "./hosted-runtime.js";
import { WORKFLOW_NAME } from "./world-actor-io.js";
import { resolveInstalledOrDefaultWorld } from "./world-resolve.js";

export interface DualHostedRuntimeOptions extends HostedWorldActorRuntimeOptions {
  readonly fallbackRuntime?: Runtime | (() => Runtime);
}

export type DualHostedRuntime = HostedWorldActorRuntime;

export function createDualHostedRuntime(options: DualHostedRuntimeOptions = {}): DualHostedRuntime {
  let resolveAdoptedRef: ((sessionId: string) => Promise<string | undefined>) | undefined;
  const { resolveRawContinuationAlias, runtime: worldActor } =
    createHostedWorldActorRuntimeInternal(options, {
      resolveAliasSessionId: (sessionId) =>
        resolveAdoptedRef === undefined ? Promise.resolve(undefined) : resolveAdoptedRef(sessionId),
    });
  let fallbackPromise: Promise<Runtime> | undefined;
  const actorSessions = new Map<string, string>();
  const adoptedSessions = new Map<string, string>();

  const rememberActorTarget = (sessionId: string, targetSessionId: string): string =>
    rememberLru(actorSessions, sessionId, targetSessionId, MAX_SESSION_OWNER_CACHE);

  const resolveAdoptedSessionId = async (sessionId: string): Promise<string | undefined> => {
    const cached = adoptedSessions.get(sessionId);
    if (cached !== undefined) {
      return rememberLru(adoptedSessions, sessionId, cached, MAX_SESSION_OWNER_CACHE);
    }
    const adopted = await resolveRawContinuationAlias(legacySessionAliasToken(sessionId));
    return adopted === undefined
      ? undefined
      : rememberLru(adoptedSessions, sessionId, adopted, MAX_SESSION_OWNER_CACHE);
  };
  resolveAdoptedRef = resolveAdoptedSessionId;

  const getFallback = (): Promise<Runtime> => {
    fallbackPromise ??= (async () => {
      if (options.fallbackRuntime !== undefined) {
        return typeof options.fallbackRuntime === "function"
          ? options.fallbackRuntime()
          : options.fallbackRuntime;
      }
      const { createLegacyWorkflowDrainRuntime } =
        await import("#backcompat/v30-handoff/legacy-drain.js");
      return createLegacyWorkflowDrainRuntime({
        ...(options.compiledArtifactsSource?.agentId !== undefined && {
          servedAgent: options.compiledArtifactsSource.agentId,
        }),
        ...(options.world !== undefined && { world: options.world }),
      });
    })();
    return fallbackPromise;
  };

  const resolveTarget = async (
    sessionId: string,
  ): Promise<
    | {
        readonly owner: "world-actor";
        readonly runtime: HostedWorldActorRuntime;
        readonly sessionId: string;
      }
    | { readonly owner: "workflow"; readonly runtime: Runtime; readonly sessionId: string }
  > => {
    const cachedActorTarget = actorSessions.get(sessionId);
    if (cachedActorTarget !== undefined) {
      rememberActorTarget(sessionId, cachedActorTarget);
      return { owner: "world-actor", runtime: worldActor, sessionId: cachedActorTarget };
    }
    const resolvedWorld = await resolveInstalledOrDefaultWorld(options.world).catch(
      () => undefined,
    );
    if (resolvedWorld !== undefined) {
      try {
        const run = await resolvedWorld.world.runs
          .get(sessionId, { resolveData: "none" })
          .catch(() => undefined);
        if (run !== undefined) {
          const workflowName = (run as { readonly workflowName?: string }).workflowName;
          if (workflowName === WORKFLOW_NAME) {
            rememberActorTarget(sessionId, sessionId);
            return { owner: "world-actor", runtime: worldActor, sessionId };
          }
          const adopted = await resolveAdoptedSessionId(sessionId).catch(() => undefined);
          if (adopted !== undefined) {
            rememberActorTarget(sessionId, adopted);
            return { owner: "world-actor", runtime: worldActor, sessionId: adopted };
          }
          return { owner: "workflow", runtime: await getFallback(), sessionId };
        }
      } finally {
        await resolvedWorld.release?.();
      }
    }
    const adopted = await resolveAdoptedSessionId(sessionId).catch(() => undefined);
    if (adopted !== undefined) {
      rememberActorTarget(sessionId, adopted);
      return { owner: "world-actor", runtime: worldActor, sessionId: adopted };
    }
    const actorVersion = await worldActor.getStreamVersion!(sessionId).catch(() => undefined);
    if (actorVersion !== undefined) {
      rememberActorTarget(sessionId, sessionId);
      return { owner: "world-actor", runtime: worldActor, sessionId };
    }
    return { owner: "workflow", runtime: await getFallback(), sessionId };
  };

  return {
    async checkCodeUpgrade(sessionId, targetRevision) {
      const target = await resolveTarget(sessionId);
      return target.owner === "world-actor"
        ? await target.runtime.checkCodeUpgrade(target.sessionId, targetRevision)
        : "retained";
    },
    close: () => worldActor.close(),
    async endSession(sessionId, reason) {
      const target = await resolveTarget(sessionId);
      if (target.owner === "world-actor") {
        await target.runtime.endSession(target.sessionId, reason);
        return;
      }
      await target.runtime.dispatchSession({
        command: {
          deliveryId: `reset_${crypto.randomUUID()}`,
          kind: "reset",
          ...(reason !== undefined && { reason }),
        },
        sessionId: target.sessionId,
      });
    },

    async createSession(input: RunInput): Promise<RunHandle> {
      const continuationToken = input.continuationToken;
      assertAllowedContinuationToken(continuationToken);
      if (continuationToken !== undefined && continuationToken !== "") {
        const actorOwner = await worldActor.resolveContinuation(continuationToken);
        if (actorOwner === undefined) {
          const fallback = await getFallback();
          const legacyOwner = await fallback.resolveContinuation(continuationToken);
          if (legacyOwner !== undefined) {
            let ownerSessionId: string | undefined = legacyOwner.sessionId;
            let acceptedDeliveryId: string | undefined;
            if (input.continuationConflictCommand !== undefined) {
              const result = await fallback.dispatchContinuation({
                command: input.continuationConflictCommand,
                continuationToken,
                successor: input,
              });
              if (result.status === "accepted") {
                ownerSessionId = result.sessionId;
                acceptedDeliveryId = "deliveryId" in result ? result.deliveryId : undefined;
              } else {
                ownerSessionId = undefined;
              }
            }
            if (ownerSessionId !== undefined) {
              const targetSessionId = ownerSessionId;
              return createLazyEventStreamHandle({
                claimedContinuation: false,
                deliveryId: input.delivery?.deliveryId ?? acceptedDeliveryId,
                open: (signal) => ({
                  async *[Symbol.asyncIterator]() {
                    const readable = await fallback.getEventStream(targetSessionId, {
                      follow: true,
                      signal,
                    });
                    const reader = readable.getReader();
                    try {
                      while (!signal.aborted) {
                        const next = await reader.read();
                        if (next.done) return;
                        yield next.value;
                      }
                    } finally {
                      await reader.cancel().catch(() => undefined);
                      reader.releaseLock();
                    }
                  },
                }),
                sessionId: targetSessionId,
              });
            }
          }
        }
      }
      const handle = await worldActor.createSession(input);
      rememberActorTarget(handle.sessionId, handle.sessionId);
      return handle;
    },

    async deliverAuthorizationCallback(sessionId, callback): Promise<boolean> {
      const target = await resolveTarget(sessionId);
      if (target.owner === "world-actor") {
        return await target.runtime.deliverAuthorizationCallback(target.sessionId, callback);
      }
      const fallback = target.runtime;
      const direct = (
        fallback as Partial<Pick<HostedWorldActorRuntime, "deliverAuthorizationCallback">>
      ).deliverAuthorizationCallback;
      if (typeof direct === "function") {
        return await direct.call(fallback, sessionId, callback);
      }
      if (options.fallbackRuntime !== undefined) {
        const result = await fallback.dispatchSession({
          command: { kind: "send", payload: { authorizationCallback: callback } },
          sessionId,
        });
        return result.status === "accepted";
      }
      try {
        await workflowCallbacks.resumeRunnableHook(
          sessionInboxHookToken(sessionCommandHookToken(sessionId)),
          {
            kind: "authorization-callback",
            payloads: [{ authorizationCallback: callback }],
          },
        );
        return true;
      } catch (error) {
        if (isRunTargetGone(error) || isRunInactive(error)) return false;
        throw error;
      }
    },

    async dispatchContinuation<TCommand extends SessionCommand>(
      input: DispatchContinuationInput<TCommand>,
    ): Promise<SessionCommandResult<TCommand>> {
      assertAllowedContinuationToken(input.continuationToken);
      const actorOwner = await worldActor.resolveContinuation(input.continuationToken);
      if (actorOwner !== undefined) {
        rememberActorTarget(actorOwner.sessionId, actorOwner.sessionId);
        return await worldActor.dispatchContinuation(input);
      }
      return await (await getFallback()).dispatchContinuation(input);
    },

    async dispatchSession(input) {
      const target = await resolveTarget(input.sessionId);
      return await target.runtime.dispatchSession({ ...input, sessionId: target.sessionId });
    },

    async getEventStream(sessionId, streamOptions) {
      const target = await resolveTarget(sessionId);
      return await target.runtime.getEventStream(target.sessionId, streamOptions);
    },

    async getLineStream(sessionId, streamOptions) {
      const target = await resolveTarget(sessionId);
      return await target.runtime.getLineStream(target.sessionId, streamOptions);
    },

    async getStreamTailIndex(sessionId) {
      const target = await resolveTarget(sessionId);
      return await target.runtime.getStreamTailIndex(target.sessionId);
    },

    async getStreamTailInfo(sessionId: string): Promise<SessionStreamTailInfo> {
      const target = await resolveTarget(sessionId);
      return target.runtime.getStreamTailInfo !== undefined
        ? await target.runtime.getStreamTailInfo(target.sessionId)
        : { tailIndex: await target.runtime.getStreamTailIndex(target.sessionId) };
    },

    async getStreamVersion(sessionId) {
      const target = await resolveTarget(sessionId);
      return await target.runtime.getStreamVersion?.(target.sessionId);
    },

    async getTurnState(sessionId: string) {
      const target = await resolveTarget(sessionId);
      return target.runtime.getTurnState !== undefined
        ? await target.runtime.getTurnState(target.sessionId)
        : { caller: null, status: "idle" as const };
    },

    handleQueueMessage: (message, meta) => worldActor.handleQueueMessage(message, meta),
    handleQueueRequest: (request) => worldActor.handleQueueRequest(request),
    idle: () => worldActor.idle(),

    async hasRunnableOwner(sessionId) {
      const target = await resolveTarget(sessionId);
      return (await target.runtime.hasRunnableOwner?.(target.sessionId)) ?? false;
    },

    async prewarmSession(sessionId) {
      const target = await resolveTarget(sessionId);
      return (await target.runtime.prewarmSession?.(target.sessionId)) ?? { status: "unsupported" };
    },

    async readChildBinding(sessionId, childSessionId) {
      const target = await resolveTarget(sessionId);
      return await target.runtime.readChildBinding?.(target.sessionId, childSessionId);
    },

    registerQueueHandler: () => worldActor.registerQueueHandler(),

    stepsRunning: (sessionId) => worldActor.stepsRunning(sessionId),

    async resolveContinuation(
      continuationToken: string,
      resolveOptions?: { readonly runnable?: boolean },
    ) {
      assertAllowedContinuationToken(continuationToken);
      const actorOwner = await worldActor.resolveContinuation(continuationToken, resolveOptions);
      if (actorOwner !== undefined) {
        rememberActorTarget(actorOwner.sessionId, actorOwner.sessionId);
        return actorOwner;
      }
      return await (await getFallback()).resolveContinuation(continuationToken, resolveOptions);
    },
  };
}
