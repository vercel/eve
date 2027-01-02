import { readFileData } from "#attachments/data.js";
import { deserializeUrlFilePart, isSerializedUrlFilePart } from "#attachments/url-refs.js";
import {
  defaultDeliverResult,
  seedChannelState,
  type ChannelAdapter,
  type ChannelAdapterContext,
} from "#channel/adapter.js";
import { createChannelOperations } from "#channel/channel-operations.js";
import { applyChannelCors, buildChannelCorsHeaders } from "#channel/cors.js";
import { EveAttachmentError } from "#attachments/errors.js";
import { attachCommandDelivery } from "#channel/delivery.js";
import type { Runtime } from "#channel/types.js";
import {
  isHttpRouteDefinition,
  type HttpRouteDefinition,
  type RouteHandlerArgs,
} from "#channel/routes.js";
import { createAttachSessionFn } from "#channel/session.js";
import {
  isUploadsDisabled,
  uploadPolicyRejectionNote,
  type UploadPolicy,
} from "#channel/upload-policy.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import {
  OccurrenceIdKey,
  ScheduleIdKey,
  ScheduleInstanceKey,
  SessionCallbackKey,
} from "#context/keys.js";
import { deserializeValidatedCoreEntries, serializeCoreEntries } from "#context/serialize.js";
import { createLogger, logError } from "#context/logging.js";
import { sessionCommandErrorResponse } from "#eve-channel/support.js";
import { storedProjection } from "#harness/session-machine/view.js";
import {
  canAdmitDuringActiveTurn,
  type ChannelBindingRecord,
  type ChannelDeliveryMeta,
} from "#hosts/fenced/session-record.js";
import { activeTurnIdOf } from "#protocol/session-projection.js";
import { openInteractions } from "#protocol/session-projection/selectors.js";
import { resolvePreDeliverPrincipal } from "#kernel/principal.js";
import { verifyMediaType } from "#shared/attachments/media-metadata.js";
import { attachClientContext, readClientContext } from "#shared/client-context.js";
import { deepEqual } from "#shared/deep-equal.js";
import type { Delivery } from "#shared/delivery.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionHistoryMessage } from "#channel/send-input.js";
import type { MessageContent, MessagePart } from "#shared/message-content.js";
import { sha256HexAsync } from "#shared/sha256.js";
import { snapshotValue } from "#shared/value-delta.js";
import {
  assertChannelMetaBounds,
  buildChannelAdapterCtx,
  createEmbeddedChannelRuntime,
  toReadable,
} from "./channel-dispatch.js";
import { createIgnoredDelivery } from "./delivery.js";
import type { FetchHandler, FetchHandlerContext } from "./fetch-handler.js";
import { getRuntimeBackend, SessionNotActiveError, type ReadRecordOptions } from "./internal.js";
import type { EveRuntime } from "./types.js";

export type { RuntimeChannelInput as ChannelHandlerInput } from "./types.js";

/** Options accepted by {@link createChannelHandler}. */
export interface ChannelHandlerOptions {
  /** Mount prefix to strip before matching channel routes, such as `/api/slack`. */
  readonly basePath?: string;
  /** Require an exact path match against the channel's declared routes instead of falling back to a single matching method route. */
  readonly strictPath?: boolean;
  /** Optional fallback `waitUntil` scheduler used when no per-request `ctx.waitUntil` is provided. */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

const channelRouteLog = createLogger("runtime.channel-route");
const MAX_CONTINUATION_CACHE = 2048;
const MAX_CONTINUATION_GENERATIONS = 1000;

function trimSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, "") : p;
}

function normalizePath(pathname: string, basePath?: string): string | undefined {
  let effective = pathname;
  if (basePath) {
    const base = basePath.replace(/\/+$/, "");
    if (effective === base) effective = "/";
    else if (effective.startsWith(`${base}/`)) effective = effective.slice(base.length);
    else return undefined;
  }
  effective = trimSlash(effective);
  return effective.startsWith("/") ? effective : `/${effective}`;
}

function decodeParam(raw: string): string {
  const s1 = "\u0000SLASH\u0000";
  const s2 = "\u0000BSLASH\u0000";
  try {
    return decodeURIComponent(raw.replace(/%2f/gi, s1).replace(/%5c/gi, s2))
      .replaceAll(s1, "%2F")
      .replaceAll(s2, "%5C");
  } catch {
    return raw;
  }
}

