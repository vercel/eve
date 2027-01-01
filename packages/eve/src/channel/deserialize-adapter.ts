import type { ChannelAdapter } from "#channel/adapter.js";
import { snapshotValue } from "#shared/value-delta.js";

export interface RuntimeAdapterRegistry {
  readonly adaptersByKind: ReadonlyMap<string, ChannelAdapter>;
}

export function getAdapterKind(adapter: ChannelAdapter): string {
  return adapter.kind;
}

export function seedChannelState(
  seed: Record<string, unknown> | undefined,
  state: Record<string, unknown> | undefined,
): Record<string, unknown> {
  return { ...structuredClone(seed), ...snapshotValue(state) };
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
