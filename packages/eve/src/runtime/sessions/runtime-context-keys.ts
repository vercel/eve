import type { ChannelAdapter } from "#channel/adapter.js";
import { getAdapterKind } from "#channel/adapter.js";
import type { ContextReader } from "#context/key.js";
import { ContextKey } from "#context/key.js";
import {
  BUNDLE_CONTEXT_KEY_NAME,
  CHANNEL_CONTEXT_KEY_NAME,
  SESSION_AGENT_CONTEXT_KEY_NAME,
} from "#context/key-names.js";
import { deserializeRuntimeAdapter } from "#runtime/channels/registry.js";
import {
  type DurableCompiledArtifactsSource,
  resolveDurableCompiledArtifactsSource,
} from "#runtime/durable-compiled-artifacts-source.js";
import { resolveAgentGraph, type AgentNodeBundle } from "#runtime/graph.js";
import { loadCompiledSessionAgent } from "#runtime/sessions/compiled-session-agent.js";
import {
  type BundleReference,
  resolveHeldSessionAgent,
  type SessionAgent,
  type SessionAgentReference,
} from "#runtime/sessions/session-agent.js";

interface SerializedAdapter {
  readonly kind: string;
  readonly state: Record<string, unknown>;
}

export type CompiledBundle = AgentNodeBundle;

interface SerializedBundleReference {
  readonly nodeId?: string;
  readonly source: DurableCompiledArtifactsSource;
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
});

export const SessionAgentKey = new ContextKey<SessionAgent>(SESSION_AGENT_CONTEXT_KEY_NAME);

export function compiledBundleOf(ctx: Pick<ContextReader, "get">): CompiledBundle | undefined {
  return ctx.get(SessionAgentKey)?.compiled;
}

export function requireCompiledBundle(ctx: Pick<ContextReader, "get">): CompiledBundle {
  const bundle = compiledBundleOf(ctx);
  if (bundle === undefined) {
    throw new Error(
      "This needs an agent compiled from files: the session's context has no compiled agent.",
    );
  }
  return bundle;
}

export async function resolveSessionAgent(reference: SessionAgentReference): Promise<SessionAgent> {
  switch (reference.kind) {
    case "bundle":
      return await loadCompiledSessionAgent({
        compiledArtifactsSource: resolveDurableCompiledArtifactsSource(reference.source),
        nodeId: reference.nodeId,
      });
    case "graph": {
      const graph = resolveAgentGraph(reference.graphId);
      if (graph === undefined) {
        throw new Error(
          `In-memory agent graph "${reference.graphId}" is no longer registered in this process.`,
        );
      }
      const { fromAgentGraph } = await import("#definitions/compiled-agent.js");
      return fromAgentGraph(graph, { nodeId: reference.nodeId });
    }
    case "runtime":
      return resolveHeldSessionAgent(reference.id);
  }
}

export function writeAgentReference(reference: SessionAgentReference): readonly [string, unknown] {
  switch (reference.kind) {
    case "bundle": {
      const stored: SerializedBundleReference = {
        nodeId: reference.nodeId,
        source: reference.source,
      };
      return [BUNDLE_CONTEXT_KEY_NAME, stored];
    }
    case "graph":
    case "runtime":
      return [SESSION_AGENT_CONTEXT_KEY_NAME, reference];
  }
}

export function readAgentReference(
  data: Readonly<Record<string, unknown>>,
): SessionAgentReference | undefined {
  const bundle = data[BUNDLE_CONTEXT_KEY_NAME] as SerializedBundleReference | undefined;
  if (bundle !== undefined) return compiledReference(bundle);
  return data[SESSION_AGENT_CONTEXT_KEY_NAME] as SessionAgentReference | undefined;
}

function compiledReference(stored: SerializedBundleReference): BundleReference {
  return { kind: "bundle", nodeId: stored.nodeId, source: stored.source };
}
