/**
 * Where a delivery came from: a channel (with the schedule or hook that sent it), a control, or a
 * sign-in callback. A hook's `ctx.continue()` names the hook's slug and the session's channel.
 * The set is open. A parent session records which of its calls sent a child's delivery on its own
 * `child.sent`.
 */
export type DeliverySource =
  | { readonly channel: string; readonly scheduleId?: string; readonly hook?: string }
  | { readonly control: string }
  | { readonly callback: string };

export const SUBSCRIPTION_CHANNEL_KIND = "channel-subscriptions";
export const CONNECTION_EVENT_CHANNEL_KIND = "mcp-events";

const EVENT_CHANNEL_KINDS: ReadonlySet<string> = new Set([
  SUBSCRIPTION_CHANNEL_KIND,
  CONNECTION_EVENT_CHANNEL_KIND,
]);

export function isEventChannelKind(channelKind: string): boolean {
  return EVENT_CHANNEL_KINDS.has(channelKind);
}

/**
 * Returns `true` when a delivery (or its {@link DeliverySource}) originated from an unattended
 * event source (a channel subscription or an MCP/connection event).
 */
export function isEventDelivery(
  delivery: { readonly source?: DeliverySource } | DeliverySource | undefined,
): boolean {
  if (delivery === undefined) return false;
  const source = "source" in delivery ? delivery.source : delivery;
  return source !== undefined && "channel" in source && isEventChannelKind(source.channel);
}
