import { lookup } from "node:dns";
import http, { type ClientRequest, type IncomingMessage, type RequestOptions } from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { compose, Readable, Transform } from "node:stream";
import {
  constants as zlibConstants,
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
  createZstdDecompress,
} from "node:zlib";

import { isBlockedDestinationHost } from "#shared/network-address.js";

export const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const MAX_CONTENT_ENCODINGS = 5;
const ZSTD_MAX_WINDOW_LOG = 23;
const ZLIB_TOLERANT_OPTIONS = {
  finishFlush: zlibConstants.Z_SYNC_FLUSH,
  flush: zlibConstants.Z_SYNC_FLUSH,
} as const;
const BROTLI_TOLERANT_OPTIONS = {
  finishFlush: zlibConstants.BROTLI_OPERATION_FLUSH,
  flush: zlibConstants.BROTLI_OPERATION_FLUSH,
} as const;
const ZSTD_BOUNDED_OPTIONS = {
  finishFlush: zlibConstants.ZSTD_e_end,
  flush: zlibConstants.ZSTD_e_continue,
  params: { [zlibConstants.ZSTD_d_windowLogMax]: ZSTD_MAX_WINDOW_LOG },
} as const;

const DECODERS: Readonly<Record<string, () => Transform>> = {
  br: () => createBrotliDecompress(BROTLI_TOLERANT_OPTIONS),
  deflate: () => new DeflateDecoder(),
  gzip: () => createGunzip(ZLIB_TOLERANT_OPTIONS),
  "x-gzip": () => createGunzip(ZLIB_TOLERANT_OPTIONS),
  zstd: () => createZstdDecompress(ZSTD_BOUNDED_OPTIONS),
};

export class UnsafeDestinationError extends Error {
  constructor(
    message = "URL must not target localhost, private, link-local, or reserved IP addresses.",
  ) {
    super(message);
    this.name = "UnsafeDestinationError";
  }
}

export class ResponseTooLargeError extends Error {
  constructor(maxResponseSize: number) {
    super(`Response too large (exceeds ${maxResponseSize} bytes).`);
    this.name = "ResponseTooLargeError";
  }
}

export interface PublicDestinationPolicy {
  readonly allowLoopback: boolean;
  readonly allowPrivateNetworks?: boolean;
}

export interface PublicDestinationStreamInit {
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly method?: string;
  readonly redirect?: "error" | "manual";
  readonly signal?: AbortSignal;
}

export interface PublicDestinationRequestInit extends PublicDestinationStreamInit {
  readonly maxResponseSize: number;
}

export function assertPublicHostname(hostname: string, policy: PublicDestinationPolicy): void {
  if (isBlockedDestinationHost(hostname, policy)) {
    throw new UnsafeDestinationError();
  }
}

export async function requestPublicDestination(
  urlInput: string | URL,
  policy: PublicDestinationPolicy,
  init: PublicDestinationRequestInit,
): Promise<Response> {
  return await sendPublicNodeRequest(
    urlInput,
    policy,
    init,
    "gzip, deflate, br",
    (req, res, method) => handleResponse(req, res, method, init),
  );
}

export async function streamPublicDestination(
  urlInput: string | URL,
  policy: PublicDestinationPolicy,
  init: PublicDestinationStreamInit = {},
): Promise<Response> {
  return await sendPublicNodeRequest(urlInput, policy, init, "identity", async (req, res, method) =>
    handleStreamResponse(req, res, method, init),
  );
}

