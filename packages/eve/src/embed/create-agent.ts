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
import type { DynamicSubagentResult } from "#definitions/authoring/agent.js";
import type {
  ExtensionHandle,
  MountedExtension,
  NoConfigExtensionHandle,
} from "#definitions/authoring/extension.js";
import type { RemoteAgentDefinition } from "#definitions/authoring/remote-agent.js";
import { isDynamicSentinel, type DynamicSentinel } from "#dynamic/definition.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type {
  InlineExtensionEntry,
  InlineSandboxDefinition,
  InlineSubagentEntry,
  RuntimeAgentDefinition,
} from "#hosts/runtime/blueprint.js";
import { sessionAgentFromConfig } from "#hosts/runtime/session-agent-from-config.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";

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

function normalizeSandbox(
  sandbox: AgentSandboxSpec | undefined,
): InlineSandboxDefinition | undefined {
  if (sandbox === undefined) return undefined;
  if (typeof sandbox === "object" && sandbox !== null && "default" in sandbox) {
    return sandbox.environment !== undefined
      ? { environment: sandbox.environment, select: sandbox.default }
      : sandbox.default;
  }
  return sandbox as InlineSandboxDefinition;
}

function toConfigSubagents(
  subagents: Readonly<Record<string, CreateSubagentEntry>> | undefined,
): Record<string, InlineSubagentEntry> | undefined {
  if (subagents === undefined) return undefined;
  const out: Record<string, InlineSubagentEntry> = {};
  for (const [name, entry] of Object.entries(subagents)) {
    if (isRemoteAgentDefinition(entry) || isDynamicSentinel(entry)) {
      out[name] = entry;
    } else {
      out[name] = toRuntimeConfig(entry);
    }
  }
  return out;
}

function toConfigExtensions(
  extensions: Readonly<Record<string, CreateAgentExtensionEntry>> | undefined,
): Record<string, InlineExtensionEntry> | undefined {
  if (extensions === undefined) return undefined;
  const out: Record<string, InlineExtensionEntry> = {};
  for (const [ns, entry] of Object.entries(extensions)) {
    if (
      typeof entry === "object" &&
      entry !== null &&
      Reflect.get(entry, MOUNTED_EXTENSION) !== true &&
      !("schema" in entry && "config" in entry)
    ) {
      const spec = entry as CreateAgentExtensionSpec;
      out[ns] = {
        ...(spec.channels !== undefined && { channels: spec.channels as never }),
        ...(spec.connections !== undefined && { connections: spec.connections as never }),
        ...(spec.hooks !== undefined && { hooks: spec.hooks as never }),
        ...(spec.instructions !== undefined && { instructions: spec.instructions as never }),
        ...(spec.schedules !== undefined && { schedules: spec.schedules as never }),
        ...(spec.skills !== undefined && { skills: spec.skills as never }),
        ...(spec.subagents !== undefined && { subagents: toConfigSubagents(spec.subagents) }),
        ...(spec.tools !== undefined && { tools: spec.tools as never }),
      };
    } else {
      out[ns] = entry as InlineExtensionEntry;
    }
  }
  return out;
}

function toRuntimeConfig(input: Omit<CreateAgentInput, "appRoot">): RuntimeAgentDefinition {
  const compaction =
    input.compaction !== undefined
      ? {
          ...(input.compaction.model !== undefined && { model: input.compaction.model as never }),
          ...(input.compaction.threshold !== undefined && {
            threshold: input.compaction.threshold,
          }),
        }
      : undefined;
  const sandbox = normalizeSandbox(input.sandbox);
  const subagents = toConfigSubagents(input.subagents);
  const extensions = toConfigExtensions(input.extensions);
  const workflow = input.workflow ?? input.experimental?.workflow;
  const experimental =
    input.experimental !== undefined || workflow !== undefined
      ? {
          ...(input.experimental?.eagerToolExecution !== undefined && {
            eagerToolExecution: input.experimental.eagerToolExecution,
          }),
          ...(input.experimental?.harness !== undefined && {
            harness: input.experimental.harness,
          }),
          ...(workflow !== undefined && { workflow }),
        }
      : undefined;
  return {
    ...(input.approval !== undefined && { approval: input.approval as never }),
    ...(input.channels !== undefined && { channels: input.channels as never }),
    ...(compaction !== undefined && Object.keys(compaction).length > 0 && { compaction }),
    ...(input.connections !== undefined && { connections: input.connections as never }),
    ...(input.defaultTools !== undefined && { defaultTools: input.defaultTools }),
    ...(input.description !== undefined && { description: input.description }),
    ...(experimental !== undefined && { experimental }),
    ...(extensions !== undefined && { extensions }),
    ...(input.hooks !== undefined && { hooks: input.hooks as never }),
    ...(input.instructions !== undefined && { instructions: input.instructions as never }),
    ...(input.limits !== undefined && { limits: input.limits }),
    ...(input.memory !== undefined && { memory: input.memory as never }),
    model: input.model as never,
    ...(input.modelContextWindowTokens !== undefined && {
      modelContextWindowTokens: input.modelContextWindowTokens,
    }),
    ...(input.name !== undefined && { name: input.name }),
    ...(input.reasoning !== undefined && { reasoning: input.reasoning }),
    ...(sandbox !== undefined && { sandbox }),
    ...(input.schedules !== undefined && { schedules: input.schedules as never }),
    ...(input.skills !== undefined && { skills: input.skills as never }),
    ...(subagents !== undefined && { subagents }),
    ...(input.tool !== undefined && { tool: input.tool }),
    ...(input.tools !== undefined && { tools: input.tools as never }),
  } as RuntimeAgentDefinition;
}

export async function createAgent(input: CreateAgentInput): Promise<SessionAgent> {
  const { appRoot, ...rest } = input;
  return sessionAgentFromConfig(toRuntimeConfig(rest), {
    appRoot,
    name: input.name,
  });
}
