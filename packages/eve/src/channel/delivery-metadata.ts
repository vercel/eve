import type { ChannelDeliveryMetadata, SessionTraceSeed } from "#channel/types.js";

export const SUBSCRIPTION_CHANNEL_KIND = "channel-subscriptions";
export const CONNECTION_EVENT_CHANNEL_KIND = "mcp-events";

export interface ChannelDeliverySource {
  readonly channelKind: string;
  readonly channelName: string;
  readonly observedRevision?: string;
  readonly requestId?: string;
  readonly requestTraceContext?: SessionTraceSeed;
}

export function createChannelDeliveryMetadata(
  source: ChannelDeliverySource,
): ChannelDeliveryMetadata {
  const metadata: {
    channelKind: string;
    channelName: string;
    deliveryId: string;
    observedRevision?: string;
    requestId?: string;
    requestTraceContext?: SessionTraceSeed;
  } = {
    channelKind: source.channelKind,
    channelName: source.channelName,
    deliveryId: crypto.randomUUID(),
  };
  if (source.observedRevision !== undefined) metadata.observedRevision = source.observedRevision;
  if (source.requestId !== undefined) metadata.requestId = source.requestId;
  if (source.requestTraceContext !== undefined) {
    metadata.requestTraceContext = source.requestTraceContext;
  }
  return metadata;
}
