import type { ModelMessage } from "ai";

export const TURN_ANCHOR_KEY = "eve.turn";

export function turnAnchorOf(message: ModelMessage): string | undefined {
  const turnId = (message as { readonly metadata?: Record<string, unknown> }).metadata?.[
    TURN_ANCHOR_KEY
  ];
  return typeof turnId === "string" ? turnId : undefined;
}
