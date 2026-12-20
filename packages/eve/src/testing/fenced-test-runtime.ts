import { seedChannelState, type ChannelAdapter } from "#channel/adapter.js";
import { attachCommandDelivery } from "#channel/delivery.js";
import type {
  DeliverPayload,
  PrincipalPolicy,
  RunHandle,
  RunInput,
  Runtime,
  SessionAuthContext,
  SessionCommand,
  SessionCommandResult,
} from "#channel/types.js";
import { mcpClientPool } from "#connections/runtime/mcp-client-pool.js";
import { mcpToolCatalogCache } from "#connections/runtime/mcp-tool-catalog-cache.js";
import { readRemoteChildBinding } from "#execution/child-binding.js";
import { hasDelegatedSessionContext } from "#execution/delegated-session-context.js";
import { registerHost, registerInProcessRun, registerSessionLineStore } from "#execution/hosts.js";
import { prepareInitialEntry, type SessionRuntimeConfig } from "#execution/initial-entry.js";
import { buildInvocationAttributes } from "#execution/invocation/metadata.js";
import {
  activeCommandResult,
  identifyCommand,
  inactiveCommandResult,
} from "#execution/session-commands.js";
import {
  SESSION_MEMBERS_ATTRIBUTE,
  sessionAddressAttributes,
  sessionMembersAttribute,
} from "#execution/session-members.js";
import type { InitialWorkflowEntryInput } from "#execution/session/entry-input.js";
import { buildOutOfBandDataLineBytes } from "#harness/session-machine/data.js";
import { linesPrefix } from "#hosts/fenced/session-lines.js";
import { casSessionRecord, type ChannelBindingRecord } from "#hosts/fenced/session-record.js";
import { createMemoryStorage, type SessionStorage } from "#hosts/fenced/storage.js";
import { prepareAdapterDelivery, toReadable } from "#hosts/runtime/channel-dispatch.js";
import { storage as storageStrategy } from "#hosts/runtime/fenced-strategy.js";
import {
  getRuntimeBackend,
  registerLoadedAgent,
  type RuntimeBackend,
} from "#hosts/runtime/internal.js";
import { extractSessionIdFromAuthHookToken } from "#hosts/runtime/oauth-callback.js";
import { createAgent } from "#hosts/runtime/server-runtime.js";
import type { EveRuntime } from "#hosts/runtime/types.js";
import type { Principal } from "#protocol/session-events/envelope.js";
import type { DeliverySource } from "#protocol/session-events/families/delivery.js";
import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import type { AgentGraph } from "#compiler/resolve/graph-types.js";
import { holdSessionAgent, type SessionAgent } from "#execution/session/session-agent.js";
import { sandboxConnectionPool } from "#sandbox/runtime/connection-pool.js";
import { bytesToBase64 } from "#shared/bytes.js";
import { readClientContext } from "#shared/client-context.js";
import { definedFields } from "#shared/objects.js";
import type { Delivery } from "#shared/delivery.js";
import { readInputText } from "#shared/input-text.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionHistoryMessage } from "#shared/session-history.js";
import {
  logicalSessionInboxToken,
  sessionCommandHookToken,
} from "#shared/session-inbox-address.js";
import type { SessionLineStore } from "#shared/session-line-store.js";
import { createUlid } from "#shared/ulid.js";

export interface FencedTestRuntimeOptions {
  readonly callbackBaseUrl?: string;
  readonly disposeGraceMs?: number;
  readonly now?: () => number;
  readonly storage?: SessionStorage;
}

export interface FencedTestRuntime extends Runtime {
  settled(sessionId: string): Promise<void>;
  holds(token: string): boolean;
  stepsRunning(sessionId: string): number;
  idle(): Promise<void>;
  startEntry(
    entry: Omit<InitialWorkflowEntryInput, "ownerDeploymentId">,
  ): Promise<{ readonly sessionId: string }>;
  dispose(): Promise<void>;
}

interface SessionMeta {
  activeAuth?: SessionAuthContext | null;
  readonly adapter?: ChannelAdapter;
  readonly channelKey?: string;
  readonly channelKind: string;
  readonly continuationToken?: string;
  readonly delegated?: boolean;
  ended: boolean;
  pendingHistory?: readonly SessionHistoryMessage[];
  readonly retention?: number | "default";
}

