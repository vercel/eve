import type { ChannelDeliveryMetadata, SessionTraceSeed } from "#channel/types.js";
export {
  CONNECTION_EVENT_CHANNEL_KIND,
  SUBSCRIPTION_CHANNEL_KIND,
} from "#protocol/session-events/delivery-kinds.js";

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
  const metadata: {
    acceptedDeploymentId?: string;
    channelKind: string;
    channelName: string;
    deliveryId: string;
    requestId?: string;
    requestTraceContext?: SessionTraceSeed;
  } = {
    channelKind: source.channelKind,
    channelName: source.channelName,
    deliveryId: crypto.randomUUID(),
  };
  if (source.acceptedDeploymentId !== undefined) {
    metadata.acceptedDeploymentId = source.acceptedDeploymentId;
  }
  if (source.requestId !== undefined) metadata.requestId = source.requestId;
  if (source.requestTraceContext !== undefined) {
    metadata.requestTraceContext = source.requestTraceContext;
  }
  return metadata;
}