async function sendPublicNodeRequest(
  urlInput: string | URL,
  policy: PublicDestinationPolicy,
  init: PublicDestinationStreamInit,
  defaultAcceptEncoding: string,
  onResponse: (req: ClientRequest, res: IncomingMessage, method: string) => Promise<Response>,
): Promise<Response> {
  const parsedUrl = typeof urlInput === "string" ? new URL(urlInput) : urlInput;
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new UnsafeDestinationError("URL must use http or https.");
  }

  assertPublicHostname(parsedUrl.hostname, policy);

  const signal = init.signal;
  if (signal?.aborted) {
    throw abortReason(signal);
  }

  const requestUrl = stripUrlCredentials(parsedUrl);
  const method = (init.method ?? "GET").toUpperCase();
  const headers = buildRequestHeaders(init.headers, init.body, defaultAcceptEncoding);
  const sendRequest = requestUrl.protocol === "https:" ? https.request : http.request;
  const options: RequestOptions = {
    agent: false,
    headers,
    lookup: createPublicLookup(policy),
    method,
    ...(signal !== undefined && { signal }),
  };

  return await new Promise<Response>((resolve, reject) => {
    let settled = false;
    let responseReceived = false;
    let activeResponse: IncomingMessage | undefined;

    const resolveOnce = (response: Response) => {
      if (settled) return;
      settled = true;
      resolve(response);
    };

    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const req: ClientRequest = sendRequest(requestUrl, options, (res) => {
      responseReceived = true;
      activeResponse = res;
      try {
        void onResponse(req, res, method).then(resolveOnce, rejectOnce);
      } catch (error) {
        res.destroy();
        req.destroy();
        rejectOnce(error);
      }
    });

    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      req.destroy();
      rejectOnce(new TypeError("Protocol upgrades are not supported."));
    });

    req.on("error", (error) => {
      if (!responseReceived) {
        rejectOnce(signal?.aborted ? abortReason(signal) : error);
        return;
      }
      if (activeResponse !== undefined && !activeResponse.destroyed) {
        activeResponse.destroy(signal?.aborted ? undefined : error);
      }
    });

    req.on("close", () => {
      if (!responseReceived) {
        rejectOnce(
          signal?.aborted
            ? abortReason(signal)
            : new Error("Request closed before receiving a response."),
        );
      }
    });

    if (init.body !== undefined) {
      req.end(init.body, "utf8");
    } else {
      req.end();
    }
  });
}

function handleStreamResponse(
  req: ClientRequest,
  res: IncomingMessage,
  method: string,
  init: PublicDestinationStreamInit,
): Response {
  const status = res.statusCode ?? 0;
  const statusText = sanitizeStatusText(res.statusMessage ?? "");

  if (init.redirect === "error" && REDIRECT_STATUSES.has(status)) {
    destroyQuietly(res, req);
    throw new TypeError("Unexpected redirect response.");
  }

  if (status < 200 || status > 599) {
    destroyQuietly(res, req);
    throw new TypeError(`Invalid HTTP status code: ${status}`);
  }

  const headers = buildResponseHeaders(res.rawHeaders);

  if (
    NULL_BODY_STATUSES.has(status) ||
    method === "HEAD" ||
    (init.redirect === "manual" && REDIRECT_STATUSES.has(status) && headers.has("location"))
  ) {
    destroyQuietly(res, req);
    return new Response(null, { headers, status, statusText });
  }

  const encodings = parseContentEncodings(headers.get("content-encoding"));
  if (encodings === "too-many") {
    destroyQuietly(res, req);
    throw new Error(`Too many content-encoding layers (exceeds ${MAX_CONTENT_ENCODINGS}).`);
  }

  if (encodings.length > 0) {
    headers.delete("content-encoding");
    headers.delete("content-length");
  }

  return new Response(createStreamingBody(req, res, encodings, init.signal), {
    headers,
    status,
    statusText,
  });
}

