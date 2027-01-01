import type { TeamsChannelCredentials } from "#channels/teams/credentials.js";
export type { TeamsChannelCredentials } from "#channels/teams/credentials.js";

import { parseJsonObject, type JsonObject } from "#shared/json.js";
import { isObject } from "#shared/guards.js";
import { isBlockedDestinationHost } from "#shared/network-address.js";
import { parseResponseBody } from "#channel/http.js";
import { splitMessageText } from "#channel/text.js";
import { requestPublicDestination, UnsafeDestinationError } from "#execution/public-destination.js";

/** Microsoft application id, materialized directly or from an async secret provider. */
export type TeamsAppId = string | (() => string | Promise<string>);

/** Microsoft application password, materialized directly or from an async secret provider. */
export type TeamsAppPassword = string | (() => string | Promise<string>);

/** Microsoft tenant id, materialized directly or from an async secret provider. */
export type TeamsTenantId = string | (() => string | Promise<string>);

/** Fetch implementation override used by tests or non-standard runtimes. */
export type TeamsFetch = typeof fetch;

/** Result shape accepted from a caller-owned Bot Connector token provider. */
export type TeamsAccessTokenResult =
  | string
  | {
      readonly accessToken: string;
      readonly expiresAt?: Date | number;
    };

/** Caller-owned Bot Connector token provider. */
export type TeamsTokenProvider = () => TeamsAccessTokenResult | Promise<TeamsAccessTokenResult>;

/** Credentials used by the native Teams channel. */

/** Shared Teams API options. */
export interface TeamsApiOptions {
  readonly credentials?: TeamsChannelCredentials;
  /** Fetch override for tests or non-standard runtimes. */
  readonly fetch?: TeamsFetch;
  /**
   * Microsoft OAuth host for the client-credentials token flow. Defaults to
   * `https://login.microsoftonline.com`. eve ignores it when
   * `credentials.tokenProvider` is set.
   */
  readonly loginBaseUrl?: string;
}

/** Raw Teams Connector API response body. */
export interface TeamsApiResponse {
  readonly status: number;
  readonly ok: boolean;
  readonly body: unknown;
}

/** Minimal ResourceResponse object returned by Teams write operations. */
export interface TeamsPostedActivity {
  /** Teams/Bot Framework activity id, when one was returned. */
  readonly id: string;
  /** Connector's raw JSON response. */
  readonly raw: unknown;
}

/** Bot Framework channel account shape surfaced by the native Teams channel. */
export interface TeamsChannelAccount {
  readonly aadObjectId?: string;
  readonly id: string;
  readonly name?: string;
  readonly role?: string;
}

/** Bot Framework mention entity shape used by Teams messages. */
export interface TeamsMention {
  readonly mentioned: TeamsChannelAccount;
  readonly text: string;
  readonly type: "mention";
}

/** Bot Framework/Teams attachment shape supported by eve-owned APIs. */
export interface TeamsAttachment {
  readonly content?: JsonObject;
  readonly contentType: string;
  readonly contentUrl?: string;
  readonly name?: string;
}

/** JSON body supported by Teams message endpoints used by eve. */
export interface TeamsMessageBody {
  readonly attachments?: readonly TeamsAttachment[];
  readonly channelData?: JsonObject;
  readonly entities?: readonly TeamsMention[];
  readonly inputHint?: string;
  readonly speak?: string;
  readonly suggestedActions?: JsonObject;
  readonly text?: string;
  readonly textFormat?: "markdown" | "plain" | "xml";
}

/**
 * Outbound Bot Framework activity body sent through the Connector API.
 * `type: "message"` carries the message fields; `type: "typing"` is a
 * content-free typing indicator sent as-is, without normalization or
 * channelData merging.
 */
export interface TeamsOutboundActivity extends TeamsMessageBody {
  readonly conversation?: JsonObject;
  readonly from?: TeamsChannelAccount;
  readonly recipient?: TeamsChannelAccount;
  readonly replyToId?: string;
  readonly type: "message" | "typing";
}

export const TEAMS_MESSAGE_TEXT_MAX_LENGTH = 80 * 1024;

