import { randomBytes, randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { Server as HttpServer, type IncomingHttpHeaders, type IncomingMessage } from "node:http";
import { Server as HttpsServer } from "node:https";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  type DevelopmentClientAddress,
  isLocalMachineAddress,
  readTrustedDevelopmentClientAddress,
  stampDevelopmentClientAddress,
} from "#internal/nitro/dev-client-address.js";
import { eveGlobal } from "#shared/eve-global.js";
import { isErrnoCode } from "#shared/guards.js";
import { readOptionalFile } from "#shared/read-optional-file.js";

const FORWARDING_HEADERS = [
  "forwarded",
  "via",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
];

export async function readDevelopmentProxySecret(): Promise<string> {
  const directory = join(homedir(), ".eve");
  const path = join(directory, "dev-proxy-secret");
  const existing = await readOptionalFile(path);
  if (existing !== undefined) return existing;

  await mkdir(directory, { recursive: true, mode: 0o700 });
  const candidate = `${path}.${randomUUID()}`;
  await writeFile(candidate, randomBytes(32).toString("base64url"), { mode: 0o600 });
  try {
    await link(candidate, path);
  } catch (error) {
    if (!isErrnoCode(error, "EEXIST")) await rename(candidate, path);
  } finally {
    await rm(candidate, { force: true });
  }
  return await readFile(path, "utf8");
}

function readAppendedForwardedFor(headers: IncomingHttpHeaders): string | null {
  const forwardedFor = headers["x-forwarded-for"];
  const hops = (typeof forwardedFor === "string" ? forwardedFor : "")
    .split(",")
    .map((hop) => hop.trim())
    .filter((hop) => hop.length > 0);
  return hops.findLast((hop) => !isLocalMachineAddress(hop)) ?? hops.at(-1) ?? null;
}

export function resolveDevelopmentClientAddress(
  headers: IncomingHttpHeaders,
  peer: string | undefined,
  secret: string,
): DevelopmentClientAddress {
  const signed = readTrustedDevelopmentClientAddress(headers, secret) ?? undefined;
  if (peer === undefined || !isLocalMachineAddress(peer)) return peer;
  const forwarded = FORWARDING_HEADERS.some((name) => headers[name] !== undefined);
  const appended =
    forwarded && process.env.__VERCEL_DEV_RUNNING === "1"
      ? readAppendedForwardedFor(headers)
      : null;
  if (appended !== null && !isLocalMachineAddress(appended)) return appended;
  return signed ?? (forwarded ? appended : peer);
}

export async function trustDevelopmentProxy(): Promise<void> {
  const secret = await readDevelopmentProxySecret();
  eveGlobal("eve.dev.proxyProvenance", () => {
    for (const prototype of [HttpServer.prototype, HttpsServer.prototype]) {
      const emit = prototype.emit;
      prototype.emit = function emitWithProxyProvenance(
        this: HttpServer,
        event: string | symbol,
        ...args: unknown[]
      ): boolean {
        if (event === "request" || event === "upgrade") {
          const { headers, socket } = args[0] as IncomingMessage;
          const address = resolveDevelopmentClientAddress(headers, socket.remoteAddress, secret);
          stampDevelopmentClientAddress(headers, address ?? undefined, secret);
        }
        return emit.call(this, event, ...args);
      } as typeof prototype.emit;
    }
    return true;
  });
}
