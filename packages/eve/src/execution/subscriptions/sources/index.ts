import { channelSource } from "#execution/subscriptions/sources/channel.js";
import { connectionSource } from "#execution/subscriptions/sources/connection.js";
import type { SubscriptionSourceRuntime } from "#execution/subscriptions/sources/types.js";
import type { SubscriptionSource } from "#execution/subscriptions/state.js";

const SOURCES: Record<SubscriptionSource["kind"], SubscriptionSourceRuntime> = {
  channel: channelSource,
  connection: connectionSource,
};

export function subscriptionSource(kind: SubscriptionSource["kind"]): SubscriptionSourceRuntime {
  return SOURCES[kind];
}
