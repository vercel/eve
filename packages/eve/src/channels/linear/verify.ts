import { createHmac } from "node:crypto";

import { resolveLinearWebhookSecret, type LinearWebhookSecret } from "#channels/linear/auth.js";
import { constantTimeCompare, readVerifiedWebhookBody } from "#channel/webhook-verify.js";
import { isObject } from "#shared/guards.js";

/**
 * Caller-supplied inbound webhook verifier. Use it as an alternative to
 * Linear's HMAC secret, for example when a trusted proxy authenticates the
 * request before it reaches eve.
 *
 * - Throw / reject / return falsy: request rejected.
 * - Return a string: request accepted and that string replaces the raw body.
 * - Return any other truthy value: request accepted and the original body is
 *   used.
 */
export type LinearWebhookVerifier = (request: Request, body: string) => unknown | Promise<unknown>;

/** Options for verifying an inbound Linear webhook request. */
export interface LinearVerifyOptions {
  readonly maxSkewMs?: number;
  readonly webhookSecret?: LinearWebhookSecret;
  readonly webhookVerifier?: LinearWebhookVerifier;
}

/** Verifies an inbound Linear webhook request signature and timestamp, returning the raw JSON body. */
export async function verifyLinearRequest(
  request: Request,
  options: LinearVerifyOptions,
): Promise<string> {
  const { body, verified } = await readVerifiedWebhookBody(
    request,
    options.webhookVerifier,
    "linearChannel: inbound webhook verifier rejected the request.",
  );
  if (verified) return body;

  const secret = await resolveLinearWebhookSecret(options.webhookSecret);
  const signatureHeader = request.headers.get("linear-signature") ?? "";
  if (!signatureHeader) {
    throw new Error("linearChannel: inbound request missing Linear-Signature.");
  }

  const expected = signLinearWebhookBody(body, secret);
  if (!constantTimeCompare(expected, signatureHeader)) {
    throw new Error("linearChannel: inbound request signature mismatch.");
  }

  verifyWebhookTimestamp(body, options.maxSkewMs ?? 60_000);
  return body;
}

/** Computes the HMAC-SHA256 hex signature for a Linear webhook payload body. */
export function signLinearWebhookBody(body: string, secret: string): string {
  if (!secret || secret.trim().length === 0) {
    throw new Error("linearChannel: missing webhook secret.");
  }
  return createHmac("sha256", secret).update(body).digest("hex");
}

function verifyWebhookTimestamp(body: string, maxSkewMs: number): void {
  if (!Number.isFinite(maxSkewMs) || maxSkewMs < 0) {
    throw new Error("linearChannel: maxSkewMs must be a non-negative finite number.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body) as unknown;
  } catch {
    throw new Error("linearChannel: inbound request body is not valid JSON.");
  }

  const timestamp = isObject(parsed) ? parsed.webhookTimestamp : undefined;
  if (typeof timestamp !== "number" || !Number.isFinite(timestamp)) {
    throw new Error("linearChannel: inbound request missing webhookTimestamp.");
  }

  if (Math.abs(Date.now() - timestamp) > maxSkewMs) {
    throw new Error("linearChannel: inbound request timestamp outside allowed skew.");
  }
}
