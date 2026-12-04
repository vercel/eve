import { createHash } from "node:crypto";
import type { MessageContent } from "#shared/message-content.js";

export function messageDigest(message: MessageContent): string {
  const hash = createHash("sha256");
  const field = (value: string | Uint8Array) => {
    hash.update(`${typeof value === "string" ? Buffer.byteLength(value) : value.byteLength}:`);
    hash.update(value);
  };
  for (const part of typeof message === "string"
    ? [{ type: "text", text: message } as const]
    : message) {
    field(part.type);
    if (part.type === "text") {
      field(part.text);
      continue;
    }
    field(part.mediaType);
    field(part.filename ?? "");
    const { data } = part;
    if (typeof data === "string") {
      field("encoded");
      field(data);
    } else if (data instanceof URL) {
      field("url");
      field(data.href);
    } else {
      field("bytes");
      field(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
    }
  }
  return hash.digest("hex");
}
