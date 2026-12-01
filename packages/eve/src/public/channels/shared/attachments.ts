import type { FetchFileResult } from "#channel/adapter.js";
import { EveAttachmentError } from "#internal/attachments/errors.js";
import { limitedFetch } from "#internal/attachments/limited-read.js";
import { DEFAULT_UPLOAD_POLICY } from "#public/channels/upload-policy.js";
import type { MessageContent, MessageFilePart } from "#shared/message-content.js";

export function wrapAttachmentError(
  adapterKind: string,
  cause: unknown,
  message: string,
): EveAttachmentError {
  if (cause instanceof EveAttachmentError) return cause;
  return new EveAttachmentError({
    adapterKind,
    cause,
    kind: "resolver-threw",
    message,
  });
}

export async function fetchLimitedAttachment(input: {
  readonly adapterKind: string;
  readonly fetchImpl?: typeof fetch;
  readonly headers?: Record<string, string>;
  readonly maxBytes?: number;
  readonly mediaType?: string;
  readonly url: string;
}): Promise<FetchFileResult> {
  const maxBytes = input.maxBytes ?? DEFAULT_UPLOAD_POLICY.maxBytes;
  const bounded = limitedFetch(input.fetchImpl ?? fetch, maxBytes, input.adapterKind);
  let response: Response;
  try {
    response = await bounded(input.url, input.headers ? { headers: input.headers } : undefined);
  } catch (cause) {
    throw wrapAttachmentError(
      input.adapterKind,
      cause,
      `${input.adapterKind} attachment fetch failed.`,
    );
  }
  if (!response.ok) {
    throw new EveAttachmentError({
      adapterKind: input.adapterKind,
      kind: "resolver-threw",
      message: `${input.adapterKind} attachment fetch returned HTTP ${response.status}.`,
    });
  }
  try {
    const bytes = Buffer.from(await response.arrayBuffer());
    const mediaType =
      input.mediaType ?? response.headers.get("content-type")?.split(";")[0]?.trim() ?? undefined;
    return mediaType ? { bytes, mediaType } : { bytes };
  } catch (cause) {
    throw wrapAttachmentError(
      input.adapterKind,
      cause,
      `${input.adapterKind} attachment read failed.`,
    );
  }
}

export function buildTurnMessageContent(
  text: string,
  files: readonly MessageFilePart[],
): MessageContent {
  if (files.length === 0) return text;
  const trimmed = text.trim();
  return trimmed.length > 0 ? [{ text, type: "text" as const }, ...files] : [...files];
}
