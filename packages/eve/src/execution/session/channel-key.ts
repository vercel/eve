import type { ChannelAdapter } from "#channel/adapter.js";
import { deserializeRuntimeAdapter, getAdapterKind } from "#channel/deserialize-adapter.js";
import { ContextKey } from "#context/key.js";
import { CHANNEL_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { SessionAgentKey } from "#execution/session/session-agent-key.js";

interface SerializedAdapter {
  readonly kind: string;
  readonly state: Record<string, unknown>;
}

export const ChannelKey = new ContextKey<ChannelAdapter>(CHANNEL_CONTEXT_KEY_NAME, {
  codec: {
    serialize(adapter): SerializedAdapter {
      return {
        kind: getAdapterKind(adapter),
        state: adapter.state ? { ...adapter.state } : {},
      };
    },
    deserialize(data, ctx): ChannelAdapter {
      const agent = ctx.get(SessionAgentKey);
      if (agent === undefined) {
        throw new Error(
          'Cannot deserialize "eve.channel" before the session\'s agent: it must be present in context.',
        );
      }
      return deserializeRuntimeAdapter(agent.adapters, data);
    },
  },
  persistence: "durable",
});
