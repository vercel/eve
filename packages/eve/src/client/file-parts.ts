import type {
  MessageContent,
  MessageFilePart,
  MessagePart,
  MessageTextPart,
} from "#shared/message-content.js";

const BASE64_CHUNK_SIZE = 0x8000;

export function createDataUrlFilePart(input: {
  readonly bytes: Uint8Array;
  readonly filename?: string;
  readonly mediaType: string;
}): MessageFilePart {
  const part: MessageFilePart = {
    data: `data:${input.mediaType};base64,${bytesToBase64(input.bytes)}`,
    mediaType: input.mediaType,
    type: "file",
  };
  return input.filename === undefined || input.filename.length === 0
    ? part
    : { ...part, filename: input.filename };
}

export function createTextWithFileContent(input: {
  readonly bytes: Uint8Array;
  readonly filename?: string;
  readonly mediaType: string;
  readonly text: string;
}): MessagePart[] {
  const textPart: MessageTextPart = { text: input.text, type: "text" };
  const filePart = createDataUrlFilePart(input);
  return [textPart, filePart];
}

export function messageForRequest(message: MessageContent): MessageContent {
  if (typeof message === "string") return message;
  return message.map((part): MessagePart => {
    if (part === null || typeof part !== "object" || part.type !== "file") return part;
    const data =
      part.data instanceof URL
        ? part.data.href
        : part.data instanceof Uint8Array || part.data instanceof ArrayBuffer
          ? `data:${part.mediaType};base64,${bytesToBase64(new Uint8Array(part.data))}`
          : part.data;
    return part.filename === undefined || part.filename.length === 0
      ? { type: "file", data, mediaType: part.mediaType }
      : { type: "file", data, mediaType: part.mediaType, filename: part.filename };
  });
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";

  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    const chunk = bytes.subarray(offset, offset + BASE64_CHUNK_SIZE);
    binary += String.fromCodePoint(...chunk);
  }

  return btoa(binary);
}
