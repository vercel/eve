import { ContextKey, type ContextReader } from "#context/key.js";
import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { AgentNodeBundle } from "#compiler/resolve/graph-types.js";
import type {
  BundleReference,
  SessionAgent,
  SessionAgentReference,
} from "#execution/session/session-agent.js";

export type CompiledBundle = AgentNodeBundle;

interface SerializedBundleReference {
  readonly nodeId?: string;
  readonly source: RuntimeCompiledArtifactsSource;
}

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

export function writeAgentReference(reference: SessionAgentReference): readonly [string, unknown] {
  switch (reference.kind) {
    case "bundle": {
      const stored: SerializedBundleReference = {
        nodeId: reference.nodeId,
        source: reference.source,
      };
      return [BUNDLE_CONTEXT_KEY_NAME, stored];
    }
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
