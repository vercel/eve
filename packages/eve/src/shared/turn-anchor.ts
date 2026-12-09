import type { ModelMessage } from "ai";

export const TURN_ANCHOR_KEY = "eve.turn";

export function turnAnchorOf(message: ModelMessage): string | undefined {
  if (message.role !== "user") return undefined;
  const { metadata } = message as { readonly metadata?: Record<string, unknown> };
  const turnId = metadata?.[TURN_ANCHOR_KEY];
  return typeof turnId === "string" ? turnId : undefined;
}
