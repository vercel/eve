import { EveAttachmentError } from "#attachments/errors.js";
import { deserializeUrlFilePart, isSerializedUrlFilePart } from "#attachments/url-refs.js";
import {
  callAdapterEventHandler,
  createAdapterEventDispatcher,
  defaultDeliverResult,
  seedChannelState,
  type AdapterEventDispatcher,
  type AdapterEventDispatchItem,
  type ChannelAdapter,
  type ChannelAdapterContext,
  type CommittedLine,
} from "#channel/adapter.js";
import { buildAdapterContext } from "#channel/adapter-context.js";
import { WAIT_UNTIL_TIMEOUT_MS } from "#channel/background-work.js";
import { isCompiledChannel, type CompiledChannel } from "#channel/compiled-channel.js";
import { attachCommandDelivery } from "#channel/delivery.js";
import type {
  DeliverPayload,
  PrincipalPolicy,
  Runtime,
  SessionCommand,
  SessionCommandResult,
  TurnMode,
} from "#channel/types.js";
import { isUploadsDisabled } from "#channel/upload-policy.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { deserializeValidatedCoreEntries, serializeCoreEntries } from "#context/serialize.js";
import {
  AuthKey,
  ContinuationHookTokensKey,
  ContinuationTokenKey,
  InitiatorAuthKey,
  SessionIdKey,
  SessionKey,
  SteeredByKey,
} from "#context/keys.js";
import { createLogger } from "#context/logging.js";
import { defineChannel, type ChannelDefinition } from "#definitions/authoring/channel.js";
import type { ActorChannelHost, ChannelBatchItem } from "#hosts/fenced/actor-channel.js";
import type { ChannelBindingRecord, ChannelDeliveryMeta } from "#hosts/fenced/session-record.js";
import { buildOutOfBandDataLineBytes } from "#harness/session-machine/data.js";
import { inactiveCommandResult } from "#execution/session-commands.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { createEventReader } from "#protocol/session-lines.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { deepEqual } from "#shared/deep-equal.js";
import type { Delivery } from "#shared/delivery.js";
import { checkJsonBounds } from "#shared/json-bounds.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionAuthContext } from "#shared/session-types.js";

import type { RuntimeBackend } from "./internal.js";
import type { EveRuntime, RuntimeChannelInput } from "./types.js";

