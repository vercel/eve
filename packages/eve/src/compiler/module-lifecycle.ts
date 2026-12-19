import {
  createCompiledBindingNamespaceLoader,
  type CompiledBindingNamespaceLoader,
} from "#compiler/load-binding-namespace.js";
import type {
  AgentModuleBinding,
  CompiledModuleBinding,
  ProgrammaticModuleNamespace,
} from "#compiler/source-graph.js";
import type { ResolvedAgentDefinition } from "#runtime/types.js";

export class NodeModuleEvaluationContext {
  #bindings: Readonly<Record<string, AgentModuleBinding>> = {};
  readonly #compileLoads = new Set<string>();
  readonly #runtimeRoots = new Set<string>();
  readonly loadNamespace: CompiledBindingNamespaceLoader;

  constructor(
    mountSourceId?: (binding: AgentModuleBinding) => string | undefined,
    mounts?: Parameters<typeof createCompiledBindingNamespaceLoader>[0]["mounts"],
    evaluationId?: string,
    appRoot?: string,
    graph?: Parameters<typeof createCompiledBindingNamespaceLoader>[0]["graph"],
    liveLoaders?: ReadonlyMap<string, () => Promise<ProgrammaticModuleNamespace>>,
  ) {
    this.loadNamespace = createCompiledBindingNamespaceLoader({
      appRoot,
      evaluationId,
      graph,
      liveLoaders,
      mountSourceId,
      mounts,
      onLoad: (sourceId) => this.#compileLoads.add(sourceId),
      resolveBinding: (sourceId) => this.#bindings[sourceId],
    });
  }

  setBindings(bindings: Readonly<Record<string, AgentModuleBinding>>): void {
    this.#bindings = bindings;
  }

  markCompileLoad(sourceId: string): void {
    this.#compileLoads.add(sourceId);
  }

  requireRuntimeEntry(sourceId: string): void {
    this.#runtimeRoots.add(sourceId);
  }

  finalizeBindings(): Record<string, CompiledModuleBinding> {
    for (const sourceId of this.#runtimeRoots) {
      if (this.#bindings[sourceId] === undefined) {
        throw new Error(`Runtime module entry "${sourceId}" has no selected binding.`);
      }
    }
    const compiled: Record<string, CompiledModuleBinding> = {};
    for (const [sourceId, binding] of Object.entries(this.#bindings)) {
      const usage = {
        compile: this.#compileLoads.has(sourceId),
        runtimeEntry: this.#runtimeRoots.has(sourceId),
      };
      if (!usage.compile && !usage.runtimeEntry) {
        throw new Error(`Selected module binding "${sourceId}" has no compile or runtime usage.`);
      }
      compiled[sourceId] = Object.freeze({ ...binding, usage: Object.freeze(usage) });
    }
    return compiled;
  }
}

export function markConfigRuntimeEntries(
  config: ResolvedAgentDefinition,
  evaluation: NodeModuleEvaluationContext,
): void {
  const sources = [
    config.dynamicModel,
    config.model?.source,
    config.compaction?.model?.source,
    (config.limits?.sessionUsage !== undefined && config.limits.sessionUsage !== false) ||
    config.approval !== undefined ||
    config.experimental?.compaction !== undefined ||
    config.compaction?.dynamicModel !== undefined
      ? config.source
      : undefined,
  ];
  for (const source of sources) {
    if (source !== undefined) evaluation.requireRuntimeEntry(source.sourceId);
  }
}