const DEFAULT_LOGIN_BASE_URL = "https://login.microsoftonline.com";
const BOT_FRAMEWORK_TENANT = "botframework.com";
const BOT_FRAMEWORK_SCOPE = "https://api.botframework.com/.default";
const TEAMS_CONNECTOR_TIMEOUT_MS = 30_000;
const TEAMS_CONNECTOR_MAX_RESPONSE_BYTES = 1024 * 1024;

const accessTokenCache = new Map<
  string,
  { readonly accessToken: string; readonly expiresAt: number }
>();

/** Builds the channel-local continuation token for one Teams conversation/thread. */
export function teamsContinuationToken(input: {
  readonly conversationId: string;
  readonly replyToActivityId?: string | null;
  readonly tenantId?: string | null;
}): string {
  const address = normalizeTeamsContinuationAddress(input);
  return [input.tenantId ?? "_", address.conversationId, address.replyToActivityId ?? ""]
    .map((component) => encodeURIComponent(component))
    .join(":");
}

export function normalizeTeamsContinuationAddress(input: {
  readonly conversationId: string;
  readonly replyToActivityId?: string | null;
}): { readonly conversationId: string; readonly replyToActivityId: string | null } {
  const marker = ";messageid=";
  const markerIndex = input.conversationId.lastIndexOf(marker);
  if (markerIndex < 0) {
    return {
      conversationId: input.conversationId,
      replyToActivityId: input.replyToActivityId ?? null,
    };
  }

  const conversationId = input.conversationId.slice(0, markerIndex);
  const threadRoot = input.conversationId.slice(markerIndex + marker.length);
  return {
    conversationId,
    replyToActivityId: threadRoot || input.replyToActivityId || null,
  };
}

export async function resolveTeamsAppId(appId?: TeamsAppId): Promise<string> {
  const source = appId ?? process.env.MICROSOFT_APP_ID ?? process.env.TEAMS_APP_ID;
  if (!source) throw new Error("MICROSOFT_APP_ID or TEAMS_APP_ID is required.");
  const value = typeof source === "function" ? await source() : source;
  if (!value || value.trim().length === 0) {
    throw new Error("MICROSOFT_APP_ID or TEAMS_APP_ID is required.");
  }
  return value;
}

export async function resolveTeamsAppPassword(appPassword?: TeamsAppPassword): Promise<string> {
  const source =
    appPassword ?? process.env.MICROSOFT_APP_PASSWORD ?? process.env.TEAMS_APP_PASSWORD;
  if (!source) throw new Error("MICROSOFT_APP_PASSWORD or TEAMS_APP_PASSWORD is required.");
  const value = typeof source === "function" ? await source() : source;
  if (!value || value.trim().length === 0) {
    throw new Error("MICROSOFT_APP_PASSWORD or TEAMS_APP_PASSWORD is required.");
  }
  return value;
}

export async function resolveTeamsTenantId(tenantId?: TeamsTenantId): Promise<string | undefined> {
  const source = tenantId ?? process.env.MICROSOFT_TENANT_ID ?? process.env.TEAMS_TENANT_ID;
  if (!source) return undefined;
  return typeof source === "function" ? await source() : source;
}

