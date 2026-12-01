import {
  callTwilioApi as callPrimitive,
  encodeTwilioForm,
  fetchTwilioMedia,
  resolveTwilioCredential,
  TwilioApiError,
  type TwilioApiResponse,
  type TwilioCredential,
  type TwilioFetch,
} from "#compiled/@chat-adapter/twilio/api.js";
import type { FetchFileResult } from "#channel/adapter.js";
import { EveAttachmentError } from "#internal/attachments/errors.js";
import { limitedFetch } from "#internal/attachments/limited-read.js";
import { DEFAULT_UPLOAD_POLICY } from "#public/channels/upload-policy.js";
import { resolveTwilioAuthToken, type TwilioAuthToken } from "#public/channels/twilio/verify.js";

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
export type TwilioAccountSid = TwilioCredential;

/** Credentials for the Twilio channel and its API. */
export interface TwilioChannelCredentials {
  readonly accountSid?: TwilioAccountSid;
  readonly authToken?: TwilioAuthToken;
}

export type { TwilioApiResponse, TwilioFetch };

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

async function resolveTwilioAccountSid(accountSid?: TwilioAccountSid): Promise<string> {
  try {
    return await resolveTwilioCredential(accountSid, "TWILIO_ACCOUNT_SID");
  } catch (error) {
    if (error instanceof TwilioApiError && error.status === 0) {
      throw new Error("TWILIO_ACCOUNT_SID is required.");
    }
    throw error;
  }
}

async function resolveCredentials(
  credentials: TwilioChannelCredentials | undefined,
): Promise<{ accountSid: string; authToken: string }> {
  return {
    accountSid: await resolveTwilioAccountSid(credentials?.accountSid),
    authToken: await resolveTwilioAuthToken(credentials?.authToken),
  };
}

export async function callTwilioApi(
  input: TwilioApiOptions & {
    readonly path: string;
    readonly body: Readonly<Record<string, string | number | boolean | undefined | null>>;
  },
): Promise<TwilioApiResponse> {
  try {
    return await callPrimitive({
      apiBaseUrl: input.apiBaseUrl,
      body: encodeTwilioForm(input.body),
      credentials: await resolveCredentials(input.credentials),
      fetch: input.fetch,
      path: input.path,
    });
  } catch (error) {
    if (error instanceof TwilioApiError && error.status !== 0) {
      return { body: error.body, ok: false, status: error.status };
    }
    throw error;
  }
}

export async function sendTwilioMessage(input: TwilioSendMessageInput): Promise<TwilioApiResponse> {
  if (!input.from && !input.messagingServiceSid) {
    throw new Error("twilioChannel: sending a message requires from or messagingServiceSid.");
  }
  const accountSid = await resolveTwilioAccountSid(input.credentials?.accountSid);
  return callTwilioApi({
    ...input,
    body: {
      Body: input.body,
      From: input.from,
      MessagingServiceSid: input.messagingServiceSid,
      StatusCallback: input.statusCallbackUrl,
      To: input.to,
    },
    path: `/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
  });
}

export async function updateTwilioCall(input: TwilioUpdateCallInput): Promise<TwilioApiResponse> {
  const accountSid = await resolveTwilioAccountSid(input.credentials?.accountSid);
  return callTwilioApi({
    ...input,
    body: { Twiml: input.twiml },
    path: `/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls/${encodeURIComponent(input.callSid)}.json`,
  });
}

export function createTwilioFetchFile(
  input: TwilioApiOptions,
): (url: string) => Promise<FetchFileResult | null> {
  const origin = new URL(input.apiBaseUrl ?? DEFAULT_TWILIO_API_BASE_URL).origin;
  return async (url) => {
    if (URL.parse(url)?.origin !== origin) return null;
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
