export type { BundledNodeDescriptor } from "#runtime/resolve/node.js";
export {
  bundledNodeDescriptorOf,
  createBundledAgentEntry,
  resolveNodeFromModules,
  setBundledNodeDescriptor,
} from "#runtime/resolve/node.js";
export type { StaticAgentConfigFacts, StaticNodeResource } from "#runtime/resolve/values.js";
export {
  deriveMemorySlot,
  ResolveAgentError,
  resolveAgentConfig,
  resolveConnectionValue,
  resolveDynamicConnectionValue,
  resolveDynamicSourceFromValue,
  resolveRemoteAgentValue,
} from "#runtime/resolve/values.js";
