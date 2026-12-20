import { requireEveInternal } from "#shared/node-runtime.js";

export async function loadNodeAgentModules(): Promise<{
  readonly loadAgent: (typeof import("#embed/load-agent.js"))["loadAgent"];
  readonly resolveRuntimeModelReference: (typeof import("#models/resolve-model.js"))["resolveRuntimeModelReference"];
}> {
  return {
    loadAgent: requireEveInternal<typeof import("#embed/load-agent.js")>(
      "embed/load-agent.js",
      import.meta.url,
      "loadAgent()",
    ).loadAgent,
    resolveRuntimeModelReference: requireEveInternal<typeof import("#models/resolve-model.js")>(
      "models/resolve-model.js",
      import.meta.url,
      "loadAgent()",
    ).resolveRuntimeModelReference,
  };
}
