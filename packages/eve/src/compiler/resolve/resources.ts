export type { BundledNodeDescriptor } from "#compiler/resolve/node.js";
export {
  bundledNodeDescriptorOf,
  createBundledAgentEntry,
  resolveNodeFromModules,
  setBundledNodeDescriptor,
} from "#compiler/resolve/node.js";
export type { StaticAgentConfigFacts, StaticNodeResource } from "#compiler/resolve/values.js";
export {
  deriveMemorySlot,
  ResolveAgentError,
  resolveAgentConfig,
  resolveConnectionValue,
  resolveDynamicConnectionValue,
  resolveDynamicSourceFromValue,
  resolveRemoteAgentValue,
} from "#compiler/resolve/values.js";
