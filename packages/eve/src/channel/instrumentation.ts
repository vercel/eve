import type { ChannelAdapter, ChannelInstrumentationMetadata } from "#channel/adapter.js";
import {
  isInstrumentationChannelKind,
  resolveInstrumentationProjection,
} from "#internal/instrumentation.js";
import { createLogger } from "#internal/logging.js";

const log = createLogger("channel.instrumentation");

export interface ChannelInstrumentationProjection {
  readonly channelType?: string;
  readonly kind: string;
  readonly metadata: ChannelInstrumentationMetadata;
}

export function buildChannelInstrumentationProjection(input: {
  readonly adapter: ChannelAdapter;
  readonly channelName?: string;
  readonly existingKind?: string;
}): ChannelInstrumentationProjection {
  const { adapter, channelName, existingKind } = input;
  const kind =
    existingKind ??
    (channelName
      ? `channel:${channelName}`
      : isInstrumentationChannelKind(adapter.kind)
        ? adapter.kind
        : `channel:${adapter.kind}`);
  const project = adapter.instrumentation?.metadata;
  const projection =
    project === undefined
      ? undefined
      : resolveInstrumentationProjection({
          invoke: () => project(adapter.state),
          log,
          source: adapter.kind,
        });
  const { audience: _ignoredAudience, ...metadata } = projection ?? {};
  return { channelType: adapter.kind, kind, metadata };
}
