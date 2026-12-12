import {
  callAdapterEventHandler,
  defaultDeliverResult,
  seedChannelState,
  type ChannelAdapter,
  type ChannelAdapterContext,
} from "#channel/adapter.js";
import { buildAdapterContext } from "#channel/adapter-context.js";
import { deserializeUrlFilePart, isSerializedUrlFilePart } from "#attachments/url-refs.js";
import { createBackgroundWork } from "#channel/background-work.js";
import { createChannelOperations } from "#channel/channel-operations.js";
import { isCompiledChannel, type CompiledChannel } from "#channel/compiled-channel.js";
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
import { readFileData } from "#attachments/data.js";
import { verifyMediaType } from "#shared/attachments/media-metadata.js";
import { ContextContainer, contextStorage } from "#context/container.js";
import { AuthKey, ContinuationTokenKey, SessionIdKey, SessionKey } from "#context/keys.js";
import { createLogger, logError } from "#context/logging.js";
import {
  defineChannel,
  type Channel,
  type ChannelDefinition,
} from "#definitions/authoring/channel.js";
import { sessionCommandErrorResponse } from "#eve-channel/support.js";
import { createMemoryStorage } from "#hosts/fenced/storage.js";
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import { activeTurn } from "#protocol/session-projection/selectors.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import { deepEqual } from "#shared/deep-equal.js";
import type { Delivery } from "#shared/delivery.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import type { MessageContent, MessagePart } from "#shared/message-content.js";
import { sha256HexAsync } from "#shared/sha256.js";
import {
  cloneStateRecord,
  createChannelRouteStore,
  setBounded,
  type PrefixReconcileAction,
} from "./channel-route-store.js";
import type { FetchHandler, FetchHandlerContext } from "./fetch-handler.js";
import { getRuntimeBackend, type RuntimeBackend } from "./internal.js";
import type { EveRuntime } from "./types.js";

export type ChannelHandlerInput = Channel<any, any, any> | ChannelDefinition<any, any, any, any>;

