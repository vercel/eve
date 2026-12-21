import { internalSession } from "#channel/session.js";
import { MAX_DELIVERY_IDEMPOTENCY_KEY_LENGTH } from "#channel/delivery-idempotency.js";
import { parseToolStubs } from "#tool-stubs/rules.js";
import {
  MAX_MESSAGE_PARTS,
  type MessageContent,
  type MessageFilePart,
  type MessageTextPart,
} from "#shared/message-content.js";

import type {
  SessionAuthContext,
  SessionCallback,
  SessionCapabilities,
  TurnMode,
} from "#channel/types.js";
import type { Session } from "#channel/session.js";
import { sessionCommandErrorResponse } from "#eve-channel/support.js";
import { isV26Line } from "#backcompat/v26/lines.js";
import { v26LineStream } from "#backcompat/v26/history.js";
import { parseSessionCallback } from "#channel/session-callback.js";
import { hasInternalRefScheme } from "#attachments/url-refs.js";
import { isRunExpired, isRunMissing } from "#shared/run-errors.js";
import {
  EVE_MESSAGE_STREAM_CONTENT_TYPE,
  EVE_MESSAGE_STREAM_FORMAT,
  EVE_MESSAGE_STREAM_VERSION,
  EVE_SESSION_ID_HEADER,
  EVE_STREAM_FORMAT_HEADER,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
  parseFollowParam,
  parseIncludeTailIndexParam,
  parseStartIndexValue,
  parseTurnMetadataValue,
  SESSION_STREAM_HEARTBEAT_MS,
  SESSION_STREAM_LEASE_MS,
} from "#protocol/session-http.js";
import type { ClientContextValue } from "#eve-channel/types.js";
import {
  HEARTBEAT_RECORD,
  LEASE_ENDED_RECORD,
  STREAM_ENDED_RECORD,
} from "#protocol/session-events/envelope.js";
import {
  REMOTE_AGENT_PROTOCOL_MISMATCH,
  REMOTE_AGENT_PROTOCOL_VERSION,
  readRemoteAgentProtocolVersion,
  servesRemoteAgentCaller,
} from "#protocol/remote-agent-protocol.js";
import {
  collectUploadPolicyViolations,
  isUploadsDisabled,
  type UploadPolicy,
  type UploadPolicyViolation,
} from "#channel/upload-policy.js";
import { uploadPolicyViolationResponse } from "#eve-channel/upload-request.js";
import { hasUploadRefScheme, parseUploadRef } from "#attachments/upload-refs.js";
import { isAnswer, type ValidatedAnswer } from "#shared/input.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { parseTurnPolicyField } from "#eve-channel/turn-policy-request.js";
import { type ParsedCreateBody, validateMessageFreeCreate } from "#eve-channel/create-request.js";

const SESSION_VERSION_CHECK_TIMEOUT_MS = 5_000;

export function rejectUnknownFields(
  payload: Record<string, unknown>,
  fields: readonly string[],
): Response | undefined {
  const unknown: string[] = [];
  for (const key in payload) {
    if (!Object.hasOwn(payload, key) || fields.includes(key)) continue;
    unknown.push(key.length > 128 ? `${key.slice(0, 128)}…` : key);
    if (unknown.length === 9) break;
  }
  if (unknown.length === 0) return undefined;
  const names = unknown
    .slice(0, 8)
    .sort()
    .map((key) => `'${JSON.stringify(key).slice(1, -1).replaceAll("'", "\\'")}'`);
  const omitted = unknown.length > 8 ? " (additional unknown fields omitted)" : "";
  return Response.json(
    {
      ok: false,
      error: `Unknown field${unknown.length === 1 ? "" : "s"} ${names.join(", ")}${omitted}. Accepted fields: ${fields.length === 0 ? "(none)" : fields.join(", ")}.`,
    },
    { status: 400 },
  );
}

