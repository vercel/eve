import type { FetchFileResult } from "#channel/adapter.js";
import type { Interaction } from "#channel/interaction-prompts.js";
import { findPendingAuthorization } from "#channel/pending-authorization.js";
import type { Session } from "#channel/session.js";
import type { SignIn } from "#channel/sign-in.js";
import type { SessionAuthContext } from "#channel/types.js";
import { EveAttachmentError } from "#internal/attachments/errors.js";
import { maxBytesOf, readLimitedBytes } from "#internal/attachments/limited-read.js";
import { createLogger } from "#internal/logging.js";
import { formatApiErrorBody } from "#public/channels/shared/api.js";
import { splitMessageText } from "#public/channels/shared/chunking.js";
import { parseJsonBody } from "#public/channels/shared/http.js";
import {
  asArray,
  asBoolean,
  asNonEmptyString,
  asNumber,
  asRecord,
  asString,
} from "#public/channels/shared/json.js";
import { buildContextBlock } from "#public/channels/shared/platform.js";
import type { TeamsWebhookVerifier } from "#public/channels/teams/verify.js";
import { truncate } from "#public/channels/text.js";
import {
  evaluateFilePart,
  formatUploadPolicyViolation,
  isUploadsDisabled,
  mergeUploadPolicy,
  type UploadPolicy,
  type UploadPolicyInput,
} from "#public/channels/upload-policy.js";
import { convertHtmlToMarkdown } from "#shared/html-to-markdown.js";
import { parseAnswer, type ValidatedAnswer } from "#shared/input.js";
import { parseJsonObject, type JsonObject } from "#shared/json.js";
import type { MessageFilePart } from "#shared/message-content.js";

const log = createLogger("teams.protocol");

/** Microsoft application id or async secret provider. */
export type TeamsAppId = string | (() => string | Promise<string>);
/** Microsoft application password or async secret provider. */
export type TeamsAppPassword = string | (() => string | Promise<string>);
/** Microsoft tenant id or async secret provider. */
export type TeamsTenantId = string | (() => string | Promise<string>);
/** Fetch implementation override. */
export type TeamsFetch = typeof fetch;
/** Result accepted from a Bot Connector token provider. */
export type TeamsAccessTokenResult =
  | string
  | { readonly accessToken: string; readonly expiresAt?: Date | number };
/** Caller-owned Bot Connector token provider. */
export type TeamsTokenProvider = () => TeamsAccessTokenResult | Promise<TeamsAccessTokenResult>;

/** Credentials for the Teams channel and its API. */
export interface TeamsChannelCredentials {
  readonly appId?: TeamsAppId;
  readonly appPassword?: TeamsAppPassword;
  readonly tenantId?: TeamsTenantId;
  readonly tokenProvider?: TeamsTokenProvider;
  readonly webhookVerifier?: TeamsWebhookVerifier;
}

/** Shared Teams API options. */
export interface TeamsApiOptions {
  readonly credentials?: TeamsChannelCredentials;
  readonly fetch?: TeamsFetch;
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
  readonly id: string;
  readonly raw: unknown;
}

/** Bot Framework channel account shape. */
export interface TeamsChannelAccount {
  readonly aadObjectId?: string;
  readonly id: string;
  readonly name?: string;
  readonly role?: string;
}

/** Bot Framework mention entity shape. */
export interface TeamsMention {
  readonly mentioned: TeamsChannelAccount;
  readonly text: string;
  readonly type: "mention";
}

/** Bot Framework/Teams attachment shape. */
export interface TeamsAttachment {
  readonly content?: JsonObject;
  readonly contentType: string;
  readonly contentUrl?: string;
  readonly name?: string;
}

/** JSON body supported by Teams message endpoints. */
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

/** Outbound Bot Framework activity body sent through the Connector API. */
export interface TeamsOutboundActivity extends TeamsMessageBody {
  readonly conversation?: JsonObject;
  readonly from?: TeamsChannelAccount;
  readonly recipient?: TeamsChannelAccount;
  readonly replyToId?: string;
  readonly type: "message" | "typing";
}

/** Normalized Teams conversation scope inferred from `conversationType` or `isGroup`. */
export type TeamsConversationScope = "channel" | "groupChat" | "personal" | "unknown";

/** Bot Framework conversation account fields. */
export interface TeamsConversationAccount {
  readonly conversationType?: string;
  readonly id: string;
  readonly isGroup?: boolean;
  readonly name?: string;
  readonly tenantId?: string;
}

