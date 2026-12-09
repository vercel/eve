import type { SessionStreamEvent } from "#protocol/session-event.js";
import type { ReconnectOptions } from "#client/types.js";
import type { TurnMode } from "#channel/types.js";
import type { Delivery } from "#shared/delivery.js";
import type { Answer } from "#shared/input.js";
import type { JsonObject } from "#shared/json.js";
import type { MessageContent } from "#shared/message-content.js";

/** Options common to session readers on the client and server. */
export interface SessionStreamOptions {
  /**
   * Zero-based durable line position, matching `event.meta.position.line`,
   * not an event count. One line may contain several events. Negative values
   * count back from the tail (`-1` starts at the latest line). Defaults to `0`.
   */
  readonly startIndex?: number;
  /** Follow new lines (default), or stop at the durable tail observed on open. */
  readonly follow?: boolean;
  /** Stops the read and releases its stream reader. */
  readonly signal?: AbortSignal;
  /** Client-only reconnection policy; server-side readers do not reconnect. */
  readonly reconnect?: false | ReconnectOptions;
}

/** A read-only session handle. Attaching it performs no I/O and grants no command authority. */
export interface SessionReader {
  readonly id: string;
  stream(options?: SessionStreamOptions): AsyncIterable<SessionStreamEvent>;
}

export interface SessionSendTurnOptions {
  readonly turnPolicy?: TurnMode;
  readonly outputSchema?: JsonObject;
}

export interface SessionRespondTurnOptions {
  readonly outputSchema?: JsonObject;
}

export interface SessionCancelOptions {
  readonly turnId?: string | null;
}

export interface SubagentReadable {
  agent(target: { readonly data: { readonly sessionId: string } } | string): ChildSessionReader;
}

export interface ChildSessionReader extends SessionReader, SubagentReadable {}

export function isSubagentReadable(value: unknown): value is SubagentReadable {
  return (
    typeof value === "object" && value !== null && typeof Reflect.get(value, "agent") === "function"
  );
}

export interface SessionHandle extends SessionReader {
  send(message: MessageContent, options?: SessionSendTurnOptions): Promise<Delivery>;
  respond(answers: readonly Answer[], options?: SessionRespondTurnOptions): Promise<Delivery>;
  cancel(options?: SessionCancelOptions): Promise<Delivery>;
  clear(): Promise<Delivery>;
  compact(): Promise<Delivery>;
  end(): Promise<Delivery>;
}
