import type { Runtime, SessionAuthContext, SessionCommand } from "#channel/types.js";
import { registerHost } from "#execution/hosts.js";
import type { SessionRuntimeConfig } from "#execution/initial-entry.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { resolveSessionAgentFromSource } from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import {
  createFencedChannelRuntime,
  type FencedChannelRuntime,
} from "#hosts/runtime/fenced-channel-runtime.js";
import { definedFields } from "#shared/objects.js";
import {
  logicalSessionInboxToken,
  sessionCommandHookToken,
} from "#shared/session-inbox-address.js";

export interface CompiledTestRuntimeOptions {
  readonly callbackBaseUrl?: string;
  readonly disposeGraceMs?: number;
  readonly now?: () => number;
  readonly storage?: SessionStorage;
}

export interface CompiledTestRuntime extends Runtime {
  settled(sessionId: string): Promise<void>;
  holds(token: string): boolean;
  stepsRunning(sessionId: string): number;
  idle(): Promise<void>;
  startEntry(
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
  ): Promise<{ readonly sessionId: string }>;
  dispose(): Promise<void>;
}

export function createCompiledTestRuntime(
  config: SessionRuntimeConfig,
  options: CompiledTestRuntimeOptions = {},
): CompiledTestRuntime {
  let innerPromise: Promise<FencedChannelRuntime> | undefined;
  let innerResolved: FencedChannelRuntime | undefined;
  let currentAgent: SessionAgent | undefined;
  let currentAgentKey: string | undefined;
  const sharedStorage = options.storage ?? createMemoryStorage();
  const inFlight = new Set<Promise<unknown>>();
  const runningBySession = new Map<string, number>();
  const claimedTokens = new Map<string, string>();
  const sessionIds = new Set<string>();

  const track = <T>(sessionId: string | undefined, promise: Promise<T>): Promise<T> => {
    inFlight.add(promise);
    if (sessionId !== undefined) {
      runningBySession.set(sessionId, (runningBySession.get(sessionId) ?? 0) + 1);
    }
    const cleanup = () => {
      inFlight.delete(promise);
      if (sessionId !== undefined) {
        const next = (runningBySession.get(sessionId) ?? 1) - 1;
        if (next <= 0) runningBySession.delete(sessionId);
        else runningBySession.set(sessionId, next);
      }
    };
    promise.then(cleanup, cleanup);
    return promise;
  };

  const resolveAgent = async (): Promise<SessionAgent> => {
    const rawAgent = (config as { readonly agent?: SessionAgent | (() => SessionAgent) }).agent;
    if (rawAgent !== undefined) {
      const next = typeof rawAgent === "function" ? rawAgent() : rawAgent;
      currentAgent = next;
      return next;
    }
    if (config.compiledArtifactsSource !== undefined) {
      const next = await resolveSessionAgentFromSource({
        compiledArtifactsSource: config.compiledArtifactsSource,
      });
      if (currentAgent === undefined || next.config !== currentAgent.config) {
        currentAgent = next;
      }
      return currentAgent;
    }
    throw new Error("CompiledTestRuntime requires either `agent` or `compiledArtifactsSource`.");
  };

  const ensureInner = async (refresh = false): Promise<FencedChannelRuntime> => {
    if (innerResolved !== undefined) {
      if (refresh) {
        const next = await resolveAgent();
        const nextKey = `${next.id}:${next.revision ?? ""}`;
        if (nextKey !== currentAgentKey) {
          currentAgentKey = nextKey;
        }
      }
      return innerResolved;
    }
    if (innerPromise === undefined) {
      innerPromise = resolveAgent().then((agent) => {
        currentAgentKey = `${agent.id}:${agent.revision ?? ""}`;
        const rt = createFencedChannelRuntime(
          { ...config, agent: () => currentAgent! },
          definedFields({
            callbackBaseUrl: options.callbackBaseUrl,
            storage: sharedStorage,
          }),
        );
        innerResolved = rt;
        return rt;
      });
    }
    const rt = await innerPromise;
    if (refresh) await resolveAgent();
    return rt;
  };

  const releaseHost = registerHost({
    cancelRun: () => undefined,
    deliver: async (token, payload) => {
      const logical = logicalSessionInboxToken(token) ?? token;
      const cmd = payload as SessionCommand;
      if (typeof cmd !== "object" || cmd === null || typeof cmd.kind !== "string") {
        return undefined;
      }
      const sid =
        claimedTokens.get(logical) ??
        [...sessionIds].find((id) => sessionCommandHookToken(id) === logical);
      if (sid === undefined) return undefined;
      const inner = await ensureInner(true);
      await track(sid, inner.dispatchSession({ command: cmd, sessionId: sid }));
      return "delivered";
    },
    runEnded: () => undefined,
  });

  return {
    async createSession(input) {
      const inner = await ensureInner(true);
      const handle = await track(undefined, inner.createSession(input));
      sessionIds.add(handle.sessionId);
      if (input.continuationToken !== undefined) {
        claimedTokens.set(input.continuationToken, handle.sessionId);
      }
      return handle;
    },
    async dispatchContinuation(input) {
      const inner = await ensureInner(true);
      if (input.command.kind === "reset") claimedTokens.delete(input.continuationToken);
      return await track(undefined, inner.dispatchContinuation(input));
    },
    async dispatchSession(input) {
      const inner = await ensureInner(true);
      return await track(input.sessionId, inner.dispatchSession(input));
    },
    async prewarmSession(sessionId) {
      const inner = await ensureInner();
      return await inner.prewarmSession!(sessionId);
    },
    async resolveContinuation(token) {
      const inner = await ensureInner();
      return await inner.resolveContinuation(token);
    },
    async getEventStream(sessionId, opts) {
      const inner = await ensureInner();
      return await inner.getEventStream(sessionId, opts);
    },
    async getLineStream(sessionId, opts) {
      const inner = await ensureInner();
      return await inner.getLineStream(sessionId, opts);
    },
    async getStreamTailIndex(sessionId) {
      const inner = await ensureInner();
      return await inner.getStreamTailIndex(sessionId);
    },
    async getStreamTailInfo(sessionId) {
      const inner = await ensureInner();
      return await inner.getStreamTailInfo!(sessionId);
    },
    async readChildBinding(parentSessionId, childSessionId) {
      const inner = await ensureInner();
      return await inner.readChildBinding!(parentSessionId, childSessionId);
    },
    async startEntry(entry) {
      const inner = await ensureInner(true);
      const ser = entry.serializedContext;
      const ch = ser["eve.channel"] as
        | { readonly kind?: string; readonly name?: string }
        | undefined;
      const continuationToken =
        typeof ser["eve.continuationToken"] === "string" ? ser["eve.continuationToken"] : undefined;
      const auth = (ser["eve.auth"] as SessionAuthContext | null | undefined) ?? null;
      const created = await track(
        undefined,
        inner.createSession({
          adapter: { kind: ch?.kind ?? "http" },
          auth,
          ...(ch?.name !== undefined && { channelName: ch.name }),
          ...(continuationToken !== undefined && { continuationToken }),
          ...(entry.idempotencyKey !== undefined && { idempotencyKey: entry.idempotencyKey }),
          input: entry.input,
          serializedContext: ser,
        } as Parameters<FencedChannelRuntime["createSession"]>[0]),
      );
      sessionIds.add(created.sessionId);
      if (continuationToken !== undefined) {
        claimedTokens.set(continuationToken, created.sessionId);
      }
      return { sessionId: created.sessionId };
    },
    holds: (token) => claimedTokens.has(token),
    stepsRunning: (sessionId) => runningBySession.get(sessionId) ?? 0,
    async settled(sessionId) {
      while ((runningBySession.get(sessionId) ?? 0) > 0) {
        await Promise.allSettled(inFlight);
      }
    },
    async idle() {
      while (inFlight.size > 0) {
        await Promise.allSettled(inFlight);
      }
    },
    async dispose() {
      releaseHost();
      claimedTokens.clear();
      sessionIds.clear();
      if (innerPromise !== undefined) {
        const inner = await innerPromise.catch(() => undefined);
        await inner?.dispose();
      }
    },
  };
}
