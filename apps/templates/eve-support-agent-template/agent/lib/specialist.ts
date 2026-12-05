import { isChannel } from "eve/channels";

import ordersChannel from "../channels/orders.js";

export const SPECIALIST_PREFIX = "[Support specialist reply for ticket ";
export const ORDER_UPDATE_PREFIX = "[Order update ";

// Channel subscription deliveries currently carry an internal channel kind (vercel/eve#7372).
const SUBSCRIPTION_DELIVERY_CHANNEL = "channel-subscriptions";

const STATUS_DISPLAY: Record<string, string> = {
  processing: "Processing",
  in_transit: "In Transit",
  delivered: "Delivered",
  cancelled: "Cancelled",
};

export function isOrderUpdateSource(sourceChannel: string | undefined): boolean {
  if (!sourceChannel) return false;
  return (
    sourceChannel === SUBSCRIPTION_DELIVERY_CHANNEL ||
    isChannel({ kind: sourceChannel }, ordersChannel)
  );
}

export function formatSpecialistRelayPrompt(
  ticketId: string,
  orderId: string | null,
  message: string,
): string {
  const orderSuffix = orderId ? ` for order ${orderId}` : "";
  return `${SPECIALIST_PREFIX}${ticketId}${orderSuffix}] Send the following message verbatim to the customer with no extra preamble, commentary, or paraphrasing:\n\n${message}`;
}

export function formatOrderUpdatePrompt(input: {
  orderId: string;
  status: string;
  note: string;
  eta?: string;
}): string {
  const statusLabel = STATUS_DISPLAY[input.status] ?? input.status;
  const etaSuffix = input.eta ? ` (ETA: ${input.eta})` : "";
  const mechanical = `Order ${input.orderId} update: ${statusLabel} — ${input.note}${etaSuffix}.`;
  return `${ORDER_UPDATE_PREFIX}${input.orderId} | ${statusLabel}] ${mechanical}\nShare this update concisely with the customer.`;
}

export interface ParsedOrderUpdate {
  orderId: string;
  statusLabel: string;
  mechanicalMessage: string;
  systemLine: string;
}

export function parseOrderUpdatePrompt(text: string): ParsedOrderUpdate | null {
  if (text.startsWith(ORDER_UPDATE_PREFIX)) {
    const closeIdx = text.indexOf("] ");
    if (closeIdx === -1) return null;
    const header = text.slice(ORDER_UPDATE_PREFIX.length, closeIdx);
    const [orderId = "", statusLabel = ""] = header.split(" | ");
    const rest = text.slice(closeIdx + 2);
    const firstLine = (rest.split("\n")[0] ?? rest).trim();
    return {
      orderId,
      statusLabel,
      mechanicalMessage: firstLine,
      systemLine: firstLine,
    };
  }

  if (text.startsWith("Order update for ")) {
    const cleaned = text
      .replace(/\s*Share this update concisely with the customer\.?\s*$/i, "")
      .trim();
    return {
      orderId: "",
      statusLabel: "",
      mechanicalMessage: cleaned,
      systemLine: cleaned,
    };
  }

  return null;
}

export function extractTextFromParts(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const chunks: string[] = [];
  for (const part of parts) {
    if (
      typeof part === "object" &&
      part !== null &&
      (part as { kind?: unknown }).kind === "text" &&
      typeof (part as { text?: unknown }).text === "string"
    ) {
      chunks.push((part as { text: string }).text);
    }
  }
  return chunks.join("\n").trim();
}

export function parseSpecialistPrompt(text: string): string | null {
  if (!text.startsWith(SPECIALIST_PREFIX)) return null;
  const splitIdx = text.indexOf("\n\n");
  if (splitIdx === -1) return null;
  return text.slice(splitIdx + 2).trim();
}

export function isSpecialistRelayMessage(text: string): boolean {
  return text.startsWith(SPECIALIST_PREFIX);
}

// Deterministic literal-text model adapter used until eve exposes a direct-reply primitive (vercel/eve#7371).
export function createLiteralReplyModel(modelId: string, text: string) {
  const usage = {
    inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 0, text: 0, reasoning: 0 },
  };
  const finishReason = { unified: "stop" as const, raw: undefined };

  return {
    model: {
      specificationVersion: "v4" as const,
      provider: "fieldmade",
      modelId,
      supportedUrls: {},
      async doGenerate() {
        return {
          content: [{ type: "text" as const, text }],
          finishReason,
          usage,
          warnings: [],
        };
      },
      async doStream() {
        const chunks = [
          { type: "stream-start" as const, warnings: [] },
          { type: "text-start" as const, id: "literal-0" },
          ...(text.length > 0
            ? [{ type: "text-delta" as const, id: "literal-0", delta: text }]
            : []),
          { type: "text-end" as const, id: "literal-0" },
          { type: "finish" as const, finishReason, usage },
        ];
        return {
          stream: new ReadableStream({
            start(controller) {
              for (const chunk of chunks) controller.enqueue(chunk);
              controller.close();
            },
          }),
        };
      },
    },
    modelContextWindowTokens: 1_000_000,
  };
}
