import { createHmac } from "node:crypto";
import { Server as HttpServer, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { Server as HttpsServer } from "node:https";

import { timingSafeEqualStrings } from "#internal/nitro/dev-client-address.js";
import { eveGlobal } from "#shared/eve-global.js";
import { isLoopbackHostname } from "#shared/network-address.js";

export const DEVELOPMENT_PROXY_SECRET_ENV = "EVE_DEV_PROXY_PROVENANCE_SECRET";

export const DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER = "x-eve-dev-proxy-client-address";
export const DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER =
  "x-eve-dev-proxy-client-address-signature";

export const UNKNOWN_PROXIED_CLIENT_ADDRESS = "unknown";

const PROXY_MARKER_HEADERS = [
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
];

function signProxyClientAddress(address: string, secret: string): string {
  return createHmac("sha256", secret).update(`eve-dev-proxy-client:${address}`).digest("base64url");
}

function firstHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function readSignedProxyClientAddress(
  headers: IncomingHttpHeaders,
  secrets: Iterable<string>,
): string | undefined {
  const address = firstHeader(headers, DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER);
  const signatures = firstHeader(headers, DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER);
  if (address === undefined || address.length === 0 || signatures === undefined) return undefined;
  const presented = signatures.split(",").map((signature) => signature.trim());
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    const expected = signProxyClientAddress(address, secret);
    if (presented.some((signature) => timingSafeEqualStrings(signature, expected))) {
      return address;
    }
  }
  return undefined;
}

function deleteProxyProvenance(headers: IncomingHttpHeaders): void {
  delete headers[DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER];
  delete headers[DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER];
}

export function stampProxyClientAddress(
  headers: IncomingHttpHeaders,
  peer: string | undefined,
  secrets: ReadonlySet<string>,
): void {
  if (secrets.size === 0) return;
  const existing =
    peer !== undefined && isLoopbackHostname(peer)
      ? readSignedProxyClientAddress(headers, secrets)
      : undefined;
  deleteProxyProvenance(headers);
  const address = existing ?? peer;
  if (address === undefined || address.length === 0) return;
  headers[DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER] = address;
  headers[DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER] = [...secrets]
    .map((secret) => signProxyClientAddress(address, secret))
    .join(",");
}

export function resolveDevelopmentClientAddress(
  headers: IncomingHttpHeaders,
  peer: string | undefined,
  proxySecret: string | undefined,
): string | undefined {
  const secret = proxySecret === "" ? undefined : proxySecret;
  const signed = secret === undefined ? undefined : readSignedProxyClientAddress(headers, [secret]);
  deleteProxyProvenance(headers);
  if (secret === undefined || peer === undefined || !isLoopbackHostname(peer)) return peer;
  if (signed !== undefined) return signed;
  return PROXY_MARKER_HEADERS.some((name) => headers[name] !== undefined)
    ? UNKNOWN_PROXIED_CLIENT_ADDRESS
    : peer;
}

interface ProxyProvenanceState {
  installed: boolean;
  readonly secrets: Set<string>;
}

export function installDevelopmentProxyProvenance(secret: string): () => void {
  const state = eveGlobal<ProxyProvenanceState>("eve.dev.proxyProvenance", () => ({
    installed: false,
    secrets: new Set(),
  }));
  state.secrets.add(secret);
  if (!state.installed) {
    state.installed = true;
    for (const prototype of [HttpServer.prototype, HttpsServer.prototype]) {
      const emit = prototype.emit;
      prototype.emit = function emitWithProxyProvenance(
        this: HttpServer,
        event: string | symbol,
        ...args: unknown[]
      ): boolean {
        if (event === "request" || event === "upgrade") {
          const request = args[0] as IncomingMessage;
          stampProxyClientAddress(
            request.headers,
            request.socket.remoteAddress ?? undefined,
            state.secrets,
          );
        }
        return emit.call(this, event, ...args);
      } as typeof prototype.emit;
    }
  }
  return () => {
    state.secrets.delete(secret);
  };
}
