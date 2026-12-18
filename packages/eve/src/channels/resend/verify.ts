import { createHmac, timingSafeEqual } from "node:crypto";

import { readLimitedBytes } from "#attachments/limited-read.js";
import { sameEnvironmentVercelOidc } from "#channel/auth/same-environment-oidc.js";
import type { ResendCredentialValue } from "#channels/resend/api.js";

const MAX_WEBHOOK_BYTES = 256 * 1024;
const SIGNATURE_TOLERANCE_SECONDS = 5 * 60;

/**
 * Verifies a webhook forwarded by a trusted provider such as Vercel Connect, given the request
 * and its raw body. Return a falsy value or throw to reject the request.
 */
export type ResendWebhookVerifier = (request: Request, rawBody: Uint8Array) => unknown;

/** Credentials for outbound Resend API calls and inbound webhook verification. */
export interface ResendChannelCredentials {
  /** API key for outbound Resend calls. Defaults to `RESEND_API_KEY`. */
  readonly apiKey?: ResendCredentialValue;
  /**
   * Signing secret (`whsec_…`) for webhooks Resend delivers directly. Defaults to
   * `RESEND_WEBHOOK_SECRET` when no `webhookVerifier` is set.
   */
  readonly webhookSecret?: ResendCredentialValue;
  /** Trusted verifier for webhooks forwarded by a provider such as Vercel Connect. */
  readonly webhookVerifier?: ResendWebhookVerifier;
}

export async function verifyResendInbound(
  request: Request,
  credentials: ResendChannelCredentials | undefined,
): Promise<string | null> {
  let rawBody: Uint8Array;
  try {
    rawBody = new Uint8Array(await readLimitedBytes(request, MAX_WEBHOOK_BYTES, "resend"));
  } catch {
    return null;
  }
  const body = new TextDecoder().decode(rawBody);

  const webhookVerifier = credentials?.webhookVerifier;
  const webhookSecret =
    credentials?.webhookSecret ??
    (webhookVerifier === undefined ? process.env.RESEND_WEBHOOK_SECRET : undefined);
  if (webhookVerifier === undefined && webhookSecret !== undefined) {
    const secret = typeof webhookSecret === "function" ? await webhookSecret() : webhookSecret;
    try {
      return verifyResendSignature({ body, headers: request.headers, secret }) ? body : null;
    } catch {
      return null;
    }
  }
  const verifier = webhookVerifier ?? sameEnvironmentVercelOidc();
  try {
    return (await verifier(request, rawBody)) ? body : null;
  } catch {
    return null;
  }
}

export function verifyResendSignature(input: {
  readonly body: string;
  readonly headers: Headers;
  readonly secret: string;
  readonly nowSeconds?: number;
}): boolean {
  const id = input.headers.get("svix-id");
  const timestamp = input.headers.get("svix-timestamp");
  const signatures = input.headers.get("svix-signature");
  if (!id || !timestamp || !signatures) return false;

  const sentAt = Number(timestamp);
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isInteger(sentAt) || Math.abs(now - sentAt) > SIGNATURE_TOLERANCE_SECONDS) {
    return false;
  }

  const expected = Buffer.from(
    signResendPayload({ body: input.body, id, secret: input.secret, timestamp }),
    "base64",
  );
  return signatures.split(" ").some((entry) => {
    const [version, signature] = entry.split(",", 2);
    if (version !== "v1" || signature === undefined) return false;
    const actual = Buffer.from(signature, "base64");
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  });
}

export function signResendPayload(input: {
  readonly body: string;
  readonly id: string;
  readonly secret: string;
  readonly timestamp: string;
}): string {
  const key = Buffer.from(input.secret.replace(/^whsec_/, ""), "base64");
  if (key.byteLength === 0) throw new Error("Resend webhook secret is empty.");
  return createHmac("sha256", key)
    .update(`${input.id}.${input.timestamp}.${input.body}`)
    .digest("base64");
}
