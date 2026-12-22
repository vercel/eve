import { isTerminalType } from "./catalog.js";
import type { FactOf } from "./facts.js";
import type { DeliverySource } from "./families/delivery.js";

type TerminalFact = FactOf<
  | "session.ended"
  | "delivery.settled"
  | "turn.settled"
  | "model.settled"
  | "call.settled"
  | "task.ended"
  | "interaction.settled"
  | "response.settled"
  | "context.settled"
>;

/** True for a fact that ends its entity. */
export function isTerminal(fact: { readonly type: string }): fact is TerminalFact {
  return isTerminalType(fact.type);
}

/** True for a terminal fact that ended its entity normally. */
export function isCompleted(fact: { readonly type: string }): boolean {
  return isTerminal(fact) && "outcome" in fact.data && fact.data.outcome === "completed";
}

/**
 * Returns `true` when a delivery originated from `experimental.subscriptions`
 * (`source.channel === "channel-subscriptions"`).
 */
export function isSubscriptionDelivery(
  delivery: { readonly source?: DeliverySource } | DeliverySource | undefined,
): boolean {
  const source = delivery !== undefined && "source" in delivery ? delivery.source : delivery;
  return source !== undefined && "channel" in source && source.channel === "channel-subscriptions";
}

/**
 * Returns `true` when a delivery originated from an MCP connection event
 * (`source.channel === "mcp-events"`).
 */
export function isConnectionEventDelivery(
  delivery: { readonly source?: DeliverySource } | DeliverySource | undefined,
): boolean {
  const source = delivery !== undefined && "source" in delivery ? delivery.source : delivery;
  return source !== undefined && "channel" in source && source.channel === "mcp-events";
}
