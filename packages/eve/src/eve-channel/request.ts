import { internalSession, type Session } from "#channel/session.js";
import { MAX_DELIVERY_IDEMPOTENCY_KEY_LENGTH } from "#channel/delivery-idempotency.js";
import { parseToolStubs } from "#tool-stubs/rules.js";
import type { ToolStub } from "#tool-stubs/types.js";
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
import { sessionCommandErrorResponse } from "#eve-channel/support.js";
import { isV26Line } from "#protocol/v26-lines.js";
import { v26LineStream } from "#execution/v26-history.js";
import { parseSessionCallback } from "#channel/session-callback.js";
import { hasInternalRefScheme } from "#internal/attachments/url-refs.js";
import { isRunExpired, isRunMissing } from "#shared/run-errors.js";
import {
  EVE_MESSAGE_STREAM_CONTENT_TYPE,
  EVE_MESSAGE_STREAM_FORMAT,
  EVE_MESSAGE_STREAM_VERSION,
  EVE_SESSION_ID_HEADER,
  EVE_STREAM_FORMAT_HEADER,
  EVE_STREAM_TAIL_INDEX_HEADER,
  EVE_STREAM_VERSION_HEADER,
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
  formatUploadPolicyViolation,
  type UploadPolicy,
} from "#public/channels/upload-policy.js";
import { isAnswer, type ValidatedAnswer } from "#shared/input.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";

const SESSION_STREAM_HEARTBEAT_MS = 10_000;
const SESSION_STREAM_LEASE_MS = 60_000;
const SESSION_VERSION_CHECK_TIMEOUT_MS = 5_000;

const badRequest = (error: string) => Response.json({ error, ok: false }, { status: 400 });
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

export interface ParsedCreateBody {
  stubs?: readonly ToolStub[];
  callback?: SessionCallback;
  capabilities?: SessionCapabilities;
  message?: MessageContent;
  context?: ClientContextValue;
  operationId?: string;
  outputSchema?: JsonObject;
  protocolVersion?: number;
}

interface ParsedSessionMessageBody {
  inbox?: string;
  callback?: SessionCallback;
  idempotencyKey?: string;
  message?: MessageContent;
  answers?: readonly ValidatedAnswer[];
  context?: ClientContextValue;
  outputSchema?: JsonObject;
  turnPolicy?: TurnMode;
}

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
  return badRequest(
    `Unknown field${unknown.length === 1 ? "" : "s"} ${names.join(", ")}${omitted}. Accepted fields: ${fields.length === 0 ? "(none)" : fields.join(", ")}.`,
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
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `eve:op:${hex.slice(0, 32)}`;
}

function parseSharedTurnFields(input: Record<string, unknown>) {
  const message = parseMessageField(input.message);
  if (message instanceof Response) return message;
  const context = parseClientContextField(input.clientContext);
  if (context instanceof Response) return context;
  let callback: SessionCallback | undefined;
  if (input.callback !== undefined) {
    const parsed = parseSessionCallback(input.callback);
    if (!parsed.ok) return badRequest(parsed.message);
    callback = parsed.callback;
  }
  let outputSchema: JsonObject | undefined;
  if (input.outputSchema !== undefined) {
    try {
      outputSchema = parseJsonObject(input.outputSchema);
    } catch {
      return badRequest("Expected 'outputSchema' to be a JSON-serializable object.");
    }
  }
  return { callback, context, message, outputSchema };
}

