import "#runtime/register-eve-host.js";
import type { RuntimeCompiledArtifactsSource } from "#runtime/compiled-artifacts-source.js";
import type { AgentNodeBundle } from "#runtime/graph.js";
import { getCompiledRuntimeAgentBundle } from "#runtime/sessions/compiled-agent-cache.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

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
