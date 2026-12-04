import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import { networkInterfaces } from "node:os";

import { DEVELOPMENT_WORKFLOW_SECRET_ENV } from "#internal/application/dev-transport.js";
import { isLoopbackHostname } from "#shared/network-address.js";

export const DEVELOPMENT_CLIENT_ADDRESS_HEADER = "x-eve-dev-client-address";
export const DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER = "x-eve-dev-client-address-signature";
export const DEVELOPMENT_CLIENT_UNVERIFIED_HEADER = "x-eve-dev-client-unverified";

const UNVERIFIED_CLIENT_PAYLOAD = "unverified proxied client";

export type DevelopmentClientAddress = string | null | undefined;

export function stampDevelopmentClientAddress(
  headers: Headers | IncomingHttpHeaders,
  address: DevelopmentClientAddress,
  secret: string | undefined,
): void {
  deleteHeader(headers, DEVELOPMENT_CLIENT_ADDRESS_HEADER);
  deleteHeader(headers, DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER);
  deleteHeader(headers, DEVELOPMENT_CLIENT_UNVERIFIED_HEADER);
  if (address === undefined || address === "" || secret === undefined || secret.length === 0) {
    return;
  }
  if (address === null) {
    setHeader(headers, DEVELOPMENT_CLIENT_UNVERIFIED_HEADER, "1");
  } else {
    setHeader(headers, DEVELOPMENT_CLIENT_ADDRESS_HEADER, address);
  }
  setHeader(
    headers,
    DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER,
    signClientAddress(address ?? UNVERIFIED_CLIENT_PAYLOAD, secret),
  );
}

export function readTrustedDevelopmentClient(
  headers: Headers,
  secret: string | undefined,
): DevelopmentClientAddress {
  const signature = headers.get(DEVELOPMENT_CLIENT_ADDRESS_SIGNATURE_HEADER);
  if (signature === null) return undefined;
  const address = headers.get(DEVELOPMENT_CLIENT_ADDRESS_HEADER);
  if (address !== null) {
    return isTrustedDevelopmentClientAddress(address, signature, secret) ? address : undefined;
  }
  return headers.get(DEVELOPMENT_CLIENT_UNVERIFIED_HEADER) === "1" &&
    isTrustedDevelopmentClientAddress(UNVERIFIED_CLIENT_PAYLOAD, signature, secret)
    ? null
    : undefined;
}

export function readTrustedDevelopmentClientAddress(
  headers: Headers,
  secret: string | undefined,
): string | undefined {
  return readTrustedDevelopmentClient(headers, secret) ?? undefined;
}

export function readTrustedDevelopmentPeer(headers: Headers): "local" | "remote" | undefined {
  const address = readTrustedDevelopmentClient(
    headers,
    process.env[DEVELOPMENT_WORKFLOW_SECRET_ENV],
  );
  if (address === undefined) return undefined;
  return address !== null && isLocalMachineAddress(address) ? "local" : "remote";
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
