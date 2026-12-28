import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";

import {
  decodeSlackRequestPayload,
  getSlackSimulatorInternalHooks,
} from "#channels/slack/testing/simulator.js";
import type {
  LocalSlackChannelOptionsInput,
  SlackJsonObject,
  SlackSimulator,
  SlackSimulatorChannelOptions,
  SlackSimulatorSeed,
  SlackSimulatorServer,
  SlackSimulatorServerOptions,
} from "#channels/slack/testing/types.js";
import { isObject } from "#shared/guards.js";

const DEFAULT_MAX_API_BODY_BYTES = 1_024 * 1_024;
const DEFAULT_MAX_UPLOAD_BYTES = 25 * 1_024 * 1_024;
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

class BodyTooLargeError extends Error {
  constructor() {
    super("Request body exceeds Slack simulator limit.");
    this.name = "BodyTooLargeError";
  }
}

function bearerMatches(authorization: string | undefined, expectedToken: string): boolean {
  if (authorization === undefined) return false;
  const expected = `Bearer ${expectedToken}`;
  const providedBytes = Buffer.from(authorization, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  if (providedBytes.byteLength !== expectedBytes.byteLength) return false;
  return timingSafeEqual(providedBytes, expectedBytes);
}

function isAllowedLoopbackHeaders(
  headers: IncomingHttpHeaders,
  expectedHost: string,
  expectedOrigin: string,
): boolean {
  if (headers.host !== expectedHost) return false;
  if (headers.origin !== undefined && headers.origin !== expectedOrigin) return false;
  return true;
}

async function readBoundedBuffer(request: IncomingMessage, maxBytes: number): Promise<Buffer> {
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

function writeJson(response: ServerResponse, statusCode: number, payload: SlackJsonObject): void {
  response.statusCode = statusCode;
  response.setHeader("content-type", "application/json");
  response.end(JSON.stringify(payload));
}

async function writeFetchResponse(response: ServerResponse, result: Response): Promise<void> {
  response.statusCode = result.status;
  for (const [key, value] of result.headers.entries()) {
    response.setHeader(key, value);
  }
  const bytes = Buffer.from(await result.arrayBuffer());
  response.end(bytes);
}

function normalizeLoopbackUrl(raw: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" || !LOOPBACK_HOSTS.has(parsed.hostname)) return undefined;
  if (parsed.search !== "" || parsed.hash !== "") return undefined;
  return parsed.href.endsWith("/") ? parsed.href : `${parsed.href}/`;
}

/**
 * Builds `slackChannel()` options pointing at a loopback Slack simulator server.
 *
 * Returns `undefined` in production (`VERCEL_ENV === "production"`), on any Vercel deployment
 * (`VERCEL === "1"`), or when `apiBaseUrl` is not a loopback `http:` URL without query/fragment.
 */
export function createLocalSlackChannelOptions(
  input: LocalSlackChannelOptionsInput,
): SlackSimulatorChannelOptions | undefined {
  const env = input.env ?? process.env;
  if (env.VERCEL === "1" || env.VERCEL_ENV === "production") return undefined;
  const apiBaseUrl = normalizeLoopbackUrl(input.apiBaseUrl);
  if (apiBaseUrl === undefined) return undefined;
  const defaultFileBaseUrl = `${new URL(apiBaseUrl).origin}/files/`;
  const fileBaseUrl =
    input.fileBaseUrl === undefined ? defaultFileBaseUrl : normalizeLoopbackUrl(input.fileBaseUrl);
  if (fileBaseUrl === undefined) return undefined;
  const botToken = input.botToken.trim();
  const signingSecret = input.signingSecret.trim();
  if (botToken.length === 0 || signingSecret.length === 0) return undefined;
  return {
    api: { apiBaseUrl, fileBaseUrl },
    credentials: { botToken, signingSecret },
  };
}

/**
 * Starts a hardened loopback HTTP server (`127.0.0.1` by default) serving a {@link SlackSimulator}.
 *
 * Enforces exact bound `Host` and `Origin` checks against DNS rebinding, requires the simulator's
 * `Bearer <botToken>` on `/api/*` and `/files/*`, authenticates `/uploads/*` and `/actions/*` with
 * single-use random tokens, caps streaming request/upload byte sizes, and optionally exposes
 * Bearer-authenticated `/_control/calls`, `/_control/seed`, and `/_control/state` routes for
 * cross-process CLI tools.
 */
export async function startSlackSimulatorServer(
  simulator: SlackSimulator,
  options: SlackSimulatorServerOptions = {},
): Promise<SlackSimulatorServer> {
  const host = options.host ?? "127.0.0.1";
  const maxApiBodyBytes = options.maxApiBodyBytes ?? DEFAULT_MAX_API_BODY_BYTES;
  const maxUploadBytes = options.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  const enableControl = options.control ?? true;
  const controlToken = enableControl
    ? (options.controlToken ?? randomBytes(24).toString("hex"))
    : undefined;
  const hooks = getSlackSimulatorInternalHooks(simulator);

  let expectedHost = "";
  let origin = "";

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
    if (!bearerMatches(request.headers.authorization, controlToken)) {
      writeJson(response, 401, { error: "unauthorized", ok: false });
      return;
    }
    if (url.pathname === "/_control/calls" && request.method === "GET") {
      const since = Number(url.searchParams.get("since") ?? "0");
      writeJson(response, 200, { calls: simulator.callsSince(since), ok: true });
      return;
    }
    if (url.pathname === "/_control/state" && request.method === "GET") {
      writeJson(response, 200, { ok: true, state: hooks.snapshotState() });
      return;
    }
    if (url.pathname === "/_control/seed" && request.method === "POST") {
      const rawBody = (await readBoundedBuffer(request, maxApiBodyBytes)).toString("utf8");
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        writeJson(response, 400, { error: "invalid_seed", ok: false });
        return;
      }
      if (!isObject(parsed)) {
        writeJson(response, 400, { error: "invalid_seed", ok: false });
        return;
      }
      simulator.seed(parsed as SlackSimulatorSeed);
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
      if (!hooks.authorizeToken(request.headers.authorization)) {
        writeJson(response, 401, { error: "invalid_auth", ok: false });
        return;
      }
      const method = url.pathname.slice("/api/".length);
      const rawBody = (await readBoundedBuffer(request, maxApiBodyBytes)).toString("utf8");
      const body = decodeSlackRequestPayload(request.headers["content-type"] ?? null, rawBody);
      const result = await hooks.invokeRaw(method, body);
      await writeFetchResponse(response, result);
      return;
    }
    if (url.pathname.startsWith("/uploads/")) {
      const token = url.pathname.slice("/uploads/".length);
      const bytes = await readBoundedBuffer(request, maxUploadBytes);
      if (!hooks.consumeUpload(token, bytes)) {
        writeJson(response, 404, { error: "file_not_found", ok: false });
        return;
      }
      response.statusCode = 200;
      response.end("ok");
      return;
    }
    if (url.pathname.startsWith("/files/")) {
      if (!hooks.authorizeToken(request.headers.authorization)) {
        writeJson(response, 401, { error: "invalid_auth", ok: false });
        return;
      }
      const fileId = url.pathname.slice("/files/".length).split("/")[0];
      const entry = fileId !== undefined ? hooks.getFileEntry(fileId) : undefined;
      if (entry === undefined) {
        response.statusCode = 404;
        response.end("not found");
        return;
      }
      response.statusCode = 200;
      response.setHeader("content-type", entry.file.mediaType);
      response.end(Buffer.from(entry.bytes));
      return;
    }
    if (url.pathname.startsWith("/actions/")) {
      const [channelId, messageTs, token] = url.pathname.slice("/actions/".length).split("/");
      if (channelId === undefined || messageTs === undefined || token === undefined) {
        response.statusCode = 404;
        response.end("not found");
        return;
      }
      const rawBody = (await readBoundedBuffer(request, maxApiBodyBytes)).toString("utf8");
      const body = decodeSlackRequestPayload(request.headers["content-type"] ?? null, rawBody);
      const result = hooks.handleActionUrl(channelId, messageTs, token, body);
      response.statusCode = result.status;
      response.end(result.ok ? "ok" : "unauthorized");
      return;
    }
    response.statusCode = 404;
    response.end("not found");
  }

  const server = createServer((request, response) => {
    if (!isAllowedLoopbackHeaders(request.headers, expectedHost, origin)) {
      writeJson(response, 403, { error: "forbidden_origin", ok: false });
      return;
    }
    void dispatch(request, response).catch((error: unknown) => {
      if (error instanceof BodyTooLargeError) {
        writeJson(response, 413, { error: "payload_too_large", ok: false });
        return;
      }
      writeJson(response, 500, {
        error: error instanceof Error ? error.message : String(error),
        ok: false,
      });
    });
  });

  server.listen(options.port ?? 0, host);
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Slack simulator server failed to bind a TCP port.");
  }
  const port = address.port;
  expectedHost = `${host}:${port}`;
  origin = `http://${expectedHost}`;
  hooks.setActiveOrigin(origin);

  return {
    apiBaseUrl: `${origin}/api/`,
    botToken: simulator.botToken,
    close: () =>
      new Promise<void>((resolve) => {
        hooks.setActiveOrigin(undefined);
        server.close(() => resolve());
      }),
    ...(controlToken !== undefined && { controlToken }),
    fileBaseUrl: `${origin}/files/`,
    host,
    origin,
    port,
    signingSecret: simulator.signingSecret,
  };
}