export async function deriveOperationContinuationToken(input: {
  readonly auth: SessionAuthContext;
  readonly operationId: string;
}): Promise<string> {
  const identity = JSON.stringify([
    "eve:create-session:v1",
    input.auth.authenticator,
    input.auth.issuer ?? null,
    input.auth.principalType,
    input.auth.principalId,
    input.operationId,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  return `eve:op:${hex.slice(0, 32)}`;
}

function parseMetadataField(raw: unknown): JsonObject | undefined | Response {
  const parsed = parseTurnMetadataValue(raw);
  if (!parsed.ok) {
    return Response.json({ error: parsed.error, ok: false }, { status: 400 });
  }
  return parsed.value;
}

export function parseCreateBody(input: Record<string, unknown>): ParsedCreateBody | Response {
  const protocolVersion =
    input.callback === undefined ? undefined : parseProtocolVersionField(input.protocolVersion);
  if (protocolVersion instanceof Response) return protocolVersion;
  const fields = [
    "message",
    "clientContext",
    "metadata",
    "outputSchema",
    "operationId",
    "callback",
    "protocolVersion",
    "capabilities",
    "stubs",
    "forwardedPrincipal",
  ];
  if (input.callback !== undefined) fields.push("activityObserver");
  const rejection = rejectUnknownFields(input, fields);
  if (rejection !== undefined) return rejection;
  const payload = input;
  const message = parseMessageField(payload.message, { allowUploadRefs: false });
  if (message instanceof Response) return message;

  const context = parseClientContextField(payload.clientContext);
  if (context instanceof Response) return context;

  const callback = parseCallbackField(payload.callback);
  if (callback instanceof Response) return callback;
  const capabilities = parseCapabilitiesField(payload.capabilities);
  if (capabilities instanceof Response) return capabilities;

  const outputSchema = parseOutputSchemaField(payload.outputSchema);
  if (outputSchema instanceof Response) return outputSchema;
  const metadata = parseMetadataField(payload.metadata);
  if (metadata instanceof Response) return metadata;

  const messageFreeRejection = validateMessageFreeCreate({
    callback,
    hasClientContext: payload.clientContext !== undefined,
    hasMessageField: "message" in payload,
    message,
    outputSchema,
  });
  if (messageFreeRejection !== undefined) return messageFreeRejection;

  const rawOperationId = payload.operationId;
  if (rawOperationId !== undefined && (typeof rawOperationId !== "string" || !rawOperationId)) {
    return Response.json(
      { error: "Expected 'operationId' to be a non-empty string.", ok: false },
      { status: 400 },
    );
  }

  const result: ParsedCreateBody = {
    callback,
    capabilities,
    context,
    ...(metadata !== undefined && { metadata }),
    outputSchema,
  };
  if (payload.stubs !== undefined) {
    try {
      result.stubs = parseToolStubs(payload.stubs);
    } catch (error) {
      return Response.json(
        { ok: false, error: error instanceof Error ? error.message : "Invalid tool stubs." },
        { status: 400 },
      );
    }
  }
  if (message !== undefined) result.message = message;
  if (typeof rawOperationId === "string") result.operationId = rawOperationId;
  if (protocolVersion !== undefined) result.protocolVersion = protocolVersion;
  return result;
}

interface ParsedSessionMessageBody {
  inbox?: string;
  callback?: SessionCallback;
  idempotencyKey?: string;
  message?: MessageContent;
  answers?: readonly ValidatedAnswer[];
  context?: ClientContextValue;
  metadata?: JsonObject;
  outputSchema?: JsonObject;
  turnPolicy?: TurnMode;
}

export function parseSessionMessageBody(
  input: Record<string, unknown>,
): ParsedSessionMessageBody | Response {
  const fields = [
    "inbox",
    "message",
    "answers",
    "clientContext",
    "metadata",
    "outputSchema",
    "turnPolicy",
    "callback",
    "forwardedPrincipal",
    "idempotencyKey",
  ];
  if (input.callback !== undefined) fields.push("activityObserver");
  const rejection = rejectUnknownFields(input, fields);
  if (rejection !== undefined) return rejection;
  const payload = input;
  const idempotencyKey = parseIdempotencyKeyField(payload.idempotencyKey);
  if (idempotencyKey instanceof Response) return idempotencyKey;

  const message = parseMessageField(payload.message, { allowUploadRefs: true });
  if (message instanceof Response) return message;
  const callback = parseCallbackField(payload.callback);
  if (callback instanceof Response) return callback;
  const answers = parseAnswers(payload.answers);
  if (answers instanceof Response) return answers;
  const context = parseClientContextField(payload.clientContext);
  if (context instanceof Response) return context;
  const outputSchema = parseOutputSchemaField(payload.outputSchema);
  if (outputSchema instanceof Response) return outputSchema;
  const metadata = parseMetadataField(payload.metadata);
  if (metadata instanceof Response) return metadata;
  const turnPolicy = parseTurnPolicyField(payload.turnPolicy);
  if (turnPolicy instanceof Response) return turnPolicy;

  if (message === undefined && answers === undefined) {
    return Response.json(
      {
        error: "Expected a non-empty 'message' or a non-empty 'answers' array.",
        ok: false,
      },
      { status: 400 },
    );
  }

  if (message !== undefined && answers !== undefined) {
    return Response.json(
      { error: "'message' and 'answers' are mutually exclusive.", ok: false },
      { status: 400 },
    );
  }

  return {
    inbox: typeof payload.inbox === "string" ? payload.inbox : undefined,
    callback,
    message,
    answers,
    context,
    ...(metadata !== undefined && { metadata }),
    outputSchema,
    turnPolicy,
    ...(idempotencyKey !== undefined && { idempotencyKey }),
  };
}

function parseIdempotencyKeyField(value: unknown): string | undefined | Response {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > MAX_DELIVERY_IDEMPOTENCY_KEY_LENGTH
  ) {
    return Response.json(
      {
        error: `Expected 'idempotencyKey' to be a nonempty string of at most ${String(MAX_DELIVERY_IDEMPOTENCY_KEY_LENGTH)} characters.`,
        ok: false,
      },
      { status: 400 },
    );
  }
  return value;
}

interface ParsedCancelTurnBody {
  turnId?: string | null;
}

export async function parseCancelTurnBody(req: Request): Promise<ParsedCancelTurnBody | Response> {
  const payload = await parseOptionalJsonRequest(req);
  if (payload instanceof Response) return payload;
  const rejection = rejectUnknownFields(payload, ["turnId"]);
  if (rejection !== undefined) return rejection;

  const turnId = payload.turnId;
  if (
    turnId !== undefined &&
    turnId !== null &&
    (typeof turnId !== "string" || turnId.length === 0)
  ) {
    return Response.json(
      { error: "Expected 'turnId' to be a non-empty string or null.", ok: false },
      { status: 400 },
    );
  }
  return turnId === null || typeof turnId === "string" ? { turnId } : {};
}

export async function parseResetBody(
  req: Request,
): Promise<{ readonly reason?: string } | Response> {
  const payload = await parseOptionalJsonRequest(req);
  if (payload instanceof Response) return payload;
  const rejection = rejectUnknownFields(payload, ["reason"]);
  if (rejection !== undefined) return rejection;
  const reason = payload.reason;
  if (reason !== undefined && (typeof reason !== "string" || reason.length === 0)) {
    return Response.json(
      { error: "Expected 'reason' to be a non-empty string.", ok: false },
      { status: 400 },
    );
  }
  return reason === undefined ? {} : { reason };
}

export async function parseSessionControlBody(
  req: Request,
): Promise<Record<string, unknown> | Response> {
  const payload = await parseOptionalJsonRequest(req);
  if (payload instanceof Response) return payload;
  return rejectUnknownFields(payload, []) ?? payload;
}

export async function parseOptionalJsonRequest(
  req: Request,
): Promise<Record<string, unknown> | Response> {
  let text: string;
  try {
    text = await req.text();
  } catch {
    return Response.json({ error: "Unreadable request body.", ok: false }, { status: 400 });
  }
  if (text.trim().length === 0) return {};

  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    return Response.json({ error: "Invalid JSON body.", ok: false }, { status: 400 });
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
    return Response.json({ error: "Expected a JSON object.", ok: false }, { status: 400 });
  }
  return payload as Record<string, unknown>;
}

