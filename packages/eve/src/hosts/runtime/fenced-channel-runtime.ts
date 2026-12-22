import { seedChannelState, type ChannelAdapter } from "#channel/adapter.js";
import { attachCommandDelivery, getAttachedCommandDelivery } from "#channel/delivery.js";
import type {
  DeliverHookPayload,
  DeliverPayload,
  PrincipalPolicy,
  RunHandle,
  RunInput,
  Runtime,
  SessionAuthContext,
  SessionCommand,
  SessionCommandResult,
  TurnCaller,
} from "#channel/types.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import { mcpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
import { defaultContinuationDrivers } from "#execution/default-continuation-drivers.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import {
  registerHost,
  registerInProcessRun,
  registerSessionLineStore,
  resumeRoutedHook,
  resumeRoutedSessionInbox,
  type DurableHost,
  type SignInCallbacks,
} from "#execution/hosts.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import { buildInvocationAttributes } from "#execution/invocation/metadata.js";
import {
  SESSION_MEMBERS_ATTRIBUTE,
  sessionAddressAttributes,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { createInProcessRuns, type WorkflowFunction } from "#hosts/local/runs.js";
import { createInProcessToolStubs } from "#hosts/local/tool-stubs.js";
import { linesPrefix } from "#hosts/fenced/session-lines.js";
import { sessionStorageKey, type ChannelBindingRecord } from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import {
  emptySessionView,
  foldEvents,
  openInteractions,
} from "#protocol/session-projection/public-view.js";
import type { Interaction } from "#protocol/session-projection/ui-selectors.js";
import { resolveRuntimeModelReference } from "#runtime/agent/resolve-model.js";
import {
  holdSessionAgent,
  resolveHeldSessionAgent,
  type SessionAgent,
} from "#runtime/sessions/session-agent.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import { readClientContext } from "#shared/client-context.js";
import type { Delivery } from "#shared/delivery.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import { parseAnswers } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import { definedFields } from "#shared/objects.js";
import { isHookNotFound } from "#shared/run-errors.js";
import { isStoredLine } from "#protocol/session-events/envelope.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import { logicalSessionInboxToken } from "#shared/session-inbox-address.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
import { createUlid } from "#shared/ulid.js";
import { resolveLocalInitialTurnCaller } from "#subagents/initial-caller.js";

import {
  ChannelNotRegisteredError,
  createEmbeddedChannelRuntime,
  prepareAdapterDelivery,
  resolveAdapterHistoryFiles,
  toReadable,
  type RuntimeChannelRegistry,
} from "./channel-dispatch.js";
import { createTrackedDelivery } from "./delivery.js";
import { isCompiledChannel, type CompiledChannel } from "#channel/compiled-channel.js";
import { defineChannel, type ChannelDefinition } from "#definitions/authoring/channel.js";
import { loadCompiledSessionAgent } from "#runtime/sessions/compiled-session-agent.js";
import { storage as storageStrategy } from "./fenced-strategy.js";
import {
  deliverWorkflowRunMessages,
  extractWorkflowRunMessages,
  forwardRelayedDelivery,
  watchTurnCaller,
} from "./fenced-workflow-bridge.js";
import { getRuntimeBackend, registerLoadedAgent } from "./internal.js";
import { extractSessionIdFromAuthHookToken } from "./oauth-callback.js";
import { createServerAgent } from "./server-runtime.js";
import type { RuntimeSessionHandle } from "./types.js";

export interface FencedChannelRuntime extends Runtime {
  dispose(): Promise<void>;
  registerWorkflow(workflowId: string, body: WorkflowFunction): void;
}

export type EmbeddedSession = RuntimeSessionHandle & {
  pending(): Promise<readonly Interaction[]>;
};

export interface FencedChannelRuntimeTestHooks {
  holds(token: string): boolean;
  idle(): Promise<void>;
  settled(sessionId: string): Promise<void>;
  startEntry(
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
  ): Promise<{ readonly sessionId: string }>;
  workflowRunsStarted(): number;
}

const channelKeyOf = (name?: string, kind?: string) =>
  name && name !== "http" ? name : kind?.startsWith("channel:") ? kind.slice(8) : undefined;

const channelsOf = (agent: SessionAgent) =>
  (agent.compiled?.resolvedAgent.channels ?? []).filter(
    (e): e is typeof e & { readonly definition: NonNullable<typeof e.definition> } =>
      e.definition !== undefined,
  );

function resolveLiveAgent(raw: SessionAgent): SessionAgent {
  if (raw.reference.kind === "runtime") {
    try {
      return resolveHeldSessionAgent(raw.reference.id);
    } catch {}
  }
  return raw;
}

function loadedAgentOf(
  agent: SessionAgent,
  options?: {
    readonly createChannelRuntime?: () => Runtime;
    readonly sessionAgent?: () => SessionAgent;
  },
) {
  const compiled = agent.compiled;
  const graph =
    compiled?.agentGraph ??
    (compiled?.graph !== undefined
      ? {
          adapterRegistry: compiled.adapterRegistry,
          appRoot: compiled.appRoot ?? process.cwd(),
          compiledArtifactsSource: compiled.compiledArtifactsSource,
          ...(compiled.extensionMounts !== undefined && {
            extensionMounts: compiled.extensionMounts,
          }),
          ...(compiled.hostMetadata !== undefined && { hostMetadata: compiled.hostMetadata }),
          id: agent.id,
          modelMetadata: compiled.modelMetadata,
          nodesByNodeId: compiled.graph.nodesByNodeId,
          ...(compiled.prepareSandboxes !== undefined && {
            prepareSandboxes: compiled.prepareSandboxes,
          }),
          root: compiled.graph.root,
          ...(compiled.sandboxPreparedArtifacts !== undefined && {
            sandboxPreparedArtifacts: compiled.sandboxPreparedArtifacts,
          }),
        }
      : undefined);
  if (!graph) throw new Error(`Session agent "${agent.id}" is missing its compiled AgentGraph.`);
  return registerLoadedAgent({
    ...(options?.createChannelRuntime !== undefined && {
      createChannelRuntime: options.createChannelRuntime,
    }),
    graph,
    id: agent.id,
    name: agent.name,
    nodeId: agent.nodeId,
    resolveModel: (ref) => resolveRuntimeModelReference(ref, { graph, nodeId: agent.nodeId }),
    ...(options?.sessionAgent !== undefined && { sessionAgent: options.sessionAgent }),
    workflowRuns: true,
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

const SESSION_TOKEN_PREFIX = "eve:session:";
const SESSION_TOKEN_SUFFIX = ":inbox";

function sessionIdFromCommandToken(token: string): string | undefined {
  const logical = logicalSessionInboxToken(token) ?? token;
  if (!logical.startsWith(SESSION_TOKEN_PREFIX) || !logical.endsWith(SESSION_TOKEN_SUFFIX)) {
    return undefined;
  }
  const sid = logical.slice(SESSION_TOKEN_PREFIX.length, -SESSION_TOKEN_SUFFIX.length);
  return sid.length > 0 ? sid : undefined;
}

const deliverRouted: DurableHost["deliver"] = async (to, payload) => {
  if ("hook" in to) return await resumeRoutedHook(to.hook, payload);
  if ("session" in to)
    return await resumeRoutedSessionInbox(to.session, payload as DeliverHookPayload);
  await resumeRoutedHook(to.signIn, payload).catch((e) => {
    if (!isHookNotFound(e)) throw e;
  });
};

interface SessionMeta {
  activeAuth?: SessionAuthContext | null;
  activeCaller?: TurnCaller;
  activeCallerWatcher?: AbortController;
  readonly adapter?: ChannelAdapter;
  agent?: SessionAgent;
  readonly channelKey?: string;
  readonly channelKind: string;
  readonly channelName?: string;
  readonly continuationToken?: string;
  readonly delegated?: boolean;
  ended: boolean;
  expired?: boolean;
  inactivityTimer?: ReturnType<typeof setTimeout>;
  pendingHistory?: readonly SessionHistoryMessage[];
  readonly retention?: number | "default";
  readonly sessionTimeoutMs?: number | false;
  readonly settled?: Promise<void>;
  resolveSettled?: () => void;
}

interface EmbeddedOwner {
  openSession(identity: SessionAuthContext | null, disposeOnEnd: boolean): EmbeddedSession;
  readonly testHooks: FencedChannelRuntimeTestHooks;
}

const embeddedOwners = new WeakMap<FencedChannelRuntime, EmbeddedOwner>();

export function getFencedChannelRuntimeTestHooks(
  runtime: FencedChannelRuntime,
): FencedChannelRuntimeTestHooks | undefined {
  return embeddedOwners.get(runtime)?.testHooks;
}

export function createFencedChannelRuntime(
  config:
    | (Omit<SessionRuntimeConfig, "agent"> & {
        readonly agent: SessionAgent | (() => SessionAgent);
      })
    | SessionRuntimeConfig,
  options: {
    readonly callbackBaseUrl?: string;
    readonly now?: () => number;
    readonly storage?: SessionStorage;
  } = {},
): FencedChannelRuntime {
  const getAgent = (): SessionAgent | undefined => {
    if (!("agent" in config) || config.agent === undefined) return undefined;
    const base = typeof config.agent === "function" ? config.agent() : config.agent;
    return resolveLiveAgent(base);
  };
  const sessionStorage = options.storage ?? createMemoryStorage();
  const callbackBaseUrl = options.callbackBaseUrl?.replace(/\/$/, "");
  const continuations = new Map<string, string>();
  const sessions = new Map<string, SessionMeta>();
  const releases: (() => void)[] = [];
  const toolStubs = createInProcessToolStubs();
  let disposed = false;

  const initialAgent = getAgent();
  if (initialAgent?.reference.kind === "runtime") releases.push(holdSessionAgent(initialAgent));

  let currentGraphRef: unknown =
    initialAgent?.compiled?.agentGraph ?? initialAgent?.compiled?.graph;
  let adapters = new Map<string, ChannelAdapter>();
  const channelDefs = new Map<string, CompiledChannel<any, any, any>>();
  const registerAgentChannels = (agent: SessionAgent | undefined) => {
    if (agent === undefined) return;
    for (const entry of channelsOf(agent)) {
      adapters.set(entry.name, entry.definition.adapter);
      const def = entry.definition;
      channelDefs.set(
        entry.name,
        isCompiledChannel(def)
          ? def
          : (defineChannel(def as ChannelDefinition<any, any, any, any>) as CompiledChannel<
              any,
              any,
              any
            >),
      );
    }
  };
  registerAgentChannels(initialAgent);
  const channelRegistry: RuntimeChannelRegistry = {
    entries: () => [...channelDefs.entries()],
    require: (key, sessionId) => {
      const ch = channelDefs.get(key);
      if (ch === undefined) throw new ChannelNotRegisteredError(key, sessionId);
      return ch;
    },
  };
  let runtimeRef: FencedChannelRuntime | undefined;

  const runs = createInProcessRuns({
    callbackBaseUrl,
    dispatchSession: (i) => runtimeRef!.dispatchSession(i),
    now: options.now,
    runtimeFor: (childCfg) => runtimeForConfig(childCfg),
    toolStubs,
  });

  const signInCallbacks: SignInCallbacks | undefined =
    callbackBaseUrl === undefined ? undefined : { callbackBaseUrl, deliver: deliverRouted };

  const eve = createServerAgent(
    (sid) => {
      const target = sessions.get(sid)?.agent ?? getAgent();
      if (target === undefined) {
        throw new Error(`No session agent is bound for session "${sid}".`);
      }
      return loadedAgentOf(target, {
        createChannelRuntime: () => runtimeRef!,
        sessionAgent: () => sessions.get(sid)?.agent ?? getAgent() ?? target,
      });
    },
    definedFields({
      callbackBaseUrl,
      storage: storageStrategy(sessionStorage),
    }),
    {
      channelRegistry,
      continuations: defaultContinuationDrivers(),
      now: options.now,
      workflowRuns: runs.workflowRunsPort,
    },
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
      const meta = sessions.get(sid);
      if (meta?.expired === true) {
        const error = new Error(`Session "${sid}" has expired.`);
        error.name = "RunExpiredError";
        throw error;
      }
      if ((await backend.readRecord(sid)) === undefined) missingStream(sid);
    },
    readable: (sid, startIndex = 0) => {
      const ac = new AbortController();
      const iterator = backend
        .streamLines(sid, { follow: true, signal: ac.signal, startIndex })
        [Symbol.asyncIterator]();
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          while (true) {
            const next = await iterator.next();
            if (next.done) {
              controller.close();
              return;
            }
            if (isStoredLine(next.value.line)) {
              controller.enqueue(encoder.encode(`${JSON.stringify(next.value.line)}\n`));
              return;
            }
          }
        },
        async cancel() {
          ac.abort();
          await iterator.return?.();
        },
      });
    },
    tail: async (sid) => {
      const meta = sessions.get(sid);
      if (meta?.expired === true) {
        const error = new Error(`Session "${sid}" has expired.`);
        error.name = "RunExpiredError";
        throw error;
      }
      const rec = await backend.readRecord(sid);
      if (rec === undefined) missingStream(sid);
      return (rec.nextLineSeq ?? 0) - 1;
    },
    tailInfo: async (sid) => {
      const meta = sessions.get(sid);
      if (meta?.expired === true) {
        const error = new Error(`Session "${sid}" has expired.`);
        error.name = "RunExpiredError";
        throw error;
      }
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

  const syncAgent = () => {
    const agent = getAgent();
    const nextRef = agent?.compiled?.agentGraph ?? agent?.compiled?.graph;
    if (agent !== undefined && nextRef !== currentGraphRef) {
      currentGraphRef = nextRef;
      adapters = new Map();
      channelDefs.clear();
      registerAgentChannels(agent);
      for (const meta of sessions.values()) meta.agent = agent;
      backend.invalidateAgents?.();
    }
  };

  const syncCompiledArtifacts = async (sid?: string): Promise<SessionAgent | undefined> => {
    syncAgent();
    if ("agent" in config && config.agent !== undefined) return getAgent();
    const loaded = await loadCompiledSessionAgent({
      compiledArtifactsSource: config.compiledArtifactsSource,
      nodeId: config.nodeId,
    });
    const nextRef = loaded.compiled?.agentGraph ?? loaded.compiled?.graph;
    if (nextRef !== currentGraphRef) {
      currentGraphRef = nextRef;
      registerAgentChannels(loaded);
      for (const meta of sessions.values()) meta.agent = loaded;
      backend.invalidateAgents?.();
    } else {
      registerAgentChannels(loaded);
    }
    if (sid !== undefined) {
      const meta = sessions.get(sid);
      if (meta !== undefined && meta.agent === undefined) meta.agent = loaded;
    }
    return loaded;
  };

  const pendingExpirations = new Map<string, ReturnType<typeof setTimeout>>();

  const expireNow = async (sid: string) => {
    const timer = pendingExpirations.get(sid);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingExpirations.delete(sid);
    }
    const meta = sessions.get(sid);
    if (meta === undefined || meta.expired === true) return;
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const rec = await backend.readRecord(sid).catch(() => undefined);
      if (rec === undefined || rec.ownerId === undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    meta.expired = true;
    await purgeSessionStorage(sessionStorage, sid).catch(() => undefined);
  };

  const clearInactivityTimeout = (meta: SessionMeta | undefined) => {
    if (meta?.inactivityTimer !== undefined) {
      clearTimeout(meta.inactivityTimer);
      meta.inactivityTimer = undefined;
    }
  };

  const armInactivityTimeout = (sid: string) => {
    const meta = sessions.get(sid);
    if (meta === undefined || meta.ended) return;
    clearInactivityTimeout(meta);
    if (typeof meta.sessionTimeoutMs !== "number" || !Number.isFinite(meta.sessionTimeoutMs))
      return;
    const ms = Math.max(0, meta.sessionTimeoutMs);
    meta.inactivityTimer = setTimeout(() => {
      meta.inactivityTimer = undefined;
      if (meta.ended || disposed) return;
      void backend
        .runControl?.(sid, { kind: "end", reason: "Session timed out due to inactivity." })
        .then(
          () => onSessionEnded(sid),
          () => undefined,
        );
    }, ms);
    meta.inactivityTimer.unref?.();
  };

  const onSessionEnded = (sid: string) => {
    const meta = sessions.get(sid);
    if (!meta) return;
    meta.ended = true;
    clearInactivityTimeout(meta);
    meta.activeCallerWatcher?.abort();
    meta.resolveSettled?.();
    for (const [token, holder] of continuations) if (holder === sid) continuations.delete(token);
    if (meta.retention === 0 && !meta.expired && !pendingExpirations.has(sid)) {
      const timer = setTimeout(() => {
        pendingExpirations.delete(sid);
        void expireNow(sid);
      }, 50);
      timer.unref?.();
      pendingExpirations.set(sid, timer);
    }
  };

  const ignoredDelivery = (sid: string, deliveryId: string): Delivery => ({
    deliveryId,
    result: async () => ({
      data: undefined,
      deliveryId,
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
  });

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
    await syncCompiledArtifacts(sid);
    const meta = sessions.get(sid);
    const existingRecord = await backend.readRecord(sid);
    if (
      opts.deliveryId !== undefined &&
      (existingRecord?.deliveredIds?.includes(opts.deliveryId) ||
        existingRecord?.pendingInputs.some((entry) =>
          entry.deliveries?.some((d) => d.deliveryId === opts.deliveryId),
        ))
    ) {
      return ignoredDelivery(sid, opts.deliveryId);
    }
    if (opts.caller !== undefined && meta !== undefined) {
      meta.activeCallerWatcher?.abort();
      meta.activeCaller = opts.caller;
      const startIndex = existingRecord?.nextLineSeq ?? 0;
      meta.activeCallerWatcher = watchTurnCaller({
        caller: opts.caller,
        continuationToken: meta.continuationToken,
        eve,
        sessionId: sid,
        startIndex,
      });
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
    const effectiveDeliveryId = opts.deliveryId ?? `d_${createUlid()}`;
    const deliverySource = {
      channel: meta?.channelKind ?? "http",
      channelName: meta?.channelName ?? meta?.channelKind ?? "http",
    };
    const typedAnswers =
      opts.typedAnswers === false || meta?.delegated === true ? false : opts.typedAnswers;
    const relayPayload: DeliverPayload | undefined =
      stepInput === undefined
        ? undefined
        : attachInputText(
            {
              ...payload,
              ...(stepInput.answers !== undefined && { answers: stepInput.answers }),
              ...(stepInput.message !== undefined && { message: stepInput.message }),
            },
            readInputText(stepInput) ?? readInputText(payload),
          );
    let effectiveStepInput = stepInput;
    const isQueuedPolicy = opts.turnPolicy === "queue";
    const allowTextRelay =
      typedAnswers !== false && !isQueuedPolicy && deliverySource.channel !== "subscription";
    if (relayPayload !== undefined && opts.reply !== true) {
      const relayStartIndex = existingRecord?.nextLineSeq ?? 0;
      const forwarded = await forwardRelayedDelivery({
        auth: opts.auth,
        backend,
        deliveryId: effectiveDeliveryId,
        deliverySource,
        payload: relayPayload,
        resolveMessage: allowTextRelay,
        sessionId: sid,
      });
      if (forwarded.kind === "handled") {
        if (forwarded.forSelf === undefined) {
          return createTrackedDelivery({
            deliveryId: effectiveDeliveryId,
            drivePromise: Promise.resolve(),
            openStream: (streamOptions) => eve.session(sid).stream(streamOptions),
            sessionId: sid,
            startIndex: relayStartIndex,
          });
        }
        effectiveStepInput = {
          ...effectiveStepInput,
          answers: forwarded.forSelf.answers,
          message: forwarded.forSelf.message,
        };
      }
    }
    const hasAcceptedContent =
      effectiveStepInput !== undefined &&
      (effectiveStepInput.message !== undefined ||
        (effectiveStepInput.context?.length ?? 0) > 0 ||
        (effectiveStepInput.answers?.length ?? 0) > 0);
    const rawHistory = [
      ...(hasAcceptedContent ? (meta?.pendingHistory ?? []) : []),
      ...(effectiveStepInput?.history ?? payload.history ?? []),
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
    const clientContext =
      (effectiveStepInput && readClientContext(effectiveStepInput)) ?? readClientContext(payload);
    clearInactivityTimeout(meta);
    const d = await backend.deliverStepInput(
      sid,
      definedFields({
        ...effectiveStepInput,
        ...opts,
        deliveryId: effectiveDeliveryId,
        channelMeta,
        clientContext: clientContext?.length ? clientContext : undefined,
        deliveryPrincipal: opts.auth
          ? { id: opts.auth.principalId, type: opts.auth.principalType ?? "user" }
          : undefined,
        deliverySource,
        history: history.length ? history : undefined,
        inputText: effectiveStepInput ? readInputText(effectiveStepInput) : undefined,
        preserveAuthAttributes: adapter?.preserveAuthAttributes,
        typedAnswers,
        uploadPolicy: adapter?.uploadPolicy,
      }),
    );
    void d.result().then(
      (r) => {
        if (r.sessionEnded) onSessionEnded(sid);
        else armInactivityTimeout(sid);
      },
      () => undefined,
    );
    return d;
  };

  releases.push(
    registerHost({
      cancelRun: runs.cancelRun,
      deliver: async (token, payload) => {
        const hookDelivered = await runs.deliverHook(token, payload);
        if (hookDelivered !== undefined) return hookDelivered;

        const authSid = extractSessionIdFromAuthHookToken(token);
        if (
          authSid !== undefined &&
          typeof payload === "object" &&
          payload !== null &&
          "kind" in payload &&
          payload.kind === "authorization-callback"
        ) {
          const rootSid = authSid.includes("::sub::")
            ? authSid.slice(0, authSid.indexOf("::sub::"))
            : authSid;
          if (!sessions.has(rootSid) || sessions.get(rootSid)?.ended) return undefined;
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
        }

        const logicalToken = logicalSessionInboxToken(token) ?? token;
        const targetSid =
          sessionIdFromCommandToken(token) ??
          continuations.get(token) ??
          continuations.get(logicalToken);
        if (targetSid === undefined || !sessions.has(targetSid)) return undefined;
        if (sessions.get(targetSid)?.ended) return "gone";

        const wfMessages = extractWorkflowRunMessages(payload);
        if (wfMessages !== undefined) {
          await deliverWorkflowRunMessages({
            backend,
            messages: wfMessages,
            sessionId: targetSid,
            stopLate: runs.stopLate,
          });
          return "delivered";
        }

        if (typeof payload === "object" && payload !== null && "kind" in payload) {
          const kind = (payload as { readonly kind?: unknown }).kind;
          if (
            kind === "send" ||
            kind === "cancel" ||
            kind === "clear" ||
            kind === "compact" ||
            kind === "reset" ||
            kind === "emit-data"
          ) {
            await runtime.dispatchSession({
              command: payload as SessionCommand,
              sessionId: targetSid,
            });
            return "delivered";
          }
        }

        if (
          typeof payload === "object" &&
          payload !== null &&
          "payloads" in payload &&
          Array.isArray((payload as DeliverHookPayload).payloads)
        ) {
          const hookPayload = payload as DeliverHookPayload;
          for (let i = 0; i < hookPayload.payloads.length; i += 1) {
            const p = hookPayload.payloads[i]!;
            const meta = hookPayload.deliveryMetadata?.find((m) => m.payloadIndex === i);
            await send(targetSid, p, undefined, {
              auth: hookPayload.auth,
              ...(hookPayload.caller !== undefined && { caller: hookPayload.caller }),
              deliveryId: meta?.deliveryId ?? hookPayload.idempotencyKey,
              principalPolicy: hookPayload.principalPolicy,
              ...(hookPayload.reply === true && { reply: true }),
              turnPolicy: hookPayload.turnPolicy,
            });
          }
          return "delivered";
        }

        return undefined;
      },
      runEnded: runs.runEnded,
      signInCallbacks: (sessionId) => {
        const meta = sessions.get(sessionId);
        return meta !== undefined && !meta.ended ? signInCallbacks : undefined;
      },
    }),
  );

  const createSessionWithConfig = async (
    cfg: SessionRuntimeConfig,
    input: RunInput,
  ): Promise<RunHandle> => {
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
    const prepared = await prepareInitialEntry(cfg, input);
    registerAgentChannels(prepared.agent);
    const sid = `session_${createUlid()}`;
    const key = channelKeyOf(input.channelName, input.adapter.kind);
    const delegated =
      input.parent !== undefined ||
      input.adapter.kind === "subagent" ||
      hasDelegatedSessionContext(prepared.serializedContext);
    let resolveSettled: (() => void) | undefined;
    const settled = new Promise<void>((r) => {
      resolveSettled = r;
    });
    const meta: SessionMeta = {
      adapter: input.adapter,
      agent: prepared.agent,
      channelKey: key,
      channelKind: input.adapter.kind,
      channelName: input.channelName ?? input.adapter.kind,
      continuationToken: input.continuationToken,
      ...(delegated && { delegated: true }),
      ended: false,
      resolveSettled,
      retention: prepared.entry.retention,
      sessionTimeoutMs: prepared.entry.sessionTimeoutMs,
      settled,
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
    const hasContent = input.input.message !== undefined || (input.input.context?.length ?? 0) > 0;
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
        : resolveLocalInitialTurnCaller(prepared.serializedContext);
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
            deliveryId:
              prepared.input.delivery?.deliveryId ??
              input.delivery?.deliveryId ??
              input.idempotencyKey,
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
  };

  const defaultSessionConfig = (): SessionRuntimeConfig => {
    const resolved = getAgent();
    if (resolved !== undefined) {
      const cfg: {
        agent: SessionAgent;
        agentSessionRuntimeOverrides?: SessionRuntimeConfig["agentSessionRuntimeOverrides"];
        dynamicSubagentAgentConfig?: SessionRuntimeConfig["dynamicSubagentAgentConfig"];
      } = { agent: resolved };
      if (
        "agentSessionRuntimeOverrides" in config &&
        config.agentSessionRuntimeOverrides !== undefined
      ) {
        cfg.agentSessionRuntimeOverrides = config.agentSessionRuntimeOverrides;
      }
      if (
        "dynamicSubagentAgentConfig" in config &&
        config.dynamicSubagentAgentConfig !== undefined
      ) {
        cfg.dynamicSubagentAgentConfig = config.dynamicSubagentAgentConfig;
      }
      return cfg;
    }
    return config as SessionRuntimeConfig;
  };

  const embedded = createEmbeddedChannelRuntime(eve, backend, {
    createSession: (input) => createSessionWithConfig(defaultSessionConfig(), input),
    getStreamTailIndex: async (sid) => {
      const meta = sessions.get(sid);
      if (meta?.expired === true) {
        const error = new Error(`Session "${sid}" has expired.`);
        error.name = "RunExpiredError";
        throw error;
      }
      const rec = await backend.readRecord(sid);
      if (rec === undefined) missingStream(sid);
      return (rec.nextLineSeq ?? 0) - 1;
    },
    isSessionExpired: (sid) => sessions.get(sid)?.expired === true,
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

  const runtimeForConfig = (childCfg: SessionRuntimeConfig): Runtime => ({
    ...runtime,
    createSession: (input) => createSessionWithConfig(childCfg, input),
  });

  const runtime: FencedChannelRuntime = {
    createSession: (i) => embedded.createSession(i),
    dispatchContinuation: (i) => (syncAgent(), embedded.dispatchContinuation(i)),
    dispatchSession: async <TCommand extends SessionCommand>(
      i: Parameters<Runtime["dispatchSession"]>[0] & { readonly command: TCommand },
    ): Promise<SessionCommandResult<TCommand>> => {
      syncAgent();
      if (!(await isLive(i.sessionId))) {
        return (
          i.command.kind === "reset"
            ? { status: "no_active_session" }
            : i.command.kind === "cancel"
              ? { status: "no_active_turn" }
              : { status: "session_not_active" }
        ) as SessionCommandResult<TCommand>;
      }
      const res = await embedded.dispatchSession(i);
      if (i.command.kind === "reset") onSessionEnded(i.sessionId);
      return res as SessionCommandResult<TCommand>;
    },
    getEventStream: (sid, o) => embedded.getEventStream(sid, o),
    getLineStream: (sid, o) => embedded.getLineStream(sid, o),
    getStreamTailIndex: (sid) => embedded.getStreamTailIndex(sid),
    getStreamTailInfo: async (sid) => {
      const meta = sessions.get(sid);
      if (meta?.expired === true) {
        const error = new Error(`Session "${sid}" has expired.`);
        error.name = "RunExpiredError";
        throw error;
      }
      const rec = await backend.readRecord(sid);
      if (rec === undefined) missingStream(sid);
      return { closed: rec.linesClosed === true, tailIndex: (rec.nextLineSeq ?? 0) - 1 };
    },
    prewarmSession: async (sid) => ({
      status: (await isLive(sid)) ? "ready" : "no_active_session",
    }),
    readChildBinding: readRemoteChildBinding,
    registerWorkflow: runs.registerWorkflow,
    resolveContinuation: (t) => embedded.resolveContinuation(t),
    async dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(alarmTimer);
      for (const meta of sessions.values()) {
        clearInactivityTimeout(meta);
        meta.activeCallerWatcher?.abort();
      }
      try {
        const liveSids = [...sessions.entries()]
          .filter(([, meta]) => !meta.ended)
          .map(([sid]) => sid);
        await Promise.all(
          liveSids.map((sid) =>
            backend
              .runControl?.(sid, { kind: "end", reason: "The in-process host is stopping." })
              .catch(() => undefined),
          ),
        );
        for (const sid of liveSids) onSessionEnded(sid);
        await runs.stopAll("The in-process host is stopping.");
        await backend.whenIdle?.();
        await Promise.all([...pendingExpirations.keys()].map((sid) => expireNow(sid)));
        await eve.close();
      } finally {
        for (const meta of sessions.values()) meta.resolveSettled?.();
        for (const release of releases.splice(0)) release();
        await mcpClientPool.closeIdle();
        sandboxConnectionPool.clear();
        mcpToolCatalogCache.clear();
      }
    },
  };
  runtimeRef = runtime;

  const testHooks: FencedChannelRuntimeTestHooks = {
    holds: (token) => {
      const sid = sessionIdFromCommandToken(token) ?? continuations.get(token);
      if (sid !== undefined) {
        const meta = sessions.get(sid);
        return meta !== undefined && !meta.ended;
      }
      return runs.holdsHook(token);
    },
    async idle() {
      await backend.whenIdle?.();
      await runs.waitForIdle();
      await backend.whenIdle?.();
    },
    async settled(sessionId) {
      const meta = sessions.get(sessionId);
      if (meta?.settled !== undefined) await meta.settled;
      await backend.whenIdle?.();
    },
    async startEntry(entry) {
      const sid = `session_${createUlid()}`;
      let resolveSettled: (() => void) | undefined;
      const settled = new Promise<void>((r) => {
        resolveSettled = r;
      });
      const agent = await syncCompiledArtifacts();
      const continuationToken =
        typeof entry.serializedContext["eve.continuationToken"] === "string"
          ? entry.serializedContext["eve.continuationToken"]
          : undefined;
      const initialAuth =
        "eve.auth" in entry.serializedContext
          ? (entry.serializedContext["eve.auth"] as SessionAuthContext | null | undefined)
          : undefined;
      const rawChannel = entry.serializedContext["eve.channel"] as
        | { readonly kind?: string; readonly state?: unknown }
        | undefined;
      const entryChannelKind =
        typeof rawChannel?.kind === "string" && rawChannel.kind.length > 0
          ? rawChannel.kind
          : "http";
      const entryChannelKey = channelKeyOf(undefined, entryChannelKind);
      const entryChannelName = entryChannelKey ?? entryChannelKind;
      const meta: SessionMeta = {
        agent,
        ...(entryChannelKey !== undefined && { channelKey: entryChannelKey }),
        channelKind: entryChannelKind,
        channelName: entryChannelName,
        ...(continuationToken !== undefined && { continuationToken }),
        ended: false,
        resolveSettled,
        retention: entry.retention,
        sessionTimeoutMs: entry.sessionTimeoutMs,
        settled,
      };
      sessions.set(sid, meta);
      if (continuationToken !== undefined) continuations.set(continuationToken, sid);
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
      const entryAdapter = entryChannelKey ? adapters.get(entryChannelKey) : undefined;
      const entryBinding: ChannelBindingRecord | undefined =
        entryChannelKey && entryAdapter
          ? definedFields({
              auth: initialAuth ?? null,
              channelKey: entryChannelKey,
              continuationToken,
              dispatchedSeq: -1,
              state: JSON.parse(
                JSON.stringify(
                  seedChannelState(
                    entryAdapter.state,
                    typeof rawChannel?.state === "object" && rawChannel.state !== null
                      ? (rawChannel.state as Record<string, unknown>)
                      : undefined,
                  ),
                ),
              ) as JsonObject,
            })
          : undefined;
      const { "eve.channel": _c, ...fencedContext } = entry.serializedContext;
      await backend.seedHistory(sid, [], entryBinding, fencedContext);
      if (entry.kind === "initial") {
        const initialInput = entry.input;
        if (initialInput.message !== undefined || (initialInput.context?.length ?? 0) > 0) {
          await send(sid, initialInput, undefined, {
            ...(initialAuth !== undefined && { auth: initialAuth }),
            deliveryId: entry.idempotencyKey,
          });
        } else {
          await backend.prewarm(sid);
          armInactivityTimeout(sid);
        }
      }
      return { sessionId: sid };
    },
    workflowRunsStarted: runs.startedCount,
  };

  embeddedOwners.set(runtime, {
    openSession(auth, disposeOnEnd) {
      const sid = `session_${createUlid()}`;
      const agent = getAgent();
      const retention = agent?.compiled?.resolvedAgent.config?.experimental?.workflow?.retention;
      let resolveSettled: (() => void) | undefined;
      const settled = new Promise<void>((r) => {
        resolveSettled = r;
      });
      const meta: SessionMeta = {
        agent,
        channelKind: "http",
        ended: false,
        resolveSettled,
        retention,
        settled,
      };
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
            onSessionEnded(sid);
            if (disposeOnEnd) await runtime.dispose().catch(() => {});
            throw error;
          }
          const done = d.result().finally(async () => {
            onSessionEnded(sid);
            if (disposeOnEnd) await runtime.dispose().catch(() => {});
          });
          void done.catch(() => {});
          return { ...d, result: () => done };
        },
        async pending() {
          const events = [];
          for await (const e of handle.stream({ follow: false })) events.push(e);
          return openInteractions(foldEvents(emptySessionView(), events));
        },
        respond: async (answers, opts = {}) => {
          syncAgent();
          const parsed = parseAnswers(answers);
          const deliveryId = opts.deliveryId ?? `d_${createUlid()}`;
          const relayStartIndex = (await backend.readRecord(sid))?.nextLineSeq ?? 0;
          const forwarded = await forwardRelayedDelivery({
            auth,
            backend,
            deliveryId,
            deliverySource: { channel: "http" },
            payload: { answers: parsed },
            resolveMessage: false,
            sessionId: sid,
          });
          if (forwarded.kind === "handled") {
            if (!forwarded.forSelf?.answers?.length) {
              return createTrackedDelivery({
                deliveryId,
                drivePromise: Promise.resolve(),
                openStream: (streamOptions) => eve.session(sid).stream(streamOptions),
                sessionId: sid,
                startIndex: relayStartIndex,
              });
            }
            return handle.respond(forwarded.forSelf.answers, { ...opts, auth, deliveryId });
          }
          return handle.respond(parsed, { ...opts, auth, deliveryId });
        },
        send: async (message, opts = {}) => {
          syncAgent();
          const deliveryId = opts.deliveryId ?? `d_${createUlid()}`;
          const relayStartIndex = (await backend.readRecord(sid))?.nextLineSeq ?? 0;
          const isQueued = opts.turnPolicy === "queue";
          const forwarded = await forwardRelayedDelivery({
            auth,
            backend,
            deliveryId,
            deliverySource: { channel: "http" },
            payload: { message },
            resolveMessage: !isQueued,
            sessionId: sid,
          });
          if (forwarded.kind === "handled") {
            if (forwarded.forSelf?.message === undefined) {
              return createTrackedDelivery({
                deliveryId,
                drivePromise: Promise.resolve(),
                openStream: (streamOptions) => eve.session(sid).stream(streamOptions),
                sessionId: sid,
                startIndex: relayStartIndex,
              });
            }
            return handle.send(forwarded.forSelf.message, { ...opts, auth, deliveryId });
          }
          return handle.send(message, { ...opts, auth, deliveryId });
        },
      };
    },
    testHooks,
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
