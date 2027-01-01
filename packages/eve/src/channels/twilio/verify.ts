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
    const resolved = await resolveTwilioCredential(authToken, "TWILIO_AUTH_TOKEN");
    if (!resolved || resolved.trim().length === 0) {
      throw new Error("TWILIO_AUTH_TOKEN is required.");
    }
    return resolved;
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
  const rawWebhookUrl =
    typeof options.webhookUrl === "function"
      ? await options.webhookUrl(request)
      : (options.webhookUrl ?? request.url);

  const isGet = request.method.toUpperCase() === "GET";
  const requestUrl = isGet ? new URL(request.url) : undefined;
  const url =
    requestUrl === undefined
      ? rawWebhookUrl
      : resolveTwilioGetSignedUrl(
          requestUrl,
          rawWebhookUrl,
          typeof options.webhookUrl === "string",
        );
  let params = requestUrl !== undefined ? requestUrl.searchParams : new URLSearchParams();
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

function resolveTwilioGetSignedUrl(
  requestUrl: URL,
  rawWebhookUrl: string,
  isStaticWebhookUrl: boolean,
): string {
  const signedUrl = new URL(rawWebhookUrl);
  const hashIndex = rawWebhookUrl.indexOf("#");
  const withoutFragment = hashIndex === -1 ? rawWebhookUrl : rawWebhookUrl.slice(0, hashIndex);
  const queryIndex = withoutFragment.indexOf("?");
  const baseWithoutQuery =
    queryIndex === -1 ? withoutFragment : withoutFragment.slice(0, queryIndex);

  if (signedUrl.search === "" && requestUrl.search !== "") {
    return `${baseWithoutQuery}${requestUrl.search}`;
  }
  if (isStaticWebhookUrl && signedUrl.search !== "") {
    if (
      requestUrl.search === signedUrl.search ||
      requestUrl.search.startsWith(`${signedUrl.search}&`)
    ) {
      return `${baseWithoutQuery}${requestUrl.search}`;
    }
    throw new Error("twilioChannel: inbound request signature mismatch.");
  }
  if (signedUrl.search !== requestUrl.search) {
    throw new Error("twilioChannel: inbound request signature mismatch.");
  }
  return withoutFragment;
}

export function signTwilioRequest(input: {
  readonly authToken: string;
  readonly url: string;
  readonly params: URLSearchParams;
}): string {
  if (!input.authToken || input.authToken.trim().length === 0) {
    throw new Error("TWILIO_AUTH_TOKEN is required.");
  }
  const base = buildTwilioSignatureBase(input.url, input.params);
  return createHmac("sha1", input.authToken).update(base).digest("base64");
}

export function buildTwilioSignatureBase(url: string, params: URLSearchParams): string {
  return twilioSignatureBase(url, params);
}