export function requireSessionId(params: Readonly<Record<string, string>>): string | Response {
  const sessionId = params.sessionId;
  return sessionId || Response.json({ error: "Missing session id.", ok: false }, { status: 400 });
}

export async function createSessionStreamResponse(
  request: Request,
  session: Session,
): Promise<Response> {
  const startIndex = parseStartIndex(request);
  if (startIndex instanceof Response) return startIndex;
  const follow = parseFollow(request);
  const includeTailIndex = !follow || parseIncludeTailIndex(request);
  const needsTail = includeTailIndex || (startIndex !== undefined && startIndex < 0);
  const canOpenEarly = startIndex === undefined || startIndex >= 0;
  const requestedStart = canOpenEarly ? (startIndex ?? 0) : undefined;
  const canPeekEarly = !follow && canOpenEarly && requestedStart === 0 && needsTail;

  try {
    const tailInfoPromise = needsTail ? readStreamTailInfo(session) : undefined;
    const tailIndexPromise = tailInfoPromise?.then((info) => info.tailIndex);
    const streamVersionPromise = tailInfoPromise?.then((info) => info.streamVersion);
    tailInfoPromise?.catch(() => {});
    tailIndexPromise?.catch(() => {});
    streamVersionPromise?.catch(() => {});

    const early = canOpenEarly
      ? internalSession(session).getLineStream({
          follow,
          startIndex: requestedStart!,
          ...(tailIndexPromise !== undefined && { tailIndex: tailIndexPromise }),
        })
      : undefined;
    early?.catch(() => {});

    const earlierEve = canPeekEarly
      ? undefined
      : startedOnEarlierEve(session, follow && (startIndex ?? 0) > 0, streamVersionPromise);
    earlierEve?.catch(() => {});

    let tailIndex: number | undefined;
    let streamVersion: string | undefined;
    let v26: boolean;
    let lines: ReadableStream<unknown> | undefined;
    try {
      if (tailInfoPromise !== undefined) {
        const tailInfo = await tailInfoPromise;
        tailIndex = tailInfo.tailIndex;
        streamVersion = tailInfo.streamVersion;
      }
      if (canPeekEarly) {
        if (currentSessions.has(session.id)) {
          v26 = false;
        } else if (streamVersion === EVE_MESSAGE_STREAM_VERSION) {
          rememberCurrentSession(session.id);
          v26 = false;
        } else if (tailIndex !== undefined && tailIndex < 0) {
          v26 = false;
        } else {
          const opened = await early!;
          const peeked = await peekFirstLine(opened, request.signal);
          lines = prependLine(peeked, peeked.reader);
          if (peeked.done) {
            v26 = false;
          } else if (isV26Line(peeked.value)) {
            v26 = true;
          } else {
            rememberCurrentSession(session.id);
            v26 = false;
          }
        }
      } else {
        v26 = await earlierEve!;
      }
    } catch (error) {
      if (lines !== undefined) void lines.cancel().catch(() => {});
      else void early?.then((opened) => opened.cancel()).catch(() => {});
      throw error;
    }

    const from =
      early === undefined
        ? Math.max(0, (tailIndex ?? -1) + 1 + (startIndex ?? 0))
        : (startIndex ?? 0);
    let lineLimit =
      includeTailIndex && tailIndex !== undefined ? Math.max(0, tailIndex - from + 1) : undefined;
    if (v26) {
      if (lines !== undefined) {
        lines = v26LineStream(lines, from);
      } else {
        void early?.then((opened) => opened.cancel()).catch(() => {});
        const live = follow && (await internalSession(session).hasRunnableOwner());
        if (follow && !live) lineLimit = undefined;
        lines = v26LineStream(
          await internalSession(session).getLineStream({
            follow: live,
            startIndex: 0,
            ...(tailIndexPromise !== undefined && !live && { tailIndex: tailIndexPromise }),
          }),
          from,
        );
      }
    } else if (lines === undefined) {
      lines = await (early ??
        internalSession(session).getLineStream({
          follow,
          startIndex: from,
          ...(tailIndexPromise !== undefined && { tailIndex: tailIndexPromise }),
        }));
    }
    const headers = new Headers({
      "cache-control": "no-store, no-transform",
      "content-type": EVE_MESSAGE_STREAM_CONTENT_TYPE,
      "x-accel-buffering": "no",
      [EVE_SESSION_ID_HEADER]: session.id,
      [EVE_STREAM_FORMAT_HEADER]: EVE_MESSAGE_STREAM_FORMAT,
      [EVE_STREAM_VERSION_HEADER]: EVE_MESSAGE_STREAM_VERSION,
    });
    if (includeTailIndex && tailIndex !== undefined) {
      headers.set(EVE_STREAM_TAIL_INDEX_HEADER, String(tailIndex));
    }
    return new Response(serializeLines(lines, request.signal, lineLimit), { headers });
  } catch (error) {
    const stranded = sessionCommandErrorResponse(error);
    if (stranded !== undefined) return stranded;
    if (isRunExpired(error)) {
      return Response.json(
        { code: "session_expired", error: "Session history is no longer available.", ok: false },
        { headers: { "cache-control": "no-store" }, status: 410 },
      );
    }
    const notFound = isRunMissing(error);
    return Response.json(
      { error: notFound ? "Session not found." : "Session stream unavailable.", ok: false },
      { status: notFound ? 404 : 503 },
    );
  }
}

