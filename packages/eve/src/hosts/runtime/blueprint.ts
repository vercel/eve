import type { LanguageModel } from "ai";

import { strictestApproval, withAgentApprovalOnEntries } from "#approval/agent.js";
import type { ApprovalPolicy } from "#approval/definition.js";
import type { SandboxEnvironment, SandboxSelector } from "#context/sandbox-environment.js";
import type { DynamicConnectionResult } from "#definitions/authoring/connections/dynamic.js";
import type { McpClientConnectionDefinition } from "#definitions/authoring/connections/mcp.js";
import type { OpenAPIConnectionDefinition } from "#definitions/authoring/connections/openapi.js";
import type { HookDefinition } from "#definitions/authoring/hook.js";
import type {
  DynamicInstructionsResult,
  InstructionsDefinition,
} from "#definitions/authoring/instructions.js";
import type { DynamicSkillResult, SkillDefinition } from "#definitions/authoring/skill.js";
import type { HarnessLayer } from "#definitions/harness/stack.js";
import type { DynamicSentinel } from "#dynamic/definition.js";
import type { CoreAgentInput, CoreSubagentDefinition } from "#embed/core-agent.js";
import type { MemoryDefinition } from "#runtime/types.js";
import { isDefinedModel, type DefinedModel } from "#models/definition.js";
import {
  isDynamicModelDefinition,
  type AgentLimitsDefinition,
  type AgentModelOptionsDefinition,
  type AgentReasoningDefinition,
  type PublicAgentCompactionDefinition,
  type PublicAgentDynamicModelDefinition,
  type PublicAgentStaticModelDefinition,
} from "#shared/agent-definition.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import type { ToolDefinition } from "#tools/definition.js";

function combineApproval(
  inherited: ApprovalPolicy | undefined,
  own: ApprovalPolicy | undefined,
): ApprovalPolicy | undefined {
  if (inherited === undefined) return own;
  if (own === undefined) return inherited;
  return strictestApproval([inherited, own]);
}

function agentApprovalLayer(approval: ApprovalPolicy): HarnessLayer {
  return {
    id: "runtime-agent-approval",
    label: "runtime-agent-approval",
    resolveTools: async (_run, below) => {
      const lower = await below();
      const raw = new Map(
        Array.from(lower.entries, ([toolName, entry]) => [toolName, entry.definition] as const),
      );
      const wrapped = withAgentApprovalOnEntries(raw, approval);
      const entries = new Map(
        Array.from(lower.entries, ([toolName, entry]) => [
          toolName,
          { ...entry, definition: wrapped.get(toolName) ?? entry.definition },
        ]),
      );
      return { ...lower, entries };
    },
  };
}

/** Inline sandbox configuration accepted by `createAgent()`. */
export type InlineSandboxDefinition =
  | SandboxEnvironment<any, any>
  | {
      readonly environment: SandboxEnvironment<any, any>;
      readonly select?: SandboxSelector;
    }
  | SandboxSelector;

/** Inline memory configuration accepted by `createAgent()`. */
export type InlineMemoryDefinition =
  | MemoryDefinition
  | readonly MemoryDefinition[]
  | Readonly<Record<string, MemoryDefinition>>;

/** Single inline skill entry accepted by `createAgent()`. */
export type InlineSkillEntry =
  | NamedSkillDefinition
  | SkillDefinition
  | DynamicSentinel<DynamicSkillResult>;

/** Inline skills configuration accepted by `createAgent()`. */
export type InlineSkillsDefinition =
  | readonly InlineSkillEntry[]
  | Readonly<Record<string, SkillDefinition | DynamicSentinel<DynamicSkillResult>>>;

/** Single inline instructions entry accepted by `createAgent()`. */
export type InlineInstructionsEntry =
  | string
  | InstructionsDefinition
  | DynamicSentinel<DynamicInstructionsResult | string | null>;

/** Inline instructions configuration accepted by `createAgent()`. */
export type InlineInstructionsDefinition =
  | InlineInstructionsEntry
  | readonly InlineInstructionsEntry[];

/** Single inline connection entry accepted by `createAgent()`. */
export type InlineConnectionEntry =
  | McpClientConnectionDefinition
  | OpenAPIConnectionDefinition
  | DynamicSentinel<DynamicConnectionResult>;

