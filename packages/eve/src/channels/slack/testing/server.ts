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
  parseControlDeliver,
  parseControlSeed,
} from "#channels/slack/testing/wire.js";
import type {
  SlackSimulator,
  SlackSimulatorChannelOptions,
  SlackSimulatorServer,
  SlackSimulatorServerOptions,
} from "#channels/slack/testing/types.js";

const DEFAULT_MAX_API_BODY_BYTES = 1_024 * 1_024;
const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1_024 * 1_024;
const MAX_CONTROL_CALLS_LIMIT = 500;
const MAX_WAIT_TIMEOUT_MS = 60_000;
const FORWARD_TIMEOUT_MS = 15_000;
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

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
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

function toFetchHeaders(headers: IncomingHttpHeaders): Headers {
  const result = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const entry of value) result.append(key, entry);
    } else {
      result.set(key, value);
    }
  }
  return result;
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

function isLoopbackForwardTarget(urlString: string): boolean {
  const parsed = URL.parse(urlString);
  return (
    parsed !== null &&
    parsed.protocol === "http:" &&
    ALLOWED_BIND_HOSTS.has(parsed.hostname) &&
    parsed.username === "" &&
    parsed.password === ""
  );
}

/**
 * Starts a hardened loopback HTTP server (`127.0.0.1` or `localhost`) backed by a
 * {@link SlackSimulator}.
 *
 * Enforces runtime loopback binding, `Host`/`Origin` validation against DNS rebinding, `Bearer`
 * authentication on `/api/*` and `/files/*`, pre-read capability checks on `/uploads/*` and
 * `/actions/*`, streaming byte caps, immediate socket cleanup on `close()`, and opt-in
 * `Bearer`-authenticated `/_control/*` routes (`seed`, `deliver`, `calls`, `actions`, `wait`,
 * `state`, `reset`) for cross-process CLIs and evals.
 */
