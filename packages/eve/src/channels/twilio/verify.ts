import { createHmac } from "node:crypto";

import { constantTimeCompare, readVerifiedWebhookBody } from "#channel/webhook-verify.js";
import { resolveTwilioCredential, TwilioApiError } from "@chat-adapter/twilio/api";
import { twilioSignatureBase } from "@chat-adapter/twilio/webhook";

const TWILIO_MAX_WEBHOOK_BYTES = 1024 * 1024;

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

export interface TwilioVerifyOptions {
  readonly authToken: TwilioAuthToken | undefined;
  readonly webhookUrl?: TwilioWebhookUrl;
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
  options: TwilioVerifyOptions,
): Promise<TwilioVerifiedRequest> {
  const signature = request.headers.get("x-twilio-signature");
  if (!signature) {
    throw new Error("twilioChannel: inbound request missing X-Twilio-Signature.");
  }

  const authToken = await resolveTwilioAuthToken(options.authToken);
  const url =
    typeof options.webhookUrl === "function"
      ? await options.webhookUrl(request)
      : (options.webhookUrl ?? request.url);

  const isGet = request.method.toUpperCase() === "GET";
  let params = isGet ? new URL(request.url).searchParams : new URLSearchParams();
  const { body } = await readVerifiedWebhookBody(
    request,
    (_req, rawBody) => {
      const signedParams = isGet ? new URLSearchParams() : new URLSearchParams(rawBody);
      if (!isGet) params = signedParams;
      const expected = signTwilioRequest({ authToken, params: signedParams, url });
      return constantTimeCompare(signature, expected);
    },
    "twilioChannel: inbound request signature mismatch.",
    { maxBytes: TWILIO_MAX_WEBHOOK_BYTES },
  );
  return { body, params };
}

export function signTwilioRequest(input: {
  readonly authToken: string;
  readonly url: string;
  readonly params: URLSearchParams;
}): string {
  const base = buildTwilioSignatureBase(input.url, input.params);
  return createHmac("sha1", input.authToken).update(base).digest("base64");
}

export function buildTwilioSignatureBase(url: string, params: URLSearchParams): string {
  return twilioSignatureBase(url, params);
}
