import type { Envelope } from "../envelope.js";

/** The payload of `child.opened`: a call or task opened a child session, such as a subagent's. */
export interface ChildOpenedData {
  /** The child session; its own lifecycle lives in its own stream. */
  readonly sessionId: string;
  readonly owner: { readonly callId: string } | { readonly taskId: string };
  /** Semantic display name for the child session, or the backing target name when unset. */
  readonly name: string;
  /** The route that serves the child's stream: its own, or the parent-origin proxy for a remote child. */
  readonly stream: string;
  /** Backing subagent target name when `name` carries an explicit semantic display name. */
  readonly target?: string;
}

/**
 * A delivery a child session accepted for one of this session's calls. The child's own stream
 * records the delivery's lifecycle as its `deliveryId`.
 */
export interface ChildSentData {
  /** The child session that accepted the delivery. */
  readonly sessionId: string;
  /** The delivery's id in the child's stream, not one of this session's deliveries. */
  readonly childDeliveryId: string;
  /** The call the delivery was sent for. */
  readonly callId: string;
}

/** The fact that introduces a child session. */
export type ChildOpened = Envelope<"child.opened", ChildOpenedData>;
/** The fact recording a delivery a child session accepted for one of this session's calls. */
export type ChildSent = Envelope<"child.sent", ChildSentData>;
/** Any fact in the `child` family. */
export type ChildFact = ChildOpened | ChildSent;
