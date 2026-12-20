import type { ModelMessage } from "ai";

import { toAiSdkMessage } from "#execution/model-port/message-codec.js";
import type { EveModelMessage } from "#shared/eve-message.js";
import { isObject } from "#shared/guards.js";

const LEGACY_ONLY_PART_TYPES = new Set([
  "image",
  "custom",
  "reasoning-file",
  "tool-approval-request",
  "tool-approval-response",
]);

export function isLegacyAiSdkMessage(value: unknown): value is ModelMessage {
  if (!isObject(value)) return false;
  if (value.providerOptions !== undefined) return true;
  if (!Array.isArray(value.content)) return false;
  return value.content.some((part) => {
    if (!isObject(part) || typeof part.type !== "string") return false;
    if (part.providerOptions !== undefined) return true;
    if (LEGACY_ONLY_PART_TYPES.has(part.type)) return true;
    if (part.type === "file" && part.source === undefined) return true;
    if (
      (part.type === "tool-call" || part.type === "tool-result") &&
      typeof part.toolCallId === "string" &&
      part.callId === undefined
    ) {
      return true;
    }
    return false;
  });
}

export function decodeStoredMessage(value: unknown): ModelMessage {
  if (isLegacyAiSdkMessage(value)) return value;
  return toAiSdkMessage(value as EveModelMessage);
}