export function parseCreateBody(input: Record<string, unknown>): ParsedCreateBody | Response {
  let protocolVersion: number | undefined;
  if (input.callback !== undefined) {
    if (input.protocolVersion !== undefined && typeof input.protocolVersion !== "number") {
      return badRequest("Expected 'protocolVersion' to be a number.");
    }
    const callerVersion = readRemoteAgentProtocolVersion(input.protocolVersion);
    if (!servesRemoteAgentCaller(callerVersion)) {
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
    protocolVersion = callerVersion;
  }
  const fields =
    "message,clientContext,outputSchema,operationId,callback,protocolVersion,capabilities,stubs,forwardedPrincipal".split(
      ",",
    );
  if (input.callback !== undefined) fields.push("activityObserver");
  const rejection = rejectUnknownFields(input, fields);
  if (rejection !== undefined) return rejection;

  const shared = parseSharedTurnFields(input);
  if (shared instanceof Response) return shared;

  let capabilities: SessionCapabilities | undefined;
  if (input.capabilities !== undefined) {
    if (!isPlainObject(input.capabilities))
      return badRequest("Expected 'capabilities' to be an object.");
    const reqInput = input.capabilities.requestInput;
    if (
      Object.keys(input.capabilities).some((k) => k !== "requestInput") ||
      (reqInput !== undefined && typeof reqInput !== "boolean")
    ) {
      return badRequest("Expected 'capabilities.requestInput' to be a boolean when provided.");
    }
    capabilities = reqInput === undefined ? {} : { requestInput: reqInput };
  }

  if ("message" in input && shared.message === undefined) {
    return badRequest("Expected 'message' to be non-empty when provided.");
  }
  if (
    shared.message === undefined &&
    (input.clientContext !== undefined ||
      shared.callback !== undefined ||
      shared.outputSchema !== undefined)
  ) {
    return badRequest(
      "Creating a session without a message does not accept 'clientContext', 'callback', or 'outputSchema'.",
    );
  }
  if (
    input.operationId !== undefined &&
    (typeof input.operationId !== "string" || !input.operationId)
  ) {
    return badRequest("Expected 'operationId' to be a non-empty string.");
  }

  const result: ParsedCreateBody = {
    callback: shared.callback,
    capabilities,
    context: shared.context,
    outputSchema: shared.outputSchema,
  };
  if (input.stubs !== undefined) {
    try {
      result.stubs = parseToolStubs(input.stubs);
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : "Invalid tool stubs.");
    }
  }
  if (shared.message !== undefined) result.message = shared.message;
  if (typeof input.operationId === "string") result.operationId = input.operationId;
  if (protocolVersion !== undefined) result.protocolVersion = protocolVersion;
  return result;
}

export function parseSessionMessageBody(
  input: Record<string, unknown>,
): ParsedSessionMessageBody | Response {
  const fields =
    "inbox,message,answers,clientContext,outputSchema,turnPolicy,callback,forwardedPrincipal,idempotencyKey".split(
      ",",
    );
  if (input.callback !== undefined) fields.push("activityObserver");
  const rejection = rejectUnknownFields(input, fields);
  if (rejection !== undefined) return rejection;

  const rawKey = input.idempotencyKey;
  if (
    rawKey !== undefined &&
    (typeof rawKey !== "string" || !rawKey || rawKey.length > MAX_DELIVERY_IDEMPOTENCY_KEY_LENGTH)
  ) {
    return badRequest(
      `Expected 'idempotencyKey' to be a nonempty string of at most ${String(MAX_DELIVERY_IDEMPOTENCY_KEY_LENGTH)} characters.`,
    );
  }

  const shared = parseSharedTurnFields(input);
  if (shared instanceof Response) return shared;

  let answers: readonly ValidatedAnswer[] | undefined;
  if (input.answers !== undefined) {
    if (!Array.isArray(input.answers) || input.answers.length === 0) {
      return badRequest("Expected 'answers' to be a non-empty array.");
    }
    answers = input.answers.filter(isAnswer);
    if (answers.length !== input.answers.length) {
      return badRequest("Expected every 'answers' entry to match the HITL response schema.");
    }
  }

  const turnPolicy = input.turnPolicy;
  if (turnPolicy !== undefined && turnPolicy !== "queue" && turnPolicy !== "steer") {
    return badRequest("Expected 'turnPolicy' to be either 'queue' or 'steer'.");
  }
  if (shared.message === undefined && answers === undefined) {
    return badRequest("Expected a non-empty 'message' or a non-empty 'answers' array.");
  }
  if (shared.message !== undefined && answers !== undefined) {
    return badRequest("'message' and 'answers' are mutually exclusive.");
  }

  return {
    inbox: typeof input.inbox === "string" ? input.inbox : undefined,
    ...shared,
    answers,
    turnPolicy,
    ...(typeof rawKey === "string" && { idempotencyKey: rawKey }),
  };
}

async function parseOptionalStringField(
  req: Request,
  field: string,
  allowNull = false,
): Promise<Record<string, string | null> | Response> {
  const payload = await parseOptionalJsonRequest(req);
  if (payload instanceof Response) return payload;
  const rejection = rejectUnknownFields(payload, [field]);
  if (rejection !== undefined) return rejection;
  const val = payload[field];
  if (val === undefined) return {};
  if (allowNull && val === null) return { [field]: null };
  if (typeof val !== "string" || !val) {
    return badRequest(
      `Expected '${field}' to be a non-empty string${allowNull ? " or null" : ""}.`,
    );
  }
  return { [field]: val };
}