export async function resolveTeamsAccessToken(options: TeamsApiOptions = {}): Promise<string> {
  const credentials = options.credentials;
  if (credentials?.tokenProvider !== undefined) {
    return normalizeAccessTokenResult(await credentials.tokenProvider()).accessToken;
  }

  const appId = await resolveTeamsAppId(credentials?.appId);
  const appPassword = await resolveTeamsAppPassword(credentials?.appPassword);
  const tenantId = await resolveTeamsTenantId(credentials?.tenantId);
  const loginBaseUrl = trimTrailingSlash(options.loginBaseUrl ?? DEFAULT_LOGIN_BASE_URL);
  const cacheKey = `${loginBaseUrl}:${tenantId ?? BOT_FRAMEWORK_TENANT}:${appId}`;
  const cached = accessTokenCache.get(cacheKey);
  const now = Date.now();
  if (cached !== undefined && cached.expiresAt - 60_000 > now) {
    return cached.accessToken;
  }

  const tokenUrl = `${loginBaseUrl}/${encodeURIComponent(
    tenantId ?? BOT_FRAMEWORK_TENANT,
  )}/oauth2/v2.0/token`;
  const form = new URLSearchParams({
    client_id: appId,
    client_secret: appPassword,
    grant_type: "client_credentials",
    scope: BOT_FRAMEWORK_SCOPE,
  });
  const apiFetch = options.fetch ?? fetch;
  const response = await apiFetch(tokenUrl, {
    body: form,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    method: "POST",
  });
  const body = await parseResponseBody(response);
  if (!response.ok) {
    throw new Error(`Teams access-token request failed with HTTP ${response.status}.`);
  }
  const raw = isObject(body) ? body : {};
  const accessToken = typeof raw.access_token === "string" ? raw.access_token : "";
  if (!accessToken) {
    throw new Error("Teams access-token response did not include access_token.");
  }
  const expiresInSeconds = typeof raw.expires_in === "number" ? raw.expires_in : 3600;
  accessTokenCache.set(cacheKey, {
    accessToken,
    expiresAt: now + expiresInSeconds * 1000,
  });
  return accessToken;
}

export async function callTeamsConnectorApi(
  input: TeamsApiOptions & {
    readonly body?: TeamsOutboundActivity | JsonObject;
    readonly method?: "DELETE" | "GET" | "POST" | "PUT";
    readonly path: string;
    readonly serviceUrl: string;
  },
): Promise<TeamsApiResponse> {
  const destination = URL.parse(input.serviceUrl);
  if (
    destination === null ||
    destination.protocol !== "https:" ||
    destination.username !== "" ||
    destination.password !== "" ||
    destination.search !== "" ||
    destination.hash !== ""
  ) {
    throw new Error(
      "Teams Connector service URL must be an absolute HTTPS URL without credentials, query, or fragment.",
    );
  }
  if (isBlockedDestinationHost(destination.hostname, { allowLoopback: false })) {
    throw new Error(
      `Teams Connector service URL points to a blocked host ("${destination.hostname}").`,
    );
  }
  const requestUrl = `${trimTrailingSlash(input.serviceUrl)}${input.path}`;
  const target = URL.parse(requestUrl);
  if (target === null || target.origin !== destination.origin) {
    throw new Error("Teams Connector request path must stay on the verified service URL origin.");
  }
  const method = input.method ?? "POST";
  const body = input.body === undefined ? undefined : JSON.stringify(parseJsonObject(input.body));
  const headers: Record<string, string> = {
    authorization: `Bearer ${await resolveTeamsAccessToken(input)}`,
    "content-type": "application/json; charset=utf-8",
  };

  const response = await requestTeamsConnectorUrl({
    body,
    customFetch: input.fetch,
    headers,
    hostname: destination.hostname,
    method,
    url: requestUrl,
  });
  return {
    body: await parseResponseBody(response),
    ok: response.ok,
    status: response.status,
  };
}

async function requestTeamsConnectorUrl(input: {
  readonly body?: string;
  readonly customFetch?: TeamsFetch;
  readonly headers: Readonly<Record<string, string>>;
  readonly hostname: string;
  readonly method: string;
  readonly url: string;
}): Promise<Response> {
  if (input.customFetch !== undefined) {
    const init: RequestInit = {
      headers: new Headers(input.headers),
      method: input.method,
      redirect: "error",
    };
    if (input.body !== undefined) {
      init.body = input.body;
    }
    return await input.customFetch(input.url, init);
  }
  try {
    return await requestPublicDestination(
      input.url,
      { allowLoopback: false },
      {
        ...(input.body !== undefined && { body: input.body }),
        headers: input.headers,
        maxResponseSize: TEAMS_CONNECTOR_MAX_RESPONSE_BYTES,
        method: input.method,
        redirect: "error",
        signal: AbortSignal.timeout(TEAMS_CONNECTOR_TIMEOUT_MS),
      },
    );
  } catch (error) {
    if (error instanceof UnsafeDestinationError) {
      throw new Error(
        `Teams Connector service URL points to a blocked host ("${input.hostname}").`,
        { cause: error },
      );
    }
    throw error;
  }
}

