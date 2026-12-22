import { loadNodeAgentModules } from "#hosts/runtime/load-agent-modules.js";
import { registerLoadedAgent } from "./internal.js";
import type { LoadedAgent } from "./types.js";

/** Options accepted by `loadAgent()`. */
export interface RuntimeLoadAgentOptions {
  /** Optional application root directory. Defaults to the parent of `dir`. */
  readonly appRoot?: string;
}

/**
 * Loads a filesystem-authored `agent/` directory so it can be passed directly to
 * `createAgent(await loadAgent("./agent"), { storage })`.
 */
export async function loadAgent(
  dir: string,
  options: RuntimeLoadAgentOptions = {},
): Promise<LoadedAgent> {
  const { loadAgent: loadCompiledAgent, resolveRuntimeModelReference } =
    await loadNodeAgentModules();
  const sessionAgent = await loadCompiledAgent(dir, { appRoot: options.appRoot });
  const graph = sessionAgent.compiled?.agentGraph;
  if (graph === undefined) {
    throw new Error(`Loaded agent "${sessionAgent.id}" is missing its compiled AgentGraph.`);
  }
  return registerLoadedAgent({
    graph,
    id: sessionAgent.id,
    name: sessionAgent.name,
    resolveModel: (reference) => resolveRuntimeModelReference(reference),
  });
}
