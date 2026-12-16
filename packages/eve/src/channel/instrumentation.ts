import type { ChannelAdapter, ChannelInstrumentationMetadata } from "#channel/adapter.js";
import { getAdapterKind } from "#channel/adapter.js";
import { getChannelInstrumentationKind } from "#channel/compiled-channel.js";
import type { Channel, InferChannelMetadata } from "#definitions/authoring/channel.js";
import type { InstrumentationChannel } from "#shared/instrumentation-channel.js";
import {
  isInstrumentationChannelKind,
  resolveInstrumentationProjection,
} from "#internal/instrumentation.js";
import { createLogger } from "#context/logging.js";
import type { ChannelInstrumentationProjection } from "#shared/channel-context.js";

export type { ChannelInstrumentationProjection } from "#shared/channel-context.js";

const log = createLogger("channel.instrumentation");

export function buildChannelInstrumentationProjection(input: {
  readonly adapter: ChannelAdapter;
  readonly channelName?: string;
  readonly existingKind?: string;
}): ChannelInstrumentationProjection {
  const { adapter, channelName, existingKind } = input;

  return {
    channelType: getAdapterKind(adapter),
    kind: resolveKind({ adapter, channelName, existingKind }),
    metadata: resolveMetadata(adapter),
  };
}

function resolveKind(input: {
  readonly adapter: ChannelAdapter;
  readonly channelName?: string;
  readonly existingKind?: string;
}): string {
  const { adapter, channelName, existingKind } = input;

  if (existingKind !== undefined) {
    return existingKind;
  }

  if (channelName !== undefined && channelName.length > 0) {
    return `channel:${channelName}`;
  }

  const adapterKind = getAdapterKind(adapter);
  return isInstrumentationChannelKind(adapterKind) ? adapterKind : `channel:${adapterKind}`;
}

/** Instrumentation channel narrowed to the metadata projected by `TChannel`. */
export type InstrumentationChannelForChannel<TChannel extends Channel<any, any, any>> = Omit<
  InstrumentationChannel,
  "kind" | "metadata"
> & {
  readonly kind: `channel:${string}`;
  readonly metadata: InferChannelMetadata<TChannel>;
};

/** Narrows authored metadata only when the input actually carries metadata. */
export function isChannel<TChannel extends Channel<any, any, any>>(
  channel: InstrumentationChannel,
  target: TChannel,
): channel is InstrumentationChannelForChannel<TChannel>;
export function isChannel<TChannel extends Channel<any, any, any>>(
  channel: { readonly kind?: string },
  target: TChannel,
): channel is { readonly kind: `channel:${string}` };
export function isChannel(
  channel: { readonly kind?: string },
  target: Channel<any, any, any>,
): boolean {
  return channel.kind === getChannelInstrumentationKind(target);
}

function resolveMetadata(adapter: ChannelAdapter): ChannelInstrumentationMetadata {
  const project = adapter.instrumentation?.metadata;
  if (project === undefined) {
    return {};
  }

  const projection = resolveInstrumentationProjection({
    invoke: () => project(adapter.state),
    log,
    source: getAdapterKind(adapter),
  });

  const { audience: _ignoredAudience, ...metadata } = projection ?? {};
  return metadata;
}