function createStreamingBody(
  req: ClientRequest,
  res: IncomingMessage,
  encodings: readonly string[],
  signal: AbortSignal | undefined,
): ReadableStream<Uint8Array<ArrayBuffer>> {
  const ownedStreams: Array<Readable | Transform> = [res];
  let source: Readable = res;

  if (encodings.length > 0) {
    const decoders = encodings.map((encoding) => DECODERS[encoding]!());
    for (const decoder of decoders) {
      decoder.on("error", IGNORE_ERROR);
    }
    ownedStreams.push(...decoders);
    for (let index = 0; index < decoders.length; index += 1) {
      source = compose(source, decoders[index]!);
      if (index + 1 < decoders.length) {
        source.on("error", IGNORE_ERROR);
      }
      ownedStreams.push(source);
    }
  }

  let closed = false;
  let onAbort: (() => void) | undefined;
  const cleanup = () => {
    if (signal !== undefined && onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
      onAbort = undefined;
    }
  };

  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    start(controller) {
      onAbort = () => {
        if (closed) return;
        closed = true;
        cleanup();
        destroyQuietly(...ownedStreams, req);
        controller.error(abortReason(signal!));
      };
      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      source.on("data", (rawChunk: unknown) => {
        if (closed) return;
        const bytes = toUint8Array(rawChunk);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        controller.enqueue(copy);
        if ((controller.desiredSize ?? 1) <= 0) {
          source.pause();
        }
      });
      source.on("end", () => {
        if (closed) return;
        closed = true;
        cleanup();
        controller.close();
      });
      source.on("error", (error: unknown) => {
        if (closed) return;
        closed = true;
        cleanup();
        destroyQuietly(...ownedStreams, req);
        controller.error(signal?.aborted ? abortReason(signal) : error);
      });
      source.on("close", () => {
        if (closed) return;
        closed = true;
        cleanup();
        if (signal?.aborted) {
          controller.error(abortReason(signal));
        } else if (res.complete) {
          controller.close();
        } else {
          controller.error(new Error("Response stream closed before completion."));
        }
      });
    },
    pull() {
      if (!closed) {
        source.resume();
      }
    },
    cancel() {
      if (closed) return;
      closed = true;
      cleanup();
      destroyQuietly(...ownedStreams, req);
    },
  });
}

async function handleResponse(
  req: ClientRequest,
  res: IncomingMessage,
  method: string,
  init: PublicDestinationRequestInit,
): Promise<Response> {
  const status = res.statusCode ?? 0;
  const statusText = sanitizeStatusText(res.statusMessage ?? "");

  if (init.redirect === "error" && REDIRECT_STATUSES.has(status)) {
    destroyQuietly(res, req);
    throw new TypeError("Unexpected redirect response.");
  }

  if (status < 200 || status > 599) {
    destroyQuietly(res, req);
    throw new TypeError(`Invalid HTTP status code: ${status}`);
  }

  const headers = buildResponseHeaders(res.rawHeaders);

  if (
    NULL_BODY_STATUSES.has(status) ||
    method === "HEAD" ||
    (init.redirect === "manual" && REDIRECT_STATUSES.has(status) && headers.has("location"))
  ) {
    destroyQuietly(res, req);
    return new Response(null, { headers, status, statusText });
  }

  const declaredLength = parseContentLength(headers.get("content-length"));
  if (declaredLength !== undefined && declaredLength > init.maxResponseSize) {
    destroyQuietly(res, req);
    throw new ResponseTooLargeError(init.maxResponseSize);
  }

  const encodings = parseContentEncodings(headers.get("content-encoding"));
  if (encodings === "too-many") {
    destroyQuietly(res, req);
    throw new Error(`Too many content-encoding layers (exceeds ${MAX_CONTENT_ENCODINGS}).`);
  }

  const body = await readBoundedNodeBody(req, res, encodings, init.maxResponseSize, init.signal);
  const responseBody = body.byteLength === 0 ? null : body.buffer;
  return new Response(responseBody, { headers, status, statusText });
}

