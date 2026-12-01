import type { ChannelDeliveryMetadata, SessionTraceSeed } from "#channel/types.js";

export const SUBSCRIPTION_CHANNEL_KIND = "channel-subscriptions";
export const CONNECTION_EVENT_CHANNEL_KIND = "mcp-events";

export interface ChannelDeliverySource {
  readonly acceptedDeploymentId?: string;
  readonly channelKind: string;
  readonly channelName: string;
  readonly requestId?: string;
  readonly requestTraceContext?: SessionTraceSeed;
}

export function createChannelDeliveryMetadata(
  source: ChannelDeliverySource,
): ChannelDeliveryMetadata {
  return {
    channelKind: source.channelKind,
    channelName: source.channelName,
    deliveryId: crypto.randomUUID(),
    ...(source.acceptedDeploymentId !== undefined && {
      acceptedDeploymentId: source.acceptedDeploymentId,
    }),
    ...(source.requestId !== undefined && { requestId: source.requestId }),
    ...(source.requestTraceContext !== undefined && {
      requestTraceContext: source.requestTraceContext,
    }),
  };
}
