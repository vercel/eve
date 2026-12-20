import createDefaultEveChannel from "#framework/sources/modules/eve-channel.js";
import defaultHomeChannel from "#framework/sources/modules/home-channel.js";
import { DEFAULT_TOOL_MODULES, DEFAULT_TOOLS } from "#framework/sources/default-tools.js";
import type { InlineSandboxDefinition, InlineToolEntry } from "#hosts/runtime/blueprint.js";
import type { RuntimeChannelInput } from "#hosts/runtime/types.js";

export function createDefaultRootChannels(): {
  readonly eve: RuntimeChannelInput;
  readonly home: RuntimeChannelInput;
} {
  return {
    eve: createDefaultEveChannel() as RuntimeChannelInput,
    home: defaultHomeChannel as RuntimeChannelInput,
  };
}

export async function loadFrameworkDefaultSandbox(): Promise<InlineSandboxDefinition> {
  const ns = await import("#framework/sources/modules/sandbox.js");
  return {
    environment: ns.environment as never,
    select: ns.default as never,
  };
}

export async function loadFrameworkDefaultTools(options: {
  readonly includeAgentTool: boolean;
}): Promise<Record<string, InlineToolEntry>> {
  const tools: Record<string, InlineToolEntry> = {};
  for (const toolName of DEFAULT_TOOLS) {
    const ns = await DEFAULT_TOOL_MODULES[toolName].loadNamespace();
    if (ns.default !== undefined) tools[toolName] = ns.default as InlineToolEntry;
  }
  if (options.includeAgentTool) {
    const agentToolNs = await import("#tools/framework/agent.js");
    if (agentToolNs.default !== undefined) {
      tools.agent = agentToolNs.default as InlineToolEntry;
    }
  }
  return tools;
}

export async function resolveInProcessHttpChannels(agent: {
  readonly channels?: () => readonly import("#compiler/types.js").ResolvedChannelDefinition[];
  readonly id: string;
  readonly name?: string;
}): Promise<readonly import("#compiler/types.js").ResolvedChannelDefinition[]> {
  const existing = agent.channels?.() ?? [];
  const hasEve = existing.some((c) => c.name === "eve");
  const hasHome = existing.some((c) => c.name === "home");
  if (hasEve && hasHome) return existing;
  const { resolveChannelsFromConfig } = await import("#hosts/runtime/inline-agent-plan.js");
  const defaults = createDefaultRootChannels();
  const extra: Record<string, RuntimeChannelInput> = {};
  if (!hasEve) extra.eve = defaults.eve;
  if (!hasHome) extra.home = defaults.home;
  return [...existing, ...resolveChannelsFromConfig(extra, agent.name ?? agent.id)];
}
