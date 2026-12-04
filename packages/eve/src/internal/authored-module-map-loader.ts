import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdir, unlink, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import {
  isPrebuiltDevelopmentExtensionMount,
  isPrebuiltDevelopmentExtensionSourcePath,
  loadPrebuiltDevelopmentExtensionModule,
} from "#compiler/development-extensions.js";
import type {
  CompiledAgentManifest,
  CompiledAgentNodeManifest,
  CompiledAgentResources,
} from "#compiler/manifest.js";
import { ROOT_COMPILED_AGENT_NODE_ID } from "#compiler/manifest.js";
import { memoizeModuleNamespaceFactories } from "#compiler/source-graph.js";
import {
  collectRuntimeModuleBindingsForManifest,
  compiledModuleMapSchema,
  resolveExtensionBindingMountId,
  type CompiledModuleMap,
} from "#compiler/module-map.js";
import { loadFrameworkProgrammaticModule } from "#internal/development-programmatic-source-loader.js";
import { loadAuthoredModuleNamespace } from "#internal/authored-module-loader.js";
import { isInProcessCompile } from "#internal/in-process-compile-scope.js";
import {
  createAuthoredModuleGraph,
  type AuthoredModuleGraph,
} from "#internal/authored-module-graph.js";
import { importInMemoryEsm, supportsInMemoryEsm } from "#internal/in-memory-esm.js";
import { readMaterializedAuthoredModuleIndex } from "#internal/materialized-authored-modules.js";
import type {
  RuntimeDiskCompiledArtifactsSource,
  RuntimeMemoryCompiledArtifactsSource,
} from "#runtime/compiled-artifacts-source.js";
import { loadCompiledManifest } from "#runtime/loaders/manifest.js";
import { formatValidationError } from "#runtime/validation.js";
import { renameWithTransientBusyRetry } from "#shared/rename-with-retry.js";

export async function loadCompiledModuleMapFromAuthoredSource(input: {
  readonly compiledArtifactsSource:
    | RuntimeDiskCompiledArtifactsSource
    | RuntimeMemoryCompiledArtifactsSource;
  readonly authoredAppRoot?: string;
  readonly manifest?: CompiledAgentManifest;
  readonly moduleGraph?: AuthoredModuleGraph | "shared";
}): Promise<CompiledModuleMap> {
  const manifest =
    input.manifest ??
    (await loadCompiledManifest({
      compiledArtifactsSource: input.compiledArtifactsSource,
    }));
  return await hydrateCompiledModuleMapFromManifest(
    manifest,
    input.compiledArtifactsSource.appRoot,
    input.authoredAppRoot,
    input.moduleGraph,
  );
}

