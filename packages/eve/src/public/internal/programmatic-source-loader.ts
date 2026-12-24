export {
  assembleStaticAgentEntry,
  createBundledAgentEntry,
  resolveEntryChannelModules,
} from "#compiler/assemble-agent-config.js";
export { loadFrameworkProgrammaticModule } from "#framework/sources/registry.js";
export { memoizeModuleNamespaceFactories } from "#compiler/source-graph.js";
export { interopAuthoredModuleNamespace } from "#internal/authored-module.js";
