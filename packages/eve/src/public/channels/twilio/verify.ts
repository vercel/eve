import { createHmac } from "node:crypto";

import { resolveTwilioCredential, TwilioApiError } from "#compiled/@chat-adapter/twilio/api.js";
import {
  twilioSignatureBase,
  verifyTwilioRequest as verifyPrimitive,
  TwilioWebhookVerificationError,
} from "#compiled/@chat-adapter/twilio/webhook.js";

/** Twilio auth token, materialized directly or from an async secret provider. */
export type TwilioAuthToken = string | (() => string | Promise<string>);

/**
 * Public URL Twilio signed the webhook with, or a function of the request that returns it. Set it
 * behind a proxy so signature verification matches the URL configured in Twilio.
 */
export type TwilioWebhookUrl = string | ((request: Request) => string | Promise<string>);

/**
 * Inbound Twilio webhook whose signature was verified: the raw form body and its parsed parameters.
 */
export interface TwilioVerifiedRequest {
  readonly body: string;
  readonly params: URLSearchParams;
}

export async function resolveTwilioAuthToken(authToken?: TwilioAuthToken): Promise<string> {
  try {
    return await resolveTwilioCredential(authToken, "TWILIO_AUTH_TOKEN");
  } catch (error) {
    if (error instanceof TwilioApiError && error.status === 0) {
      throw new Error("TWILIO_AUTH_TOKEN is required.");
    }
    throw error;
  }
}

export async function verifyTwilioRequest(
  request: Request,
  options: {
    readonly authToken: TwilioAuthToken | undefined;
    readonly webhookUrl?: TwilioWebhookUrl;
  },
): Promise<TwilioVerifiedRequest> {
  if (!request.headers.get("x-twilio-signature")) {
    throw new Error("twilioChannel: inbound request missing X-Twilio-Signature.");
  }
  const authToken = await resolveTwilioAuthToken(options.authToken);
  try {
    return await verifyPrimitive(request, { authToken, webhookUrl: options.webhookUrl });
  } catch (error) {
    if (error instanceof TwilioWebhookVerificationError) {
      throw new Error("twilioChannel: inbound request signature mismatch.");
    }
    throw error;
  }
}

export function signTwilioRequest(input: {
  readonly authToken: string;
  readonly url: string;
  readonly params: URLSearchParams;
}): string {
  return createHmac("sha1", input.authToken)
    .update(twilioSignatureBase(input.url, input.params))
    .digest("base64");
}

export function buildTwilioSignatureBase(url: string, params: URLSearchParams): string {
  return twilioSignatureBase(url, params);
}
