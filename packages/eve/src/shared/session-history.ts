import type { JsonObject, JsonValue } from "#shared/json.js";
import type { MessageFilePart } from "#shared/message-content.js";

/** A text block inside a structured {@link SessionHistoryMessage}. */
export interface SessionHistoryTextPart {
  readonly type: "text";
  /** Non-empty plain text. */
  readonly text: string;
}

/**
 * A file attachment inside a user {@link SessionHistoryMessage}.
 *
 * Uses the same shape as {@link MessageFilePart}: `data` is the file inline as bytes, base64, or a
 * `data:` URL, or a URL resolved through the channel's `fetchFile` hook or public HTTPS download.
 */
export type SessionHistoryFilePart<
  TData extends Uint8Array | ArrayBuffer | string | URL = Uint8Array | ArrayBuffer | string | URL,
> = MessageFilePart<TData>;

/**
 * One completed tool call inside an assistant {@link SessionHistoryMessage}.
 *
 * Carries its own result — either `output` or `error` — so an incomplete or pending call cannot
 * be written. eve does not execute the tool, run hooks or `toModelOutput`, or emit `call.*` facts.
 */
export type SessionHistoryToolPart = {
  readonly type: "tool";
  /** Tool name the model called (1 to 64 ASCII letters, digits, underscores, or dashes). */
  readonly name: string;
  /** JSON object arguments passed to the tool. Defaults to `{}`. */
  readonly input?: JsonObject;
} & (
  | {
      /** JSON value the model reads as the tool result. */
      readonly output: JsonValue;
      readonly error?: never;
    }
  | {
      readonly output?: never;
      /** Non-empty error message the model reads for a failed call. */
      readonly error: string;
    }
);

/** One content part accepted inside a user {@link SessionHistoryMessage}. */
export type SessionHistoryUserPart = SessionHistoryTextPart | SessionHistoryFilePart;

/** One content part accepted inside an assistant {@link SessionHistoryMessage}. */
export type SessionHistoryAssistantPart = SessionHistoryTextPart | SessionHistoryToolPart;

/**
 * One prior user message passed as `history` to `send()`, `create()`, or `t.session()`.
 * Supply either `text` or non-empty `parts` (ordered text and file attachments), never both.
 */
export type SessionHistoryUserMessage = {
  /** Optional app-owned id, echoed in `delivery.consumed` history so clients can join annotations. */
  readonly id?: string;
  readonly role: "user";
} & (
  | {
      /** Plain text. Channels render speaker attribution into this text when needed. */
      readonly text: string;
      readonly parts?: never;
    }
  | {
      readonly text?: never;
      /** Ordered text and file attachment parts for the user message. */
      readonly parts: readonly SessionHistoryUserPart[];
    }
);

/**
 * One prior assistant message passed as `history` to `send()`, `create()`, or `t.session()`.
 * Supply either `text` or non-empty `parts` (ordered text and completed tool exchanges), never both.
 */
export type SessionHistoryAssistantMessage = {
  /** Optional app-owned id, echoed in `delivery.consumed` history so clients can join annotations. */
  readonly id?: string;
  readonly role: "assistant";
} & (
  | {
      /** Plain text reply. */
      readonly text: string;
      readonly parts?: never;
    }
  | {
      readonly text?: never;
      /**
       * Ordered text and completed tool exchanges produced during the assistant turn.
       * Consecutive `tool` parts group into one parallel step; text before a `tool` part joins that
       * step as narration, and text after a `tool` part follows its result.
       */
      readonly parts: readonly SessionHistoryAssistantPart[];
    }
);

/**
 * One prior message passed as `history` to `send()`, `create()`, or `t.session()`.
 *
 * Entries become real user and assistant turns in the session's model history
 * and are recorded on the `delivery.consumed` of the message that brings them.
 */
export type SessionHistoryMessage = SessionHistoryUserMessage | SessionHistoryAssistantMessage;

/** Thrown when `history` passed to a send or create does not satisfy the seeding contract. */
export class InvalidSessionHistoryError extends Error {
  override readonly name = "InvalidSessionHistoryError";
}