const currentSessions = new Set<string>();
const CURRENT_SESSIONS_LIMIT = 10_000;

export function rememberCurrentSession(sessionId: string): void {
  if (currentSessions.has(sessionId)) return;
  if (currentSessions.size >= CURRENT_SESSIONS_LIMIT) {
    const oldest = currentSessions.values().next();
    if (oldest.done !== true) currentSessions.delete(oldest.value);
  }
  currentSessions.add(sessionId);
}

async function readStreamTailInfo(
  session: Session,
): Promise<{ readonly tailIndex: number; readonly streamVersion?: string }> {
  const internal = internalSession(session);
  if (internal.getStreamTailInfo !== undefined) {
    return await internal.getStreamTailInfo();
  }
  if (currentSessions.has(session.id) || internal.getStreamVersion === undefined) {
    return { tailIndex: await internal.getStreamTailIndex() };
  }
  const [tailIndex, streamVersion] = await Promise.all([
    internal.getStreamTailIndex(),
    readStoredStreamVersion(session),
  ]);
  return { streamVersion, tailIndex };
}

async function peekFirstLine(
  stream: ReadableStream<unknown>,
  signal?: AbortSignal,
): Promise<{
  readonly done: boolean;
  readonly value?: unknown;
  readonly reader: ReadableStreamDefaultReader<unknown>;
}> {
  if (signal?.aborted) {
    void stream.cancel().catch(() => {});
    throw new Error("Session stream read was aborted.");
  }
  const reader = stream.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const read = reader.read();
  read.catch(() => {});
  let onAbort: (() => void) | undefined;
  const guard = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error("Session stream read was aborted."));
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(
      () => reject(new Error("Timed out reading the session's first line.")),
      SESSION_VERSION_CHECK_TIMEOUT_MS,
    );
  });
  try {
    const result = await Promise.race([guard, read]);
    return { done: result.done, reader, value: result.value };
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    if (onAbort !== undefined) signal?.removeEventListener("abort", onAbort);
  }
}

