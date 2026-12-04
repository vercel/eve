import type { CompilerDiagnostic } from "#compiler/diagnostics.js";
import type { DevelopmentExtensionSelection } from "#compiler/development-extensions.js";
import type { CompiledRuntimeModelCatalogLoader } from "#compiler/model-catalog.js";
import type { NodeModuleEvaluationContext } from "#compiler/module-lifecycle.js";
import type {
  ProjectedAgentSources,
  ProjectedSource,
  ProjectedSubagentSource,
} from "#compiler/project-sources.js";
import type {
  AgentModuleBinding,
  AgentModuleCandidate,
  AgentSourceCandidate,
  AgentSourceLayer,
  AgentSourceOwner,
  ComposedAgentModuleCandidates,
} from "#compiler/source-graph.js";
import type { AgentSourceManifest } from "#discover/manifest.js";
import type { ModuleSourceRef } from "#shared/source-ref.js";

export interface CompileAgentManifestOptions {
  readonly developmentExtensions?: DevelopmentExtensionSelection;
  readonly diagnostics?: CompilerDiagnostic[];
  readonly modelCatalog?: CompiledRuntimeModelCatalogLoader;
}

export interface NodeCompileInput {
  readonly mountId?: string;
  readonly developmentExtensionCandidates?: readonly AgentModuleCandidate[];
  readonly extensionScope?: { readonly namespace: string; readonly sourceRoot: string };
  readonly inheritedExternalDependencies: readonly string[];
  readonly isRoot: boolean;
  readonly layer: AgentSourceLayer;
  readonly manifest: AgentSourceManifest;
  readonly nodeId: string;
  readonly nodePath: string;
  readonly owner: AgentSourceOwner;
  readonly parentNodeId?: string;
}

export interface ComposedNodeSourceGraph {
  composed: ComposedAgentModuleCandidates;
  readonly orderedCandidates: readonly AgentSourceCandidate[];
  readonly projected: ProjectedAgentSources;
  readonly sourcesBySourceId: ReadonlyMap<string, ProjectedSource>;
  readonly subagentsBySourceId: ReadonlyMap<string, ProjectedSubagentSource>;
}

export interface SelectedNodeConfig {
  readonly binding: AgentModuleBinding;
  readonly candidate: AgentModuleCandidate;
  readonly definition: unknown;
  readonly source: ModuleSourceRef;
}

export interface PhaseOneNodeSourceState {
  readonly evaluation: NodeModuleEvaluationContext;
  readonly graph: ComposedNodeSourceGraph;
  readonly selectedConfig: SelectedNodeConfig;
}

export interface FinalizedNodeSourceState extends ComposedNodeSourceGraph {
  readonly bindings: Record<string, AgentModuleBinding>;
  readonly evaluation: NodeModuleEvaluationContext;
}
