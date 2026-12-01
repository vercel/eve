import { createHmac, timingSafeEqual } from "node:crypto";

export type SecretProvider = string | (() => string | Promise<string>);

export type WebhookVerifier = (request: Request, body: string) => unknown | Promise<unknown>;

export async function resolveSecret(
  provider: SecretProvider | undefined,
  envVar: string,
  missingMessage?: string,
): Promise<string> {
  const source = provider ?? process.env[envVar];
  if (!source) {
    throw new Error(missingMessage ?? `${envVar} is required.`);
  }
  const value = typeof source === "function" ? await source() : source;
  if (!value) {
    throw new Error(missingMessage ?? `${envVar} is required.`);
  }
  return value;
}

export function constantTimeCompare(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch {
    return false;
  }
}

export function hmacHex(
  secret: string,
  data: string,
  algorithm: "sha256" | "sha1" = "sha256",
): string {
  return createHmac(algorithm, secret).update(data).digest("hex");
}

export function hmacBase64(
  secret: string,
  data: string,
  algorithm: "sha256" | "sha1" = "sha256",
): string {
  return createHmac(algorithm, secret).update(data).digest("base64");
}

export async function verifyWebhookRequest(
  request: Request,
  options: {
    readonly channelName: string;
    readonly webhookVerifier?: WebhookVerifier;
    readonly verifyNative: (request: Request, body: string) => void | Promise<void>;
  },
): Promise<string> {
  const body = await request.text();
  if (options.webhookVerifier !== undefined) {
    const result = await options.webhookVerifier(request, body);
    if (!result) {
      throw new Error(`${options.channelName}: inbound webhook verifier rejected the request.`);
    }
    return typeof result === "string" ? result : body;
  }
  await options.verifyNative(request, body);
  return body;
}