function matchPathPattern(pattern: string, pathname: string): Record<string, string> | undefined {
  const normPattern = trimSlash(pattern);
  const normPath = trimSlash(pathname);
  if (normPattern === normPath) return {};
  const pSegs = normPattern.split("/").filter(Boolean);
  const aSegs = normPath.split("/").filter(Boolean);
  const params: Record<string, string> = {};
  for (let i = 0; i < pSegs.length; i += 1) {
    const seg = pSegs[i]!;
    if (seg === "*" || seg === "**" || seg.startsWith(":...")) {
      if (seg.startsWith(":...")) params[seg.slice(4)] = aSegs.slice(i).join("/");
      return params;
    }
    if (i >= aSegs.length) return undefined;
    if (seg.startsWith(":")) params[seg.slice(1)] = decodeParam(aSegs[i]!);
    else if (seg !== aSegs[i]) return undefined;
  }
  return pSegs.length === aSegs.length ? params : undefined;
}

function selectRoute(
  routes: readonly HttpRouteDefinition<any>[],
  method: string,
  pathname: string,
  strictPath: boolean,
):
  | {
      readonly kind: "match";
      readonly params: Record<string, string>;
      readonly route: HttpRouteDefinition<any>;
    }
  | { readonly allowed: readonly string[]; readonly kind: "method-not-allowed" }
  | { readonly kind: "not-found" } {
  const pathMatchedMethods: string[] = [];
  for (const route of routes) {
    const params = matchPathPattern(route.path, pathname);
    if (params === undefined) continue;
    const routeMethod = route.method.toUpperCase();
    if (routeMethod === method) return { kind: "match", params, route };
    pathMatchedMethods.push(routeMethod);
  }
  if (pathMatchedMethods.length > 0) {
    return { allowed: [...new Set(pathMatchedMethods)], kind: "method-not-allowed" };
  }
  if (!strictPath) {
    const byMethod = routes.filter((r) => r.method.toUpperCase() === method);
    if (byMethod.length === 1) return { kind: "match", params: {}, route: byMethod[0]! };
    if (new Set(routes.map((r) => r.path)).size === 1) {
      return {
        allowed: [...new Set(routes.map((r) => r.method.toUpperCase()))],
        kind: "method-not-allowed",
      };
    }
  }
  return { kind: "not-found" };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function diffStatePatch(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  base?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = { __proto__: null, ...base };
  if (after !== undefined) {
    for (const [k, v] of Object.entries(after)) {
      if (before === undefined || !deepEqual(before[k], v)) out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sanitizePartByUploadPolicy(part: MessagePart, policy: UploadPolicy): MessagePart {
  if (part.type !== "file") return part;
  if (isUploadsDisabled(policy)) return uploadPolicyRejectionNote(part, "disabled")!;
  const data = readFileData(part.data);
  const bytes = data.kind === "bytes" ? data.bytes : undefined;
  const mediaType = bytes
    ? verifyMediaType(bytes, part.mediaType ?? "application/octet-stream")
    : part.mediaType;
  return uploadPolicyRejectionNote(part, policy, mediaType, bytes?.byteLength) ?? part;
}

function sanitizeMessageByUploadPolicy(
  message: MessageContent | undefined,
  policy: UploadPolicy | undefined,
): MessageContent | undefined {
  if (message === undefined || typeof message === "string" || policy === undefined) return message;
  return message.map((part) => sanitizePartByUploadPolicy(part, policy));
}

function sanitizeHistoryByUploadPolicy(
  history: readonly SessionHistoryMessage[],
  policy: UploadPolicy | undefined,
): readonly SessionHistoryMessage[] {
  if (policy === undefined) return history;
  return history.map((entry) => {
    if (entry.role !== "user" || entry.parts === undefined) return entry;
    return { ...entry, parts: entry.parts.map((part) => sanitizePartByUploadPolicy(part, policy)) };
  });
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
          : typeof part.data === "string" && /^https?:\/\//i.test(part.data)
            ? part.data
            : undefined;
    let fetched: Awaited<ReturnType<NonNullable<ChannelAdapter["fetchFile"]>>>;
    try {
      fetched =
        href === undefined
          ? null
          : await contextStorage.run(container, () => fetchFile(href, adapterCtx));
    } catch (error) {
      const reason =
        error instanceof EveAttachmentError
          ? error.message
          : `Attachment retrieval failed in the "${adapter.kind}" channel.`;
      changed = true;
      resolved.push({
        text: `Attachment ${part.filename?.trim() || "file"} could not be retrieved: ${reason}`,
        type: "text",
      });
      continue;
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

export interface EmbeddedRuntimeOptions {
  readonly channelName?: string;
  readonly continuationGenerations?: Map<string, number>;
  readonly defaultAdapter?: ChannelAdapter;
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

export function createEmbeddedRuntime(
  runtime: EveRuntime,
  options: EmbeddedRuntimeOptions = {},
): Runtime {
  const backend = getRuntimeBackend(runtime);
  const channelName = options.channelName;
  const compiled = channelName !== undefined ? backend.channels?.find?.(channelName) : undefined;
  const defaultAdapter: ChannelAdapter = options.defaultAdapter ??
    compiled?.adapter ?? { kind: channelName ?? "http" };
  const continuationGenerations = options.continuationGenerations ?? new Map<string, number>();

  const validateLookupRecord = (
    sessionId: string,
    record: Awaited<ReturnType<typeof backend.readRecord>>,
  ) => {
    if (
      record &&
      (record.sessionId !== sessionId ||
        (channelName !== undefined &&
          record.channel !== undefined &&
          record.channel.channelKey !== channelName))
    ) {
      throw new Error("Channel binding mismatch.");
    }
    return record;
  };

  const lookup = async (sessionId: string, readOptions?: ReadRecordOptions) =>
    validateLookupRecord(sessionId, await backend.readRecord(sessionId, readOptions));

  const locate = async (token: string, key = channelName ?? "http") => {
    const aliased = backend.channels?.resolveAlias?.(token);
    if (aliased !== undefined) {
      const record = await lookup(aliased, { fresh: true });
      if (record !== undefined && !record.linesClosed && !record.channel?.retired) {
        return { sessionId: aliased, exists: true };
      }
    }
    const durableAlias = await backend.resolveContinuationAlias?.(token);
    if (durableAlias !== undefined) {
      const record = await lookup(durableAlias, { fresh: true });
      if (record !== undefined && !record.linesClosed && !record.channel?.retired) {
        backend.channels?.alias?.(token, durableAlias);
        return { sessionId: durableAlias, exists: true };
      }
    }
    const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "channel";
    const hashInput = channelName !== undefined ? `${channelName}\0${token}` : token;
    const prefix = channelName !== undefined ? `ch_${safeKey}` : "ch";
    const base = `${prefix}_${(await sha256HexAsync(hashInput)).slice(0, 20)}`;
    for (
      let gen = continuationGenerations.get(hashInput) ?? 0;
      gen < MAX_CONTINUATION_GENERATIONS;
      gen++
    ) {
      const sessionId = gen === 0 ? base : `${base}_${gen}`;
      const record = await lookup(sessionId, { fresh: true });
      if (record?.linesClosed || record?.channel?.retired) continue;
      continuationGenerations.delete(hashInput);
      continuationGenerations.set(hashInput, gen);
      if (continuationGenerations.size > MAX_CONTINUATION_CACHE) {
        const oldest = continuationGenerations.keys().next().value;
        if (oldest !== undefined) continuationGenerations.delete(oldest);
      }
      return { sessionId, exists: record !== undefined };
    }
    throw new Error("Channel session reset limit exceeded.");
  };

  const resolveActiveSessionId = async (token: string) => {
    const aliased = backend.channels?.resolveAlias?.(token);
    if (aliased !== undefined) {
      const record = await lookup(aliased, { fresh: true });
      if (record !== undefined && !record.linesClosed && !record.channel?.retired) {
        return aliased;
      }
    }
    const durableAlias = await backend.resolveContinuationAlias?.(token);
    if (durableAlias !== undefined) {
      const record = await lookup(durableAlias, { fresh: true });
      if (record !== undefined && !record.linesClosed && !record.channel?.retired) {
        backend.channels?.alias?.(token, durableAlias);
        return durableAlias;
      }
    }
    const { sessionId, exists } = await locate(token);
    return exists ? sessionId : undefined;
  };

  const waitUntil = (task: Promise<unknown>): void => {
    task.catch(() => undefined);
    options.waitUntil?.(task);
  };

  const runDeliver = async (
    sessionId: string,
    payload: Parameters<NonNullable<ChannelAdapter["deliver"]>>[0],
    adapter: ChannelAdapter,
    opts: {
      readonly auth?: Parameters<typeof backend.deliverStepInput>[1]["auth"];
      readonly callback?: import("#channel/types.js").SessionCallback;
      readonly channelKey?: string;
      readonly continuationToken?: string;
      readonly deliveryId?: string;
      readonly idempotencyKey?: string;
      readonly knownNew?: boolean;
      readonly principalPolicy?: Parameters<typeof backend.deliverStepInput>[1]["principalPolicy"];
      readonly reply?: true;
      readonly requireExisting?: boolean;
      readonly schedule?: {
        readonly definition: string;
        readonly instance?: string;
        readonly occurrenceId?: string;
      };
      readonly toolStubs?: Parameters<typeof backend.deliverStepInput>[1]["toolStubs"];
      readonly turnPolicy?: Parameters<typeof backend.deliverStepInput>[1]["turnPolicy"];
      readonly typedAnswers?: false;
    },
  ): Promise<{ readonly delivery: Delivery; readonly ignored: boolean }> => {
    const effectiveDeliveryId = opts.deliveryId ?? `d_${crypto.randomUUID()}`;
    const explicitKey =
      opts.channelKey ??
      channelName ??
      (adapter.kind.startsWith("channel:") ? adapter.kind.slice("channel:".length) : undefined);
    let existingRecordLoaded = false;
    let existingRecord: Awaited<ReturnType<typeof lookup>>;
    const loadExistingRecord = async () => {
      if (!existingRecordLoaded) {
        existingRecordLoaded = true;
        existingRecord =
          opts.knownNew === true ? undefined : await lookup(sessionId, { fresh: true });
      }
      return existingRecord;
    };
    const resolvedKey =
      explicitKey ??
      (opts.knownNew !== true && backend.channels !== undefined
        ? (await lookup(sessionId, { fresh: false }))?.channel?.channelKey
        : undefined);
    const registered =
      resolvedKey !== undefined ? backend.channels?.find?.(resolvedKey) : undefined;
    const effectiveAdapter = registered?.adapter ?? adapter;
    const baseAdapter = registered?.adapter ?? defaultAdapter;
    const adapterPatch =
      adapter === baseAdapter
        ? undefined
        : diffStatePatch(asRecord(baseAdapter.state), asRecord(adapter.state));
    const mergedPatch = diffStatePatch(undefined, asRecord(payload.state), adapterPatch);

    let stepInput;
    let deliverStatePatch = mergedPatch;
    let userStatePatch: JsonObject | undefined;
    let adapterCtxPair: ReturnType<typeof buildChannelAdapterCtx> | undefined;
    let fileCtxPair: ReturnType<typeof buildChannelAdapterCtx> | undefined;

    if (opts.reply === true) {
      stepInput = { message: payload.message };
    } else if (effectiveAdapter.deliver !== undefined || effectiveAdapter.fetchFile !== undefined) {
      const record = await loadExistingRecord();
      if (
        opts.requireExisting === true &&
        (record === undefined || record.linesClosed === true || record.channel?.retired === true)
      ) {
        throw new SessionNotActiveError(sessionId);
      }
      const existingBinding = record?.channel;
      const deliverState = seedChannelState(
        effectiveAdapter.state,
        existingBinding?.state === undefined
          ? mergedPatch
          : mergedPatch === undefined
            ? existingBinding.state
            : { ...existingBinding.state, ...mergedPatch },
      );
      const before = snapshotValue(deliverState);
      const projection = record?.state !== undefined ? storedProjection(record.state) : undefined;
      const activeTurn = projection !== undefined && activeTurnIdOf(projection) !== undefined;
      const hasMessagePayload =
        payload.message !== undefined &&
        (typeof payload.message !== "string" || payload.message.length > 0);
      const joinsActiveTurn =
        activeTurn &&
        record !== undefined &&
        canAdmitDuringActiveTurn(
          record.state,
          {
            auth: opts.auth,
            message: payload.message,
            principalPolicy: opts.principalPolicy,
            turnPolicy: opts.turnPolicy,
          },
          record.auth?.current,
          record.auth,
        );
      const previousAuth =
        record?.auth !== undefined
          ? record.auth.current
          : record?.channel?.auth !== undefined
            ? record.channel.auth
            : null;
      const hasOpenApproval =
        projection !== undefined &&
        openInteractions(projection.view).some((item) => item.request.kind === "approval");
      const preDeliver = joinsActiveTurn
        ? resolvePreDeliverPrincipal({
            deliveryAuth: opts.auth,
            deliverySteeredBy: undefined,
            hasDelivery: true,
            hasMessagePayload,
            hasOpenApproval,
            preserveAuthAttributes: effectiveAdapter.preserveAuthAttributes,
            previousAuth,
            previousSteeredBy: record?.auth?.steeredBy,
            principalPolicy: opts.principalPolicy,
            sessionStarted: true,
            startedBetweenTurns: false,
          })
        : undefined;
      const deliverAuth =
        preDeliver !== undefined
          ? (preDeliver.turnAuth ?? null)
          : opts.auth === undefined
            ? (existingBinding?.auth ?? null)
            : opts.auth;
      const senderAuth =
        opts.auth !== undefined
          ? opts.auth
          : preDeliver !== undefined
            ? null
            : (existingBinding?.auth ?? null);
      const deliverSteeredBy = preDeliver?.steeredBy;
      adapterCtxPair = buildChannelAdapterCtx({
        adapter: effectiveAdapter,
        auth: deliverAuth,
        continuationToken: opts.continuationToken ?? existingBinding?.continuationToken,
        initiator: record?.auth?.initiator ?? deliverAuth,
        sessionId,
        state: deliverState,
        ...(deliverSteeredBy !== undefined &&
          deliverSteeredBy.length > 0 && { steeredBy: deliverSteeredBy }),
        waitUntil,
      });
      const existingUserState = record?.userState;
      if (existingUserState !== undefined) {
        await deserializeValidatedCoreEntries(existingUserState, adapterCtxPair.container);
      }
      if (effectiveAdapter.fetchFile !== undefined && senderAuth !== deliverAuth) {
        fileCtxPair = buildChannelAdapterCtx({
          adapter: effectiveAdapter,
          auth: senderAuth,
          continuationToken: opts.continuationToken ?? existingBinding?.continuationToken,
          initiator: record?.auth?.initiator ?? senderAuth,
          sessionId,
          state: deliverState,
          waitUntil,
        });
        if (existingUserState !== undefined) {
          await deserializeValidatedCoreEntries(existingUserState, fileCtxPair.container);
        }
      } else {
        fileCtxPair = adapterCtxPair;
      }
      const beforeUserEntries = new Map<string, string>();
      for (const [key, value] of Object.entries(existingUserState ?? {})) {
        beforeUserEntries.set(key, JSON.stringify(value));
      }
      const deliverPayload =
        opts.auth !== undefined && payload.auth === undefined
          ? { ...payload, auth: opts.auth }
          : payload;
      stepInput = await contextStorage.run(adapterCtxPair.container, () =>
        effectiveAdapter.deliver !== undefined
          ? effectiveAdapter.deliver(deliverPayload, adapterCtxPair!.ctx)
          : defaultDeliverResult(deliverPayload),
      );
      deliverStatePatch = diffStatePatch(before, adapterCtxPair.ctx.state, mergedPatch);
      const afterUserEntries = serializeCoreEntries(adapterCtxPair.container);
      const changedUser: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(afterUserEntries)) {
        if (key.startsWith("eve.") || key.startsWith("eve:")) continue;
        if (beforeUserEntries.get(key) !== JSON.stringify(value)) {
          changedUser[key] = value;
        }
      }
      if (Object.keys(changedUser).length > 0) {
        userStatePatch = JSON.parse(JSON.stringify(changedUser)) as JsonObject;
      }
    } else {
      stepInput = defaultDeliverResult(payload);
    }

    if (stepInput === undefined) {
      if (
        registered !== undefined &&
        resolvedKey !== undefined &&
        (deliverStatePatch !== undefined || userStatePatch !== undefined)
      ) {
        const serializedPatch =
          deliverStatePatch !== undefined
            ? (JSON.parse(JSON.stringify(deliverStatePatch)) as JsonObject)
            : undefined;
        await backend.patchChannelState?.(sessionId, {
          channelKey: resolvedKey,
          ...(opts.continuationToken !== undefined && {
            continuationToken: opts.continuationToken,
          }),
          ...(serializedPatch !== undefined && { statePatch: serializedPatch }),
          ...(userStatePatch !== undefined && { userStatePatch }),
        });
      }
      return { delivery: createIgnoredDelivery(sessionId, effectiveDeliveryId), ignored: true };
    }

    const scheduleDefinition = opts.schedule?.definition;
    const scheduleInstance = opts.schedule?.instance;
    const occurrenceId = opts.schedule?.occurrenceId;
    if (
      scheduleDefinition !== undefined ||
      scheduleInstance !== undefined ||
      occurrenceId !== undefined
    ) {
      const schedulePatch: Record<string, string> = {};
      if (scheduleDefinition !== undefined) schedulePatch[ScheduleIdKey.name] = scheduleDefinition;
      if (scheduleInstance !== undefined)
        schedulePatch[ScheduleInstanceKey.name] = scheduleInstance;
      if (occurrenceId !== undefined) schedulePatch[OccurrenceIdKey.name] = occurrenceId;
      userStatePatch = { ...schedulePatch, ...userStatePatch };
    }

    if (opts.callback !== undefined) {
      const serializedCallback: JsonObject = {
        callId: opts.callback.callId,
        subagentName: opts.callback.subagentName,
        token: opts.callback.token,
        url: opts.callback.url,
      };
      userStatePatch = {
        [SessionCallbackKey.name]: serializedCallback,
        ...userStatePatch,
      };
    }

    const channelMeta: ChannelDeliveryMeta | undefined =
      registered !== undefined && resolvedKey !== undefined
        ? {
            channelKey: resolvedKey,
            ...(opts.continuationToken !== undefined && {
              continuationToken: opts.continuationToken,
            }),
            ...(deliverStatePatch !== undefined && {
              statePatch: JSON.parse(JSON.stringify(deliverStatePatch)) as JsonObject,
            }),
            ...(userStatePatch !== undefined && { userStatePatch }),
          }
        : undefined;
    if (channelMeta !== undefined) assertChannelMetaBounds(channelMeta, "delivery metadata");
    const standaloneUserStatePatch = channelMeta === undefined ? userStatePatch : undefined;
    if (standaloneUserStatePatch !== undefined) {
      assertChannelMetaBounds(
        { channelKey: "unregistered", userStatePatch: standaloneUserStatePatch },
        "delivery metadata",
      );
    }

    if (
      fileCtxPair !== undefined &&
      fileCtxPair !== adapterCtxPair &&
      userStatePatch !== undefined
    ) {
      await deserializeValidatedCoreEntries(userStatePatch, fileCtxPair.container);
    }

    const fetchedMessage =
      fileCtxPair !== undefined
        ? await resolveAdapterMessageFiles(
            stepInput.message,
            effectiveAdapter,
            fileCtxPair.ctx,
            fileCtxPair.container,
          )
        : stepInput.message;
    const sanitizedMessage = sanitizeMessageByUploadPolicy(
      fetchedMessage,
      effectiveAdapter.uploadPolicy,
    );
    const clientContext = readClientContext(stepInput) ?? readClientContext(payload);
    const payloadMetadata = asRecord(payload.metadata);
    const stepMetadata = asRecord(stepInput.metadata);
    const mergedMetadata =
      payloadMetadata !== undefined || stepMetadata !== undefined
        ? ({ ...payloadMetadata, ...stepMetadata } as JsonObject)
        : undefined;
    const delivery =
      stepInput.answers !== undefined && stepInput.answers.length > 0
        ? await backend.deliverStepInput(sessionId, {
            answers: stepInput.answers,
            auth: opts.auth,
            ...(channelMeta !== undefined && { channelMeta }),
            ...(clientContext !== undefined && { clientContext }),
            deliveryId: effectiveDeliveryId,
            ...(opts.idempotencyKey !== undefined && { idempotencyKey: opts.idempotencyKey }),
            outputSchema: stepInput.outputSchema,
            preserveAuthAttributes: effectiveAdapter.preserveAuthAttributes,
            ...(opts.requireExisting === true && { requireExisting: true }),
            ...(standaloneUserStatePatch !== undefined && {
              userStatePatch: standaloneUserStatePatch,
            }),
            waitUntil,
          })
        : await backend.deliverStepInput(sessionId, {
            auth: opts.auth,
            ...(channelMeta !== undefined && { channelMeta }),
            ...(clientContext !== undefined && { clientContext }),
            context: stepInput.context,
            deliveryId: effectiveDeliveryId,
            ...(opts.idempotencyKey !== undefined && { idempotencyKey: opts.idempotencyKey }),
            history: sanitizeHistoryByUploadPolicy(
              [...(payload.history ?? []), ...(stepInput.history ?? [])],
              effectiveAdapter.uploadPolicy,
            ),
            inputText: readInputText(stepInput) ?? readInputText(payload),
            ...(opts.knownNew === true && { knownNew: true }),
            message: sanitizedMessage,
            ...(mergedMetadata !== undefined && { metadata: mergedMetadata }),
            outputSchema: stepInput.outputSchema,
            preserveAuthAttributes: effectiveAdapter.preserveAuthAttributes,
            principalPolicy: opts.principalPolicy,
            ...(opts.reply === true && { reply: true as const }),
            ...(opts.requireExisting === true && { requireExisting: true }),
            ...(opts.toolStubs !== undefined && { toolStubs: opts.toolStubs }),
            ...((opts.typedAnswers === false || effectiveAdapter.kind === "subagent") && {
              typedAnswers: false as const,
            }),
            turnPolicy: opts.turnPolicy,
            uploadPolicy: effectiveAdapter.uploadPolicy,
            ...(standaloneUserStatePatch !== undefined && {
              userStatePatch: standaloneUserStatePatch,
            }),
            waitUntil,
          });
    return { delivery, ignored: false };
  };

  return createEmbeddedChannelRuntime(runtime, backend, {
    getStreamTailIndex: async (sessionId) => ((await lookup(sessionId))?.nextLineSeq ?? 0) - 1,
    hasRunnableOwner: async (sessionId) => {
      const record = await lookup(sessionId, { fresh: false });
      return record !== undefined && !record.linesClosed && !record.channel?.retired;
    },
    resolveActiveSessionId,
    send: async (sessionId, payload, adapter, opts) =>
      (
        await runDeliver(sessionId, payload, adapter ?? defaultAdapter, {
          ...opts,
          requireExisting: true,
        })
      ).delivery,
    waitUntil,
    async createSession(input) {
      const key = input.channelName ?? channelName ?? "http";
      const safeKey = key.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "channel";
      const located =
        input.continuationToken === undefined
          ? undefined
          : await locate(input.continuationToken, key);
      const knownNew = input.continuationToken === undefined || located?.exists === false;
      const sessionId =
        located === undefined ? `ch_${safeKey}_${crypto.randomUUID()}` : located.sessionId;
      const adapter = input.adapter ?? defaultAdapter;
      const hasMessage =
        input.input.message !== undefined &&
        (typeof input.input.message !== "string" || input.input.message.length > 0);
      if (!hasMessage && (input.input.context?.length ?? 0) === 0) {
        const sanitized = input.input.history?.length
          ? sanitizeHistoryByUploadPolicy(input.input.history, adapter.uploadPolicy)
          : [];
        const registered = backend.channels?.find?.(key);
        const initialChannel: ChannelBindingRecord | undefined =
          registered !== undefined
            ? {
                auth: input.auth ?? null,
                channelKey: key,
                ...(input.continuationToken !== undefined && {
                  continuationToken: input.continuationToken,
                }),
                dispatchedSeq: -1,
                state: JSON.parse(
                  JSON.stringify(seedChannelState(adapter.state, asRecord(input.input.state))),
                ) as JsonObject,
              }
            : undefined;
        if (initialChannel !== undefined) {
          assertChannelMetaBounds(initialChannel, "initial channel state");
        }
        const initialToolStubs =
          input.toolStubs !== undefined
            ? {
                ...input.toolStubs,
                rootSessionId: input.toolStubs.rootSessionId ?? sessionId,
              }
            : undefined;
        const initialAuth =
          input.auth !== undefined || input.initiatorAuth !== undefined
            ? {
                current: input.auth ?? null,
                initiator: input.initiatorAuth ?? input.auth ?? null,
              }
            : undefined;
        const claimed = await backend.seedHistory(
          sessionId,
          sanitized,
          initialChannel,
          initialToolStubs,
          initialAuth,
          knownNew ? { knownNew: true } : undefined,
        );
        if (claimed) await backend.prewarm(sessionId);
        return {
          claimedContinuation: claimed,
          events: toReadable(runtime.session(sessionId).stream({ follow: false })),
          sessionId,
        };
      }
      const conflictSend = input.continuationConflictCommand;
      const { delivery, ignored } = await runDeliver(
        sessionId,
        attachClientContext(
          attachInputText(
            {
              ...(input.auth !== undefined && { auth: input.auth }),
              context: input.input.context,
              history: input.input.history,
              message: input.input.message,
              metadata: input.input.metadata,
              outputSchema: input.input.outputSchema,
              state: input.input.state,
            },
            readInputText(input.input),
          ),
          readClientContext(input.input),
        ),
        adapter,
        {
          auth: input.auth,
          ...(input.callback !== undefined && { callback: input.callback }),
          channelKey: key,
          continuationToken: input.continuationToken,
          deliveryId: input.delivery?.deliveryId ?? input.idempotencyKey,
          ...(input.idempotencyKey !== undefined && { idempotencyKey: input.idempotencyKey }),
          ...(knownNew && { knownNew: true }),
          principalPolicy: conflictSend?.principalPolicy,
          ...(input.schedule !== undefined && { schedule: input.schedule }),
          ...(input.toolStubs !== undefined && {
            toolStubs: {
              ...input.toolStubs,
              rootSessionId: input.toolStubs.rootSessionId ?? sessionId,
            },
          }),
          turnPolicy: conflictSend?.turnPolicy,
        },
      );
      let events:
        | ReadableStream<import("#protocol/session-event.js").SessionStreamEvent>
        | undefined;
      return attachCommandDelivery(
        {
          claimedContinuation: !ignored,
          deliveryId: delivery.deliveryId,
          get events() {
            if (events === undefined) {
              const streamCancel = new AbortController();
              const deliveryFailure = delivery.result().then(
                () => undefined,
                (error: unknown) => ({ error }),
              );
              const streamWithFailure = async function* () {
                let failure: { readonly error: unknown } | undefined;
                void deliveryFailure.then((result) => {
                  if (result !== undefined) {
                    failure = result;
                    streamCancel.abort(result.error);
                  }
                });
                try {
                  yield* runtime.session(sessionId).stream({ signal: streamCancel.signal });
                  if (failure !== undefined) throw failure.error;
                } catch (error) {
                  if (failure !== undefined) throw failure.error;
                  throw error;
                }
              };
              events = toReadable(streamWithFailure(), () => streamCancel.abort());
            }
            return events;
          },
          sessionId,
        },
        delivery,
      );
    },
  });
}

/** Creates a Fetch handler for a channel registered by name in the second argument to `createAgent()`. */
export function createChannelHandler(
  runtime: EveRuntime,
  channelName: string,
  options: ChannelHandlerOptions = {},
): FetchHandler {
  const backend = getRuntimeBackend(runtime);
  if (backend.channels === undefined) {
    throw new Error(
      `Channel "${channelName}" is not registered. Use createAgent(config, { channels: { ${JSON.stringify(channelName)}: channel } }).`,
    );
  }
  const compiled = backend.channels.require(channelName);
  const httpRoutes = compiled.routes.filter(isHttpRouteDefinition);
  const continuationGenerations = new Map<string, number>();

  return async (request: Request, ctx?: FetchHandlerContext): Promise<Response> => {
    const url = new URL(request.url, "http://localhost");
    const method = request.method.toUpperCase();
    if (method === "OPTIONS" && compiled.cors !== undefined) {
      return new Response(null, {
        headers: buildChannelCorsHeaders(request, compiled.cors),
        status: compiled.cors.preflight?.statusCode ?? 204,
      });
    }

    const withCors = (res: Response) => applyChannelCors(request, res, compiled.cors);
    const pathname = normalizePath(url.pathname, options.basePath);
    if (pathname === undefined) {
      return withCors(Response.json({ error: "Not found.", ok: false }, { status: 404 }));
    }
    const selected = selectRoute(httpRoutes, method, pathname, options.strictPath === true);
    if (selected.kind === "not-found") {
      return withCors(Response.json({ error: "Not found.", ok: false }, { status: 404 }));
    }
    if (selected.kind === "method-not-allowed") {
      return withCors(
        Response.json(
          { error: "Method not allowed.", ok: false },
          { headers: { allow: selected.allowed.join(", ") }, status: 405 },
        ),
      );
    }

    const waitUntil = (task: Promise<unknown>): void => {
      task.catch(() => undefined);
      (ctx?.waitUntil ?? options.waitUntil)?.(task);
    };

    const channelRuntime = createEmbeddedRuntime(runtime, {
      channelName,
      continuationGenerations,
      defaultAdapter: compiled.adapter,
      waitUntil,
    });

    const deliverySource = {
      channelKind: `channel:${channelName}`,
      channelName,
      requestId: crypto.randomUUID(),
    };
    const args: RouteHandlerArgs<any> = {
      ...createChannelOperations({
        adapter: compiled.adapter,
        channelName,
        metadata: deliverySource,
        runtime: channelRuntime,
        turnPolicy: compiled.turnPolicy,
      }),
      attachSession: createAttachSessionFn(channelRuntime, {
        ...deliverySource,
        turnPolicy: compiled.turnPolicy,
      }),
      async describe() {
        const info = await backend.info();
        return { name: info.agentName ?? info.agentId, skills: [], tools: [] };
      },
      experimental: {
        subscriptions: {
          async emit() {
            throw new Error(
              "Channel subscriptions emit() is not configured on createChannelHandler().",
            );
          },
        },
      },
      async invokeTool() {
        throw new Error("invokeTool() is not supported directly from createChannelHandler().");
      },
      async listSkillFiles() {
        return [];
      },
      params: selected.params,
      async readSkill() {
        throw new Error("readSkill() is not supported directly from createChannelHandler().");
      },
      requestIp: null,
      to() {
        throw new Error("Cross-channel to() is not configured on createChannelHandler().");
      },
      waitUntil,
    };

    try {
      return withCors(await selected.route.handler(request, args));
    } catch (error) {
      const commandError = sessionCommandErrorResponse(error);
      if (commandError !== undefined) return withCors(commandError);
      const errorId = logError(channelRouteLog, "channel handler threw", error, {
        channel: channelName,
        pathname: url.pathname,
      });
      return withCors(
        Response.json({ error: "Channel handler failed.", errorId, ok: false }, { status: 500 }),
      );
    }
  };
}
