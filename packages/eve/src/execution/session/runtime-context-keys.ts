import {
  resolveHeldSessionAgent,
  type SessionAgent,
  type SessionAgentReference,
} from "#execution/session/session-agent.js";

export { ChannelKey } from "#execution/session/channel-key.js";
export {
  type CompiledBundle,
  compiledBundleOf,
  readAgentReference,
  requireCompiledBundle,
  SessionAgentKey,
  writeAgentReference,
} from "#execution/session/session-agent-key.js";

export async function resolveSessionAgent(reference: SessionAgentReference): Promise<SessionAgent> {
  switch (reference.kind) {
    case "bundle": {
      const { loadCompiledSessionAgent } =
        await import("#execution/session/compiled-session-agent.js");
      return await loadCompiledSessionAgent({
        compiledArtifactsSource: reference.source,
        nodeId: reference.nodeId,
      });
    }
    case "runtime":
      return resolveHeldSessionAgent(reference.id);
  }
}
