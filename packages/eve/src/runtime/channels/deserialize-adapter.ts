import type { ChannelAdapter } from "#channel/adapter.js";
import { seedChannelState } from "#channel/adapter.js";

export interface RuntimeAdapterRegistry {
  readonly adaptersByKind: ReadonlyMap<string, ChannelAdapter>;
}

export function deserializeRuntimeAdapter(
  registry: RuntimeAdapterRegistry,
  data: unknown,
): ChannelAdapter {
  const serialized = data as {
    kind: string;
    state: Record<string, unknown>;
  };

  const adapterConfig = registry.adaptersByKind.get(serialized.kind);

  if (adapterConfig === undefined) {
    throw new Error(
      `Unknown adapter kind: "${serialized.kind}". Declare the adapter on the route that starts this session so the runtime can rehydrate it.`,
    );
  }

  return { ...adapterConfig, state: seedChannelState(adapterConfig.state, serialized.state) };
}
