import { lookup } from "node:dns";
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type RequestOptions,
} from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import { Transform, type Readable } from "node:stream";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
  createZstdDecompress,
} from "node:zlib";

import { isBlockedDestinationHost } from "#shared/network-address.js";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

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

export interface PublicDestinationRequestInit {
  readonly body?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly method?: string;
  readonly redirect?: "error" | "manual";
  readonly signal?: AbortSignal;
}

export function assertPublicHostname(hostname: string, policy: PublicDestinationPolicy): void {
  if (isBlockedDestinationHost(hostname, policy)) {
    throw new UnsafeDestinationError();
  }
}

export function findUnsafeDestinationError(error: unknown): UnsafeDestinationError | undefined {
  if (error instanceof UnsafeDestinationError) return error;
  return error instanceof Error && error.cause instanceof UnsafeDestinationError
    ? error.cause
    : undefined;
}

export function requestPublicDestination(
  urlInput: string | URL,
  policy: PublicDestinationPolicy,
  init: PublicDestinationRequestInit = {},
): Promise<Response> {
  const parsedUrl = typeof urlInput === "string" ? new URL(urlInput) : urlInput;
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return Promise.reject(new UnsafeDestinationError("URL must use http or https."));
  }

  try {
    assertPublicHostname(parsedUrl.hostname, policy);
  } catch (error) {
    return Promise.reject(error);
  }

  const signal = init.signal;
  if (signal?.aborted) {
    return Promise.reject(abortReason(signal));
  }

  const requestUrl = stripUrlCredentials(parsedUrl);
  const method = (init.method ?? "GET").toUpperCase();
  const headers = buildRequestHeaders(init.headers, init.body);
  const sendRequest = requestUrl.protocol === "https:" ? httpsRequest : httpRequest;
  const options: RequestOptions = {
    agent: false,
    headers,
    lookup: createPublicLookup(policy),
    method,
    ...(signal !== undefined && { signal }),
  };

  return new Promise<Response>((resolve, reject) => {
    let responseHandled = false;
    let onPostResponseError: ((error: Error) => void) | undefined;

    const req: ClientRequest = sendRequest(requestUrl, options, (res) => {
      responseHandled = true;
      const status = res.statusCode ?? 0;
      const statusText = res.statusMessage ?? "";

      if (init.redirect === "error" && REDIRECT_STATUSES.has(status)) {
        res.destroy();
        req.destroy();
        reject(new TypeError("Unexpected redirect response."));
        return;
      }

      if (status < 200 || status > 599) {
        res.destroy();
        req.destroy();
        reject(new TypeError(`Invalid HTTP status code: ${status}`));
        return;
      }

      const responseHeaders = buildResponseHeaders(res.rawHeaders);

      if (NULL_BODY_STATUSES.has(status) || method === "HEAD") {
        res.resume();
        resolve(
          new Response(null, {
            headers: responseHeaders,
            status,
            statusText,
          }),
        );
        return;
      }

      const { destroyAll, stream } = createDecodedResponseStream(
        req,
        res,
        responseHeaders.get("content-encoding"),
      );
      onPostResponseError = (error) => {
        destroyAll(error);
      };

      const body = toWebReadableStream(stream, destroyAll, signal);
      resolve(
        new Response(body, {
          headers: responseHeaders,
          status,
          statusText,
        }),
      );
    });

    req.on("error", (error) => {
      if (!responseHandled) {
        reject(error);
        return;
      }
      onPostResponseError?.(error);
    });

    if (init.body !== undefined) {
      req.end(init.body, "utf8");
    } else {
      req.end();
    }
  });
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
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
    headers["accept-encoding"] = "gzip, deflate, br";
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

function createDecodedResponseStream(
  req: ClientRequest,
  res: IncomingMessage,
  contentEncoding: string | null,
): { readonly destroyAll: (error?: Error) => void; readonly stream: Readable } {
  const encodings = parseContentEncodings(contentEncoding);
  const ownedStreams: Array<Readable | Transform> = [res];

  const destroyAll = (error?: Error) => {
    for (const owned of ownedStreams) {
      if (!owned.destroyed) {
        owned.destroy(error);
      }
    }
    if (!req.destroyed) {
      req.destroy();
    }
  };

  if (encodings.length === 0) {
    return { destroyAll, stream: res };
  }

  const output = createLazyDecompressStream(encodings, ownedStreams);
  ownedStreams.push(output);
  res.on("error", (error) => {
    if (!output.destroyed) {
      output.destroy(error);
    }
  });
  res.pipe(output);

  return { destroyAll, stream: output };
}

