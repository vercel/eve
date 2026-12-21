import { seedChannelState, type ChannelAdapter } from "#channel/adapter.js";
import { attachCommandDelivery, getAttachedCommandDelivery } from "#channel/delivery.js";
import type {
  DeliverPayload,
  PrincipalPolicy,
  RunHandle,
  RunInput,
  Runtime,
  SessionAuthContext,
  TurnCaller,
} from "#channel/types.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import { mcpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import { registerHost, registerInProcessRun, registerSessionLineStore } from "#execution/hosts.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import { buildInvocationAttributes } from "#execution/invocation/metadata.js";
import {
  SESSION_MEMBERS_ATTRIBUTE,
  sessionAddressAttributes,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import { linesPrefix } from "#hosts/fenced/session-lines.js";
import { sessionStorageKey, type ChannelBindingRecord } from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import {
  emptySessionView,
  foldEvents,
  openInteractions,
} from "#protocol/session-projection/public-view.js";
import type { Interaction } from "#protocol/session-projection/ui-selectors.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import {
  holdSessionAgent,
  resolveHeldSessionAgent,
  type SessionAgent,
} from "#execution/session/session-agent.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import { readClientContext } from "#shared/client-context.js";
import type { Delivery } from "#shared/delivery.js";
import { readInputText } from "#shared/input-text.js";
import { parseAnswers } from "#shared/input.js";
import type { JsonObject, JsonValue } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
import { createUlid } from "#shared/ulid.js";

import {
  createEmbeddedChannelRuntime,
  prepareAdapterDelivery,
  resolveAdapterHistoryFiles,
  toReadable,
} from "./channel-dispatch.js";
import { storage as storageStrategy } from "./fenced-strategy.js";
import { getRuntimeBackend, registerLoadedAgent } from "./internal.js";
import { extractSessionIdFromAuthHookToken } from "./oauth-callback.js";
import { createAgent } from "./server-runtime.js";
import type { RuntimeSessionHandle } from "./types.js";

export interface FencedChannelRuntime extends Runtime {
  dispose(): Promise<void>;
}

export type EmbeddedSession = RuntimeSessionHandle & {
  pending(): Promise<readonly Interaction[]>;
};

const channelKeyOf = (name?: string, kind?: string) =>
  name && name !== "http" ? name : kind?.startsWith("channel:") ? kind.slice(8) : undefined;

const channelsOf = (agent: SessionAgent) =>
  (agent.channels?.() ?? []).filter(
    (e): e is typeof e & { readonly definition: NonNullable<typeof e.definition> } =>
      e.definition !== undefined,
  );

function loadedAgentOf(
  agent: SessionAgent,
  options?: {
    readonly createChannelRuntime?: () => Runtime;
    readonly sessionAgent?: () => SessionAgent;
  },
) {
  if (agent.config === undefined) {
    throw new Error(`Session agent "${agent.id}" is missing its AgentConfig.`);
  }
  return registerLoadedAgent({
    compiledTaskSubagents: true,
    config: agent.config,
    ...(options?.createChannelRuntime !== undefined && {
      createChannelRuntime: options.createChannelRuntime,
    }),
    id: agent.id,
    name: agent.name,
    resolveModel: agent.resolveModel ?? ((ref) => resolveRuntimeModelReference(ref)),
    ...(options?.sessionAgent !== undefined && { sessionAgent: options.sessionAgent }),
  });
}

async function purgeSessionStorage(storage: SessionStorage, sid: string): Promise<void> {
  const entry = await storage.get(sessionStorageKey(sid));
  if (entry !== undefined) {
    try {
      const rec = JSON.parse(entry.value) as {
        readonly historyChunkIds?: readonly string[];
        readonly retiredChunkIds?: readonly string[];
      };
      for (const id of [...(rec.historyChunkIds ?? []), ...(rec.retiredChunkIds ?? [])]) {
        await storage.delete(`chunk:${id}`);
      }
    } catch {}
    await storage.delete(sessionStorageKey(sid));
  }
  for (const key of await storage.list(linesPrefix(sid))) await storage.delete(key);
}

interface EmbeddedOwner {
  openSession(identity: SessionAuthContext | null, disposeOnEnd: boolean): EmbeddedSession;
}

const embeddedOwners = new WeakMap<FencedChannelRuntime, EmbeddedOwner>();

