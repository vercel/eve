import {
  callAdapterEventHandler,
  createAdapterEventDispatcher,
  seedChannelState,
  type AdapterEventDispatcher,
  type AdapterEventDispatchItem,
  type ChannelAdapter,
  type ChannelAdapterContext,
  type CommittedLine,
} from "#channel/adapter.js";
import { buildAdapterContext } from "#channel/adapter-context.js";
import { WAIT_UNTIL_TIMEOUT_MS } from "#channel/background-work.js";
import {
  isCompiledChannel,
  setChannelInstrumentationKind,
  type CompiledChannel,
} from "#channel/compiled-channel.js";
import { buildChannelInstrumentationProjection } from "#channel/instrumentation.js";
import { attachCommandDelivery } from "#channel/delivery.js";
import type {
  DeliverPayload,
  PrincipalPolicy,
  Runtime,
  SessionCommand,
  SessionCommandResult,
  TurnMode,
} from "#channel/types.js";
import {
  createCrossChannelToFn,
  type CrossChannelTarget,
  type CrossChannelToFn,
} from "#channel/cross-channel-receive.js";
import { buildConversationContext } from "#channel/conversation-context.js";
import { withLiveChannelState } from "#channel/live-channel-state.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { ConversationContextKey } from "#context/conversation-context.js";
import {
  AuthKey,
  ChannelInstrumentationKey,
  ContinuationHookTokensKey,
  ContinuationTokenKey,
  InitiatorAuthKey,
  SessionIdKey,
  SessionKey,
  SteeredByKey,
  ToolChannelKey,
} from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { defineChannel, type ChannelDefinition } from "#definitions/authoring/channel.js";
import { channelOf } from "#definitions/frame.js";
import { ChannelKey } from "#execution/session/runtime-context-keys.js";
import { resolveInstrumentationEnvironment } from "#shared/dev-environment.js";
import type { ActorChannelHost, ChannelBatchItem } from "#hosts/fenced/actor-channel.js";
import { projectActiveTurnFromRecord } from "#hosts/fenced/active-turn.js";
import type { ChannelBindingRecord, ChannelDeliveryMeta } from "#hosts/fenced/session-record.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { EVE_MESSAGE_STREAM_VERSION } from "#protocol/session-http.js";
import { createEventReader } from "#protocol/session-lines.js";
import {
  copyView,
  emptySessionView,
  foldReceivedEvent,
} from "#protocol/session-projection/fold.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { Delivery } from "#shared/delivery.js";
import { checkJsonBounds } from "#shared/json-bounds.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionAuthContext } from "#shared/session-types.js";

import { SessionNotActiveError, type RuntimeBackend } from "./internal.js";
import type { EveRuntime, RuntimeChannelInput } from "./types.js";

export interface RuntimeChannelRegistry {
  alias?(token: string, sessionId: string): void;
  entries?(): ReadonlyArray<readonly [string, CompiledChannel<any, any, any>]>;
  find?(key: string): CompiledChannel<any, any, any> | undefined;
  require(key: string, sessionId?: string): CompiledChannel<any, any, any>;
  resolveAlias?(token: string): string | undefined;
}

export class ChannelNotRegisteredError extends Error {
  readonly channelKey: string;
  constructor(channelKey: string, sessionId?: string) {
    const where = sessionId !== undefined ? ` for session "${sessionId}"` : "";
    super(
      `Channel "${channelKey}" is not registered on this agent${where}. Register it via createAgent(config, { channels: { ${JSON.stringify(channelKey)}: channel } }).`,
    );
    this.name = "ChannelNotRegisteredError";
    this.channelKey = channelKey;
  }
}

export const MAX_CHANNEL_META_BYTES = 64 * 1024;
const utf8 = new TextEncoder();
const log = createLogger("hosts.channel-dispatch");

export function toReadable<T>(
  iterable: AsyncIterable<T>,
  onCancel?: () => void,
): ReadableStream<T> {
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream<T>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      onCancel?.();
      await iterator.return?.();
    },
  });
}

export function assertChannelMetaBounds(
  value: ChannelDeliveryMeta | ChannelBindingRecord,
  label = "channel metadata",
): void {
  if (checkJsonBounds(value, { maxDepth: 32, maxNodes: 8192 })) {
    throw new Error(`Invalid ${label}: expected bounded JSON without prototype keys.`);
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new Error(`Invalid ${label}: must be JSON-serializable.`, { cause: error });
  }
  const bytes = utf8.encode(serialized).byteLength;
  if (bytes > MAX_CHANNEL_META_BYTES) {
    throw new Error(
      `Channel ${label} exceeds the ${MAX_CHANNEL_META_BYTES}-byte limit (got ${bytes} bytes).`,
    );
  }
}