function prependLine(
  first: { readonly done: boolean; readonly value?: unknown },
  reader: ReadableStreamDefaultReader<unknown>,
): ReadableStream<unknown> {
  let sentFirst = first.done;
  return new ReadableStream<unknown>({
    async pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        controller.enqueue(first.value);
        return;
      }
      if (first.done) {
        controller.close();
        return;
      }
      const next = await reader.read();
      if (next.done) {
        controller.close();
        return;
      }
      controller.enqueue(next.value);
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });
}

async function readStoredStreamVersion(session: Session): Promise<string | undefined> {
  const readVersion = internalSession(session).getStreamVersion;
  if (readVersion === undefined) return undefined;
  try {
    return await readVersion();
  } catch (error) {
    if (isRunMissing(error) || isRunExpired(error)) throw error;
    return undefined;
  }
}

async function startedOnEarlierEve(
  session: Session,
  hasFirstLine: boolean,
  knownStreamVersion?: Promise<string | undefined>,
): Promise<boolean> {
  if (currentSessions.has(session.id)) return false;
  const version =
    knownStreamVersion !== undefined
      ? await knownStreamVersion
      : await readStoredStreamVersion(session);
  if (version === EVE_MESSAGE_STREAM_VERSION) {
    rememberCurrentSession(session.id);
    return false;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  let reader: ReadableStreamDefaultReader<unknown> | undefined;
  let settled = false;
  const first = (async () => {
    const open = (follow: boolean) =>
      internalSession(session).getLineStream({ follow, startIndex: 0 });
    const lines = await (hasFirstLine
      ? open(true).catch((error: unknown) => {
          if (settled || isRunMissing(error) || isRunExpired(error)) throw error;
          return open(false);
        })
      : open(false));
    reader = lines.getReader();
    if (settled) {
      void reader.cancel().catch(() => {});
      return false;
    }
    const { done, value } = await reader.read();
    if (done) return false;
    if (isV26Line(value)) return true;
    rememberCurrentSession(session.id);
    return false;
  })();
  first.catch(() => {});
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Timed out reading the session's first line.")),
      SESSION_VERSION_CHECK_TIMEOUT_MS,
    );
  });
  try {
    return await Promise.race([first, timeout]);
  } finally {
    settled = true;
    clearTimeout(timer);
    void reader?.cancel().catch(() => {});
  }
}

