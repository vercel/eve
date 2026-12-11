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
import type { SessionEvent, SessionStreamEvent } from "#protocol/session-event.js";
import { emptySessionView, foldReceivedEvent } from "#protocol/session-projection/fold.js";
import type { SessionView } from "#protocol/session-projection/tables.js";
import type { Delivery } from "#shared/delivery.js";
import { attachInputText, readInputText } from "#shared/input-text.js";
import type { MessageContent, MessagePart } from "#shared/message-content.js";
import { sha256HexAsync } from "#shared/sha256.js";
import type { FetchHandler, FetchHandlerContext } from "./fetch-handler.js";
import { getRuntimeBackend, type RuntimeBackend } from "./internal.js";
import type { EveRuntime } from "./types.js";

/** A channel built with `defineChannel(...)` (or any built-in channel factory) or a raw {@link ChannelDefinition}. */
export type ChannelHandlerInput = Channel<any, any, any> | ChannelDefinition<any, any, any, any>;

/** Options accepted by {@link createChannelHandler}. */
export interface ChannelHandlerOptions {
  /** Logical channel name used to namespace continuation addresses. Defaults to `"channel"`. */
  readonly name?: string;
  /** Optional mount prefix stripped before matching channel routes (for example `"/api/slack"`). */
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

function cloneStateRecord(state: Record<string, unknown>): Record<string, unknown> {
  try {
    return structuredClone(state);
  } catch {
    return { ...state };
  }
}

function isDeepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => isDeepEqual(item, b[index]));
  }
  const aRec = a as Record<string, unknown>;
  const bRec = b as Record<string, unknown>;
  const aKeys = Object.keys(aRec);
  const bKeys = Object.keys(bRec);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (key) => Object.prototype.hasOwnProperty.call(bRec, key) && isDeepEqual(aRec[key], bRec[key]),
  );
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

const mountedChannelNamespaces = new WeakMap<EveRuntime, Map<string, ChannelHandlerInput>>();

