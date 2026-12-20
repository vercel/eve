import { createHash } from "node:crypto";

import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import { createCompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import { createMemoryRuntimeCompiledArtifactsSource } from "#execution/session/runtime-artifacts-source.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import { loadAgentConfigFromDirectory } from "#embed/directory-loader.js";
import {
  createMinimalHostMetadata,
  sessionAgentFromConfig,
} from "#hosts/runtime/session-agent-from-config.js";

export interface LoadAgentOptions {
  readonly appRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly previous?: SessionAgent;
  readonly cacheBust?: string;
}

export async function loadAgent(
  agentRoot: string,
  options: LoadAgentOptions = {},
): Promise<SessionAgent> {
  const loaded = await loadAgentConfigFromDirectory(agentRoot, {
    appRoot: options.appRoot,
    cacheBust: options.cacheBust,
    ...(options.developmentExtensions !== undefined && {
      developmentExtensions: options.developmentExtensions,
    }),
  });
  const modeKey = `${agentRoot}:${JSON.stringify(options.developmentExtensions ?? null)}:${process.env.EVE_E2E_MODEL ?? ""}`;
  const generationKey = createHash("sha256")
    .update(`${modeKey}:${options.cacheBust ?? "0"}`)
    .digest("hex")
    .slice(0, 12);
  const hostMetadata = createMinimalHostMetadata({
    agentConfig: loaded.config,
    agentName: loaded.name,
    agentRoot,
    appRoot: loaded.appRoot,
  });
  const modelCatalog = createCompiledRuntimeModelCatalogLoader(loaded.appRoot);
  const compiledArtifactsSource = createMemoryRuntimeCompiledArtifactsSource({
    agentConfig: loaded.config,
    appRoot: loaded.appRoot,
    hostMetadata,
    id: `${loaded.id}:${generationKey}`,
    metadata: null,
    modelMetadata: {
      fetchedAt: null,
      kind: "eve-model-metadata",
      models: [],
      providerAliases: {},
      version: 1,
    },
    sandboxAppRoot: loaded.appRoot,
  });
  return sessionAgentFromConfig(loaded.config, {
    appRoot: loaded.appRoot,
    compiledArtifactsSource,
    hostMetadata,
    id: loaded.id,
    modelMetadata: () => modelCatalog.loadModelMetadata(),
    name: loaded.name,
    revision: `load-agent:${generationKey}`,
    runtimeReferenceId: `in-process:${modeKey}`,
  });
}
