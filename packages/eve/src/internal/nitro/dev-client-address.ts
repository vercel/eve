import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import { networkInterfaces } from "node:os";

import { DEVELOPMENT_WORKFLOW_SECRET_ENV } from "#internal/application/dev-transport.js";
import { isLoopbackHostname } from "#shared/network-address.js";

export const DEVELOPMENT_CLIENT_ADDRESS_HEADER = "x-eve-dev-client-address";
export const DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER = "x-eve-dev-client-address-signature";
export const DEVELOPMENT_PROXY_PEER_HEADER = "x-eve-dev-proxy-peer";

const EVE_DEV_HTTP_SERVER_SYMBOL = Symbol.for("eve.dev.httpServer");

export function markEveDevHttpServer(server: object): void {
  Object.defineProperty(server, EVE_DEV_HTTP_SERVER_SYMBOL, {
    configurable: true,
    value: true,
  });
}

export function isEveDevHttpServer(server: object): boolean {
  return (
    (server as Partial<Record<typeof EVE_DEV_HTTP_SERVER_SYMBOL, true>>)[
      EVE_DEV_HTTP_SERVER_SYMBOL
    ] === true
  );
}

export function resolveDevelopmentClientAddress(
  headers: IncomingHttpHeaders,
  peer: string | undefined,
): string | undefined {
  if (peer === undefined || !isLoopbackHostname(peer)) {
    return peer;
  }
  const forwarded = headers[DEVELOPMENT_PROXY_PEER_HEADER];
  if (typeof forwarded === "string") {
    const trimmed = forwarded.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return peer;
}

export function stampDevelopmentProxyPeerHeader(req: {
  readonly headers: IncomingHttpHeaders;
  readonly rawHeaders?: string[];
  readonly socket?: { readonly remoteAddress?: string } | null;
}): void {
  delete req.headers[DEVELOPMENT_PROXY_PEER_HEADER];
  if (Array.isArray(req.rawHeaders)) {
    let writeIndex = 0;
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      if (req.rawHeaders[i]?.toLowerCase() === DEVELOPMENT_PROXY_PEER_HEADER) {
        continue;
      }
      req.rawHeaders[writeIndex] = req.rawHeaders[i]!;
      req.rawHeaders[writeIndex + 1] = req.rawHeaders[i + 1]!;
      writeIndex += 2;
    }
    req.rawHeaders.length = writeIndex;
  }
  const peer = req.socket?.remoteAddress;
  if (peer !== undefined && peer.length > 0) {
    req.headers[DEVELOPMENT_PROXY_PEER_HEADER] = peer;
    if (Array.isArray(req.rawHeaders)) {
      req.rawHeaders.push(DEVELOPMENT_PROXY_PEER_HEADER, peer);
    }
  }
}

export function matchesEveRoutePrefix(
  url: string | undefined,
  prefixes: Iterable<string>,
): boolean {
  if (url === undefined) {
    return false;
  }
  const pathname = normalizeRequestPathname(url);
  if (pathname === undefined) {
    return false;
  }
  for (const prefix of prefixes) {
    if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

export function attachDevelopmentProxyPeerHeader(
  server: EventEmitter,
  prefixes: Iterable<string>,
): () => void {
  const onIncoming = (req: IncomingMessage): void => {
    if (matchesEveRoutePrefix(req.url, prefixes)) {
      stampDevelopmentProxyPeerHeader(req);
    }
  };
  server.prependListener("request", onIncoming);
  server.prependListener("upgrade", onIncoming);
  return () => {
    server.off("request", onIncoming);
    server.off("upgrade", onIncoming);
  };
}

export function stampDevelopmentClientAddress(
  headers: Headers | IncomingHttpHeaders,
  address: string | undefined,
  secret: string | undefined,
): void {
  deleteHeader(headers, DEVELOPMENT_CLIENT_ADDRESS_HEADER);
  deleteHeader(headers, DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER);
  if (
    address === undefined ||
    address.length === 0 ||
    secret === undefined ||
    secret.length === 0
  ) {
    return;
  }
  setHeader(headers, DEVELOPMENT_CLIENT_ADDRESS_HEADER, address);
  setHeader(
    headers,
    DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER,
    signClientAddress(address, secret),
  );
}

export function readTrustedDevelopmentClientAddress(
  headers: Headers,
  secret: string | undefined,
): string | undefined {
  const address = headers.get(DEVELOPMENT_CLIENT_ADDRESS_HEADER);
  const signature = headers.get(DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER);
  return address !== null &&
    signature !== null &&
    isTrustedDevelopmentClientAddress(address, signature, secret)
    ? address
    : undefined;
}

export function readTrustedDevelopmentPeer(headers: Headers): "local" | "remote" | undefined {
  const address = readTrustedDevelopmentClientAddress(
    headers,
    process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV],
  );
  if (address === undefined) return undefined;
  return isLocalMachineAddress(address) ? "local" : "remote";
}

export function isLocalMachineAddress(address: string): boolean {
  if (isLoopbackHostname(address)) return true;
  const unmapped = address
    .toLowerCase()
    .replace(/^\[(.*)\]$/u, "$1")
    .replace(/^::ffff:/u, "");
  return Object.values(networkInterfaces()).some((entries) =>
    entries?.some((entry) => entry.address.toLowerCase() === unmapped),
  );
}

export function isTrustedDevelopmentClientAddress(
  address: string,
  signature: string,
  secret: string | undefined,
): boolean {
  return (
    address.length > 0 &&
    signature.length > 0 &&
    secret !== undefined &&
    secret.length > 0 &&
    timingSafeEqualStrings(signature, signClientAddress(address, secret))
  );
}

export function timingSafeEqualStrings(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a).digest();
  const digestB = createHash("sha256").update(b).digest();
  return timingSafeEqual(digestA, digestB);
}

function normalizeRequestPathname(url: string): string | undefined {
  const withoutOrigin = url.startsWith("/") ? url : URL.parse(url)?.pathname;
  if (withoutOrigin === undefined) {
    return undefined;
  }
  const normalizedInput = withoutOrigin.startsWith("//")
    ? `/${withoutOrigin.replace(/^\/+/u, "")}`
    : withoutOrigin;
  const parsed = URL.parse(normalizedInput, "http://localhost");
  if (parsed === null) {
    return undefined;
  }
  try {
    return decodeURIComponent(parsed.pathname);
  } catch {
    return parsed.pathname;
  }
}

function signClientAddress(address: string, secret: string): string {
  return createHmac("sha256", secret).update(address).digest("base64url");
}

function deleteHeader(headers: Headers | IncomingHttpHeaders, name: string): void {
  if (headers instanceof Headers) {
    headers.delete(name);
    return;
  }
  delete headers[name];
}

function setHeader(headers: Headers | IncomingHttpHeaders, name: string, value: string): void {
  if (headers instanceof Headers) {
    headers.set(name, value);
    return;
  }
  headers[name] = value;
}
