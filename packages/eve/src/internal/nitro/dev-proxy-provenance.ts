import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { Server as HttpServer, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { Server as HttpsServer } from "node:https";
import { join } from "node:path";

import { resolveDevelopmentStateDirectory } from "#internal/application/dev-environment.js";
import {
  type DevelopmentClientAddress,
  isLocalMachineAddress,
  timingSafeEqualStrings,
} from "#internal/nitro/dev-client-address.js";
import { eveGlobal } from "#shared/eve-global.js";

export const DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER = "x-eve-dev-proxy-client-address";
export const DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER =
  "x-eve-dev-proxy-client-address-signature";

const PROXY_SECRET_FILE_NAME = "dev-proxy-secret";

const FORWARDING_HEADERS = [
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
];

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function readOptionalSecret(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNodeErrorWithCode(error, "ENOENT")) return undefined;
    throw error;
  }
}

export async function readDevelopmentProxySecret(appRoot: string): Promise<string> {
  const directory = resolveDevelopmentStateDirectory(appRoot);
  const path = join(directory, PROXY_SECRET_FILE_NAME);
  const existing = await readOptionalSecret(path);
  if (existing !== undefined) return existing;

  await mkdir(directory, { recursive: true });
  const candidate = `${path}.${randomUUID()}`;
  await writeFile(candidate, randomBytes(32).toString("base64url"), { mode: 0o600 });
  try {
    await link(candidate, path);
  } catch (error) {
    if (!isNodeErrorWithCode(error, "EEXIST")) await rename(candidate, path);
  } finally {
    await rm(candidate, { force: true });
  }
  return await readFile(path, "utf8");
}

function signProxyClientAddress(address: string, secret: string): string {
  return createHmac("sha256", secret).update(`eve-dev-proxy-client:${address}`).digest("base64url");
}

function firstHeader(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

function readSignedProxyClientAddress(
  headers: IncomingHttpHeaders,
  secrets: ReadonlySet<string>,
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

function readAppendedForwardedFor(headers: IncomingHttpHeaders): string | null {
  const hops = (firstHeader(headers, "x-forwarded-for") ?? "")
    .split(",")
    .map((hop) => hop.trim())
    .filter((hop) => hop.length > 0);
  return hops.findLast((hop) => !isLocalMachineAddress(hop)) ?? hops.at(-1) ?? null;
}

export function resolveDevelopmentClientAddress(
  headers: IncomingHttpHeaders,
  peer: string | undefined,
  secrets: ReadonlySet<string>,
): DevelopmentClientAddress {
  const signed = readSignedProxyClientAddress(headers, secrets);
  delete headers[DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER];
  delete headers[DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER];
  if (peer === undefined || !isLocalMachineAddress(peer)) return peer;
  if (signed !== undefined) return signed;
  if (!FORWARDING_HEADERS.some((name) => headers[name] !== undefined)) return peer;
  return process.env.__VERCEL_DEV_RUNNING === "1" ? readAppendedForwardedFor(headers) : null;
}

export function stampProxyClientAddress(
  headers: IncomingHttpHeaders,
  peer: string | undefined,
  secrets: ReadonlySet<string>,
): void {
  if (secrets.size === 0) return;
  const address = resolveDevelopmentClientAddress(headers, peer, secrets);
  if (address === null || address === undefined || address.length === 0) return;
  headers[DEVELOPMENT_PROXY_CLIENT_ADDRESS_HEADER] = address;
  headers[DEVELOPMENT_PROXY_CLIENT_ADDRESS_SIGNATURE_HEADER] = [...secrets]
    .map((secret) => signProxyClientAddress(address, secret))
    .join(",");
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
          stampProxyClientAddress(request.headers, request.socket.remoteAddress, state.secrets);
        }
        return emit.call(this, event, ...args);
      } as typeof prototype.emit;
    }
  }
  return () => {
    state.secrets.delete(secret);
  };
}

export async function trustDevelopmentProxyFor(appRoot: string): Promise<() => void> {
  return installDevelopmentProxyProvenance(await readDevelopmentProxySecret(appRoot));
}
