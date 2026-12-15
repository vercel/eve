import type { ModelMessage, TextPart } from "ai";

import {
  decodeSandboxRef,
  isSandboxRefUrl,
  SANDBOX_URL_SCHEME,
} from "#shared/attachments/sandbox-refs.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { isObject } from "#shared/guards.js";

interface ContentPart {
  readonly type: string;
  readonly data?: unknown;
  readonly filename?: unknown;
  readonly mediaType?: unknown;
  readonly payload?: unknown;
  readonly outputKind?: unknown;
  readonly source?: { readonly kind?: unknown; readonly ref?: unknown; readonly url?: unknown };
  readonly output?: unknown;
}

export function stripInlineImages<Message extends ModelMessage | EveModelMessage>(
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

function isContentPart(value: unknown): value is ContentPart {
  return isObject(value) && typeof value.type === "string";
}

function stripPart(part: ContentPart): ContentPart {
  if (isImage(part)) return omittedImage(part);
  if (part.type === "provider-opaque" && isContentPart(part.payload)) {
    const inner = stripPart(part.payload);
    if (inner === part.payload) return part;
    return isImage(part.payload) ? inner : { ...part, payload: inner };
  }
  if (part.type !== "tool-result") return part;
  if (part.outputKind === "content" && Array.isArray(part.output)) {
    const items = part.output as readonly ContentPart[];
    if (!items.some(isImagePart)) return part;
    return { ...part, output: items.map(stripPart) };
  }
  if (isObject(part.output) && part.output.type === "content" && Array.isArray(part.output.value)) {
    const value = part.output.value as readonly ContentPart[];
    if (!value.some(isImagePart)) return part;
    return { ...part, output: { ...part.output, value: value.map(stripPart) } };
  }
  return part;
}

function isImagePart(part: ContentPart): boolean {
  return (
    isImage(part) ||
    (part.type === "provider-opaque" && isContentPart(part.payload) && isImage(part.payload))
  );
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
  const sourceRef = part.source?.kind === "blob" ? part.source.ref : part.source?.url;
  if (typeof sourceRef === "string" && sourceRef.startsWith(SANDBOX_URL_SCHEME)) {
    return decodeSandboxRef(sourceRef).path;
  }
  const url = isSandboxRefUrl(part.data) ? part.data : (part.data as { url?: unknown })?.url;
  if (isSandboxRefUrl(url)) return decodeSandboxRef(url).path;
  if (typeof url === "string" && url.startsWith(SANDBOX_URL_SCHEME)) {
    return decodeSandboxRef(url).path;
  }
  if (
    isObject(part.data) &&
    typeof part.data.__eveUrl === "string" &&
    part.data.__eveUrl.startsWith(SANDBOX_URL_SCHEME)
  ) {
    return decodeSandboxRef(part.data.__eveUrl).path;
  }
  return typeof part.filename === "string" && part.filename.length > 0 ? part.filename : "file";
}
