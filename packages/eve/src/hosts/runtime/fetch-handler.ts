import { SUBAGENT_SESSION_MARKER } from "#execution/core/sessions-port.js";
import {
  EVE_OBSERVATION_KEY_HEADER,
  localObservationKey,
} from "#protocol/descendant-observation.js";
import { EVE_ROUTE_PREFIX, parseEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import {
  HEARTBEAT_RECORD,
  isLiveProgress,
  LEASE_ENDED_RECORD,
  STREAM_ENDED_RECORD,
  type StoredLine,
} from "#protocol/session-events/envelope.js";
import {
  acceptsNdjsonStream,
  emitNdjsonFrame,
  EVE_DELIVERY_ID_HEADER,
  EVE_MESSAGE_STREAM_CONTENT_TYPE,
  EVE_MESSAGE_STREAM_FORMAT,
  EVE_MESSAGE_STREAM_VERSION,
  EVE_SESSION_ID_HEADER,
  EVE_STREAM_FORMAT_HEADER,
  EVE_STREAM_START_INDEX_HEADER,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
  isMultipartRequest,
  jsonErrorResponse as jsonError,
  mergeExposeHeaders,
  parseFollowParam,
  parseIncludeTailIndexParam,
  parseOutputSchemaField,
  parsePostStartIndex,
  parseStartIndexValue,
  parseTurnMetadataValue,
  parseTurnPolicyField,
  SESSION_STREAM_HEARTBEAT_MS,
  SESSION_STREAM_LEASE_MS,
} from "#protocol/session-http.js";
import type { Answer } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import {
  buildBlobHttpResponse,
  isValidBlobId,
  normalizeAndSpillMessageContent,
  parseMultipartUpload,
  resolveAttachmentLimits,
  type FetchAttachmentOptions,
  type StoredBlobRecord,
} from "./attachments.js";
import { callerToSessionAuth, readLimitedJsonObject } from "./http-security.js";
import { getRuntimeBackend } from "./internal.js";
import type { EveRuntime } from "./types.js";

export type { FetchAttachmentOptions };

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_BUFFERED_TAIL_LINES = 512;
const MAX_BUFFERED_TAIL_BYTES = 2 * 1024 * 1024;

/** Authenticated caller identity returned by {@link FetchHandlerOptions.authorize}. */
export interface AuthorizedCaller {
  /** Stable principal identifier (for example user or tenant ID). */
  readonly id: string;
  /** Optional display name. */
  readonly name?: string;
  /** Optional application-specific attributes passed to `canAccessSession`. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** Optional host context passed alongside a Web `Request` to a {@link FetchHandler}. */
export interface FetchHandlerContext {
  /** Keeps detached turn execution alive after the HTTP response returns (for example Next.js `after()`). */
  readonly waitUntil?: (promise: Promise<unknown>) => void;
}

/** Standard Web Fetch handler serving the `/eve/v1/*` protocol. */
export type FetchHandler = (request: Request, ctx?: FetchHandlerContext) => Promise<Response>;

/** Input passed to {@link FetchHandlerOptions.beforeSend} before delivering a turn. */
export interface FetchBeforeSendInput {
  /** Target session ID receiving the turn. */
  readonly sessionId: string;
  /** Normalized user message content about to be delivered. */
  readonly message: MessageContent;
  /** Optional ephemeral client context notes supplied with the request. */
  readonly clientContext?: readonly string[];
  /** Optional durable per-turn metadata supplied with the request. */
  readonly metadata?: JsonObject;
}

/** Optional overrides returned by {@link FetchHandlerOptions.beforeSend}. */
export interface FetchBeforeSendResult {
  /** Replacement ephemeral client context notes for this turn. */
  readonly clientContext?: readonly string[];
  /** Replacement message content for this turn. */
  readonly message?: MessageContent;
  /** Replacement durable per-turn metadata for this turn. */
  readonly metadata?: JsonObject;
}

/** Per-session authorization check required alongside {@link FetchHandlerOptions.authorize}, or explicit `"any"` opt-in. Returning a `Response` serves it directly. */
export type SessionAccessPolicy =
  | "any"
  | ((
      sessionId: string,
      caller: AuthorizedCaller,
      request: Request,
    ) => Promise<boolean | Response> | boolean | Response);

/** Options accepted by {@link createFetchHandler}. Fail-closed: pass `authorize` + `canAccessSession`, or `public: true`. */
export type FetchHandlerOptions = {
  /** Optional upload byte, count, and blob-spill limits for file and image attachments. */
  readonly attachments?: FetchAttachmentOptions;
  /** Optional mount prefix stripped before matching `/eve/v1/...` (for example `"/api/agent"`). */
  readonly basePath?: string;
  /** Optional hook run before delivering a user turn; may reject with a `Response` or override `clientContext`, `message`, or `metadata`. */
  readonly beforeSend?: (
    input: FetchBeforeSendInput,
    caller: AuthorizedCaller | undefined,
    request: Request,
  ) => Promise<FetchBeforeSendResult | Response | void> | FetchBeforeSendResult | Response | void;
  /** Optional hook run after `POST /eve/v1/session` creates a session (at-least-once for caller-supplied `sessionId`s across instances/restarts); throwing ends server-generated sessions but leaves caller-supplied sessions intact. */
  readonly onSessionCreated?: (
    sessionId: string,
    caller: AuthorizedCaller | undefined,
    request: Request,
  ) => Promise<void> | void;
  /** Optional filter or transform applied to each child/descendant stream line (`null` drops the line). */
  readonly transformChildEvent?: (
    event: StoredLine,
    sessionId: string,
    caller: AuthorizedCaller | undefined,
  ) => StoredLine | null | undefined;
} & (
  | {
      /** Authenticates each incoming request. Returning `null` or `undefined` rejects with `401`. */
      readonly authorize: (
        request: Request,
      ) => Promise<AuthorizedCaller | null | undefined> | AuthorizedCaller | null | undefined;
      /** Per-session authorization check run after `authorize()` (returning `false` yields `403`, or a custom `Response` is returned directly), or `"any"` to explicitly allow all authenticated callers. */
      readonly canAccessSession: SessionAccessPolicy;
      readonly public?: never;
    }
  | {
      /** Explicitly allows unauthenticated requests (for local demos, tests, or browser-local handlers). */
      readonly public: true;
      readonly authorize?: never;
      readonly canAccessSession?: never;
    }
);

function resolveRoutePath(pathname: string, basePath?: string): string | undefined {
  if (basePath !== undefined && basePath.length > 0) {
    const normalized = basePath.replace(/\/+$/, "");
    if (pathname === normalized) return "/";
    if (!pathname.startsWith(`${normalized}/`)) return undefined;
    return pathname.slice(normalized.length);
  }
  const index = pathname.indexOf(`${EVE_ROUTE_PREFIX}/`);
  if (index >= 0) return pathname.slice(index);
  if (pathname.endsWith(EVE_ROUTE_PREFIX)) return EVE_ROUTE_PREFIX;
  return pathname;
}

function rootSessionIdOf(sessionId: string): string {
  const index = sessionId.indexOf(SUBAGENT_SESSION_MARKER);
  return index > 0 ? sessionId.slice(0, index) : sessionId;
}

function decodeSegment(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw);
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

async function readJsonBody(
  request: Request,
  maxBytes = MAX_BODY_BYTES,
): Promise<
  | { readonly ok: true; readonly body: Record<string, unknown> }
  | { readonly ok: false; readonly response: Response }
> {
  const parsed = await readLimitedJsonObject(request, maxBytes);
  if (!parsed.ok) return { ok: false, response: jsonError(parsed.status, parsed.error) };
  return parsed;
}

function parseStartIndex(raw: string | null): number | undefined {
  const parsed = parseStartIndexValue(raw);
  return parsed === undefined ? 0 : (parsed ?? undefined);
}

function routePrefixOf(url: URL, basePath?: string): string {
  if (basePath !== undefined && basePath.length > 0) {
    return basePath.replace(/\/+$/, "");
  }
  const prefixIndex = url.pathname.indexOf(`${EVE_ROUTE_PREFIX}/`);
  if (prefixIndex > 0) return url.pathname.slice(0, prefixIndex);
  if (url.pathname.endsWith(EVE_ROUTE_PREFIX)) {
    return url.pathname.slice(0, -EVE_ROUTE_PREFIX.length);
  }
  return "";
}

function deliveryBoundaryOf(
  line: StoredLine,
  deliveryId: string,
): "delivery-settled" | "session-ended" | undefined {
  if (!("facts" in line) || !Array.isArray(line.facts)) return undefined;
  let settled = false;
  for (const fact of line.facts) {
    if (fact === null || typeof fact !== "object") continue;
    const rec = fact as {
      readonly data?: { readonly deliveryId?: unknown };
      readonly type?: unknown;
    };
    if (rec.type === "session.ended") return "session-ended";
    if (rec.type === "delivery.settled" && rec.data?.deliveryId === deliveryId) settled = true;
  }
  return settled ? "delivery-settled" : undefined;
}

function parseAnswers(raw: unknown): readonly Answer[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: Answer[] = [];
  for (const item of raw) {
    if (item === null || typeof item !== "object") return undefined;
    const rec = item as Record<string, unknown>;
    if (typeof rec.interactionId !== "string" || rec.interactionId.length === 0) return undefined;
    out.push({
      interactionId: rec.interactionId,
      ...(typeof rec.optionId === "string" && { optionId: rec.optionId }),
      ...(typeof rec.text === "string" && { text: rec.text }),
    });
  }
  return out;
}

function parseDescendantTarget(rootSessionId: string, raw: string | null): string | undefined {
  if (raw === null || raw.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 8) return undefined;
  let target: string | undefined;
  for (const hop of parsed) {
    if (hop === null || typeof hop !== "object") return undefined;
    const sessionId = (hop as Record<string, unknown>).sessionId;
    if (
      typeof sessionId !== "string" ||
      !sessionId.startsWith(`${rootSessionId}${SUBAGENT_SESSION_MARKER}`)
    ) {
      return undefined;
    }
    target = sessionId;
  }
  return target;
}

/**
 * Creates a Web-standard Fetch handler serving eve's `/eve/v1/*` HTTP and v27 NDJSON
 * streaming protocol for an embedded {@link EveRuntime}.
 *
 * Fail-closed by default: requires either `authorize(request)` or explicit `public: true`.
 */
export function createFetchHandler(
  runtime: EveRuntime,
  options: FetchHandlerOptions,
): FetchHandler {
  if (
    options === undefined ||
    (options.public !== true && typeof options.authorize !== "function")
  ) {
    throw new Error(
      "createFetchHandler() is fail-closed by default: pass either authorize(request) or explicit public: true.",
    );
  }
  if (
    options.public !== true &&
    options.canAccessSession !== "any" &&
    typeof options.canAccessSession !== "function"
  ) {
    throw new Error(
      'createFetchHandler() requires canAccessSession when authorize is set: pass a (sessionId, caller, request) => boolean check or explicit canAccessSession: "any".',
    );
  }
  const backend = getRuntimeBackend(runtime);
  const attachmentLimits = resolveAttachmentLimits(options.attachments);
  const maxSessionJsonBytes =
    options.attachments?.maxTotalBytes !== undefined
      ? Math.ceil((attachmentLimits.maxTotalBytes * 4) / 3) + 64 * 1024
      : Math.max(MAX_BODY_BYTES, Math.ceil((attachmentLimits.maxTotalBytes * 4) / 3) + 64 * 1024);

  const blobRoutePrefix = (url: URL): string => routePrefixOf(url, options.basePath);

  const formatUploadedBlobs = (
    url: URL,
    sessionId: string,
    stored: readonly StoredBlobRecord[],
  ) => {
    const prefix = blobRoutePrefix(url);
    return stored.map((item) => ({
      blobId: item.blobId,
      bytes: item.bytes,
      ...(item.filename !== undefined && { filename: item.filename }),
      mediaType: item.mediaType,
      url: `${prefix}${EVE_ROUTE_PREFIX}/session/${encodeURIComponent(sessionId)}/blobs/${encodeURIComponent(item.blobId)}`,
    }));
  };

  const authenticateCaller = async (
    request: Request,
  ): Promise<
    | { readonly auth?: SessionAuthContext; readonly caller?: AuthorizedCaller; readonly ok: true }
    | { readonly ok: false; readonly response: Response }
  > => {
    if (options.public === true) return { ok: true };
    const caller = await options.authorize!(request);
    if (caller === null || caller === undefined) {
      return { ok: false, response: jsonError(401, "Unauthorized.") };
    }
    return { auth: callerToSessionAuth(caller), caller, ok: true };
  };

  const authorizeSessionAccess = async (
    request: Request,
    caller: AuthorizedCaller | undefined,
    sessionId: string,
  ): Promise<Response | undefined> => {
    if (options.public === true || caller === undefined || options.canAccessSession === "any") {
      return undefined;
    }
    const allowed = await options.canAccessSession(rootSessionIdOf(sessionId), caller, request);
    if (allowed instanceof Response) return allowed;
    return allowed ? undefined : jsonError(403, "Forbidden.");
  };

  const authorizeRequest = async (
    request: Request,
    sessionId?: string,
  ): Promise<
    | { readonly auth?: SessionAuthContext; readonly caller?: AuthorizedCaller; readonly ok: true }
    | { readonly ok: false; readonly response: Response }
  > => {
    const pre = await authenticateCaller(request);
    if (!pre.ok) return pre;
    if (sessionId !== undefined) {
      const denied = await authorizeSessionAccess(request, pre.caller, sessionId);
      if (denied !== undefined) return { ok: false, response: denied };
    }
    return { auth: pre.auth, caller: pre.caller, ok: true };
  };

  const checkAccess = async (
    request: Request,
    sessionId?: string,
  ): Promise<Response | undefined> => {
    const res = await authorizeRequest(request, sessionId);
    return res.ok ? undefined : res.response;
  };

  const parseTurnMetadata = (
    raw: unknown,
  ):
    | { readonly ok: true; readonly value: JsonObject | undefined }
    | { readonly ok: false; readonly response: Response } => {
    const parsed = parseTurnMetadataValue(raw);
    return parsed.ok ? parsed : { ok: false, response: jsonError(400, parsed.error) };
  };

  const parseClientContextBody = (raw: unknown): readonly string[] | undefined => {
    if (typeof raw === "string") return raw.length > 0 ? [raw] : undefined;
    if (Array.isArray(raw) && raw.every((entry) => typeof entry === "string")) {
      return raw.length > 0 ? raw : undefined;
    }
    return undefined;
  };

  const MAX_TRACKED_EMPTY_SESSIONS = 4096;
  const createdEmptySessions = new Set<string>();
  const trackEmptySession = (sid: string): void => {
    createdEmptySessions.delete(sid);
    createdEmptySessions.add(sid);
    if (createdEmptySessions.size > MAX_TRACKED_EMPTY_SESSIONS) {
      const oldest = createdEmptySessions.values().next().value;
      if (oldest !== undefined) createdEmptySessions.delete(oldest);
    }
  };
  const sessionExists = async (sid: string): Promise<boolean> => {
    if (createdEmptySessions.has(sid)) return true;
    for await (const _line of backend.streamLines(sid, { follow: false, startIndex: 0 })) {
      return true;
    }
    return false;
  };

  const runOnSessionCreated = async (
    sid: string,
    caller: AuthorizedCaller | undefined,
    request: Request,
    ctx: FetchHandlerContext | undefined,
    existedBefore = false,
    cleanupOnError = true,
  ): Promise<void> => {
    if (options.onSessionCreated === undefined || existedBefore) return;
    try {
      await options.onSessionCreated(sid, caller, request);
    } catch (error) {
      if (cleanupOnError) {
        await runtime
          .session(sid)
          .end({ waitUntil: ctx?.waitUntil })
          .catch(() => undefined);
      }
      throw error;
    }
  };

  const runBeforeSend = async (
    input: FetchBeforeSendInput,
    caller: AuthorizedCaller | undefined,
    request: Request,
  ): Promise<
    | { readonly ok: true; readonly value: FetchBeforeSendInput }
    | { readonly ok: false; readonly response: Response }
  > => {
    if (options.beforeSend === undefined) return { ok: true, value: input };
    const result = await options.beforeSend(input, caller, request);
    if (result instanceof Response) return { ok: false, response: result };
    if (result === undefined) return { ok: true, value: input };
    return {
      ok: true,
      value: {
        ...input,
        ...(result.clientContext !== undefined && { clientContext: result.clientContext }),
        ...(result.message !== undefined && { message: result.message }),
        ...(result.metadata !== undefined && { metadata: result.metadata }),
      },
    };
  };

  const streamResponse = async (
    request: Request,
    targetSessionId: string,
    url: URL,
    extraHeaders: Record<string, string> = {},
    streamOptions?: {
      readonly caller?: AuthorizedCaller;
      readonly follow?: boolean;
      readonly isChildStream?: boolean;
      readonly startIndex?: number;
      readonly stopAfterDeliveryId?: string;
    },
  ): Promise<Response> => {
    const startIndex =
      streamOptions?.startIndex ?? parseStartIndex(url.searchParams.get("startIndex"));
    if (startIndex === undefined) {
      return jsonError(400, "Invalid startIndex query parameter.");
    }
    const follow = streamOptions?.follow ?? parseFollowParam(url);
    const stopAfterDeliveryId = streamOptions?.stopAfterDeliveryId;
    const isChild =
      streamOptions?.isChildStream === true || targetSessionId !== rootSessionIdOf(targetSessionId);
    const childTransform = isChild ? options.transformChildEvent : undefined;
    const transformLine = (line: StoredLine): StoredLine | null => {
      if (childTransform === undefined) return line;
      const out = childTransform(line, targetSessionId, streamOptions?.caller);
      return out === undefined ? line : out;
    };
    const wantsTail =
      stopAfterDeliveryId === undefined &&
      (parseIncludeTailIndexParam(url) || !follow || startIndex < 0);

    const headers: Record<string, string> = {
      "cache-control": "no-store",
      "content-type": EVE_MESSAGE_STREAM_CONTENT_TYPE,
      "x-accel-buffering": "no",
      [EVE_SESSION_ID_HEADER]: targetSessionId,
      [EVE_STREAM_FORMAT_HEADER]: EVE_MESSAGE_STREAM_FORMAT,
      [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
      ...extraHeaders,
    };
    headers["access-control-expose-headers"] = mergeExposeHeaders(
      extraHeaders["access-control-expose-headers"],
      EVE_DELIVERY_ID_HEADER,
      EVE_SESSION_ID_HEADER,
      EVE_STREAM_TAIL_INDEX_HEADER,
    );

    type TailLine = { readonly bytes: Uint8Array; readonly seq: number };
    let effectiveStartIndex = startIndex;
    let bufferedTail: TailLine[] | undefined;
    let tailCount = 0;
    if (wantsTail) {
      const record = await backend.readRecord(targetSessionId);
      const knownNextLineSeq = record?.nextLineSeq;
      if (knownNextLineSeq !== undefined) {
        tailCount = knownNextLineSeq;
        if (startIndex < 0) effectiveStartIndex = Math.max(0, tailCount + startIndex);
        if (!follow && tailCount <= effectiveStartIndex) bufferedTail = [];
      }
      const shouldScan =
        knownNextLineSeq === undefined ||
        (!follow &&
          tailCount > effectiveStartIndex &&
          tailCount - effectiveStartIndex <= MAX_BUFFERED_TAIL_LINES);
      if (shouldScan) {
        const scanStart = knownNextLineSeq !== undefined ? effectiveStartIndex : 0;
        const keepWindow =
          knownNextLineSeq === undefined && startIndex < 0 ? -startIndex : undefined;
        bufferedTail =
          keepWindow !== undefined && keepWindow > MAX_BUFFERED_TAIL_LINES ? undefined : [];
        let bufferedBytes = 0;
        for await (const { line, seq } of backend.streamLines(targetSessionId, {
          follow: false,
          signal: request.signal,
          startIndex: scanStart,
        })) {
          if (isLiveProgress(line)) continue;
          tailCount = Math.max(tailCount, seq + 1);
          if (bufferedTail === undefined || seq < scanStart) continue;
          if (knownNextLineSeq === undefined && seq < startIndex) continue;
          const transformed = transformLine(line);
          if (transformed === null) continue;
          const bytes = emitNdjsonFrame(transformed);
          bufferedTail.push({ bytes, seq });
          bufferedBytes += bytes.byteLength;
          if (keepWindow !== undefined && bufferedTail.length > keepWindow) {
            bufferedBytes -= bufferedTail.shift()!.bytes.byteLength;
          }
          if (
            bufferedTail.length > MAX_BUFFERED_TAIL_LINES ||
            bufferedBytes > MAX_BUFFERED_TAIL_BYTES
          ) {
            bufferedTail = undefined;
          }
        }
        if (knownNextLineSeq === undefined && startIndex < 0) {
          effectiveStartIndex = Math.max(0, tailCount + startIndex);
        }
      }
      headers[EVE_STREAM_TAIL_INDEX_HEADER] = String(tailCount - 1);
    }

    const abort = new AbortController();
    const onRequestAbort = () => abort.abort(request.signal.reason);
    request.signal.addEventListener("abort", onRequestAbort, { once: true });
    if (request.signal.aborted) abort.abort(request.signal.reason);

    let expectedSeq = effectiveStartIndex;
    let maxConsumedSeq = effectiveStartIndex - 1;
    const advanceConsumedSeq = (seq: number) => {
      if (seq > maxConsumedSeq) maxConsumedSeq = seq;
    };
    const emitSeqLine = (
      controller: ReadableStreamDefaultController<Uint8Array>,
      seq: number,
      bytes: Uint8Array,
      liveProgress: boolean,
    ) => {
      if (!liveProgress) advanceConsumedSeq(seq);
      if (seq > expectedSeq) {
        controller.enqueue(emitNdjsonFrame({ $eve: "position", next: seq }));
      }
      if (!liveProgress) expectedSeq = seq + 1;
      controller.enqueue(bytes);
    };
    const iterable: AsyncIterable<TailLine | { readonly line: StoredLine; readonly seq: number }> =
      bufferedTail !== undefined
        ? {
            async *[Symbol.asyncIterator]() {
              for (const entry of bufferedTail) {
                if (abort.signal.aborted) return;
                if (entry.seq >= effectiveStartIndex) yield entry;
              }
              if (abort.signal.aborted) return;
              advanceConsumedSeq(tailCount - 1);
              if (!follow) return;
              yield* backend.streamLines(targetSessionId, {
                follow: true,
                signal: abort.signal,
                startIndex: Math.max(effectiveStartIndex, tailCount),
              });
            },
          }
        : backend.streamLines(targetSessionId, {
            follow,
            signal: abort.signal,
            startIndex: effectiveStartIndex,
          });
    const iterator = iterable[Symbol.asyncIterator]();
    const flushTrailingPosition = (controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (maxConsumedSeq + 1 > expectedSeq) {
        expectedSeq = maxConsumedSeq + 1;
        controller.enqueue(emitNdjsonFrame({ $eve: "position", next: expectedSeq }));
      }
    };
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    let leaseTimer: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const clearTimers = () => {
      if (heartbeatTimer !== undefined) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = undefined;
      }
      if (leaseTimer !== undefined) {
        clearTimeout(leaseTimer);
        leaseTimer = undefined;
      }
    };

    const cleanup = () => {
      closed = true;
      clearTimers();
      request.signal.removeEventListener("abort", onRequestAbort);
    };

    const scheduleHeartbeat = (controller: ReadableStreamDefaultController<Uint8Array>) => {
      if (closed || !follow) return;
      if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer);
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = undefined;
        if (closed || abort.signal.aborted) return;
        try {
          controller.enqueue(emitNdjsonFrame(HEARTBEAT_RECORD));
          scheduleHeartbeat(controller);
        } catch {
          cleanup();
        }
      }, SESSION_STREAM_HEARTBEAT_MS);
      heartbeatTimer.unref?.();
    };

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(emitNdjsonFrame(HEARTBEAT_RECORD));
        if (follow) {
          scheduleHeartbeat(controller);
          leaseTimer = setTimeout(() => {
            leaseTimer = undefined;
            if (closed || abort.signal.aborted) return;
            cleanup();
            abort.abort();
            void iterator.return?.().catch(() => undefined);
            try {
              flushTrailingPosition(controller);
              controller.enqueue(emitNdjsonFrame(LEASE_ENDED_RECORD));
              controller.close();
            } catch {
              return;
            }
          }, SESSION_STREAM_LEASE_MS);
          leaseTimer.unref?.();
        }
      },
      async pull(controller) {
        if (closed) return;
        try {
          while (!closed) {
            const next = await iterator.next();
            if (closed) return;
            if (next.done) {
              cleanup();
              if (!abort.signal.aborted) {
                flushTrailingPosition(controller);
                controller.enqueue(emitNdjsonFrame(STREAM_ENDED_RECORD));
              }
              controller.close();
              return;
            }
            const entry = next.value;
            let emitted = false;
            if ("bytes" in entry) {
              emitSeqLine(controller, entry.seq, entry.bytes, false);
              emitted = true;
            } else {
              const liveProgress = isLiveProgress(entry.line);
              const transformed = transformLine(entry.line);
              if (transformed !== null) {
                emitSeqLine(controller, entry.seq, emitNdjsonFrame(transformed), liveProgress);
                emitted = true;
              } else if (!liveProgress) {
                advanceConsumedSeq(entry.seq);
              }
            }
            if (stopAfterDeliveryId !== undefined && "line" in entry) {
              const boundary = deliveryBoundaryOf(entry.line, stopAfterDeliveryId);
              if (boundary !== undefined) {
                cleanup();
                abort.abort();
                void iterator.return?.().catch(() => undefined);
                flushTrailingPosition(controller);
                controller.enqueue(
                  emitNdjsonFrame(
                    boundary === "session-ended" ? STREAM_ENDED_RECORD : LEASE_ENDED_RECORD,
                  ),
                );
                controller.close();
                return;
              }
            }
            if (emitted) {
              scheduleHeartbeat(controller);
              return;
            }
          }
        } catch (error) {
          if (closed) return;
          cleanup();
          if (abort.signal.aborted) controller.close();
          else controller.error(error);
        }
      },
      async cancel() {
        cleanup();
        abort.abort();
        await iterator.return?.().catch(() => undefined);
      },
    });

    return new Response(body, { headers, status: 200 });
  };

  const acceptedTurn = (
    url: URL,
    responseSessionId: string,
    deliveryId: string,
    blobs: readonly StoredBlobRecord[] = [],
  ) =>
    Response.json(
      {
        ...(blobs.length > 0 && {
          blobs: formatUploadedBlobs(url, responseSessionId, blobs),
        }),
        deliveryId,
        ok: true,
        sessionId: responseSessionId,
      },
      {
        headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: responseSessionId },
        status: 202,
      },
    );

  const canReadSessionHistory = async (
    request: Request,
    url: URL,
    caller: AuthorizedCaller | undefined,
    targetSessionId: string,
  ): Promise<boolean> => {
    if (options.public === true || caller === undefined) {
      return true;
    }
    const streamUrl = new URL(url);
    const prefix = routePrefixOf(url, options.basePath);
    streamUrl.pathname = `${prefix}${EVE_ROUTE_PREFIX}/session/${encodeURIComponent(targetSessionId)}/stream`;
    const readRequest = new Request(streamUrl, {
      headers: request.headers,
      method: "GET",
    });
    return (await authorizeRequest(readRequest, targetSessionId)).ok;
  };

  const postTurnResponse = async (
    request: Request,
    url: URL,
    caller: AuthorizedCaller | undefined,
    responseSessionId: string,
    blobs: readonly StoredBlobRecord[],
    dispatch: () => Promise<{ readonly deliveryId: string; readonly sessionId: string }>,
  ): Promise<Response> => {
    const wantsStream =
      acceptsNdjsonStream(request) &&
      blobs.length === 0 &&
      (await canReadSessionHistory(request, url, caller, responseSessionId));
    const hasExplicitStartIndex =
      request.headers.has(EVE_STREAM_START_INDEX_HEADER) || url.searchParams.has("startIndex");
    const streamStartIndex =
      wantsStream && hasExplicitStartIndex ? parsePostStartIndex(request, url) : undefined;
    if (wantsStream && hasExplicitStartIndex && streamStartIndex === undefined) {
      return jsonError(400, "Invalid startIndex parameter.");
    }
    const delivery = await dispatch();
    if (wantsStream && hasExplicitStartIndex && delivery.sessionId === responseSessionId) {
      return await streamResponse(
        request,
        responseSessionId,
        url,
        { [EVE_DELIVERY_ID_HEADER]: delivery.deliveryId },
        {
          caller,
          follow: true,
          startIndex: streamStartIndex,
          stopAfterDeliveryId: delivery.deliveryId,
        },
      );
    }
    return acceptedTurn(url, responseSessionId, delivery.deliveryId, blobs);
  };

  const captureCallbackBaseUrl = (url: URL, sessionId: string): void => {
    if (backend.setCallbackBaseUrl === undefined) return;
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    backend.setCallbackBaseUrl(`${url.origin}${routePrefixOf(url, options.basePath)}`, sessionId);
  };

  return async (request: Request, ctx?: FetchHandlerContext): Promise<Response> => {
    const url = new URL(request.url, "http://localhost");
    const route = resolveRoutePath(url.pathname, options.basePath);
    if (route === undefined) return jsonError(404, "Not found.");

    const method = request.method.toUpperCase();

    if (
      (method === "GET" || method === "POST") &&
      route.startsWith(`${EVE_ROUTE_PREFIX}/connections/`)
    ) {
      const parsedCallback = parseEveConnectionCallbackRoutePath(route);
      if (parsedCallback !== undefined) {
        if (backend.handleAuthorizationCallback === undefined) {
          return jsonError(404, "Connection callback not pending.");
        }
        return await backend.handleAuthorizationCallback(request, parsedCallback, ctx);
      }
    }

    if (method === "GET" && route === `${EVE_ROUTE_PREFIX}/health`) {
      const denied = await checkAccess(request);
      if (denied !== undefined) return denied;
      const info = await backend.info();
      return Response.json(
        { ok: true, status: "ready", workflowId: info.agentId },
        { headers: { "cache-control": "no-store" }, status: 200 },
      );
    }

    if (method === "GET" && route === `${EVE_ROUTE_PREFIX}/info`) {
      const denied = await checkAccess(request);
      if (denied !== undefined) return denied;
      const info = await backend.info();
      return Response.json(
        {
          agentId: info.agentId,
          ...(info.agentName !== undefined && { agentName: info.agentName }),
          ok: true,
          protocolVersion: Number(EVE_MESSAGE_STREAM_VERSION),
        },
        { headers: { "cache-control": "no-store" }, status: 200 },
      );
    }

    if (method === "POST" && route === `${EVE_ROUTE_PREFIX}/session`) {
      const preAuth = await authenticateCaller(request);
      if (!preAuth.ok) return preAuth.response;
      if (isMultipartRequest(request)) {
        const parsedMulti = await parseMultipartUpload({
          blobs: backend.blobs,
          limits: attachmentLimits,
          request,
          async resolveSessionId(requestedId) {
            const sid = requestedId ?? `session_${crypto.randomUUID()}`;
            const denied = await authorizeSessionAccess(request, preAuth.caller, sid);
            if (denied !== undefined) return { ok: false, response: denied };
            return { ok: true, sessionId: sid };
          },
        });
        if (!parsedMulti.ok) return parsedMulti.response;
        const sid = parsedMulti.sessionId;
        const existedBefore =
          options.onSessionCreated !== undefined && parsedMulti.payload.sessionId !== undefined
            ? await sessionExists(sid)
            : false;
        captureCallbackBaseUrl(url, sid);
        if (parsedMulti.payload.messageParts.length === 0) {
          await backend.prewarm(sid);
          await runOnSessionCreated(
            sid,
            preAuth.caller,
            request,
            ctx,
            existedBefore,
            parsedMulti.payload.sessionId === undefined,
          );
          trackEmptySession(sid);
          return Response.json(
            { ok: true, sessionId: sid },
            {
              headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: sid },
              status: 200,
            },
          );
        }
        const before = await runBeforeSend(
          { message: parsedMulti.payload.messageParts, sessionId: sid },
          preAuth.caller,
          request,
        );
        if (!before.ok) return before.response;
        await runOnSessionCreated(
          sid,
          preAuth.caller,
          request,
          ctx,
          existedBefore,
          parsedMulti.payload.sessionId === undefined,
        );
        const delivery = await runtime.session(sid).send(before.value.message, {
          ...(preAuth.auth !== undefined && { auth: preAuth.auth }),
          ...(before.value.clientContext !== undefined && {
            clientContext: before.value.clientContext,
          }),
          deliveryId: parsedMulti.payload.deliveryId,
          ...(before.value.metadata !== undefined && { metadata: before.value.metadata }),
          outputSchema: parsedMulti.payload.outputSchema,
          turnPolicy: parsedMulti.payload.turnPolicy,
          waitUntil: ctx?.waitUntil,
        });
        trackEmptySession(delivery.sessionId);
        return acceptedTurn(
          url,
          delivery.sessionId,
          delivery.deliveryId,
          parsedMulti.payload.storedBlobs,
        );
      }

      const parsed = await readJsonBody(request, maxSessionJsonBytes);
      if (!parsed.ok) return parsed.response;
      const callerSuppliedSessionId =
        typeof parsed.body.sessionId === "string" && parsed.body.sessionId.length > 0;
      const requestedId = callerSuppliedSessionId
        ? (parsed.body.sessionId as string)
        : `session_${crypto.randomUUID()}`;
      const denied = await authorizeSessionAccess(request, preAuth.caller, requestedId);
      if (denied !== undefined) return denied;
      const existedBefore =
        options.onSessionCreated !== undefined && callerSuppliedSessionId
          ? await sessionExists(requestedId)
          : false;
      captureCallbackBaseUrl(url, requestedId);

      if (parsed.body.message === undefined) {
        await backend.prewarm(requestedId);
        await runOnSessionCreated(
          requestedId,
          preAuth.caller,
          request,
          ctx,
          existedBefore,
          !callerSuppliedSessionId,
        );
        trackEmptySession(requestedId);
        return Response.json(
          { ok: true, sessionId: requestedId },
          {
            headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: requestedId },
            status: 200,
          },
        );
      }
      const parsedOutputSchema = parseOutputSchemaField(parsed.body.outputSchema);
      if (parsedOutputSchema instanceof Response) return parsedOutputSchema;
      const parsedTurnPolicy = parseTurnPolicyField(parsed.body.turnPolicy);
      if (parsedTurnPolicy instanceof Response) return parsedTurnPolicy;
      const parsedMeta = parseTurnMetadata(parsed.body.metadata);
      if (!parsedMeta.ok) return parsedMeta.response;
      const normalized = await normalizeAndSpillMessageContent({
        blobs: backend.blobs,
        limits: attachmentLimits,
        raw: parsed.body.message,
        sessionId: requestedId,
      });
      if (!normalized.ok) return jsonError(normalized.status, normalized.error);
      const bodyClientContext = parseClientContextBody(parsed.body.clientContext);
      const before = await runBeforeSend(
        {
          ...(bodyClientContext !== undefined && { clientContext: bodyClientContext }),
          message: normalized.message,
          ...(parsedMeta.value !== undefined && { metadata: parsedMeta.value }),
          sessionId: requestedId,
        },
        preAuth.caller,
        request,
      );
      if (!before.ok) return before.response;
      const deliveryId =
        typeof parsed.body.deliveryId === "string" && parsed.body.deliveryId.length > 0
          ? parsed.body.deliveryId
          : undefined;
      return await postTurnResponse(
        request,
        url,
        preAuth.caller,
        requestedId,
        normalized.blobs,
        async () => {
          await runOnSessionCreated(
            requestedId,
            preAuth.caller,
            request,
            ctx,
            existedBefore,
            !callerSuppliedSessionId,
          );
          const delivery = await runtime.session(requestedId).send(before.value.message, {
            ...(preAuth.auth !== undefined && { auth: preAuth.auth }),
            ...(before.value.clientContext !== undefined && {
              clientContext: before.value.clientContext,
            }),
            deliveryId,
            ...(before.value.metadata !== undefined && { metadata: before.value.metadata }),
            outputSchema: parsedOutputSchema,
            turnPolicy: parsedTurnPolicy,
            waitUntil: ctx?.waitUntil,
          });
          trackEmptySession(delivery.sessionId);
          return delivery;
        },
      );
    }

    const sessionPrefix = `${EVE_ROUTE_PREFIX}/session/`;
    if (!route.startsWith(sessionPrefix)) return jsonError(404, "Not found.");
    const rest = route.slice(sessionPrefix.length);
    const segments = rest.split("/");
    const sessionId = decodeSegment(segments[0] ?? "");
    if (sessionId === undefined) return jsonError(400, "Invalid session ID.");

    if (segments.length === 1) {
      const authResult = await authorizeRequest(request, sessionId);
      if (!authResult.ok) return authResult.response;
      if (method === "DELETE") {
        const delivery = await runtime.session(sessionId).end({ waitUntil: ctx?.waitUntil });
        return acceptedTurn(url, sessionId, delivery.deliveryId);
      }
      if (method !== "POST") return jsonError(405, "Method not allowed.");
      captureCallbackBaseUrl(url, sessionId);
      if (isMultipartRequest(request)) {
        const parsedMulti = await parseMultipartUpload({
          allowAnswers: true,
          blobs: backend.blobs,
          limits: attachmentLimits,
          request,
          resolveSessionId: async () => ({ ok: true, sessionId }),
        });
        if (!parsedMulti.ok) return parsedMulti.response;
        const answers = parseAnswers(parsedMulti.payload.answersRaw);
        if (answers !== undefined && parsedMulti.payload.messageParts.length > 0) {
          return jsonError(400, "'message' and 'answers' are mutually exclusive.");
        }
        if (answers !== undefined) {
          const delivery = await runtime.session(sessionId).respond(answers, {
            ...(authResult.auth !== undefined && { auth: authResult.auth }),
            deliveryId: parsedMulti.payload.deliveryId,
            outputSchema: parsedMulti.payload.outputSchema,
            waitUntil: ctx?.waitUntil,
          });
          return acceptedTurn(url, sessionId, delivery.deliveryId);
        }
        if (parsedMulti.payload.messageParts.length === 0) {
          return jsonError(400, "A session turn requires a non-empty message, file, or answers.");
        }
        const before = await runBeforeSend(
          { message: parsedMulti.payload.messageParts, sessionId },
          authResult.caller,
          request,
        );
        if (!before.ok) return before.response;
        const delivery = await runtime.session(sessionId).send(before.value.message, {
          ...(authResult.auth !== undefined && { auth: authResult.auth }),
          ...(before.value.clientContext !== undefined && {
            clientContext: before.value.clientContext,
          }),
          deliveryId: parsedMulti.payload.deliveryId,
          ...(before.value.metadata !== undefined && { metadata: before.value.metadata }),
          outputSchema: parsedMulti.payload.outputSchema,
          turnPolicy: parsedMulti.payload.turnPolicy,
          waitUntil: ctx?.waitUntil,
        });
        return acceptedTurn(url, sessionId, delivery.deliveryId, parsedMulti.payload.storedBlobs);
      }

      const parsed = await readJsonBody(request, maxSessionJsonBytes);
      if (!parsed.ok) return parsed.response;
      if (Object.keys(parsed.body).length === 0) {
        await backend.prewarm(sessionId);
        return Response.json(
          { ok: true, status: "ready" },
          {
            headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: sessionId },
            status: 200,
          },
        );
      }
      const parsedOutputSchema = parseOutputSchemaField(parsed.body.outputSchema);
      if (parsedOutputSchema instanceof Response) return parsedOutputSchema;
      const parsedTurnPolicy = parseTurnPolicyField(parsed.body.turnPolicy);
      if (parsedTurnPolicy instanceof Response) return parsedTurnPolicy;
      const deliveryId =
        typeof parsed.body.deliveryId === "string" && parsed.body.deliveryId.length > 0
          ? parsed.body.deliveryId
          : undefined;
      const answers = parseAnswers(parsed.body.answers);
      const hasMessage =
        parsed.body.message !== undefined &&
        parsed.body.message !== "" &&
        !(Array.isArray(parsed.body.message) && parsed.body.message.length === 0);
      if (answers !== undefined && hasMessage) {
        return jsonError(400, "'message' and 'answers' are mutually exclusive.");
      }
      if (answers !== undefined) {
        return await postTurnResponse(request, url, authResult.caller, sessionId, [], () =>
          runtime.session(sessionId).respond(answers, {
            ...(authResult.auth !== undefined && { auth: authResult.auth }),
            deliveryId,
            outputSchema: parsedOutputSchema,
            waitUntil: ctx?.waitUntil,
          }),
        );
      }
      if (parsed.body.message === undefined) {
        return jsonError(400, "A session turn requires a non-empty message or answers.");
      }
      const parsedMeta = parseTurnMetadata(parsed.body.metadata);
      if (!parsedMeta.ok) return parsedMeta.response;
      const normalized = await normalizeAndSpillMessageContent({
        blobs: backend.blobs,
        limits: attachmentLimits,
        raw: parsed.body.message,
        sessionId,
      });
      if (!normalized.ok) return jsonError(normalized.status, normalized.error);
      const bodyClientContext = parseClientContextBody(parsed.body.clientContext);
      const before = await runBeforeSend(
        {
          ...(bodyClientContext !== undefined && { clientContext: bodyClientContext }),
          message: normalized.message,
          ...(parsedMeta.value !== undefined && { metadata: parsedMeta.value }),
          sessionId,
        },
        authResult.caller,
        request,
      );
      if (!before.ok) return before.response;
      return await postTurnResponse(
        request,
        url,
        authResult.caller,
        sessionId,
        normalized.blobs,
        () =>
          runtime.session(sessionId).send(before.value.message, {
            ...(authResult.auth !== undefined && { auth: authResult.auth }),
            ...(before.value.clientContext !== undefined && {
              clientContext: before.value.clientContext,
            }),
            deliveryId,
            ...(before.value.metadata !== undefined && { metadata: before.value.metadata }),
            outputSchema: parsedOutputSchema,
            turnPolicy: parsedTurnPolicy,
            waitUntil: ctx?.waitUntil,
          }),
      );
    }

    if (segments.length === 2) {
      const action = segments[1];
      const authResult = await authorizeRequest(request, sessionId);
      if (!authResult.ok) return authResult.response;
      if (method === "GET" && action === "stream") {
        return await streamResponse(request, sessionId, url, {}, { caller: authResult.caller });
      }
      if (method !== "POST") return jsonError(405, "Method not allowed.");
      if (action === "cancel") {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        const { turnId } = parsed.body;
        if (turnId != null && (typeof turnId !== "string" || turnId.length === 0)) {
          return jsonError(400, "turnId must be a non-empty string or null.");
        }
        const delivery = await runtime.session(sessionId).cancel({
          turnId,
          waitUntil: ctx?.waitUntil,
        });
        return Response.json(
          { deliveryId: delivery.deliveryId, ok: true, sessionId },
          { headers: { "cache-control": "no-store" }, status: 202 },
        );
      }
      if (action === "compact" || action === "clear" || action === "end") {
        const delivery = await runtime.session(sessionId)[action]({ waitUntil: ctx?.waitUntil });
        return Response.json(
          { deliveryId: delivery.deliveryId, ok: true, sessionId },
          { headers: { "cache-control": "no-store" }, status: 202 },
        );
      }
      return jsonError(404, "Not found.");
    }

    if (segments.length === 3 && method === "GET" && segments[1] === "blobs") {
      const denied = await checkAccess(request, sessionId);
      if (denied !== undefined) return denied;
      const blobId = decodeSegment(segments[2] ?? "");
      if (blobId === undefined || !isValidBlobId(blobId)) {
        return jsonError(400, "Invalid blob ID.");
      }
      if (backend.blobs === undefined) return jsonError(404, "Blob not found.");
      const loaded = await backend.blobs.get({ blobId, sessionId });
      if (loaded === undefined) return jsonError(404, "Blob not found.");
      return buildBlobHttpResponse(loaded.bytes, loaded.record);
    }

    if (
      segments.length === 3 &&
      method === "GET" &&
      segments[1] === "descendants" &&
      segments[2] === "stream"
    ) {
      const authResult = await authorizeRequest(request, sessionId);
      if (!authResult.ok) return authResult.response;
      const targetSessionId = parseDescendantTarget(sessionId, url.searchParams.get("children"));
      if (targetSessionId === undefined) {
        return jsonError(403, "Descendant stream does not belong to this session.");
      }
      return await streamResponse(
        request,
        targetSessionId,
        url,
        {
          [EVE_OBSERVATION_KEY_HEADER]: localObservationKey(targetSessionId),
        },
        { caller: authResult.caller, isChildStream: true },
      );
    }

    return jsonError(404, "Not found.");
  };
}
