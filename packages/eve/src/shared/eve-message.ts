import type { HistoryMessageKind } from "#shared/history-message.js";

export type EveFileSource =
  | { readonly kind: "base64"; readonly data: string }
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "blob"; readonly ref: string }
  | { readonly kind: "provider"; readonly references: Readonly<Record<string, string>> };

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

export type EveModelMessageContent = string | readonly EvePart[];

export type EveMessageOrigin = "injected";

export type EveMessageKind = HistoryMessageKind | (string & {});

interface EveMessageEnvelope {
  readonly kind?: EveMessageKind;
  readonly origin?: EveMessageOrigin;
  readonly summary?: true;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface EveSystemMessage extends EveMessageEnvelope {
  readonly role: "system";
  readonly content: EveModelMessageContent;
}

export interface EveUserMessage extends EveMessageEnvelope {
  readonly role: "user";
  readonly content: EveModelMessageContent;
}

export interface EveAssistantMessage extends EveMessageEnvelope {
  readonly role: "assistant";
  readonly content: EveModelMessageContent;
}

export interface EveToolMessage extends EveMessageEnvelope {
  readonly role: "tool";
  readonly content: readonly (EveToolResultPart | EveProviderOpaquePart)[];
}

/** Normalized conversation message carried through harness stages and model requests. */
export type EveModelMessage =
  | EveSystemMessage
  | EveUserMessage
  | EveAssistantMessage
  | EveToolMessage;

const FRAMEWORK_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  "context.instruction",
  "context.state",
  "context.compaction",
  "memory.load",
  "execution.continuation",
  "execution.retry",
  "task.result",
]);

export function isEveModelMessage(value: unknown): value is EveModelMessage {
  if (typeof value !== "object" || value === null || !("role" in value)) return false;
  const role = (value as { readonly role?: unknown }).role;
  return role === "system" || role === "user" || role === "assistant" || role === "tool";
}

export function isInjectedMessage(message: EveModelMessage): boolean {
  return message.origin === "injected";
}

export function filterConversationHistory(messages: readonly EveModelMessage[]): EveModelMessage[] {
  return messages.filter(
    (message) =>
      message.origin !== "injected" &&
      !(
        message.role === "user" &&
        message.kind !== undefined &&
        FRAMEWORK_MESSAGE_KINDS.has(message.kind)
      ),
  );
}

export function eveModelMessageText(message: EveModelMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}
