import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

import { getSlackSimulatorRuntime } from "#channels/slack/testing/simulator.js";
import {
  bearerTokenMatches,
  decodeSlackRequestPayload,
  parseControlSeed,
} from "#channels/slack/testing/wire.js";
import type {
  SlackActionRequestOptions,
  SlackCustomEventRequestOptions,
  SlackMessageRequestOptions,
  SlackShortcutRequestOptions,
  SlackSimulatedAction,
  SlackSimulator,
  SlackSimulatorChannelOptions,
  SlackSimulatorServer,
  SlackSimulatorServerOptions,
  SlackSlashCommandRequestOptions,
  SlackStopRequestOptions,
  SlackViewClosedRequestOptions,
  SlackViewSubmissionRequestOptions,
} from "#channels/slack/testing/types.js";
import { isObject, readNonEmptyString } from "#shared/guards.js";

const DEFAULT_MAX_API_BODY_BYTES = 1_024 * 1_024;
const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1_024 * 1_024;
const MAX_CONTROL_CALLS_LIMIT = 500;
const MAX_WAIT_TIMEOUT_MS = 60_000;
const SERVER_HEADERS_TIMEOUT_MS = 10_000;
const SERVER_REQUEST_TIMEOUT_MS = 30_000;
const ALLOWED_BIND_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);
const LOOPBACK_BOUND_ADDRESSES: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
]);

const activeServersBySimulator = new WeakSet<SlackSimulator>();

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body exceeds Slack simulator limit.");
    this.name = "BodyTooLargeError";
  }
}