interface Cached {
  readonly adapters: ReadonlyMap<string, ChannelAdapter>;
  readonly backend: RuntimeBackend;
  readonly eve: EveRuntime;
  readonly key: string;
}

const graphIds = new WeakMap<object, string>();
let graphSeq = 0;

const principalOf = (auth?: SessionAuthContext | null): Principal | undefined =>
  auth == null ? undefined : { id: auth.principalId, type: auth.principalType ?? "user" };

const sourceOf = (
  kind: string,
  d?: { readonly channelKind?: string; readonly hook?: string },
  scheduleId?: string,
): DeliverySource => definedFields({ channel: d?.channelKind ?? kind, hook: d?.hook, scheduleId });

const channelKeyOf = (name?: string, kind?: string) =>
  name && name !== "http" ? name : kind?.startsWith("channel:") ? kind.slice(8) : undefined;

function graphFromCompiled(agent: SessionAgent): AgentGraph {
  const c = agent.compiled;
  if (!c) throw new Error(`Session agent "${agent.id}" is missing its compiled AgentGraph.`);
  if (c.agentGraph) return c.agentGraph;
  let id = graphIds.get(c.graph);
  if (!id) graphIds.set(c.graph, (id = `bundle:${agent.id}:${String(++graphSeq)}`));
  return definedFields({
    adapterRegistry: c.adapterRegistry,
    appRoot: c.appRoot ?? process.cwd(),
    compiledArtifactsSource: c.compiledArtifactsSource,
    extensionMounts: c.extensionMounts,
    hostMetadata: c.hostMetadata,
    id,
    modelMetadata: c.modelMetadata,
    nodesByNodeId: c.graph.nodesByNodeId,
    prepareSandboxes: c.prepareSandboxes,
    root: c.graph.root,
    sandboxPreparedArtifacts: c.sandboxPreparedArtifacts,
  });
}

