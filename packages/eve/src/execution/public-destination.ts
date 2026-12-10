import { lookup } from "node:dns";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import type { Readable, Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

import { isBlockedDestinationHost } from "#shared/network-address.js";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);

export class UnsafeDestinationError extends Error {
  constructor(
    message = "URL must not target localhost, private, link-local, or reserved IP addresses.",
  ) {
    super(message);
    this.name = "UnsafeDestinationError";
  }
}

export interface PublicDestinationPolicy {
  readonly allowLoopback: boolean;
}

export interface PublicDestinationDispatcher {
  close(): Promise<void>;
  destroy(): Promise<void>;
}

type DispatcherRequestInit = Omit<RequestInit, "dispatcher"> & {
  readonly dispatcher: PublicDestinationDispatcher;
};

class NodeHttpPublicDispatcher implements PublicDestinationDispatcher {
  readonly lookup: LookupFunction;
  readonly activeRequests = new Set<ClientRequest>();

  constructor(lookupFunction: LookupFunction) {
    this.lookup = lookupFunction;
  }

  async close(): Promise<void> {
    await this.destroy();
  }

  async destroy(): Promise<void> {
    for (const request of this.activeRequests) {
      request.destroy();
    }
    this.activeRequests.clear();
  }
}

function isBunRuntime(): boolean {
  return (
    typeof (globalThis as { readonly Bun?: unknown }).Bun !== "undefined" ||
    typeof process.versions?.bun === "string"
  );
}

export function assertPublicHostname(hostname: string, policy: PublicDestinationPolicy): void {
  if (isBlockedDestinationHost(hostname, policy)) {
    throw new UnsafeDestinationError();
  }
}

export async function createPublicDispatcher(
  policy: PublicDestinationPolicy,
): Promise<PublicDestinationDispatcher> {
  const publicLookup = createPublicLookup(policy);
  if (isBunRuntime()) {
    return new NodeHttpPublicDispatcher(publicLookup);
  }
  const { Agent, Dispatcher1Wrapper } = await import("undici");
  return new Dispatcher1Wrapper(new Agent({ connect: { lookup: publicLookup } }));
}

export function findUnsafeDestinationError(error: unknown): UnsafeDestinationError | undefined {
  if (error instanceof UnsafeDestinationError) return error;
  return error instanceof Error && error.cause instanceof UnsafeDestinationError
    ? error.cause
    : undefined;
}

export function fetchWithDispatcher(
  url: string | URL,
  init: DispatcherRequestInit,
): Promise<Response> {
  if (init.dispatcher instanceof NodeHttpPublicDispatcher) {
    return fetchWithNodeHttp(url, init, init.dispatcher);
  }
  const fetchWithUndici = fetch as typeof fetch &
    ((input: string | URL, init: DispatcherRequestInit) => Promise<Response>);
  return fetchWithUndici(url, init);
}