function parseOutputSchemaField(value: unknown): JsonObject | Response | undefined {
  if (value === undefined) return undefined;

  try {
    return parseJsonObject(value);
  } catch {
    return Response.json(
      { error: "Expected 'outputSchema' to be a JSON-serializable object.", ok: false },
      { status: 400 },
    );
  }
}

function parseCallbackField(value: unknown): SessionCallback | Response | undefined {
  if (value === undefined) return undefined;
  const parsed = parseSessionCallback(value);
  if (parsed.ok) return parsed.callback;

  return Response.json({ error: parsed.message, ok: false }, { status: 400 });
}

function parseProtocolVersionField(value: unknown): number | Response {
  if (value !== undefined && typeof value !== "number") {
    return Response.json(
      { error: "Expected 'protocolVersion' to be a number.", ok: false },
      { status: 400 },
    );
  }
  const callerVersion = readRemoteAgentProtocolVersion(value);
  if (servesRemoteAgentCaller(callerVersion)) return callerVersion;
  return Response.json(
    {
      code: REMOTE_AGENT_PROTOCOL_MISMATCH,
      error: `This deployment speaks eve remote agent protocol ${String(REMOTE_AGENT_PROTOCOL_VERSION)}, but the caller speaks protocol ${String(callerVersion)}. Upgrade both deployments to the same eve release.`,
      ok: false,
      protocolVersion: REMOTE_AGENT_PROTOCOL_VERSION,
    },
    { status: 409 },
  );
}

function parseCapabilitiesField(value: unknown): SessionCapabilities | Response | undefined {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return Response.json(
      { error: "Expected 'capabilities' to be an object.", ok: false },
      { status: 400 },
    );
  }

  const keys = Object.keys(value);
  const requestInput = Reflect.get(value, "requestInput");
  if (
    keys.some((key) => key !== "requestInput") ||
    (requestInput !== undefined && typeof requestInput !== "boolean")
  ) {
    return Response.json(
      { error: "Expected 'capabilities.requestInput' to be a boolean when provided.", ok: false },
      { status: 400 },
    );
  }

  return requestInput === undefined ? {} : { requestInput };
}

