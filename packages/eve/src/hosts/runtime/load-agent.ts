import { resolveRuntimeModelReference } from "#models/resolve-model.js";
import { loadAgentConfigFromDirectory } from "#embed/directory-loader.js";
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
  const loaded = await loadAgentConfigFromDirectory(dir, { appRoot: options.appRoot });
  return registerLoadedAgent({
    appRoot: loaded.appRoot,
    config: loaded.config,
    id: loaded.id,
    name: loaded.name,
    resolveModel: (reference) => resolveRuntimeModelReference(reference),
  });
}
