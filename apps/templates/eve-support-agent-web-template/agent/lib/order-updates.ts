import { isChannel } from "eve/channels";

import ordersChannel from "../channels/orders.js";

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

export function formatOrderUpdateMessage(input: {
  orderId: string;
  status: string;
  note: string;
  eta?: string;
}): string {
  const statusLabel = STATUS_DISPLAY[input.status] ?? input.status;
  const etaSuffix = input.eta ? ` (ETA: ${input.eta})` : "";
  return `Order ${input.orderId} update: ${statusLabel} — ${input.note}${etaSuffix}.`;
}

export function formatOrderUpdatePrompt(input: {
  orderId: string;
  status: string;
  note: string;
  eta?: string;
}): string {
  const statusLabel = STATUS_DISPLAY[input.status] ?? input.status;
  const mechanical = formatOrderUpdateMessage(input);
  return `${ORDER_UPDATE_PREFIX}${input.orderId} | ${statusLabel}] ${mechanical}\nShare this update concisely with the customer.`;
}

export interface ParsedOrderUpdate {
  orderId: string;
  statusLabel: string;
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
