import type { DynamicSentinel } from "#dynamic/definition.js";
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
import type { ApprovalPolicy } from "#approval/definition.js";
import type { AgentToolExposure } from "#shared/agent-definition.js";
import type { SandboxEnvironment, SandboxSelector } from "#context/sandbox-environment.js";
import type { WorkflowToolDefinition } from "#tools/workflow-definition.js";

export type AgentInstructionSpec =
  | string
  | InstructionsDefinition
  | DynamicSentinel<DynamicInstructionsResult>;

export type AgentInstructionsSpec =
  | AgentInstructionSpec
  | readonly AgentInstructionSpec[]
  | Readonly<Record<string, AgentInstructionSpec>>;

export type AgentSkillSpec =
  | SkillDefinition
  | {
      readonly description: string;
      readonly content: string;
      readonly metadata?: Readonly<Record<string, string>>;
    }
  | DynamicSentinel<DynamicSkillResult>;

export type AgentToolSpec =
  | { readonly description: string }
  | WorkflowToolDefinition
  | DynamicSentinel<unknown>
  | unknown;

export type AgentSandboxSpec =
  | SandboxEnvironment
  | SandboxSelector
  | { readonly environment?: SandboxEnvironment; readonly default: SandboxSelector }
  | ((...args: never[]) => unknown);

export interface AgentExtensionSpec {
  readonly instructions?: AgentInstructionsSpec;
  readonly tools?: Readonly<Record<string, AgentToolSpec>>;
  readonly skills?: Readonly<Record<string, AgentSkillSpec>>;
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly connections?: Readonly<Record<string, unknown>>;
  readonly channels?: Readonly<Record<string, unknown>>;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly subagents?: Readonly<Record<string, AgentSubagentSpec>>;
}

export interface AgentDirectoryExtensionEntry {
  readonly root: string;
  readonly mount?: MountedExtension | ExtensionHandle | NoConfigExtensionHandle;
}

export type AgentExtensionEntry =
  | MountedExtension
  | ExtensionHandle
  | NoConfigExtensionHandle
  | AgentDirectoryExtensionEntry
  | AgentExtensionSpec;

export type AgentSubagentSpec =
  | { readonly kind: "local"; readonly spec: AgentNodeSpec }
  | { readonly kind: "remote"; readonly definition: RemoteAgentDefinition }
  | { readonly kind: "dynamic"; readonly resolver: DynamicSentinel<DynamicSubagentResult> };

export interface AgentNodeSpec {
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
  readonly allowedTools?: readonly string[];
  readonly disallowedTools?: readonly string[];
  readonly tool?: AgentToolExposure;
  readonly instructions?: AgentInstructionsSpec;
  readonly tools?: Readonly<Record<string, AgentToolSpec>>;
  readonly skills?: Readonly<Record<string, AgentSkillSpec>>;
  readonly hooks?: Readonly<Record<string, unknown>>;
  readonly connections?: Readonly<Record<string, unknown>>;
  readonly channels?: Readonly<Record<string, unknown>>;
  readonly schedules?: Readonly<Record<string, unknown>>;
  readonly memory?: unknown;
  readonly sandbox?: AgentSandboxSpec;
  readonly extensions?: Readonly<Record<string, AgentExtensionEntry>>;
  readonly subagents?: Readonly<Record<string, AgentSubagentSpec>>;
}

export interface AgentSpec {
  readonly root: AgentNodeSpec;
  readonly appRoot?: string;
}
