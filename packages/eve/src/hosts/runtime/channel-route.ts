import { readFileData } from "#attachments/data.js";
import { deserializeUrlFilePart, isSerializedUrlFilePart } from "#attachments/url-refs.js";
import {
  defaultDeliverResult,
  seedChannelState,
  type ChannelAdapter,
  type ChannelAdapterContext,
} from "#channel/adapter.js";
import { createChannelOperations } from "#channel/channel-operations.js";
import type { NormalizedChannelCorsOptions } from "#channel/cors.js";
import { attachCommandDelivery } from "#channel/delivery.js";
import {
  isHttpRouteDefinition,
  type HttpRouteDefinition,
  type RouteHandlerArgs,
} from "#channel/routes.js";
import type { SessionHistoryMessage } from "#channel/send-input.js";
import { createAttachSessionFn } from "#channel/session.js";
import type {
  DeliverPayload,
  PrincipalPolicy,
  Runtime,
  SessionAuthContext,
  SessionCommand,
  SessionCommandResult,
  TurnMode,
} from "#channel/types.js";
import {
  isMediaTypeAllowed,
  isUploadsDisabled,
  type UploadPolicy,
} from "#channel/upload-policy.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { createLogger, logError } from "#context/logging.js";
import { sessionCommandErrorResponse } from "#eve-channel/support.js";
import type { ChannelBindingRecord, ChannelDeliveryMeta } from "#hosts/fenced/session-record.js";
import type { SessionStreamEvent } from "#protocol/session-event.js";
import { verifyMediaType } from "#shared/attachments/media-metadata.js";
import { deepEqual } from "#shared/deep-equal.js";
import type { Delivery } from "#shared/delivery.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent, MessagePart } from "#shared/message-content.js";
import { sha256HexAsync } from "#shared/sha256.js";
import { assertChannelMetaBounds, buildChannelAdapterCtx } from "./channel-dispatch.js";
import type { FetchHandler, FetchHandlerContext } from "./fetch-handler.js";
import { getRuntimeBackend } from "./internal.js";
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

function toReadable<T>(iterable: AsyncIterable<T>): ReadableStream<T> {
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream<T>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

function normalizePath(pathname: string, basePath?: string): string | undefined {
  let effective = pathname;
  if (basePath !== undefined && basePath.length > 0) {
    const normalizedBase = basePath.replace(/\/+$/, "");
    if (effective === normalizedBase) effective = "/";
    else if (effective.startsWith(`${normalizedBase}/`))
      effective = effective.slice(normalizedBase.length);
    else return undefined;
  }
  if (effective.length > 1) effective = effective.replace(/\/+$/, "");
  return effective.startsWith("/") ? effective : `/${effective}`;
}

function decodeParamPreservingSlashes(raw: string): string {
  const sentinelSlash = "\u0000SLASH\u0000";
  const sentinelBackslash = "\u0000BSLASH\u0000";
  const masked = raw.replace(/%2f/gi, sentinelSlash).replace(/%5c/gi, sentinelBackslash);
  try {
    return decodeURIComponent(masked)
      .replaceAll(sentinelSlash, "%2F")
      .replaceAll(sentinelBackslash, "%5C");
  } catch {
    return raw;
  }
}

function matchPathPattern(pattern: string, pathname: string): Record<string, string> | undefined {
  const normPattern = pattern.length > 1 ? pattern.replace(/\/+$/, "") : pattern;
  const normPath = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  if (normPattern === normPath) return {};

  const patternSegs = normPattern.split("/").filter(Boolean);
  const pathSegs = normPath.split("/").filter(Boolean);
  const params: Record<string, string> = {};

  for (let i = 0; i < patternSegs.length; i += 1) {
    const seg = patternSegs[i]!;
    if (seg === "*" || seg === "**" || seg.startsWith(":...")) {
      const rest = pathSegs.slice(i).join("/");
      if (seg.startsWith(":...")) params[seg.slice(4)] = rest;
      return params;
    }
    if (i >= pathSegs.length) return undefined;
    const actual = pathSegs[i]!;
    if (seg.startsWith(":")) {
      params[seg.slice(1)] = decodeParamPreservingSlashes(actual);
      continue;
    }
    if (seg !== actual) return undefined;
  }

  return patternSegs.length === pathSegs.length ? params : undefined;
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
    if (routeMethod === method) {
      return { kind: "match", params, route };
    }
    pathMatchedMethods.push(routeMethod);
  }

  if (pathMatchedMethods.length > 0) {
    return { allowed: [...new Set(pathMatchedMethods)], kind: "method-not-allowed" };
  }

  if (!strictPath) {
    const methodRoutes = routes.filter((route) => route.method.toUpperCase() === method);
    if (methodRoutes.length === 1) {
      return { kind: "match", params: {}, route: methodRoutes[0]! };
    }
    const uniquePaths = new Set(routes.map((route) => route.path));
    if (uniquePaths.size === 1) {
      const allowed = [...new Set(routes.map((route) => route.method.toUpperCase()))];
      return { allowed, kind: "method-not-allowed" };
    }
  }

  return { kind: "not-found" };
}