async function hydrateCompiledModuleMapFromManifest(
  manifest: CompiledAgentManifest,
  runtimeAppRoot: string,
  authoredAppRoot: string = manifest.appRoot,
  moduleGraph?: AuthoredModuleGraph | "shared",
): Promise<CompiledModuleMap> {
  const materializedIndex = await readMaterializedAuthoredModuleIndex(runtimeAppRoot);
  if (materializedIndex !== undefined) {
    return await loadMaterializedCompiledModuleMap({
      moduleMapPath: materializedIndex.moduleMap,
      runtimeAppRoot,
    });
  }

  if (
    [manifest, ...manifest.subagents.map((subagent) => subagent.agent)].some((node) =>
      node.extensionMounts.some((mount) => !isPrebuiltDevelopmentExtensionMount(node, mount)),
    )
  ) {
    const { bundleAuthoredModuleMapForGeneration } =
      await import("#internal/authored-module-loader.js");
    const moduleMapPath = join(runtimeAppRoot, ".eve", "compile", "authored-module-map.mjs");
    const { code } = await bundleAuthoredModuleMapForGeneration({
      appRoot: authoredAppRoot,
      manifest,
      moduleMapPath,
      resolveExternalPaths: true,
    });
    if (isInProcessCompile() && supportsInMemoryEsm()) {
      const moduleNamespace = (await importInMemoryEsm({
        code,
        parentPath: join(authoredAppRoot, "package.json"),
      })) as { default?: unknown; moduleMap?: unknown };
      const parsed = compiledModuleMapSchema.safeParse(
        moduleNamespace.moduleMap ?? moduleNamespace.default,
      );
      if (!parsed.success) {
        throw new Error(`Compiled module map is invalid: ${formatValidationError(parsed.error)}`);
      }
      return parsed.data;
    }
    const hash = createHash("sha256").update(code).digest("hex");
    const fileName = `authored-module-map-${hash}.mjs`;
    const outputPath = join(runtimeAppRoot, ".eve", "compile", fileName);
    await mkdir(join(runtimeAppRoot, ".eve", "compile"), { recursive: true });
    const temporaryPath = `${outputPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, code, { flag: "wx" });
      await renameWithTransientBusyRetry(temporaryPath, outputPath);
    } finally {
      await unlink(temporaryPath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    return await loadMaterializedCompiledModuleMap({
      moduleMapPath: fileName,
      runtimeAppRoot,
      instanceId: randomUUID(),
    });
  }

  const nodes: CompiledModuleMap["nodes"] = {};
  const nodeManifests: ReadonlyArray<{
    readonly manifest: CompiledAgentNodeManifest | CompiledAgentResources;
    readonly nodeId: string;
  }> = [
    { manifest, nodeId: ROOT_COMPILED_AGENT_NODE_ID },
    ...[...manifest.subagents]
      .sort((left, right) => left.nodeId.localeCompare(right.nodeId))
      .map((subagent) => ({ manifest: subagent.agent, nodeId: subagent.nodeId })),
  ];
  const resolveSourcePath = (sourcePath: string) =>
    resolve(authoredAppRoot, relative(manifest.appRoot, sourcePath));
  const graph =
    moduleGraph === "shared"
      ? createAuthoredModuleGraph(
          nodeManifests.flatMap((node) =>
            listApplicationModuleSourcePaths(node.manifest).map(resolveSourcePath),
          ),
          { appRoot: authoredAppRoot },
        )
      : moduleGraph;
  for (const node of nodeManifests) {
    nodes[node.nodeId] = {
      modules: await hydrateCompiledNodeScope(
        node.manifest,
        authoredAppRoot,
        resolveSourcePath,
        graph,
      ),
    };
  }
  graph?.warnIfBundledPerModule();
  return { nodes };
}

function listApplicationModuleSourcePaths(
  manifest: CompiledAgentNodeManifest | CompiledAgentResources,
): string[] {
  return collectRuntimeModuleBindingsForManifest(manifest).flatMap(({ binding }) =>
    binding.backing.kind !== "programmatic" && binding.owner.kind === "application"
      ? [binding.backing.sourcePath]
      : [],
  );
}

async function hydrateCompiledNodeScope(
  manifest: CompiledAgentNodeManifest | CompiledAgentResources,
  appRoot: string,
  resolveSourcePath: (sourcePath: string) => string,
  graph: AuthoredModuleGraph | undefined,
): Promise<CompiledModuleMap["nodes"][string]["modules"]> {
  const modules: CompiledModuleMap["nodes"][string]["modules"] = {};
  for (const { binding, sourceId } of collectRuntimeModuleBindingsForManifest(manifest)) {
    if (binding.backing.kind === "programmatic") {
      modules[sourceId] = await loadFrameworkProgrammaticModule(binding.backing);
      continue;
    }
    const resolvedPath =
      binding.owner.kind === "application"
        ? resolveSourcePath(binding.backing.sourcePath)
        : binding.backing.sourcePath;
    if (
      binding.owner.kind === "extension" &&
      isPrebuiltDevelopmentExtensionSourcePath(resolvedPath, binding.owner.namespace)
    ) {
      modules[sourceId] = memoizeModuleNamespaceFactories(
        await loadPrebuiltDevelopmentExtensionModule(resolvedPath, binding.owner.namespace),
      );
      continue;
    }
    modules[sourceId] = memoizeModuleNamespaceFactories(
      await loadAuthoredModuleNamespace(resolvedPath, {
        appRoot: binding.owner.kind === "application" ? appRoot : undefined,
        externalDependencies: binding.backing.externalDependencies,
        graph: binding.owner.kind === "application" ? graph : undefined,
        extension: (() => {
          const mountId = resolveExtensionBindingMountId(binding);
          return mountId === undefined ? undefined : { mountId };
        })(),
      }),
    );
  }
  return modules;
}

async function loadMaterializedCompiledModuleMap(input: {
  readonly instanceId?: string;
  readonly moduleMapPath: string;
  readonly runtimeAppRoot: string;
}): Promise<CompiledModuleMap> {
  const moduleMapPath = join(input.runtimeAppRoot, ".eve", "compile", input.moduleMapPath);
  const moduleNamespace = (await import(
    `${pathToFileURL(moduleMapPath).href}?generation=${encodeURIComponent(input.instanceId ?? input.moduleMapPath)}`
  )) as { readonly default?: unknown; readonly moduleMap?: unknown };
  const parsed = compiledModuleMapSchema.safeParse(
    moduleNamespace.moduleMap ?? moduleNamespace.default,
  );
  if (!parsed.success) {
    throw new Error(
      `Expected materialized authored module map "${moduleMapPath}" to export a valid compiled eve module map. ${formatValidationError(parsed.error)}`,
    );
  }
  return parsed.data;
}

export function computeExtensionModuleMapFingerprint(
  manifest: CompiledAgentManifest,
  authoredAppRoot: string,
): string {
  const hash = createHash("sha256");
  hash.update("v1\0");
  hash.update(authoredAppRoot);
  hash.update("\0");
  const nodes: ReadonlyArray<{
    readonly nodeId: string;
    readonly manifest: CompiledAgentNodeManifest | CompiledAgentResources;
  }> = [
    { manifest, nodeId: ROOT_COMPILED_AGENT_NODE_ID },
    ...[...manifest.subagents]
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .map((s) => ({ manifest: s.agent, nodeId: s.nodeId })),
  ];
  for (const { manifest: nodeManifest, nodeId } of nodes) {
    hash.update(`node:${nodeId}\0`);
    const bindings = [...collectRuntimeModuleBindingsForManifest(nodeManifest)].sort((a, b) =>
      a.sourceId.localeCompare(b.sourceId),
    );
    for (const { binding, sourceId } of bindings) {
      if (binding.backing.kind === "filesystem") {
        let stamp = "missing";
        try {
          const stats = statSync(binding.backing.sourcePath);
          stamp = `${stats.mtimeMs}:${stats.size}`;
        } catch {}
        hash.update(
          `${sourceId}:fs:${binding.backing.sourcePath}:${binding.backing.mountId ?? ""}:${stamp}\0`,
        );
      } else {
        hash.update(
          `${sourceId}:prog:${binding.backing.registryId}:${binding.backing.moduleId}:${binding.backing.revision}\0`,
        );
      }
    }
    for (const mount of nodeManifest.extensionMounts) {
      hash.update(`mount:${mount.mountId}:${mount.specifier}:${mount.sourceRoot}\0`);
    }
  }
  return hash.digest("hex").slice(0, 24);
}
