import { buildAgentGraph } from "#agent-graph/build.js";
import type {
  AgentExtensionEntry,
  AgentInstructionSpec,
  AgentNodeSpec,
  AgentSandboxSpec,
  AgentSkillSpec,
  AgentSpec,
  AgentSubagentSpec,
  AgentToolSpec,
} from "#agent-graph/spec.js";
import { isRemoteAgentDefinition } from "#compiler/normalize-subagent.js";
import { fromAgentGraph } from "#definitions/compiled-agent.js";
import { isDynamicSentinel, type DynamicSentinel } from "#dynamic/definition.js";
import type { DynamicSubagentResult } from "#public/definitions/agent.js";
import type { RemoteAgentDefinition } from "#public/definitions/remote-agent.js";
import type { SessionAgent } from "#runtime/sessions/session-agent.js";

export type {
  AgentExtensionEntry as CreateAgentExtensionEntry,
  AgentInstructionSpec as CreateAgentInstructionEntry,
  AgentSandboxSpec as CreateAgentSandboxInput,
  AgentSkillSpec as CreateAgentSkillEntry,
  AgentToolSpec as CreateAgentToolEntry,
};

export interface CreateSubagentInput extends Omit<AgentNodeSpec, "description" | "subagents"> {
  readonly description: string;
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry>>;
}

export type CreateSubagentEntry =
  | CreateSubagentInput
  | RemoteAgentDefinition
  | DynamicSentinel<DynamicSubagentResult>;

export interface CreateAgentInput extends Omit<AgentNodeSpec, "subagents"> {
  readonly appRoot?: string;
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry>>;
}

function toNodeSpec(input: Omit<CreateAgentInput, "appRoot">): AgentNodeSpec {
  const { subagents, ...rest } = input;
  if (subagents === undefined) return rest;
  const converted: Record<string, AgentSubagentSpec> = {};
  for (const [name, entry] of Object.entries(subagents)) {
    if (isRemoteAgentDefinition(entry)) {
      converted[name] = { definition: entry, kind: "remote" };
    } else if (isDynamicSentinel(entry)) {
      converted[name] = { kind: "dynamic", resolver: entry };
    } else {
      converted[name] = { kind: "local", spec: toNodeSpec(entry) };
    }
  }
  return { ...rest, subagents: converted };
}

export function toAgentSpec(input: CreateAgentInput): AgentSpec {
  const { appRoot, ...root } = input;
  return {
    ...(appRoot !== undefined && { appRoot }),
    root: toNodeSpec(root),
  };
}

export async function createAgent(input: CreateAgentInput): Promise<SessionAgent> {
  const graph = await buildAgentGraph(toAgentSpec(input));
  return fromAgentGraph(graph);
}