/** Common fields shared by parsed Teams activities. */
export interface TeamsActivityBase {
  readonly channelData: Record<string, unknown>;
  readonly conversation: TeamsConversationAccount;
  readonly conversationType?: string;
  readonly from: TeamsChannelAccount;
  readonly id: string;
  readonly raw: Record<string, unknown>;
  readonly recipient: TeamsChannelAccount;
  readonly serviceUrl: string;
  readonly tenantId?: string;
  readonly teamId?: string;
  readonly teamsChannelId?: string;
}

/** Parsed Teams message activity. */
export interface TeamsMessageActivity extends TeamsActivityBase {
  readonly attachments: readonly TeamsAttachment[];
  readonly isBotMentioned: boolean;
  readonly mentions: readonly TeamsMention[];
  readonly replyToId?: string;
  readonly scope: TeamsConversationScope;
  readonly text: string;
  readonly textFormat?: string;
  readonly type: "message";
  readonly value?: Record<string, unknown>;
}

/** Parsed Teams invoke activity. */
export interface TeamsInvokeActivity extends TeamsActivityBase {
  readonly name: string;
  readonly replyToId?: string;
  readonly scope: TeamsConversationScope;
  readonly type: "invoke";
  readonly value?: Record<string, unknown>;
}

/** Parsed Teams conversation-update activity. */
export interface TeamsConversationUpdateActivity extends TeamsActivityBase {
  readonly type: "conversationUpdate";
}

/** Parsed Teams activity variants handled by the native channel. */
export type TeamsActivity =
  | TeamsConversationUpdateActivity
  | TeamsInvokeActivity
  | TeamsMessageActivity;

/** Inbound context rendered into the `<teams_context>` block. */
export interface TeamsInboundContext {
  readonly activityId: string;
  readonly botId?: string;
  readonly channelId?: string;
  readonly conversationId: string;
  readonly conversationType?: string;
  readonly isMentioned?: boolean;
  readonly scope: TeamsConversationScope;
  readonly teamId?: string;
  readonly tenantId?: string;
  readonly userId: string;
  readonly userName?: string;
}

/** File handling options for the native Teams channel. */
export interface TeamsFilesConfig {
  readonly allowedHosts?: readonly string[] | "*";
  readonly enabled?: boolean;
  readonly uploadPolicy?: UploadPolicyInput;
}

/** Normalized file handling policy used by the Teams channel. */
export interface TeamsFilesPolicy {
  readonly allowedHosts: readonly string[] | "*";
  readonly enabled: boolean;
  readonly uploadPolicy: UploadPolicy;
}

export interface TeamsAuthorizationReveal {
  readonly interactionId: string;
  readonly name: string;
  readonly replyToActivityId?: string;
}

export const TEAMS_MESSAGE_TEXT_MAX_LENGTH = 80 * 1024;
export const TEAMS_ADAPTIVE_CARD_CONTENT_TYPE = "application/vnd.microsoft.card.adaptive";
export const TEAMS_HITL_DATA_KEY = "eve_input";
export const TEAMS_HITL_CHOICE_INPUT_ID = "eve_option";
export const TEAMS_HITL_FREEFORM_INPUT_ID = "eve_freeform_text";
export const TEAMS_HITL_REQUEST_KIND_KEY = "kind";
export const TEAMS_HITL_PROMPT_KEY = "prompt";

const TEAMS_RESPONSE_INSTRUCTIONS =
  "Reply for Microsoft Teams in concise Markdown. Avoid broad mentions, " +
  "large tables, and messages that need more than a few short posts.";
const HTML_ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&gt;": ">",
  "&lt;": "<",
  "&nbsp;": " ",
  "&quot;": '"',
  "&#39;": "'",
  "&#x27;": "'",
};
const HTML_ENTITY_RE = new RegExp(Object.keys(HTML_ENTITIES).join("|"), "gi");
const BOT_CONNECTOR_HOSTS = new Set([
  "smba.trafficmanager.net",
  "smba.infra.gcc.teams.microsoft.com",
  "smba.infra.gov.teams.microsoft.us",
  "smba.infra.dod.teams.microsoft.us",
]);
const FILE_TYPE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  csv: "text/csv",
  gif: "image/gif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  json: "application/json",
  md: "text/markdown",
  pdf: "application/pdf",
  png: "image/png",
  txt: "text/plain",
  webp: "image/webp",
};
const DOWNLOAD_INFO_TYPE = "application/vnd.microsoft.teams.file.download.info";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const AUTH_DATA_KEY = "eve_authorization";
const NOT_YOURS = "Only the person who needs to sign in can open this sign-in.";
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
  const { conversationId, replyToActivityId } = normalizeTeamsContinuationAddress(input);
  return [input.tenantId ?? "_", conversationId, replyToActivityId ?? ""]
    .map(encodeURIComponent)
    .join(":");
}