export function createRuntimeChannelRegistry(
  channels: Readonly<Record<string, RuntimeChannelInput>>,
  sharedAliases?: Map<string, string>,
): RuntimeChannelRegistry {
  const compiled = new Map<string, CompiledChannel<any, any, any>>();
  for (const [key, input] of Object.entries(channels)) {
    if (key.length === 0) {
      throw new Error("createAgent(config, { channels }) keys must be non-empty strings.");
    }
    const ch = isCompiledChannel(input)
      ? input
      : (defineChannel(input as ChannelDefinition<any, any, any, any>) as CompiledChannel<
          any,
          any,
          any
        >);
    setChannelInstrumentationKind(ch, `channel:${key}`);
    compiled.set(key, ch);
  }
  const aliases = sharedAliases ?? new Map<string, string>();
  return {
    alias(token, sessionId) {
      aliases.set(token, sessionId);
    },
    entries() {
      return [...compiled.entries()];
    },
    find(key) {
      return compiled.get(key);
    },
    require(key, sessionId) {
      const channel = compiled.get(key);
      if (channel === undefined) {
        throw new ChannelNotRegisteredError(key, sessionId);
      }
      return channel;
    },
    resolveAlias(token) {
      return aliases.get(token);
    },
  };
}

function turnIdOfEvent(event: SessionEvent): string | undefined {
  if ("scope" in event && event.scope?.turnId !== undefined) return event.scope.turnId;
  if (
    event.type === "turn.started" ||
    event.type === "turn.settled" ||
    event.type === "turn.paused" ||
    event.type === "delivery.consumed"
  ) {
    return event.data.turnId;
  }
  return undefined;
}

function turnIdOfCommitted(event: SessionEvent | CommittedLine): string | undefined {
  if (!("facts" in event)) return turnIdOfEvent(event);
  let turnId: string | undefined;
  for (const fact of event.facts) {
    const next = turnIdOfEvent(fact);
    if (next !== undefined) turnId = next;
  }
  return turnId;
}

export function buildChannelAdapterCtx(input: {
  readonly adapter: ChannelAdapter;
  readonly auth: SessionAuthContext | null;
  readonly continuationToken?: string;
  readonly initiator?: SessionAuthContext | null;
  readonly position?: ChannelAdapterContext["position"];
  readonly scope?: ChannelAdapterContext["scope"];
  readonly sessionId: string;
  readonly state: Record<string, unknown>;
  readonly steeredBy?: readonly SessionAuthContext[];
  readonly turnId?: string;
  readonly view?: SessionView;
  readonly waitUntil?: (task: Promise<unknown>) => void;
}): { readonly container: ContextContainer; readonly ctx: ChannelAdapterContext } {
  const container = new ContextContainer();
  container.set(SessionIdKey, input.sessionId);
  if (input.continuationToken !== undefined) {
    container.set(ContinuationTokenKey, input.continuationToken);
  }
  const initiator = input.initiator ?? input.auth;
  container.set(AuthKey, input.auth);
  container.set(InitiatorAuthKey, initiator);
  if (input.steeredBy !== undefined && input.steeredBy.length > 0) {
    container.set(SteeredByKey, input.steeredBy);
  }
  container.setVirtualContext(SessionKey, {
    auth: {
      current: input.auth,
      initiator,
      ...(input.steeredBy !== undefined &&
        input.steeredBy.length > 0 && { steeredBy: input.steeredBy }),
    },
    sessionId: input.sessionId,
    turn: {
      id: input.turnId ?? input.scope?.turnId ?? input.view?.session.latestTurnId ?? "",
      sequence: input.view ? Object.keys(input.view.turns).length : 0,
    },
  });
  const built = buildAdapterContext({ ...input.adapter, state: input.state }, container);
  return {
    container,
    ctx: {
      ...built,
      ...(input.position !== undefined && { position: input.position }),
      ...(input.scope !== undefined && { scope: input.scope }),
      ...(input.view !== undefined && { view: input.view }),
      ...(input.waitUntil !== undefined && { waitUntil: input.waitUntil }),
      state: input.state,
    },
  };
}

interface EmbeddedChannel extends Pick<
  Runtime,
  "createSession" | "getStreamTailIndex" | "hasRunnableOwner"