export async function startSlackSimulatorServer(
  simulator: SlackSimulator,
  options: SlackSimulatorServerOptions = {},
): Promise<SlackSimulatorServer> {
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
  if (options.controlToken !== undefined) {
    if (!enableControl) {
      throw new TypeError("controlToken requires control: true.");
    }
    if (options.controlToken.trim().length < 16) {
      throw new TypeError("controlToken must be at least 16 characters long.");
    }
  }
  if (activeServersBySimulator.has(simulator)) {
    throw new Error("This SlackSimulator already has a running server. Close it first.");
  }
  activeServersBySimulator.add(simulator);

  const controlToken = enableControl
    ? (options.controlToken?.trim() ?? randomBytes(24).toString("hex"))
    : undefined;
  const runtime = getSlackSimulatorRuntime(simulator);

  let origin = "";
  let expectedHostLabel = "";
  let allowedHosts: ReadonlySet<string> = new Set();
  let allowedOrigins: ReadonlySet<string> = new Set();

  async function handleControlDeliver(
    rawPayload: unknown,
    response: ServerResponse,
  ): Promise<void> {
    const parsed = parseControlDeliver(rawPayload);
    if (!parsed.ok) {
      writeJson(response, 400, { error: parsed.error, ok: false });
      return;
    }
    const data = parsed.value;
    const effectiveUrl = data.url ?? simulator.webhookUrl;
    if (data.forward === true && !isLoopbackForwardTarget(effectiveUrl)) {
      writeJson(response, 400, {
        error: "forward only permits credential-free loopback http:// URLs",
        ok: false,
      });
      return;
    }

    let signedRequest: Request;
    let metadata: Record<string, unknown> = {};
    try {
      switch (data.kind) {
        case "message": {
          const built = runtime.buildMessageRequestWithOrigin(data, origin);
          signedRequest = built.request;
          metadata = {
            channelId: built.channelId,
            ...(built.threadTs !== undefined && { threadTs: built.threadTs }),
            ts: built.ts,
          };
          break;
        }
        case "action":
          signedRequest = runtime.buildActionRequestWithOrigin(data, origin);
          break;
        case "view_submission":
          signedRequest = simulator.viewSubmissionRequest(data);
          break;
        case "view_closed":
          signedRequest = simulator.viewClosedRequest(data);
          break;
        case "slash_command":
          signedRequest = runtime.buildSlashCommandRequestWithOrigin(data, origin);
          break;
        case "shortcut":
          signedRequest = simulator.shortcutRequest(data);
          break;
        case "stop":
          signedRequest = simulator.stopRequest(data);
          break;
        case "event":
          signedRequest = simulator.eventRequest(data);
          break;
      }
    } catch (error) {
      writeJson(response, 400, {
        error: error instanceof Error ? error.message : String(error),
        ok: false,
      });
      return;
    }

    const serialized = await serializeRequest(signedRequest);
    if (data.forward === true) {
      try {
        const forwarded = await fetch(signedRequest, {
          redirect: "error",
          signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
        });
        const responseBody = await readBoundedResponseText(forwarded, maxApiBodyBytes);
        writeJson(response, 200, {
          ...metadata,
          body: responseBody,
          ok: forwarded.ok,
          request: serialized,
          status: forwarded.status,
        });
      } catch (error) {
        writeJson(response, 502, {
          ...metadata,
          error: `forward_failed: ${error instanceof Error ? error.message : String(error)}`,
          ok: false,
          request: serialized,
        });
      }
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
      const rawSince = Number(url.searchParams.get("since") ?? "0");
      const since = Number.isInteger(rawSince) && rawSince > 0 ? rawSince : 0;
      const rawTimeout = Number(url.searchParams.get("timeoutMs") ?? "5000");
      const timeoutMs = Math.max(
        1,
        Math.min(MAX_WAIT_TIMEOUT_MS, Number.isFinite(rawTimeout) ? rawTimeout : 5_000),
      );
      const disconnectController = new AbortController();
      const onDisconnect = () => disconnectController.abort();
      request.once("close", onDisconnect);
      try {
        const call = await simulator.waitForCall(() => true, {
          signal: disconnectController.signal,
          since,
          timeoutMs,
        });
        writeJson(response, 200, { call, ok: true });
      } catch {
        if (!disconnectController.signal.aborted) {
          writeJson(response, 200, { call: null, ok: true, timedOut: true });
        }
      } finally {
        request.off("close", onDisconnect);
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
    if (url.pathname.startsWith("/actions/")) {
      if (request.method !== "POST") {
        writeJson(response, 405, { error: "method_not_allowed", ok: false });
        return;
      }
      const token = url.pathname.slice("/actions/".length);
      if (!runtime.hasActionToken(token)) {
        writeJson(response, 401, { error: "expired_url", ok: false });
        return;
      }
    }
    if (
      url.pathname.startsWith("/api/") &&
      !runtime.authorizeBotToken(request.headers.authorization)
    ) {
      writeJson(response, 200, { error: "invalid_auth", ok: false });
      return;
    }
    if (
      url.pathname.startsWith("/files/") &&
      !runtime.authorizeBotToken(request.headers.authorization)
    ) {
      writeJson(response, 401, { error: "invalid_auth", ok: false });
      return;
    }

    const method = request.method ?? "GET";
    const body =
      method === "GET" || method === "HEAD"
        ? undefined
        : new Uint8Array(await readBoundedBuffer(request, maxApiBodyBytes));
    const webRequest = new Request(url, {
      ...(body !== undefined && { body }),
      headers: toFetchHeaders(request.headers),
      method,
    });
    const result = await runtime.handleRequest(webRequest);
    await writeFetchResponse(response, result);
  }

  const server = createServer((request, response) => {
    if (!isAllowedLoopbackHeaders(request.headers, allowedHosts, allowedOrigins)) {
      writeJson(response, 403, {
        error: `forbidden_origin (expected Host ${expectedHostLabel})`,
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

  try {
    server.listen(options.port ?? 0, host);
    await once(server, "listening");
  } catch (error) {
    activeServersBySimulator.delete(simulator);
    throw error;
  }

  const address = server.address();
  if (
    address === null ||
    typeof address === "string" ||
    !LOOPBACK_BOUND_ADDRESSES.has(address.address)
  ) {
    activeServersBySimulator.delete(simulator);
    server.close();
    throw new Error("Slack simulator server must bind a loopback TCP address.");
  }
  const port = address.port;
  origin = `http://${host}:${port}`;
  expectedHostLabel = `127.0.0.1:${port} or localhost:${port}`;
  allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  const apiBaseUrl = `${origin}/api/`;
  const fileBaseUrl = `${origin}/files/`;
  let closePromise: Promise<void> | undefined;

  return {
    actionRequest: (requestOptions) => runtime.buildActionRequestWithOrigin(requestOptions, origin),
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
    close() {
      closePromise ??= new Promise<void>((resolve) => {
        activeServersBySimulator.delete(simulator);
        server.closeAllConnections();
        server.close(() => resolve());
      });
      return closePromise;
    },
    ...(controlToken !== undefined && { controlToken }),
    fileBaseUrl,
    host,
    messageRequest: (requestOptions) =>
      runtime.buildMessageRequestWithOrigin(requestOptions, origin).request,
    origin,
    port,
    signingSecret: simulator.signingSecret,
    slashCommandRequest: (requestOptions) =>
      runtime.buildSlashCommandRequestWithOrigin(requestOptions, origin),
  };
}
