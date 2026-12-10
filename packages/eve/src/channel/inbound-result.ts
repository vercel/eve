import type { SessionHistoryMessage } from "#internal/session-history.js";
import type { SessionAuthContext, TurnPolicy } from "#channel/types.js";

/**
 * Result of an inbound channel hook. Return `null` to acknowledge without
 * dispatching; return `{ auth }` to dispatch. Optional `context` strings are
 * added as `role: "user"` messages before the dispatched turn.
 */
export type ChannelInboundResult = {
  readonly auth: SessionAuthContext | null;
  readonly context?: readonly string[];
  /** Prior conversation added as user and assistant turns before this message. */
  readonly history?: readonly SessionHistoryMessage[];
  /** Overrides the workflow run title without changing the message sent to the model. */
  readonly title?: string;
  /** How this one message treats a running turn, replacing the channel's `turnPolicy` as a whole. */
  readonly turnPolicy?: TurnPolicy;
} | null;
