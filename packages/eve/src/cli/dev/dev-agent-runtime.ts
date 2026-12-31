import { randomUUID } from "node:crypto";

import type { RunInput, Runtime, SessionAuthContext } from "#channel/types.js";
import { readRemoteChildBinding } from "#hosts/runtime/workflow-host.js";
import { registerInProcessRun, registerSessionLineStore } from "#execution/hosts.js";
import {
  INVOCATION_OWNER_ATTRIBUTE,
  INVOCATION_TOKEN_ATTRIBUTE,
} from "#execution/invocation/metadata.js";
import { SESSION_AGENT_ATTRIBUTE } from "#execution/request-agent.js";
import {
  SESSION_MEMBERS_ATTRIBUTE,
  sessionAddressAttributes,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { storedProjection } from "#harness/session-machine/view.js";
import { createStoredLineStore } from "#hosts/fenced/session-lines.js";
import { parseSessionRecord } from "#hosts/fenced/session-record.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import { isDefinedModel } from "#models/definition.js";
import { createEmbeddedRuntime } from "#hosts/runtime/channel-route.js";
import { createStorageStrategy, type PlatformPubSub } from "#hosts/runtime/fenced-strategy.js";
import { registerLoadedAgent } from "#hosts/runtime/internal.js";
import { createServerAgent } from "#hosts/runtime/server-runtime.js";
import type { EveRuntime } from "#hosts/runtime/types.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import type { SessionHandle, SubagentReadable } from "#shared/session.js";

export interface DevAgentRuntime {
  readonly runtime: Runtime;
  createSession(options?: {
    readonly identity?: SessionAuthContext;
  }): SessionHandle & SubagentReadable;
  dispose(): Promise<void>;
}

function createInMemoryPubSub(): PlatformPubSub {
  const listeners = new Map<string, Set<() => void>>();
  return {
    async publish(sessionId) {
      const set = listeners.get(sessionId);
      if (set === undefined) return;
      for (const listener of Array.from(set)) listener();
    },
    subscribe(sessionId, onNotify) {
      let set = listeners.get(sessionId);
      if (set === undefined) {
        set = new Set();
        listeners.set(sessionId, set);
      }
      set.add(onNotify);
      return () => {
        set?.delete(onNotify);
        if (set?.size === 0) listeners.delete(sessionId);
      };
    },
  };
}

export function createDevAgentRuntime(
  getAgent: () => SessionAgent,
  options: { readonly callbackBaseUrl?: string } = {},
): DevAgentRuntime {
  const memStorage = createMemoryStorage();
  const sharedPubSub = createInMemoryPubSub();
  const sharedLines = createStoredLineStore(memStorage);
  const store = createStorageStrategy("storage", () => memStorage, {
    createPubSub: () => sharedPubSub,
    lines: sharedLines,
    sharedPubSub: true,
  });
  const continuationGenerations = new Map<string, number>();
  const channelAliases = new Map<string, string>();
  const registeredSessions = new Set<string>();
  const cleanups: Array<() => void> = [];
  let currentSource: SessionAgent | undefined;
  let currentEve: EveRuntime | undefined;
  let currentChannelRuntime: Runtime | undefined;
  let closed = false;

  const trackSession = async (sessionId: string, input?: RunInput): Promise<void> => {
    if (registeredSessions.has(sessionId)) return;
    registeredSessions.add(sessionId);
    const createdAt = new Date();
    const agentId =
      currentSource?.reference.kind === "runtime" ? currentSource.reference.id : undefined;
    const externalInvocation = input?.externalInvocation;
    const attributes: Record<string, string> = {
      ...(input !== undefined && {
        [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(input),
        ...(input.parent === undefined ? sessionAddressAttributes(input.continuationToken) : {}),
      }),
      ...(externalInvocation !== undefined && {
        [INVOCATION_OWNER_ATTRIBUTE]: externalInvocation.ownerKey,
        [INVOCATION_TOKEN_ATTRIBUTE]: externalInvocation.continuationToken,
      }),
      ...(agentId !== undefined && {
        [SESSION_AGENT_ATTRIBUTE]: agentId,
      }),
    };
    await sharedLines.prepare(sessionId);
    cleanups.push(registerSessionLineStore(sessionId, sharedLines));
    cleanups.push(
      sharedPubSub.subscribe(sessionId, () => {
        void sharedLines.refresh(sessionId).catch(() => {});
      }),
    );
    cleanups.push(
      registerInProcessRun(sessionId, () => ({
        attributes,
        createdAt,
        runId: sessionId,
        status: closed ? "completed" : "running",
      })),
    );
  };

  const ensureCurrent = (): { readonly eve: EveRuntime; readonly channel: Runtime } => {
    if (closed) {
      throw new Error("In-process development runtime is closed.");
    }
    const source = getAgent();
    if (
      currentEve !== undefined &&
      currentChannelRuntime !== undefined &&
      currentSource === source
    ) {
      return { channel: currentChannelRuntime, eve: currentEve };
    }
    if (source.config === undefined) {
      throw new Error("In-process development runtime requires a SessionAgent with config.");
    }
    const previous = currentEve;
    if (previous !== undefined) {
      void previous.close().catch(() => {});
    }
    const channels = source.config.channels;
    const agentInput = registerLoadedAgent({
      ...(source.appRoot !== undefined && { appRoot: source.appRoot }),
      config: source.config,
      id: source.id,
      ...(source.name !== undefined && { name: source.name }),
      resolveModel: source.resolveModel ?? resolveRuntimeModelReference,
    });
    const eve = createServerAgent(
      agentInput,
      {
        ...(options.callbackBaseUrl !== undefined && { callbackBaseUrl: options.callbackBaseUrl }),
        ...(channels !== undefined &&
          Object.keys(channels).length > 0 && { channels: channels as never }),
        resolveModel: async (id) => {
          const resolved = await (source.resolveModel ?? resolveRuntimeModelReference)({ id });
          return isDefinedModel(resolved) ? resolved.id : resolved;
        },
        storage: store,
      },
      {
        channelAliases,
        onChildSession: (childSessionId, auth) =>
          trackSession(childSessionId, {
            auth,
            input: {},
          } as RunInput),
        workflowRuns: true,
      },
    );
    const channel = createEmbeddedRuntime(eve, { continuationGenerations });
    currentSource = source;
    currentEve = eve;
    currentChannelRuntime = channel;
    return { channel, eve };
  };

  const runtime: Runtime = {
    createSession: async (input) => {
      const result = await ensureCurrent().channel.createSession(input);
      await trackSession(result.sessionId, input);
      return result;
    },
    dispatchContinuation: (input) => ensureCurrent().channel.dispatchContinuation(input),
    dispatchSession: (input) => ensureCurrent().channel.dispatchSession(input),
    getEventStream: (sessionId, opts) => ensureCurrent().channel.getEventStream(sessionId, opts),
    getLineStream: (sessionId, opts) => ensureCurrent().channel.getLineStream(sessionId, opts),
    getStreamTailIndex: (sessionId) => ensureCurrent().channel.getStreamTailIndex(sessionId),
    getTurnState: (sessionId) => ensureCurrent().channel.getTurnState!(sessionId),
    hasRunnableOwner: (sessionId) => ensureCurrent().channel.hasRunnableOwner!(sessionId),
    prewarmSession: (sessionId) => ensureCurrent().channel.prewarmSession!(sessionId),
    readChildBinding: readRemoteChildBinding,
    resolveContinuation: (token, opts) => ensureCurrent().channel.resolveContinuation(token, opts),
  };

  return {
    runtime,
    createSession(sessionOptions): SessionHandle & SubagentReadable {
      const id = `dev_${randomUUID()}`;
      void trackSession(id);
      const identity = sessionOptions?.identity;
      return {
        id,
        send: (message, sendOptions) =>
          ensureCurrent()
            .eve.session(id)
            .send(message, {
              ...(identity !== undefined && { auth: identity }),
              ...sendOptions,
            }),
        respond: (answers, respondOptions) =>
          ensureCurrent()
            .eve.session(id)
            .respond(answers, {
              ...(identity !== undefined && { auth: identity }),
              ...respondOptions,
            }),
        cancel: (cancelOptions) => ensureCurrent().eve.session(id).cancel(cancelOptions),
        clear: () => ensureCurrent().eve.session(id).clear(),
        compact: () => ensureCurrent().eve.session(id).compact(),
        end: () => ensureCurrent().eve.session(id).end(),
        stream: (streamOptions) => ensureCurrent().eve.session(id).stream(streamOptions),
        agent: (target) => ensureCurrent().eve.session(id).agent(target),
      };
    },
    async dispose(): Promise<void> {
      const active = currentEve;
      if (active !== undefined) {
        const keys = await memStorage.list("session:");
        const activeSessionIds: string[] = [];
        for (const key of keys) {
          const entry = await memStorage.get(key);
          if (entry === undefined) continue;
          const record = parseSessionRecord(entry.value);
          if (
            !record.linesClosed &&
            (record.state === undefined ||
              storedProjection(record.state).view.session.status !== "ended")
          ) {
            activeSessionIds.push(record.sessionId);
          }
        }
        await Promise.allSettled(
          activeSessionIds.map(async (sid) => {
            const delivery = await active.session(sid).end();
            await delivery.result().catch(() => {});
          }),
        );
      }
      closed = true;
      currentEve = undefined;
      currentChannelRuntime = undefined;
      currentSource = undefined;
      if (active !== undefined) {
        await active.close();
      }
      for (const cleanup of cleanups.splice(0)) cleanup();
      registeredSessions.clear();
    },
  };
}
