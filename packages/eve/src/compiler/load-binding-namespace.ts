import {
  isPrebuiltDevelopmentExtensionSourcePath,
  loadPrebuiltDevelopmentExtensionModule,
} from "#compiler/development-extensions.js";
import {
  memoizeModuleNamespaceFactories,
  type AgentModuleBinding,
  type ProgrammaticModuleNamespace,
} from "#compiler/source-graph.js";
import { loadFrameworkProgrammaticModule } from "#framework/sources/registry.js";
import type { AuthoredModuleGraph } from "#internal/authored-module-graph.js";
import {
  loadAuthoredModuleNamespace,
  type AuthoredModuleLoadOptions,
} from "#internal/authored-module-loader.js";

export type CompiledBindingNamespaceLoader = (
  sourceId: string,
) => Promise<ProgrammaticModuleNamespace>;

export interface ExtensionCompileMount {
  readonly mountId: string;
  readonly sourceRoot?: string;
  readonly entry?: NonNullable<AuthoredModuleLoadOptions["extension"]>["entry"];
}

function ancestorMountEntries(mounts: ReadonlyMap<string, ExtensionCompileMount>, mountId: string) {
  return [...mounts.values()]
    .filter((mount) => mount.entry !== undefined && mountId.startsWith(`${mount.mountId}/`))
    .sort((left, right) => left.mountId.length - right.mountId.length)
    .map((mount) => ({ ...mount.entry!, mountId: mount.mountId }));
}

export function createCompiledBindingNamespaceLoader(input: {
  readonly appRoot: string | undefined;
  readonly bindings?: Readonly<Record<string, AgentModuleBinding>>;
  readonly evaluationId?: string;
  readonly graph?: AuthoredModuleGraph;
  readonly liveLoaders?: ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>;
  readonly mountSourceId?: (binding: AgentModuleBinding) => string | undefined;
  readonly mounts?: ReadonlyMap<string, ExtensionCompileMount>;
  readonly onLoad?: (sourceId: string) => void;
  readonly resolveBinding?: (sourceId: string) => AgentModuleBinding | undefined;
}): CompiledBindingNamespaceLoader {
  if (input.bindings === undefined && input.resolveBinding === undefined) {
    throw new Error("Compiled binding namespace loader requires a binding source.");
  }
  const cache = new Map<string, Promise<ProgrammaticModuleNamespace>>();

  const load = (
    sourceId: string,
    lineage: ReadonlySet<string> = new Set(),
  ): Promise<ProgrammaticModuleNamespace> => {
    if (lineage.has(sourceId)) {
      throw new Error(`Compiled binding dependency cycle includes "${sourceId}".`);
    }
    const cached = cache.get(sourceId);
    if (cached !== undefined) return cached;
    const binding = input.resolveBinding?.(sourceId) ?? input.bindings?.[sourceId];
    if (binding === undefined) {
      throw new Error(`Compiled binding dependency "${sourceId}" is missing.`);
    }
    input.onLoad?.(sourceId);
    const nextLineage = new Set(lineage).add(sourceId);
    const mountSourceId = input.mountSourceId?.(binding);
    const loading = (async () => {
      if (mountSourceId !== undefined && mountSourceId !== sourceId) {
        await load(mountSourceId, nextLineage);
      }
      const liveLoader = input.liveLoaders?.get(sourceId);
      if (liveLoader !== undefined) return await liveLoader();
      if (binding.backing.kind === "filesystem") {
        const mountId = binding.owner.kind === "extension" ? binding.owner.mountId : undefined;
        const mount = mountId === undefined ? undefined : input.mounts?.get(mountId);
        if (mountId !== undefined && input.mounts !== undefined && mount === undefined) {
          throw new Error(`Missing mount "${mountId}" for extension contribution.`);
        }
        if (
          binding.owner.kind === "extension" &&
          mount !== undefined &&
          mount.entry === undefined &&
          isPrebuiltDevelopmentExtensionSourcePath(
            binding.backing.sourcePath,
            binding.owner.namespace,
          )
        ) {
          return await loadPrebuiltDevelopmentExtensionModule(
            binding.backing.sourcePath,
            binding.owner.namespace,
          );
        }
        return await loadAuthoredModuleNamespace(binding.backing.sourcePath, {
          appRoot: binding.owner.kind === "application" ? input.appRoot : undefined,
          evaluationId: input.evaluationId,
          extension:
            mountId === undefined
              ? undefined
              : {
                  ancestors:
                    input.mounts === undefined
                      ? undefined
                      : ancestorMountEntries(input.mounts, mountId),
                  entry: mount?.entry,
                  evaluationId: input.evaluationId,
                  mountId,
                  sourceRoot: mount?.sourceRoot,
                },
          externalDependencies: binding.backing.externalDependencies,
          graph: input.graph,
        });
      }
      return await loadFrameworkProgrammaticModule(binding.backing);
    })().then(memoizeModuleNamespaceFactories);
    cache.set(sourceId, loading);
    return loading;
  };

  return load;
}

export function resolveExtensionBindingMountId(binding: AgentModuleBinding): string | undefined {
  return binding.owner.kind === "extension" ? binding.owner.mountId : undefined;
}