/**
 * Creates a Web-standard Fetch handler `(request, ctx?) => Promise<Response>` that bridges any
 * eve channel (`defineChannel(...)`, `slack(...)`, `discord(...)`, `github(...)`, `linear(...)`,
 * etc.) onto an embedded {@link EveRuntime}.
 *
 * Maps channel routes, continuation addresses, session commands, adapter `deliver` hooks,
 * live streaming/event handlers, and `waitUntil` background handoff directly onto the runtime.
 */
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

  const continuationToSession = new Map<string, string>();
  const continuationGenerations = new Map<string, number>();
  const sessionStates = new Map<string, Record<string, unknown>>();
  const sessionAdapters = new Map<string, ChannelAdapter<any>>();
  const sessionTokens = new Map<string, string>();
  const sessionAuths = new Map<string, SessionAuthContext | null>();
  const deliveryAuths = new Map<string, SessionAuthContext | null>();
  const deliveryStates = new Map<string, Record<string, unknown>>();
  const turnAuths = new Map<string, SessionAuthContext | null>();
  const turnStates = new Map<string, Record<string, unknown>>();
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
  const turnMapKey = (sessionId: string, turnId: string) => `${sessionId}\0${turnId}`;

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

  const cleanupSession = (sessionId: string): void => {
    const token = sessionTokens.get(sessionId);
    if (token !== undefined && continuationToSession.get(token) === sessionId) {
      continuationToSession.delete(token);
    }
    sessionTokens.delete(sessionId);
    sessionStates.delete(sessionId);
    sessionAdapters.delete(sessionId);
    sessionAuths.delete(sessionId);
    sessionDispatchers.delete(sessionId);
    const prefix = `${sessionId}\0`;
    for (const key of turnAuths.keys()) {
      if (key.startsWith(prefix)) turnAuths.delete(key);
    }
    for (const key of turnStates.keys()) {
      if (key.startsWith(prefix)) turnStates.delete(key);
    }
    for (const key of deliveryAuths.keys()) {
      if (key.startsWith(prefix)) deliveryAuths.delete(key);
    }
    for (const key of deliveryStates.keys()) {
      if (key.startsWith(prefix)) deliveryStates.delete(key);
    }
    for (const key of activePumps) {
      if (key.startsWith(prefix)) activePumps.delete(key);
    }
    for (const key of completedPumps.keys()) {
      if (key.startsWith(prefix)) completedPumps.delete(key);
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

  const ensureSessionState = (
    sessionId: string,
    adapter: ChannelAdapter,
    patch?: Record<string, unknown>,
  ): Record<string, unknown> => {
    const existing = sessionStates.get(sessionId);
    const next =
      existing === undefined
        ? seedChannelState(adapter.state, patch)
        : patch === undefined
          ? existing
          : { ...existing, ...patch };
    setBounded(sessionStates, sessionId, next, MAX_CHANNEL_SESSIONS);
    return next;
  };

  const createAdapterCtx = (
    sessionId: string,
    adapter: ChannelAdapter,
    state: Record<string, unknown>,
    extra: Partial<Pick<ChannelAdapterContext, "position" | "scope" | "view" | "waitUntil">> & {
      readonly authOverride?: SessionAuthContext | null;
      readonly hasAuthOverride?: boolean;
    } = {},
  ): { readonly container: ContextContainer; readonly ctx: ChannelAdapterContext } => {
    const { authOverride, hasAuthOverride, ...ctxExtra } = extra;
    const container = new ContextContainer();
    container.set(SessionIdKey, sessionId);
    const token = sessionTokens.get(sessionId);
    if (token !== undefined) container.set(ContinuationTokenKey, token);
    const activeTurnId = ctxExtra.scope?.turnId ?? ctxExtra.view?.session.latestTurnId ?? "";
    const turnAuth =
      activeTurnId.length > 0 ? turnAuths.get(turnMapKey(sessionId, activeTurnId)) : undefined;
    const auth = hasAuthOverride
      ? (authOverride ?? null)
      : activeTurnId.length > 0
        ? (turnAuth ?? null)
        : (sessionAuths.get(sessionId) ?? null);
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
      if (snap.events.length === 0) {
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

        const bindTurnFromEvent = (ev: SessionStreamEvent, isPrefixReplay: boolean) => {
          if (ev.type === "turn.started") {
            const causeDeliveryId = (ev.data.cause as { readonly deliveryId?: string } | undefined)
              ?.deliveryId;
            if (causeDeliveryId !== undefined) {
              const dKey = deliveryMapKey(sessionId, causeDeliveryId);
              const tKey = turnMapKey(sessionId, ev.data.turnId);
              if (deliveryAuths.has(dKey)) {
                const ownerAuth = deliveryAuths.get(dKey)!;
                if (!turnAuths.has(tKey)) {
                  setBounded(turnAuths, tKey, ownerAuth, MAX_CHANNEL_SESSIONS);
                }
                if (!isPrefixReplay) {
                  setBounded(sessionAuths, sessionId, ownerAuth, MAX_CHANNEL_SESSIONS);
                }
              }
              if (deliveryStates.has(dKey)) {
                const patchState = deliveryStates.get(dKey)!;
                const ownerState = { ...ensureSessionState(sessionId, adapter), ...patchState };
                if (!turnStates.has(tKey)) {
                  setBounded(turnStates, tKey, ownerState, MAX_CHANNEL_SESSIONS);
                }
                if (!isPrefixReplay) {
                  setBounded(sessionStates, sessionId, ownerState, MAX_CHANNEL_SESSIONS);
                }
              }
            }
          }
        };

        const resolveTurnState = (turnId: string | undefined): Record<string, unknown> => {
          if (turnId !== undefined) {
            const scoped = turnStates.get(turnMapKey(sessionId, turnId));
            return scoped !== undefined
              ? scoped
              : seedChannelState(compiled.adapter.state, undefined);
          }
          return ensureSessionState(sessionId, adapter);
        };

        const persistTurnState = (
          turnId: string | undefined,
          nextState: Record<string, unknown>,
          currentView: SessionView,
        ) => {
          if (turnId !== undefined) {
            setBounded(turnStates, turnMapKey(sessionId, turnId), nextState, MAX_CHANNEL_SESSIONS);
          }
          if (turnId === undefined || turnId === currentView.session.latestTurnId) {
            setBounded(sessionStates, sessionId, nextState, MAX_CHANNEL_SESSIONS);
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
          for (const fact of current.facts) {
            const candidate =
              ("scope" in fact ? fact.scope?.turnId : undefined) ??
              (fact.type === "turn.started" ||
              fact.type === "turn.settled" ||
              fact.type === "turn.paused" ||
              fact.type === "delivery.consumed"
                ? fact.data.turnId
                : undefined);
            if (candidate !== undefined) factTurnId = candidate;
          }
          const resolvedTurnId = factTurnId ?? current.view.session.latestTurnId;
          const state = resolveTurnState(resolvedTurnId);
          const trackCommitted = bg.waitUntilFor("committed");
          const { container, ctx } = createAdapterCtx(sessionId, adapter, state, {
            position: { index: 0, line: current.position },
            ...(resolvedTurnId !== undefined && { scope: { turnId: resolvedTurnId } }),
            view: current.view,
            waitUntil: (p) => {
              trackCommitted(p);
              waitUntil(p);
            },
          });
          await contextStorage.run(container, async () => {
            await callAdapterEventHandler(
              adapter,
              { facts: current.facts, position: current.position },
              ctx,
            );
          });
          persistTurnState(resolvedTurnId, ctx.state, current.view);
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
          bindTurnFromEvent(ev, false);
          if (
            dispatcher.lineState !== undefined &&
            dispatcher.lineState.position !== evMeta.position.line
          ) {
            await flushCommitted();
          }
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
          const eventTurnId =
            scope?.turnId ??
            (evRaw.type === "turn.started" ||
            evRaw.type === "turn.settled" ||
            evRaw.type === "turn.paused" ||
            evRaw.type === "delivery.consumed"
              ? evRaw.data.turnId
              : undefined) ??
            dispatcher.view.session.latestTurnId;
          const state = resolveTurnState(eventTurnId);
          const trackEvent = bg.waitUntilFor(evRaw.type);
          const { container, ctx } = createAdapterCtx(sessionId, adapter, state, {
            position: evMeta.position,
            ...(scope !== undefined
              ? { scope }
              : eventTurnId !== undefined
                ? { scope: { turnId: eventTurnId } }
                : {}),
            view: dispatcher.view,
            waitUntil: (p) => {
              trackEvent(p);
              waitUntil(p);
            },
          });
          await contextStorage.run(container, async () => {
            await callAdapterEventHandler(adapter, evRaw, ctx);
          });
          persistTurnState(eventTurnId, ctx.state, dispatcher.view);
        };

        try {
          for await (const event of delivery.stream()) {
            await enqueueSerialized(async () => {
              if (!dispatcher.seededPrefix) {
                dispatcher.seededPrefix = true;
                const firstLine = event.meta.position.line;
                if (firstLine > 0) {
                  for await (const prior of runtime.session(sessionId).stream({
                    follow: false,
                    startIndex: 0,
                  })) {
                    if (prior.meta.position.line >= firstLine) break;
                    bindTurnFromEvent(prior, true);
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
          setBounded(completedPumps, pumpKey, true, MAX_CHANNEL_SESSIONS);
        } finally {
          activePumps.delete(pumpKey);
          dispatcher.activePumpIds.delete(pumpKey);
          if (dispatcher.activeProgressOwner === pumpKey) {
            dispatcher.activeProgressOwner = dispatcher.activePumpIds.values().next().value;
          }
          bg.close();
          if (dispatcher.sawSessionEnded && dispatcher.activePumpIds.size === 0) {
            cleanupSession(sessionId);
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
          if (defaultState === undefined || !isDeepEqual(defaultState[k], v)) {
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
      const baseState = sessionStates.get(sessionId);
      const deliverState =
        baseState === undefined
          ? seedChannelState(adapter.state, patch)
          : mergedPatch === undefined
            ? cloneStateRecord(baseState)
            : { ...cloneStateRecord(baseState), ...cloneStateRecord(mergedPatch) };
      const deliverStateBefore = cloneStateRecord(deliverState);
      const { container, ctx } = createAdapterCtx(sessionId, adapter, deliverState, {
        ...(optionsInput.auth !== undefined && {
          authOverride: optionsInput.auth,
          hasAuthOverride: true,
        }),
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

      const dKey = deliveryMapKey(sessionId, effectiveDeliveryId);
      const deliverStatePatch: Record<string, unknown> = { ...(mergedPatch ?? {}) };
      for (const [k, v] of Object.entries(ctx.state)) {
        if (!isDeepEqual(deliverStateBefore[k], v)) {
          deliverStatePatch[k] = v;
        }
      }
      if (!deliveryStates.has(dKey)) {
        setBounded(deliveryStates, dKey, deliverStatePatch, MAX_CHANNEL_SESSIONS);
      }
      if (optionsInput.auth !== undefined && !deliveryAuths.has(dKey)) {
        setBounded(deliveryAuths, dKey, optionsInput.auth, MAX_CHANNEL_SESSIONS);
      }

      const inputText = readInputText(stepInput) ?? readInputText(payload);
      const fetchedMessage = await resolveAdapterMessageFiles(
        stepInput.message,
        adapter,
        ctx,
        container,
      );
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
        pumpDeliveryToAdapter(sessionId, delivery, adapter);
        await delivery.result().catch(() => undefined);
        cleanupSession(sessionId);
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
            if (input.auth !== undefined && !sessionAuths.has(sessionId)) {
              setBounded(sessionAuths, sessionId, input.auth, MAX_CHANNEL_SESSIONS);
            }
            if (!sessionStates.has(sessionId)) {
              ensureSessionState(sessionId, adapter, input.adapter.state);
            }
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
            principalPolicy: conflictSend?.principalPolicy,
            turnPolicy: conflictSend?.turnPolicy,
          },
        );
        if (ignored) cleanupSession(sessionId);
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
        return snap.events.length > 0 && snap.view.session.status !== "ended";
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