/** Inline connections map accepted by `createAgent()`. */
export type InlineConnectionsDefinition = Readonly<Record<string, InlineConnectionEntry>>;

/** Inline programmatic fields accepted on an inline agent configuration. */
export type InlineAgentFields = {
  /** Optional short description of the agent. */
  readonly description?: string;
  /** Inline static or dynamic instructions for programmatic runtimes. */
  readonly instructions?: InlineInstructionsDefinition;
  /** Inline tool map keyed by tool name. */
  readonly tools?: Readonly<Record<string, ToolDefinition<any, any>>>;
  /** Inline sandbox environment or selector. */
  readonly sandbox?: InlineSandboxDefinition;
  /** Inline memory definition(s). */
  readonly memory?: InlineMemoryDefinition;
  /** Inline static or dynamic skills. */
  readonly skills?: InlineSkillsDefinition;
  /** Inline lifecycle hook definitions. */
  readonly hooks?: readonly HookDefinition<any>[];
  /** Inline MCP or OpenAPI connection definitions keyed by connection name. */
  readonly connections?: InlineConnectionsDefinition;
  /** Inline subagent definitions keyed by subagent name. */
  readonly subagents?: Readonly<Record<string, RuntimeAgentDefinition>>;
};

/** Compaction settings supported by inline agents in `createAgent()`. */
export type RuntimeAgentCompactionDefinition = Pick<PublicAgentCompactionDefinition, "threshold">;

type RuntimeAgentModelFields =
  | {
      /** Language model used for agent turns. */
      readonly model: PublicAgentStaticModelDefinition;
      /** Optional context-window override for the static model. */
      readonly modelContextWindowTokens?: number;
      /** Provider and prompt-cache options for the static model. */
      readonly modelOptions?: AgentModelOptionsDefinition;
    }
  | {
      /** A model with its own `auth`; see `defineModel` in `eve/models`. */
      readonly model: DefinedModel;
      /** Optional context-window override for a model `id` outside the AI Gateway catalog. */
      readonly modelContextWindowTokens?: number;
      /** Provider and prompt-cache options for the defined model. */
      readonly modelOptions?: AgentModelOptionsDefinition;
    }
  | {
      /**
       * The model chosen per session. `render` returns the model with its context window,
       * options, and reasoning, so those fields don't sit beside it.
       */
      readonly model: PublicAgentDynamicModelDefinition;
      readonly modelContextWindowTokens?: never;
      readonly modelOptions?: never;
    };

/**
 * Inline agent configuration accepted by `createAgent()`, combining supported agent settings
 * (`model`, `approval`, `compaction`, `defaultTools`, `limits`, `reasoning`, `tool`) with inline
 * programmatic fields (`instructions`, `tools`, `subagents`, `sandbox`, `memory`, `skills`,
 * `hooks`, and `connections`).
 */
export type RuntimeAgentDefinition = {
  /** Agent-wide approval policy layered over tool and subagent approvals. */
  readonly approval?: ApprovalPolicy;
  /** Conversation compaction threshold override. */
  readonly compaction?: RuntimeAgentCompactionDefinition;
  /** Whether eve automatically adds its optional default tools. Defaults to `true`. */
  readonly defaultTools?: boolean;
  /** Framework-owned runtime limits for this agent's runs. */
  readonly limits?: AgentLimitsDefinition;
  /** Provider-agnostic reasoning effort for the agent's turn model calls. */
  readonly reasoning?: AgentReasoningDefinition;
  /** Whether to expose this agent (or its subagent `agent` tool) to the model. Defaults to `true`. */
  readonly tool?: boolean;
} & InlineAgentFields &
  RuntimeAgentModelFields;

function toStaticModel(
  model: RuntimeAgentDefinition["model"],
  label: string,
): string | LanguageModel {
  if (isDynamicModelDefinition(model)) {
    throw new Error(
      `Agent "${label}" uses a dynamic model (defineDynamic/auto), which requires loadAgent() or a static model string / EveLanguageModel in createAgent().`,
    );
  }
  if (isDefinedModel(model)) {
    throw new Error(
      `Agent "${label}" uses defineModel() with connection auth, which requires a static model string or EveLanguageModel in createAgent().`,
    );
  }
  return model as string | LanguageModel;
}

type InheritedSessionUsage = NonNullable<CoreAgentInput["limits"]>["sessionUsage"];