async function fetchWithNodeHttp(
  url: string | URL,
  init: DispatcherRequestInit,
  dispatcher: NodeHttpPublicDispatcher,
): Promise<Response> {
  const signal = init.signal ?? undefined;
  if (signal?.aborted) {
    throw abortReason(signal);
  }

  const parsedUrl = typeof url === "string" ? new URL(url) : url;
  const transport = selectNodeHttpTransport(parsedUrl.protocol);
  const method = (init.method ?? "GET").toUpperCase();
  const body = await encodeRequestBody(init.body);

  if (signal?.aborted) {
    throw abortReason(signal);
  }

  const headers = buildNodeHttpHeaders(init.headers, body);

  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    let onBodyAbort: ((reason: unknown) => void) | undefined;

    const cleanupAbort = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(error);
    };

    const resolveOnce = (response: Response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };

    const onAbort = () => {
      const reason = abortReason(signal!);
      if (onBodyAbort !== undefined) {
        onBodyAbort(reason);
        return;
      }
      rejectOnce(reason);
      req.destroy(toError(reason));
    };

    const req = transport(
      parsedUrl,
      {
        agent: false,
        headers,
        lookup: dispatcher.lookup,
        method,
      },
      (res) => {
        const status = res.statusCode ?? 200;
        const statusText = res.statusMessage ?? "";

        if (init.redirect === "error" && REDIRECT_STATUSES.has(status)) {
          res.destroy();
          req.destroy();
          rejectOnce(new TypeError("Unexpected redirect."));
          return;
        }

        const responseHeaders = buildResponseHeaders(res.rawHeaders);

        if (method === "HEAD" || NULL_BODY_STATUSES.has(status)) {
          res.resume();
          cleanupAbort();
          resolveOnce(new Response(null, { headers: responseHeaders, status, statusText }));
          return;
        }

        const responseBody = createResponseBodyStream(res, req, cleanupAbort, (abortHandler) => {
          onBodyAbort = abortHandler;
        });

        resolveOnce(new Response(responseBody, { headers: responseHeaders, status, statusText }));
      },
    );

    dispatcher.activeRequests.add(req);
    req.on("close", () => {
      dispatcher.activeRequests.delete(req);
    });
    req.on("error", (error) => {
      rejectOnce(error);
    });

    if (signal !== undefined) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (body !== undefined) {
      req.end(body);
    } else {
      req.end();
    }
  });
}

function selectNodeHttpTransport(protocol: string): typeof httpRequest {
  if (protocol === "https:") {
    return httpsRequest;
  }
  if (protocol === "http:") {
    return httpRequest;
  }
  throw new TypeError(`Unsupported protocol: ${protocol}`);
}

async function encodeRequestBody(body: RequestInit["body"]): Promise<Uint8Array | undefined> {
  if (body === undefined || body === null) {
    return undefined;
  }
  if (typeof body === "string") {
    return new TextEncoder().encode(body);
  }
  if (body instanceof Uint8Array) {
    return body;
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  return new Uint8Array(await new Response(body).arrayBuffer());
}

function buildNodeHttpHeaders(
  input: RequestInit["headers"],
  body: Uint8Array | undefined,
): Record<string, string> {
  const headers = new Headers(input);
  if (!headers.has("accept-encoding")) {
    headers.set("accept-encoding", "gzip, deflate, br");
  }
  if (body !== undefined && !headers.has("content-length")) {
    headers.set("content-length", String(body.byteLength));
  }
  const result: Record<string, string> = {};
  for (const [key, value] of headers) {
    result[key] = value;
  }
  return result;
}

function buildResponseHeaders(rawHeaders: readonly string[]): Headers {
  const headers = new Headers();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    headers.append(rawHeaders[index]!, rawHeaders[index + 1]!);
  }
  return headers;
}

function createDecompressor(encoding: string): Transform | undefined {
  if (encoding === "gzip" || encoding === "x-gzip") {
    return createGunzip();
  }
  if (encoding === "deflate") {
    return createInflate();
  }
  if (encoding === "br") {
    return createBrotliDecompress();
  }
  return undefined;
}

function decodeResponseStream(res: IncomingMessage): {
  readonly output: Readable;
  readonly streams: readonly Transform[];
} {
  if (res.headers["content-length"] === "0") {
    return { output: res, streams: [] };
  }

  const header = res.headers["content-encoding"];
  const raw = Array.isArray(header) ? header.join(",") : header;
  if (raw === undefined || raw.trim() === "") {
    return { output: res, streams: [] };
  }

  const encodings = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part !== "" && part !== "identity");

  if (encodings.length === 0) {
    return { output: res, streams: [] };
  }

  const transforms: Transform[] = [];
  for (let index = encodings.length - 1; index >= 0; index--) {
    const transform = createDecompressor(encodings[index]!);
    if (transform === undefined) {
      for (const created of transforms) {
        created.destroy();
      }
      return { output: res, streams: [] };
    }
    transforms.push(transform);
  }

  let current: Readable = res;
  for (const transform of transforms) {
    current.pipe(transform);
    current = transform;
  }

  return { output: current, streams: transforms };
}

