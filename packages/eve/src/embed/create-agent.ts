import { buildAgentGraph } from "#compiler/build-agent-graph.js";
import type {
  AgentExtensionEntry,
  AgentExtensionSpec,
  AgentInstructionSpec,
  AgentNodeSpec,
  AgentSandboxSpec,
  AgentSkillSpec,
  AgentSpec,
  AgentSubagentSpec,
  AgentToolSpec,
} from "#compiler/agent-graph/spec.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import { fromAgentGraph } from "#compiler/stack/compiled-agent.js";
import { isDynamicSentinel, type DynamicSentinel } from "#dynamic/definition.js";
import type { DynamicSubagentResult } from "#definitions/authoring/agent.js";
import type {
  ExtensionHandle,
  MountedExtension,
  NoConfigExtensionHandle,
} from "#definitions/authoring/extension.js";
import type { RemoteAgentDefinition } from "#definitions/authoring/remote-agent.js";
import type { SessionAgent } from "#execution/session/session-agent.js";

export type {
  AgentInstructionSpec as CreateAgentInstructionEntry,
  AgentSandboxSpec as CreateAgentSandboxInput,
  AgentSkillSpec as CreateAgentSkillEntry,
  AgentToolSpec as CreateAgentToolEntry,
};

export interface CreateAgentExtensionSpec extends Omit<AgentExtensionSpec, "subagents"> {
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry>>;
}

export type CreateAgentExtensionEntry =
  | MountedExtension
  | ExtensionHandle
  | NoConfigExtensionHandle
  | CreateAgentExtensionSpec;

export interface CreateSubagentInput extends Omit<
  AgentNodeSpec,
  "description" | "extensions" | "subagents"
> {
  readonly description: string;
  readonly extensions?: Readonly<Record<string, CreateAgentExtensionEntry>>;
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry>>;
}

export type CreateSubagentEntry =
  | CreateSubagentInput
  | RemoteAgentDefinition
  | DynamicSentinel<DynamicSubagentResult>;

export interface CreateAgentInput extends Omit<AgentNodeSpec, "extensions" | "subagents"> {
  readonly appRoot?: string;
  readonly extensions?: Readonly<Record<string, CreateAgentExtensionEntry>>;
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry>>;
}

const MOUNTED_EXTENSION = Symbol.for("eve.mounted-extension");

function toSubagents(
  subagents: Readonly<Record<string, CreateSubagentEntry>>,
): Record<string, AgentSubagentSpec> {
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
  return converted;
}

function toExtensions(
  extensions: Readonly<Record<string, CreateAgentExtensionEntry>>,
): Record<string, AgentExtensionEntry> {
  const converted: Record<string, AgentExtensionEntry> = {};
  for (const [namespace, entry] of Object.entries(extensions)) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      Reflect.get(entry, MOUNTED_EXTENSION) !== true &&
      "subagents" in entry &&
      entry.subagents !== undefined
    ) {
      converted[namespace] = { ...entry, subagents: toSubagents(entry.subagents) };
    } else {
      converted[namespace] = entry as AgentExtensionEntry;
    }
  }
  return converted;
}

function toNodeSpec(input: Omit<CreateAgentInput, "appRoot">): AgentNodeSpec {
  const { extensions, subagents, ...rest } = input;
  return {
    ...rest,
    ...(extensions !== undefined && { extensions: toExtensions(extensions) }),
    ...(subagents !== undefined && { subagents: toSubagents(subagents) }),
  };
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
