/**
 * A conversation drawn by every mockup. The same data renders as iMessage,
 * Telegram, email, or web chat, so a page writes its copy once.
 */
export type ChatLine =
  | {
      /** `customer` is the person writing in; `agent` is the business (bot or teammate). */
      from: "customer" | "agent";
      text: string;
      /** A teammate's name on an agent line, for channels that show who replied. */
      author?: string;
    }
  | { from: "customer" | "agent"; attachment: "photo" | "label" }
  | { divider: string };

export interface ChatConversation {
  /** The business as the customer sees it: contact name, bot name, or sender. */
  business: string;
  customer: { name: string; email?: string };
  /** Email subject; other channels ignore it. */
  subject?: string;
  lines: ChatLine[];
}

export type ChatPlatform = "imessage" | "telegram" | "email" | "web-chat";

export interface ChatMockupProps {
  conversation: ChatConversation;
  /** `device` draws a phone with the app's header and composer; `thread` draws only the messages. */
  variant?: "device" | "thread";
}
