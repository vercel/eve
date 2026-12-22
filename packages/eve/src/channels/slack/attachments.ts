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

const log = createLogger("slack.attachments");

const THREAD_LOOKBACK_MESSAGES = 10;
const FILE_FETCH_TIMEOUT_MS = 30_000;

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

/** The files of one inbound message, and the thread messages eve looks back in for more. */
export interface SlackTurnFiles {
  readonly attachments: readonly SlackAttachment[];
  readonly recentMessages: readonly SlackThreadMessage[];
}

/**
 * Loads what {@link selectSlackFileParts} needs from Slack: the mention's attachments with stubs
 * filled from files.info, and the thread's recent messages when eve has to look back for files.
 */
export async function loadSlackTurnFiles(input: {
  readonly mention: Pick<SlackMessage, "attachments" | "threadTs" | "ts">;
  readonly thread: SlackThread;
  readonly policy: UploadPolicy;
  readonly isMentioned: boolean;
  readonly fetchThreadWindow?: (
    latest: string,
    size: number,
  ) => Promise<readonly SlackThreadMessage[] | undefined>;
  readonly fetchFileInfo?: (fileId: string) => Promise<Record<string, unknown> | undefined>;
}): Promise<SlackTurnFiles> {
  const attachments = await resolveStubAttachments(
    input.mention.attachments,
    input.policy,
    input.fetchFileInfo,
  );
  const noLookBack = { attachments, recentMessages: [] };
  if (collectSlackFileParts(attachments, input.policy).length > 0 || !input.isMentioned) {
    return noLookBack;
  }
  if (isUploadsDisabled(input.policy)) return noLookBack;
  if (input.mention.threadTs === input.mention.ts) return noLookBack;

  if (input.thread.recentMessages.length === 0) {
    try {
      await input.thread.refresh();
    } catch (error) {
      log.warn("slack thread refresh failed for attachment collection", { error });
      return noLookBack;
    }
  }

  return { attachments, recentMessages: await withTrigger(input) };
}

/**
 * The file parts eve's Slack channel sends with an inbound message: the message's own files, or,
 * when it mentions the app in a thread and has none, the files of up to 10 earlier messages back
 * to the previous mention of the app, skipping the app's own messages.
 */
export function selectSlackFileParts(input: {
  readonly mention: { readonly attachments: readonly SlackAttachment[] } & Pick<
    SlackMessage,
    "threadTs" | "ts"
  >;
  readonly recentMessages: readonly Pick<SlackThreadMessage, "isMe" | "raw" | "text" | "ts">[];
  readonly policy: UploadPolicy;
  readonly isMentioned: boolean;
  readonly botUserId: string | undefined;
}): MessageFilePart[] {
  const fromMention = collectSlackFileParts(input.mention.attachments, input.policy);
  if (fromMention.length > 0 || !input.isMentioned) return fromMention;
  if (isUploadsDisabled(input.policy)) return [];
  if (input.mention.threadTs === input.mention.ts) return [];

  const recent = input.recentMessages;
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
    if (!isConfiguredSlackFileUrl(api, url) && !isSlackFileUrl(url)) {
      return null;
    }
    const installationTeamId = context?.state.installationTeamId;
    const token = await resolveSlackBotToken(input.botToken, {
      teamId: typeof installationTeamId === "string" ? installationTeamId : undefined,
    });
    const response = await (api?.fetch ?? fetch)(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(FILE_FETCH_TIMEOUT_MS),
    });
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
        message:
          "Slack returned an HTML sign-in page instead of file bytes. The bot token may be missing the files:read scope. Add the scope, reinstall the Slack app, and retry.",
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

function isSlackFileUrl(url: string): boolean {
  const parsed = URL.parse(url);
  if (parsed?.protocol !== "https:") {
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
