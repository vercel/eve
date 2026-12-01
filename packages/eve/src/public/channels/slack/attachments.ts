import type { FetchFileContext, FetchFileResult } from "#channel/adapter.js";
import { EveAttachmentError } from "#internal/attachments/errors.js";
import { readLimitedBytes } from "#internal/attachments/limited-read.js";
import { createLogger } from "#internal/logging.js";
import { buildTurnMessageContent } from "#public/channels/shared/attachments.js";
import {
  resolveSlackBotToken,
  THREAD_REFRESH_LIMIT,
  type SlackBotToken,
  type SlackThread,
  type SlackThreadMessage,
} from "#public/channels/slack/api.js";
import {
  parseAttachments,
  type SlackAttachment,
  type SlackMessage,
} from "#public/channels/slack/inbound.js";
import {
  isConfiguredSlackFileUrl,
  resolveSlackTransportOptions,
  type SlackTransportOptions,
} from "#public/channels/slack/transport.js";
import {
  DEFAULT_UPLOAD_POLICY,
  evaluateFilePart,
  formatUploadPolicyViolation,
  isUploadsDisabled,
  type UploadPolicy,
} from "#public/channels/upload-policy.js";
import type { MessageContent, MessageFilePart } from "#shared/message-content.js";

const log = createLogger("slack.attachments");
const THREAD_LOOKBACK_MESSAGES = 10;

export function collectSlackFileParts(
  attachments: readonly SlackAttachment[] | undefined,
  policy: UploadPolicy,
): MessageFilePart[] {
  const parts: MessageFilePart[] = [];
  for (const att of attachments ?? []) {
    if (!att.url) {
      log.warn("dropped attachment — no url available", { name: att.name });
      continue;
    }
    const part: MessageFilePart = {
      data: new URL(att.url),
      filename: att.name ?? `attachment-${parts.length}`,
      mediaType: att.mimeType ?? "application/octet-stream",
      type: "file",
    };
    const violation = evaluateFilePart(part, policy);
    if (violation) {
      log.warn(`dropped attachment — ${formatUploadPolicyViolation(violation)}`, {
        name: att.name,
      });
      continue;
    }
    parts.push(part);
  }
  return parts;
}

export async function collectInboundFileParts(input: {
  readonly botUserId: string | undefined;
  readonly fetchThreadWindow?: (
    latest: string,
    size: number,
  ) => Promise<readonly SlackThreadMessage[] | undefined>;
  readonly isMentioned: boolean;
  readonly mention: Pick<SlackMessage, "attachments" | "threadTs" | "ts">;
  readonly policy: UploadPolicy;
  readonly thread: SlackThread;
}): Promise<MessageFilePart[]> {
  const fromMention = collectSlackFileParts(input.mention.attachments, input.policy);
  if (fromMention.length > 0 || !input.isMentioned || isUploadsDisabled(input.policy))
    return fromMention;
  if (input.mention.threadTs === input.mention.ts) return [];

  if (input.thread.recentMessages.length === 0) {
    try {
      await input.thread.refresh();
    } catch (error) {
      log.warn("slack thread refresh failed for attachment collection", { error });
      return [];
    }
  }

  let recent: readonly SlackThreadMessage[] = input.thread.recentMessages;
  if (!recent.some((m) => m.ts === input.mention.ts)) {
    if (!input.fetchThreadWindow || recent.length < THREAD_REFRESH_LIMIT) return [];
    try {
      recent =
        (await input.fetchThreadWindow(input.mention.ts, THREAD_LOOKBACK_MESSAGES + 1)) ?? [];
    } catch (error) {
      log.warn("slack thread window fetch failed for attachment collection", { error });
      return [];
    }
  }

  const trigger = recent.findIndex((m) => m.ts === input.mention.ts);
  if (trigger === -1) return [];
  const attachments: SlackAttachment[] = [];
  const seen = new Set<string>();
  for (const msg of recent
    .slice(Math.max(0, trigger - THREAD_LOOKBACK_MESSAGES), trigger)
    .toReversed()) {
    if (msg.isMe) continue;
    if (
      input.botUserId &&
      (msg.text.includes(`<@${input.botUserId}>`) || msg.text.includes(`<@${input.botUserId}|`))
    ) {
      break;
    }
    const raw = msg.raw as { files?: readonly Record<string, unknown>[] } | undefined;
    const files = parseAttachments(raw?.files).filter((f) => f.id === "" || !seen.has(f.id));
    files.forEach((f) => seen.add(f.id));
    attachments.unshift(...files);
  }
  return collectSlackFileParts(attachments, input.policy);
}

export function buildSlackTurnMessage(
  text: string,
  fileParts: readonly MessageFilePart[],
): MessageContent {
  return buildTurnMessageContent(text, fileParts);
}

export function createSlackFetchFile(input: {
  readonly api?: SlackTransportOptions;
  readonly botToken?: SlackBotToken;
  readonly maxBytes?: number;
}): (url: string, context?: FetchFileContext) => Promise<FetchFileResult | null> {
  const api = resolveSlackTransportOptions(input.api);
  return async (url, context) => {
    const parsed = URL.parse(url);
    const isSlackHost =
      parsed?.protocol === "https:" &&
      (parsed.hostname === "files.slack.com" ||
        ((parsed.hostname === "enterprise.slack.com" ||
          parsed.hostname.endsWith(".enterprise.slack.com")) &&
          parsed.pathname.startsWith("/files/")));
    if (!isConfiguredSlackFileUrl(api, url) && !isSlackHost) return null;

    const teamId =
      typeof context?.state.installationTeamId === "string"
        ? context.state.installationTeamId
        : undefined;
    const token = await resolveSlackBotToken(input.botToken, { teamId });
    const response = await (api?.fetch ?? fetch)(url, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new EveAttachmentError({
        adapterKind: "slack",
        kind: "resolver-threw",
        message: `Slack file fetch returned HTTP ${response.status}.`,
      });
    }
    const mediaType = response.headers.get("content-type") ?? undefined;
    if (mediaType?.split(";", 1)[0]?.trim().toLowerCase() === "text/html") {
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
