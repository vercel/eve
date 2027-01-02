import type { MessageContent, MessageFilePart, MessageTextPart } from "#shared/message-content.js";

import type { FetchFileContext, FetchFileResult } from "#channel/adapter.js";
import { EveAttachmentError } from "#attachments/errors.js";
import { readLimitedBytes } from "#attachments/limited-read.js";
import { createLogger } from "#context/logging.js";
import {
  resolveSlackBotToken,
  THREAD_REFRESH_LIMIT,
  type SlackBotToken,
  type SlackThread,
  type SlackThreadMessage,
} from "#channels/slack/api.js";
import {
  parseAttachments,
  type SlackAttachment,
  type SlackMessage,
} from "#channels/slack/inbound.js";
import {
  isConfiguredSlackFileUrl,
  resolveSlackTransportOptions,
  type SlackTransportOptions,
} from "#channels/slack/transport.js";
import {
  evaluateFilePart,
  formatUploadPolicyViolation,
  isUploadsDisabled,
} from "#channel/upload-policy.js";
import { DEFAULT_UPLOAD_POLICY, type UploadPolicy } from "#channel/upload-policy.js";
import { REDIRECT_STATUSES } from "#execution/public-destination.js";

const log = createLogger("slack.attachments");

const THREAD_LOOKBACK_MESSAGES = 10;
const FILE_FETCH_TIMEOUT_MS = 30_000;
const MAX_FILE_REDIRECTS = 3;
const SLACK_MISSING_FILES_READ_MESSAGE =
  "Slack returned an HTML sign-in page instead of file bytes. The bot token may be missing the files:read scope. Add the scope, reinstall the Slack app, and retry.";

export function collectSlackFileParts(
  attachments: readonly SlackAttachment[] | undefined,
  policy: UploadPolicy,
): MessageFilePart[] {
  const parts: MessageFilePart[] = [];
  for (const attachment of attachments ?? []) {
    const part = toSlackFilePart(attachment, parts.length);
    if (part === null) continue;

    const violation = evaluateFilePart(part, policy);
    if (violation !== null) {
      log.warn(`dropped attachment — ${formatUploadPolicyViolation(violation)}`, {
        name: attachment.name,
      });
      continue;
    }
    parts.push(part);
  }
  return parts;
}

function toSlackFilePart(attachment: SlackAttachment, index: number): MessageFilePart | null {
  if (!attachment.url) {
    log.warn("dropped attachment — no url available", {
      name: attachment.name,
    });
    return null;
  }
  const url = URL.parse(attachment.url);
  if (url === null) {
    log.warn("dropped attachment — url is not valid", {
      name: attachment.name,
    });
    return null;
  }

  return {
    type: "file",
    mediaType: attachment.mimeType ?? "application/octet-stream",
    filename: attachment.name ?? `attachment-${index}`,
    data: url,
  };
}

async function resolveStubAttachments(
  attachments: readonly SlackAttachment[],
  policy: UploadPolicy,
  fetchFileInfo: ((fileId: string) => Promise<Record<string, unknown> | undefined>) | undefined,
): Promise<readonly SlackAttachment[]> {
  if (fetchFileInfo === undefined || isUploadsDisabled(policy)) return attachments;
  const resolved = await Promise.all(
    attachments.map(async (attachment): Promise<readonly SlackAttachment[]> => {
      if (attachment.id === "" || attachment.url) return [attachment];
      try {
        const file = await fetchFileInfo(attachment.id);
        return file === undefined ? [attachment] : parseAttachments([file]);
      } catch (error) {
        log.warn("slack file lookup failed for attachment", { error, fileId: attachment.id });
        return [attachment];
      }
    }),
  );
  return resolved.flat();
}

export async function collectInboundFileParts(input: {
  readonly mention: Pick<SlackMessage, "attachments" | "threadTs" | "ts">;
  readonly thread: SlackThread;
  readonly policy: UploadPolicy;
  readonly isMentioned: boolean;
  readonly botUserId: string | undefined;
  readonly fetchThreadWindow?: (
    latest: string,
    size: number,
  ) => Promise<readonly SlackThreadMessage[] | undefined>;
  readonly fetchFileInfo?: (fileId: string) => Promise<Record<string, unknown> | undefined>;
}): Promise<MessageFilePart[]> {
  const fromMention = collectSlackFileParts(
    await resolveStubAttachments(input.mention.attachments, input.policy, input.fetchFileInfo),
    input.policy,
  );
  if (fromMention.length > 0 || !input.isMentioned) return fromMention;
  if (isUploadsDisabled(input.policy)) return [];
  if (input.mention.threadTs === input.mention.ts) return [];

  if (input.thread.recentMessages.length === 0) {
    try {
      await input.thread.refresh();
    } catch (error) {
      log.warn("slack thread refresh failed for attachment collection", { error });
      return [];
    }
  }

  const recent = await withTrigger(input);
  const trigger = recent.findIndex((message) => message.ts === input.mention.ts);
  if (trigger === -1) return [];
  const earlier = recent.slice(Math.max(0, trigger - THREAD_LOOKBACK_MESSAGES), trigger);
  const attachments: SlackAttachment[] = [];
  const seen = new Set<string>();
  for (const message of earlier.toReversed()) {
    if (message.isMe) continue;
    if (mentionsApp(message.text, input.botUserId)) break;
    const raw = message.raw as { files?: readonly Record<string, unknown>[] } | undefined;
    const files = parseAttachments(raw?.files).filter(
      (file) => file.id === "" || !seen.has(file.id),
    );
    for (const file of files) seen.add(file.id);
    attachments.unshift(...files);
  }
  return collectSlackFileParts(attachments, input.policy);
}