> {
  readonly resolveActiveSessionId: (token: string) => Promise<string | undefined>;
  readonly send: (
    sessionId: string,
    payload: DeliverPayload,
    adapter: ChannelAdapter | undefined,
    options: {
      readonly auth?: SessionAuthContext | null;
      readonly callback?: import("#channel/types.js").SessionCallback;
      readonly continuationToken?: string;
      readonly deliveryId?: string;
      readonly idempotencyKey?: string;
      readonly principalPolicy?: PrincipalPolicy;
      readonly reply?: true;
      readonly turnPolicy?: TurnMode;
      readonly typedAnswers?: false;
    },
  ) => Promise<Delivery>;
  readonly waitUntil: (promise: Promise<unknown>) => void;
}

export function createEmbeddedChannelRuntime(
  runtime: EveRuntime,
  backend: RuntimeBackend,
  channel: EmbeddedChannel,
): Runtime {
  const waitUntil = channel.waitUntil;
  const dispatch = async <TCommand extends SessionCommand>(
    sessionId: string,
    command: TCommand,
    adapterOverride?: ChannelAdapter,
    continuationToken?: string,
  ): Promise<SessionCommandResult<TCommand>> => {
    const handle = runtime.session(sessionId);
    if (command.kind === "prewarm") {
      if (channel.hasRunnableOwner !== undefined && !(await channel.hasRunnableOwner(sessionId))) {
        return { status: "no_active_session" } as SessionCommandResult<TCommand>;
      }
      await backend.prewarm(sessionId);
      return { status: "ready" } as SessionCommandResult<TCommand>;
    }
    if (command.kind === "reset") {
      if (channel.hasRunnableOwner !== undefined && !(await channel.hasRunnableOwner(sessionId))) {
        return { status: "no_active_session" } as SessionCommandResult<TCommand>;
      }
      const delivery =
        backend.endSession !== undefined
          ? await backend.endSession(sessionId, {
              ...(command.deliveryId !== undefined && { deliveryId: command.deliveryId }),
              ...(command.reason !== undefined && { reason: command.reason }),
              waitUntil,
            })
          : await handle.end({ waitUntil });
      await delivery.result().catch(() => undefined);
      return attachCommandDelivery(
        { previousSessionId: sessionId, status: "reset" } as SessionCommandResult<TCommand>,
        delivery,
      );
    }
    if (command.kind === "cancel" || command.kind === "clear" || command.kind === "compact") {
      if (channel.hasRunnableOwner !== undefined && !(await channel.hasRunnableOwner(sessionId))) {
        return (
          command.kind === "cancel" ? { status: "no_active_turn" } : { status: "no_active_session" }
        ) as SessionCommandResult<TCommand>;
      }
      const delivery =
        backend.runControl !== undefined
          ? await backend.runControl(sessionId, {
              ...(command.deliveryId !== undefined && { deliveryId: command.deliveryId }),
              kind: command.kind,
              ...(command.kind === "cancel" &&
                command.turnId !== undefined && { turnId: command.turnId }),
              waitUntil,
            })
          : command.kind === "cancel"
            ? await handle.cancel({
                ...(command.turnId !== undefined && { turnId: command.turnId }),
                waitUntil,
              })
            : await handle[command.kind]({ waitUntil });
      return attachCommandDelivery(
        {
          deliveryId: delivery.deliveryId,
          sessionId,
          status: "accepted",
        } as SessionCommandResult<TCommand>,
        delivery,
      );
    }
    if (command.kind === "emit-data") {
      const emitted = (await backend.emitData?.(sessionId, command.data)) ?? false;
      return (
        emitted ? { sessionId, status: "accepted" } : { status: "session_not_active" }
      ) as SessionCommandResult<TCommand>;
    }
    if (command.kind === "send") {
      const isReply = "reply" in command && command.reply === true;
      const deliveryId = command.delivery?.deliveryId ?? command.idempotencyKey;
      const callerCallback =
        "caller" in command && command.caller?.replyTo.kind === "callback"
          ? {
              callId: command.caller.callId,
              subagentName: command.caller.subagentName,
              token: command.caller.replyTo.token,
              url: command.caller.replyTo.url,
            }
          : undefined;
      let delivery: Delivery;
      try {
        delivery = await channel.send(sessionId, command.payload, adapterOverride, {
          auth: command.auth,
          ...(callerCallback !== undefined && { callback: callerCallback }),
          continuationToken,
          deliveryId,
          ...(command.idempotencyKey !== undefined && { idempotencyKey: command.idempotencyKey }),
          principalPolicy: command.principalPolicy,
          ...(isReply && { reply: true as const }),
          ...("caller" in command &&
            command.caller !== undefined && { typedAnswers: false as const }),
          turnPolicy: command.turnPolicy,
        });
      } catch (error) {
        if (error instanceof SessionNotActiveError) {
          return { status: "session_not_active" } as SessionCommandResult<TCommand>;
        }
        throw error;
      }
      return attachCommandDelivery(
        {
          deliveryId: delivery.deliveryId,
          sessionId: delivery.sessionId,
          status: "accepted",
        } as SessionCommandResult<TCommand>,
        delivery,
      );
    }
    throw new Error(
      `Embedded channel runtime does not support session command "${String((command as { readonly kind?: unknown }).kind)}".`,
    );
  };

  return {
    createSession: channel.createSession,
    async dispatchContinuation({ command, continuationToken, successor }) {
      const existingId = await channel.resolveActiveSessionId(continuationToken);
      if (existingId === undefined) {
        return (
          command.kind === "reset"
            ? { status: "no_active_session" }
            : { status: "session_not_active" }
        ) as SessionCommandResult<typeof command>;
      }
      return await dispatch(existingId, command, successor?.adapter, continuationToken);
    },
    dispatchSession: ({ command, sessionId }) => dispatch(sessionId, command),
    getEventStream: async (
      sessionId,
      streamOptions,
    ): Promise<ReadableStream<SessionStreamEvent>> => {
      await backend.assertStreamReadable?.(sessionId);
      if ((await backend.readRecord(sessionId, { fresh: false })) === undefined) {
        throw Object.assign(new Error(`Session "${sessionId}" not found.`), {
          name: "WorkflowRunNotFoundError",
        });
      }
      const cancelController = new AbortController();
      const signal =
        streamOptions?.signal === undefined
          ? cancelController.signal
          : AbortSignal.any([streamOptions.signal, cancelController.signal]);
      return toReadable(runtime.session(sessionId).stream({ ...streamOptions, signal }), () =>
        cancelController.abort(),
      );
    },
    getLineStream: async (sessionId, streamOptions): Promise<ReadableStream<unknown>> => {
      await backend.assertStreamReadable?.(sessionId);
      if ((await backend.readRecord(sessionId, { fresh: false })) === undefined) {
        throw Object.assign(new Error(`Session "${sessionId}" not found.`), {
          name: "WorkflowRunNotFoundError",
        });
      }
      const cancelController = new AbortController();
      const signal =
        streamOptions?.signal === undefined
          ? cancelController.signal
          : AbortSignal.any([streamOptions.signal, cancelController.signal]);
      return toReadable(
        (async function* () {
          for await (const { line } of backend.streamLines(sessionId, {
            ...streamOptions,
            signal,
          })) {
            yield line;
          }
        })(),
        () => cancelController.abort(),
      );
    },
    getStreamTailIndex: channel.getStreamTailIndex,
    getStreamVersion: async () => EVE_MESSAGE_STREAM_VERSION,
    getTurnState: async (sessionId) =>
      projectActiveTurnFromRecord(await backend.readRecord(sessionId)),
    ...(channel.hasRunnableOwner !== undefined && { hasRunnableOwner: channel.hasRunnableOwner }),
    async prewarmSession(sessionId) {
      if (channel.hasRunnableOwner !== undefined && !(await channel.hasRunnableOwner(sessionId))) {
        return { status: "no_active_session" };
      }
      await backend.prewarm(sessionId);
      return { status: "ready" };
    },
    async resolveContinuation(continuationToken) {
      const sessionId = await channel.resolveActiveSessionId(continuationToken);
      return sessionId === undefined ? undefined : { sessionId };
    },
  };
}