export interface ChannelHandlerOptions {
  readonly name?: string;
  readonly basePath?: string;
  readonly strictPath?: boolean;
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
const MAX_CHANNEL_SESSIONS = 2048;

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

function isProgressEvent(event: SessionEvent): boolean {
  return event.type === "content.delta" || event.type === "call.progress";
}

function explicitTurnIdOf(event: SessionEvent): string | undefined {
  if ("scope" in event && event.scope?.turnId !== undefined) return event.scope.turnId;
  if (
    event.type === "turn.started" ||
    event.type === "turn.settled" ||
    event.type === "turn.paused" ||
    event.type === "delivery.consumed" ||
    event.type === "delivery.settled"
  ) {
    return event.data.turnId;
  }
  return undefined;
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

const mountedChannelNamespaces = new WeakMap<EveRuntime, Map<string, ChannelHandlerInput>>();

export function createChannelHandler(
  runtime: EveRuntime,
  channel: ChannelHandlerInput,
  options: ChannelHandlerOptions = {},
): FetchHandler {
  const compiled: CompiledChannel<any, any, any> = isCompiledChannel(channel)
    ? channel
    : (defineChannel(channel as ChannelDefinition<any, any, any, any>) as CompiledChannel<
        any,
        any,
        any
      >);

  const httpRoutes = compiled.routes.filter(isHttpRouteDefinition);
  const rawKind = compiled.adapter.kind.replace(/^channel:/, "") || "channel";
  const normalizedBasePath = options.basePath?.replace(/^\/+|\/+$/g, "");
  const channelName =
    options.name ??
    (normalizedBasePath !== undefined && normalizedBasePath.length > 0
      ? `${rawKind}_${normalizedBasePath}`
      : rawKind);
  const safeChannelName = sanitizeChannelName(channelName);
  let mounted = mountedChannelNamespaces.get(runtime);
  if (mounted === undefined) {
    mounted = new Map();
    mountedChannelNamespaces.set(runtime, mounted);
  }
  const existingChannel = mounted.get(safeChannelName);
  if (existingChannel !== undefined && existingChannel !== channel) {
    throw new Error(
      `Channel namespace "${safeChannelName}" is already registered on this EveRuntime for a different channel. Pass a unique options.name (or distinct options.basePath) to isolate sessions across channels.`,
    );
  }
  mounted.set(safeChannelName, channel);
  const backend = getRuntimeBackend(runtime);
  const store = createChannelRouteStore(
    backend.channelStorage ?? createMemoryStorage(),
    safeChannelName,
  );

  const continuationToSession = new Map<string, string>();
  const continuationGenerations = new Map<string, number>();
  const sessionAdapters = new Map<string, ChannelAdapter<any>>();
  const sessionTokens = new Map<string, string>();
  interface SessionEventDispatcher {
    readonly activePumpIds: Set<string>;
    activeProgressOwner: string | undefined;
    chain: Promise<void>;
    lastCommittedLine: number;
    lastFactIndex: number;
    lastFactLine: number;
    lineState:
      | {
          readonly facts: SessionEvent[];
          readonly position: number;
          readonly view: SessionView;
        }
      | undefined;
    sawSessionEnded: boolean;
    seededPrefix: boolean;
    readonly view: SessionView;
  }

  const sessionDispatchers = new Map<string, SessionEventDispatcher>();
  const activePumps = new Set<string>();
  const completedPumps = new Map<string, true>();

  const deliveryMapKey = (sessionId: string, deliveryId: string) => `${sessionId}\0${deliveryId}`;

  const getSessionDispatcher = (sessionId: string): SessionEventDispatcher => {
    let dispatcher = sessionDispatchers.get(sessionId);
    if (dispatcher === undefined) {
      dispatcher = {
        activeProgressOwner: undefined,
        activePumpIds: new Set(),
        chain: Promise.resolve(),
        lastCommittedLine: -1,
        lastFactIndex: -1,
        lastFactLine: -1,
        lineState: undefined,
        sawSessionEnded: false,
        seededPrefix: false,
        view: emptySessionView(),
      };
      setBounded(sessionDispatchers, sessionId, dispatcher, MAX_CHANNEL_SESSIONS);
    }
    return dispatcher;
  };

  const cleanupSession = async (
    sessionId: string,
    cleanupOptions?: { readonly deleteDurable?: boolean },
  ): Promise<void> => {
    const token = sessionTokens.get(sessionId);
    if (token !== undefined && continuationToSession.get(token) === sessionId) {
      continuationToSession.delete(token);
    }
    sessionTokens.delete(sessionId);
    sessionAdapters.delete(sessionId);
    sessionDispatchers.delete(sessionId);
    const prefix = `${sessionId}\0`;
    for (const key of activePumps) {
      if (key.startsWith(prefix)) activePumps.delete(key);
    }
    for (const key of completedPumps.keys()) {
      if (key.startsWith(prefix)) completedPumps.delete(key);
    }
    if (cleanupOptions?.deleteDurable === true) {
      await store.deleteSession(sessionId);
    } else {
      store.evictLocal(sessionId);
    }
  };

  const baseSessionIdFor = async (continuationToken: string): Promise<string> => {
    const hash = (await sha256HexAsync(continuationToken)).slice(0, 20);
    return `ch_${safeChannelName}_${hash}`;
  };

  const sessionAdapterFor = (sessionId: string, override?: ChannelAdapter<any>): ChannelAdapter => {
    if (override !== undefined) {
      setBounded(sessionAdapters, sessionId, override, MAX_CHANNEL_SESSIONS);
      return override;
    }
    return sessionAdapters.get(sessionId) ?? compiled.adapter;
  };

  const createAdapterCtx = (
    sessionId: string,
    adapter: ChannelAdapter,
    state: Record<string, unknown>,
    extra: Partial<Pick<ChannelAdapterContext, "position" | "scope" | "view" | "waitUntil">> & {
      readonly auth?: SessionAuthContext | null;
    } = {},
  ): { readonly container: ContextContainer; readonly ctx: ChannelAdapterContext } => {
    const { auth: resolvedAuth, ...ctxExtra } = extra;
    const container = new ContextContainer();
    container.set(SessionIdKey, sessionId);
    const token = sessionTokens.get(sessionId);
    if (token !== undefined) container.set(ContinuationTokenKey, token);
    const activeTurnId = ctxExtra.scope?.turnId ?? ctxExtra.view?.session.latestTurnId ?? "";
    const auth = resolvedAuth ?? null;
    container.set(AuthKey, auth);
    const turnCount = ctxExtra.view ? Object.keys(ctxExtra.view.turns).length : 0;
    container.setVirtualContext(SessionKey, {
      auth: { current: auth, initiator: auth },
      sessionId,
      turn: { id: activeTurnId, sequence: turnCount },
    });
    const scopedAdapter: ChannelAdapter = { ...adapter, state };
    const built = buildAdapterContext(scopedAdapter, container);
    const ctx: ChannelAdapterContext = {
      ...built,
      ...ctxExtra,
      state,
    };
    return { container, ctx };
  };

  const MAX_CONTINUATION_GENERATIONS = 1000;

  const sessionIdForGen = (baseId: string, gen: number): string =>
    gen === 0 ? baseId : `${baseId}_${gen}`;

  const sessionExists = async (sessionId: string, eventCount: number): Promise<boolean> =>
    eventCount > 0 ||
    (await store.hasSession(sessionId)) ||
    (backend.hasSession !== undefined && (await backend.hasSession(sessionId)));

  const resolveActiveSessionId = async (continuationToken: string): Promise<string | undefined> => {
    const cached = continuationToSession.get(continuationToken);
    if (cached !== undefined) {
      const snap = await runtime.session(cached).snapshot();
      if (snap.view.session.status !== "ended") return cached;
      continuationToSession.delete(continuationToken);
    }
    const baseId = await baseSessionIdFor(continuationToken);
    const startGen = continuationGenerations.get(continuationToken) ?? 0;
    for (let gen = startGen; gen < MAX_CONTINUATION_GENERATIONS; gen += 1) {
      const candidate = sessionIdForGen(baseId, gen);
      const snap = await runtime.session(candidate).snapshot();
      if (!(await sessionExists(candidate, snap.events.length))) {
        setBounded(continuationGenerations, continuationToken, gen, MAX_CHANNEL_SESSIONS);
        return undefined;
      }
      if (snap.view.session.status !== "ended") {
        setBounded(continuationGenerations, continuationToken, gen, MAX_CHANNEL_SESSIONS);
        setBounded(continuationToSession, continuationToken, candidate, MAX_CHANNEL_SESSIONS);
        setBounded(sessionTokens, candidate, continuationToken, MAX_CHANNEL_SESSIONS);
        return candidate;
      }
    }
    return undefined;
  };

  const allocateSessionId = async (continuationToken?: string): Promise<string> => {
    if (continuationToken === undefined) return `ch_${safeChannelName}_${crypto.randomUUID()}`;
    const baseId = await baseSessionIdFor(continuationToken);
    const startGen = continuationGenerations.get(continuationToken) ?? 0;
    for (let gen = startGen; gen < MAX_CONTINUATION_GENERATIONS; gen += 1) {
      const candidate = sessionIdForGen(baseId, gen);
      const snap = await runtime.session(candidate).snapshot();
      if (snap.view.session.status !== "ended") {
        setBounded(continuationGenerations, continuationToken, gen, MAX_CHANNEL_SESSIONS);
        setBounded(continuationToSession, continuationToken, candidate, MAX_CHANNEL_SESSIONS);
        setBounded(sessionTokens, candidate, continuationToken, MAX_CHANNEL_SESSIONS);
        return candidate;
      }
    }
    const fallback = `${baseId}_${crypto.randomUUID()}`;
    setBounded(continuationToSession, continuationToken, fallback, MAX_CHANNEL_SESSIONS);
    setBounded(sessionTokens, fallback, continuationToken, MAX_CHANNEL_SESSIONS);
    return fallback;
  };

  const createRequestRuntime = (
    waitUntil: (promise: Promise<unknown>) => void,
    backendRef: RuntimeBackend,
  ): Runtime => {
    const pumpDeliveryToAdapter = (
      sessionId: string,
      delivery: Delivery,
      adapter: ChannelAdapter,
    ): Promise<void> => {
      const pumpKey = deliveryMapKey(sessionId, delivery.deliveryId);
      if (activePumps.has(pumpKey) || completedPumps.has(pumpKey)) {
        return Promise.resolve();
      }
      activePumps.add(pumpKey);
      const dispatcher = getSessionDispatcher(sessionId);
      dispatcher.activePumpIds.add(pumpKey);
      if (dispatcher.activeProgressOwner === undefined) {
        dispatcher.activeProgressOwner = pumpKey;
      }

      const task = (async () => {
        const bg = createBackgroundWork();
        const trackedLiveStates = new Map<
          string,
          {
            expectedLatestTurnId?: string | null;
            settled: boolean;
            state: Record<string, unknown>;
            turnId: string | undefined;
          }
        >();
        const liveKey = (turnId: string | undefined) => turnId ?? "\0session";

        const invokeAdapterEvent = async (input: {
          readonly event: Parameters<typeof callAdapterEventHandler>[1];
          readonly persist: boolean;
          readonly position: NonNullable<ChannelAdapterContext["position"]>;
          readonly progress: boolean;
          readonly scope?: ChannelAdapterContext["scope"];
          readonly trackLabel: string;
          readonly turnId: string | undefined;
          readonly view: SessionView;
        }): Promise<{ readonly bound: boolean; readonly state: Record<string, unknown> }> => {
          const resolved = await store.resolveTurnContext({
            defaultState: compiled.adapter.state,
            fallbackAdapterState: adapter.state,
            progress: input.progress,
            sessionId,
            turnId: input.turnId,
          });
          const track = bg.waitUntilFor(input.trackLabel);
          const { container, ctx } = createAdapterCtx(sessionId, adapter, resolved.state, {
            auth: resolved.auth,
            position: input.position,
            ...(input.scope !== undefined
              ? { scope: input.scope }
              : input.turnId !== undefined
                ? { scope: { turnId: input.turnId } }
                : {}),
            view: input.view,
            waitUntil: (p) => {
              track(p);
              waitUntil(p);
            },
          });
          await contextStorage.run(container, async () => {
            await callAdapterEventHandler(adapter, input.event, ctx);
          });
          if (resolved.bound && input.persist) {
            const isLatestTurn =
              input.turnId === undefined || input.turnId === input.view.session.latestTurnId;
            await store.persistTurnState({
              ...(resolved.latestTurnId !== undefined && {
                expectedLatestTurnId: resolved.latestTurnId,
              }),
              isLatestTurn,
              sessionId,
              state: ctx.state,
              turnId: input.turnId,
            });
            const key = liveKey(input.turnId);
            const prevTracked = trackedLiveStates.get(key);
            trackedLiveStates.set(key, {
              ...(resolved.latestTurnId !== undefined && {
                expectedLatestTurnId: resolved.latestTurnId,
              }),
              settled: prevTracked?.settled ?? false,
              state: ctx.state,
              turnId: input.turnId,
            });
          }
          return { bound: resolved.bound, state: ctx.state };
        };

        const bindOrConsumeEvent = async (ev: SessionStreamEvent) => {
          if (ev.type === "turn.started") {
            const causeDeliveryId = (ev.data.cause as { readonly deliveryId?: string } | undefined)
              ?.deliveryId;
            if (causeDeliveryId !== undefined) {
              await store.bindTurnFromDelivery({
                adapterState: adapter.state,
                deliveryId: causeDeliveryId,
                sessionId,
                turnId: ev.data.turnId,
                turnLine: ev.meta.position.line,
              });
            }
            return;
          }
          if (ev.type === "delivery.consumed" || ev.type === "delivery.settled") {
            await store.consumeDelivery(sessionId, ev.data.deliveryId);
          }
        };

        const flushCommitted = async () => {
          if (dispatcher.lineState === undefined || dispatcher.lineState.facts.length === 0) {
            dispatcher.lineState = undefined;
            return;
          }
          const current = dispatcher.lineState;
          dispatcher.lineState = undefined;
          if (current.position <= dispatcher.lastCommittedLine) return;
          dispatcher.lastCommittedLine = current.position;
          let factTurnId: string | undefined;
          const settledTurnIds: string[] = [];
          for (const fact of current.facts) {
            const candidate = explicitTurnIdOf(fact);
            if (candidate !== undefined) factTurnId = candidate;
            if (fact.type === "turn.settled") settledTurnIds.push(fact.data.turnId);
          }
          const resolvedTurnId = factTurnId ?? activeTurn(current.view)?.turnId;
          const resolvedWasSettled =
            resolvedTurnId !== undefined && settledTurnIds.includes(resolvedTurnId);
          const invoked = await invokeAdapterEvent({
            event: { facts: current.facts, position: current.position },
            persist: !resolvedWasSettled,
            position: { index: 0, line: current.position },
            progress: false,
            trackLabel: "committed",
            turnId: resolvedTurnId,
            view: current.view,
          });
          for (const settledId of settledTurnIds) {
            const settledIsLatest = settledId === current.view.session.latestTurnId;
            await store.settleTurn({
              isLatestTurn: settledIsLatest,
              sessionId,
              ...(invoked.bound && settledId === resolvedTurnId && { state: invoked.state }),
              turnId: settledId,
            });
            const existingTracked = trackedLiveStates.get(liveKey(settledId));
            if (existingTracked !== undefined) {
              existingTracked.settled = true;
              if (settledId === resolvedTurnId) existingTracked.state = invoked.state;
            } else if (invoked.bound && settledId === resolvedTurnId) {
              trackedLiveStates.set(liveKey(settledId), {
                settled: true,
                state: invoked.state,
                turnId: settledId,
              });
            }
          }
        };

        const enqueueSerialized = (fn: () => Promise<void>): Promise<void> => {
          const next = dispatcher.chain.then(fn, fn);
          dispatcher.chain = next.catch(() => undefined);
          return next;
        };

        const dispatchOneEvent = async (ev: SessionStreamEvent, progress: boolean) => {
          const { meta: evMeta, ...evRaw } = ev;
          if (!progress) {
            dispatcher.lastFactLine = evMeta.position.line;
            dispatcher.lastFactIndex = evMeta.position.index;
          }
          if (
            dispatcher.lineState !== undefined &&
            dispatcher.lineState.position !== evMeta.position.line
          ) {
            await flushCommitted();
          }
          await bindOrConsumeEvent(ev);
          if (!progress) {
            foldReceivedEvent(dispatcher.view, ev);
            (dispatcher.lineState ??= {
              facts: [],
              position: evMeta.position.line,
              view: dispatcher.view,
            }).facts.push(evRaw);
            if (evRaw.type === "session.ended") dispatcher.sawSessionEnded = true;
          }
          const scope = "scope" in evRaw ? evRaw.scope : undefined;
          const eventTurnId = explicitTurnIdOf(evRaw) ?? activeTurn(dispatcher.view)?.turnId;
          await invokeAdapterEvent({
            event: evRaw,
            persist: true,
            position: evMeta.position,
            progress,
            scope,
            trackLabel: evRaw.type,
            turnId: eventTurnId,
            view: dispatcher.view,
          });
        };

        try {
          for await (const event of delivery.stream()) {
            await enqueueSerialized(async () => {
              if (!dispatcher.seededPrefix) {
                dispatcher.seededPrefix = true;
                const firstLine = event.meta.position.line;
                if (firstLine > 0) {
                  const prefixActions: PrefixReconcileAction[] = [];
                  for await (const prior of runtime.session(sessionId).stream({
                    follow: false,
                    startIndex: 0,
                  })) {
                    if (prior.meta.position.line >= firstLine) break;
                    const { meta: priorMeta, ...priorRaw } = prior;
                    if (!isProgressEvent(priorRaw)) {
                      foldReceivedEvent(dispatcher.view, prior);
                      if (
                        priorMeta.position.line > dispatcher.lastFactLine ||
                        (priorMeta.position.line === dispatcher.lastFactLine &&
                          priorMeta.position.index > dispatcher.lastFactIndex)
                      ) {
                        dispatcher.lastFactLine = priorMeta.position.line;
                        dispatcher.lastFactIndex = priorMeta.position.index;
                      }
                      if (priorMeta.position.line > dispatcher.lastCommittedLine) {
                        dispatcher.lastCommittedLine = priorMeta.position.line;
                      }
                    }
                    if (prior.type === "turn.started") {
                      const causeDeliveryId = (
                        prior.data.cause as { readonly deliveryId?: string } | undefined
                      )?.deliveryId;
                      if (causeDeliveryId !== undefined) {
                        prefixActions.push({
                          deliveryId: causeDeliveryId,
                          kind: "bind",
                          turnId: prior.data.turnId,
                          turnLine: priorMeta.position.line,
                        });
                      }
                    } else if (
                      prior.type === "delivery.consumed" ||
                      prior.type === "delivery.settled"
                    ) {
                      prefixActions.push({ deliveryId: prior.data.deliveryId, kind: "consume" });
                    } else if (prior.type === "turn.settled") {
                      prefixActions.push({ kind: "settle", turnId: prior.data.turnId });
                    }
                  }
                  if (prefixActions.length > 0) {
                    await store.reconcilePrefix({
                      actions: prefixActions,
                      adapterState: adapter.state,
                      latestTurnId: dispatcher.view.session.latestTurnId,
                      sessionId,
                    });
                  }
                }
              }
              const { meta, ...rawEvent } = event;
              const progress = isProgressEvent(rawEvent);
              if (progress) {
                if (dispatcher.activeProgressOwner !== pumpKey) return;
                await dispatchOneEvent(event, true);
                return;
              }
              if (
                meta.position.line < dispatcher.lastFactLine ||
                (meta.position.line === dispatcher.lastFactLine &&
                  meta.position.index <= dispatcher.lastFactIndex)
              ) {
                return;
              }
              if (
                dispatcher.lastFactLine >= 0 &&
                (meta.position.line > dispatcher.lastFactLine + 1 ||
                  (meta.position.line === dispatcher.lastFactLine &&
                    meta.position.index > dispatcher.lastFactIndex + 1))
              ) {
                for await (const missing of runtime.session(sessionId).stream({
                  follow: false,
                  startIndex: dispatcher.lastFactLine,
                })) {
                  const mPos = missing.meta.position;
                  if (
                    mPos.line > meta.position.line ||
                    (mPos.line === meta.position.line && mPos.index >= meta.position.index)
                  ) {
                    break;
                  }
                  const { meta: _mMeta, ...missingRaw } = missing;
                  if (isProgressEvent(missingRaw)) continue;
                  if (
                    mPos.line < dispatcher.lastFactLine ||
                    (mPos.line === dispatcher.lastFactLine &&
                      mPos.index <= dispatcher.lastFactIndex)
                  ) {
                    continue;
                  }
                  await dispatchOneEvent(missing, false);
                }
              }
              await dispatchOneEvent(event, false);
            });
          }
          await enqueueSerialized(flushCommitted);
          await bg.settle();
          if (!dispatcher.sawSessionEnded) {
            for (const tracked of trackedLiveStates.values()) {
              if (
                tracked.turnId === undefined &&
                tracked.expectedLatestTurnId !== undefined &&
                tracked.expectedLatestTurnId !== (dispatcher.view.session.latestTurnId ?? null)
              ) {
                continue;
              }
              await store.persistTurnState({
                ...(tracked.expectedLatestTurnId !== undefined && {
                  expectedLatestTurnId: tracked.expectedLatestTurnId,
                }),
                isLatestTurn:
                  tracked.turnId === undefined ||
                  tracked.turnId === dispatcher.view.session.latestTurnId,
                sessionId,
                settled: tracked.settled,
                state: tracked.state,
                turnId: tracked.turnId,
              });
            }
          }
          setBounded(completedPumps, pumpKey, true, MAX_CHANNEL_SESSIONS);
        } finally {
          activePumps.delete(pumpKey);
          dispatcher.activePumpIds.delete(pumpKey);
          if (dispatcher.activeProgressOwner === pumpKey) {
            dispatcher.activeProgressOwner = dispatcher.activePumpIds.values().next().value;
          }
          bg.close();
          if (dispatcher.sawSessionEnded && dispatcher.activePumpIds.size === 0) {
            await cleanupSession(sessionId, { deleteDurable: true });
          } else if (dispatcher.activePumpIds.size === 0) {
            sessionDispatchers.delete(sessionId);
          }
        }
      })();
      task.catch(() => undefined);
      waitUntil(task);
      return task;
    };

    const runDeliver = async (
      sessionId: string,
      payload: DeliverPayload,
      adapter: ChannelAdapter,
      optionsInput: {
        readonly auth?: SessionAuthContext | null;
        readonly deliveryId?: string;
        readonly externalDeliveryId?: boolean;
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
      const persistedSession = await store.readSession(sessionId);
      const baseState = persistedSession.state;
      const deliverState =
        baseState === undefined
          ? seedChannelState(adapter.state, patch)
          : mergedPatch === undefined
            ? cloneStateRecord(baseState)
            : { ...cloneStateRecord(baseState), ...cloneStateRecord(mergedPatch) };
      const deliverStateBefore = cloneStateRecord(deliverState);
      const deliverAuth =
        optionsInput.auth !== undefined ? (optionsInput.auth ?? null) : persistedSession.auth;
      const { container, ctx } = createAdapterCtx(sessionId, adapter, deliverState, {
        auth: deliverAuth,
        waitUntil,
      });
      const stepInput = await contextStorage.run(container, async () =>
        adapter.deliver !== undefined
          ? await adapter.deliver(payload, ctx)
          : defaultDeliverResult(payload),
      );

      if (stepInput === undefined) {
        return {
          delivery: createIgnoredDelivery(sessionId, effectiveDeliveryId),
          ignored: true,
        };
      }

      const deliverStatePatch: Record<string, unknown> = { ...mergedPatch };
      for (const [k, v] of Object.entries(ctx.state)) {
        if (!deepEqual(deliverStateBefore[k], v)) {
          deliverStatePatch[k] = v;
        }
      }
      let allowStage = true;
      if (optionsInput.externalDeliveryId === true) {
        if (await store.hasDelivery(sessionId, effectiveDeliveryId)) {
          allowStage = false;
        } else {
          const snap = await runtime.session(sessionId).snapshot();
          if (Object.hasOwn(snap.view.deliveries, effectiveDeliveryId)) {
            allowStage = false;
          }
        }
      }
      const newlyStaged = allowStage
        ? await store.stageDelivery(sessionId, effectiveDeliveryId, {
            ...(optionsInput.auth !== undefined && { auth: optionsInput.auth }),
            statePatch: deliverStatePatch,
          })
        : false;

      const inputText = readInputText(stepInput) ?? readInputText(payload);
      const handle = runtime.session(sessionId);
      let delivery: Delivery;
      try {
        const fetchedMessage = await resolveAdapterMessageFiles(
          stepInput.message,
          adapter,
          ctx,
          container,
        );
        const sanitizedMessage = sanitizeMessageByUploadPolicy(
          fetchedMessage,
          adapter.uploadPolicy,
        );
        if (stepInput.answers !== undefined && stepInput.answers.length > 0) {
          delivery = await handle.respond(stepInput.answers, {
            ...(optionsInput.auth !== undefined && { auth: optionsInput.auth }),
            deliveryId: effectiveDeliveryId,
            outputSchema: stepInput.outputSchema,
            waitUntil,
          });
        } else if (backendRef.deliverStepInput !== undefined) {
          const mergedHistory = sanitizeHistoryByUploadPolicy(
            [...(payload.history ?? []), ...(stepInput.history ?? [])],
            adapter.uploadPolicy,
          );
          delivery = await backendRef.deliverStepInput(sessionId, {
            ...(optionsInput.auth !== undefined && { auth: optionsInput.auth }),
            ...(stepInput.context !== undefined &&
              stepInput.context.length > 0 && { context: stepInput.context }),
            deliveryId: effectiveDeliveryId,
            ...(mergedHistory.length > 0 && { history: mergedHistory }),
            ...(inputText !== undefined && { inputText }),
            ...(sanitizedMessage !== undefined && { message: sanitizedMessage }),
            ...(stepInput.outputSchema !== undefined && { outputSchema: stepInput.outputSchema }),
            ...(optionsInput.principalPolicy !== undefined && {
              principalPolicy: optionsInput.principalPolicy,
            }),
            ...(optionsInput.turnPolicy !== undefined && { turnPolicy: optionsInput.turnPolicy }),
            ...(adapter.uploadPolicy !== undefined && { uploadPolicy: adapter.uploadPolicy }),
            waitUntil,
          });
        } else {
          delivery = await handle.send(sanitizedMessage ?? "", {
            ...(optionsInput.auth !== undefined && { auth: optionsInput.auth }),
            deliveryId: effectiveDeliveryId,
            outputSchema: stepInput.outputSchema,
            ...(optionsInput.principalPolicy !== undefined && {
              principalPolicy: optionsInput.principalPolicy,
            }),
            turnPolicy: optionsInput.turnPolicy,
            waitUntil,
          });
        }
      } catch (error) {
        if (newlyStaged) {
          await store.unstageDelivery(sessionId, effectiveDeliveryId).catch(() => undefined);
        }
        throw error;
      }
      pumpDeliveryToAdapter(sessionId, delivery, adapter);
      return { delivery, ignored: false };
    };

    const dispatch = async <TCommand extends SessionCommand>(
      sessionId: string,
      command: TCommand,
      adapterOverride?: ChannelAdapter,
    ): Promise<SessionCommandResult<TCommand>> => {
      const handle = runtime.session(sessionId);
      const adapter = sessionAdapterFor(sessionId, adapterOverride);

      if (command.kind === "prewarm") {
        await backendRef.prewarm(sessionId);
        return { status: "ready" } as SessionCommandResult<TCommand>;
      }
      if (command.kind === "reset") {
        const delivery = await handle.end({ waitUntil });
        const pump = pumpDeliveryToAdapter(sessionId, delivery, adapter);
        await delivery.result().catch(() => undefined);
        await pump.catch(() => undefined);
        await cleanupSession(sessionId, { deleteDurable: true });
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
        pumpDeliveryToAdapter(sessionId, delivery, adapter);
        return attachCommandDelivery(
          { sessionId, status: "accepted" } as SessionCommandResult<TCommand>,
          delivery,
        );
      }
      if (command.kind === "clear") {
        const delivery = await handle.clear({ waitUntil });
        pumpDeliveryToAdapter(sessionId, delivery, adapter);
        return attachCommandDelivery(
          { sessionId, status: "accepted" } as SessionCommandResult<TCommand>,
          delivery,
        );
      }
      if (command.kind === "compact") {
        const delivery = await handle.compact({ waitUntil });
        pumpDeliveryToAdapter(sessionId, delivery, adapter);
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
          deliveryId,
          externalDeliveryId: command.idempotencyKey !== undefined,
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
        const sessionId = await allocateSessionId(input.continuationToken);
        const adapter = sessionAdapterFor(sessionId, input.adapter);
        const hasMessage =
          input.input.message !== undefined &&
          (typeof input.input.message !== "string" || input.input.message.length > 0);
        const hasContext = (input.input.context?.length ?? 0) > 0;
        const hasHistory = (input.input.history?.length ?? 0) > 0;
        if (!hasMessage && !hasContext) {
          const sanitized = hasHistory
            ? sanitizeHistoryByUploadPolicy(input.input.history!, adapter.uploadPolicy)
            : [];
          const claimed =
            backendRef.seedHistory !== undefined
              ? await backendRef.seedHistory(sessionId, sanitized)
              : true;
          if (claimed) {
            await store.seedSession(sessionId, {
              ...(input.auth !== undefined && { auth: input.auth }),
              state: seedChannelState(adapter.state, input.adapter.state),
            });
            await backendRef.prewarm(sessionId);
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
            deliveryId,
            externalDeliveryId: input.idempotencyKey !== undefined,
            principalPolicy: conflictSend?.principalPolicy,
            turnPolicy: conflictSend?.turnPolicy,
          },
        );
        if (ignored) await cleanupSession(sessionId);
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
        return await dispatch(existingId, command, successor?.adapter);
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
            for await (const { line } of backendRef.streamLines(sessionId, streamOptions)) {
              yield line;
            }
          })(),
        );
      },
      async getStreamTailIndex(sessionId) {
        const snap = await runtime.session(sessionId).snapshot();
        return snap.session.streamIndex - 1;
      },
      async hasRunnableOwner(sessionId) {
        const snap = await runtime.session(sessionId).snapshot();
        return (
          (await sessionExists(sessionId, snap.events.length)) &&
          snap.view.session.status !== "ended"
        );
      },
      async prewarmSession(sessionId) {
        await backendRef.prewarm(sessionId);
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

    const channelRuntime = createRequestRuntime(waitUntil, backend);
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