export const parseCancelTurnBody = (req: Request) =>
  parseOptionalStringField(req, "turnId", true) as Promise<{ turnId?: string | null } | Response>;

export const parseResetBody = (req: Request) =>
  parseOptionalStringField(req, "reason") as Promise<{ readonly reason?: string } | Response>;

export async function parseSessionControlBody(
  req: Request,
): Promise<Record<string, unknown> | Response> {
  const payload = await parseOptionalJsonRequest(req);
  return payload instanceof Response ? payload : (rejectUnknownFields(payload, []) ?? payload);
}

export async function parseOptionalJsonRequest(
  req: Request,
): Promise<Record<string, unknown> | Response> {
  let text: string;
  try {
    text = await req.text();
  } catch {
    return badRequest("Unreadable request body.");
  }
  if (text.trim().length === 0) return {};
  try {
    const payload: unknown = JSON.parse(text);
    return isPlainObject(payload) ? payload : badRequest("Expected a JSON object.");
  } catch {
    return badRequest("Invalid JSON body.");
  }
}

export const requireSessionId = (params: Readonly<Record<string, string>>): string | Response =>
  params.sessionId || badRequest("Missing session id.");

export async function createSessionStreamResponse(
  request: Request,
  session: Session,
): Promise<Response> {
  const startIndex = parseStartIndex(request);
  if (startIndex instanceof Response) return startIndex;
  const rawFollow = new URL(request.url).searchParams.get("follow");
  const follow = rawFollow !== "0" && rawFollow !== "false";
  const includeTailIndex = !follow || parseIncludeTailIndex(request);
  const needsTail = includeTailIndex || (startIndex !== undefined && startIndex < 0);
  const canOpenEarly = startIndex === undefined || startIndex >= 0;
  const canPeekEarly = !follow && canOpenEarly && (startIndex ?? 0) === 0 && needsTail;

  const openStream = (f: boolean, start: number, tail?: Promise<number>) =>
    internalSession(session).getLineStream({
      follow: f,
      startIndex: start,
      ...(tail !== undefined && { tailIndex: tail }),
    });

  try {
    const tailInfoPromise = needsTail ? readStreamTailInfo(session) : undefined;
    const tailIndexPromise = tailInfoPromise?.then((info) => info.tailIndex);
    const streamVersionPromise = tailInfoPromise?.then((info) => info.streamVersion);
    for (const p of [tailInfoPromise, tailIndexPromise, streamVersionPromise]) p?.catch(() => {});

    const early = canOpenEarly ? openStream(follow, startIndex ?? 0, tailIndexPromise) : undefined;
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
      if (tailInfoPromise !== undefined) ({ tailIndex, streamVersion } = await tailInfoPromise);
      if (canPeekEarly) {
        if (currentSessions.has(session.id) || (tailIndex !== undefined && tailIndex < 0)) {
          v26 = false;
        } else if (streamVersion === EVE_MESSAGE_STREAM_VERSION) {
          rememberCurrentSession(session.id);
          v26 = false;
        } else {
          const peeked = await readFirstLine(await early!, request.signal);
          lines = prependLine(peeked, peeked.reader);
          v26 = !peeked.done && isV26Line(peeked.value);
          if (!peeked.done && !v26) rememberCurrentSession(session.id);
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
        lines = v26LineStream(await openStream(live, 0, live ? undefined : tailIndexPromise), from);
      }
    } else if (lines === undefined) {
      lines = await (early ?? openStream(follow, from, tailIndexPromise));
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

export function rememberCurrentSession(sessionId: string): void {
  if (currentSessions.has(sessionId)) return;
  if (currentSessions.size >= 10_000) {
    const oldest = currentSessions.values().next();
    if (!oldest.done) currentSessions.delete(oldest.value);
  }
  currentSessions.add(sessionId);
}

async function readStreamTailInfo(
  session: Session,
): Promise<{ readonly tailIndex: number; readonly streamVersion?: string }> {
  const internal = internalSession(session);
  if (internal.getStreamTailInfo) return await internal.getStreamTailInfo();
  if (currentSessions.has(session.id) || !internal.getStreamVersion) {
    return { tailIndex: await internal.getStreamTailIndex() };
  }
  const [tailIndex, streamVersion] = await Promise.all([
    internal.getStreamTailIndex(),
    readStoredStreamVersion(session),
  ]);
  return { streamVersion, tailIndex };
}

async function readFirstLine(stream: ReadableStream<unknown>, signal?: AbortSignal) {
  if (signal?.aborted) {
    void stream.cancel().catch(() => {});
    throw new Error("Session stream read was aborted.");
  }
  const reader = stream.getReader();
  const read = reader.read();
  read.catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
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
    const { done, value } = await Promise.race([guard, read]);
    return { done, reader, value };
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function prependLine(
  first: { readonly done: boolean; readonly value?: unknown },
  reader: ReadableStreamDefaultReader<unknown>,
): ReadableStream<unknown> {
  let sent = first.done;
  return new ReadableStream<unknown>({
    async pull(controller) {
      if (!sent) {
        sent = true;
        return controller.enqueue(first.value);
      }
      if (first.done) return controller.close();
      const next = await reader.read();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel: (reason) => reader.cancel(reason).catch(() => {}),
  });
}

async function readStoredStreamVersion(session: Session): Promise<string | undefined> {
  try {
    return await internalSession(session).getStreamVersion?.();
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
  const open = (follow: boolean) =>
    internalSession(session).getLineStream({ follow, startIndex: 0 });
  const first = (async () => {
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

function parseMessageField(value: unknown): MessageContent | undefined | Response {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value || undefined;
  if (!Array.isArray(value)) {
    return badRequest("Expected 'message' to be a string or an array of text/file parts.");
  }
  if (value.length === 0) return undefined;
  if (value.length > MAX_MESSAGE_PARTS) {
    return badRequest(
      `Expected at most ${MAX_MESSAGE_PARTS} message parts. Combine text or reduce attachments.`,
    );
  }
  const parts: Array<MessageTextPart | MessageFilePart> = [];
  for (const raw of value) {
    if (raw === null || typeof raw !== "object") {
      return badRequest("Expected each message part to be an object.");
    }
    const p = raw as Record<string, unknown>;
    if (p.type === "text") {
      if (typeof p.text !== "string" || !p.text) {
        return badRequest("Text parts require a non-empty 'text' string.");
      }
      parts.push({ type: "text", text: p.text });
    } else if (p.type === "file") {
      if (typeof p.mediaType !== "string" || !p.mediaType) {
        return badRequest("File parts require a non-empty 'mediaType' string.");
      }
      if (typeof p.data !== "string") {
        return badRequest("File parts require a 'data' string (base64, data URL, or URL).");
      }
      if (hasInternalRefScheme(p.data)) {
        return badRequest("File part 'data' must not use a framework-internal ref scheme.");
      }
      parts.push({
        type: "file",
        mediaType: p.mediaType,
        data: p.data,
        ...(typeof p.filename === "string" && p.filename && { filename: p.filename }),
      });
    } else {
      return badRequest(`Unsupported message part type "${String(p.type)}". Use 'text' or 'file'.`);
    }
  }
  return parts;
}

export function checkUploadPolicy(
  body: ParsedCreateBody | ParsedSessionMessageBody,
  policy: UploadPolicy,
): Response | null {
  const violations = body.message ? collectUploadPolicyViolations(body.message, policy) : [];
  const [first] = violations;
  return first
    ? Response.json(
        {
          error: formatUploadPolicyViolation(first),
          ok: false,
          violations: violations.map((v) => ({ ...v })),
        },
        { status: first.kind === "too-large" ? 413 : 415 },
      )
    : null;
}

function parseClientContextField(value: unknown): ClientContextValue | Response | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "string") return value || undefined;
  if (Array.isArray(value)) {
    if (value.length === 0) return undefined;
    return value.every((e) => typeof e === "string" && e.length > 0)
      ? value
      : badRequest("Expected 'clientContext' array entries to be non-empty strings.");
  }
  if (value === null || typeof value !== "object") {
    return badRequest("Expected 'clientContext' to be a string, string array, or JSON object.");
  }
  try {
    return parseJsonObject(value);
  } catch {
    return badRequest("Expected 'clientContext' to be a JSON-serializable object.");
  }
}

export const parseIncludeTailIndex = (request: Request): boolean => {
  const raw = new URL(request.url).searchParams.get("includeTailIndex");
  return raw === "1" || raw === "true";
};

export function parseStartIndex(request: Request): number | undefined | Response {
  const raw = new URL(request.url).searchParams.get("startIndex");
  if (raw === null) return undefined;
  const parsed = Number(raw);
  return /^-?\d+$/.test(raw) && Number.isSafeInteger(parsed)
    ? parsed
    : badRequest("Expected startIndex to be an integer.");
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
    heartbeat = lease = undefined;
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
      if (lineLimit === 0) return controller.terminate();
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
      if (++lineCount === lineLimit) {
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