function createResponseBodyStream(
  res: IncomingMessage,
  req: ClientRequest,
  cleanup: () => void,
  registerAbort: (handler: (reason: unknown) => void) => void,
): ReadableStream<Uint8Array> {
  const { output, streams } = decodeResponseStream(res);
  let closed = false;

  const destroyAll = () => {
    for (const stream of streams) {
      stream.destroy();
    }
    res.destroy();
    req.destroy();
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const fail = (error: unknown) => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.error(error);
      };

      registerAbort((reason) => {
        fail(reason);
        destroyAll();
      });

      output.on("data", (chunk: Buffer | Uint8Array | string) => {
        if (closed) return;
        const bytes =
          typeof chunk === "string"
            ? new TextEncoder().encode(chunk)
            : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
        controller.enqueue(bytes);
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          output.pause();
        }
      });

      output.on("end", () => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.close();
      });

      output.on("error", (error) => {
        fail(error);
        destroyAll();
      });

      for (const intermediate of [res, ...streams]) {
        if (intermediate !== output) {
          intermediate.on("error", (error) => {
            output.destroy(error);
          });
        }
      }

      res.on("aborted", () => {
        fail(new Error("Response stream aborted."));
        destroyAll();
      });

      res.on("close", () => {
        if (!res.complete) {
          fail(new Error("Response stream closed prematurely."));
          destroyAll();
        }
      });
    },
    pull() {
      output.resume();
    },
    cancel() {
      closed = true;
      cleanup();
      destroyAll();
    },
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function toError(reason: unknown): Error {
  return reason instanceof Error ? reason : new Error(String(reason));
}

function createPublicLookup(policy: PublicDestinationPolicy): LookupFunction {
  return (hostname, lookupOptions, callback) => {
    lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error !== null) {
        callback(error, "", 0);
        return;
      }

      if (addresses.some(({ address }) => isBlockedDestinationHost(address, policy))) {
        callback(new UnsafeDestinationError(), "", 0);
        return;
      }

      const matchingAddresses =
        lookupOptions.family === undefined || lookupOptions.family === 0
          ? addresses
          : addresses.filter(({ family }) => family === lookupOptions.family);

      if (matchingAddresses.length === 0) {
        const error = new Error(
          `Unable to resolve URL hostname "${hostname}" in the requested IP family.`,
        );
        Object.assign(error, { code: "ENOTFOUND" });
        callback(error, "", 0);
        return;
      }

      if (lookupOptions.all === true) {
        callback(null, matchingAddresses);
        return;
      }

      const selected = matchingAddresses[0]!;
      callback(null, selected.address, selected.family);
    });
  };
}

export async function readBoundedResponse(
  response: Response,
  maxResponseSize: number,
): Promise<Response> {
  const declaredLength = parseContentLength(response.headers.get("content-length"));

  if (declaredLength !== undefined && declaredLength > maxResponseSize) {
    await cancelResponseBody(response);
    throw new ResponseTooLargeError(maxResponseSize);
  }

  const body = await readBoundedBody(response, maxResponseSize);
  const responseBody = body.byteLength === 0 ? null : Uint8Array.from(body).buffer;

  return new Response(responseBody, {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function parseContentLength(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

async function readBoundedBody(response: Response, maxResponseSize: number): Promise<Uint8Array> {
  if (response.body === null) {
    return new Uint8Array();
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let byteLength = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }

      byteLength += value.byteLength;
      if (byteLength > maxResponseSize) {
        await reader.cancel();
        throw new ResponseTooLargeError(maxResponseSize);
      }

      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const body = new Uint8Array(byteLength);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function cancelResponseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {}
}

export class ResponseTooLargeError extends Error {
  constructor(maxResponseSize: number) {
    super(`Response too large (exceeds ${maxResponseSize} bytes).`);
    this.name = "ResponseTooLargeError";
  }
}