function parseContentEncodings(contentEncoding: string | null): readonly string[] {
  if (contentEncoding === null || contentEncoding.trim() === "") {
    return [];
  }

  const encodings = contentEncoding
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0 && part !== "identity")
    .reverse();

  for (const encoding of encodings) {
    if (
      encoding !== "gzip" &&
      encoding !== "x-gzip" &&
      encoding !== "deflate" &&
      encoding !== "br" &&
      encoding !== "zstd"
    ) {
      return [];
    }
  }

  return encodings;
}

function createLazyDecompressStream(
  encodings: readonly string[],
  ownedStreams: Array<Readable | Transform>,
): Transform {
  let pipelineHead: Transform | undefined;
  let pipelineTail: Transform | undefined;

  const wrapper = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      if (chunk.byteLength === 0) {
        callback();
        return;
      }

      if (pipelineHead === undefined) {
        const decoders = encodings.map((encoding, index) =>
          createDecoderForEncoding(encoding, index === 0 ? chunk : undefined),
        );
        for (const decoder of decoders) {
          ownedStreams.push(decoder);
        }
        for (let index = 0; index + 1 < decoders.length; index += 1) {
          const current = decoders[index]!;
          const next = decoders[index + 1]!;
          current.on("error", (error) => {
            if (!next.destroyed) next.destroy(error);
          });
          current.pipe(next);
        }
        pipelineHead = decoders[0]!;
        pipelineTail = decoders[decoders.length - 1]!;
        pipelineTail.on("data", (decoded: Buffer) => {
          wrapper.push(decoded);
        });
        pipelineTail.on("error", (error) => {
          if (!wrapper.destroyed) wrapper.destroy(error);
        });
      }

      const head = pipelineHead!;
      if (head.write(chunk)) {
        callback();
      } else {
        head.once("drain", () => callback());
      }
    },
    flush(callback) {
      if (pipelineHead === undefined || pipelineTail === undefined) {
        callback();
        return;
      }
      let done = false;
      const finish = (error?: Error | null) => {
        if (done) return;
        done = true;
        callback(error ?? undefined);
      };
      pipelineTail.once("end", () => finish());
      pipelineTail.once("error", (error) => finish(error));
      pipelineHead.end();
    },
  });

  return wrapper;
}

function createDecoderForEncoding(encoding: string, firstChunk?: Buffer): Transform {
  switch (encoding) {
    case "gzip":
    case "x-gzip":
      return createGunzip();
    case "deflate":
      if (
        firstChunk !== undefined &&
        firstChunk.byteLength > 0 &&
        (firstChunk[0]! & 0x0f) !== 0x08
      ) {
        return createInflateRaw();
      }
      return createInflate();
    case "br":
      return createBrotliDecompress();
    case "zstd":
      return createZstdDecompress();
    default:
      throw new Error(`Unsupported content-encoding: ${encoding}`);
  }
}

function toWebReadableStream(
  stream: Readable,
  destroyAll: (error?: Error) => void,
  signal?: AbortSignal,
): ReadableStream<Uint8Array> {
  let settled = false;
  let onAbort: (() => void) | undefined;

  const cleanup = () => {
    if (onAbort !== undefined && signal !== undefined) {
      signal.removeEventListener("abort", onAbort);
      onAbort = undefined;
    }
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const reason = abortReason(signal!);
        destroyAll(reason instanceof Error ? reason : undefined);
        controller.error(reason);
      };

      if (signal !== undefined) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }

      stream.on("data", (chunk: Buffer | Uint8Array) => {
        if (settled) return;
        controller.enqueue(
          chunk instanceof Uint8Array
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : new Uint8Array(Buffer.from(chunk)),
        );
        if (controller.desiredSize !== null && controller.desiredSize <= 0) {
          stream.pause();
        }
      });

      stream.once("end", () => {
        if (settled) return;
        settled = true;
        cleanup();
        controller.close();
      });

      stream.on("error", (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        destroyAll();
        controller.error(error);
      });

      stream.once("close", () => {
        if (settled) return;
        settled = true;
        cleanup();
        if (!stream.readableEnded) {
          controller.error(new Error("Response stream closed before completion."));
        }
      });
    },
    pull() {
      stream.resume();
    },
    cancel() {
      settled = true;
      cleanup();
      destroyAll();
    },
  });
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
