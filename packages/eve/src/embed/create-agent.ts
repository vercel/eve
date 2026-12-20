import type { ApprovalPolicy } from "#approval/definition.js";
import type { SandboxEnvironment, SandboxSelector } from "#context/sandbox-environment.js";
import type {
  AgentBuildDefinition,
  AgentCompactionDefinition,
  AgentExperimentalDefinition,
  AgentLimitsDefinition,
  AgentModelDefinition,
  AgentReasoningDefinition,
  AgentWorkflowDefinition,
  DynamicSubagentResult,
} from "#definitions/authoring/agent.js";
import type {
  ExtensionHandle,
  MountedExtension,
  NoConfigExtensionHandle,
} from "#definitions/authoring/extension.js";
import type {
  DynamicInstructionsResult,
  InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import type { RemoteAgentDefinition } from "#definitions/authoring/remote-agent.js";
import type { DynamicSkillResult, SkillDefinition } from "#definitions/authoring/skill.js";
import { isDynamicSentinel, type DynamicSentinel } from "#dynamic/definition.js";
import type { SessionAgent } from "#execution/session/session-agent.js";
import type {
  InlineExtensionEntry,
  InlineSandboxDefinition,
  InlineSubagentEntry,
  RuntimeAgentDefinition,
} from "#hosts/runtime/blueprint.js";
import { sessionAgentFromConfig } from "#hosts/runtime/session-agent-from-config.js";
import type { AgentToolExposure } from "#shared/agent-definition.js";
import { isRemoteAgentDefinition } from "#shared/remote-agent.js";
import type { WorkflowToolDefinition } from "#tools/workflow-definition.js";

export type CreateAgentInstructionEntry =
  | string
  | InstructionsDefinition
  | DynamicSentinel<DynamicInstructionsResult>;

type CreateAgentInstructionsSpec =
  | CreateAgentInstructionEntry
  | readonly CreateAgentInstructionEntry[]
  | Readonly<Record<string, CreateAgentInstructionEntry>>;

export type CreateAgentSkillEntry =
  | SkillDefinition
  | {
      readonly description: string;
      readonly content: string;
      readonly metadata?: Readonly<Record<string, string>>;
    }
  | DynamicSentinel<DynamicSkillResult>;

export type CreateAgentToolEntry =
  | { readonly description: string }
  | WorkflowToolDefinition
  | DynamicSentinel<unknown>
  | unknown;

export type CreateAgentSandboxInput =
  | SandboxEnvironment
  | SandboxSelector
  | { readonly environment?: SandboxEnvironment; readonly default: SandboxSelector }
  | ((...args: never[]) => unknown);

export interface CreateAgentExtensionSpec {
  readonly instructions?: CreateAgentInstructionsSpec;
  readonly tools?: Readonly<Record<string, CreateAgentToolEntry>>;
  readonly skills?: Readonly<Record<string, CreateAgentSkillEntry>>;
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly connections?: Readonly<Record<string, unknown>>;
  readonly channels?: Readonly<Record<string, unknown>>;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry>>;
}

export type CreateAgentExtensionEntry =
  | MountedExtension
  | ExtensionHandle
  | NoConfigExtensionHandle
  | CreateAgentExtensionSpec;

interface CreateAgentNodeFields {
  readonly name?: string;
  readonly description?: string;
  readonly model: AgentModelDefinition;
  readonly modelContextWindowTokens?: number;
  readonly reasoning?: AgentReasoningDefinition;
  readonly limits?: AgentLimitsDefinition;
  readonly compaction?: AgentCompactionDefinition;
  readonly workflow?: AgentWorkflowDefinition;
  readonly experimental?: AgentExperimentalDefinition;
  readonly approval?: ApprovalPolicy;
  readonly build?: AgentBuildDefinition;
  readonly defaultTools?: boolean;
  readonly tool?: AgentToolExposure;
  readonly instructions?: CreateAgentInstructionsSpec;
  readonly tools?: Readonly<Record<string, CreateAgentToolEntry>>;
  readonly skills?: Readonly<Record<string, CreateAgentSkillEntry>>;
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly connections?: Readonly<Record<string, unknown>>;
  readonly channels?: Readonly<Record<string, unknown>>;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly memory?: unknown;
  readonly sandbox?: CreateAgentSandboxInput;
  readonly extensions?: Readonly<Record<string, CreateAgentExtensionEntry>>;
  readonly subagents?: Readonly<Record<string, CreateSubagentEntry>>;
}

export interface CreateSubagentInput extends Omit<CreateAgentNodeFields, "description"> {
  readonly description: string;
}

export type CreateSubagentEntry =
  | CreateSubagentInput
  | RemoteAgentDefinition
  | DynamicSentinel<DynamicSubagentResult>;

export interface CreateAgentInput extends CreateAgentNodeFields {
  readonly appRoot?: string;
}

const MOUNTED_EXTENSION = Symbol.for("eve.mounted-extension");

function normalizeSandbox(
  sandbox: CreateAgentSandboxInput | undefined,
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