export function createFencedChannelRuntime(
  config: Omit<SessionRuntimeConfig, "agent"> & {
    readonly agent: SessionAgent | (() => SessionAgent);
  },
  options: { readonly callbackBaseUrl?: string; readonly storage?: SessionStorage } = {},
): FencedChannelRuntime {
  const getAgent = () => {
    const base = typeof config.agent === "function" ? config.agent() : config.agent;
    if (base.reference.kind === "runtime") {
      try {
        return resolveHeldSessionAgent(base.reference.id);
      } catch {}
    }
    return base;
  };
  const sessionStorage = options.storage ?? createMemoryStorage();
  const callbackBaseUrl = options.callbackBaseUrl?.replace(/\/$/, "");
  const continuations = new Map<string, string>();
  const sessions = new Map<
    string,
    {
      activeAuth?: SessionAuthContext | null;
      activeCaller?: TurnCaller;
      activeCallerWatcher?: AbortController;
      readonly adapter?: ChannelAdapter;
      readonly channelKey?: string;
      readonly channelKind: string;
      readonly continuationToken?: string;
      readonly delegated?: boolean;
      ended: boolean;
      pendingHistory?: readonly import("#shared/session-history.js").SessionHistoryMessage[];
      readonly retention?: number | "default";
    }
  >();
  const releases: (() => void)[] = [];
  let disposed = false;

  const initialAgent = getAgent();
  if (initialAgent.reference.kind === "runtime") releases.push(holdSessionAgent(initialAgent));

  let currentAgent: SessionAgent = initialAgent;
  let adapters = new Map(channelsOf(initialAgent).map((e) => [e.name, e.definition.adapter]));
  const initialChannels = channelsOf(initialAgent);
  let runtimeRef: FencedChannelRuntime | undefined;
  const eve = createAgent(
    () =>
      loadedAgentOf(getAgent(), {
        createChannelRuntime: () => runtimeRef!,
        sessionAgent: getAgent,
      }),
    definedFields({
      callbackBaseUrl,
      channels: initialChannels.length
        ? Object.fromEntries(initialChannels.map((e) => [e.name, e.definition]))
        : undefined,
      storage: storageStrategy(sessionStorage),
    }),
  );
  const backend = getRuntimeBackend(eve);
  const alarmTimer = setInterval(() => {
    if (!disposed) void backend.wakeDueSessions().catch(() => undefined);
  }, 250);
  alarmTimer.unref?.();
  const encoder = new TextEncoder();
  function missingStream(sid: string): never {
    const error = new Error(`Session "${sid}" has no stream here.`);
    error.name = "WorkflowRunNotFoundError";
    throw error;
  }
  const lineStore: SessionLineStore = {
    assertReadable: async (sid) => {
      if ((await backend.readRecord(sid)) === undefined) missingStream(sid);
    },
    readable: (sid, startIndex = 0) => {
      const ac = new AbortController();
      const iterator = backend
        .streamLines(sid, { follow: true, signal: ac.signal, startIndex })
        [Symbol.asyncIterator]();
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          const next = await iterator.next();
          if (next.done) controller.close();
          else controller.enqueue(encoder.encode(`${JSON.stringify(next.value.line)}\n`));
        },
        async cancel() {
          ac.abort();
          await iterator.return?.();
        },
      });
    },
    tail: async (sid) => {
      const rec = await backend.readRecord(sid);
      if (rec === undefined) missingStream(sid);
      return (rec.nextLineSeq ?? 0) - 1;
    },
    tailInfo: async (sid) => {
      const rec = await backend.readRecord(sid);
      if (rec === undefined) missingStream(sid);
      return { closed: rec.linesClosed === true, tailIndex: (rec.nextLineSeq ?? 0) - 1 };
    },
  };
  const registerAliases = (sid: string, tokens: readonly string[] | undefined) => {
    if (!tokens?.length || sessions.get(sid)?.ended) return;
    for (const token of tokens) continuations.set(token, sid);
  };
  backend.setContinuationAliasListener?.(registerAliases);
  releases.push(
    registerHost({
      cancelRun: () => undefined,
      deliver: async (token, payload) => {
        if (
          typeof payload !== "object" ||
          payload === null ||
          !("kind" in payload) ||
          payload.kind !== "authorization-callback"
        ) {
          return undefined;
        }
        const sid = extractSessionIdFromAuthHookToken(token);
        const rootSid = sid?.includes("::sub::") ? sid.slice(0, sid.indexOf("::sub::")) : sid;
        if (!sid || !rootSid || !sessions.has(rootSid) || sessions.get(rootSid)?.ended)
          return undefined;
        const item = (
          payload as {
            readonly payloads?: readonly {
              readonly authorizationCallback?: Parameters<
                NonNullable<typeof backend.deliverAuthorizationCallback>
              >[1];
            }[];
          }
        ).payloads?.[0]?.authorizationCallback;
        if (!item) return undefined;
        await backend.deliverAuthorizationCallback?.(rootSid, item);
        return "delivered";
      },
      runEnded: () => undefined,
    }),
  );

  const syncAgent = () => {
    const agent = getAgent();
    if (agent !== currentAgent) {
      currentAgent = agent;
      adapters = new Map(channelsOf(agent).map((e) => [e.name, e.definition.adapter]));
      backend.invalidateAgents?.();
    }
  };

  const onSessionEnded = (sid: string) => {
    const meta = sessions.get(sid);
    if (!meta) return;
    meta.ended = true;
    for (const [token, holder] of continuations) if (holder === sid) continuations.delete(token);
    if (meta.retention === 0) {
      void (async () => {
        for (let attempt = 0; attempt < 20; attempt += 1) {
          const rec = await backend.readRecord(sid).catch(() => undefined);
          if (rec === undefined || rec.ownerId === undefined) break;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await purgeSessionStorage(sessionStorage, sid);
      })().catch(() => undefined);
    }
  };

  const watchRemoteCaller = (
    sid: string,
    caller: TurnCaller,
    startIndex: number,
  ): AbortController => {
    const ac = new AbortController();
    const url = caller.replyTo.kind === "callback" ? caller.replyTo.url : undefined;
    if (url === undefined) return ac;
    void (async () => {
      let lastReply = "";
      let totalUsage:
        | {
            cacheReadTokens: number;
            cacheWriteTokens: number;
            inputTokens: number;
            outputTokens: number;
          }
        | undefined;
      const callsById = new Map<
        string,
        { readonly callId: string; readonly input?: JsonValue; readonly name: string }
      >();
      try {
        for await (const event of eve.session(sid).stream({
          follow: true,
          signal: ac.signal,
          startIndex,
        })) {
          if (event.type === "call.requested") {
            callsById.set(event.data.callId, {
              callId: event.data.callId,
              ...(event.data.input !== undefined && { input: event.data.input }),
              name: event.data.capability.name,
            });
          } else if (
            event.type === "content.completed" &&
            event.data.kind === "text" &&
            event.data.phase === "reply" &&
            typeof event.data.value === "string"
          ) {
            lastReply = event.data.value;
          } else if (event.type === "usage.recorded") {
            const u = event.data.usage;
            totalUsage = {
              cacheReadTokens: (totalUsage?.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0),
              cacheWriteTokens: (totalUsage?.cacheWriteTokens ?? 0) + (u.cacheWriteTokens ?? 0),
              inputTokens: (totalUsage?.inputTokens ?? 0) + (u.inputTokens ?? 0),
              outputTokens: (totalUsage?.outputTokens ?? 0) + (u.outputTokens ?? 0),
            };
          } else if (
            event.type === "interaction.opened" ||
            event.type === "interaction.settled" ||
            event.type === "response.admitted" ||
            event.type === "response.settled"
          ) {
            const data =
              event.type === "interaction.opened" && event.data.origin === undefined
                ? (() => {
                    const call =
                      "callId" in event.data.subject
                        ? callsById.get(event.data.subject.callId)
                        : undefined;
                    return {
                      ...event.data,
                      origin: {
                        ...(call !== undefined && { call }),
                        interactionId: event.data.interactionId,
                        sessionId: sid,
                      },
                    };
                  })()
                : event.data;
            await fetch(url, {
              body: JSON.stringify({
                callId: caller.callId,
                childSessionId: sid,
                events: [{ data, type: event.type }],
                kind: "subagent-interaction",
                subagentName: caller.subagentName,
              }),
              headers: { "content-type": "application/json" },
              method: "POST",
            }).catch(() => undefined);
          } else if (event.type === "turn.settled") {
            const failed = event.data.outcome === "failed";
            const cancelled = event.data.outcome === "cancelled";
            const errorMessage = failed
              ? (event.data.error?.message ?? "Subagent failed.")
              : cancelled
                ? "The subagent turn was cancelled."
                : undefined;
            const usageDelta = totalUsage ?? {
              cacheReadTokens: 0,
              cacheWriteTokens: 0,
              inputTokens: 0,
              outputTokens: 0,
            };
            const body =
              errorMessage !== undefined
                ? {
                    callId: caller.callId,
                    error: { message: errorMessage },
                    kind: "turn.failed",
                    outcome: {
                      kind: "parked",
                      result: {
                        error: { message: errorMessage },
                        kind: "failed",
                      },
                      usageDelta,
                    },
                    sessionId: sid,
                    subagentName: caller.subagentName,
                  }
                : {
                    callId: caller.callId,
                    kind: "turn.completed",
                    outcome: {
                      kind: "parked",
                      result: {
                        kind: "succeeded",
                        output: lastReply,
                      },
                      usageDelta,
                    },
                    output: lastReply,
                    sessionId: sid,
                    subagentName: caller.subagentName,
                  };
            await fetch(url, {
              body: JSON.stringify(body),
              headers: { "content-type": "application/json" },
              method: "POST",
            }).catch(() => undefined);
            ac.abort();
            return;
          } else if (event.type === "session.ended") {
            ac.abort();
            return;
          }
        }
      } catch {
        return;
      }
    })();
    return ac;
  };

  const send = async (
    sid: string,
    payload: DeliverPayload,
    override: ChannelAdapter | undefined,
    opts: {
      readonly auth?: SessionAuthContext | null;
      readonly caller?: TurnCaller;
      readonly deliveryId?: string;
      readonly principalPolicy?: PrincipalPolicy;
      readonly reply?: boolean;
      readonly turnPolicy?: "queue" | "steer";
      readonly typedAnswers?: boolean;
    },
  ): Promise<Delivery> => {
    syncAgent();
    const meta = sessions.get(sid);
    const existingRecord = await backend.readRecord(sid);
    if (
      opts.deliveryId !== undefined &&
      (existingRecord?.deliveredIds?.includes(opts.deliveryId) ||
        existingRecord?.pendingInputs.some((entry) =>
          entry.deliveries?.some((d) => d.deliveryId === opts.deliveryId),
        ))
    ) {
      return {
        deliveryId: opts.deliveryId,
        result: async () => ({
          data: undefined,
          deliveryId: opts.deliveryId!,
          interactions: [],
          outcome: "ignored",
          reply: undefined,
          sessionEnded: false,
          sessionId: sid,
          status: "completed",
        }),
        sessionId: sid,
        stream: () => ({
          async *[Symbol.asyncIterator]() {},
        }),
      };
    }
    if (opts.caller !== undefined && meta !== undefined) {
      meta.activeCallerWatcher?.abort();
      meta.activeCaller = opts.caller;
      const startIndex = existingRecord?.nextLineSeq ?? 0;
      meta.activeCallerWatcher = watchRemoteCaller(sid, opts.caller, startIndex);
    }
    const compiled = meta?.channelKey ? adapters.get(meta.channelKey) : undefined;
    const adapter = override?.deliver ? override : (compiled ?? override ?? meta?.adapter);
    const activeTurnAuth =
      existingRecord?.ownerId !== undefined
        ? (existingRecord.auth?.current ?? meta?.activeAuth ?? null)
        : undefined;
    if (
      meta !== undefined &&
      opts.auth !== undefined &&
      (activeTurnAuth === undefined || opts.principalPolicy !== "retain")
    ) {
      meta.activeAuth = opts.auth;
    }
    const prepared =
      opts.reply === true
        ? {
            adapterCtxPair: undefined,
            channelMeta: undefined,
            contextPatch: undefined,
            continuationAliases: undefined,
            stepInput: { message: payload.message },
          }
        : await prepareAdapterDelivery({
            activeTurnAuth,
            adapter,
            auth: opts.auth,
            channelKey: compiled ? meta!.channelKey : undefined,
            continuationToken: meta?.continuationToken,
            existingBinding: adapter?.deliver ? existingRecord?.channel : undefined,
            payload,
            persistedContext: existingRecord?.userState,
            principalPolicy: opts.principalPolicy,
            sessionId: sid,
          });
    const { adapterCtxPair, channelMeta, contextPatch, continuationAliases, stepInput } = prepared;
    if (contextPatch !== undefined) {
      await backend.patchSerializedContext?.(sid, contextPatch);
    }
    registerAliases(sid, continuationAliases);
    const hasAcceptedContent =
      stepInput !== undefined &&
      (stepInput.message !== undefined ||
        (stepInput.context?.length ?? 0) > 0 ||
        (stepInput.answers?.length ?? 0) > 0);
    const rawHistory = [
      ...(hasAcceptedContent ? (meta?.pendingHistory ?? []) : []),
      ...(stepInput?.history ?? payload.history ?? []),
    ];
    if (meta !== undefined && hasAcceptedContent) meta.pendingHistory = undefined;
    const history =
      rawHistory.length > 0 && adapter?.fetchFile !== undefined && adapterCtxPair !== undefined
        ? await resolveAdapterHistoryFiles(
            rawHistory,
            adapter,
            adapterCtxPair.ctx,
            adapterCtxPair.container,
          )
        : rawHistory;
    const clientContext = (stepInput && readClientContext(stepInput)) ?? readClientContext(payload);
    const typedAnswers =
      opts.typedAnswers === false || meta?.delegated === true ? false : opts.typedAnswers;
    const d = await backend.deliverStepInput(
      sid,
      definedFields({
        ...stepInput,
        ...opts,
        channelMeta,
        clientContext: clientContext?.length ? clientContext : undefined,
        deliveryPrincipal: opts.auth
          ? { id: opts.auth.principalId, type: opts.auth.principalType ?? "user" }
          : undefined,
        deliverySource: { channel: meta?.channelKind ?? "http" },
        history: history.length ? history : undefined,
        inputText: stepInput ? readInputText(stepInput) : undefined,
        preserveAuthAttributes: adapter?.preserveAuthAttributes,
        typedAnswers,
        uploadPolicy: adapter?.uploadPolicy,
      }),
    );
    void d.result().then(
      (r) => {
        if (r.sessionEnded) onSessionEnded(sid);
      },
      () => undefined,
    );
    return d;
  };

  const embedded = createEmbeddedChannelRuntime(eve, backend, {
    async createSession(input: RunInput): Promise<RunHandle> {
      syncAgent();
      const existing = input.continuationToken
        ? continuations.get(input.continuationToken)
        : undefined;
      if (existing && !sessions.get(existing)?.ended) {
        const res = input.continuationConflictCommand
          ? await embedded.dispatchSession({
              command: input.continuationConflictCommand,
              sessionId: existing,
            })
          : undefined;
        const deliveryId =
          res !== undefined && "deliveryId" in res && typeof res.deliveryId === "string"
            ? res.deliveryId
            : undefined;
        const handle: RunHandle = {
          claimedContinuation: false,
          ...(deliveryId !== undefined && { deliveryId }),
          events: toReadable(eve.session(existing).stream()),
          sessionId: existing,
        };
        const attached = res !== undefined ? getAttachedCommandDelivery(res) : undefined;
        return attached !== undefined ? attachCommandDelivery(handle, attached) : handle;
      }
      const prepared = await prepareInitialEntry({ agent: getAgent() }, input);
      const sid = `session_${createUlid()}`;
      const key = channelKeyOf(input.channelName, input.adapter.kind);
      const delegated =
        input.parent !== undefined ||
        input.adapter.kind === "subagent" ||
        hasDelegatedSessionContext(prepared.serializedContext);
      const meta: {
        activeCaller?: TurnCaller;
        activeCallerWatcher?: AbortController;
        readonly adapter?: ChannelAdapter;
        readonly channelKey?: string;
        readonly channelKind: string;
        readonly continuationToken?: string;
        readonly delegated?: boolean;
        ended: boolean;
        pendingHistory?: readonly import("#shared/session-history.js").SessionHistoryMessage[];
        readonly retention?: number | "default";
      } = {
        adapter: input.adapter,
        channelKey: key,
        channelKind: input.adapter.kind,
        continuationToken: input.continuationToken,
        ...(delegated && { delegated: true }),
        ended: false,
        retention: prepared.entry.retention,
      };
      sessions.set(sid, meta);
      if (meta.continuationToken) continuations.set(meta.continuationToken, sid);
      const createdAt = new Date();
      const attributes = {
        [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(input),
        ...(input.parent === undefined && sessionAddressAttributes(input.continuationToken)),
        ...(input.externalInvocation && buildInvocationAttributes(input.externalInvocation)),
      };
      releases.push(
        registerSessionLineStore(sid, lineStore),
        registerInProcessRun(sid, () => ({
          attributes,
          createdAt,
          runId: sid,
          status: meta.ended ? "completed" : "running",
        })),
      );
      const chAdapter = key ? adapters.get(key) : undefined;
      const ch: ChannelBindingRecord | undefined =
        key && chAdapter
          ? definedFields({
              auth: input.auth ?? null,
              channelKey: key,
              continuationToken: meta.continuationToken,
              dispatchedSeq: -1,
              state: JSON.parse(
                JSON.stringify(
                  seedChannelState(
                    chAdapter.state,
                    typeof input.adapter.state === "object" && input.adapter.state !== null
                      ? (input.adapter.state as Record<string, unknown>)
                      : undefined,
                  ),
                ),
              ) as JsonObject,
            })
          : undefined;
      const rawExtraContext = (
        input as RunInput & { readonly serializedContext?: Readonly<Record<string, unknown>> }
      ).serializedContext;
      const { "eve.channel": _c, ...fencedContext } = {
        ...prepared.serializedContext,
        ...rawExtraContext,
      };
      await backend.seedHistory(sid, [], ch, fencedContext);
      const answerText = readInputText(input.input);
      const hasContent =
        input.input.message !== undefined || (input.input.context?.length ?? 0) > 0;
      if (!hasContent && input.input.history?.length) {
        meta.pendingHistory = input.input.history;
      } else if (!hasContent) {
        await backend.prewarm(sid);
      }
      const initialCaller: TurnCaller | undefined =
        input.callback !== undefined
          ? {
              callId: input.callback.callId,
              replyTo: {
                kind: "callback",
                token: input.callback.token,
                url: input.callback.url,
              },
              subagentName: input.callback.subagentName,
            }
          : undefined;
      const d = hasContent
        ? await send(
            sid,
            {
              ...input.input,
              ...(answerText !== undefined && { answerText }),
            },
            input.adapter,
            {
              auth: input.auth,
              ...(initialCaller !== undefined && { caller: initialCaller, typedAnswers: false }),
              deliveryId: input.idempotencyKey ?? prepared.input.delivery?.deliveryId,
              principalPolicy: input.continuationConflictCommand?.principalPolicy,
              turnPolicy: input.continuationConflictCommand?.turnPolicy,
            },
          )
        : undefined;
      const deliveryId = d?.deliveryId ?? prepared.input.delivery?.deliveryId;
      const handle: RunHandle = {
        ...(deliveryId && { deliveryId }),
        events: toReadable(eve.session(sid).stream()),
        sessionId: sid,
      };
      return d ? attachCommandDelivery(handle, d) : handle;
    },
    getStreamTailIndex: async (sid) => {
      const meta = sessions.get(sid);
      if (meta?.ended === true && meta.retention === 0) {
        const error = new Error(`Session "${sid}" has expired.`);
        error.name = "RunExpiredError";
        throw error;
      }
      const rec = await backend.readRecord(sid);
      if (rec === undefined) missingStream(sid);
      return (rec.nextLineSeq ?? 0) - 1;
    },
    isSessionExpired: (sid) => {
      const meta = sessions.get(sid);
      return meta?.ended === true && meta.retention === 0;
    },
    onSessionEnded,
    resolveActiveSessionId: async (t) => {
      const sid = continuations.get(t);
      if (sid === undefined) return undefined;
      const meta = sessions.get(sid);
      if (!meta || meta.ended) return undefined;
      const rec = await backend.readRecord(sid);
      if (rec?.linesClosed === true) {
        onSessionEnded(sid);
        return undefined;
      }
      return sid;
    },
    send,
    waitUntil: (task) => void task.catch(() => undefined),
  });

  const isLive = async (sid: string): Promise<boolean> => {
    const meta = sessions.get(sid);
    if (!meta || meta.ended) return false;
    const rec = await backend.readRecord(sid);
    if (rec?.linesClosed === true) {
      onSessionEnded(sid);
      return false;
    }
    return true;
  };

  const runtime: FencedChannelRuntime = {
    createSession: (i) => embedded.createSession(i),
    dispatchContinuation: (i) => (syncAgent(), embedded.dispatchContinuation(i)),
    dispatchSession: async <TCommand extends import("#channel/types.js").SessionCommand>(
      i: Parameters<Runtime["dispatchSession"]>[0] & { readonly command: TCommand },
    ): Promise<import("#channel/types.js").SessionCommandResult<TCommand>> => {
      syncAgent();
      if (!(await isLive(i.sessionId))) {
        return (
          i.command.kind === "reset"
            ? { status: "no_active_session" }
            : i.command.kind === "cancel"
              ? { status: "no_active_turn" }
              : { status: "session_not_active" }
        ) as import("#channel/types.js").SessionCommandResult<TCommand>;
      }
      const res = await embedded.dispatchSession(i);
      if (i.command.kind === "reset") onSessionEnded(i.sessionId);
      return res as import("#channel/types.js").SessionCommandResult<TCommand>;
    },
    getEventStream: (sid, o) => embedded.getEventStream(sid, o),
    getLineStream: (sid, o) => embedded.getLineStream(sid, o),
    getStreamTailIndex: (sid) => embedded.getStreamTailIndex(sid),
    getStreamTailInfo: async (sid) => {
      const rec = await backend.readRecord(sid);
      if (rec === undefined) missingStream(sid);
      return { closed: rec.linesClosed === true, tailIndex: (rec.nextLineSeq ?? 0) - 1 };
    },
    prewarmSession: async (sid) => ({
      status: (await isLive(sid)) ? "ready" : "no_active_session",
    }),
    readChildBinding: readRemoteChildBinding,
    resolveContinuation: (t) => embedded.resolveContinuation(t),
    async dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(alarmTimer);
      try {
        await eve.close();
      } finally {
        for (const release of releases.splice(0)) release();
        await mcpClientPool.closeIdle();
        sandboxConnectionPool.clear();
        mcpToolCatalogCache.clear();
      }
    },
  };
  runtimeRef = runtime;

  embeddedOwners.set(runtime, {
    openSession(auth, disposeOnEnd) {
      const sid = `session_${createUlid()}`;
      const retention = getAgent().settings.retention;
      const meta = { channelKind: "http", ended: false, retention };
      sessions.set(sid, meta);
      const createdAt = new Date();
      releases.push(
        registerSessionLineStore(sid, lineStore),
        registerInProcessRun(sid, () => ({
          attributes: {},
          createdAt,
          runId: sid,
          status: meta.ended ? "completed" : "running",
        })),
      );
      const handle = eve.session(sid);
      return {
        ...handle,
        cancel: (opts) => (syncAgent(), handle.cancel(opts)),
        clear: () => (syncAgent(), handle.clear()),
        compact: () => (syncAgent(), handle.compact()),
        async end(): Promise<Delivery> {
          syncAgent();
          let d: Delivery;
          try {
            d = await handle.end();
          } catch (error) {
            meta.ended = true;
            if (retention === 0) await purgeSessionStorage(sessionStorage, sid).catch(() => {});
            if (disposeOnEnd) await runtime.dispose().catch(() => {});
            throw error;
          }
          const settled = d.result().finally(async () => {
            meta.ended = true;
            if (retention === 0) await purgeSessionStorage(sessionStorage, sid).catch(() => {});
            if (disposeOnEnd) await runtime.dispose().catch(() => {});
          });
          void settled.catch(() => {});
          return { ...d, result: () => settled };
        },
        async pending() {
          const events = [];
          for await (const e of handle.stream({ follow: false })) events.push(e);
          return openInteractions(foldEvents(emptySessionView(), events));
        },
        respond: (answers, opts = {}) => (
          syncAgent(),
          handle.respond(parseAnswers(answers), { ...opts, auth })
        ),
        send: (message, opts = {}) => (syncAgent(), handle.send(message, { ...opts, auth })),
      };
    },
  });

  return runtime;
}

export async function createEmbeddedSession(
  agent: SessionAgent,
  options: {
    readonly identity?: SessionAuthContext | null;
    readonly runtime?: FencedChannelRuntime;
    readonly storage?: SessionStorage;
  } = {},
): Promise<EmbeddedSession> {
  const owns = options.runtime === undefined;
  const runtime =
    options.runtime ?? createFencedChannelRuntime({ agent }, { storage: options.storage });
  const owner = embeddedOwners.get(runtime);
  if (owner === undefined) {
    if (owns) await runtime.dispose().catch(() => {});
    throw new Error("createEmbeddedSession() requires a FencedChannelRuntime.");
  }
  try {
    return owner.openSession(options.identity ?? null, owns);
  } catch (error) {
    if (owns) await runtime.dispose().catch(() => {});
    throw error;
  }
}
