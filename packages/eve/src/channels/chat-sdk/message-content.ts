import type { MessageContent, MessagePart } from "#shared/message-content.js";

import type { Attachment, Message } from "chat";
import { encodeChatSdkFileRef } from "#attachments/chat-sdk-file-ref.js";
import { mergeUploadPolicy, type UploadPolicyInput } from "#channel/upload-policy.js";

/**
 * Converts a Chat SDK `Message` into the input shape `chatSdkChannel().send`
 * accepts.
 *
 * Returns `message.text` when the message has no attachments. Otherwise
 * returns message parts: the text (when non-empty) followed by
 * one part per attachment.
 *
 * An attachment the adapter can download (`fetchData`) becomes a file part the
 * channel downloads later, in the step, with the adapter's credentials: a
 * platform's file URL usually needs them, so the model provider couldn't open
 * it. The channel rebuilds the download with the adapter's
 * `rehydrateAttachment`. A file over 25 MB, or one that fails to download,
 * reaches the agent as a short note. An attachment with only a URL is passed as
 * that URL. An attachment with neither also becomes a note, so a file the
 * platform gave no way to download is never dropped silently.
 */
export function messageContentOf(
  message: Message,
  options?: { readonly uploadPolicy?: UploadPolicyInput },
): MessageContent {
  const attachments = message.attachments ?? [];
  if (attachments.length === 0) {
    return message.text;
  }

  const parts: MessagePart[] = [];
  if (message.text) {
    parts.push({ text: message.text, type: "text" });
  }
  const policy = mergeUploadPolicy(options?.uploadPolicy);
  const maxBytes = policy === "disabled" ? 0 : policy.maxBytes;
  const adapter = message.threadId.split(":")[0]!;
  for (const attachment of attachments) {
    parts.push(attachmentToPart(adapter, attachment, maxBytes));
  }
  return parts;
}

function attachmentToPart(adapter: string, attachment: Attachment, maxBytes: number): MessagePart {
  const mediaType = attachment.mimeType ?? "application/octet-stream";
  if (attachment.size !== undefined && attachment.size > maxBytes) {
    return {
      text: `Attachment ${attachment.name ?? "file"} was not retrieved: it is over the upload limit.`,
      type: "text",
    };
  }
  if (attachment.fetchData === undefined) {
    if (!attachment.url) {
      return {
        text: `Attachment ${attachment.name ?? "file"} was not retrieved: the platform did not provide a download for it.`,
        type: "text",
      };
    }
    return { data: new URL(attachment.url), filename: attachment.name, mediaType, type: "file" };
  }
  return {
    data: encodeChatSdkFileRef({ adapter, attachment }),
    filename: attachment.name,
    mediaType,
    type: "file",
  };
}
