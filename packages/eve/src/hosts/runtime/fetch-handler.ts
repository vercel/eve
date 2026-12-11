import { SUBAGENT_SESSION_MARKER } from "#embed/core-subagents.js";
import { EVE_OBSERVATION_KEY_HEADER } from "#protocol/descendant-observation.js";
import { EVE_ROUTE_PREFIX, parseEveConnectionCallbackRoutePath } from "#protocol/routes.js";
import {
  HEARTBEAT_RECORD,
  LEASE_ENDED_RECORD,
  STREAM_ENDED_RECORD,
  type StoredLine,
} from "#protocol/session-events/envelope.js";
import {
  EVE_DELIVERY_ID_HEADER,
  EVE_MESSAGE_STREAM_CONTENT_TYPE,
  EVE_MESSAGE_STREAM_FORMAT,
  EVE_MESSAGE_STREAM_VERSION,
  EVE_SESSION_ID_HEADER,
  EVE_STREAM_FORMAT_HEADER,
  EVE_STREAM_START_INDEX_HEADER,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
} from "#protocol/session-http.js";
import type { Answer } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { SessionAuthContext } from "#shared/session-types.js";
import type { TurnMode } from "#channel/types.js";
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
const SESSION_STREAM_HEARTBEAT_MS = 10_000;
const SESSION_STREAM_LEASE_MS = 60_000;
const utf8 = new TextEncoder();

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

/** Per-session authorization check required alongside {@link FetchHandlerOptions.authorize}, or explicit `"any"` opt-in. */
export type SessionAccessPolicy =
  | "any"
  | ((sessionId: string, caller: AuthorizedCaller, request: Request) => Promise<boolean> | boolean);