interface LiveSliceState {
  binding: ChannelBindingRecord;
  readonly dispatcher: AdapterEventDispatcher;
  expectedDispatchedSeq: number;
  state: Record<string, unknown>;
}

export async function capAdapterWait<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Channel adapter handler did not settle within ${WAIT_UNTIL_TIMEOUT_MS} ms.`,
              ),
            ),
          WAIT_UNTIL_TIMEOUT_MS,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createActorChannelHost(
  registry: RuntimeChannelRegistry,
  options: {
    readonly getRuntime?: (channelName?: string) => Runtime | undefined;
  } = {},
): ActorChannelHost {
  const liveSlices = new WeakMap<object, LiveSliceState>();

  const requireAdapter = (
    binding: ChannelBindingRecord,
    sessionId: string,
  ): ChannelAdapter | undefined => {
    try {
      return registry.require(binding.channelKey, sessionId).adapter;
    } catch (error) {
      if (error instanceof ChannelNotRegisteredError) {
        log.warn("channel is no longer registered; retiring the session binding", {
          channelKey: binding.channelKey,
          sessionId,
        });
        return undefined;
      }
      throw error;
    }
  };

  const ensureLiveSlice = (
    drive: object,
    adapter: ChannelAdapter,
    binding: ChannelBindingRecord,
    sessionId: string,
  ): LiveSliceState => {
    const existing = liveSlices.get(drive);
    if (
      existing !== undefined &&
      existing.expectedDispatchedSeq === binding.dispatchedSeq &&
      (existing.binding.turnId === binding.turnId || existing.binding.turnId === undefined)
    ) {
      existing.binding = binding;
      return existing;
    }
    existing?.dispatcher.close();
    const state = seedChannelState(adapter.state, binding.state);
    const live: LiveSliceState = {
      binding,
      dispatcher: createAdapterEventDispatcher({
        adapter,
        async invoke(event, meta) {
          const eventTurnId =
            turnIdOfCommitted(event) ?? live.binding.turnId ?? meta.view.session.latestTurnId;
          const { container, ctx } = buildChannelAdapterCtx({
            adapter,
            auth: live.binding.auth,
            continuationToken: live.binding.continuationToken,
            position: meta.position,
            scope: meta.scope ?? (eventTurnId !== undefined ? { turnId: eventTurnId } : undefined),
            sessionId,
            state: live.state,
            turnId: eventTurnId,
            view: meta.view,
            waitUntil: meta.waitUntil,
          });
          await contextStorage.run(container, () => callAdapterEventHandler(adapter, event, ctx));
          live.state = ctx.state;
          const aliased = container.get(ContinuationTokenKey);
          const claimedTokens = container.get(ContinuationHookTokensKey);
          if (claimedTokens !== undefined) {
            for (const token of claimedTokens) {
              registry.alias?.(token, sessionId);
            }
          }
          if (aliased !== undefined && aliased !== live.binding.continuationToken) {
            live.binding = { ...live.binding, continuationToken: aliased };
            registry.alias?.(aliased, sessionId);
          }
        },
        onSettle: () => adapter.settle?.(live.state),
        onClose: () => adapter.close?.(live.state),
      }),
      expectedDispatchedSeq: binding.dispatchedSeq,
      state,
    };
    liveSlices.set(drive, live);
    return live;
  };

  return {
    seedStepContext(ctx, { binding, drive, sessionId }) {
      const adapter = requireAdapter(binding, sessionId);
      if (adapter === undefined) return;
      const live = ensureLiveSlice(drive, adapter, binding, sessionId);
      const refreshChannelContext = () => {
        const liveAdapter = { ...adapter, state: live.state };
        ctx.setVirtualContext(ChannelKey, liveAdapter);
        ctx.setVirtualContext(
          ChannelInstrumentationKey,
          buildChannelInstrumentationProjection({
            adapter: liveAdapter,
            channelName: binding.channelKey,
          }),
        );
        ctx.setVirtualContext(
          ConversationContextKey,
          buildConversationContext(
            {
              adapter: liveAdapter,
              auth: binding.auth,
              channelName: binding.channelKey,
              continuationToken: binding.continuationToken,
              input: {},
            },
            resolveInstrumentationEnvironment(),
          ),
        );
      };
      refreshChannelContext();
      const crossChannelTargets: CrossChannelTarget[] = (registry.entries?.() ?? []).map(
        ([name, compiled]) => ({
          adapter: compiled.adapter,
          definition: compiled,
          name,
          ...(compiled.receive !== undefined && { receive: compiled.receive }),
          ...(compiled.turnPolicy !== undefined && { turnPolicy: compiled.turnPolicy }),
        }),
      );
      const crossChannelTo: CrossChannelToFn = (targetChannel, target) => {
        const matched = crossChannelTargets.find(
          (entry) =>
            (entry.definition as unknown) === targetChannel ||
            (typeof targetChannel === "string" && entry.name === targetChannel),
        );
        const rt = options.getRuntime?.(matched?.name);
        if (rt === undefined) {
          throw new Error("Cross-channel delivery is unavailable in this runtime context.");
        }
        return createCrossChannelToFn(rt, crossChannelTargets)(targetChannel, target);
      };
      ctx.setVirtualContext(ToolChannelKey, {
        get channel() {
          return withLiveChannelState(channelOf(ctx), {
            getState: () => live.state,
            persist: refreshChannelContext,
          });
        },
        to: crossChannelTo,
      });
    },
    async recover({ binding, drive, ended, nextLineSeq, readLines, sessionId, filteredSkips }) {
      const adapter = requireAdapter(binding, sessionId);
      if (adapter === undefined) {
        return { ...binding, dispatchedSeq: nextLineSeq - 1, retired: true as const };
      }
      const beforeView = emptySessionView();
      const reader = createEventReader();
      const items: ChannelBatchItem[] = [];
      let expected = 0;
      for await (const { line, seq } of readLines) {
        if (seq >= nextLineSeq) break;
        if (!filteredSkips && seq !== expected) throw new Error("Missing channel line");
        expected = seq + 1;
        if (!("facts" in line)) continue;
        if (seq > binding.dispatchedSeq) items.push({ kind: "line", line, seq });
        else for (const event of reader.read(line, seq)) foldReceivedEvent(beforeView, event);
      }
      if (!filteredSkips && expected < nextLineSeq) throw new Error("Incomplete channel stream");
      return this.dispatchCommitted({
        binding,
        drive,
        ended,
        beforeView,
        items,
        sessionId,
        sliceEnd: true,
        throughSeq: nextLineSeq - 1,
      });
    },
    async dispatchProgress({ binding, drive, event, nextLineSeq, sessionId, view }) {
      const adapter = requireAdapter(binding, sessionId);
      if (adapter === undefined) return;
      const live = ensureLiveSlice(drive, adapter, binding, sessionId);
      await capAdapterWait(
        live.dispatcher.deliver([
          { event, position: { index: 0, line: nextLineSeq }, progress: true, view },
        ]),
      );
    },
    async dispatchCommitted({
      beforeView,
      binding,
      drive,
      ended,
      items,
      sessionId,
      sliceEnd,
      throughSeq,
    }) {
      const adapter = requireAdapter(binding, sessionId);
      if (adapter === undefined) {
        return {
          ...binding,
          dispatchedSeq: Math.max(binding.dispatchedSeq, throughSeq),
          retired: true as const,
        };
      }
      const live = ensureLiveSlice(drive, adapter, binding, sessionId);
      const view = copyView(beforeView);
      const reader = createEventReader();
      let sawEnded = ended;

      for (const item of items) {
        if (item.kind === "progress") {
          await live.dispatcher.deliver([
            {
              event: item.event,
              position: { index: 0, line: item.nextLineSeq },
              progress: true,
              view,
            },
          ]);
          continue;
        }
        const { line, seq } = item;
        if (!("facts" in line) || seq <= binding.dispatchedSeq) continue;
        const lineItems: AdapterEventDispatchItem[] = [];
        for (const streamEvent of reader.read(line, seq)) {
          const { meta, ...rawEvent } = streamEvent;
          if (rawEvent.type === "content.delta" || rawEvent.type === "call.progress") continue;
          foldReceivedEvent(view, streamEvent);
          if (rawEvent.type === "session.ended") sawEnded = true;
          lineItems.push({ event: rawEvent, position: meta.position, progress: false, view });
        }
        await live.dispatcher.deliver(lineItems);
      }

      const nextDispatchedSeq = Math.max(binding.dispatchedSeq, throughSeq);
      live.expectedDispatchedSeq = nextDispatchedSeq;
      if (sliceEnd) {
        try {
          await live.dispatcher.settle();
        } finally {
          live.dispatcher.close();
          liveSlices.delete(drive);
        }
      }

      const baseBinding: ChannelBindingRecord = {
        ...live.binding,
        dispatchedSeq: nextDispatchedSeq,
        ...(sawEnded && { retired: true as const }),
      };
      try {
        const nextBinding: ChannelBindingRecord = {
          ...baseBinding,
          state: JSON.parse(JSON.stringify(live.state)) as JsonObject,
        };
        assertChannelMetaBounds(nextBinding, "saved channel state");
        return nextBinding;
      } catch (error) {
        log.warn("dropped invalid or oversized channel state update; keeping previous state", {
          channelKey: binding.channelKey,
          error,
          sessionId,
        });
        if (!sliceEnd) live.state = seedChannelState(adapter.state, binding.state);
        return baseBinding;
      }
    },
  };
}
