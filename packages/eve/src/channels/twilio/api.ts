import type { TwilioChannelCredentials } from "#channels/twilio/credentials.js";
export type { TwilioChannelCredentials } from "#channels/twilio/credentials.js";
import {
  callTwilioApi as callPrimitive,
  encodeTwilioForm,
  fetchTwilioMedia,
  resolveTwilioCredential,
  TwilioApiError,
} from "@chat-adapter/twilio/api";

import type { FetchFileResult } from "#channel/adapter.js";
import { EveAttachmentError } from "#attachments/errors.js";
import { limitedFetch } from "#attachments/limited-read.js";
import { DEFAULT_UPLOAD_POLICY } from "#channel/upload-policy.js";
import { resolveTwilioAuthToken } from "#channels/twilio/verify.js";

const DEFAULT_TWILIO_API_BASE_URL = "https://api.twilio.com";

/**
 * Builds the Twilio channel-local continuation token (`<from>:<to>`).
 * Eve namespaces this with the channel name before handing it to the runtime.
 */
export function twilioContinuationToken({
  from,
  to,
}: {
  readonly from: string;
  readonly to?: string | undefined;
}): string {
  return `${from}:${to ?? ""}`;
}

/** Twilio Account SID, materialized directly or from an async secret provider. */
export type TwilioAccountSid = string | (() => Promise<string> | string);

/** Fetch implementation used for Twilio REST API traffic. */
export type TwilioFetch = typeof fetch;

/** Raw JSON response envelope returned by a Twilio REST API request. */
export interface TwilioApiResponse {
  body: unknown;
  ok: boolean;
  status: number;
}

/** Credentials used for Twilio REST API calls and webhook verification. */

/** Shared Twilio REST API options. */
export interface TwilioApiOptions {
  readonly credentials?: TwilioChannelCredentials;
  readonly apiBaseUrl?: string;
  readonly fetch?: TwilioFetch;
}

/** Parameters for creating an outbound Twilio message. */
export interface TwilioSendMessageInput extends TwilioApiOptions {
  readonly to: string;
  readonly body: string;
  readonly from?: string;
  readonly messagingServiceSid?: string;
  readonly statusCallbackUrl?: string;
}

/** Parameters for updating a live Twilio call with new TwiML. */
export interface TwilioUpdateCallInput extends TwilioApiOptions {
  readonly callSid: string;
  readonly twiml: string;
}

export async function resolveTwilioAccountSid(accountSid?: TwilioAccountSid): Promise<string> {
  try {
    return await resolveTwilioCredential(accountSid, "TWILIO_ACCOUNT_SID");
  } catch (error) {
    if (error instanceof TwilioApiError && error.status === 0) {
      throw new Error("TWILIO_ACCOUNT_SID is required.");
    }
    throw error;
  }
}

export async function callTwilioApi(input: {
  readonly credentials?: TwilioChannelCredentials;
  readonly apiBaseUrl?: string;
  readonly fetch?: TwilioFetch;
  readonly path: string;
  readonly body: Readonly<Record<string, string | number | boolean | undefined | null>>;
}): Promise<TwilioApiResponse> {
  const credentials = await resolveCredentials(input.credentials);
  return preserveTwilioApiResponse(
    callPrimitive({
      apiBaseUrl: input.apiBaseUrl,
      body: encodeTwilioForm(input.body),
      credentials,
      fetch: input.fetch,
      path: input.path,
    }),
  );
}

export async function sendTwilioMessage(input: TwilioSendMessageInput): Promise<TwilioApiResponse> {
  if (!input.from && !input.messagingServiceSid) {
    throw new Error("twilioChannel: sending a message requires from or messagingServiceSid.");
  }
  const accountSid = await resolveTwilioAccountSid(input.credentials?.accountSid);
  const credentials = await resolveCredentials(input.credentials);
  return preserveTwilioApiResponse(
    callPrimitive({
      apiBaseUrl: input.apiBaseUrl,
      body: encodeTwilioForm({
        Body: input.body,
        From: input.from,
        MessagingServiceSid: input.messagingServiceSid,
        StatusCallback: input.statusCallbackUrl,
        To: input.to,
      }),
      credentials,
      fetch: input.fetch,
      path: `/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
    }),
  );
}

export async function updateTwilioCall(input: TwilioUpdateCallInput): Promise<TwilioApiResponse> {
  const accountSid = await resolveTwilioAccountSid(input.credentials?.accountSid);
  const credentials = await resolveCredentials(input.credentials);
  return preserveTwilioApiResponse(
    callPrimitive({
      apiBaseUrl: input.apiBaseUrl,
      body: encodeTwilioForm({ Twiml: input.twiml }),
      credentials,
      fetch: input.fetch,
      path: `/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls/${encodeURIComponent(
        input.callSid,
      )}.json`,
    }),
  );
}

export function createTwilioFetchFile(
  input: TwilioApiOptions,
): (url: string) => Promise<FetchFileResult | null> {
  const origin = new URL(input.apiBaseUrl ?? DEFAULT_TWILIO_API_BASE_URL).origin;
  return async (url) => {
    const parsed = URL.parse(url);
    if (
      parsed === null ||
      parsed.origin !== origin ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
    try {
      const bytes = await fetchTwilioMedia({
        apiBaseUrl: input.apiBaseUrl,
        credentials: await resolveCredentials(input.credentials),
        fetch: limitedFetch(input.fetch ?? fetch, DEFAULT_UPLOAD_POLICY.maxBytes, "twilio"),
        url,
      });
      return { bytes: Buffer.from(bytes) };
    } catch (cause) {
      if (cause instanceof EveAttachmentError) throw cause;
      throw new EveAttachmentError({
        adapterKind: "twilio",
        cause,
        kind: "resolver-threw",
        message:
          cause instanceof TwilioApiError && cause.status !== 0
            ? `Twilio media fetch returned HTTP ${cause.status}.`
            : "Twilio media fetch failed.",
      });
    }
  };
}

async function resolveCredentials(
  credentials: TwilioChannelCredentials | undefined,
): Promise<{ accountSid: string; authToken: string }> {
  return {
    accountSid: await resolveTwilioAccountSid(credentials?.accountSid),
    authToken: await resolveTwilioAuthToken(credentials?.authToken),
  };
}

async function preserveTwilioApiResponse(
  response: Promise<TwilioApiResponse>,
): Promise<TwilioApiResponse> {
  try {
    return await response;
  } catch (error) {
    if (error instanceof TwilioApiError && error.status !== 0) {
      return {
        body: error.body,
        ok: false,
        status: error.status,
      };
    }
    throw error;
  }
}
