import type { FetchFileResult } from "#channel/adapter.js";
import { EveAttachmentError } from "#internal/attachments/errors.js";
import { maxBytesOf, readLimitedBytes } from "#internal/attachments/limited-read.js";
import { createLogger } from "#internal/logging.js";
import { buildTurnMessageContent } from "#public/channels/shared/attachments.js";
import {
  downloadTelegramFile,
  getTelegramFile,
  type TelegramApiOptions,
} from "#public/channels/telegram/api.js";
import type { TelegramAttachment, TelegramMessage } from "#public/channels/telegram/inbound.js";
import {
  evaluateFilePart,
  formatUploadPolicyViolation,
  isMediaTypeAllowed,
  isUploadsDisabled,
  type UploadPolicy,
} from "#public/channels/upload-policy.js";
import type { MessageContent, MessageFilePart } from "#shared/message-content.js";

const log = createLogger("telegram.attachments");

export const TELEGRAM_FILE_URL_PROTOCOL = "telegram-file:";

export function collectTelegramFileParts(
  attachments: readonly TelegramAttachment[],
  policy: UploadPolicy,
): MessageFilePart[] {
  if (isUploadsDisabled(policy)) return [];
  const parts: MessageFilePart[] = [];
  for (const attachment of attachments) {
    const mediaType =
      attachment.mediaType ??
      (attachment.kind === "photo" ? "image/jpeg" : "application/octet-stream");
    const filename =
      attachment.fileName ??
      (attachment.kind === "photo" ? `photo-${parts.length}.jpg` : `file-${parts.length}`);
    const part: MessageFilePart = {
      data: createTelegramFileUrl({ fileId: attachment.fileId, filename, mediaType }),
      filename,
      mediaType,
      type: "file",
    };
    const violation =
      policy === "disabled" || !isMediaTypeAllowed(mediaType, policy)
        ? evaluateFilePart(part, policy)
        : attachment.size !== undefined && attachment.size > policy.maxBytes
          ? {
              byteLength: attachment.size,
              filename,
              kind: "too-large" as const,
              limit: policy.maxBytes,
              mediaType,
            }
          : null;
    if (violation !== null) {
      log.warn(`dropped attachment — ${formatUploadPolicyViolation(violation)}`, {
        fileId: attachment.fileId,
        name: attachment.fileName,
      });
      continue;
    }
    parts.push(part);
  }
  return parts;
}

export function buildTelegramTurnMessage(
  message: Pick<TelegramMessage, "caption" | "text">,
  fileParts: readonly MessageFilePart[],
): MessageContent {
  return buildTurnMessageContent(message.text || message.caption, fileParts);
}

export function createTelegramFetchFile(input: {
  readonly api?: Omit<TelegramApiOptions, "credentials">;
  readonly credentials?: TelegramApiOptions["credentials"];
  readonly policy: UploadPolicy;
}): (url: string) => Promise<FetchFileResult | null> {
  return async (url) => {
    const parsed = URL.parse(url);
    if (!parsed || parsed.protocol !== TELEGRAM_FILE_URL_PROTOCOL) return null;
    const fileId = decodeURIComponent(parsed.pathname);
    if (!fileId) return null;
    const filename = parsed.searchParams.get("filename") ?? undefined;
    const refMediaType = parsed.searchParams.get("mediaType") ?? undefined;

    const apiOpts = {
      apiBaseUrl: input.api?.apiBaseUrl,
      credentials: input.credentials,
      fetch: input.api?.fetch,
      fileBaseUrl: input.api?.fileBaseUrl,
    };
    const file = await getTelegramFile({ ...apiOpts, fileId });
    const response = await downloadTelegramFile({ ...apiOpts, filePath: file.filePath });
    if (!response.ok) {
      throw new EveAttachmentError({
        adapterKind: "telegram",
        kind: "resolver-threw",
        message: `Telegram file fetch returned HTTP ${response.status}.`,
      });
    }
    const bytes = await readLimitedBytes(response, maxBytesOf(input.policy), "telegram");
    const mediaType =
      refMediaType ?? response.headers.get("content-type") ?? "application/octet-stream";
    const violation = evaluateFilePart(
      { data: bytes, filename, mediaType, type: "file" },
      input.policy,
    );
    if (violation !== null) {
      throw new EveAttachmentError({
        adapterKind: "telegram",
        kind: "resolver-threw",
        message: `Telegram file rejected — ${formatUploadPolicyViolation(violation)}`,
      });
    }
    return { bytes, filename, mediaType };
  };
}

export function createTelegramFileUrl(input: {
  readonly fileId: string;
  readonly filename?: string;
  readonly mediaType?: string;
}): URL {
  const params = new URLSearchParams();
  if (input.filename !== undefined) params.set("filename", input.filename);
  if (input.mediaType !== undefined) params.set("mediaType", input.mediaType);
  const suffix = params.size > 0 ? `?${params.toString()}` : "";
  return new URL(`${TELEGRAM_FILE_URL_PROTOCOL}${encodeURIComponent(input.fileId)}${suffix}`);
}