export interface RuntimeChannelRegistry {
  entries(): readonly (readonly [string, CompiledChannel<any, any, any>])[];
  require(key: string, sessionId?: string): CompiledChannel<any, any, any>;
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
  let cancelled = false;
  return new ReadableStream<T>({
    async pull(controller) {
      const next = await iterator.next();
      if (cancelled) return;
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      cancelled = true;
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
): RuntimeChannelRegistry {
  const compiled = new Map<string, CompiledChannel<any, any, any>>();
  for (const [key, input] of Object.entries(channels)) {
    if (key.length === 0) {
      throw new Error("createAgent(config, { channels }) keys must be non-empty strings.");
    }
    compiled.set(
      key,
      isCompiledChannel(input)
        ? input
        : (defineChannel(input as ChannelDefinition<any, any, any, any>) as CompiledChannel<
            any,
            any,
            any
          >),
    );
  }
  return {
    entries() {
      return [...compiled.entries()];
    },
    require(key, sessionId) {
      const channel = compiled.get(key);
      if (channel === undefined) {
        throw new ChannelNotRegisteredError(key, sessionId);
      }
      return channel;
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

const ADAPTER_SKIP_CONTEXT_KEYS: ReadonlySet<string> = new Set([
  SESSION_AGENT_CONTEXT_KEY_NAME,
  BUNDLE_CONTEXT_KEY_NAME,
  "eve.channel",
]);

export function buildChannelAdapterCtx(input: {
  readonly adapter: ChannelAdapter;
  readonly auth: SessionAuthContext | null;
  readonly continuationToken?: string;
  readonly initiator?: SessionAuthContext | null;
  readonly persistedContext?: Readonly<Record<string, unknown>>;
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
  if (input.persistedContext !== undefined) {
    deserializeValidatedCoreEntries(input.persistedContext, container, ADAPTER_SKIP_CONTEXT_KEYS);
  }
  container.set(SessionIdKey, input.sessionId);
  if (input.continuationToken !== undefined) {
    container.set(ContinuationTokenKey, input.continuationToken);
  }
  container.set(AuthKey, input.auth);
  if (input.initiator !== undefined) container.set(InitiatorAuthKey, input.initiator);
  if (input.steeredBy?.length) container.set(SteeredByKey, input.steeredBy);
  container.setVirtualContext(SessionKey, {
    auth: {
      current: input.auth,
      initiator: input.initiator ?? input.auth,
      ...(input.steeredBy?.length && { steeredBy: input.steeredBy }),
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

export function diffChannelStatePatch(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  base?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = { __proto__: null, ...base };
  if (after)
    for (const [k, v] of Object.entries(after)) if (!before || !deepEqual(before[k], v)) out[k] = v;
  return Object.keys(out).length > 0 ? out : undefined;
}

async function resolveAdapterMessageFiles(
  message: MessageContent | undefined,
  adapter: ChannelAdapter,
  adapterCtx: ChannelAdapterContext,
  container: ContextContainer,
): Promise<MessageContent | undefined> {
  if (
    message === undefined ||
    typeof message === "string" ||
    adapter.fetchFile === undefined ||
    (adapter.uploadPolicy !== undefined && isUploadsDisabled(adapter.uploadPolicy))
  ) {
    return message;
  }
  const fetchFile = adapter.fetchFile;
  const resolved: Exclude<MessageContent, string>[number][] = [];
  let changed = false;
  for (const part of message) {
    if (part.type !== "file") {
      resolved.push(part);
      continue;
    }
    const href =
      part.data instanceof URL
        ? part.data.href
        : isSerializedUrlFilePart(part.data)
          ? deserializeUrlFilePart(part.data).href
          : typeof part.data === "string" &&
              !/^data:/i.test(part.data) &&
              /^[a-z][a-z0-9+.-]*:/i.test(part.data)
            ? part.data
            : undefined;
    let fetched: Awaited<ReturnType<typeof fetchFile>> = null;
    if (href !== undefined) {
      try {
        fetched = await contextStorage.run(container, () => fetchFile(href, adapterCtx));
      } catch (error) {
        changed = true;
        const filename = part.filename?.trim() || "file";
        const detail =
          error instanceof EveAttachmentError
            ? error.message
            : `Attachment retrieval failed in the "${adapter.kind}" channel.`;
        log.warn("channel attachment retrieval failed", {
          adapterKind: adapter.kind,
          error,
          filename: part.filename,
        });
        resolved.push({
          text: `Attachment ${filename} could not be retrieved: ${detail}`,
          type: "text",
        });
        continue;
      }
    }
    if (fetched === null) {
      resolved.push(part);
      continue;
    }
    changed = true;
    const rawBytes = Buffer.isBuffer(fetched) ? fetched : fetched.bytes;
    const extra = Buffer.isBuffer(fetched) ? undefined : fetched;
    resolved.push({
      ...part,
      data: new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength),
      ...(extra?.filename !== undefined && { filename: extra.filename }),
      ...(extra?.mediaType !== undefined && { mediaType: extra.mediaType }),
    });
  }
  return changed ? resolved : message;
}

export async function resolveAdapterHistoryFiles(
  history: readonly import("#shared/session-history.js").SessionHistoryMessage[],
  adapter: ChannelAdapter,
  adapterCtx: ChannelAdapterContext<Record<string, unknown>>,
  container: ContextContainer,
): Promise<readonly import("#shared/session-history.js").SessionHistoryMessage[]> {
  if (
    history.length === 0 ||
    adapter.fetchFile === undefined ||
    (adapter.uploadPolicy !== undefined && isUploadsDisabled(adapter.uploadPolicy))
  ) {
    return history;
  }
  let changed = false;
  const out: import("#shared/session-history.js").SessionHistoryMessage[] = [];
  for (const msg of history) {
    if (msg.role === "user" && msg.parts !== undefined) {
      const resolvedParts = await resolveAdapterMessageFiles(
        msg.parts,
        adapter,
        adapterCtx,
        container,
      );
      if (resolvedParts !== msg.parts && Array.isArray(resolvedParts)) {
        changed = true;
        out.push({ ...msg, parts: resolvedParts as typeof msg.parts });
        continue;
      }
    }
    out.push(msg);
  }
  return changed ? out : history;
}

export async function prepareAdapterDelivery(input: {
  readonly activeTurnAuth?: SessionAuthContext | null;
  readonly adapter?: ChannelAdapter;
  readonly auth?: SessionAuthContext | null;
  readonly baseStatePatch?: Record<string, unknown>;
  readonly channelKey?: string;
  readonly continuationToken?: string;
  readonly existingBinding?: ChannelBindingRecord;
  readonly payload: DeliverPayload;
  readonly persistedContext?: Readonly<Record<string, unknown>>;
  readonly principalPolicy?: PrincipalPolicy;
  readonly sessionId: string;
  readonly waitUntil?: (task: Promise<unknown>) => void;
}) {
  const { adapter, existingBinding: prev, payload } = input;
  const pState =
    typeof payload.state === "object" && payload.state !== null
      ? (payload.state as Record<string, unknown>)
      : undefined;
  const merged = diffChannelStatePatch(undefined, pState, input.baseStatePatch);
  let adapterCtxPair: ReturnType<typeof buildChannelAdapterCtx> | undefined;
  let contextPatch: Record<string, unknown> | undefined;
  let patch = merged;
  let stepInput;
  if (adapter && (adapter.deliver || adapter.fetchFile)) {
    const state = seedChannelState(
      adapter.state,
      prev?.state ? (merged ? { ...prev.state, ...merged } : prev.state) : merged,
    );
    const before = JSON.parse(JSON.stringify(state)) as Record<string, unknown>;
    const retaining = input.principalPolicy === "retain" && input.activeTurnAuth !== undefined;
    const effectiveAuth = retaining
      ? input.activeTurnAuth
      : input.auth === undefined
        ? (prev?.auth ?? null)
        : input.auth;
    const steeredBy =
      retaining &&
      input.auth != null &&
      (effectiveAuth == null || input.auth.principalId !== effectiveAuth.principalId)
        ? [input.auth]
        : undefined;
    const deliverPayload: DeliverPayload =
      input.auth !== undefined && payload.auth === undefined
        ? { ...payload, auth: input.auth }
        : payload;
    adapterCtxPair = buildChannelAdapterCtx({
      adapter,
      auth: effectiveAuth,
      continuationToken: input.continuationToken ?? prev?.continuationToken,
      ...(input.persistedContext !== undefined && { persistedContext: input.persistedContext }),
      sessionId: input.sessionId,
      state,
      steeredBy,
      waitUntil: input.waitUntil,
    });
    const beforeCtx = serializeCoreEntries(adapterCtxPair.container, ADAPTER_SKIP_CONTEXT_KEYS);
    stepInput = await contextStorage.run(adapterCtxPair.container, () =>
      adapter.deliver
        ? adapter.deliver(deliverPayload, adapterCtxPair!.ctx)
        : defaultDeliverResult(deliverPayload),
    );
    const afterCtx = serializeCoreEntries(adapterCtxPair.container, ADAPTER_SKIP_CONTEXT_KEYS);
    const delta: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(afterCtx)) {
      if (JSON.stringify(beforeCtx[key]) !== JSON.stringify(value)) {
        delta[key] = value;
      }
    }
    for (const key of Object.keys(beforeCtx)) {
      if (!(key in afterCtx)) delta[key] = undefined;
    }
    if (Object.keys(delta).length > 0) contextPatch = delta;
    if (stepInput) {
      patch = diffChannelStatePatch(before, adapterCtxPair.ctx.state, merged);
      if (adapter.fetchFile !== undefined && stepInput.message !== undefined) {
        const resolvedMessage = await resolveAdapterMessageFiles(
          stepInput.message,
          adapter,
          adapterCtxPair.ctx,
          adapterCtxPair.container,
        );
        if (resolvedMessage !== stepInput.message) {
          stepInput = { ...stepInput, message: resolvedMessage };
        }
      }
      if (adapter.fetchFile !== undefined && stepInput.history !== undefined) {
        const resolvedHistory = await resolveAdapterHistoryFiles(
          stepInput.history,
          adapter,
          adapterCtxPair.ctx,
          adapterCtxPair.container,
        );
        if (resolvedHistory !== stepInput.history) {
          stepInput = { ...stepInput, history: resolvedHistory };
        }
      }
    }
  } else {
    stepInput = defaultDeliverResult(payload);
  }
  const channelMeta: ChannelDeliveryMeta | undefined = input.channelKey
    ? {
        channelKey: input.channelKey,
        ...(input.continuationToken !== undefined && {
          continuationToken: input.continuationToken,
        }),
        ...(patch && { statePatch: JSON.parse(JSON.stringify(patch)) as JsonObject }),
      }
    : undefined;
  return {
    adapterCtxPair,
    channelMeta,
    ...(contextPatch !== undefined && { contextPatch }),
    continuationAliases: adapterCtxPair?.container.get(ContinuationHookTokensKey),
    stepInput,
  };
}

interface EmbeddedChannel extends Pick<
  Runtime,
  "createSession" | "getStreamTailIndex" | "hasRunnableOwner"
> {
  readonly isSessionExpired?: (sessionId: string) => boolean;
  readonly onSessionEnded?: (sessionId: string) => void;
  readonly resolveActiveSessionId: (token: string) => Promise<string | undefined>;
  readonly send: (
    sessionId: string,
    payload: DeliverPayload,
    adapter: ChannelAdapter | undefined,
    options: {
      readonly auth?: SessionAuthContext | null;
      readonly caller?: import("#channel/types.js").TurnCaller;
      readonly continuationToken?: string;
      readonly deliveryId?: string;
      readonly principalPolicy?: PrincipalPolicy;
      readonly reply?: boolean;
      readonly turnPolicy?: TurnMode;
      readonly typedAnswers?: boolean;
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
      await backend.prewarm(sessionId);
      return { status: "ready" } as SessionCommandResult<TCommand>;
    }
    if (command.kind === "reset") {
      const deliveryId = command.deliveryId;
      if (backend.runControl !== undefined) {
        await backend.runControl(sessionId, {
          ...(deliveryId !== undefined && { deliveryId }),
          kind: "end",
          ...(command.reason !== undefined && { reason: command.reason }),
        });
        channel.onSessionEnded?.(sessionId);
        return {
          ...(deliveryId !== undefined && { deliveryId }),
          previousSessionId: sessionId,
          status: "reset",
        } as SessionCommandResult<TCommand>;
      }
      const delivery = await handle.end({ waitUntil });
      await delivery.result().catch(() => undefined);
      channel.onSessionEnded?.(sessionId);
      return attachCommandDelivery(
        {
          ...(deliveryId !== undefined && { deliveryId }),
          previousSessionId: sessionId,
          status: "reset",
        } as SessionCommandResult<TCommand>,
        delivery,
      );
    }
    if (command.kind === "emit-data") {
      const existing = await backend.readRecord(sessionId);
      if (existing === undefined || existing.linesClosed === true) {
        return inactiveCommandResult(command);
      }
      const bytes = buildOutOfBandDataLineBytes(command.data);
      const emitted =
        backend.emitData !== undefined ? await backend.emitData(sessionId, bytes) : false;
      return (
        emitted ? { sessionId, status: "accepted" } : inactiveCommandResult(command)
      ) as SessionCommandResult<TCommand>;
    }
    if (command.kind === "cancel" || command.kind === "clear" || command.kind === "compact") {
      const existing = await backend.readRecord(sessionId);
      if (existing === undefined || existing.linesClosed === true) {
        return inactiveCommandResult(command);
      }
      const deliveryId = command.deliveryId;
      if (backend.runControl !== undefined) {
        const controlWork = backend.runControl(sessionId, {
          ...(deliveryId !== undefined && { deliveryId }),
          kind: command.kind,
          ...(command.kind === "cancel" &&
            command.turnId !== undefined && { turnId: command.turnId }),
        });
        waitUntil?.(controlWork);
        void controlWork.catch(() => undefined);
        return {
          ...(deliveryId !== undefined && { deliveryId }),
          sessionId,
          status: "accepted",
        } as SessionCommandResult<TCommand>;
      }
      const delivery =
        command.kind === "cancel"
          ? await handle.cancel({
              ...(command.turnId !== undefined && { turnId: command.turnId }),
              waitUntil,
            })
          : await handle[command.kind]({ waitUntil });
      return attachCommandDelivery(
        { sessionId, status: "accepted" } as SessionCommandResult<TCommand>,
        delivery,
      );
    }
    type AuthCallbackArg = Parameters<
      NonNullable<RuntimeBackend["deliverAuthorizationCallback"]>
    >[1];
    const rawCommand = command as {
      readonly attemptId?: string;
      readonly authorizationCallback?: AuthCallbackArg;
      readonly callback?: AuthCallbackArg["callback"];
      readonly connectionName?: string;
      readonly deliveryId?: string;
      readonly kind: string;
      readonly payloads?: readonly { readonly authorizationCallback?: AuthCallbackArg }[];
    };
    if (rawCommand.kind === "authorization-callback") {
      const callbacks: AuthCallbackArg[] = [];
      if (rawCommand.payloads !== undefined) {
        for (const entry of rawCommand.payloads) {
          if (entry.authorizationCallback !== undefined) {
            callbacks.push(entry.authorizationCallback);
          }
        }
      } else {
        const single =
          rawCommand.authorizationCallback ??
          (rawCommand.attemptId !== undefined &&
          rawCommand.callback !== undefined &&
          rawCommand.connectionName !== undefined
            ? {
                attemptId: rawCommand.attemptId,
                callback: rawCommand.callback,
                connectionName: rawCommand.connectionName,
              }
            : undefined);
        if (single !== undefined) callbacks.push(single);
      }
      if (callbacks.length > 0 && backend.deliverAuthorizationCallback !== undefined) {
        for (const cb of callbacks) {
          const work = backend.deliverAuthorizationCallback(sessionId, cb);
          waitUntil?.(work);
          void work.catch(() => undefined);
        }
      }
      return {
        ...(rawCommand.deliveryId !== undefined && { deliveryId: rawCommand.deliveryId }),
        sessionId,
        status: "accepted",
      } as SessionCommandResult<TCommand>;
    }
    if (command.kind === "send") {
      const existing = await backend.readRecord(sessionId);
      if (existing?.linesClosed === true) {
        channel.onSessionEnded?.(sessionId);
        return { status: "session_not_active" } as SessionCommandResult<TCommand>;
      }
      const deliveryId = command.delivery?.deliveryId ?? command.idempotencyKey;
      const isReply = "reply" in command && command.reply === true;
      const delivery = await channel.send(sessionId, command.payload, adapterOverride, {
        auth: command.auth,
        ...(command.caller !== undefined && { caller: command.caller }),
        continuationToken,
        deliveryId,
        principalPolicy: command.principalPolicy,
        ...(isReply && { reply: true }),
        turnPolicy: command.turnPolicy,
        ...(command.caller !== undefined && { typedAnswers: false }),
      });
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
      `Embedded channel runtime does not support session command "${rawCommand.kind}".`,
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
      if (channel.isSessionExpired?.(sessionId) === true) {
        const error = new Error(`Session "${sessionId}" has expired.`);
        error.name = "RunExpiredError";
        throw error;
      }
      const ac = new AbortController();
      const signal =
        streamOptions?.signal !== undefined
          ? AbortSignal.any([streamOptions.signal, ac.signal])
          : ac.signal;
      return toReadable(runtime.session(sessionId).stream({ ...streamOptions, signal }), () =>
        ac.abort(),
      );
    },
    getLineStream: async (sessionId, streamOptions): Promise<ReadableStream<unknown>> => {
      if (channel.isSessionExpired?.(sessionId) === true) {
        const error = new Error(`Session "${sessionId}" has expired.`);
        error.name = "RunExpiredError";
        throw error;
      }
      if ((await backend.readRecord(sessionId)) === undefined) {
        const error = new Error(`Session "${sessionId}" has no stream here.`);
        error.name = "WorkflowRunNotFoundError";
        throw error;
      }
      const ac = new AbortController();
      const signal =
        streamOptions?.signal !== undefined
          ? AbortSignal.any([streamOptions.signal, ac.signal])
          : ac.signal;
      return toReadable(
        (async function* () {
          for await (const { line } of backend.streamLines(sessionId, {
            ...streamOptions,
            signal,
          })) {
            yield line;
          }
        })(),
        () => ac.abort(),
      );
    },
    getStreamTailIndex: channel.getStreamTailIndex,
    ...(channel.hasRunnableOwner !== undefined && { hasRunnableOwner: channel.hasRunnableOwner }),
    async prewarmSession(sessionId) {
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
  onContinuationAlias?: (sessionId: string, tokens: readonly string[]) => void,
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
    if (existing !== undefined && existing.expectedDispatchedSeq === binding.dispatchedSeq) {
      const patch = diffChannelStatePatch(existing.binding.state, binding.state);
      if (patch !== undefined) {
        existing.state = { ...existing.state, ...patch };
      }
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
          const aliases = container.get(ContinuationHookTokensKey);
          if (aliases?.length) onContinuationAlias?.(sessionId, aliases);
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
      const view = structuredClone(beforeView);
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
        ...binding,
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