function parseMessageField(
  value: unknown,
  options: { readonly allowUploadRefs: boolean },
): MessageContent | undefined | Response {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value.length > 0 ? value : undefined;

  if (!Array.isArray(value)) {
    return Response.json(
      { error: "Expected 'message' to be a string or an array of text/file parts.", ok: false },
      { status: 400 },
    );
  }

  if (value.length === 0) return undefined;
  if (value.length > MAX_MESSAGE_PARTS)
    return Response.json(
      {
        ok: false,
        error: `Expected at most ${MAX_MESSAGE_PARTS} message parts. Combine text or reduce attachments.`,
      },
      { status: 400 },
    );

  const parts: Array<MessageTextPart | MessageFilePart> = [];
  for (const raw of value) {
    const parsed = parseMessagePart(raw, options);
    if (parsed instanceof Response) return parsed;
    parts.push(parsed);
  }
  return parts;
}

function parseMessagePart(
  raw: unknown,
  options: { readonly allowUploadRefs: boolean },
): MessageTextPart | MessageFilePart | Response {
  if (raw === null || typeof raw !== "object") {
    return Response.json(
      { error: "Expected each message part to be an object.", ok: false },
      { status: 400 },
    );
  }

  const part = raw as Record<string, unknown>;
  if (part.type === "text") {
    if (typeof part.text !== "string" || part.text.length === 0) {
      return Response.json(
        { error: "Text parts require a non-empty 'text' string.", ok: false },
        { status: 400 },
      );
    }
    return { type: "text", text: part.text };
  }

  if (part.type === "file") {
    if (typeof part.mediaType !== "string" || part.mediaType.length === 0) {
      return Response.json(
        { error: "File parts require a non-empty 'mediaType' string.", ok: false },
        { status: 400 },
      );
    }
    if (typeof part.data !== "string") {
      return Response.json(
        { error: "File parts require a 'data' string (base64, data URL, or URL).", ok: false },
        { status: 400 },
      );
    }
    if (hasInternalRefScheme(part.data)) {
      return Response.json(
        { error: "File part 'data' must not use a framework-internal ref scheme.", ok: false },
        { status: 400 },
      );
    }
    if (hasUploadRefScheme(part.data)) {
      if (!options.allowUploadRefs) {
        return Response.json(
          {
            error: "File part 'data' cannot reference a session upload when creating a session.",
            ok: false,
          },
          { status: 400 },
        );
      }
      if (parseUploadRef(part.data) === undefined) {
        return Response.json(
          { error: "File part 'data' must be a valid session upload reference.", ok: false },
          { status: 400 },
        );
      }
    }
    const filePart: MessageFilePart = { type: "file", mediaType: part.mediaType, data: part.data };
    return typeof part.filename === "string" && part.filename.length > 0
      ? { ...filePart, filename: part.filename }
      : filePart;
  }

  return Response.json(
    {
      error: `Unsupported message part type "${String(part.type)}". Use 'text' or 'file'.`,
      ok: false,
    },
    { status: 400 },
  );
}

export function checkUploadPolicy(
  body: ParsedCreateBody | ParsedSessionMessageBody,
  policy: UploadPolicy,
): Response | null {
  if (!body.message) return null;
  const collected = collectUploadPolicyViolations(body.message, policy);
  const violations =
    collected.length > 0 ? collected : disabledUploadViolations(body.message, policy);
  return violations.length === 0 ? null : uploadPolicyViolationResponse(violations);
}

function disabledUploadViolations(
  content: MessageContent,
  policy: UploadPolicy,
): readonly UploadPolicyViolation[] {
  if (!isUploadsDisabled(policy) || typeof content === "string") return [];
  return content
    .filter((part): part is MessageFilePart => part.type === "file")
    .map((part) => ({
      allowedMediaTypes: [],
      kind: "disallowed-media-type" as const,
      mediaType: part.mediaType,
      ...(part.filename !== undefined && { filename: part.filename }),
    }));
}