async function withTrigger(input: {
  readonly mention: Pick<SlackMessage, "ts">;
  readonly thread: SlackThread;
  readonly fetchThreadWindow?: (
    latest: string,
    size: number,
  ) => Promise<readonly SlackThreadMessage[] | undefined>;
}): Promise<readonly SlackThreadMessage[]> {
  const cached = input.thread.recentMessages;
  if (cached.some((message) => message.ts === input.mention.ts)) return cached;
  if (input.fetchThreadWindow === undefined || cached.length < THREAD_REFRESH_LIMIT) return [];
  try {
    return (await input.fetchThreadWindow(input.mention.ts, THREAD_LOOKBACK_MESSAGES + 1)) ?? [];
  } catch (error) {
    log.warn("slack thread window fetch failed for attachment collection", { error });
    return [];
  }
}

function mentionsApp(text: string, botUserId: string | undefined): boolean {
  return (
    botUserId !== undefined &&
    (text.includes(`<@${botUserId}>`) || text.includes(`<@${botUserId}|`))
  );
}

export function buildSlackTurnMessage(
  text: string,
  fileParts: readonly MessageFilePart[],
): MessageContent {
  if (fileParts.length === 0) {
    return text;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return [...fileParts];
  }
  const textPart: MessageTextPart = { type: "text", text };
  return [textPart, ...fileParts];
}

export function createSlackFetchFile(input: {
  readonly api?: SlackTransportOptions;
  readonly botToken?: SlackBotToken;
  readonly maxBytes?: number;
}): (url: string, context?: FetchFileContext) => Promise<FetchFileResult | null> {
  const api = resolveSlackTransportOptions(input.api);
  return async (url, context) => {
    if (!isAllowedSlackFileUrl(api, url)) {
      return null;
    }
    const appId = context?.state.appId;
    const installationTeamId = context?.state.installationTeamId;
    const token = await resolveSlackBotToken(input.botToken, {
      ...(typeof appId === "string" && appId.length > 0 && { appId }),
      teamId: typeof installationTeamId === "string" ? installationTeamId : undefined,
    });
    const response = await fetchSlackFileResponse(url, token, api);
    if (!response.ok) {
      throw new EveAttachmentError({
        adapterKind: "slack",
        kind: "resolver-threw",
        message: `Slack file fetch returned HTTP ${response.status}.`,
      });
    }
    const mediaType = response.headers.get("content-type") ?? undefined;
    const normalizedMediaType = mediaType?.split(";", 1)[0]?.trim().toLowerCase();
    if (normalizedMediaType === "text/html") {
      throw new EveAttachmentError({
        adapterKind: "slack",
        kind: "resolver-threw",
        message: SLACK_MISSING_FILES_READ_MESSAGE,
      });
    }
    return {
      bytes: await readLimitedBytes(
        response,
        input.maxBytes ?? DEFAULT_UPLOAD_POLICY.maxBytes,
        "slack",
      ),
      mediaType,
    };
  };
}

async function fetchSlackFileResponse(
  url: string,
  token: string,
  api: SlackTransportOptions | undefined,
): Promise<Response> {
  const fetcher = api?.fetch ?? fetch;
  const signal = AbortSignal.timeout(FILE_FETCH_TIMEOUT_MS);
  const initialUrl = new URL(url);
  let currentUrl = initialUrl;

  for (let redirectCount = 0; redirectCount <= MAX_FILE_REDIRECTS; redirectCount += 1) {
    const headers: Record<string, string> =
      currentUrl.origin === initialUrl.origin ? { authorization: `Bearer ${token}` } : {};
    const response = await fetcher(currentUrl.href, {
      headers,
      redirect: "manual",
      signal,
    });
    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    if (redirectCount === MAX_FILE_REDIRECTS) {
      throw slackAttachmentError(`Slack file fetch exceeded ${MAX_FILE_REDIRECTS} redirects.`);
    }
    const location = response.headers.get("location");
    if (location === null) {
      throw slackAttachmentError(
        `Slack file fetch redirect from host ${currentUrl.hostname} had no location.`,
      );
    }
    const nextUrl = URL.parse(location, currentUrl);
    if (nextUrl === null) {
      throw slackAttachmentError(
        `Slack file fetch redirect from host ${currentUrl.hostname} had an invalid location.`,
      );
    }
    if (!isAllowedSlackFileUrl(api, nextUrl.href)) {
      if (isSlackSignInUrl(nextUrl)) {
        throw slackAttachmentError(SLACK_MISSING_FILES_READ_MESSAGE);
      }
      throw slackAttachmentError(
        `Slack file fetch redirect to host ${nextUrl.hostname} is not allowed.`,
      );
    }
    currentUrl = nextUrl;
  }

  throw slackAttachmentError(`Slack file fetch exceeded ${MAX_FILE_REDIRECTS} redirects.`);
}

function slackAttachmentError(message: string): EveAttachmentError {
  return new EveAttachmentError({
    adapterKind: "slack",
    kind: "resolver-threw",
    message,
  });
}

function isAllowedSlackFileUrl(api: SlackTransportOptions | undefined, url: string): boolean {
  return isConfiguredSlackFileUrl(api, url) || isSlackFileUrl(url);
}

function isSlackSignInUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    (url.hostname === "slack.com" || url.hostname.endsWith(".slack.com"))
  );
}

function isSlackFileUrl(url: string): boolean {
  const parsed = URL.parse(url);
  if (
    parsed?.protocol !== "https:" ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    return false;
  }
  if (parsed.hostname === "files.slack.com") {
    return true;
  }
  return (
    (parsed.hostname === "enterprise.slack.com" ||
      parsed.hostname.endsWith(".enterprise.slack.com")) &&
    parsed.pathname.startsWith("/files/")
  );
}
