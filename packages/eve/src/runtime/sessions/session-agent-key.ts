import type { ContextKey, ContextReader } from "#context/key.js";
import {
  CoreSessionAgentKey,
  readAgentReference as readCoreAgentReference,
  writeAgentReference as writeCoreAgentReference,
} from "#context/session-agent.js";
import type { AgentNodeBundle } from "#runtime/graph-types.js";
import type { SessionAgent, SessionAgentReference } from "#runtime/sessions/session-agent.js";

export type CompiledBundle = AgentNodeBundle;

export const SessionAgentKey = CoreSessionAgentKey as ContextKey<SessionAgent>;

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
  return writeCoreAgentReference(reference);
}

export function readAgentReference(
  data: Readonly<Record<string, unknown>>,
): SessionAgentReference | undefined {
  return readCoreAgentReference(data) as SessionAgentReference | undefined;
}
