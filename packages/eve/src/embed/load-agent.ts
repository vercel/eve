import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  collectRuntimeModuleBindingsForNode,
  createAgentEntryData,
  type AgentEntryData,
} from "#compiler/agent-entry.js";
import { createPrewarmedAgentGraph } from "#compiler/build-agent-graph.js";
import {
  requiresExtensionIsolation,
  type DevelopmentExtensionSelection,
} from "#compiler/development-extensions.js";
import type { BundledAgentEntry, HostBuildMetadata } from "#shared/host-metadata.js";
import { fromAgentGraph } from "#compiler/stack/compiled-agent.js";
import { bundleAuthoredAgentEntryForGeneration } from "#internal/authored-module-loader.js";
import { importInMemoryEsm, supportsInMemoryEsm } from "#internal/in-memory-esm.js";
import { runWithInProcessCompile } from "#internal/in-process-compile-scope.js";
import type { ModelMetadata } from "#internal/model-catalog.js";
import { createMemoryRuntimeCompiledArtifactsSource } from "#compiler/resolve/compiled-artifacts-source.js";
import type { ResolvedAgentGraphBundle } from "#compiler/resolve/graph.js";
import type { SessionAgent } from "#execution/session/session-agent.js";

export interface LoadAgentOptions {
  readonly appRoot?: string;
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly previous?: SessionAgent;
  readonly cacheBust?: string;
}

const loadedExtensionState = new WeakMap<
  SessionAgent,
  { readonly fingerprint: string; readonly graph: ResolvedAgentGraphBundle }
>();

const EMPTY_MODEL_METADATA: ModelMetadata = {
  fetchedAt: null,
  kind: "eve-model-metadata",
  models: [],
  providerAliases: {},
  version: 1,
};

export async function loadAgent(
  agentRoot: string,
  options: LoadAgentOptions = {},
): Promise<SessionAgent> {
  const appRoot = options.appRoot ?? dirname(agentRoot);
  const modeKey = `${agentRoot}:${JSON.stringify(options.developmentExtensions ?? null)}:${process.env.EVE_E2E_MODEL ?? ""}`;
  const generationKey = createHash("sha256")
    .update(`${modeKey}:${options.cacheBust ?? "0"}`)
    .digest("hex")
    .slice(0, 12);
  const snapshotRoot = join(appRoot, ".eve", "in-process", generationKey);
  const artifactRoot = join(snapshotRoot, ".eve");

  const loaded = await runWithInProcessCompile(async () => {
    const { compileAgentInWorkspace } = await import("#compiler/compile-agent.js");
    const compiled = await compileAgentInWorkspace({
      artifactLocations: { publishedRoot: artifactRoot, writeRoot: artifactRoot },
      developmentExtensions: options.developmentExtensions,
      startPath: agentRoot,
      writeToDisk: false,
    });
    const { graph, hostMetadata, metadata } = compiled.compileResult;
    const modelMetadata = compiled.compileResult.modelMetadata ?? EMPTY_MODEL_METADATA;
    let resolvedGraph = graph;
    let fingerprint: string | undefined;

    if (requiresExtensionIsolation(hostMetadata)) {
      fingerprint = computeExtensionFingerprint(
        hostMetadata,
        appRoot,
        metadata.compile.agentEntry.sha256,
      );
      const prev =
        options.previous === undefined ? undefined : loadedExtensionState.get(options.previous);
      resolvedGraph =
        prev?.fingerprint === fingerprint
          ? prev.graph
          : await loadExtensionIsolatedGraph(appRoot, snapshotRoot, graph, hostMetadata);
    }

    return {
      compiledArtifactsSource: createMemoryRuntimeCompiledArtifactsSource({
        appRoot: snapshotRoot,
        graph: resolvedGraph,
        hostMetadata,
        id: generationKey,
        metadata,
        modelMetadata,
        sandboxAppRoot: appRoot,
      }),
      fingerprint,
      hostMetadata,
      modelMetadata,
      moduleGraph: compiled.moduleGraph,
      resolvedGraph,
    };
  });

  const agent = fromAgentGraph(
    createPrewarmedAgentGraph({
      appRoot,
      compiledArtifactsSource: loaded.compiledArtifactsSource,
      hostMetadata: loaded.hostMetadata,
      id: `load-agent:${generationKey}`,
      modelMetadata: loaded.modelMetadata,
      moduleGraph: loaded.moduleGraph,
      resolvedGraph: loaded.resolvedGraph,
    }),
    { runtimeReferenceId: `in-process:${modeKey}` },
  );
  if (loaded.fingerprint !== undefined) {
    loadedExtensionState.set(agent, {
      fingerprint: loaded.fingerprint,
      graph: loaded.resolvedGraph,
    });
  }
  return agent;
}

async function loadExtensionIsolatedGraph(
  authoredAppRoot: string,
  runtimeAppRoot: string,
  graph: ResolvedAgentGraphBundle,
  hostMetadata: HostBuildMetadata,
): Promise<ResolvedAgentGraphBundle> {
  const compileDir = join(runtimeAppRoot, ".eve", "compile");
  const { code } = await bundleAuthoredAgentEntryForGeneration({
    agentEntryPath: join(compileDir, "authored-agent-entry.mjs"),
    appRoot: authoredAppRoot,
    data: "factory",
    graph,
    hostMetadata,
    resolveExternalPaths: true,
  });
  let mod: {
    readonly createAgentEntry?: (data: AgentEntryData) => BundledAgentEntry;
  };
  if (supportsInMemoryEsm()) {
    mod = (await importInMemoryEsm({
      code,
      parentPath: join(authoredAppRoot, "package.json"),
    })) as typeof mod;
  } else {
    await mkdir(compileDir, { recursive: true });
    const out = join(compileDir, `authored-agent-entry-${randomUUID()}.mjs`);
    await writeFile(out, code);
    mod = (await import(pathToFileURL(out).href)) as typeof mod;
  }
  if (mod.createAgentEntry === undefined)
    throw new Error("Bundled extension agent entry did not export createAgentEntry.");
  return await mod.createAgentEntry(createAgentEntryData({ graph, hostMetadata })).buildGraph();
}

function computeExtensionFingerprint(
  hostMetadata: HostBuildMetadata,
  appRoot: string,
  agentEntryHash: string,
): string {
  const hash = createHash("sha256").update(`${agentEntryHash}\0${appRoot}\0`);
  for (const node of Object.values(hostMetadata.nodes)) {
    for (const { binding } of collectRuntimeModuleBindingsForNode(node)) {
      if (binding.backing.kind !== "filesystem") continue;
      let stamp = "missing";
      try {
        const s = statSync(binding.backing.sourcePath);
        stamp = `${s.mtimeMs}:${s.size}`;
      } catch {}
      hash.update(`${stamp}\0`);
    }
  }
  return hash.digest("hex").slice(0, 24);
}