function toSubagentInput(
  name: string,
  def: RuntimeAgentDefinition,
  inheritedApproval?: ApprovalPolicy,
  inheritedSessionUsage?: InheritedSessionUsage,
): CoreSubagentDefinition {
  const base = toCoreAgentInput(def, name, inheritedApproval, inheritedSessionUsage);
  return {
    ...base,
    description: def.description ?? `Subagent ${name}.`,
  };
}

function toStaticInstructions(
  instructions: RuntimeAgentDefinition["instructions"],
  label: string,
): readonly string[] | undefined {
  if (instructions === undefined) return undefined;
  const entries = Array.isArray(instructions) ? instructions : [instructions];
  const strings: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      strings.push(entry);
      continue;
    }
    if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { readonly content?: unknown }).content === "string"
    ) {
      strings.push((entry as { readonly content: string }).content);
      continue;
    }
    throw new Error(
      `Agent "${label}" uses dynamic instructions, which require the server runtime ("eve/experimental/agent").`,
    );
  }
  return strings;
}

export function toCoreAgentInput(
  agent: RuntimeAgentDefinition,
  name = "agent",
  inheritedApproval?: ApprovalPolicy,
  inheritedSessionUsage?: InheritedSessionUsage,
): CoreAgentInput {
  if (
    typeof agent !== "object" ||
    agent === null ||
    typeof (agent as { model?: unknown }).model === "undefined"
  ) {
    throw new Error(
      `Expected an inline agent configuration with a "model" field or a loaded agent from loadAgent(dir) for "${name}".`,
    );
  }
  const def = agent;
  const serverOnly = (["sandbox", "memory", "skills", "hooks", "connections"] as const).filter(
    (field) => def[field] !== undefined,
  );
  if (serverOnly.length > 0) {
    throw new Error(
      `Agent "${name}" uses inline ${serverOnly.join(", ")}, which require the server runtime ("eve/experimental/agent").`,
    );
  }
  if ((def as { readonly tool?: unknown }).tool === "deferred") {
    throw new Error(
      `Agent "${name}" uses tool: "deferred", which is not supported by the inline embedded runtime.`,
    );
  }
  const effectiveApproval = combineApproval(inheritedApproval, def.approval);
  const effectiveSessionUsage =
    def.limits?.sessionUsage !== undefined ? def.limits.sessionUsage : inheritedSessionUsage;
  const subagents =
    def.subagents === undefined || def.tool === false
      ? undefined
      : Object.fromEntries(
          Object.entries(def.subagents).flatMap(([subName, subDef]) => {
            if ((subDef as { readonly tool?: unknown }).tool === "deferred") {
              throw new Error(
                `Subagent "${subName}" uses tool: "deferred", which is not supported by the inline embedded runtime.`,
              );
            }
            if (subDef.tool === false) return [];
            return [
              [
                subName,
                toSubagentInput(subName, subDef, effectiveApproval, effectiveSessionUsage),
              ] as const,
            ];
          }),
        );
  const instructions = toStaticInstructions(def.instructions, name);
  const hasLimits =
    def.limits?.sessionTimeoutMs !== undefined || effectiveSessionUsage !== undefined;
  return {
    ...(def.compaction?.threshold !== undefined && {
      compaction: { threshold: def.compaction.threshold },
    }),
    ...(def.defaultTools !== undefined && { defaultTools: def.defaultTools }),
    id: name,
    ...(instructions !== undefined && { instructions }),
    ...(hasLimits && {
      limits: {
        ...(def.limits?.sessionTimeoutMs !== undefined && {
          sessionTimeoutMs: def.limits.sessionTimeoutMs,
        }),
        ...(effectiveSessionUsage !== undefined && {
          sessionUsage: effectiveSessionUsage,
        }),
      },
    }),
    model: toStaticModel(def.model, name),
    ...(def.modelContextWindowTokens !== undefined && {
      modelContextWindowTokens: def.modelContextWindowTokens,
    }),
    ...(def.modelOptions !== undefined && {
      modelOptions: def.modelOptions,
    }),
    name,
    ...(effectiveApproval !== undefined && {
      preLayers: [agentApprovalLayer(effectiveApproval)],
    }),
    ...(def.reasoning !== undefined && { reasoning: def.reasoning }),
    ...(subagents !== undefined && Object.keys(subagents).length > 0 && { subagents }),
    ...(def.tools !== undefined && { tools: def.tools }),
  };
}
