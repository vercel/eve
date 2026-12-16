import { posix } from "node:path";

import type { ExtensionCompileMount } from "#compiler/load-binding-namespace.js";
import { extensionMountId, type ComposedAgentModuleCandidates } from "#compiler/source-graph.js";
import { mountRefNamespace } from "#discover/extensions.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import type { ExtensionMountMetadata } from "#shared/host-metadata.js";

export const collectSelectedSourceIds = (composed: ComposedAgentModuleCandidates): Set<string> =>
  new Set([...composed.selected.values()].map((c) => c.sourceId));

function resolveExtensionMountSource(
  manifest: AgentSourceManifest,
  mount: AgentSourceManifest["resolvedExtensions"][number],
  nodePath: string,
) {
  const ref =
    mount.programmaticDeclaration ??
    manifest.extensions.find((e) => mountRefNamespace(e.logicalPath) === mount.namespace);
  if (ref === undefined) return undefined;
  return {
    logicalPath: ref.logicalPath,
    mountId: extensionMountId(nodePath, mount.namespace),
    mountSourceId: ref.sourceId,
    mountSourcePath: posix.join(manifest.agentRoot, ref.logicalPath),
  };
}

export function createExtensionCompileMounts(manifest: AgentSourceManifest, nodePath: string) {
  const mounts = new Map<string, ExtensionCompileMount>();
  const sourceIds = new Map<string, string>();
  for (const mount of manifest.resolvedExtensions) {
    const src = resolveExtensionMountSource(manifest, mount, nodePath);
    if (src === undefined) continue;
    sourceIds.set(src.mountId, src.mountSourceId);
    mounts.set(src.mountId, {
      entry:
        mount.programmaticDeclaration === undefined
          ? {
              mountSourcePath: src.mountSourcePath,
              packageName: mount.packageName,
              sourceRoot: mount.sourceRoot,
              specifier: mount.specifier,
            }
          : mount.programmaticDeclaration.inlineMount === true
            ? {
                config: mount.programmaticDeclaration.config,
                declarationPath: mount.programmaticDeclaration.entryPath,
                mountSourcePath: src.mountSourcePath,
                packageName: mount.packageName,
                sourceRoot: mount.sourceRoot,
                specifier: mount.specifier,
              }
            : undefined,
      mountId: src.mountId,
      sourceRoot: mount.sourceRoot,
    });
  }
  return { mounts, sourceIds };
}

export function compileExtensionMounts(
  manifest: AgentSourceManifest,
  composed: ComposedAgentModuleCandidates,
  nodePath: string,
): ExtensionMountMetadata[] {
  const selected = collectSelectedSourceIds(composed);
  return manifest.resolvedExtensions.flatMap((mount) => {
    const src = resolveExtensionMountSource(manifest, mount, nodePath);
    if (src === undefined || !selected.has(src.mountSourceId)) return [];
    return [
      {
        externalDependencies: [...mount.externalDependencies],
        mountId: src.mountId,
        mountLogicalPath: src.logicalPath,
        mountSourceId: src.mountSourceId,
        mountSourcePath: src.mountSourcePath,
        namespace: mount.namespace,
        packageName: mount.packageName,
        ...(mount.programmaticDeclaration !== undefined && {
          programmaticImport: {
            config: mount.programmaticDeclaration.config,
            entryPath: mount.programmaticDeclaration.entryPath,
            specifier: mount.programmaticDeclaration.importSpecifier,
          },
        }),
        sourceRoot: mount.sourceRoot,
        specifier: mount.specifier,
      },
    ];
  });
}
