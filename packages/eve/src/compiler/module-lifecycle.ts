import type {
  AgentModuleBinding,
  AgentSourceRegistry,
  CompiledModuleBinding,
} from "#compiler/source-graph.js";
import type { CompiledAgentDefinition } from "#compiler/manifest.js";
import {
  createCompiledBindingNamespaceLoader,
  type CompiledBindingNamespaceLoader,
} from "#compiler/load-binding-namespace.js";

export class NodeModuleEvaluationContext {
  #bindings: Readonly<Record<string, AgentModuleBinding>> = {};
  readonly #lifecycle = new NodeModuleLifecycle();
  readonly loadNamespace: CompiledBindingNamespaceLoader;

  constructor(
    registries: readonly AgentSourceRegistry[],
    mountSourceId?: (binding: AgentModuleBinding) => string | undefined,
    mounts?: Parameters<typeof createCompiledBindingNamespaceLoader>[0]["mounts"],
    evaluationId?: string,
    appRoot?: string,
    graph?: Parameters<typeof createCompiledBindingNamespaceLoader>[0]["graph"],
  ) {
    this.loadNamespace = createCompiledBindingNamespaceLoader({
      appRoot,
      graph,
      mountSourceId,
      mounts,
      evaluationId,
      onLoad: (sourceId) => this.#lifecycle.recordCompileLoad(sourceId),
      registries,
      resolveBinding: (sourceId) => this.#bindings[sourceId],
    });
  }

  setBindings(bindings: Readonly<Record<string, AgentModuleBinding>>): void {
    this.#bindings = bindings;
  }

  requireRuntimeEntry(sourceId: string): void {
    this.#lifecycle.requireRuntimeEntry(sourceId);
  }

  finalizeBindings(): Record<string, CompiledModuleBinding> {
    return this.#lifecycle.finalize(this.#bindings);
  }
}

export function markConfigRuntimeEntries(
  config: CompiledAgentDefinition,
  evaluation: NodeModuleEvaluationContext,
): void {
  const sources = [
    config.dynamicModel,
    config.model?.source,
    config.compaction?.model?.source,
    config.limits?.sessionUsage === true || config.experimental?.compaction === true
      ? config.source
      : undefined,
    config.approval === true ? config.source : undefined,
    config.compaction?.dynamicModel === true ? config.source : undefined,
  ];
  for (const source of sources) {
    if (source !== undefined) evaluation.requireRuntimeEntry(source.sourceId);
  }
}

class NodeModuleLifecycle {
  readonly #compileLoads = new Set<string>();
  readonly #runtimeRoots = new Set<string>();

  recordCompileLoad(sourceId: string): void {
    this.#compileLoads.add(sourceId);
  }

  requireRuntimeEntry(sourceId: string): void {
    this.#runtimeRoots.add(sourceId);
  }

  finalize(
    bindings: Readonly<Record<string, AgentModuleBinding>>,
  ): Record<string, CompiledModuleBinding> {
    const runtimeEntries = collectRuntimeEntryClosure(bindings, this.#runtimeRoots);
    const compiled: Record<string, CompiledModuleBinding> = {};

    for (const [sourceId, binding] of Object.entries(bindings)) {
      const usage = {
        compile: this.#compileLoads.has(sourceId),
        runtimeEntry: runtimeEntries.has(sourceId),
      };
      if (!usage.compile && !usage.runtimeEntry) {
        throw new Error(`Selected module binding "${sourceId}" has no compile or runtime usage.`);
      }
      compiled[sourceId] = Object.freeze({ ...binding, usage: Object.freeze(usage) });
    }

    return compiled;
  }
}

function collectRuntimeEntryClosure(
  bindings: Readonly<Record<string, AgentModuleBinding>>,
  roots: ReadonlySet<string>,
): Set<string> {
  for (const sourceId of roots) {
    if (bindings[sourceId] === undefined) {
      throw new Error(`Runtime module entry "${sourceId}" has no selected binding.`);
    }
  }
  return new Set(roots);
}