/** Options accepted by {@link createFetchHandler}. Fail-closed: pass `authorize` + `canAccessSession`, or `public: true`. */
export type FetchHandlerOptions = {
  /** Optional upload byte, count, and blob-spill limits for file and image attachments. */
  readonly attachments?: FetchAttachmentOptions;
  /** Optional mount prefix stripped before matching `/eve/v1/...` (for example `"/api/agent"`). */
  readonly basePath?: string;
} & (
  | {
      /** Authenticates each incoming request. Returning `null` or `undefined` rejects with `401`. */
      readonly authorize: (
        request: Request,
      ) => Promise<AuthorizedCaller | null | undefined> | AuthorizedCaller | null | undefined;
      /** Per-session authorization check run after `authorize()` (returning `false` yields `403`), or `"any"` to explicitly allow all authenticated callers. */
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

function jsonError(status: number, error: string): Response {
  return Response.json({ error, ok: false }, { headers: { "cache-control": "no-store" }, status });
}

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

function isMultipartRequest(request: Request): boolean {
  return (request.headers.get("content-type") ?? "")
    .toLowerCase()
    .startsWith("multipart/form-data");
}

function parseStartIndex(raw: string | null): number | undefined {
  if (raw === null || raw.length === 0) return 0;
  const num = Number(raw);
  return Number.isSafeInteger(num) ? num : undefined;
}

function acceptsNdjsonStream(request: Request): boolean {
  return (request.headers.get("accept") ?? "").toLowerCase().includes("application/x-ndjson");
}

function parsePostStartIndex(request: Request, url: URL): number | undefined {
  const raw =
    request.headers.get(EVE_STREAM_START_INDEX_HEADER) ?? url.searchParams.get("startIndex");
  const parsed = parseStartIndex(raw);
  return parsed !== undefined && parsed >= 0 ? parsed : undefined;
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

  const blobRoutePrefix = (url: URL): string => {
    if (options.basePath !== undefined && options.basePath.length > 0) {
      return options.basePath.replace(/\/+$/, "");
    }
    const prefixIndex = url.pathname.indexOf(`${EVE_ROUTE_PREFIX}/`);
    if (prefixIndex > 0) return url.pathname.slice(0, prefixIndex);
    if (url.pathname.endsWith(EVE_ROUTE_PREFIX)) {
      return url.pathname.slice(0, -EVE_ROUTE_PREFIX.length);
    }
    return "";
  };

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
    return allowed ? undefined : jsonError(403, "Forbidden.");
  };

  const authorizeRequest = async (
    request: Request,
    sessionId?: string,
  ): Promise<
    | { readonly auth?: SessionAuthContext; readonly ok: true }
    | { readonly ok: false; readonly response: Response }
  > => {
    const pre = await authenticateCaller(request);
    if (!pre.ok) return pre;
    if (sessionId !== undefined) {
      const denied = await authorizeSessionAccess(request, pre.caller, sessionId);
      if (denied !== undefined) return { ok: false, response: denied };
    }
    return { auth: pre.auth, ok: true };
  };

  const checkAccess = async (
    request: Request,
    sessionId?: string,
  ): Promise<Response | undefined> => {
    const res = await authorizeRequest(request, sessionId);
    return res.ok ? undefined : res.response;
  };

  const streamResponse = async (
    request: Request,
    targetSessionId: string,
    url: URL,
    extraHeaders: Record<string, string> = {},
    streamOptions?: {
      readonly follow?: boolean;
      readonly startIndex?: number;
      readonly stopAfterDeliveryId?: string;
    },
  ): Promise<Response> => {
    const startIndex =
      streamOptions?.startIndex ?? parseStartIndex(url.searchParams.get("startIndex"));
    if (startIndex === undefined) {
      return jsonError(400, "Invalid startIndex query parameter.");
    }
    const follow = streamOptions?.follow ?? url.searchParams.get("follow") !== "false";
    const stopAfterDeliveryId = streamOptions?.stopAfterDeliveryId;
    const wantsTail =
      stopAfterDeliveryId === undefined &&
      (url.searchParams.get("includeTailIndex") === "1" || !follow || startIndex < 0);

    const headers: Record<string, string> = {
      "cache-control": "no-store",
      "content-type": EVE_MESSAGE_STREAM_CONTENT_TYPE,
      "x-accel-buffering": "no",
      [EVE_SESSION_ID_HEADER]: targetSessionId,
      [EVE_STREAM_FORMAT_HEADER]: EVE_MESSAGE_STREAM_FORMAT,
      [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
      ...extraHeaders,
    };

    let effectiveStartIndex = startIndex;
    let bufferedTail: Array<{ readonly line: StoredLine; readonly seq: number }> | undefined;
    let tailCount = 0;
    if (wantsTail) {
      bufferedTail = [];
      for await (const entry of backend.streamLines(targetSessionId, {
        follow: false,
        signal: request.signal,
        startIndex: 0,
      })) {
        bufferedTail.push(entry);
        if (entry.seq + 1 > tailCount) tailCount = entry.seq + 1;
      }
      headers[EVE_STREAM_TAIL_INDEX_HEADER] = String(tailCount - 1);
      if (startIndex < 0) {
        effectiveStartIndex = Math.max(0, tailCount + startIndex);
      }
    }

    const abort = new AbortController();
    const onRequestAbort = () => abort.abort(request.signal.reason);
    request.signal.addEventListener("abort", onRequestAbort, { once: true });
    if (request.signal.aborted) abort.abort(request.signal.reason);

    const iterable: AsyncIterable<{ readonly line: StoredLine; readonly seq: number }> =
      bufferedTail !== undefined
        ? {
            async *[Symbol.asyncIterator]() {
              for (const entry of bufferedTail) {
                if (abort.signal.aborted) return;
                if (entry.seq >= effectiveStartIndex) yield entry;
              }
              if (!follow || abort.signal.aborted) return;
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
    let expectedSeq = effectiveStartIndex;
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
          controller.enqueue(utf8.encode(`${JSON.stringify(HEARTBEAT_RECORD)}\n`));
          scheduleHeartbeat(controller);
        } catch {
          cleanup();
        }
      }, SESSION_STREAM_HEARTBEAT_MS);
      heartbeatTimer.unref?.();
    };

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(utf8.encode(`${JSON.stringify(HEARTBEAT_RECORD)}\n`));
        if (follow) {
          scheduleHeartbeat(controller);
          leaseTimer = setTimeout(() => {
            leaseTimer = undefined;
            if (closed || abort.signal.aborted) return;
            cleanup();
            abort.abort();
            void iterator.return?.().catch(() => undefined);
            try {
              controller.enqueue(utf8.encode(`${JSON.stringify(LEASE_ENDED_RECORD)}\n`));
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
          const next = await iterator.next();
          if (closed) return;
          if (next.done) {
            cleanup();
            if (!abort.signal.aborted) {
              controller.enqueue(utf8.encode(`${JSON.stringify(STREAM_ENDED_RECORD)}\n`));
            }
            controller.close();
            return;
          }
          if (next.value.seq > expectedSeq) {
            controller.enqueue(
              utf8.encode(`${JSON.stringify({ $eve: "position", next: next.value.seq })}\n`),
            );
          }
          expectedSeq = next.value.seq + 1;
          controller.enqueue(utf8.encode(`${JSON.stringify(next.value.line)}\n`));
          if (stopAfterDeliveryId !== undefined) {
            const boundary = deliveryBoundaryOf(next.value.line, stopAfterDeliveryId);
            if (boundary !== undefined) {
              cleanup();
              abort.abort();
              void iterator.return?.().catch(() => undefined);
              controller.enqueue(
                utf8.encode(
                  `${JSON.stringify(boundary === "session-ended" ? STREAM_ENDED_RECORD : LEASE_ENDED_RECORD)}\n`,
                ),
              );
              controller.close();
              return;
            }
          }
          scheduleHeartbeat(controller);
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

  const captureCallbackBaseUrl = (url: URL, sessionId: string): void => {
    if (backend.setCallbackBaseUrl === undefined) return;
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    if (options.basePath !== undefined && options.basePath.length > 0) {
      const normalized = options.basePath.replace(/\/+$/, "");
      backend.setCallbackBaseUrl(`${url.origin}${normalized}`, sessionId);
      return;
    }
    const prefixIndex = url.pathname.indexOf(`${EVE_ROUTE_PREFIX}/`);
    const prefix =
      prefixIndex > 0
        ? url.pathname.slice(0, prefixIndex)
        : url.pathname.endsWith(EVE_ROUTE_PREFIX)
          ? url.pathname.slice(0, -EVE_ROUTE_PREFIX.length)
          : "";
    backend.setCallbackBaseUrl(`${url.origin}${prefix}`, sessionId);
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
        captureCallbackBaseUrl(url, sid);
        if (parsedMulti.payload.messageParts.length === 0) {
          await backend.prewarm(sid);
          return Response.json(
            { ok: true, sessionId: sid },
            {
              headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: sid },
              status: 200,
            },
          );
        }
        const delivery = await runtime.session(sid).send(parsedMulti.payload.messageParts, {
          ...(preAuth.auth !== undefined && { auth: preAuth.auth }),
          deliveryId: parsedMulti.payload.deliveryId,
          outputSchema: parsedMulti.payload.outputSchema as JsonObject | undefined,
          turnPolicy: parsedMulti.payload.turnPolicy as TurnMode | undefined,
          waitUntil: ctx?.waitUntil,
        });
        return Response.json(
          {
            ...(parsedMulti.payload.storedBlobs.length > 0 && {
              blobs: formatUploadedBlobs(url, delivery.sessionId, parsedMulti.payload.storedBlobs),
            }),
            deliveryId: delivery.deliveryId,
            ok: true,
            sessionId: delivery.sessionId,
          },
          {
            headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: delivery.sessionId },
            status: 202,
          },
        );
      }

      const parsed = await readJsonBody(request, maxSessionJsonBytes);
      if (!parsed.ok) return parsed.response;
      const requestedId =
        typeof parsed.body.sessionId === "string" && parsed.body.sessionId.length > 0
          ? parsed.body.sessionId
          : `session_${crypto.randomUUID()}`;
      const denied = await authorizeSessionAccess(request, preAuth.caller, requestedId);
      if (denied !== undefined) return denied;
      captureCallbackBaseUrl(url, requestedId);

      if (parsed.body.message === undefined) {
        await backend.prewarm(requestedId);
        return Response.json(
          { ok: true, sessionId: requestedId },
          {
            headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: requestedId },
            status: 200,
          },
        );
      }
      const normalized = await normalizeAndSpillMessageContent({
        blobs: backend.blobs,
        limits: attachmentLimits,
        raw: parsed.body.message,
        sessionId: requestedId,
      });
      if (!normalized.ok) return jsonError(normalized.status, normalized.error);
      const wantsStream = acceptsNdjsonStream(request) && normalized.blobs.length === 0;
      const postStartIndex = wantsStream ? parsePostStartIndex(request, url) : 0;
      if (postStartIndex === undefined) {
        return jsonError(400, "Invalid startIndex parameter.");
      }
      const deliveryId =
        typeof parsed.body.deliveryId === "string" && parsed.body.deliveryId.length > 0
          ? parsed.body.deliveryId
          : undefined;
      const delivery = await runtime.session(requestedId).send(normalized.message, {
        ...(preAuth.auth !== undefined && { auth: preAuth.auth }),
        deliveryId,
        outputSchema: parsed.body.outputSchema as JsonObject | undefined,
        turnPolicy: parsed.body.turnPolicy as TurnMode | undefined,
        waitUntil: ctx?.waitUntil,
      });
      if (wantsStream) {
        return await streamResponse(
          request,
          delivery.sessionId,
          url,
          { [EVE_DELIVERY_ID_HEADER]: delivery.deliveryId },
          { follow: true, startIndex: postStartIndex, stopAfterDeliveryId: delivery.deliveryId },
        );
      }
      return Response.json(
        {
          ...(normalized.blobs.length > 0 && {
            blobs: formatUploadedBlobs(url, delivery.sessionId, normalized.blobs),
          }),
          deliveryId: delivery.deliveryId,
          ok: true,
          sessionId: delivery.sessionId,
        },
        {
          headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: delivery.sessionId },
          status: 202,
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
        return Response.json(
          { deliveryId: delivery.deliveryId, ok: true, sessionId },
          {
            headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: sessionId },
            status: 202,
          },
        );
      }
      if (method !== "POST") return jsonError(405, "Method not allowed.");
      captureCallbackBaseUrl(url, sessionId);
      if (isMultipartRequest(request)) {
        const parsedMulti = await parseMultipartUpload({
          blobs: backend.blobs,
          limits: attachmentLimits,
          request,
          resolveSessionId: async () => ({ ok: true, sessionId }),
        });
        if (!parsedMulti.ok) return parsedMulti.response;
        const answers = parseAnswers(parsedMulti.payload.answersRaw);
        if (answers !== undefined) {
          const delivery = await runtime.session(sessionId).respond(answers, {
            ...(authResult.auth !== undefined && { auth: authResult.auth }),
            deliveryId: parsedMulti.payload.deliveryId,
            outputSchema: parsedMulti.payload.outputSchema as JsonObject | undefined,
            waitUntil: ctx?.waitUntil,
          });
          return Response.json(
            { deliveryId: delivery.deliveryId, ok: true, sessionId },
            {
              headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: sessionId },
              status: 202,
            },
          );
        }
        if (parsedMulti.payload.messageParts.length === 0) {
          return jsonError(400, "A session turn requires a non-empty message, file, or answers.");
        }
        const delivery = await runtime.session(sessionId).send(parsedMulti.payload.messageParts, {
          ...(authResult.auth !== undefined && { auth: authResult.auth }),
          deliveryId: parsedMulti.payload.deliveryId,
          outputSchema: parsedMulti.payload.outputSchema as JsonObject | undefined,
          turnPolicy: parsedMulti.payload.turnPolicy as TurnMode | undefined,
          waitUntil: ctx?.waitUntil,
        });
        return Response.json(
          {
            ...(parsedMulti.payload.storedBlobs.length > 0 && {
              blobs: formatUploadedBlobs(url, sessionId, parsedMulti.payload.storedBlobs),
            }),
            deliveryId: delivery.deliveryId,
            ok: true,
            sessionId,
          },
          {
            headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: sessionId },
            status: 202,
          },
        );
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
      const deliveryId =
        typeof parsed.body.deliveryId === "string" && parsed.body.deliveryId.length > 0
          ? parsed.body.deliveryId
          : undefined;
      const answers = parseAnswers(parsed.body.answers);
      if (answers !== undefined) {
        const wantsStream = acceptsNdjsonStream(request);
        const postStartIndex = wantsStream ? parsePostStartIndex(request, url) : 0;
        if (postStartIndex === undefined) {
          return jsonError(400, "Invalid startIndex parameter.");
        }
        const delivery = await runtime.session(sessionId).respond(answers, {
          ...(authResult.auth !== undefined && { auth: authResult.auth }),
          deliveryId,
          outputSchema: parsed.body.outputSchema as JsonObject | undefined,
          waitUntil: ctx?.waitUntil,
        });
        if (wantsStream) {
          return await streamResponse(
            request,
            sessionId,
            url,
            { [EVE_DELIVERY_ID_HEADER]: delivery.deliveryId },
            { follow: true, startIndex: postStartIndex, stopAfterDeliveryId: delivery.deliveryId },
          );
        }
        return Response.json(
          { deliveryId: delivery.deliveryId, ok: true, sessionId },
          {
            headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: sessionId },
            status: 202,
          },
        );
      }
      if (parsed.body.message === undefined) {
        return jsonError(400, "A session turn requires a non-empty message or answers.");
      }
      const normalized = await normalizeAndSpillMessageContent({
        blobs: backend.blobs,
        limits: attachmentLimits,
        raw: parsed.body.message,
        sessionId,
      });
      if (!normalized.ok) return jsonError(normalized.status, normalized.error);
      const wantsStream = acceptsNdjsonStream(request) && normalized.blobs.length === 0;
      const postStartIndex = wantsStream ? parsePostStartIndex(request, url) : 0;
      if (postStartIndex === undefined) {
        return jsonError(400, "Invalid startIndex parameter.");
      }
      const delivery = await runtime.session(sessionId).send(normalized.message, {
        ...(authResult.auth !== undefined && { auth: authResult.auth }),
        deliveryId,
        outputSchema: parsed.body.outputSchema as JsonObject | undefined,
        turnPolicy: parsed.body.turnPolicy as TurnMode | undefined,
        waitUntil: ctx?.waitUntil,
      });
      if (wantsStream) {
        return await streamResponse(
          request,
          sessionId,
          url,
          { [EVE_DELIVERY_ID_HEADER]: delivery.deliveryId },
          { follow: true, startIndex: postStartIndex, stopAfterDeliveryId: delivery.deliveryId },
        );
      }
      return Response.json(
        {
          ...(normalized.blobs.length > 0 && {
            blobs: formatUploadedBlobs(url, sessionId, normalized.blobs),
          }),
          deliveryId: delivery.deliveryId,
          ok: true,
          sessionId,
        },
        {
          headers: { "cache-control": "no-store", [EVE_SESSION_ID_HEADER]: sessionId },
          status: 202,
        },
      );
    }

    if (segments.length === 2) {
      const action = segments[1];
      const denied = await checkAccess(request, sessionId);
      if (denied !== undefined) return denied;
      if (method === "GET" && action === "stream") {
        return await streamResponse(request, sessionId, url);
      }
      if (method !== "POST") return jsonError(405, "Method not allowed.");
      if (action === "cancel") {
        const parsed = await readJsonBody(request);
        if (!parsed.ok) return parsed.response;
        const delivery = await runtime.session(sessionId).cancel({
          turnId:
            typeof parsed.body.turnId === "string" || parsed.body.turnId === null
              ? parsed.body.turnId
              : undefined,
          waitUntil: ctx?.waitUntil,
        });
        return Response.json(
          { deliveryId: delivery.deliveryId, ok: true, sessionId },
          { headers: { "cache-control": "no-store" }, status: 202 },
        );
      }
      if (action === "compact") {
        const delivery = await runtime.session(sessionId).compact({ waitUntil: ctx?.waitUntil });
        return Response.json(
          { deliveryId: delivery.deliveryId, ok: true, sessionId },
          { headers: { "cache-control": "no-store" }, status: 202 },
        );
      }
      if (action === "clear") {
        const delivery = await runtime.session(sessionId).clear({ waitUntil: ctx?.waitUntil });
        return Response.json(
          { deliveryId: delivery.deliveryId, ok: true, sessionId },
          { headers: { "cache-control": "no-store" }, status: 202 },
        );
      }
      if (action === "end") {
        const delivery = await runtime.session(sessionId).end({ waitUntil: ctx?.waitUntil });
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
      const denied = await checkAccess(request, sessionId);
      if (denied !== undefined) return denied;
      const targetSessionId = parseDescendantTarget(sessionId, url.searchParams.get("children"));
      if (targetSessionId === undefined) {
        return jsonError(403, "Descendant stream does not belong to this session.");
      }
      return await streamResponse(request, targetSessionId, url, {
        [EVE_OBSERVATION_KEY_HEADER]: `local:${targetSessionId}`,
      });
    }

    return jsonError(404, "Not found.");
  };
}