function parseAnswers(value: unknown): readonly ValidatedAnswer[] | Response | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    return Response.json(
      { error: "Expected 'answers' to be a non-empty array.", ok: false },
      { status: 400 },
    );
  }
  const answers = value.filter(isAnswer);
  if (answers.length !== value.length) {
    return Response.json(
      {
        error: "Expected every 'answers' entry to match the HITL response schema.",
        ok: false,
      },
      { status: 400 },
    );
  }
  return answers;
}

function parseClientContextField(value: unknown): ClientContextValue | Response | undefined {
  if (value === undefined) return undefined;

  if (typeof value === "string") {
    return value.length > 0 ? value : undefined;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;

    if (!value.every((entry) => typeof entry === "string" && entry.length > 0)) {
      return Response.json(
        { error: "Expected 'clientContext' array entries to be non-empty strings.", ok: false },
        { status: 400 },
      );
    }

    return value;
  }

  if (value === null || typeof value !== "object") {
    return Response.json(
      {
        error: "Expected 'clientContext' to be a string, string array, or JSON object.",
        ok: false,
      },
      { status: 400 },
    );
  }

  try {
    const json = parseJsonObject(value);
    return json;
  } catch {
    return Response.json(
      { error: "Expected 'clientContext' to be a JSON-serializable object.", ok: false },
      { status: 400 },
    );
  }
}

export function parseIncludeTailIndex(request: Request): boolean {
  return parseIncludeTailIndexParam(new URL(request.url));
}

function parseFollow(request: Request): boolean {
  return parseFollowParam(new URL(request.url));
}

export function parseStartIndex(request: Request): number | undefined | Response {
  const raw = new URL(request.url).searchParams.get("startIndex");
  if (raw === null) return undefined;
  const parsed = parseStartIndexValue(raw);
  if (parsed === null || parsed === undefined) {
    return Response.json(
      { error: "Expected startIndex to be an integer.", ok: false },
      { status: 400 },
    );
  }
  return parsed;
}

function serializeLines(
  lines: ReadableStream<unknown>,
  signal: AbortSignal,
  lineLimit?: number,
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const record = (value: unknown) => encoder.encode(`${JSON.stringify(value)}\n`);
  let lineCount = 0;
  let heartbeat: ReturnType<typeof setTimeout> | undefined;
  let lease: ReturnType<typeof setTimeout> | undefined;

  const clearTimers = () => {
    clearTimeout(heartbeat);
    clearTimeout(lease);
    heartbeat = undefined;
    lease = undefined;
  };
  const scheduleHeartbeat = (controller: TransformStreamDefaultController<Uint8Array>) => {
    clearTimeout(heartbeat);
    heartbeat = setTimeout(() => {
      try {
        controller.enqueue(record(HEARTBEAT_RECORD));
        scheduleHeartbeat(controller);
      } catch {
        clearTimers();
      }
    }, SESSION_STREAM_HEARTBEAT_MS);
  };

  const transform = new TransformStream<unknown, Uint8Array>({
    start(controller) {
      controller.enqueue(record(HEARTBEAT_RECORD));
      if (lineLimit === 0) {
        controller.terminate();
        return;
      }
      scheduleHeartbeat(controller);
      lease = setTimeout(() => {
        clearTimers();
        try {
          controller.enqueue(record(LEASE_ENDED_RECORD));
          controller.terminate();
        } catch {}
      }, SESSION_STREAM_LEASE_MS);
    },
    transform(line, controller) {
      controller.enqueue(record(line));
      lineCount += 1;
      if (lineCount === lineLimit) {
        clearTimers();
        controller.terminate();
      } else {
        scheduleHeartbeat(controller);
      }
    },
    flush(controller) {
      clearTimers();
      controller.enqueue(record(STREAM_ENDED_RECORD));
    },
  });
  void lines
    .pipeTo(transform.writable, { signal })
    .catch(() => {})
    .finally(clearTimers);
  return transform.readable;
}
