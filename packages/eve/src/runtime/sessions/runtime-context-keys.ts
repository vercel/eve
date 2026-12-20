import type { ChannelAdapter } from "#channel/adapter.js";
import { getAdapterKind } from "#channel/adapter.js";
import { ContextKey } from "#context/key.js";
import { CHANNEL_CONTEXT_KEY_NAME } from "#context/key-names.js";
import { deserializeRuntimeAdapter } from "#runtime/channels/deserialize-adapter.js";
import {
  type CompiledBundle,
  compiledBundleOf,
  readAgentReference,
  requireCompiledBundle,
  SessionAgentKey,
  writeAgentReference,
} from "#runtime/sessions/session-agent-key.js";
import {
  resolveHeldSessionAgent,
  type SessionAgent,
  type SessionAgentReference,
} from "#runtime/sessions/session-agent.js";

interface SerializedAdapter {
  readonly kind: string;
  readonly state: Record<string, unknown>;
}

export {
  type CompiledBundle,
  compiledBundleOf,
  readAgentReference,
  requireCompiledBundle,
  SessionAgentKey,
  writeAgentReference,
};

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
});

export async function resolveSessionAgent(reference: SessionAgentReference): Promise<SessionAgent> {
  switch (reference.kind) {
    case "bundle": {
      const { loadCompiledSessionAgent } =
        await import("#runtime/sessions/compiled-session-agent.js");
      return await loadCompiledSessionAgent({
        compiledArtifactsSource: reference.source,
        nodeId: reference.nodeId,
      });
    }
    case "runtime":
      return resolveHeldSessionAgent(reference.id);
  }
}