function buildCorsHeaders(request: Request, cors: NormalizedChannelCorsOptions): Headers {
  const headers = new Headers();
  const requestOrigin = request.headers.get("origin");
  let allowCredentials = false;
  if (cors.origin === undefined || cors.origin === "*") {
    headers.set("access-control-allow-origin", "*");
  } else if (cors.origin === "null") {
    headers.append("vary", "Origin");
    if (requestOrigin === "null") headers.set("access-control-allow-origin", "null");
  } else {
    headers.append("vary", "Origin");
    if (requestOrigin !== null && cors.origin.includes(requestOrigin)) {
      headers.set("access-control-allow-origin", requestOrigin);
      allowCredentials = cors.credentials === true;
    }
  }
  if (allowCredentials) {
    headers.set("access-control-allow-credentials", "true");
  }
  if (cors.exposeHeaders !== undefined) {
    headers.set(
      "access-control-expose-headers",
      cors.exposeHeaders === "*" ? "*" : cors.exposeHeaders.join(", "),
    );
  }
  if (request.method.toUpperCase() === "OPTIONS") {
    if (cors.methods !== undefined) {
      headers.set(
        "access-control-allow-methods",
        cors.methods === "*" ? "*" : cors.methods.join(", "),
      );
    } else {
      headers.set("access-control-allow-methods", "*");
    }
    if (cors.allowHeaders !== undefined) {
      headers.set(
        "access-control-allow-headers",
        cors.allowHeaders === "*"
          ? (request.headers.get("access-control-request-headers") ?? "*")
          : cors.allowHeaders.join(", "),
      );
    } else {
      const requested = request.headers.get("access-control-request-headers");
      if (requested !== null) headers.set("access-control-allow-headers", requested);
    }
    if (typeof cors.maxAge === "string") {
      headers.set("access-control-max-age", cors.maxAge);
    }
  }
  return headers;
}

function withCorsHeaders(
  request: Request,
  response: Response,
  cors: NormalizedChannelCorsOptions | undefined,
): Response {
  if (cors === undefined) return response;
  const corsHeaders = buildCorsHeaders(request, cors);
  const merged = new Headers(response.headers);
  corsHeaders.forEach((value, key) => {
    if (key.toLowerCase() === "vary") merged.append(key, value);
    else merged.set(key, value);
  });
  return new Response(response.body, {
    headers: merged,
    status: response.status,
    statusText: response.statusText,
  });
}

const channelRouteLog = createLogger("runtime.channel-route");
const MAX_CONTINUATION_CACHE = 2048;
const MAX_CONTINUATION_GENERATIONS = 1000;