export async function sendTeamsActivity(
  input: TeamsApiOptions & {
    readonly body: TeamsOutboundActivity;
    readonly conversationId: string;
    readonly serviceUrl: string;
  },
): Promise<TeamsPostedActivity> {
  const response = await callTeamsConnectorApi({
    ...input,
    body: input.body,
    path: `/v3/conversations/${encodeURIComponent(input.conversationId)}/activities`,
  });
  if (!response.ok) {
    throw new Error(`Teams send activity failed with HTTP ${response.status}.`);
  }
  return toPostedActivity(response.body);
}

export async function replyToTeamsActivity(
  input: TeamsApiOptions & {
    readonly activityId: string;
    readonly body: TeamsOutboundActivity;
    readonly conversationId: string;
    readonly serviceUrl: string;
  },
): Promise<TeamsPostedActivity> {
  const response = await callTeamsConnectorApi({
    ...input,
    body: input.body,
    path: `/v3/conversations/${encodeURIComponent(input.conversationId)}/activities/${encodeURIComponent(
      input.activityId,
    )}`,
  });
  if (!response.ok) {
    throw new Error(`Teams reply activity failed with HTTP ${response.status}.`);
  }
  return toPostedActivity(response.body);
}

export async function updateTeamsActivity(
  input: TeamsApiOptions & {
    readonly activityId: string;
    readonly body: TeamsOutboundActivity;
    readonly conversationId: string;
    readonly serviceUrl: string;
  },
): Promise<TeamsPostedActivity> {
  const response = await callTeamsConnectorApi({
    ...input,
    body: input.body,
    method: "PUT",
    path: `/v3/conversations/${encodeURIComponent(input.conversationId)}/activities/${encodeURIComponent(
      input.activityId,
    )}`,
  });
  if (!response.ok) {
    throw new Error(
      `Teams update activity failed with HTTP ${response.status} for conversation "${input.conversationId}" activity "${input.activityId}": ${formatConnectorErrorBody(response.body)}`,
    );
  }
  return toPostedActivity(response.body);
}

export async function triggerTeamsTypingIndicator(
  input: TeamsApiOptions & {
    readonly conversationId: string;
    readonly serviceUrl: string;
  },
): Promise<void> {
  const response = await callTeamsConnectorApi({
    ...input,
    body: { type: "typing" },
    path: `/v3/conversations/${encodeURIComponent(input.conversationId)}/activities`,
  });
  if (!response.ok) {
    throw new Error(`Teams typing indicator failed with HTTP ${response.status}.`);
  }
}

export function splitTeamsMessageText(content: string): readonly string[] {
  return splitMessageText(content, TEAMS_MESSAGE_TEXT_MAX_LENGTH, { preferBlankLine: true });
}

export function normalizeTeamsPostInput(message: string | TeamsMessageBody): TeamsMessageBody {
  if (typeof message === "string") {
    return { text: message, textFormat: "markdown" };
  }
  return message;
}

function normalizeAccessTokenResult(result: TeamsAccessTokenResult): {
  readonly accessToken: string;
  readonly expiresAt?: number;
} {
  if (typeof result === "string") return { accessToken: result };
  const expiresAt =
    result.expiresAt instanceof Date ? result.expiresAt.getTime() : result.expiresAt;
  return {
    accessToken: result.accessToken,
    expiresAt,
  };
}

function toPostedActivity(body: unknown): TeamsPostedActivity {
  const raw = isObject(body) ? body : {};
  return {
    id: typeof raw.id === "string" ? raw.id : "",
    raw: body,
  };
}

function formatConnectorErrorBody(body: unknown): string {
  const value = typeof body === "string" ? body : JSON.stringify(body);
  if (value === undefined || value.length === 0) return "empty response body";
  return value.length <= 1_000 ? value : `${value.slice(0, 997)}...`;
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}