async function readBoundedNodeBody(
  req: ClientRequest,
  res: IncomingMessage,
  encodings: readonly string[],
  maxResponseSize: number,
  signal: AbortSignal | undefined,
): Promise<Uint8Array<ArrayBuffer>> {
  const ownedStreams: Array<Readable | Transform> = [res];
  const onAbort = () => {
    destroyQuietly(...ownedStreams, req);
  };

  if (signal !== undefined) {
    if (signal.aborted) {
      destroyQuietly(res, req);
      throw abortReason(signal);
    }
    signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    let stream: Readable = res;

    if (encodings.length > 0) {
      const iterator = res[Symbol.asyncIterator]();
      let firstChunk: Uint8Array | undefined;

      while (firstChunk === undefined) {
        const next = await iterator.next();
        if (signal?.aborted) {
          throw abortReason(signal);
        }
        if (next.done) {
          if (!res.complete) {
            throw new Error("Response stream closed before completion.");
          }
          return new Uint8Array();
        }
        const bytes = toUint8Array(next.value);
        if (bytes.byteLength > 0) {
          if (bytes.byteLength > maxResponseSize) {
            throw new ResponseTooLargeError(maxResponseSize);
          }
          firstChunk = bytes;
        }
      }

      const replay = Readable.from(replayChunks(firstChunk, iterator, maxResponseSize));
      const decoders = encodings.map((encoding) => DECODERS[encoding]!());
      replay.on("error", IGNORE_ERROR);
      for (const decoder of decoders) {
        decoder.on("error", IGNORE_ERROR);
      }
      ownedStreams.push(replay, ...decoders);
      stream = replay;
      for (let index = 0; index < decoders.length; index += 1) {
        stream = compose(stream, decoders[index]!);
        if (index + 1 < decoders.length) {
          stream.on("error", IGNORE_ERROR);
        }
        ownedStreams.push(stream);
      }
    }

    const chunks: Uint8Array[] = [];
    let byteLength = 0;

    for await (const rawChunk of stream) {
      if (signal?.aborted) {
        destroyQuietly(...ownedStreams, req);
        throw abortReason(signal);
      }
      const chunk = toUint8Array(rawChunk);
      byteLength += chunk.byteLength;
      if (byteLength > maxResponseSize) {
        destroyQuietly(...ownedStreams, req);
        throw new ResponseTooLargeError(maxResponseSize);
      }
      chunks.push(chunk);
    }

    if (signal?.aborted) {
      throw abortReason(signal);
    }

    if (!res.complete) {
      throw new Error("Response stream closed before completion.");
    }

    const body = new Uint8Array(byteLength);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return body;
  } catch (error) {
    if (signal?.aborted) {
      throw abortReason(signal);
    }
    throw error;
  } finally {
    if (signal !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
    destroyQuietly(...ownedStreams, req);
  }
}

async function* replayChunks(
  firstChunk: Uint8Array,
  iterator: AsyncIterableIterator<unknown>,
  maxWireBytes: number,
): AsyncGenerator<Uint8Array> {
  let wireBytes = firstChunk.byteLength;
  yield firstChunk;
  while (true) {
    const next = await iterator.next();
    if (next.done) return;
    const bytes = toUint8Array(next.value);
    if (bytes.byteLength > 0) {
      wireBytes += bytes.byteLength;
      if (wireBytes > maxWireBytes) {
        throw new ResponseTooLargeError(maxWireBytes);
      }
      yield bytes;
    }
  }
}

class DeflateDecoder extends Transform {
  #inner: Transform | undefined;
  #pendingByte: Buffer | undefined;

  override _read(size: number): void {
    this.#inner?.resume();
    super._read(size);
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (chunk.byteLength === 0) {
      callback();
      return;
    }

    let data = chunk;
    if (this.#inner === undefined) {
      if (this.#pendingByte !== undefined) {
        data = Buffer.concat([this.#pendingByte, chunk]);
        this.#pendingByte = undefined;
      } else if (chunk.byteLength === 1 && isPlausibleZlibHeaderStart(chunk[0]!)) {
        this.#pendingByte = Buffer.from(chunk);
        callback();
        return;
      }
      this.#initInner(data);
    }

    const inner = this.#inner!;
    if (inner.write(data)) {
      callback();
    } else {
      inner.once("drain", () => callback());
    }
  }

  override _flush(callback: (error?: Error | null) => void): void {
    if (this.#inner === undefined) {
      if (this.#pendingByte === undefined) {
        callback();
        return;
      }
      const single = this.#pendingByte;
      this.#pendingByte = undefined;
      this.#initInner(single);
      this.#inner!.write(single);
    }

    let done = false;
    const finish = (error?: Error | null) => {
      if (done) return;
      done = true;
      callback(error ?? undefined);
    };
    const inner = this.#inner!;
    inner.once("end", () => finish());
    inner.once("error", (error) => finish(error));
    inner.end();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.#inner !== undefined && !this.#inner.destroyed) {
      this.#inner.on("error", () => {});
      this.#inner.destroy();
    }
    callback(error);
  }

  #initInner(firstBytes: Buffer): void {
    const inner = isZlibHeader(firstBytes)
      ? createInflate(ZLIB_TOLERANT_OPTIONS)
      : createInflateRaw(ZLIB_TOLERANT_OPTIONS);
    this.#inner = inner;
    inner.on("data", (decoded: Buffer) => {
      if (!this.push(decoded)) {
        inner.pause();
      }
    });
    inner.on("error", (error) => {
      if (!this.destroyed) {
        this.destroy(error);
      }
    });
  }
}

function isPlausibleZlibHeaderStart(firstByte: number): boolean {
  return (firstByte & 0x0f) === 0x08 && firstByte >> 4 <= 7;
}

function isZlibHeader(bytes: Buffer): boolean {
  if (bytes.byteLength < 2) {
    return false;
  }
  const b0 = bytes[0]!;
  const b1 = bytes[1]!;
  return isPlausibleZlibHeaderStart(b0) && ((b0 << 8) | b1) % 31 === 0;
}

function toUint8Array(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return new Uint8Array(Buffer.from(String(value)));
}

const IGNORE_ERROR = () => {};

function destroyQuietly(...targets: ReadonlyArray<Readable | Transform | ClientRequest>): void {
  for (const target of targets) {
    target.off("error", IGNORE_ERROR);
    target.on("error", IGNORE_ERROR);
    if (!target.destroyed) {
      target.destroy();
    }
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

function sanitizeStatusText(statusText: string): string {
  return statusText.replace(/[^\t\x20-\x7e\x80-\xff]/g, "");
}

function stripUrlCredentials(url: URL): URL {
  if (url.username === "" && url.password === "") {
    return url;
  }
  const sanitized = new URL(url.href);
  sanitized.username = "";
  sanitized.password = "";
  return sanitized;
}

function buildRequestHeaders(
  input: Readonly<Record<string, string>> | undefined,
  body: string | undefined,
  defaultAcceptEncoding: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  let hasAcceptEncoding = false;
  let hasContentLength = false;

  if (input !== undefined) {
    for (const [key, value] of Object.entries(input)) {
      headers[key] = value;
      const lower = key.toLowerCase();
      if (lower === "accept-encoding") hasAcceptEncoding = true;
      if (lower === "content-length") hasContentLength = true;
    }
  }

  if (!hasAcceptEncoding) {
    headers["accept-encoding"] = defaultAcceptEncoding;
  }

  if (body !== undefined && !hasContentLength) {
    headers["content-length"] = String(Buffer.byteLength(body, "utf8"));
  }

  return headers;
}

function buildResponseHeaders(rawHeaders: readonly string[]): Headers {
  const headers = new Headers();
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!;
    const value = rawHeaders[index + 1]!;
    try {
      headers.append(name, value);
    } catch {}
  }
  return headers;
}

function parseContentEncodings(contentEncoding: string | null): readonly string[] | "too-many" {
  if (contentEncoding === null || contentEncoding.trim() === "") {
    return [];
  }

  const encodings = contentEncoding
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0 && part !== "identity")
    .reverse();

  if (encodings.length > MAX_CONTENT_ENCODINGS) {
    return "too-many";
  }

  return encodings.every((encoding) => Object.hasOwn(DECODERS, encoding)) ? encodings : [];
}

function parseContentLength(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }

  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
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
