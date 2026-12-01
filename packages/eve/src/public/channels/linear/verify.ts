import {
  constantTimeCompare,
  hmacHex,
  verifyWebhookRequest,
  type WebhookVerifier,
} from "#public/channels/shared/verify.js";
import { isObject } from "#shared/guards.js";

/**
 * Linear webhook signing secret, as a string or a function that resolves it at request time.
 * Falls back to `LINEAR_WEBHOOK_SECRET` when omitted.
 */
export type LinearWebhookSecret = string | (() => string | Promise<string>);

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
export type LinearWebhookVerifier = WebhookVerifier;

export interface LinearVerifyOptions {
  readonly maxSkewMs?: number;
  readonly webhookSecret?: LinearWebhookSecret;
  readonly webhookVerifier?: LinearWebhookVerifier;
}

export async function resolveLinearWebhookSecret(
  secret: LinearWebhookSecret | undefined,
): Promise<string> {
  const resolved =
    typeof secret === "function" ? await secret() : (secret ?? process.env.LINEAR_WEBHOOK_SECRET);
  if (!resolved) {
    throw new Error(
      "linearChannel: missing webhook secret. Pass credentials.webhookSecret, set " +
        "LINEAR_WEBHOOK_SECRET, or supply credentials.webhookVerifier.",
    );
  }
  return resolved;
}

export async function verifyLinearRequest(
  request: Request,
  options: LinearVerifyOptions,
): Promise<string> {
  return verifyWebhookRequest(request, {
    channelName: "linearChannel",
    webhookVerifier: options.webhookVerifier,
    async verifyNative(req, body) {
      const secret = await resolveLinearWebhookSecret(options.webhookSecret);
      const signature = req.headers.get("linear-signature") ?? "";
      if (!signature) throw new Error("linearChannel: inbound request missing Linear-Signature.");
      if (!constantTimeCompare(signLinearWebhookBody(body, secret), signature)) {
        throw new Error("linearChannel: inbound request signature mismatch.");
      }
      const maxSkewMs = options.maxSkewMs ?? 60_000;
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
    },
  });
}

export function signLinearWebhookBody(body: string, secret: string): string {
  return hmacHex(secret, body, "sha256");
}