function createIgnoredDelivery(sessionId: string, deliveryId: string): Delivery {
  return {
    deliveryId,
    async result() {
      return {
        data: undefined,
        deliveryId,
        interactions: [],
        outcome: "ignored",
        reply: undefined,
        sessionEnded: false,
        sessionId,
        status: "completed",
      };
    },
    sessionId,
    stream() {
      return {
        async *[Symbol.asyncIterator]() {},
      };
    },
  };
}

function sanitizeChannelName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32) || "channel";
}

function cloneStateRecord(state: Record<string, unknown>): Record<string, unknown> {
  try {
    return structuredClone(state);
  } catch {
    return { ...state };
  }
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function sanitizePartByUploadPolicy(part: MessagePart, policy: UploadPolicy): MessagePart {
  if (part.type !== "file") return part;
  const label = part.filename?.trim() || "file";
  if (isUploadsDisabled(policy) || policy === "disabled") {
    return {
      text: `Attachment ${label} was not accepted: file uploads are disabled on this channel.`,
      type: "text" as const,
    };
  }
  const data = readFileData(part.data);
  if (data.kind === "bytes") {
    if (data.bytes.byteLength > policy.maxBytes) {
      return {
        text: `Attachment ${label} was not accepted: it is ${data.bytes.byteLength} bytes, over this channel's ${policy.maxBytes}-byte upload limit.`,
        type: "text" as const,
      };
    }
    const verified = verifyMediaType(data.bytes, part.mediaType ?? "application/octet-stream");
    if (!isMediaTypeAllowed(verified, policy)) {
      return {
        text: `Attachment ${label} was not accepted: this channel doesn't accept ${verified} files.`,
        type: "text" as const,
      };
    }
  } else if (part.mediaType !== undefined && !isMediaTypeAllowed(part.mediaType, policy)) {
    return {
      text: `Attachment ${label} was not accepted: this channel doesn't accept ${part.mediaType} files.`,
      type: "text" as const,
    };
  }
  return part;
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
    if (href === undefined) {
      resolved.push(part);
      continue;
    }
    const fetched = await contextStorage.run(container, () => fetchFile(href, adapterCtx));
    if (fetched === null) {
      resolved.push(part);
      continue;
    }
    changed = true;
    const rawBytes = Buffer.isBuffer(fetched) ? fetched : fetched.bytes;
    const bytes = new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
    const mediaType =
      !Buffer.isBuffer(fetched) && fetched.mediaType !== undefined
        ? fetched.mediaType
        : part.mediaType;
    const filename =
      !Buffer.isBuffer(fetched) && fetched.filename !== undefined
        ? fetched.filename
        : part.filename;
    resolved.push({
      ...part,
      data: bytes,
      ...(filename !== undefined && { filename }),
      ...(mediaType !== undefined && { mediaType }),
    });
  }
  return changed ? resolved : message;
}

