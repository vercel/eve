import type { AgentSourceOwner } from "#compiler/source-graph.js";
import type { ResolvedToolDefinition } from "#runtime/types.js";

export interface CompiledToolBindings {
  readonly bindings?: Readonly<Record<string, { readonly owner: AgentSourceOwner }>>;
}

export type InvocableToolCandidate =
  | Pick<ResolvedToolDefinition, "behavior" | "execute" | "name" | "owner" | "sourceId">
  | (Pick<ResolvedToolDefinition, "behavior" | "name" | "sourceId"> & {
      readonly hasExecute: boolean;
      readonly owner?: AgentSourceOwner;
    });

export function isInvocableCompiledTool(
  manifest: CompiledToolBindings,
  tool: InvocableToolCandidate,
): boolean {
  const owner = compiledToolOwner(manifest, tool);
  const hasExecute = "hasExecute" in tool ? tool.hasExecute : tool.execute !== undefined;
  return hasExecute && tool.behavior?.handling === undefined && owner.kind !== "framework";
}

export function compiledToolOwner(
  manifest: CompiledToolBindings,
  tool: Pick<ResolvedToolDefinition, "name" | "sourceId"> & { readonly owner?: AgentSourceOwner },
): AgentSourceOwner {
  if (tool.owner !== undefined) return tool.owner;
  const binding =
    manifest.bindings !== undefined && Object.hasOwn(manifest.bindings, tool.sourceId)
      ? manifest.bindings[tool.sourceId]
      : undefined;
  if (binding === undefined) {
    throw new Error(`Compiled tool "${tool.name}" has no source binding.`);
  }
  return binding.owner;
}
