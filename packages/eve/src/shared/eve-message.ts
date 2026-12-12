import type { HistoryMessageKind } from "#shared/history-message.js";

/** Media payload source for an {@link EveFilePart}. */
export type EveFileSource =
  | { readonly kind: "base64"; readonly data: string }
  | { readonly kind: "url"; readonly url: string }
  | { readonly kind: "blob"; readonly ref: string }
  | { readonly kind: "provider"; readonly references: Readonly<Record<string, string>> };

/** Plain text content part in an {@link EveMessage}. */
export interface EveTextPart {
  readonly type: "text";
  readonly text: string;
}

/** Model reasoning content part in an {@link EveMessage}. */
export interface EveReasoningPart {
  readonly type: "reasoning";
  readonly text: string;
  readonly signature?: string;
}

/** File or image attachment part in an {@link EveMessage}. */
export interface EveFilePart {
  readonly type: "file";
  readonly mediaType: string;
  readonly filename?: string;
  readonly source: EveFileSource;
}

/** Tool invocation part emitted by an assistant message. */
export interface EveToolCallPart {
  readonly type: "tool-call";
  readonly callId: string;
  readonly toolName: string;
  readonly input: unknown;
  readonly providerExecuted?: boolean;
}

/** Tool execution result part in a tool or assistant message. */
export interface EveToolResultPart {
  readonly type: "tool-result";
  readonly callId: string;
  readonly toolName: string;
  readonly output: unknown;
  readonly isError?: boolean;
  readonly outputKind?: "text" | "json" | "content" | "execution-denied";
}

/** Provider-owned opaque content part preserved verbatim across history round-trips. */
export interface EveProviderOpaquePart {
  readonly type: "provider-opaque";
  readonly provider: string;
  readonly kind?: string;
  readonly payload: unknown;
}

/** Union of structured content parts supported inside an {@link EveMessage}. */
export type EvePart =
  | EveTextPart
  | EveReasoningPart
  | EveFilePart
  | EveToolCallPart
  | EveToolResultPart
  | EveProviderOpaquePart;

/** Text or structured part sequence carried by an {@link EveMessage}. */
export type EveMessageContent = string | readonly EvePart[];

/** Provenance marker distinguishing framework- or harness-injected messages from conversation turns. */
export type EveMessageOrigin = "injected";

/** Author- or framework-assigned classification for an {@link EveMessage}. */
export type EveMessageKind = HistoryMessageKind | (string & {});

interface EveMessageEnvelope {
  readonly kind?: EveMessageKind;
  readonly origin?: EveMessageOrigin;
  readonly summary?: true;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** System-role message in eve working history. */
export interface EveSystemMessage extends EveMessageEnvelope {
  readonly role: "system";
  readonly content: EveMessageContent;
}

/** User-role message in eve working history. */
export interface EveUserMessage extends EveMessageEnvelope {
  readonly role: "user";
  readonly content: EveMessageContent;
}

/** Assistant-role message in eve working history. */
export interface EveAssistantMessage extends EveMessageEnvelope {
  readonly role: "assistant";
  readonly content: EveMessageContent;
}

/** Tool-role message carrying tool results or provider-opaque parts. */
export interface EveToolMessage extends EveMessageEnvelope {
  readonly role: "tool";
  readonly content: readonly (EveToolResultPart | EveProviderOpaquePart)[];
}

/** Canonical eve-owned message stored in working history and passed to harness stages. */
export type EveMessage = EveSystemMessage | EveUserMessage | EveAssistantMessage | EveToolMessage;

const FRAMEWORK_MESSAGE_KINDS: ReadonlySet<string> = new Set([
  "context.instruction",
  "context.state",
  "context.compaction",
  "memory.load",
  "execution.continuation",
  "execution.retry",
  "task.result",
]);

export function isEveMessage(value: unknown): value is EveMessage {
  if (typeof value !== "object" || value === null || !("role" in value)) return false;
  const role = (value as { readonly role?: unknown }).role;
  return role === "system" || role === "user" || role === "assistant" || role === "tool";
}

/** Returns `true` when `message` was injected rather than authored as conversation input. */
export function isInjectedMessage(message: EveMessage): boolean {
  return message.origin === "injected";
}

/** Filters working history to conversation messages, omitting injected and framework-only messages. */
export function filterConversationHistory(messages: readonly EveMessage[]): EveMessage[] {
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

/** Concatenates all text parts of an {@link EveMessage}. */
export function eveMessageText(message: EveMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}