/** Creates a Fetch handler for the channel registered under `channelName` in `createRuntime({ channels })`. */
export function createChannelHandler(
  runtime: EveRuntime,
  channelName: string,
  options: ChannelHandlerOptions = {},
): FetchHandler {
  const backend = getRuntimeBackend(runtime);
  if (backend.channels === undefined) {
    throw new Error(
      `Channel "${channelName}" is not registered on this EveRuntime. Register it via createRuntime({ channels: { ${JSON.stringify(channelName)}: channel } }).`,
    );
  }
  const compiled = backend.channels.require(channelName);
  const httpRoutes = compiled.routes.filter(isHttpRouteDefinition);
  const safeChannelName = sanitizeChannelName(channelName);

  const continuationGenerations = new Map<string, number>();

  const baseSessionIdFor = async (continuationToken: string): Promise<string> => {
    const hash = (await sha256HexAsync(`${channelName}\0${continuationToken}`)).slice(0, 20);
    return `ch_${safeChannelName}_${hash}`;
  };

  const sessionIdForGen = (baseId: string, gen: number): string =>
    gen === 0 ? baseId : `${baseId}_${gen}`;

  const lookup = async (sessionId: string) => {
    const record = await backend.readRecord(sessionId);
    if (
      record &&
      (record.sessionId !== sessionId ||
        (record.channel && record.channel.channelKey !== channelName))
    ) {
      throw new Error("Channel session binding does not match the requested session.");
    }
    return record;
  };

  const locate = async (token: string) => {
    const base = await baseSessionIdFor(token);
    for (
      let gen = continuationGenerations.get(token) ?? 0;
      gen < MAX_CONTINUATION_GENERATIONS;
      gen++
    ) {
      const sessionId = sessionIdForGen(base, gen);
      const record = await lookup(sessionId);
      if (record?.linesClosed || record?.channel?.retired) continue;
      setBounded(continuationGenerations, token, gen, MAX_CONTINUATION_CACHE);
      return { sessionId, exists: record !== undefined };
    }
    throw new Error("Channel session reset limit exceeded.");
  };

  const resolveActiveSessionId = async (token: string) => {
    const { sessionId, exists } = await locate(token);
    return exists ? sessionId : undefined;
  };

  const createRequestRuntime = (waitUntil: (promise: Promise<unknown>) => void): Runtime => {
    const runDeliver = async (
      sessionId: string,
      payload: DeliverPayload,
      adapter: ChannelAdapter,
      optionsInput: {
        readonly auth?: SessionAuthContext | null;
        readonly continuationToken?: string;
        readonly deliveryId?: string;
        readonly principalPolicy?: PrincipalPolicy;
        readonly turnPolicy?: TurnMode;
      },
    ): Promise<{ readonly delivery: Delivery; readonly ignored: boolean }> => {
      const effectiveDeliveryId = optionsInput.deliveryId ?? `d_${crypto.randomUUID()}`;
      const patch =
        typeof payload.state === "object" && payload.state !== null
          ? (payload.state as Record<string, unknown>)
          : undefined;
      const defaultState =
        typeof compiled.adapter.state === "object" && compiled.adapter.state !== null
          ? (compiled.adapter.state as Record<string, unknown>)
          : undefined;
      const adapterState =
        adapter !== compiled.adapter && typeof adapter.state === "object" && adapter.state !== null
          ? (adapter.state as Record<string, unknown>)
          : undefined;
      let adapterPatch: Record<string, unknown> | undefined;
      if (adapterState !== undefined) {
        for (const [k, v] of Object.entries(adapterState)) {
          if (defaultState === undefined || !deepEqual(defaultState[k], v)) {
            (adapterPatch ??= {})[k] = v;
          }
        }
      }
      const mergedPatch =
        adapterPatch === undefined
          ? patch
          : patch === undefined
            ? adapterPatch
            : { ...adapterPatch, ...patch };

      const needsAdapterCtx = adapter.deliver !== undefined || adapter.fetchFile !== undefined;
      let stepInput;
      let deliverStatePatch: Record<string, unknown> | undefined = mergedPatch;
      let adapterCtxPair:
        | { readonly container: ContextContainer; readonly ctx: ChannelAdapterContext }
        | undefined;

      if (needsAdapterCtx) {
        const existingBinding = (await lookup(sessionId))?.channel;
        const baseState = existingBinding?.state;
        const deliverState =
          baseState === undefined
            ? seedChannelState(adapter.state, mergedPatch)
            : mergedPatch === undefined
              ? seedChannelState(adapter.state, baseState)
              : seedChannelState(adapter.state, {
                  ...cloneStateRecord(baseState),
                  ...cloneStateRecord(mergedPatch),
                });
        const deliverStateBefore = cloneStateRecord(deliverState);
        adapterCtxPair = buildChannelAdapterCtx({
          adapter,
          auth:
            optionsInput.auth === undefined ? (existingBinding?.auth ?? null) : optionsInput.auth,
          continuationToken: optionsInput.continuationToken ?? existingBinding?.continuationToken,
          sessionId,
          state: deliverState,
          waitUntil,
        });
        stepInput = await contextStorage.run(adapterCtxPair.container, async () =>
          adapter.deliver !== undefined
            ? await adapter.deliver(payload, adapterCtxPair!.ctx)
            : defaultDeliverResult(payload),
        );
        if (stepInput !== undefined) {
          const nextPatch: Record<string, unknown> = { ...mergedPatch };
          for (const [k, v] of Object.entries(adapterCtxPair.ctx.state)) {
            if (!deepEqual(deliverStateBefore[k], v)) {
              nextPatch[k] = v;
            }
          }
          deliverStatePatch = Object.keys(nextPatch).length > 0 ? nextPatch : undefined;
        }
      } else {
        stepInput = defaultDeliverResult(payload);
      }

      if (stepInput === undefined) {
        return {
          delivery: createIgnoredDelivery(sessionId, effectiveDeliveryId),
          ignored: true,
        };
      }

      const channelMeta: ChannelDeliveryMeta = {
        channelKey: channelName,
        ...(optionsInput.continuationToken !== undefined && {
          continuationToken: optionsInput.continuationToken,
        }),
        ...(deliverStatePatch !== undefined &&
          Object.keys(deliverStatePatch).length > 0 && {
            statePatch: JSON.parse(JSON.stringify(deliverStatePatch)) as JsonObject,
          }),
      };
      assertChannelMetaBounds(channelMeta, "delivery metadata");

      const inputText = readInputText(stepInput) ?? readInputText(payload);
      const fetchedMessage =
        adapterCtxPair !== undefined
          ? await resolveAdapterMessageFiles(
              stepInput.message,
              adapter,
              adapterCtxPair.ctx,
              adapterCtxPair.container,
            )
          : stepInput.message;
      const sanitizedMessage = sanitizeMessageByUploadPolicy(fetchedMessage, adapter.uploadPolicy);
      const handle = runtime.session(sessionId);
      let delivery: Delivery;
      if (stepInput.answers !== undefined && stepInput.answers.length > 0) {
        delivery = await handle.respond(stepInput.answers, {
          ...(optionsInput.auth !== undefined && { auth: optionsInput.auth }),
          deliveryId: effectiveDeliveryId,
          outputSchema: stepInput.outputSchema,
          waitUntil,
        });
      } else {
        delivery = await backend.deliverStepInput(sessionId, {
          auth: optionsInput.auth,
          channelMeta,
          context: stepInput.context,
          deliveryId: effectiveDeliveryId,
          history: sanitizeHistoryByUploadPolicy(
            [...(payload.history ?? []), ...(stepInput.history ?? [])],
            adapter.uploadPolicy,
          ),
          inputText,
          message: sanitizedMessage,
          outputSchema: stepInput.outputSchema,
          principalPolicy: optionsInput.principalPolicy,
          turnPolicy: optionsInput.turnPolicy,
          uploadPolicy: adapter.uploadPolicy,
          waitUntil,
        });
      }
      return { delivery, ignored: false };
    };

    const dispatch = async <TCommand extends SessionCommand>(
      sessionId: string,
      command: TCommand,
      adapterOverride?: ChannelAdapter,
      continuationToken?: string,
    ): Promise<SessionCommandResult<TCommand>> => {
      const handle = runtime.session(sessionId);
      const adapter = adapterOverride ?? compiled.adapter;

      if (command.kind === "prewarm") {
        await backend.prewarm(sessionId);
        return { status: "ready" } as SessionCommandResult<TCommand>;
      }
      if (command.kind === "reset") {
        const delivery = await handle.end({ waitUntil });
        await delivery.result().catch(() => undefined);
        return attachCommandDelivery(
          { previousSessionId: sessionId, status: "reset" } as SessionCommandResult<TCommand>,
          delivery,
        );
      }
      if (command.kind === "cancel") {
        const delivery = await handle.cancel({
          turnId: command.turnId,
          waitUntil,
        });
        return attachCommandDelivery(
          { sessionId, status: "accepted" } as SessionCommandResult<TCommand>,
          delivery,
        );
      }
      if (command.kind === "clear") {
        const delivery = await handle.clear({ waitUntil });
        return attachCommandDelivery(
          { sessionId, status: "accepted" } as SessionCommandResult<TCommand>,
          delivery,
        );
      }
      if (command.kind === "compact") {
        const delivery = await handle.compact({ waitUntil });
        return attachCommandDelivery(
          { sessionId, status: "accepted" } as SessionCommandResult<TCommand>,
          delivery,
        );
      }
      if (command.kind === "send") {
        if ("reply" in command && command.reply === true) {
          throw new Error(
            'Embedded channel runtime does not support reply-only sends ("session.reply()").',
          );
        }
        const deliveryId = command.idempotencyKey ?? command.delivery?.deliveryId;
        const { delivery } = await runDeliver(sessionId, command.payload, adapter, {
          auth: command.auth,
          continuationToken,
          deliveryId,
          principalPolicy: command.principalPolicy,
          turnPolicy: command.turnPolicy,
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
        `Embedded channel runtime does not support session command "${command.kind}".`,
      );
    };

    return {
      async createSession(input) {
        const sessionId =
          input.continuationToken === undefined
            ? `ch_${safeChannelName}_${crypto.randomUUID()}`
            : (await locate(input.continuationToken)).sessionId;
        const adapter = input.adapter ?? compiled.adapter;
        const hasMessage =
          input.input.message !== undefined &&
          (typeof input.input.message !== "string" || input.input.message.length > 0);
        const hasContext = (input.input.context?.length ?? 0) > 0;
        const hasHistory = (input.input.history?.length ?? 0) > 0;
        if (!hasMessage && !hasContext) {
          const sanitized = hasHistory
            ? sanitizeHistoryByUploadPolicy(input.input.history!, adapter.uploadPolicy)
            : [];
          const seedPatch =
            typeof input.input.state === "object" && input.input.state !== null
              ? (input.input.state as Record<string, unknown>)
              : undefined;
          const initialChannel: ChannelBindingRecord = {
            auth: input.auth ?? null,
            channelKey: channelName,
            ...(input.continuationToken !== undefined && {
              continuationToken: input.continuationToken,
            }),
            dispatchedSeq: -1,
            state: JSON.parse(
              JSON.stringify(seedChannelState(adapter.state, seedPatch)),
            ) as JsonObject,
          };
          assertChannelMetaBounds(initialChannel, "initial channel state");
          const claimed = await backend.seedHistory(sessionId, sanitized, initialChannel);
          if (claimed) {
            await backend.prewarm(sessionId);
          }
          return {
            claimedContinuation: claimed,
            events: toReadable(runtime.session(sessionId).stream({ follow: false })),
            sessionId,
          };
        }
        const deliveryId = input.idempotencyKey ?? input.delivery?.deliveryId;
        const conflictSend = input.continuationConflictCommand;
        const { delivery, ignored } = await runDeliver(
          sessionId,
          attachInputText(
            {
              context: input.input.context,
              history: input.input.history,
              message: input.input.message,
              outputSchema: input.input.outputSchema,
              state: input.input.state,
            },
            readInputText(input.input),
          ),
          adapter,
          {
            auth: input.auth,
            continuationToken: input.continuationToken,
            deliveryId,
            principalPolicy: conflictSend?.principalPolicy,
            turnPolicy: conflictSend?.turnPolicy,
          },
        );
        return attachCommandDelivery(
          {
            claimedContinuation: !ignored,
            deliveryId: delivery.deliveryId,
            events: toReadable(delivery.stream()),
            sessionId,
          },
          delivery,
        );
      },
      async dispatchContinuation({ command, continuationToken, successor }) {
        const existingId = await resolveActiveSessionId(continuationToken);
        if (existingId === undefined) {
          return (
            command.kind === "reset"
              ? { status: "no_active_session" }
              : { status: "session_not_active" }
          ) as SessionCommandResult<typeof command>;
        }
        return await dispatch(existingId, command, successor?.adapter, continuationToken);
      },
      async dispatchSession({ command, sessionId }) {
        return await dispatch(sessionId, command);
      },
      async getEventStream(sessionId, streamOptions): Promise<ReadableStream<SessionStreamEvent>> {
        return toReadable(runtime.session(sessionId).stream(streamOptions));
      },
      async getLineStream(sessionId, streamOptions): Promise<ReadableStream<unknown>> {
        return toReadable(
          (async function* () {
            for await (const { line } of backend.streamLines(sessionId, streamOptions)) {
              yield line;
            }
          })(),
        );
      },
      async getStreamTailIndex(sessionId) {
        return ((await lookup(sessionId))?.nextLineSeq ?? 0) - 1;
      },
      async hasRunnableOwner(sessionId) {
        const record = await lookup(sessionId);
        return record !== undefined && !record.linesClosed && !record.channel?.retired;
      },
      async prewarmSession(sessionId) {
        await backend.prewarm(sessionId);
        return { status: "ready" };
      },
      async resolveContinuation(continuationToken) {
        const sessionId = await resolveActiveSessionId(continuationToken);
        return sessionId === undefined ? undefined : { sessionId };
      },
    };
  };

  return async (request: Request, ctx?: FetchHandlerContext): Promise<Response> => {
    const url = new URL(request.url, "http://localhost");
    const method = request.method.toUpperCase();

    if (method === "OPTIONS" && compiled.cors !== undefined) {
      const headers = buildCorsHeaders(request, compiled.cors);
      return new Response(null, {
        headers,
        status: compiled.cors.preflight?.statusCode ?? 204,
      });
    }

    const pathname = normalizePath(url.pathname, options.basePath);
    if (pathname === undefined) {
      return withCorsHeaders(
        request,
        Response.json({ error: "Not found.", ok: false }, { status: 404 }),
        compiled.cors,
      );
    }

    const selected = selectRoute(httpRoutes, method, pathname, options.strictPath === true);
    if (selected.kind === "not-found") {
      return withCorsHeaders(
        request,
        Response.json({ error: "Not found.", ok: false }, { status: 404 }),
        compiled.cors,
      );
    }
    if (selected.kind === "method-not-allowed") {
      return withCorsHeaders(
        request,
        Response.json(
          { error: "Method not allowed.", ok: false },
          { headers: { allow: selected.allowed.join(", ") }, status: 405 },
        ),
        compiled.cors,
      );
    }

    const waitUntil = (task: Promise<unknown>): void => {
      task.catch(() => undefined);
      (ctx?.waitUntil ?? options.waitUntil)?.(task);
    };

    const channelRuntime = createRequestRuntime(waitUntil);
    const deliverySource = {
      channelKind: `channel:${channelName}`,
      channelName,
      requestId: crypto.randomUUID(),
    };
    const channelOps = createChannelOperations({
      adapter: compiled.adapter,
      channelName,
      metadata: deliverySource,
      runtime: channelRuntime,
      turnPolicy: compiled.turnPolicy,
    });
    const attachSession = createAttachSessionFn(channelRuntime, {
      ...deliverySource,
      turnPolicy: compiled.turnPolicy,
    });

    const args: RouteHandlerArgs<any> = {
      ...channelOps,
      attachSession,
      async describe() {
        const info = await backend.info();
        return {
          name: info.agentName ?? info.agentId,
          skills: [],
          tools: [],
        };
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
      const response = await selected.route.handler(request, args);
      return withCorsHeaders(request, response, compiled.cors);
    } catch (error) {
      const commandError = sessionCommandErrorResponse(error);
      if (commandError !== undefined) {
        return withCorsHeaders(request, commandError, compiled.cors);
      }
      const errorId = logError(channelRouteLog, "channel handler threw", error, {
        channel: channelName,
        pathname: url.pathname,
      });
      return withCorsHeaders(
        request,
        Response.json({ error: "Channel handler failed.", errorId, ok: false }, { status: 500 }),
        compiled.cors,
      );
    }
  };
}