export function normalizeTeamsContinuationAddress(input: {
  readonly conversationId: string;
  readonly replyToActivityId?: string | null;
}): { readonly conversationId: string; readonly replyToActivityId: string | null } {
  const marker = ";messageid=";
  const idx = input.conversationId.lastIndexOf(marker);
  if (idx < 0)
    return {
      conversationId: input.conversationId,
      replyToActivityId: input.replyToActivityId ?? null,
    };
  return {
    conversationId: input.conversationId.slice(0, idx),
    replyToActivityId:
      input.conversationId.slice(idx + marker.length) || input.replyToActivityId || null,
  };
}

async function readSecret(
  provider: TeamsAppId | undefined,
  a: string,
  b: string,
  required?: string,
): Promise<string | undefined> {
  const src = provider ?? process.env[a] ?? process.env[b];
  const val = typeof src === "function" ? await src() : src;
  if (!val && required) throw new Error(required);
  return val;
}

export const resolveTeamsAppId = (appId?: TeamsAppId) =>
  readSecret(
    appId,
    "MICROSOFT_APP_ID",
    "TEAMS_APP_ID",
    "MICROSOFT_APP_ID or TEAMS_APP_ID is required.",
  ) as Promise<string>;

export async function resolveTeamsAccessToken(options: TeamsApiOptions = {}): Promise<string> {
  const { credentials } = options;
  if (credentials?.tokenProvider !== undefined) {
    const result = await credentials.tokenProvider();
    return typeof result === "string" ? result : result.accessToken;
  }
  const appId = await resolveTeamsAppId(credentials?.appId);
  const appPassword = (await readSecret(
    credentials?.appPassword,
    "MICROSOFT_APP_PASSWORD",
    "TEAMS_APP_PASSWORD",
    "MICROSOFT_APP_PASSWORD or TEAMS_APP_PASSWORD is required.",
  ))!;
  const tenantId =
    (await readSecret(credentials?.tenantId, "MICROSOFT_TENANT_ID", "TEAMS_TENANT_ID")) ??
    "botframework.com";
  const base = (options.loginBaseUrl ?? "https://login.microsoftonline.com").replace(/\/+$/, "");
  const cacheKey = `${base}:${tenantId}:${appId}`;
  const cached = accessTokenCache.get(cacheKey);
  const now = Date.now();
  if (cached && cached.expiresAt - 60_000 > now) return cached.accessToken;

  const response = await (options.fetch ?? fetch)(
    `${base}/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`,
    {
      body: new URLSearchParams({
        client_id: appId,
        client_secret: appPassword,
        grant_type: "client_credentials",
        scope: "https://api.botframework.com/.default",
      }),
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
    },
  );
  const body = (await parseJsonBody(response)) ?? null;
  if (!response.ok)
    throw new Error(`Teams access-token request failed with HTTP ${response.status}.`);
  const raw = asRecord(body);
  const accessToken = asString(raw?.access_token) ?? "";
  if (!accessToken) throw new Error("Teams access-token response did not include access_token.");
  accessTokenCache.set(cacheKey, {
    accessToken,
    expiresAt: now + (asNumber(raw?.expires_in) ?? 3600) * 1000,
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
  const d = URL.parse(input.serviceUrl);
  if (!d || d.protocol !== "https:" || d.username || d.password || d.search || d.hash) {
    throw new Error(
      "Teams Connector service URL must be an absolute HTTPS URL without credentials, query, or fragment.",
    );
  }
  const response = await (input.fetch ?? fetch)(
    `${input.serviceUrl.replace(/\/+$/, "")}${input.path}`,
    {
      ...(input.body !== undefined && { body: JSON.stringify(parseJsonObject(input.body)) }),
      headers: new Headers({
        authorization: `Bearer ${await resolveTeamsAccessToken(input)}`,
        "content-type": "application/json; charset=utf-8",
      }),
      method: input.method ?? "POST",
      redirect: "error",
    },
  );
  return {
    body: (await parseJsonBody(response)) ?? null,
    ok: response.ok,
    status: response.status,
  };
}

type ActivityCallInput = TeamsApiOptions & {
  readonly activityId?: string;
  readonly body: TeamsOutboundActivity;
  readonly conversationId: string;
  readonly serviceUrl: string;
};

async function invokeActivityApi(
  input: ActivityCallInput,
  method: "POST" | "PUT",
  label: string,
): Promise<TeamsPostedActivity> {
  const base = `/v3/conversations/${encodeURIComponent(input.conversationId)}/activities`;
  const path =
    input.activityId === undefined ? base : `${base}/${encodeURIComponent(input.activityId)}`;
  const res = await callTeamsConnectorApi({ ...input, method, path });
  if (!res.ok) {
    if (method === "PUT") {
      const f = formatApiErrorBody(res.body);
      throw new Error(
        `Teams update activity failed with HTTP ${res.status} for conversation "${input.conversationId}" activity "${input.activityId}": ${f.length <= 1_000 ? f : `${f.slice(0, 997)}...`}`,
      );
    }
    throw new Error(`Teams ${label} failed with HTTP ${res.status}.`);
  }
  return { id: asString(asRecord(res.body)?.id) ?? "", raw: res.body };
}

export const sendTeamsActivity = (i: Omit<ActivityCallInput, "activityId">) =>
  invokeActivityApi(i, "POST", "send activity");
export const replyToTeamsActivity = (i: ActivityCallInput & { readonly activityId: string }) =>
  invokeActivityApi(i, "POST", "reply activity");
export const updateTeamsActivity = (i: ActivityCallInput & { readonly activityId: string }) =>
  invokeActivityApi(i, "PUT", "update activity");
export const triggerTeamsTypingIndicator = async (
  i: TeamsApiOptions & { readonly conversationId: string; readonly serviceUrl: string },
) => {
  await invokeActivityApi({ ...i, body: { type: "typing" } }, "POST", "typing indicator");
};
export const splitTeamsMessageText = (content: string): readonly string[] =>
  splitMessageText(content, TEAMS_MESSAGE_TEXT_MAX_LENGTH);
export const normalizeTeamsPostInput = (m: string | TeamsMessageBody): TeamsMessageBody =>
  typeof m === "string" ? { text: m, textFormat: "markdown" } : m;

function parseAccount(value: unknown): TeamsChannelAccount | null {
  const r = asRecord(value);
  const id = asNonEmptyString(r?.id);
  return r && id
    ? {
        aadObjectId: asNonEmptyString(r.aadObjectId),
        id,
        name: asNonEmptyString(r.name),
        role: asNonEmptyString(r.role),
      }
    : null;
}

export function parseTeamsActivity(value: unknown): TeamsActivity | null {
  const raw = asRecord(value);
  const type = raw?.type;
  if (!raw || (type !== "message" && type !== "invoke" && type !== "conversationUpdate"))
    return null;
  const serviceUrl = asNonEmptyString(raw.serviceUrl);
  const convRec = asRecord(raw.conversation);
  const convId = asNonEmptyString(convRec?.id);
  const from = parseAccount(raw.from);
  const recipient = parseAccount(raw.recipient);
  if (!serviceUrl || !convRec || !convId || !from || !recipient) return null;

  const conversation: TeamsConversationAccount = {
    conversationType: asNonEmptyString(convRec.conversationType),
    id: convId,
    isGroup: asBoolean(convRec.isGroup),
    name: asNonEmptyString(convRec.name),
    tenantId: asNonEmptyString(convRec.tenantId),
  };
  const channelData = asRecord(raw.channelData) ?? {};
  const base: TeamsActivityBase = {
    channelData,
    conversation,
    conversationType: conversation.conversationType,
    from,
    id: asNonEmptyString(raw.id) ?? "",
    raw,
    recipient,
    serviceUrl,
    tenantId: asNonEmptyString(asRecord(channelData.tenant)?.id) ?? conversation.tenantId,
    teamId: asNonEmptyString(asRecord(channelData.team)?.id),
    teamsChannelId: asNonEmptyString(asRecord(channelData.channel)?.id),
  };
  if (type === "conversationUpdate") return { ...base, type };

  const ct = conversation.conversationType;
  const scope: TeamsConversationScope =
    ct === "personal" || ct === "groupChat" || ct === "channel"
      ? ct
      : conversation.isGroup === true
        ? "groupChat"
        : conversation.isGroup === false
          ? "personal"
          : "unknown";
  const replyToId = asNonEmptyString(raw.replyToId);
  const activityValue = asRecord(raw.value);

  if (type === "invoke") {
    const name = asNonEmptyString(raw.name);
    return name ? { ...base, name, replyToId, scope, type, value: activityValue } : null;
  }

  const mentions: TeamsMention[] = (asArray(raw.entities) ?? []).flatMap((item) => {
    const r = asRecord(item);
    const text = r?.type === "mention" ? asNonEmptyString(r.text) : undefined;
    const mentioned = text ? parseAccount(r?.mentioned) : null;
    return text && mentioned ? [{ mentioned, text, type: "mention" as const }] : [];
  });
  const attachments: TeamsAttachment[] = (asArray(raw.attachments) ?? []).flatMap((item) => {
    const r = asRecord(item);
    const contentType = asNonEmptyString(r?.contentType);
    if (!r || !contentType) return [];
    const c = asRecord(r.content);
    return [
      {
        content: c ? parseJsonObject(c) : undefined,
        contentType,
        contentUrl: asNonEmptyString(r.contentUrl),
        name: asNonEmptyString(r.name),
      },
    ];
  });
  let stripped = asString(raw.text) ?? "";
  for (const m of mentions) {
    if (m.mentioned.id === recipient.id) stripped = stripped.replace(m.text, "");
  }
  const trimmed = stripped.trim();
  const text = /<\/?[a-z][\s\S]*>/i.test(trimmed)
    ? convertHtmlToMarkdown(trimmed.replace(/<at>(.*?)<\/at>/gi, "@$1"))
    : trimmed.replace(HTML_ENTITY_RE, (m) => HTML_ENTITIES[m.toLowerCase()] ?? m);

  return {
    ...base,
    attachments,
    isBotMentioned: mentions.some((m) => m.mentioned.id === recipient.id),
    mentions,
    replyToId,
    scope,
    text,
    textFormat: asNonEmptyString(raw.textFormat),
    type,
    value: activityValue,
  };
}

export const teamsThreadRootActivityId = (
  a: TeamsMessageActivity | TeamsInvokeActivity,
): string | null => (a.scope === "personal" ? null : (a.replyToId ?? a.id));

export const formatTeamsContextBlock = (c: TeamsInboundContext): string =>
  buildContextBlock("teams_context", [
    ["response_medium", "microsoft_teams"],
    ["response_instructions", TEAMS_RESPONSE_INSTRUCTIONS],
    ["bot_id", c.botId],
    ["is_mentioned", c.isMentioned],
    ["user_id", c.userId],
    ["user_name", c.userName],
    ["conversation_id", c.conversationId],
    ["scope", c.scope],
    ["conversation_type", c.conversationType],
    ["tenant_id", c.tenantId],
    ["team_id", c.teamId],
    ["channel_id", c.channelId],
    ["activity_id", c.activityId],
  ]);

export const normalizeTeamsFilesPolicy = (
  config: TeamsFilesConfig | undefined,
): TeamsFilesPolicy => ({
  allowedHosts: config?.allowedHosts ?? [],
  enabled: config?.enabled !== false,
  uploadPolicy: mergeUploadPolicy(config?.uploadPolicy),
});

export function collectTeamsFileParts(
  attachments: readonly TeamsAttachment[],
  policy: TeamsFilesPolicy,
): MessageFilePart[] {
  if (!policy.enabled || isUploadsDisabled(policy.uploadPolicy)) return [];
  const parts: MessageFilePart[] = [];
  for (const att of attachments) {
    const content = asRecord(att.content);
    const isInfo = att.contentType === DOWNLOAD_INFO_TYPE;
    const url = isInfo
      ? asString(content?.downloadUrl)
      : att.contentUrl && !att.contentType.startsWith("application/vnd.microsoft.card.")
        ? att.contentUrl
        : undefined;
    if (!url || !isAllowedUrl(url, policy.allowedHosts)) continue;
    const ft = isInfo ? asString(content?.fileType) : undefined;
    const part: MessageFilePart = {
      data: new URL(url),
      filename: att.name ?? `teams-attachment-${parts.length}`,
      mediaType: isInfo
        ? (ft && FILE_TYPE_MEDIA_TYPES[ft.toLowerCase()]) || "application/octet-stream"
        : att.contentType || "application/octet-stream",
      type: "file",
    };
    const violation = evaluateFilePart(part, policy.uploadPolicy);
    if (violation !== null) {
      log.warn(`dropped Teams attachment — ${formatUploadPolicyViolation(violation)}`, {
        name: att.name,
      });
      continue;
    }
    parts.push(part);
  }
  return parts;
}

export function createTeamsFetchFile(
  policy: TeamsFilesPolicy,
  api: TeamsApiOptions = {},
): (url: string) => Promise<FetchFileResult | null> {
  const err = (message: string) =>
    new EveAttachmentError({ adapterKind: "teams", kind: "resolver-threw", message });
  return async (url) => {
    if (!policy.enabled || !isAllowedUrl(url, policy.allowedHosts)) return null;
    const apiFetch = api.fetch ?? fetch;
    let current = new URL(url);
    let token: string | undefined;
    for (let redirects = 0; redirects <= 5; redirects += 1) {
      const headers = new Headers();
      if (current.port === "" && BOT_CONNECTOR_HOSTS.has(current.hostname)) {
        token ??= await resolveTeamsAccessToken(api);
        headers.set("authorization", `Bearer ${token}`);
      }
      const res = await apiFetch(current, { headers, redirect: "manual" });
      if (!REDIRECT_STATUSES.has(res.status)) {
        if (!res.ok)
          throw err(`Teams file fetch returned HTTP ${res.status} for host ${current.hostname}.`);
        return {
          bytes: await readLimitedBytes(res, maxBytesOf(policy.uploadPolicy), "teams"),
          mediaType: res.headers.get("content-type") ?? undefined,
        };
      }
      if (redirects === 5) throw err("Teams file fetch exceeded 5 redirects.");
      const loc = res.headers.get("location");
      if (loc === null)
        throw err(`Teams file fetch redirect from host ${current.hostname} had no location.`);
      const next = new URL(loc, current);
      if (!isAllowedUrl(next.href, policy.allowedHosts))
        throw err(`Teams file fetch redirect to host ${next.hostname} is not allowed.`);
      current = next;
    }
    throw err("Teams file fetch exceeded 5 redirects.");
  };
}

function isAllowedUrl(url: string, allowedHosts: readonly string[] | "*"): boolean {
  const p = URL.parse(url);
  if (!p || p.protocol !== "https:") return false;
  if (allowedHosts === "*") return true;
  if (
    p.port === "" &&
    (BOT_CONNECTOR_HOSTS.has(p.hostname) ||
      p.hostname.endsWith(".sharepoint.com") ||
      p.hostname.endsWith(".sharepoint.us"))
  ) {
    return true;
  }
  return allowedHosts.some((h) =>
    h.includes(":") ? p.host === h : p.port === "" && p.hostname === h,
  );
}

const adaptiveCard = (
  version: string,
  card: { readonly actions?: readonly object[]; readonly body: readonly object[] },
): TeamsAttachment => ({
  content: parseJsonObject({
    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
    ...card,
    type: "AdaptiveCard",
    version,
  }),
  contentType: TEAMS_ADAPTIVE_CARD_CONTENT_TYPE,
});

const literalText = (
  text: string,
  run: { readonly color?: string; readonly fontType?: "Monospace" } = {},
) => ({
  inlines: [{ ...run, text: truncate(text, 4000), type: "TextRun" }],
  type: "RichTextBlock",
});

const textBlock = (text: string, bold = false) => ({
  text,
  type: "TextBlock",
  ...(bold && { weight: "Bolder" }),
  wrap: true,
});

export function renderInteractionMessage(
  request: Interaction,
  options: { readonly adaptiveCardVersion?: string; readonly replyToActivityId?: string } = {},
): TeamsMessageBody {
  const detailsJson =
    request.request.kind === "approval" ? JSON.stringify(request.call?.input ?? {}, null, 2) : null;
  const details = detailsJson && detailsJson !== "{}" ? detailsJson : null;
  const { allowFreeform, display, initialOptionId, options: opts } = request.request;
  const inputs: Record<string, unknown>[] =
    display === "select" && opts?.length
      ? [
          {
            choices: opts.map((o) => ({ title: truncate(o.label, 100), value: o.id })),
            id: TEAMS_HITL_CHOICE_INPUT_ID,
            isMultiSelect: false,
            style: "compact",
            type: "Input.ChoiceSet",
            ...(opts.some((o) => o.id === initialOptionId) && { value: initialOptionId }),
          },
        ]
      : allowFreeform === true || !opts?.length
        ? [
            {
              id: TEAMS_HITL_FREEFORM_INPUT_ID,
              isMultiline: true,
              placeholder: "Type your answer",
              type: "Input.Text",
            },
          ]
        : [];
  const payload = (optionId?: string) => ({
    requestId: request.interactionId,
    [TEAMS_HITL_PROMPT_KEY]: truncate(request.request.prompt, 4000),
    ...(request.request.kind === "approval" && { [TEAMS_HITL_REQUEST_KIND_KEY]: "tool-approval" }),
    ...(options.replyToActivityId !== undefined && {
      replyToActivityId: options.replyToActivityId,
    }),
    ...(optionId !== undefined && { optionId }),
  });
  const actions =
    opts?.length && display !== "select"
      ? opts.slice(0, 6).map((o) => ({
          data: { [TEAMS_HITL_DATA_KEY]: payload(o.id) },
          title: truncate(o.label, 80),
          type: "Action.Submit",
        }))
      : [{ data: { [TEAMS_HITL_DATA_KEY]: payload() }, title: "Submit", type: "Action.Submit" }];

  return {
    attachments: [
      adaptiveCard(options.adaptiveCardVersion ?? "1.5", {
        actions,
        body: [
          literalText(request.request.prompt),
          ...(details ? [literalText(details, { fontType: "Monospace" })] : []),
          ...inputs,
        ],
      }),
    ],
    text: details
      ? `${request.request.prompt}\n\nTool input:\n${truncate(details, 4000)}`
      : request.request.prompt,
    textFormat: "plain",
  };
}

export function renderSettledCard(
  prompt: string | undefined,
  status: { readonly color?: string; readonly text: string },
  includeText = false,
): TeamsMessageBody {
  const card: TeamsMessageBody = {
    attachments: [
      adaptiveCard("1.5", {
        body: [
          ...(prompt === undefined ? [] : [literalText(prompt)]),
          literalText(status.text, { color: status.color }),
        ],
      }),
    ],
  };
  return includeText ? { ...card, text: status.text, textFormat: "plain" } : card;
}

export function renderAnsweredInteractionMessage(input: {
  readonly by?: string;
  readonly includeText?: boolean;
  readonly label?: string;
  readonly prompt: string;
}): TeamsMessageBody {
  const answered = input.by ? `Answered by ${input.by}` : "Answered";
  return renderSettledCard(
    input.prompt,
    { color: "good", text: input.label ? `${answered}: ${input.label}` : answered },
    input.includeText !== false,
  );
}

const readActionData = (v: Record<string, unknown> | undefined) =>
  asRecord(asRecord(v?.action)?.data);
const activityValue = (a: TeamsActivity) =>
  a.type === "message"
    ? a.value
    : a.type === "invoke"
      ? (readActionData(a.value) ?? a.value)
      : undefined;

export function readHitlPayload(activity: TeamsActivity): Record<string, unknown> | undefined {
  const val = activityValue(activity);
  return val
    ? (asRecord(val[TEAMS_HITL_DATA_KEY]) ?? asRecord(readActionData(val)?.[TEAMS_HITL_DATA_KEY]))
    : undefined;
}

export const isTeamsToolApprovalResponseActivity = (a: TeamsActivity): boolean =>
  readHitlPayload(a)?.[TEAMS_HITL_REQUEST_KIND_KEY] === "tool-approval";
export const readTeamsInputPrompt = (a: TeamsActivity): string | undefined =>
  asNonEmptyString(readHitlPayload(a)?.[TEAMS_HITL_PROMPT_KEY]);
export const readTeamsInputReplyToActivityId = (a: TeamsActivity): string | null =>
  asString(readHitlPayload(a)?.replyToActivityId) ?? null;

export function deriveTeamsAnswers(activity: TeamsActivity): readonly ValidatedAnswer[] {
  const value = activityValue(activity);
  const payload = readHitlPayload(activity);
  const requestId = asNonEmptyString(payload?.requestId);
  if (!value || !payload || !requestId) return [];
  const optionId = asString(payload.optionId) ?? asString(value[TEAMS_HITL_CHOICE_INPUT_ID]);
  const text = asString(value[TEAMS_HITL_FREEFORM_INPUT_ID]);
  if (optionId !== undefined) return [parseAnswer({ interactionId: requestId, optionId })];
  if (text !== undefined) return [parseAnswer({ interactionId: requestId, text })];
  return [parseAnswer({ interactionId: requestId })];
}

export const teamsInvokeResponse = (
  input: { readonly message?: string; readonly statusCode?: number } = {},
): JsonObject => ({
  statusCode: input.statusCode ?? 200,
  type: "application/vnd.microsoft.activity.message",
  value: input.message ?? "Answer received.",
});

export function renderTeamsAuthorizationPrompt(
  event: SignIn,
  options: { readonly adaptiveCardVersion: string; readonly requester: string | undefined },
): TeamsMessageBody {
  const { displayName, instructions, url, userCode } = event;
  const codeHint = userCode
    ? `If ${displayName} asks for a confirmation code, enter ${userCode}.`
    : undefined;
  return {
    attachments: [
      adaptiveCard(options.adaptiveCardVersion, {
        actions: url ? [{ title: `Sign in with ${displayName}`, type: "Action.OpenUrl", url }] : [],
        body: [
          textBlock(`Authorization required for ${displayName}`, true),
          textBlock(
            options.requester
              ? `Requested by ${options.requester}.`
              : "No triggering user is available for a private prompt.",
          ),
          ...[instructions, codeHint]
            .filter((l): l is string => Boolean(l))
            .map((l) => textBlock(l)),
        ],
      }),
    ],
    text: [
      url
        ? `Authorization required for ${displayName}: ${url}`
        : `Authorization required for ${displayName}.`,
      instructions,
      codeHint,
    ]
      .filter(Boolean)
      .join(" "),
  };
}

export function renderTeamsAuthorizationStatus(
  event: SignIn,
  options: {
    readonly adaptiveCardVersion: string;
    readonly replyToActivityId: string | undefined;
    readonly requester: string | undefined;
  },
): TeamsMessageBody {
  const notice = options.requester
    ? `${options.requester} must sign in to continue. Only they can open the sign-in.`
    : "Only the person who needs to sign in can open it.";
  const reveal: TeamsAuthorizationReveal = {
    interactionId: event.interactionId,
    name: event.name,
    replyToActivityId: options.replyToActivityId,
  };
  return {
    attachments: [
      adaptiveCard(options.adaptiveCardVersion, {
        actions: [
          {
            data: { [AUTH_DATA_KEY]: reveal },
            title: "Sign in",
            type: "Action.Execute",
            verb: "eve.authorization.reveal",
          },
        ],
        body: [
          textBlock(`Authorization required for ${event.displayName}`, true),
          textBlock(notice),
        ],
      }),
    ],
    text: `Authorization required for ${event.displayName}. ${notice}`,
  };
}

export function readTeamsAuthorizationReveal(
  activity: TeamsInvokeActivity,
): TeamsAuthorizationReveal | null {
  const reveal = asRecord(readActionData(activity.value)?.[AUTH_DATA_KEY]);
  const name = asString(reveal?.name);
  const interactionId = asString(reveal?.interactionId);
  return reveal && name !== undefined && interactionId !== undefined
    ? { interactionId, name, replyToActivityId: asString(reveal.replyToActivityId) }
    : null;
}

export async function answerTeamsAuthorizationReveal(input: {
  readonly adaptiveCardVersion: string;
  readonly auth: SessionAuthContext | null;
  readonly presser: TeamsChannelAccount;
  readonly resolveSession: () => Promise<Session | undefined>;
  readonly reveal: TeamsAuthorizationReveal;
}): Promise<JsonObject> {
  if (input.auth === null) return teamsInvokeResponse({ message: NOT_YOURS });
  let event: SignIn | undefined;
  try {
    const session = await input.resolveSession();
    event =
      session &&
      (await findPendingAuthorization(
        session,
        (c) => c.name === input.reveal.name && c.interactionId === input.reveal.interactionId,
      ));
  } catch (error) {
    log.error("Teams sign-in lookup failed", { error });
  }
  if (event === undefined)
    return teamsInvokeResponse({ message: "This sign-in is no longer active." });
  if (input.auth.principalId !== event.principalId)
    return teamsInvokeResponse({ message: NOT_YOURS });
  const prompt = renderTeamsAuthorizationPrompt(event, {
    adaptiveCardVersion: input.adaptiveCardVersion,
    requester: input.presser.name ?? input.presser.id,
  });
  return parseJsonObject({
    statusCode: 200,
    type: TEAMS_ADAPTIVE_CARD_CONTENT_TYPE,
    value: prompt.attachments?.[0]?.content,
  });
}
