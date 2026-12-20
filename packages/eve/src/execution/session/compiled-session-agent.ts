import "#hosts/register-eve-host.js";
import type { RuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { AgentNodeBundle } from "#compiler/resolve/graph.js";
import { getCompiledRuntimeAgentBundle } from "#execution/session/compiled-agent-cache.js";
import type { SessionAgent } from "#execution/session/session-agent.js";

export async function compiledSessionAgent(bundle: AgentNodeBundle): Promise<SessionAgent> {
  const { fromCompiledBundle } = await import("#compiler/stack/compiled-agent.js");
  return fromCompiledBundle(bundle);
}

export async function loadCompiledSessionAgent(input: {
  readonly compiledArtifactsSource: RuntimeCompiledArtifactsSource;
  readonly nodeId?: string;
}): Promise<SessionAgent> {
  return await compiledSessionAgent(await getCompiledRuntimeAgentBundle(input));
}