export function createFencedTestRuntime(
  config: SessionRuntimeConfig,
  options: FencedTestRuntimeOptions = {},
): FencedTestRuntime {
  const sessionStorage = options.storage ?? createMemoryStorage();
  const encoder = new TextEncoder();
  const callbackBaseUrl = options.callbackBaseUrl?.replace(/\/$/, "");
  const continuations = new Map<string, string>();
  const sessions = new Map<string, SessionMeta>();
  const inflight = new Set<Promise<unknown>>();
  const sessionWork = new Map<string, Set<Promise<unknown>>>();
  const releases: (() => void)[] = [];
  let cached: Cached | undefined;
  let disposed = false;

  if (config.agent?.reference.kind === "runtime") releases.push(holdSessionAgent(config.agent));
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
        if (!sid || !active(sid)) return undefined;
        const rt = await ensureAgent();
        const item = (
          payload as {
            readonly payloads?: readonly {
              readonly authorizationCallback?: Parameters<
                NonNullable<typeof rt.backend.deliverAuthorizationCallback>
              >[1];
            }[];
          }
        ).payloads?.[0]?.authorizationCallback;
        if (!item) return undefined;
        await rt.backend.deliverAuthorizationCallback?.(sid, item);
        return "delivered";
      },
      runEnded: () => undefined,
    }),
  );

  const track = <T>(sid: string, promise: Promise<T>): Promise<T> => {
    inflight.add(promise);
    const b = sessionWork.get(sid) ?? sessionWork.set(sid, new Set()).get(sid)!;
    b.add(promise);
    void promise
      .finally(() => {
        inflight.delete(promise);
        b.delete(promise);
        if (b.size === 0) sessionWork.delete(sid);
      })
      .catch(() => undefined);
    return promise;
  };

  const purgeLines = async (sid: string) => {
    for (const k of await sessionStorage.list(linesPrefix(sid))) await sessionStorage.delete(k);
  };

  const appendLineBytes = async (sid: string, bytes: Uint8Array): Promise<boolean> =>
    await casSessionRecord(sessionStorage, sid, (rec) => {
      if (!rec || rec.linesClosed) return { kind: "done", result: false };
      const seq = rec.nextLineSeq ?? 0;
      return {
        kind: "write",
        record: {
          ...rec,
          nextLineSeq: seq + 1,
          pendingLines: [...(rec.pendingLines ?? []), { encoded: bytesToBase64(bytes), seq }],
        },
        result: true,
      };
    });

  const ensureAgent = async (): Promise<Cached> => {
    const agent =
      config.agent ??
      (await (
        await import("#execution/session/compiled-session-agent.js")
      ).loadCompiledSessionAgent({
        compiledArtifactsSource: config.compiledArtifactsSource,
        nodeId: config.nodeId,
      }));
    const graph = agent.config !== undefined ? undefined : graphFromCompiled(agent);
    const key = `${graph?.id ?? agent.id}:${process.env.VERCEL_DEPLOYMENT_ID ?? ""}`;
    if (cached?.key === key) return cached;
    const prev = cached;
    if (prev && inflight.size > 0) await Promise.allSettled(inflight);
    const loaded =
      agent.config !== undefined
        ? registerLoadedAgent({
            compiledTaskSubagents: true,
            config: agent.config,
            id: agent.id,
            name: agent.name,
            resolveModel: agent.resolveModel ?? ((ref) => resolveRuntimeModelReference(ref)),
          })
        : registerLoadedAgent({
            id: agent.id,
            name: agent.name,
            toCoreAgent: async (lifecycle) => {
              const compiled = agent.compiled;
              if (compiled === undefined) {
                throw new Error(`Session agent "${agent.id}" is missing its AgentConfig.`);
              }
              const { compiledBundleToCoreAgentInput } =
                await import("#compiler/stack/compiled-bundle-input.js");
              return await compiledBundleToCoreAgentInput(compiled, lifecycle as never, {
                compiledTaskSubagents: true,
                resolveModel: (ref) =>
                  resolveRuntimeModelReference(ref, {
                    graph: compiled.graph,
                    nodeId: agent.nodeId,
                  }),
              });
            },
          });
    const ch = (agent.channels?.() ?? agent.compiled?.resolvedAgent.channels ?? []).filter(
      (e): e is typeof e & { readonly definition: NonNullable<typeof e.definition> } =>
        e.definition !== undefined,
    );
    const eve = createAgent(
      loaded,
      definedFields({
        callbackBaseUrl,
        channels:
          ch.length > 0 ? Object.fromEntries(ch.map((e) => [e.name, e.definition])) : undefined,
        storage: storageStrategy(sessionStorage),
      }),
    );
    const backend = getRuntimeBackend(eve);
    backend.setContinuationAliasListener?.((sid, tokens) => {
      if (sessions.get(sid)?.ended) return;
      for (const token of tokens) continuations.set(token, sid);
    });
    cached = {
      adapters: new Map(ch.map((e) => [e.name, e.definition.adapter])),
      backend,
      eve,
      key,
    };
    if (prev) void prev.eve.close().catch(() => undefined);
    return cached;
  };

  const active = (sid: string) => {
    const m = sessions.get(sid);
    return m && !m.ended ? m : undefined;
  };

  const markEnded = (sid: string) => {
    const m = sessions.get(sid);
    if (!m) return;
    m.ended = true;
    for (const [token, holder] of continuations) if (holder === sid) continuations.delete(token);
    if (m.retention === 0) void purgeLines(sid).catch(() => undefined);
  };

  const lineStore: SessionLineStore = {
    assertReadable: async (sid) => {
      if ((await (await ensureAgent()).backend.readRecord(sid)) === undefined) {
        const error = new Error(`Session "${sid}" has no stream here.`);
        error.name = "WorkflowRunNotFoundError";
        throw error;
      }
    },
    readable: (sid, startIndex = 0) => {
      const ac = new AbortController();
      let iterator: AsyncIterator<{ readonly line: unknown; readonly seq: number }> | undefined;
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (iterator === undefined) {
            const rt = await ensureAgent();
            iterator = rt.backend
              .streamLines(sid, { follow: true, signal: ac.signal, startIndex })
              [Symbol.asyncIterator]();
          }
          const next = await iterator.next();
          if (next.done) controller.close();
          else controller.enqueue(encoder.encode(`${JSON.stringify(next.value.line)}\n`));
        },
        async cancel() {
          ac.abort();
          await iterator?.return?.();
        },
      });
    },
    tail: async (sid) => {
      const rec = await (await ensureAgent()).backend.readRecord(sid);
      if (rec === undefined) {
        const error = new Error(`Session "${sid}" has no stream here.`);
        error.name = "WorkflowRunNotFoundError";
        throw error;
      }
      return (rec.nextLineSeq ?? 0) - 1;
    },
    tailInfo: async (sid) => {
      const rec = await (await ensureAgent()).backend.readRecord(sid);
      if (rec === undefined) {
        const error = new Error(`Session "${sid}" has no stream here.`);
        error.name = "WorkflowRunNotFoundError";
        throw error;
      }
      return { closed: rec.linesClosed === true, tailIndex: (rec.nextLineSeq ?? 0) - 1 };
    },
  };

  const deliver = async (
    sid: string,
    meta: SessionMeta,
    payload: DeliverPayload,
    opts: {
      readonly adapterOverride?: ChannelAdapter;
      readonly auth?: SessionAuthContext | null;
      readonly deliveryId?: string;
      readonly deliverySource?: DeliverySource;
      readonly principalPolicy?: PrincipalPolicy;
      readonly turnPolicy?: "queue" | "steer";
      readonly typedAnswers?: boolean;
    },
  ) => {
    const rt = await ensureAgent();
    const compiled = meta.channelKey ? rt.adapters.get(meta.channelKey) : undefined;
    const adapter = opts.adapterOverride?.deliver
      ? opts.adapterOverride
      : (compiled ?? opts.adapterOverride ?? meta.adapter);
    const existingRecord = await rt.backend.readRecord(sid);
    if (
      opts.deliveryId !== undefined &&
      (existingRecord?.deliveredIds?.includes(opts.deliveryId) ||
        existingRecord?.pendingInputs.some((entry) =>
          entry.deliveries?.some((d) => d.deliveryId === opts.deliveryId),
        ))
    ) {
      const ignoredDelivery: Delivery = {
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
      return { delivery: ignoredDelivery, ignored: true };
    }
    const existingBinding = adapter?.deliver ? existingRecord?.channel : undefined;
    const activeTurnAuth =
      existingRecord?.ownerId !== undefined
        ? (existingRecord.auth?.current ?? meta.activeAuth ?? null)
        : undefined;
    if (
      opts.auth !== undefined &&
      (activeTurnAuth === undefined || opts.principalPolicy !== "retain")
    ) {
      meta.activeAuth = opts.auth;
    }
    const { channelMeta, contextPatch, continuationAliases, stepInput } =
      await prepareAdapterDelivery({
        activeTurnAuth,
        adapter,
        auth: opts.auth,
        channelKey:
          meta.channelKey && rt.adapters.has(meta.channelKey) ? meta.channelKey : undefined,
        continuationToken: meta.continuationToken,
        existingBinding,
        payload,
        persistedContext: existingRecord?.userState,
        principalPolicy: opts.principalPolicy,
        sessionId: sid,
      });
    if (contextPatch !== undefined) {
      await rt.backend.patchSerializedContext?.(sid, contextPatch);
    }
    if (continuationAliases?.length && !meta.ended) {
      for (const token of continuationAliases) continuations.set(token, sid);
    }
    if (
      !stepInput ||
      (stepInput.message === undefined && !stepInput.context?.length && !stepInput.answers?.length)
    ) {
      return { ignored: true };
    }
    const history = [
      ...(meta.pendingHistory ?? []),
      ...(payload.history ?? []),
      ...(stepInput.history ?? []),
    ];
    meta.pendingHistory = undefined;
    const clientContext = readClientContext(stepInput) ?? readClientContext(payload);
    const d = await track(
      sid,
      rt.backend.deliverStepInput(
        sid,
        definedFields({
          answers: stepInput.answers,
          auth: opts.auth,
          channelMeta,
          clientContext: clientContext?.length ? clientContext : undefined,
          context: stepInput.context,
          deliveryId: opts.deliveryId,
          deliveryPrincipal: opts.auth !== undefined ? principalOf(opts.auth) : undefined,
          deliverySource: opts.deliverySource,
          history: history.length > 0 ? history : undefined,
          inputText: readInputText(stepInput),
          message: stepInput.message,
          metadata: stepInput.metadata,
          outputSchema: stepInput.outputSchema,
          preserveAuthAttributes: adapter?.preserveAuthAttributes,
          principalPolicy: opts.principalPolicy,
          turnPolicy: opts.turnPolicy,
          typedAnswers:
            opts.typedAnswers === false || meta.delegated === true ? false : opts.typedAnswers,
          uploadPolicy: adapter?.uploadPolicy,
        }),
      ),
    );
    void d
      .result()
      .then((r) => void (r.sessionEnded && markEnded(sid)))
      .catch(() => undefined);
    return { delivery: d, ignored: false };
  };

  const dispatch = async <TCommand extends SessionCommand>(
    sid: string,
    command: TCommand,
    adapterOverride?: ChannelAdapter,
  ): Promise<SessionCommandResult<TCommand>> => {
    const id = identifyCommand(command);
    if (id.kind === "prewarm")
      return {
        status: active(sid) ? "ready" : "no_active_session",
      } as SessionCommandResult<TCommand>;
    const meta = active(sid);
    if (!meta) return inactiveCommandResult(id);
    if (id.kind === "emit-data") {
      const rt = await ensureAgent();
      const bytes = buildOutOfBandDataLineBytes(id.data);
      const emitted =
        rt.backend.emitData !== undefined
          ? await rt.backend.emitData(sid, bytes)
          : await appendLineBytes(sid, bytes);
      return emitted ? activeCommandResult(id, sid) : inactiveCommandResult(id);
    }
    const rt = await ensureAgent();
    if (
      id.kind === "reset" ||
      id.kind === "cancel" ||
      id.kind === "clear" ||
      id.kind === "compact"
    ) {
      const p = track(
        sid,
        rt.backend.runControl!(
          sid,
          definedFields({
            deliveryId: id.deliveryId,
            kind: id.kind === "reset" ? "end" : id.kind,
            principal: principalOf(id.auth),
            reason: id.kind === "reset" ? id.reason : undefined,
            turnId: id.kind === "cancel" ? id.turnId : undefined,
          }),
        ),
      );
      if (id.kind === "reset") {
        await p;
        markEnded(sid);
      }
      return activeCommandResult(id, sid);
    }
    const { delivery } = await deliver(sid, meta, id.payload, {
      adapterOverride,
      auth: id.auth,
      deliveryId: id.idempotencyKey ?? id.delivery?.deliveryId,
      deliverySource: sourceOf(meta.channelKind, id.delivery, id.schedule?.definition),
      principalPolicy: id.principalPolicy,
      turnPolicy: id.turnPolicy,
      ...(id.caller !== undefined && { typedAnswers: false }),
    });
    const base = activeCommandResult(id, sid);
    return !delivery
      ? base
      : attachCommandDelivery(
          { ...base, deliveryId: delivery.deliveryId } as SessionCommandResult<TCommand>,
          delivery,
        );
  };

  const registerSession = async (
    sid: string,
    meta: SessionMeta,
    serialized: Readonly<Record<string, unknown>>,
    attributes: Readonly<Record<string, string>>,
  ) => {
    const rt = await ensureAgent();
    const createdAt = new Date();
    sessions.set(sid, meta);
    if (meta.continuationToken) continuations.set(meta.continuationToken, sid);
    releases.push(
      registerSessionLineStore(sid, lineStore),
      registerInProcessRun(sid, () => ({
        attributes,
        createdAt,
        runId: sid,
        status: meta.ended ? "completed" : "running",
      })),
    );
    const chAdapter = meta.channelKey ? rt.adapters.get(meta.channelKey) : undefined;
    const ch: ChannelBindingRecord | undefined =
      meta.channelKey && chAdapter
        ? definedFields({
            auth: (serialized["eve.auth"] as SessionAuthContext | null | undefined) ?? null,
            channelKey: meta.channelKey,
            continuationToken: meta.continuationToken,
            dispatchedSeq: -1,
            state: JSON.parse(
              JSON.stringify(seedChannelState(chAdapter.state, undefined)),
            ) as JsonObject,
          })
        : undefined;
    const { "eve.channel": _c, ...fencedContext } = serialized;
    await rt.backend.seedHistory(sid, [], ch, fencedContext);
  };

  releases.push(
    registerHost({
      cancelRun: () => undefined,
      deliver: async (token, payload) => {
        const logical = logicalSessionInboxToken(token) ?? token;
        const cmd = payload as SessionCommand;
        if (typeof cmd !== "object" || cmd === null || typeof cmd.kind !== "string")
          return undefined;
        const sid =
          continuations.get(logical) ??
          [...sessions.keys()].find((id) => sessionCommandHookToken(id) === logical);
        if (sid === undefined) return undefined;
        await dispatch(sid, cmd);
        return "delivered";
      },
      runEnded: (runId) => sessions.get(runId)?.ended,
    }),
  );

  const isLive = async (sid: string) =>
    Boolean(active(sid)) &&
    ((await (await ensureAgent()).backend.readRecord(sid))?.linesClosed === true
      ? (markEnded(sid), false)
      : true);

  return {
    async createSession(input: RunInput): Promise<RunHandle> {
      const existing = input.continuationToken
        ? continuations.get(input.continuationToken)
        : undefined;
      if (existing && active(existing)) {
        if (input.continuationConflictCommand)
          await dispatch(existing, input.continuationConflictCommand, input.adapter);
        return {
          claimedContinuation: false,
          events: toReadable((await ensureAgent()).eve.session(existing).stream()),
          sessionId: existing,
        };
      }
      const prepared = await prepareInitialEntry(config, input);
      const sid = `session_${createUlid()}`;
      const meta: SessionMeta = {
        adapter: input.adapter,
        channelKey: channelKeyOf(input.channelName, input.adapter.kind),
        channelKind: input.adapter.kind,
        continuationToken: input.continuationToken,
        delegated:
          input.parent !== undefined ||
          input.adapter.kind === "subagent" ||
          hasDelegatedSessionContext(prepared.serializedContext) ||
          undefined,
        ended: false,
        retention: prepared.entry.retention,
      };
      await registerSession(sid, meta, prepared.serializedContext, {
        [SESSION_MEMBERS_ATTRIBUTE]: sessionMembersAttribute(input),
        ...(input.parent === undefined ? sessionAddressAttributes(input.continuationToken) : {}),
        ...(input.externalInvocation ? buildInvocationAttributes(input.externalInvocation) : {}),
      });
      let deliveryId = prepared.input.delivery?.deliveryId;
      let initialDelivery: Delivery | undefined;
      if (input.input.message !== undefined || (input.input.context?.length ?? 0) > 0) {
        const answerText = readInputText(input.input);
        const { delivery } = await deliver(
          sid,
          meta,
          { ...input.input, ...(answerText !== undefined && { answerText }) },
          {
            adapterOverride: input.adapter,
            auth: input.auth,
            deliveryId: input.idempotencyKey ?? deliveryId,
            deliverySource: sourceOf(
              meta.channelKind,
              prepared.input.delivery,
              input.schedule?.definition,
            ),
            principalPolicy: input.continuationConflictCommand?.principalPolicy,
            turnPolicy: input.continuationConflictCommand?.turnPolicy,
          },
        );
        if (delivery) {
          deliveryId = delivery.deliveryId;
          initialDelivery = delivery;
        }
      } else if (input.input.history?.length) {
        meta.pendingHistory = input.input.history;
      }
      const handle: RunHandle = {
        ...(deliveryId && { deliveryId }),
        events: toReadable((await ensureAgent()).eve.session(sid).stream()),
        sessionId: sid,
      };
      return initialDelivery ? attachCommandDelivery(handle, initialDelivery) : handle;
    },
    async startEntry(entry) {
      const sid = `session_${createUlid()}`;
      const ser = entry.serializedContext;
      const ch = ser["eve.channel"] as
        | { readonly kind?: string; readonly name?: string }
        | undefined;
      const channelKind = ch?.kind ?? "http";
      const meta: SessionMeta = {
        channelKey: channelKeyOf(ch?.name, channelKind),
        channelKind,
        continuationToken:
          typeof ser["eve.continuationToken"] === "string"
            ? ser["eve.continuationToken"]
            : undefined,
        delegated: channelKind === "subagent" || hasDelegatedSessionContext(ser) || undefined,
        ended: false,
        retention: entry.retention,
      };
      await registerSession(sid, meta, ser, {});
      if (entry.input.message !== undefined || (entry.input.context?.length ?? 0) > 0) {
        await deliver(sid, meta, entry.input, {
          auth: (ser["eve.auth"] as SessionAuthContext | null | undefined) ?? null,
          deliveryId: entry.idempotencyKey,
          deliverySource: { channel: channelKind },
        });
      } else if (entry.input.history?.length) {
        meta.pendingHistory = entry.input.history;
      } else {
        const rt = await ensureAgent();
        await rt.backend.prewarm(sid);
      }
      return { sessionId: sid };
    },
    dispatchContinuation: async ({ command, continuationToken, successor }) => {
      if (command.kind === "prewarm")
        return { status: "unsupported" } as SessionCommandResult<typeof command>;
      const sid = continuations.get(continuationToken);
      return sid && active(sid)
        ? await dispatch(sid, command, successor?.adapter)
        : inactiveCommandResult(identifyCommand(command));
    },
    dispatchSession: ({ command, sessionId }) => dispatch(sessionId, command),
    prewarmSession: async (sid) => ({
      status: (await isLive(sid)) ? "ready" : "no_active_session",
    }),
    resolveContinuation: async (token) => {
      const sid = continuations.get(token);
      return sid && (await isLive(sid)) ? { sessionId: sid } : undefined;
    },
    getEventStream: async (sid, opts) => {
      const ac = new AbortController();
      return toReadable(
        (await ensureAgent()).eve.session(sid).stream({
          ...opts,
          signal: opts?.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal,
        }),
        () => ac.abort(),
      );
    },
    getLineStream: async (sid, opts) => {
      const rt = await ensureAgent();
      const ac = new AbortController();
      return toReadable(
        (async function* () {
          for await (const { line } of rt.backend.streamLines(sid, {
            ...opts,
            signal: opts?.signal ? AbortSignal.any([opts.signal, ac.signal]) : ac.signal,
          })) {
            yield line;
          }
        })(),
        () => ac.abort(),
      );
    },
    getStreamTailIndex: (sid) => lineStore.tail(sid),
    getStreamTailInfo: (sid) => lineStore.tailInfo!(sid),
    readChildBinding: readRemoteChildBinding,
    holds: (token) => {
      const sid = continuations.get(token);
      return sid !== undefined && active(sid) !== undefined;
    },
    stepsRunning: (sid) => sessionWork.get(sid)?.size ?? 0,
    idle: async () => {
      while (inflight.size > 0) await Promise.allSettled(inflight);
      await cached?.backend.whenIdle?.();
    },
    settled: async (sid) => {
      const bucket = sessionWork.get(sid);
      if (bucket) await Promise.allSettled(bucket);
      await cached?.backend.whenIdle?.();
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      const activeIds = [...sessions.entries()].filter(([, m]) => !m.ended).map(([id]) => id);
      if (activeIds.length > 0 && cached) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.allSettled([...inflight, cached.backend.whenIdle?.()]),
          new Promise<void>((r) =>
            (timer = setTimeout(r, options.disposeGraceMs ?? 5_000)).unref?.(),
          ),
        ]).finally(() => clearTimeout(timer));
        const rt = cached;
        await Promise.allSettled(
          activeIds.map(async (sid) => {
            if (!active(sid)) return;
            await rt.backend.runControl!(sid, { kind: "cancel" }).catch(() => undefined);
            await rt.backend.runControl!(sid, { kind: "end", reason: "dispose" }).catch(
              () => undefined,
            );
            markEnded(sid);
          }),
        );
      }
      await Promise.allSettled(inflight);
      try {
        await cached?.eve.close();
      } finally {
        for (const release of releases.splice(0)) release();
        await mcpClientPool.closeIdle();
        sandboxConnectionPool.clear();
        mcpToolCatalogCache.clear();
      }
    },
  };
}