function assertPositiveByteLimit(
  value: number | undefined,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive safe integer.`);
  }
  return value;
}

function isAllowedLoopbackHeaders(
  headers: IncomingHttpHeaders,
  allowedHosts: ReadonlySet<string>,
  allowedOrigins: ReadonlySet<string>,
): boolean {
  if (headers.host === undefined || !allowedHosts.has(headers.host)) return false;
  if (headers.origin !== undefined && !allowedOrigins.has(headers.origin)) return false;
  return true;
}

function exceedsDeclaredContentLength(request: IncomingMessage, maxBytes: number): boolean {
  const raw = request.headers["content-length"];
  if (raw === undefined) return false;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > maxBytes;
}

async function readBoundedBuffer(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
  if (exceedsDeclaredContentLength(request, maxBytes)) {
    throw new BodyTooLargeError();
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk)
        : Buffer.from(String(chunk));
    total += buffer.byteLength;
    if (total > maxBytes) throw new BodyTooLargeError();
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

function writeJson(
  response: ServerResponse,
  statusCode: number,
  payload: Record<string, unknown>,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  if (response.headersSent) return;
  response.statusCode = statusCode;
  response.setHeader("content-type", "application/json");
  if (extraHeaders !== undefined) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      response.setHeader(key, value);
    }
  }
  response.end(JSON.stringify(payload));
}

async function writeFetchResponse(response: ServerResponse, result: Response): Promise<void> {
  if (response.headersSent) return;
  response.statusCode = result.status;
  for (const [key, value] of result.headers.entries()) {
    response.setHeader(key, value);
  }
  const bytes = Buffer.from(await result.arrayBuffer());
  response.end(bytes);
}

function readOptionalStringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function readOptionalBooleanField(
  record: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

function parseDeliverMessageOptions(
  raw: Record<string, unknown>,
  url: string,
): SlackMessageRequestOptions {
  const text = readOptionalStringField(raw, "text");
  if (text === undefined) throw new TypeError("message delivery requires string field text.");
  const channelId = readOptionalStringField(raw, "channelId");
  const userId = readOptionalStringField(raw, "userId");
  const botId = readOptionalStringField(raw, "botId");
  const subtype = readOptionalStringField(raw, "subtype");
  const ts = readOptionalStringField(raw, "ts");
  const threadTs = readOptionalStringField(raw, "threadTs");
  const editedTs = readOptionalStringField(raw, "editedTs");
  const previousText = readOptionalStringField(raw, "previousText");
  const eventId = readOptionalStringField(raw, "eventId");
  const dm = readOptionalBooleanField(raw, "dm");
  const codeChannel = readOptionalBooleanField(raw, "codeChannel");
  const mention = readOptionalBooleanField(raw, "mention");
  const seed = readOptionalBooleanField(raw, "seed");
  return {
    ...(botId !== undefined && { botId }),
    ...(channelId !== undefined && { channelId }),
    ...(codeChannel !== undefined && { codeChannel }),
    ...(dm !== undefined && { dm }),
    ...(editedTs !== undefined && { editedTs }),
    ...(eventId !== undefined && { eventId }),
    ...(mention !== undefined && { mention }),
    ...(previousText !== undefined && { previousText }),
    ...(seed !== undefined && { seed }),
    ...(subtype !== undefined && { subtype }),
    text,
    ...(threadTs !== undefined && { threadTs }),
    ...(ts !== undefined && { ts }),
    url,
    ...(userId !== undefined && { userId }),
  };
}

function parseDeliverActionOptions(
  raw: Record<string, unknown>,
  url: string,
): SlackActionRequestOptions {
  if (!isObject(raw.action)) throw new TypeError("action delivery requires an action object.");
  const actionRecord = raw.action;
  const channelId = readNonEmptyString(actionRecord.channelId);
  const messageTs = readNonEmptyString(actionRecord.messageTs);
  const actionId = readNonEmptyString(actionRecord.actionId);
  const label = readNonEmptyString(actionRecord.label);
  const type = readNonEmptyString(actionRecord.type);
  if (
    channelId === undefined ||
    messageTs === undefined ||
    actionId === undefined ||
    label === undefined ||
    (type !== "button" && type !== "static_select" && type !== "radio_buttons") ||
    !isObject(actionRecord.payload) ||
    !Array.isArray(actionRecord.messageBlocks)
  ) {
    throw new TypeError("Invalid action object in action delivery.");
  }
  const action: SlackSimulatedAction = {
    actionId,
    ...(readOptionalStringField(actionRecord, "blockId") !== undefined && {
      blockId: readOptionalStringField(actionRecord, "blockId"),
    }),
    channelId,
    ...(readOptionalStringField(actionRecord, "ephemeralUserId") !== undefined && {
      ephemeralUserId: readOptionalStringField(actionRecord, "ephemeralUserId"),
    }),
    isEphemeral: actionRecord.isEphemeral === true,
    label,
    messageBlocks: actionRecord.messageBlocks.filter(isObject),
    messageTs,
    payload: actionRecord.payload,
    ...(readOptionalStringField(actionRecord, "threadTs") !== undefined && {
      threadTs: readOptionalStringField(actionRecord, "threadTs"),
    }),
    type,
    ...(readOptionalStringField(actionRecord, "value") !== undefined && {
      value: readOptionalStringField(actionRecord, "value"),
    }),
  };
  const userId = readOptionalStringField(raw, "userId");
  const triggerId = readOptionalStringField(raw, "triggerId");
  const responseUrl = readOptionalStringField(raw, "responseUrl");
  return {
    action,
    ...(responseUrl !== undefined && { responseUrl }),
    ...(triggerId !== undefined && { triggerId }),
    url,
    ...(userId !== undefined && { userId }),
  };
}

function parseDeliverViewSubmissionOptions(
  raw: Record<string, unknown>,
  url: string,
): SlackViewSubmissionRequestOptions {
  const callbackId = readNonEmptyString(raw.callbackId);
  if (callbackId === undefined) throw new TypeError("view_submission requires callbackId.");
  const userId = readOptionalStringField(raw, "userId");
  const viewId = readOptionalStringField(raw, "viewId");
  const privateMetadata = readOptionalStringField(raw, "privateMetadata");
  const stateValues = isObject(raw.stateValues)
    ? (raw.stateValues as Record<string, Record<string, Record<string, unknown>>>)
    : undefined;
  return {
    callbackId,
    ...(privateMetadata !== undefined && { privateMetadata }),
    ...(stateValues !== undefined && { stateValues }),
    url,
    ...(userId !== undefined && { userId }),
    ...(viewId !== undefined && { viewId }),
  };
}

function parseDeliverViewClosedOptions(
  raw: Record<string, unknown>,
  url: string,
): SlackViewClosedRequestOptions {
  const callbackId = readNonEmptyString(raw.callbackId);
  if (callbackId === undefined) throw new TypeError("view_closed requires callbackId.");
  const userId = readOptionalStringField(raw, "userId");
  const viewId = readOptionalStringField(raw, "viewId");
  const privateMetadata = readOptionalStringField(raw, "privateMetadata");
  const isCleared = readOptionalBooleanField(raw, "isCleared");
  return {
    callbackId,
    ...(isCleared !== undefined && { isCleared }),
    ...(privateMetadata !== undefined && { privateMetadata }),
    url,
    ...(userId !== undefined && { userId }),
    ...(viewId !== undefined && { viewId }),
  };
}

function parseDeliverSlashCommandOptions(
  raw: Record<string, unknown>,
  url: string,
): SlackSlashCommandRequestOptions {
  const command = readNonEmptyString(raw.command);
  if (command === undefined) throw new TypeError("slash_command requires command.");
  const text = readOptionalStringField(raw, "text");
  const channelId = readOptionalStringField(raw, "channelId");
  const channelName = readOptionalStringField(raw, "channelName");
  const userId = readOptionalStringField(raw, "userId");
  const triggerId = readOptionalStringField(raw, "triggerId");
  const responseUrl = readOptionalStringField(raw, "responseUrl");
  return {
    ...(channelId !== undefined && { channelId }),
    ...(channelName !== undefined && { channelName }),
    command,
    ...(responseUrl !== undefined && { responseUrl }),
    ...(text !== undefined && { text }),
    ...(triggerId !== undefined && { triggerId }),
    url,
    ...(userId !== undefined && { userId }),
  };
}

function parseDeliverShortcutOptions(
  raw: Record<string, unknown>,
  url: string,
): SlackShortcutRequestOptions {
  const callbackId = readNonEmptyString(raw.callbackId);
  if (callbackId === undefined) throw new TypeError("shortcut requires callbackId.");
  const rawType = readOptionalStringField(raw, "type");
  const type = rawType === "shortcut" || rawType === "message_action" ? rawType : undefined;
  const userId = readOptionalStringField(raw, "userId");
  const channelId = readOptionalStringField(raw, "channelId");
  const messageTs = readOptionalStringField(raw, "messageTs");
  const messageText = readOptionalStringField(raw, "messageText");
  const triggerId = readOptionalStringField(raw, "triggerId");
  return {
    callbackId,
    ...(channelId !== undefined && { channelId }),
    ...(messageText !== undefined && { messageText }),
    ...(messageTs !== undefined && { messageTs }),
    ...(triggerId !== undefined && { triggerId }),
    ...(type !== undefined && { type }),
    url,
    ...(userId !== undefined && { userId }),
  };
}

function parseDeliverStopOptions(
  raw: Record<string, unknown>,
  url: string,
): SlackStopRequestOptions {
  const channelId = readNonEmptyString(raw.channelId);
  if (channelId === undefined) throw new TypeError("stop delivery requires channelId.");
  const threadTs = readOptionalStringField(raw, "threadTs");
  const userId = readOptionalStringField(raw, "userId");
  const eventId = readOptionalStringField(raw, "eventId");
  const streamingMessageTs = Array.isArray(raw.streamingMessageTs)
    ? raw.streamingMessageTs.filter((entry): entry is string => typeof entry === "string")
    : undefined;
  return {
    channelId,
    ...(eventId !== undefined && { eventId }),
    ...(streamingMessageTs !== undefined && { streamingMessageTs }),
    ...(threadTs !== undefined && { threadTs }),
    url,
    ...(userId !== undefined && { userId }),
  };
}

function parseDeliverEventOptions(
  raw: Record<string, unknown>,
  url: string,
): SlackCustomEventRequestOptions {
  if (!isObject(raw.event) || readNonEmptyString(raw.event.type) === undefined) {
    throw new TypeError("event delivery requires an event object with string type.");
  }
  const eventId = readOptionalStringField(raw, "eventId");
  return {
    event: raw.event as Record<string, unknown> & { readonly type: string },
    ...(eventId !== undefined && { eventId }),
    url,
  };
}

async function serializeRequest(request: Request): Promise<{
  readonly body: string;
  readonly headers: Record<string, string>;
  readonly url: string;
}> {
  const headers: Record<string, string> = {};
  for (const [key, value] of request.headers.entries()) {
    headers[key] = value;
  }
  return {
    body: await request.clone().text(),
    headers,
    url: request.url,
  };
}

/**
 * Starts a hardened loopback HTTP server (`127.0.0.1` or `localhost`) backed by a
 * {@link SlackSimulator}.
 *
 * Enforces runtime loopback binding, `Host`/`Origin` validation against DNS rebinding, `Bearer`
 * authentication on `/api/*` and `/files/*`, pre-read capability checks on `/uploads/*` and
 * `/actions/*`, streaming byte caps, immediate socket cleanup on `close()`, and optional
 * `Bearer`-authenticated `/_control/*` routes (`seed`, `deliver`, `calls`, `actions`, `wait`,
 * `state`, `reset`) for cross-process CLIs and evals.
 */
export async function startSlackSimulatorServer(
  simulator: SlackSimulator,
  options: SlackSimulatorServerOptions = {},
): Promise<SlackSimulatorServer> {
  if (activeServersBySimulator.has(simulator)) {
    throw new Error("This SlackSimulator already has a running server. Close it first.");
  }

  const host = options.host ?? "127.0.0.1";
  if (!ALLOWED_BIND_HOSTS.has(host)) {
    throw new TypeError(
      `Slack simulator server host must be "127.0.0.1" or "localhost". Received: ${String(host)}`,
    );
  }
  const maxApiBodyBytes = assertPositiveByteLimit(
    options.maxApiBodyBytes,
    DEFAULT_MAX_API_BODY_BYTES,
    "maxApiBodyBytes",
  );
  const maxUploadBytes = assertPositiveByteLimit(
    options.maxUploadBytes,
    DEFAULT_MAX_UPLOAD_BYTES,
    "maxUploadBytes",
  );
  const enableControl = options.control === true;
  if (
    enableControl &&
    options.controlToken !== undefined &&
    options.controlToken.trim().length < 16
  ) {
    throw new TypeError("controlToken must be at least 16 characters long.");
  }
  const controlToken = enableControl
    ? (options.controlToken?.trim() ?? randomBytes(24).toString("hex"))
    : undefined;
  const runtime = getSlackSimulatorRuntime(simulator);

  let origin = "";
  let allowedHosts: ReadonlySet<string> = new Set();
  let allowedOrigins: ReadonlySet<string> = new Set();

  async function handleControlDeliver(
    rawPayload: unknown,
    response: ServerResponse,
  ): Promise<void> {
    if (!isObject(rawPayload)) {
      writeJson(response, 400, { error: "invalid_deliver_payload", ok: false });
      return;
    }
    const kind = readNonEmptyString(rawPayload.kind);
    const targetUrl = readNonEmptyString(rawPayload.url);
    if (kind === undefined || targetUrl === undefined) {
      writeJson(response, 400, { error: "kind and url are required", ok: false });
      return;
    }

    let signedRequest: Request;
    let metadata: Record<string, unknown> = {};
    try {
      switch (kind) {
        case "message": {
          const built = runtime.buildMessageRequestWithOrigin(
            parseDeliverMessageOptions(rawPayload, targetUrl),
            origin,
          );
          signedRequest = built.request;
          metadata = {
            channelId: built.channelId,
            ...(built.threadTs !== undefined && { threadTs: built.threadTs }),
            ts: built.ts,
          };
          break;
        }
        case "action":
          signedRequest = runtime.buildActionRequestWithOrigin(
            parseDeliverActionOptions(rawPayload, targetUrl),
            origin,
          );
          break;
        case "view_submission":
          signedRequest = simulator.viewSubmissionRequest(
            parseDeliverViewSubmissionOptions(rawPayload, targetUrl),
          );
          break;
        case "view_closed":
          signedRequest = simulator.viewClosedRequest(
            parseDeliverViewClosedOptions(rawPayload, targetUrl),
          );
          break;
        case "slash_command":
          signedRequest = runtime.buildSlashCommandRequestWithOrigin(
            parseDeliverSlashCommandOptions(rawPayload, targetUrl),
            origin,
          );
          break;
        case "shortcut":
          signedRequest = simulator.shortcutRequest(
            parseDeliverShortcutOptions(rawPayload, targetUrl),
          );
          break;
        case "stop":
          signedRequest = simulator.stopRequest(parseDeliverStopOptions(rawPayload, targetUrl));
          break;
        case "event":
          signedRequest = simulator.eventRequest(parseDeliverEventOptions(rawPayload, targetUrl));
          break;
        default:
          writeJson(response, 400, { error: `unsupported_deliver_kind: ${kind}`, ok: false });
          return;
      }
    } catch (error) {
      writeJson(response, 400, {
        error: error instanceof Error ? error.message : String(error),
        ok: false,
      });
      return;
    }

    const serialized = await serializeRequest(signedRequest);
    if (rawPayload.forward === true) {
      const parsedTarget = URL.parse(targetUrl);
      if (
        parsedTarget === null ||
        parsedTarget.protocol !== "http:" ||
        !ALLOWED_BIND_HOSTS.has(parsedTarget.hostname)
      ) {
        writeJson(response, 400, {
          error: "forward only permits loopback http:// URLs",
          ok: false,
        });
        return;
      }
      const forwarded = await fetch(signedRequest);
      writeJson(response, 200, {
        ...metadata,
        body: await forwarded.text().catch(() => ""),
        ok: forwarded.ok,
        request: serialized,
        status: forwarded.status,
      });
      return;
    }
    writeJson(response, 200, { ...metadata, ok: true, request: serialized });
  }

  async function handleControl(
    url: URL,
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    if (controlToken === undefined) {
      response.statusCode = 404;
      response.end("not found");
      return;
    }
    if (!bearerTokenMatches(request.headers.authorization, controlToken)) {
      writeJson(response, 401, { error: "unauthorized", ok: false });
      return;
    }
    if (url.pathname === "/_control/calls" && request.method === "GET") {
      const since = Number(url.searchParams.get("since") ?? "0");
      const rawLimit = Number(url.searchParams.get("limit") ?? String(MAX_CONTROL_CALLS_LIMIT));
      const limit = Math.max(
        1,
        Math.min(
          MAX_CONTROL_CALLS_LIMIT,
          Number.isFinite(rawLimit) ? rawLimit : MAX_CONTROL_CALLS_LIMIT,
        ),
      );
      writeJson(response, 200, { calls: simulator.callsSince(since).slice(0, limit), ok: true });
      return;
    }
    if (url.pathname === "/_control/actions" && request.method === "GET") {
      const channelId = url.searchParams.get("channelId");
      if (!channelId) {
        writeJson(response, 400, { error: "channelId is required", ok: false });
        return;
      }
      const threadTs = url.searchParams.get("threadTs") ?? undefined;
      const actionId = url.searchParams.get("actionId") ?? undefined;
      const label = url.searchParams.get("label") ?? undefined;
      const value = url.searchParams.get("value") ?? undefined;
      writeJson(response, 200, {
        actions: simulator.findActions({
          ...(actionId !== undefined && { actionId }),
          channelId,
          ...(label !== undefined && { label }),
          ...(threadTs !== undefined && { threadTs }),
          ...(value !== undefined && { value }),
        }),
        ok: true,
      });
      return;
    }
    if (url.pathname === "/_control/wait" && request.method === "GET") {
      const since = Number(url.searchParams.get("since") ?? "0");
      const rawTimeout = Number(url.searchParams.get("timeoutMs") ?? "5000");
      const timeoutMs = Math.max(
        1,
        Math.min(MAX_WAIT_TIMEOUT_MS, Number.isFinite(rawTimeout) ? rawTimeout : 5_000),
      );
      try {
        const call = await simulator.waitForCall(() => true, { since, timeoutMs });
        writeJson(response, 200, { call, ok: true });
      } catch {
        writeJson(response, 200, { call: null, ok: true, timedOut: true });
      }
      return;
    }
    if (url.pathname === "/_control/state" && request.method === "GET") {
      writeJson(response, 200, { ok: true, state: runtime.snapshotState(origin) });
      return;
    }
    if (url.pathname === "/_control/seed" && request.method === "POST") {
      const rawBody = (await readBoundedBuffer(request, maxApiBodyBytes)).toString("utf8");
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        writeJson(response, 400, { error: "invalid_json", ok: false });
        return;
      }
      const parsed = parseControlSeed(parsedJson);
      if (!parsed.ok) {
        writeJson(response, 400, { error: parsed.error, ok: false });
        return;
      }
      simulator.seed(parsed.value);
      writeJson(response, 200, { ok: true });
      return;
    }
    if (url.pathname === "/_control/deliver" && request.method === "POST") {
      const rawBody = (await readBoundedBuffer(request, maxApiBodyBytes)).toString("utf8");
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        writeJson(response, 400, { error: "invalid_json", ok: false });
        return;
      }
      await handleControlDeliver(parsedJson, response);
      return;
    }
    if (url.pathname === "/_control/reset" && request.method === "POST") {
      simulator.reset();
      writeJson(response, 200, { ok: true });
      return;
    }
    response.statusCode = 404;
    response.end("not found");
  }

  async function dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", origin);
    if (url.pathname.startsWith("/_control/")) {
      await handleControl(url, request, response);
      return;
    }
    if (url.pathname.startsWith("/api/")) {
      if (request.method !== "POST") {
        writeJson(response, 405, { error: "method_not_allowed", ok: false });
        return;
      }
      if (!runtime.authorizeBotToken(request.headers.authorization)) {
        writeJson(response, 200, { error: "invalid_auth", ok: false });
        return;
      }
      const method = url.pathname.slice("/api/".length);
      const rawBody = (await readBoundedBuffer(request, maxApiBodyBytes)).toString("utf8");
      const body = decodeSlackRequestPayload(request.headers["content-type"] ?? null, rawBody);
      const result = await runtime.invokeForOrigin(method, body, origin);
      await writeFetchResponse(response, result);
      return;
    }
    if (url.pathname.startsWith("/uploads/")) {
      if (request.method !== "POST") {
        writeJson(response, 405, { error: "method_not_allowed", ok: false });
        return;
      }
      const token = url.pathname.slice("/uploads/".length);
      if (!runtime.reserveUploadToken(token)) {
        writeJson(response, 404, { error: "file_not_found", ok: false });
        return;
      }
      try {
        const bytes = await readBoundedBuffer(request, maxUploadBytes);
        const outcome = runtime.completeUploadBytes(token, bytes);
        if (!outcome.ok) {
          writeJson(response, outcome.status, { error: outcome.error, ok: false });
          return;
        }
        response.statusCode = 200;
        response.end("ok");
      } catch (error) {
        runtime.releaseUploadReservation(token);
        throw error;
      }
      return;
    }
    if (url.pathname.startsWith("/files/")) {
      if (request.method !== "GET") {
        writeJson(response, 405, { error: "method_not_allowed", ok: false });
        return;
      }
      if (!runtime.authorizeBotToken(request.headers.authorization)) {
        writeJson(response, 401, { error: "invalid_auth", ok: false });
        return;
      }
      const fileId = url.pathname.slice("/files/".length).split("/")[0];
      const entry = fileId !== undefined ? runtime.getFileEntry(fileId) : undefined;
      if (entry === undefined) {
        response.statusCode = 404;
        response.end("not found");
        return;
      }
      response.statusCode = 200;
      response.setHeader("content-type", entry.mediaType);
      response.end(Buffer.from(entry.bytes));
      return;
    }
    if (url.pathname.startsWith("/actions/")) {
      if (request.method !== "POST") {
        writeJson(response, 405, { error: "method_not_allowed", ok: false });
        return;
      }
      const token = url.pathname.slice("/actions/".length);
      if (!runtime.hasActionToken(token)) {
        writeJson(response, 401, { error: "expired_token", ok: false });
        return;
      }
      const rawBody = (await readBoundedBuffer(request, maxApiBodyBytes)).toString("utf8");
      const body = decodeSlackRequestPayload(request.headers["content-type"] ?? null, rawBody);
      const result = runtime.handleActionCallback(token, body, origin);
      if (!result.ok) {
        writeJson(response, result.status, { error: result.error, ok: false });
        return;
      }
      response.statusCode = 200;
      response.end("ok");
      return;
    }
    response.statusCode = 404;
    response.end("not found");
  }

  const server = createServer((request, response) => {
    if (!isAllowedLoopbackHeaders(request.headers, allowedHosts, allowedOrigins)) {
      writeJson(response, 403, {
        error: `forbidden_origin (expected Host 127.0.0.1:${port} or localhost:${port})`,
        ok: false,
      });
      return;
    }
    void dispatch(request, response).catch((error: unknown) => {
      if (error instanceof BodyTooLargeError) {
        writeJson(
          response,
          413,
          { error: "payload_too_large", ok: false },
          { connection: "close" },
        );
        request.destroy();
        return;
      }
      writeJson(response, 500, { error: "internal_error", ok: false });
    });
  });
  server.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
  server.requestTimeout = SERVER_REQUEST_TIMEOUT_MS;

  server.listen(options.port ?? 0, host);
  await once(server, "listening");
  const address = server.address();
  if (
    address === null ||
    typeof address === "string" ||
    !LOOPBACK_BOUND_ADDRESSES.has(address.address)
  ) {
    server.close();
    throw new Error("Slack simulator server must bind a loopback TCP address.");
  }
  const port = address.port;
  origin = `http://${host}:${port}`;
  allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  activeServersBySimulator.add(simulator);

  const apiBaseUrl = `${origin}/api/`;
  const fileBaseUrl = `${origin}/files/`;

  return {
    apiBaseUrl,
    botToken: simulator.botToken,
    channelOptions(): SlackSimulatorChannelOptions {
      return {
        api: { apiBaseUrl, fileBaseUrl },
        credentials: {
          botToken: simulator.botToken,
          signingSecret: simulator.signingSecret,
        },
      };
    },
    close: () =>
      new Promise<void>((resolve) => {
        activeServersBySimulator.delete(simulator);
        server.closeAllConnections();
        server.close(() => resolve());
      }),
    ...(controlToken !== undefined && { controlToken }),
    fileBaseUrl,
    host,
    origin,
    port,
    signingSecret: simulator.signingSecret,
  };
}
