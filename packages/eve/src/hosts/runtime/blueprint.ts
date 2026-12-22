import type { LanguageModel } from "ai";

import { combineApproval } from "#approval/agent.js";
import type { Approval } from "#approval/definition.js";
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
import { defineHarness, type HarnessMount } from "#shared/harness-definition.js";
import type { NamedSkillDefinition } from "#shared/skill-definition.js";
import { lowerPortableTool } from "#tools/core-default-tools.js";
import type { ToolDefinition } from "#tools/definition.js";
import type { WorkflowExecuteToolDefinition } from "#tools/workflow-definition.js";
import {
  isWebSearchToolDefinition,
  type WebSearchToolDefinition,
} from "#tools/provided/web-search.js";
import { unwrapAgent } from "./internal.js";
import type { RuntimeAgentInput } from "./types.js";

/** Inline sandbox configuration accepted by `createAgent()`. */
export type InlineSandboxDefinition =
  | SandboxEnvironment<any, any>
  | {
      readonly environment: SandboxEnvironment<any, any>;
      /** Optional explicit revision key for deterministic template caching when the environment uses `prepare`. */
      readonly revision?: string;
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
  /** Optional experimental agent options (such as `harness`). */
  readonly experimental?: {
    /** Optional harness mounted on this agent. */
    readonly harness?: HarnessMount;
  };
  /** Optional harness mounted on this agent. */
  readonly harness?: HarnessMount;
  /** Inline static or dynamic instructions for programmatic runtimes. */
  readonly instructions?: InlineInstructionsDefinition;
  /** Inline tool map keyed by tool name. */
  readonly tools?: Readonly<
    Record<
      string,
      ToolDefinition<any, any> | WebSearchToolDefinition | WorkflowExecuteToolDefinition<any, any>
    >
  >;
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
  readonly approval?: Approval;
  /** Conversation compaction threshold override. */
  readonly compaction?: RuntimeAgentCompactionDefinition;
  /** Whether eve automatically adds its optional default tools. Defaults to `true`. */
  readonly defaultTools?: boolean;
  /** Framework-owned runtime limits for this agent's runs. */
  readonly limits?: AgentLimitsDefinition;
  /** Provider-agnostic reasoning effort for the agent's turn model calls. */
  readonly reasoning?: AgentReasoningDefinition;
  /** Whether to expose this agent (or its subagent tool) to the model. Defaults to `true`. */
  readonly tool?: boolean | "deferred";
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
  inheritedApproval?: Approval,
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
): { readonly system?: readonly string[]; readonly user?: readonly string[] } {
  if (instructions === undefined) return {};
  const entries = Array.isArray(instructions) ? instructions : [instructions];
  const system: string[] = [];
  const user: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      system.push(entry);
      continue;
    }
    if (
      typeof entry === "object" &&
      entry !== null &&
      typeof (entry as { readonly content?: unknown }).content === "string"
    ) {
      const def = entry as { readonly content: string; readonly role?: string };
      if (def.role === "user") user.push(def.content);
      else system.push(def.content);
      continue;
    }
    throw new Error(
      `Agent "${label}" uses dynamic instructions, which require the server runtime ("eve/experimental/agent").`,
    );
  }
  return {
    ...(system.length > 0 && { system }),
    ...(user.length > 0 && { user }),
  };
}

export function toCoreAgentInput(
  agent: RuntimeAgentInput,
  name = "agent",
  inheritedApproval?: Approval,
  inheritedSessionUsage?: InheritedSessionUsage,
): CoreAgentInput {
  const resolved = unwrapAgent(agent);
  if (!("model" in resolved)) {
    throw new Error(
      `Loaded agent "${resolved.id}" requires the server runtime ("eve/experimental/agent").`,
    );
  }
  const def = resolved;
  const serverOnly = (["sandbox", "memory", "skills", "hooks", "connections"] as const).filter(
    (field) => def[field] !== undefined,
  );
  if (serverOnly.length > 0) {
    throw new Error(
      `Agent "${name}" uses inline ${serverOnly.join(", ")}, which require the server runtime ("eve/experimental/agent").`,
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
            if (subDef.tool === false) return [];
            const deferred = (subDef as { readonly tool?: unknown }).tool === "deferred";
            return [
              [
                subName,
                {
                  ...toSubagentInput(subName, subDef, effectiveApproval, effectiveSessionUsage),
                  ...(deferred && { deferred: true }),
                },
              ] as const,
            ];
          }),
        );
  const { system: instructions, user: userInstructions } = toStaticInstructions(
    def.instructions,
    name,
  );
  const userInstructionHarness =
    userInstructions !== undefined
      ? defineHarness({
          turnContext: async (ctx, below) => {
            const alreadyInHistory = userInstructions.every((text) =>
              ctx.history.some(
                (message) =>
                  message.role === "user" &&
                  message.origin === "injected" &&
                  message.content === text,
              ),
            );
            if (alreadyInHistory) return await below();
            return [
              ...userInstructions.map((content) => ({ content, role: "user" as const })),
              ...(await below()),
            ];
          },
        })
      : undefined;
  if (def.harness !== undefined && def.experimental?.harness !== undefined) {
    throw new Error(
      `Agent "${name}" cannot set both "harness" and "experimental.harness". Pass only one.`,
    );
  }
  const rawHarness = def.harness ?? def.experimental?.harness;
  const configuredHarness: HarnessMount | undefined =
    userInstructionHarness === undefined
      ? rawHarness
      : rawHarness === undefined
        ? userInstructionHarness
        : rawHarness === false
          ? { replace: userInstructionHarness }
          : "replace" in rawHarness
            ? { replace: defineHarness([rawHarness.replace, userInstructionHarness]) }
            : defineHarness([rawHarness, userInstructionHarness]);
  const hasLimits =
    def.limits?.interactionTimeoutMs !== undefined ||
    def.limits?.sessionTimeoutMs !== undefined ||
    effectiveSessionUsage !== undefined;
  return {
    ...(def.compaction?.threshold !== undefined && {
      compaction: { threshold: def.compaction.threshold },
    }),
    ...(def.defaultTools !== undefined && { defaultTools: def.defaultTools }),
    ...(configuredHarness !== undefined && { harness: configuredHarness }),
    id: name,
    ...(instructions !== undefined && { instructions }),
    ...(hasLimits && {
      limits: {
        ...(def.limits?.interactionTimeoutMs !== undefined && {
          interactionTimeoutMs: def.limits.interactionTimeoutMs,
        }),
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
    ...(effectiveApproval !== undefined && { approval: effectiveApproval }),
    ...(def.reasoning !== undefined && { reasoning: def.reasoning }),
    ...(subagents !== undefined && Object.keys(subagents).length > 0 && { subagents }),
    ...(def.tools !== undefined && {
      tools: Object.fromEntries(
        Object.entries(def.tools).map(([toolName, entry]) => {
          if (isWebSearchToolDefinition(entry)) {
            throw new Error(
              `Agent "${name}" uses webSearch() tool "${toolName}", which requires the server runtime ("eve/experimental/agent").`,
            );
          }
          return [toolName, lowerPortableTool(toolName, entry) ?? entry];
        }),
      ),
    }),
  };
}
