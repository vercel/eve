import type { MessageContent, MessageFilePart, MessageTextPart } from "#shared/message-content.js";

import type { FetchFileResult } from "#channel/adapter.js";
import { EveAttachmentError } from "#attachments/errors.js";
import { maxBytesOf, readLimitedBytes } from "#attachments/limited-read.js";
import { createLogger } from "#context/logging.js";
import {
  downloadTelegramFile,
  getTelegramFile,
  type TelegramApiOptions,
} from "#channels/telegram/api.js";
import type { TelegramAttachment, TelegramMessage } from "#channels/telegram/inbound.js";
import {
  evaluateFilePart,
  formatUploadPolicyViolation,
  isMediaTypeAllowed,
  isUploadsDisabled,
  type UploadPolicy,
} from "#channel/upload-policy.js";

const log = createLogger("telegram.attachments");

export const TELEGRAM_FILE_URL_PROTOCOL = "telegram-file:";

export function collectTelegramFileParts(
  attachments: readonly TelegramAttachment[],
  policy: UploadPolicy,
): MessageFilePart[] {
  if (isUploadsDisabled(policy)) return [];

  const parts: MessageFilePart[] = [];
  for (const attachment of attachments) {
    const part = toTelegramFilePart(attachment, parts.length);
    if (part === null) continue;

    const violation = evaluateTelegramFilePart(part, attachment.size, policy);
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
  const text = message.text || message.caption;
  if (fileParts.length === 0) return text;
  if (text.trim().length === 0) return [...fileParts];
  const textPart: MessageTextPart = { type: "text", text };
  return [textPart, ...fileParts];
}

export function createTelegramFetchFile(input: {
  readonly api?: Omit<TelegramApiOptions, "credentials">;
  readonly credentials?: TelegramApiOptions["credentials"];
  readonly policy: UploadPolicy;
}): (url: string) => Promise<FetchFileResult | null> {
  return async (url) => {
    const ref = parseTelegramFileUrl(url);
    if (ref === null) return null;

    const file = await getTelegramFile({
      apiBaseUrl: input.api?.apiBaseUrl,
      credentials: input.credentials,
      fetch: input.api?.fetch,
      fileId: ref.fileId,
    });
    const response = await downloadTelegramFile({
      apiBaseUrl: input.api?.apiBaseUrl,
      credentials: input.credentials,
      fetch: input.api?.fetch,
      fileBaseUrl: input.api?.fileBaseUrl,
      filePath: file.filePath,
    });
    if (!response.ok) {
      throw new EveAttachmentError({
        adapterKind: "telegram",
        kind: "resolver-threw",
        message: `Telegram file fetch returned HTTP ${response.status}.`,
      });
    }

    const bytes = await readLimitedBytes(response, maxBytesOf(input.policy), "telegram");
    const mediaType =
      ref.mediaType ?? response.headers.get("content-type") ?? "application/octet-stream";
    const result: FetchFileResult = {
      bytes,
      filename: ref.filename,
      mediaType,
    };

    const violation = evaluateFilePart(
      {
        data: result.bytes,
        filename: result.filename,
        mediaType,
        type: "file",
      },
      input.policy,
    );
    if (violation !== null) {
      throw new EveAttachmentError({
        adapterKind: "telegram",
        kind: "resolver-threw",
        message: `Telegram file rejected — ${formatUploadPolicyViolation(violation)}`,
      });
    }
    return result;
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

function toTelegramFilePart(attachment: TelegramAttachment, index: number): MessageFilePart | null {
  const mediaType =
    attachment.mediaType ??
    (attachment.kind === "photo"
      ? "image/jpeg"
      : attachment.kind === "video" || attachment.kind === "video_note"
        ? "video/mp4"
        : "application/octet-stream");
  const filename =
    attachment.fileName ??
    (attachment.kind === "photo"
      ? `photo-${index}.jpg`
      : attachment.kind === "video"
        ? `video-${index}.mp4`
        : attachment.kind === "video_note"
          ? `video-note-${index}.mp4`
          : `file-${index}`);

  return {
    data: createTelegramFileUrl({
      fileId: attachment.fileId,
      filename,
      mediaType,
    }),
    filename,
    mediaType,
    type: "file",
  };
}

function parseTelegramFileUrl(
  url: string,
): { readonly fileId: string; readonly filename?: string; readonly mediaType?: string } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== TELEGRAM_FILE_URL_PROTOCOL) return null;
  const fileId = decodeURIComponent(parsed.pathname);
  if (!fileId) return null;
  return {
    fileId,
    filename: parsed.searchParams.get("filename") ?? undefined,
    mediaType: parsed.searchParams.get("mediaType") ?? undefined,
  };
}

function evaluateTelegramFilePart(
  part: MessageFilePart,
  size: number | undefined,
  policy: UploadPolicy,
): ReturnType<typeof evaluateFilePart> {
  if (policy === "disabled" || !isMediaTypeAllowed(part.mediaType, policy)) {
    return evaluateFilePart(part, policy);
  }
  if (size !== undefined && size > policy.maxBytes) {
    return {
      byteLength: size,
      filename: part.filename,
      kind: "too-large",
      limit: policy.maxBytes,
      mediaType: part.mediaType,
    };
  }
  return null;
}
