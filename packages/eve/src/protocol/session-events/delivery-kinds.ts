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

/** Channel kind identifying unattended channel-subscription event deliveries. */
export const SUBSCRIPTION_CHANNEL_KIND = "channel-subscriptions";

/** Channel kind identifying unattended MCP / connection event deliveries. */
export const CONNECTION_EVENT_CHANNEL_KIND = "mcp-events";

/**
 * Returns `true` when a delivery (or its {@link DeliverySource}) originated from an unattended
 * event source ({@link SUBSCRIPTION_CHANNEL_KIND} or {@link CONNECTION_EVENT_CHANNEL_KIND}).
 */
export function isEventDelivery(
  delivery: { readonly source?: DeliverySource } | DeliverySource | undefined,
): boolean {
  if (delivery === undefined) return false;
  const source = "source" in delivery ? delivery.source : delivery;
  if (source === undefined || !("channel" in source)) return false;
  return (
    source.channel === SUBSCRIPTION_CHANNEL_KIND || source.channel === CONNECTION_EVENT_CHANNEL_KIND
  );
}
