import type { HistoryMessageKind } from "#shared/history-message.js";

export type EveFileSource =
  | { readonly kind: "base64"; readonly data: string }
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "blob"; readonly ref: string }
  | { readonly kind: "provider"; readonly id: string };

export interface EveTextPart {
  readonly type: "text";
  readonly text: string;
}

export interface EveReasoningPart {
  readonly type: "reasoning";
  readonly text: string;
  readonly signature?: string;
}

export interface EveFilePart {
  readonly type: "file";
  readonly mediaType: string;
  readonly filename?: string;
  readonly source: EveFileSource;
}

export interface EveToolCallPart {
  readonly type: "tool-call";
  readonly callId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly providerExecuted?: boolean;
}

/** A tool result part inside a tool or provider-executed assistant message. */
export interface EveToolResultPart {
  readonly type: "tool-result";
  readonly callId: string;
  readonly toolName: string;
  readonly output: unknown;
  readonly isError?: boolean;
  readonly outputKind?: "text" | "json" | "content" | "execution-denied";
}

export interface EveProviderOpaquePart {
  readonly type: "provider-opaque";
  readonly provider: string;
  readonly kind?: string;
  readonly payload: unknown;
}

export type EvePart =
  | EveTextPart
  | EveReasoningPart
  | EveFilePart
  | EveToolCallPart
  | EveToolResultPart
  | EveProviderOpaquePart;

/** Text or structured content parts carried by an `EveMessage`. */
export type EveMessageContent = string | readonly EvePart[];

export interface EveSystemMessage {
  readonly role: "system";
  readonly content: EveMessageContent;
  readonly summary?: true;
}

export interface EveUserMessage {
  readonly role: "user";
  readonly content: EveMessageContent;
  readonly kind?: HistoryMessageKind;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly summary?: true;
}

export interface EveAssistantMessage {
  readonly role: "assistant";
  readonly content: EveMessageContent;
  readonly summary?: true;
}

export interface EveToolMessage {
  readonly role: "tool";
  readonly content: readonly (EveToolResultPart | EveProviderOpaquePart)[];
  readonly summary?: true;
}

/** Canonical eve conversation message used by harness hooks and compaction helpers. */
export type EveMessage = EveSystemMessage | EveUserMessage | EveAssistantMessage | EveToolMessage;

export function isEveMessage(value: unknown): value is EveMessage {
  if (typeof value !== "object" || value === null || !("role" in value)) return false;
  const role = (value as { readonly role?: unknown }).role;
  return role === "system" || role === "user" || role === "assistant" || role === "tool";
}

export function eveMessageText(message: EveMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}
