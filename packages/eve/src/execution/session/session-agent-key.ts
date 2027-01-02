import { ContextKey } from "#context/key.js";
import { BUNDLE_CONTEXT_KEY_NAME, SESSION_AGENT_CONTEXT_KEY_NAME } from "#context/key-names.js";
import type { RuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type {
  BundleReference,
  SessionAgent,
  SessionAgentReference,
} from "#execution/session/session-agent.js";

interface SerializedBundleReference {
  readonly nodeId?: string;
  readonly source: RuntimeCompiledArtifactsSource;
}

export const SessionAgentKey = new ContextKey<SessionAgent>(SESSION_AGENT_CONTEXT_KEY_NAME, {
  persistence: "durable",
});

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
  const bundle = data[BUNDLE_CONTEXT_KEY_NAME];
  if (typeof bundle === "object" && bundle !== null && !Array.isArray(bundle)) {
    const nodeId = (bundle as { readonly nodeId?: unknown }).nodeId;
    if (nodeId === undefined || typeof nodeId === "string") {
      return compiledReference(bundle as SerializedBundleReference);
    }
  }
  const runtime = data[SESSION_AGENT_CONTEXT_KEY_NAME];
  if (
    typeof runtime === "object" &&
    runtime !== null &&
    !Array.isArray(runtime) &&
    (runtime as { readonly kind?: unknown }).kind === "runtime" &&
    typeof (runtime as { readonly id?: unknown }).id === "string" &&
    (runtime as { readonly id: string }).id.length > 0
  ) {
    return { id: (runtime as { readonly id: string }).id, kind: "runtime" };
  }
  return undefined;
}

function compiledReference(stored: SerializedBundleReference): BundleReference {
  return { kind: "bundle", nodeId: stored.nodeId, source: stored.source };
}
