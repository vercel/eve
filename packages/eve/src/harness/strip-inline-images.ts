import type { ModelMessage, TextPart } from "ai";

import { decodeSandboxRef, isSandboxRefUrl } from "#internal/attachments/sandbox-refs.js";

interface ContentPart {
  readonly type: string;
  readonly data?: unknown;
  readonly filename?: unknown;
  readonly mediaType?: unknown;
  readonly output?: { readonly type: string; readonly value?: unknown };
}

export function stripInlineImages<Message extends ModelMessage>(
  messages: readonly Message[],
): Message[] {
  return messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const parts = message.content as readonly ContentPart[];
    const content = parts.map(stripPart);
    return content.some((part, index) => part !== parts[index])
      ? ({ ...message, content } as Message)
      : message;
  });
}

function stripPart(part: ContentPart): ContentPart {
  if (isImage(part)) return omittedImage(part);
  const output = part.output;
  if (part.type !== "tool-result" || output?.type !== "content") return part;
  const value = output.value as readonly ContentPart[];
  if (!value.some(isImage)) return part;
  return { ...part, output: { ...output, value: value.map(stripPart) } };
}

function isImage(part: ContentPart): boolean {
  return (
    part.type === "image" ||
    part.type.startsWith("image-") ||
    (typeof part.mediaType === "string" && part.mediaType.toLowerCase().startsWith("image"))
  );
}

function omittedImage(part: ContentPart): TextPart {
  const mediaType = typeof part.mediaType === "string" ? part.mediaType : "image";
  return {
    text: `Omitted image ${imageName(part)} (${mediaType}): rejected by the model provider.`,
    type: "text",
  };
}

function imageName(part: ContentPart): string {
  const url = isSandboxRefUrl(part.data) ? part.data : (part.data as { url?: unknown })?.url;
  if (isSandboxRefUrl(url)) return decodeSandboxRef(url).path;
  return typeof part.filename === "string" && part.filename.length > 0 ? part.filename : "file";
}
